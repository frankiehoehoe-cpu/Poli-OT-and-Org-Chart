import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Role, UserProfile } from '../../types';
import { calculateWorkedHours, getEmploymentType, getMonthlyFtOtRisk, getSingaporeDate, getSingaporeTime, isEmployeeEligibleForAssignment, isFullTimeOtSubmissionOpen, isPartTimeWorkSubmissionOpen, isSundayDate, type EmployeeMonthAggregate, type FullTimeOtAvailability, type PartTimeAvailability, type ShiftType, type WorkAssignment, type WorkSubmission } from '../../lib/workflows';
import { duplicateOtGroup, existingDailyOt, mergeRows, mergeSnapshot, otHours } from '../../lib/duplicateTasks';
import { workflowService } from '../../lib/workflowService';

const workstations = ['Mixing / 搅拌', 'Oven Drying / 烘干', 'Grinding / 研磨', 'Encapsulation / 进胶囊', 'Polishing / 抛光', 'Blistering / 压板', 'Print Code / 打码', 'Sacheting / 茶袋包装', 'Packing / 包装', 'Cleaning / 清洁', 'Changeover / 转线', 'Other Production Work / 其他生产工作'];

const notifyWorkflowChanged = () => {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event('otpro-workflow-changed'));
};

export function TaskWorkflow({ role, employees, employeeId }: { role: Role; employees: UserProfile[]; employeeId?: string }) {
  const [assignments, setAssignments] = useState<WorkAssignment[]>([]);
  const [submissions, setSubmissions] = useState<WorkSubmission[]>([]);
  const [editing, setEditing] = useState<WorkAssignment | null | undefined>(undefined);
  const [error, setError] = useState('');
  const [showHistory, setShowHistory] = useState(false);
  const [historyQuery, setHistoryQuery] = useState('');
  const [historyStatus, setHistoryStatus] = useState<'ALL' | 'CLOSED' | 'CANCELLED' | 'MERGED'>('ALL');
  const [availability, setAvailability] = useState<PartTimeAvailability[]>([]);
  const [fullTimeAvailability, setFullTimeAvailability] = useState<FullTimeOtAvailability[]>([]);
  const [showManualEntry, setShowManualEntry] = useState(false);
  const [merging, setMerging] = useState<WorkAssignment[] | null>(null);
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const actionLock = useRef(false);
  const canManageTasks = role === 'supervisor' || role === 'manager';

  const load = useCallback(async () => {
    try {
      const [nextAssignments, nextSubmissions, nextAvailability, nextFullTimeAvailability] = await Promise.all([
        workflowService.assignments(),
        workflowService.submissions(),
        role === 'supervisor' ? workflowService.availability(getSingaporeDate().slice(0, 7)) : Promise.resolve([]),
        role === 'supervisor' ? workflowService.fullTimeOtAvailability() : Promise.resolve([])
      ]);
      setAssignments(nextAssignments);
      setSubmissions(nextSubmissions);
      setAvailability(nextAvailability);
      setFullTimeAvailability(nextFullTimeAvailability);
      setError('');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Unable to load workflow');
    }
  }, [role]);
  useEffect(() => {
    void load();
    const refresh = () => void load();
    const visibleRefresh = () => { if (document.visibilityState === 'visible') void load(); };
    window.addEventListener('focus', refresh);
    window.addEventListener('otpro-workflow-changed', refresh);
    document.addEventListener('visibilitychange', visibleRefresh);
    return () => {
      window.removeEventListener('focus', refresh);
      window.removeEventListener('otpro-workflow-changed', refresh);
      document.removeEventListener('visibilitychange', visibleRefresh);
    };
  }, [load]);
  const byAssignmentEmployee = useMemo(() => new Map(submissions.map((submission) => [`${submission.assignmentId}:${submission.employeeId}`, submission])), [submissions]);
  const employeeVisible = employeeId ? assignments.filter(a => a.assignedEmployeeIds.includes(employeeId) && !a.mergedIntoAssignmentId) : assignments;
  const visible = role === 'employee' && employeeId ? employeeVisible.filter(a => {
    const duplicates = duplicateOtGroup(a, employeeVisible);
    if (duplicates.length < 2) return true;
    const chosen = duplicates.find(task => byAssignmentEmployee.has(`${task.id}:${employeeId}`)) || duplicates[0];
    return a.id === chosen.id;
  }) : employeeVisible;
  const supervisorActive = canManageTasks ? visible.filter((assignment) => !['CLOSED', 'CANCELLED'].includes(assignment.status)) : visible;
  const supervisorHistory = canManageTasks ? visible.filter((assignment) => ['CLOSED', 'CANCELLED'].includes(assignment.status)) : [];
  const closedCount = supervisorHistory.filter((assignment) => assignment.status === 'CLOSED').length;
  const cancelledCount = supervisorHistory.filter((assignment) => assignment.status === 'CANCELLED' && !assignment.mergedIntoAssignmentId).length;
  const mergedCount = supervisorHistory.filter(assignment => Boolean(assignment.mergedIntoAssignmentId)).length;
  const filteredHistory = supervisorHistory.filter((assignment) => {
    if (historyStatus === 'MERGED' && !assignment.mergedIntoAssignmentId) return false;
    if (historyStatus === 'CANCELLED' && (assignment.status !== 'CANCELLED' || assignment.mergedIntoAssignmentId)) return false;
    if (historyStatus === 'CLOSED' && assignment.status !== 'CLOSED') return false;
    const assignedNames = assignment.assignedEmployeeIds.map((id) => employees.find((employee) => employee.id === id)?.name || '').join(' ');
    const haystack = `${assignment.date} ${assignment.workstation} ${assignment.targetRequirement} ${assignedNames}`.toLowerCase();
    return haystack.includes(historyQuery.trim().toLowerCase());
  });

  const action = async (assignment: WorkAssignment, value: 'cancel' | 'close' | 'late-close') => {
    if (actionLock.current) return;
    if (value.includes('close') && duplicateOtGroup(assignment, assignments).length > 1) {
      setMerging(duplicateOtGroup(assignment, assignments));
      return;
    }
    const pending = assignment.shiftType === 'SECOND_SHIFT' ? 0 : assignment.assignedEmployeeIds.filter(id => !byAssignmentEmployee.has(`${assignment.id}:${id}`)).length;
    if (value.includes('close') && pending && !window.confirm(`Close with ${pending} missing submission(s)? Pending records are not counted and can still be entered by the Supervisor later. / 仍有 ${pending} 人未提交，确认关闭？漏填可由主管补录。`)) return;
    if (value === 'cancel' && !window.confirm('Cancel this task? / 确认取消任务？')) return;
    actionLock.current = true; setBusy(true);
    try {
      const details = value.includes('close') ? { actualResult: 'Completed', completionStatus: 'COMPLETED' } : {};
      await workflowService.assignmentAction(assignment, value, details);
      await load();
      setNotice(value.includes('close') ? 'Task closed / 任务已关闭' : 'Task cancelled / 任务已取消');
      notifyWorkflowChanged();
    } catch (reason) {
      await load();
      setError(reason instanceof Error ? reason.message : 'Action failed');
    } finally { actionLock.current = false; setBusy(false); }
  };

  const correct = async (submission: WorkSubmission) => {
    const note = window.prompt('Correction note') || '';
    if (submission.employmentTypeSnapshot === 'part-time') {
      const start = window.prompt('Corrected actual start', submission.correctedStart || submission.originalStart || '');
      const end = window.prompt('Corrected actual end', submission.correctedEnd || submission.originalEnd || '');
      if (!start || !end) return;
      try { await workflowService.correct(submission.id, { start, end, note }); await load(); notifyWorkflowChanged(); }
      catch (reason) { setError(reason instanceof Error ? reason.message : 'Correction failed'); }
      return;
    }
    const candidate = window.prompt('Corrected OT hours', String(submission.effectiveOtHours ?? submission.originalOtHours ?? ''));
    if (!candidate) return;
    try { await workflowService.correct(submission.id, { hours: Number(candidate), note }); await load(); notifyWorkflowChanged(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : 'Correction failed'); }
  };

  const lateSubmit = async (assignment: WorkAssignment, employee: UserProfile) => {
    const reason = window.prompt('Late submission reason / 漏填原因');
    if (!reason?.trim()) return;
    try {
      if (getEmploymentType(employee) === 'part-time') {
        const actualStart = window.prompt('Actual Start / 实际开始时间', assignment.plannedStart);
        const actualEnd = window.prompt('Actual End / 实际结束时间', assignment.plannedEnd);
        if (!actualStart || !actualEnd) return;
        await workflowService.lateSubmit({ assignmentId: assignment.id, employeeId: employee.id, reason: reason.trim(), actualStart, actualEnd });
      } else {
        const candidate = window.prompt('Actual OT Hours / 实际加班时数');
        if (!candidate) return;
        await workflowService.lateSubmit({ assignmentId: assignment.id, employeeId: employee.id, reason: reason.trim(), otHours: Number(candidate) });
      }
      await load();
      notifyWorkflowChanged();
    } catch (reasonValue) { setError(reasonValue instanceof Error ? reasonValue.message : 'Late submission failed'); }
  };

  const renderAssignment = (assignment: WorkAssignment) => <article key={assignment.id} className="rounded-2xl border border-slate-200 p-4">
    <div className="flex flex-wrap items-start justify-between gap-2"><div><p className="text-xs font-black text-indigo-600">{assignment.shiftType === 'SECOND_SHIFT' ? '2ND SHIFT / 中班' : assignment.shiftType === 'PART_TIME_SHIFT' ? 'PART-TIME SHIFT / 兼职班' : 'OT TASK'} · {assignment.date}</p><h3 className="font-black">{assignment.workstation}</h3><p className="text-sm text-slate-600">{assignment.plannedStart}–{assignment.plannedEnd} · {assignment.targetRequirement}</p></div><span className="rounded-full bg-slate-100 px-3 py-1 text-xs font-black">{assignment.mergedIntoAssignmentId ? 'MERGED / 已合并' : assignment.status}</span></div>
    {role === 'employee' && employeeId && <EmployeeSubmission assignment={assignment} employee={employees.find((employee) => employee.id === employeeId)} existing={byAssignmentEmployee.get(`${assignment.id}:${employeeId}`)} dailyExisting={assignment.assignmentMode === 'ot-task' ? existingDailyOt(submissions, employeeId, assignment.date) : undefined} saved={load} setError={setError} />}
    {canManageTasks && <>
      {assignment.mergedIntoAssignmentId && <p className="mt-2 text-sm font-bold text-indigo-700">Merged into another task / 已合并至主任务 · Audit: {assignment.mergeAuditId}</p>}
      {assignment.mergeAuditId && !assignment.mergedIntoAssignmentId && <p className="mt-2 text-sm font-bold text-emerald-700">Merged task / 已合并任务 · Audit: {assignment.mergeAuditId}</p>}
      <div className="mt-3 space-y-2">{assignment.assignedEmployeeIds.map((id) => {
        const employee = employees.find((item) => item.id === id);
        const submission = byAssignmentEmployee.get(`${assignment.id}:${id}`);
        const dailyExisting = assignment.assignmentMode === 'ot-task' ? existingDailyOt(submissions, id, assignment.date) : undefined;
        const canLateSubmit = Boolean(role === 'supervisor' && employee && !submission && !dailyExisting && assignment.shiftType !== 'SECOND_SHIFT' && assignment.date < getSingaporeDate() && assignment.status !== 'CANCELLED');
        return <div key={id} className="flex flex-wrap items-center gap-2 rounded-xl bg-slate-50 p-3 text-sm"><strong>{employee?.name || id}</strong><span className="ml-auto">{submission ? submission.employmentTypeSnapshot === 'part-time' ? `${submission.effectiveWorkedHours ?? 0}h worked` : `${submission.effectiveOtHours ?? 0}h OT` : assignment.mergedIntoAssignmentId ? 'MERGED / 已归档' : dailyExisting ? 'SUBMITTED IN ANOTHER TASK / 已在另一任务提交' : 'NO SUBMISSION'}</span>{submission?.lateEntry && <span className="rounded-full bg-orange-100 px-2 py-1 text-xs font-black text-orange-700">LATE ENTRY / 主管补录</span>}{role === 'supervisor' && submission && <button className="rounded-lg bg-amber-100 px-3 py-2 font-bold" onClick={() => void correct(submission)}>Correct</button>}{canLateSubmit && employee && <button className="rounded-lg bg-orange-100 px-3 py-2 font-bold text-orange-800" onClick={() => void lateSubmit(assignment, employee)}>Late Submission / 漏填补录</button>}</div>;
      })}</div>
      {!['CLOSED', 'CANCELLED'].includes(assignment.status) && <div className="mt-3 flex flex-wrap gap-2">
        {duplicateOtGroup(assignment, assignments).length > 1 ? <button disabled={busy} className="rounded-lg bg-amber-100 px-3 py-2 text-sm font-black text-amber-900" onClick={() => setMerging(duplicateOtGroup(assignment, assignments))}>Merge Duplicate Tasks / 合并重复任务</button> : <>
          {role === 'supervisor' && assignment.shiftType !== 'PART_TIME_SHIFT' && <button disabled={busy} className="rounded-lg bg-slate-100 px-3 py-2 text-sm font-bold" onClick={() => setEditing(assignment)}>Edit</button>}
          {role === 'supervisor' && assignment.shiftType === 'PART_TIME_SHIFT' && <span className="rounded-lg bg-amber-50 px-3 py-2 text-sm font-bold text-amber-800">Manage in Part-Time Planning / 请在兼职排班计划管理</span>}
          <button disabled={busy} className="rounded-lg bg-indigo-100 px-3 py-2 text-sm font-bold disabled:opacity-40" onClick={() => void action(assignment, assignment.date < getSingaporeDate() ? 'late-close' : 'close')}>{busy ? 'Processing...' : 'Close / 关闭'}</button>
          {role === 'supervisor' && <button disabled={busy || assignment.assignedEmployeeIds.some(id => byAssignmentEmployee.has(`${assignment.id}:${id}`))} className="rounded-lg bg-red-50 px-3 py-2 text-sm font-bold text-red-700 disabled:opacity-40" onClick={() => void action(assignment, 'cancel')}>Cancel</button>}
        </>}
      </div>}
    </>}
  </article>;

  return <section className="space-y-4 rounded-3xl border border-slate-200 bg-white p-5">
    <div className="flex items-center justify-between gap-3">
      <div><p className="text-xs font-black uppercase tracking-widest text-indigo-600">OT PRO V1.3</p><h2 className="text-xl font-black">Work Assignments / 工作任务</h2></div>
      {role === 'supervisor' && <div className="flex flex-wrap gap-2">
        <button className="rounded-xl bg-slate-100 px-4 py-3 text-sm font-black text-slate-800" onClick={() => setShowManualEntry((value) => !value)}>Manual Entry / 主管补录</button>
        <button className="rounded-xl bg-indigo-600 px-4 py-3 text-sm font-black text-white" onClick={() => setEditing(null)}>Create Assignment</button>
      </div>}
    </div>
    {notice && <p className="rounded-xl bg-emerald-50 p-3 text-sm font-bold text-emerald-800">{notice}</p>}
    {merging && <DuplicateMergePanel key={merging.map(a => a.id + ':' + a.revision).join('|')} tasks={merging} submissions={submissions} employees={employees}
      onClose={() => setMerging(null)} saved={async () => { setMerging(null); await load(); setNotice('Duplicate tasks merged. Review the remaining task and click Close. / 已合并，请检查主任务后关闭。'); notifyWorkflowChanged(); }}
      refresh={async () => { setMerging(null); await load(); }} />}
    {error && <p className="rounded-xl bg-red-50 p-3 text-sm font-bold text-red-700">{error}</p>}
    {editing !== undefined && <AssignmentEditor employees={employees} assignments={assignments} availability={availability} fullTimeAvailability={fullTimeAvailability} assignment={editing} close={() => setEditing(undefined)} saved={async () => { setEditing(undefined); await load(); notifyWorkflowChanged(); }} />}

    {role === 'supervisor' && showManualEntry && <SupervisorManualEntry
      employees={employees}
      close={() => setShowManualEntry(false)}
      saved={async () => { setShowManualEntry(false); await load(); notifyWorkflowChanged(); }}
    />}

    <div className="space-y-3">
      {(canManageTasks ? supervisorActive : visible).map(renderAssignment)}
      {canManageTasks && !supervisorActive.length && <p className="rounded-2xl bg-slate-50 p-6 text-center text-sm font-bold text-slate-500">No active V1.3 assignments / 暂无进行中的任务</p>}
      {!canManageTasks && !visible.length && <p className="rounded-2xl bg-slate-50 p-6 text-center text-sm font-bold text-slate-500">No V1.3 assignments.</p>}
    </div>

    {canManageTasks && supervisorHistory.length > 0 && <section className="rounded-2xl border border-slate-200 bg-slate-50 p-4">
      <button type="button" className="flex w-full items-center justify-between gap-3 text-left" onClick={() => setShowHistory((value) => !value)}>
        <div><p className="font-black text-slate-900">Task History / 历史记录</p><p className="mt-1 text-xs font-bold text-slate-500">Closed {closedCount} · Merged {mergedCount} · Cancelled {cancelledCount}</p></div>
        <span className="rounded-full bg-white px-3 py-2 text-xs font-black text-indigo-700 shadow-sm">{showHistory ? 'Hide / 收起' : 'View History / 查看记录'}</span>
      </button>
      {showHistory && <div className="mt-4 space-y-3">
        <div className="grid gap-2 sm:grid-cols-[1fr_auto]">
          <input className="rounded-xl border bg-white p-3 text-sm" placeholder="Search date, employee, workstation / 搜索日期、员工、工位" value={historyQuery} onChange={(event) => setHistoryQuery(event.target.value)} />
          <select className="rounded-xl border bg-white p-3 text-sm font-bold" value={historyStatus} onChange={(event) => setHistoryStatus(event.target.value as 'ALL' | 'CLOSED' | 'CANCELLED' | 'MERGED')}><option value="ALL">All History / 全部</option><option value="CLOSED">Closed / 已关闭</option><option value="CANCELLED">Cancelled / 已取消</option><option value="MERGED">Merged / 已合并</option></select>
        </div>
        {filteredHistory.length > 0 ? filteredHistory.map(renderAssignment) : <p className="rounded-xl bg-white p-4 text-center text-sm font-bold text-slate-500">No matching history / 没有符合的历史记录</p>}
      </div>}
    </section>}
  </section>;
}

function DuplicateMergePanel({ tasks, submissions, employees, onClose, saved, refresh }: {
  tasks: WorkAssignment[]; submissions: WorkSubmission[]; employees: UserProfile[];
  onClose: () => void; saved: () => Promise<void>; refresh: () => Promise<void>;
}) {
  const [preview] = useState(() => ({ rows: mergeRows(tasks, submissions), snapshot: mergeSnapshot(tasks, submissions) }));
  const [selection, setSelection] = useState<Record<string, string>>(() => Object.fromEntries(
    preview.rows.filter(row => row.suggestedId).map(row => [row.employeeId, row.suggestedId!])
  ));
  const [confirmed, setConfirmed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const lock = useRef(false);
  const rawHours = preview.rows.flatMap(r => r.options).reduce((sum, s) => sum + otHours(s), 0);
  const retainedHours = preview.rows.reduce((sum, r) => sum + (r.options.find(s => s.id === selection[r.employeeId]) ? otHours(r.options.find(s => s.id === selection[r.employeeId])!) : 0), 0);
  const pending = preview.rows.filter(r => !r.options.length).length;
  const complete = preview.rows.every(r => !r.options.length || r.options.some(s => s.id === selection[r.employeeId]));
  const submit = async () => {
    if (lock.current || !confirmed || !complete) return;
    lock.current = true; setSaving(true); setError('');
    try {
      await workflowService.mergeDuplicateTasks(tasks[0], preview.snapshot, Object.values(selection));
      await saved();
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Merge failed'); }
    finally { lock.current = false; setSaving(false); }
  };
  return <section role="dialog" aria-label="Merge duplicate tasks" className="space-y-4 rounded-2xl border-2 border-amber-300 bg-amber-50 p-4">
    <div><h3 className="text-lg font-black text-amber-900">Merge Duplicate Tasks / 合并重复任务</h3>
      <p className="mt-1 text-sm text-slate-700">{tasks[0].date} · {tasks[0].workstation} · {tasks[0].plannedStart}–{tasks[0].plannedEnd}</p>
      <p className="text-sm text-slate-700">{tasks[0].targetRequirement}</p>
      <p className="mt-2 text-sm font-bold">Keep the earliest task; archive original submissions and duplicate task records. / 保留最早创建的主任务，原始资料完整归档。</p>
    </div>
    <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
      {[[tasks.length, 'Tasks / 任务'], [preview.rows.length, 'Employees / 员工'], [rawHours + 'h', 'Before / 原合计'], [complete ? retainedHours + 'h' : '—', 'After / 保留合计']].map(([value, label]) => <div key={label} className="rounded-lg bg-white p-3"><p className="text-xs font-bold text-slate-500">{label}</p><p className="text-xl font-black tabular-nums">{value}</p></div>)}
    </div>
    <div className="space-y-2">
      {preview.rows.map(row => <div key={row.employeeId} className="rounded-xl bg-white p-3">
        <div className="flex justify-between gap-2"><strong>{employees.find(e => e.id === row.employeeId)?.name || row.options[0]?.employeeNameSnapshot || row.employeeId}</strong>
          <span className="text-xs font-bold text-slate-600">{row.options.length === 0 ? 'PENDING / 未提交' : row.options.length === 1 ? 'KEEP / 保留' : 'DUPLICATE / 重复'}</span></div>
        {row.options.length === 1 && <p className="mt-1 text-sm">{otHours(row.options[0])}h OT · {row.options[0].actualWorkstation}</p>}
        {row.options.length > 1 && <div className="mt-2 space-y-1">
          {!row.suggestedId && <p className="text-sm font-bold text-red-700">Records differ — choose the correct one. / 记录不同，必须核对后选择。</p>}
          {row.options.map(option => <label key={option.id} className="flex gap-2 rounded-lg border p-2 text-sm">
            <input type="radio" name={`keep-${row.employeeId}`} checked={selection[row.employeeId] === option.id} disabled={saving}
              onChange={() => { setSelection(previous => ({ ...previous, [row.employeeId]: option.id })); setConfirmed(false); }}/>
            <span><strong>{otHours(option)}h</strong> · {option.actualWorkstation} · Task {tasks.findIndex(a => a.id === option.assignmentId) + 1}
              {option.correctedAt ? ' · Corrected / 已修正' : ''}{option.lateEntry ? ' · Late entry / 补录' : ''}
              <span className="block text-xs text-slate-500">{option.submittedAt} {option.correctionNote || option.lateEntryReason || ''}</span></span>
          </label>)}
        </div>}
      </div>)}
    </div>
    <p className="text-sm font-bold text-slate-700">{pending} pending / 未提交；{complete ? ` ${(rawHours - retainedHours).toFixed(1)}h duplicate hours will be excluded / 重复工时将排除。` : ' Resolve differences before confirming / 请先核对差异。'}</p>
    <label className="flex gap-2 text-sm font-bold"><input type="checkbox" checked={confirmed} disabled={!complete || saving} onChange={e => setConfirmed(e.target.checked)}/>I verified the records and authorize the merge. / 我已核对记录并确认合并。</label>
    {error && <p className="rounded-lg bg-red-100 p-3 text-sm font-bold text-red-800">{error}</p>}
    <div className="flex flex-wrap gap-2">
      <button disabled={saving} onClick={onClose} className="rounded-xl border bg-white px-4 py-3 font-bold">Cancel / 取消</button>
      {error && <button disabled={saving} onClick={() => void refresh()} className="rounded-xl border bg-white px-4 py-3 font-bold">Refresh / 刷新</button>}
      <button disabled={saving || !complete || !confirmed} onClick={() => void submit()} className="rounded-xl bg-indigo-600 px-4 py-3 font-black text-white disabled:opacity-40">{saving ? 'Merging...' : 'Confirm Merge / 确认合并'}</button>
    </div>
  </section>;
}

function AssignmentEditor({ employees, assignments, availability, fullTimeAvailability, assignment, close, saved }: { employees: UserProfile[]; assignments: WorkAssignment[]; availability: PartTimeAvailability[]; fullTimeAvailability: FullTimeOtAvailability[]; assignment: WorkAssignment | null; close: () => void; saved: () => Promise<void> }) {
  const [mode, setMode] = useState(assignment?.assignmentMode || 'ot-task');
  const [shiftType, setShiftType] = useState<ShiftType>(assignment?.shiftType || 'SECOND_SHIFT');
  const [selected, setSelected] = useState<string[]>(assignment?.assignedEmployeeIds || []);
  const [form, setForm] = useState({ date: assignment?.date || getSingaporeDate(), department: assignment?.department || 'Production', workstation: assignment?.workstation || workstations[7], product: assignment?.product || '', batchNo: assignment?.batchNo || '', plannedStart: assignment?.plannedStart || '18:00', plannedEnd: assignment?.plannedEnd || '21:00', targetRequirement: assignment?.targetRequirement || '' });
  const [error, setError] = useState('');
  const saveLock = useRef(false);
  const [saving, setSaving] = useState(false);
  const [monthAggregates, setMonthAggregates] = useState<EmployeeMonthAggregate[]>([]);
  const [riskLoading, setRiskLoading] = useState(false);

  useEffect(() => {
    let cancelled = false;
    if (mode !== 'ot-task') {
      setMonthAggregates([]);
      return;
    }
    setRiskLoading(true);
    void workflowService.month(form.date.slice(0, 7))
      .then((result) => {
        if (!cancelled) setMonthAggregates(result.aggregates);
      })
      .catch((reason) => {
        if (!cancelled) setError(reason instanceof Error ? reason.message : 'Unable to load monthly OT totals');
      })
      .finally(() => {
        if (!cancelled) setRiskLoading(false);
      });
    return () => { cancelled = true; };
  }, [mode, form.date]);

  const otHoursByEmployee = useMemo(
    () => new Map(monthAggregates.map((aggregate) => [aggregate.employeeId, aggregate.fullTimeOtHours])),
    [monthAggregates]
  );

  const occupiedOnDate = (employeeId: string, targetDate = form.date) =>
    assignments.some((item) =>
      item.id !== assignment?.id &&
      item.date === targetDate &&
      item.status !== 'CANCELLED' &&
      item.assignedEmployeeIds.includes(employeeId)
    );

  const eligible = employees
    .filter((employee) =>
      isEmployeeEligibleForAssignment(getEmploymentType(employee), mode, mode === 'work-shift' ? shiftType : undefined) &&
      !occupiedOnDate(employee.id)
    )
    .sort((a, b) => {
      if (mode !== 'ot-task') return 0;
      const aRisk = getMonthlyFtOtRisk(otHoursByEmployee.get(a.id) || 0);
      const bRisk = getMonthlyFtOtRisk(otHoursByEmployee.get(b.id) || 0);
      const sunday2x = isSundayDate(form.date);
      const aLimit = !sunday2x && aRisk.level === 'LIMIT_REACHED';
      const bLimit = !sunday2x && bRisk.level === 'LIMIT_REACHED';
      if (aLimit !== bLimit) return Number(aLimit) - Number(bLimit);
      const aAvailable = fullTimeAvailability.some((item) => item.employeeId === a.id && item.date === form.date);
      const bAvailable = fullTimeAvailability.some((item) => item.employeeId === b.id && item.date === form.date);
      if (aAvailable !== bAvailable) return Number(bAvailable) - Number(aAvailable);
      return bRisk.hours - aRisk.hours;
    });
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (saveLock.current) return;
    saveLock.current = true; setSaving(true); setError('');
    try { await workflowService.saveAssignment({ ...form, assignmentMode: mode, ...(mode === 'work-shift' ? { shiftType } : { shiftType: undefined }), taskType: 'output', assignedEmployeeIds: selected }, assignment || undefined); await saved(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : 'Save failed'); }
    finally { saveLock.current = false; setSaving(false); }
  };
  return <form onSubmit={submit} className="grid gap-3 rounded-2xl bg-slate-50 p-4 sm:grid-cols-2">
    <label className="text-sm font-bold">Assignment Type<select className="mt-1 w-full rounded-xl border p-3" value={mode} disabled={Boolean(assignment)} onChange={(event) => { const nextMode = event.target.value as 'ot-task' | 'work-shift'; setMode(nextMode); setShiftType('SECOND_SHIFT'); setSelected([]); }}><option value="ot-task">OT Task</option><option value="work-shift">Work Shift</option></select></label>
    {mode === 'work-shift' && <label className="text-sm font-bold">Shift Type / 班次类型<select className="mt-1 w-full rounded-xl border p-3" value={shiftType} disabled={assignment?.shiftType === 'PART_TIME_SHIFT'} onChange={(event) => { setShiftType(event.target.value as ShiftType); setSelected([]); }}>{assignment?.shiftType === 'PART_TIME_SHIFT' ? <option value="PART_TIME_SHIFT">Part-Time Shift / 请在兼职排班计划管理</option> : <option value="SECOND_SHIFT">2nd Shift / 中班</option>}</select></label>}
    <Field label="Date"><input type="date" value={form.date} onChange={(event) => {
      const nextDate = event.target.value;
      setForm({ ...form, date: nextDate });
      setSelected((current) => current.filter((employeeId) => !occupiedOnDate(employeeId, nextDate)));
    }}/></Field>
    <Field label="Department"><input value={form.department} onChange={(event) => setForm({ ...form, department: event.target.value })}/></Field>
    <label className="text-sm font-bold">Workstation<select className="mt-1 w-full rounded-xl border p-3" value={form.workstation} onChange={(event) => setForm({ ...form, workstation: event.target.value })}>{workstations.map((station) => <option key={station}>{station}</option>)}</select></label>
    <Field label="Planned Start"><input type="time" value={form.plannedStart} onChange={(event) => setForm({ ...form, plannedStart: event.target.value })}/></Field>
    <Field label="Planned End"><input type="time" value={form.plannedEnd} onChange={(event) => setForm({ ...form, plannedEnd: event.target.value })}/></Field>
    <div className="sm:col-span-2"><Field label="Requirement"><textarea required value={form.targetRequirement} onChange={(event) => setForm({ ...form, targetRequirement: event.target.value })}/></Field><p className="mt-3 text-sm font-black">ASSIGNED EMPLOYEES</p><p className="mb-2 text-xs font-bold text-slate-500">{mode === 'ot-task' && isSundayDate(form.date) ? 'Sunday OT is 2.0× and does not count toward the 72h 1.5× limit / 星期日加班为2.0倍，不计入72小时1.5倍上限。' : 'Employees already assigned to another task on this date are hidden. Full-Time employees at 72h monthly 1.5× OT remain visible but cannot be newly selected / 当天已安排员工不会重复显示；已达72小时1.5倍上限的员工会保留显示但不可新增选择。'}</p>{riskLoading && <p className="mb-2 text-xs font-black text-indigo-600">Checking monthly OT limits... / 正在检查本月加班上限...</p>}{eligible.map((employee) => {
      const partTimeAvailabilityMarked = mode === 'work-shift' && shiftType === 'PART_TIME_SHIFT'
        ? availability.some((item) => item.employeeId === employee.id && item.date === form.date)
        : false;
      const fullTimeOtAvailable = mode === 'ot-task'
        ? fullTimeAvailability.some((item) => item.employeeId === employee.id && item.date === form.date)
        : false;
      const monthlyOtHours = mode === 'ot-task' ? (otHoursByEmployee.get(employee.id) || 0) : 0;
      const otRisk = getMonthlyFtOtRisk(monthlyOtHours);
      const sunday2x = mode === 'ot-task' && isSundayDate(form.date);
      const originallyAssigned = Boolean(assignment?.assignedEmployeeIds.includes(employee.id));
      const blockedByLimit = mode === 'ot-task' && !sunday2x && otRisk.level === 'LIMIT_REACHED' && !originallyAssigned;
      const riskRowClass = otRisk.level === 'LIMIT_REACHED'
        ? 'border border-rose-200 bg-rose-50'
        : otRisk.level === 'CRITICAL'
          ? 'border border-red-100 bg-red-50'
          : otRisk.level === 'WATCH'
            ? 'border border-amber-100 bg-amber-50'
            : fullTimeOtAvailable
              ? 'bg-emerald-50'
              : '';
      return <label key={employee.id} className={`flex min-h-11 items-center gap-2 rounded-xl px-2 ${riskRowClass} ${blockedByLimit ? 'cursor-not-allowed opacity-80' : ''}`}><input type="checkbox" disabled={blockedByLimit || riskLoading} checked={selected.includes(employee.id)} onChange={() => setSelected((current) => current.includes(employee.id) ? current.filter((id) => id !== employee.id) : [...current, employee.id])}/><span className={blockedByLimit ? 'font-black text-rose-900' : ''}>{employee.name}</span><div className="ml-auto flex flex-wrap items-center justify-end gap-1">{mode === 'ot-task' && otRisk.level === 'LIMIT_REACHED' && <span className={`rounded-full px-2 py-1 text-[10px] font-black ${sunday2x ? 'bg-violet-100 text-violet-700' : 'bg-rose-700 text-white'}`}>{sunday2x ? `SUNDAY 2.0× ALLOWED / 星期日可安排 · 1.5× ${monthlyOtHours.toFixed(1)}/72h` : `OT LIMIT REACHED / 已达上限 · ${monthlyOtHours.toFixed(1)}/72h`}</span>}{mode === 'ot-task' && otRisk.level === 'CRITICAL' && <span className="rounded-full bg-red-100 px-2 py-1 text-[10px] font-black text-red-700">CRITICAL · {monthlyOtHours.toFixed(1)}/72h</span>}{mode === 'ot-task' && otRisk.level === 'WATCH' && <span className="rounded-full bg-amber-100 px-2 py-1 text-[10px] font-black text-amber-700">WATCH · {monthlyOtHours.toFixed(1)}/72h</span>}{mode === 'ot-task' && otRisk.level !== 'LIMIT_REACHED' && <span className={`rounded-full px-2 py-1 text-[10px] font-black ${fullTimeOtAvailable ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-100 text-slate-500'}`}>{fullTimeOtAvailable ? 'AVAILABLE / 可加班' : 'NOT PLANNED / 未计划'}</span>}{mode === 'work-shift' && shiftType === 'PART_TIME_SHIFT' && <span className={`rounded-full px-2 py-1 text-[10px] font-black ${partTimeAvailabilityMarked ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-100 text-slate-500'}`}>{partTimeAvailabilityMarked ? 'AVAILABLE / 可上班' : 'NOT MARKED / 未标可上班'}</span>}</div></label>;
    })}</div>
    {error && <p className="text-sm font-bold text-red-700 sm:col-span-2">{error}</p>}
    <div className="flex gap-2 sm:col-span-2"><button type="button" className="flex-1 rounded-xl border p-3 font-bold" onClick={close}>Cancel</button><button disabled={!selected.length || saving} className="flex-1 rounded-xl bg-indigo-600 p-3 font-black text-white disabled:opacity-40">{saving ? 'Saving...' : 'Save'}</button></div>
  </form>;
}

function EmployeeSubmission({ assignment, employee, existing, dailyExisting, saved, setError }: { assignment: WorkAssignment; employee?: UserProfile; existing?: WorkSubmission; dailyExisting?: WorkSubmission; saved: () => Promise<void>; setError: (value: string) => void }) {
  const [hours, setHours] = useState('');
  const [sending, setSending] = useState(false);
  const submitLock = useRef(false);
  const [start, setStart] = useState(assignment.plannedStart);
  const [end, setEnd] = useState(assignment.plannedEnd);
  if (!employee) return null;
  if (assignment.shiftType === 'SECOND_SHIFT') return <div className="mt-3 rounded-xl bg-indigo-50 p-3 text-sm text-indigo-900"><strong>2ND SHIFT / 中班</strong><p>{assignment.date} · {assignment.plannedStart}–{assignment.plannedEnd} · {assignment.workstation}</p><p>{assignment.targetRequirement}</p><p className="mt-1 font-black">NO HOURS SUBMISSION REQUIRED / 无需填写工时</p></div>;
  if (existing) return <p className="mt-3 rounded-xl bg-emerald-50 p-3 text-sm font-bold text-emerald-800">Submitted: {existing.employmentTypeSnapshot === 'part-time' ? `${existing.effectiveWorkedHours} worked hours` : `${existing.effectiveOtHours} OT hours`}{existing.lateEntry ? ' · Supervisor late entry / 主管补录' : ''}</p>;

  if (dailyExisting) return <p className="mt-3 rounded-xl bg-emerald-50 p-3 text-sm font-bold text-emerald-800">Already submitted {otHours(dailyExisting)}h for this date / 当天已提交，无需重复填写</p>;
  const employmentType = getEmploymentType(employee);
  const eligibleForAssignment = isEmployeeEligibleForAssignment(employmentType, assignment.assignmentMode, assignment.assignmentMode === 'work-shift' ? assignment.shiftType : undefined);
  if (!eligibleForAssignment) return <p className="mt-3 rounded-xl bg-slate-100 p-3 text-sm font-bold text-slate-700">Assignment no longer matches employment type / 此任务与当前雇佣类型不匹配</p>;

  const singaporeDate = getSingaporeDate();
  const singaporeTime = getSingaporeTime();
  const isTodayOpen = assignment.date === singaporeDate && !['CLOSED', 'CANCELLED'].includes(assignment.status);
  const fullTimeOt = employmentType === 'full-time' && assignment.assignmentMode === 'ot-task';
  const partTimeShift = employmentType === 'part-time' && assignment.assignmentMode === 'work-shift' && assignment.shiftType === 'PART_TIME_SHIFT';
  const windowOpen = fullTimeOt
    ? isFullTimeOtSubmissionOpen(employmentType, assignment, singaporeDate, singaporeTime)
    : partTimeShift
      ? isPartTimeWorkSubmissionOpen(employmentType, assignment, singaporeDate, singaporeTime)
      : true;
  const beforeWindow = assignment.date === singaporeDate && (
    (fullTimeOt && singaporeTime < '20:00') ||
    (partTimeShift && singaporeTime < '17:00')
  );
  const afterWindow = assignment.date < singaporeDate;
  const futureDate = assignment.date > singaporeDate;
  const allowed = isTodayOpen && windowOpen;

  const submit = async () => {
    if (submitLock.current) return;
    submitLock.current = true; setSending(true);
    try {
      await workflowService.submit({
        assignmentId: assignment.id,
        ...(employmentType === 'part-time' ? { actualStart: start, actualEnd: end } : { otHours: Number(hours) })
      });
      await saved();
      notifyWorkflowChanged();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Submission failed');
    } finally { submitLock.current = false; setSending(false); }
  };

  return (
    <div className="mt-3 space-y-2">
      {beforeWindow && <p className="rounded-xl bg-amber-50 p-3 text-sm font-bold text-amber-800">
        {partTimeShift
          ? 'Part-Time worked hours can only be submitted from 17:00 to 23:59 Singapore time / 兼职工时只可于新加坡时间17:00至23:59填写'
          : 'OT submission opens only from 20:00 to 23:59 Singapore time / 加班只可于新加坡时间20:00至23:59填写'}
      </p>}
      {futureDate && <p className="rounded-xl bg-slate-100 p-3 text-sm font-bold text-slate-700">
        {partTimeShift
          ? 'Part-Time submission opens at 17:00 on the assigned date / 兼职工时于排班当天17:00开放'
          : 'OT submission opens at 20:00 on the assigned date / 加班于安排当天20:00开放'}
      </p>}
      {afterWindow && <p className="rounded-xl bg-slate-100 p-3 text-sm font-bold text-slate-700">Submission window closed. Please contact Supervisor for late entry / 已错过当天填写时间，请通知主管补录</p>}
      {!beforeWindow && !futureDate && !afterWindow && (
        <div className="flex flex-wrap items-end gap-2">
          {employmentType === 'part-time' ? (
            <>
              <Field label="Actual Start / 实际开始"><input type="time" value={start} onChange={(event) => setStart(event.target.value)} /></Field>
              <Field label="Actual End / 实际结束"><input type="time" value={end} onChange={(event) => setEnd(event.target.value)} /></Field>
            </>
          ) : (
            <Field label="OT Hours / 加班时数"><input type="number" min="0.5" max="12" step="0.5" value={hours} onChange={(event) => setHours(event.target.value)} /></Field>
          )}
          <button disabled={!allowed || sending} className="min-h-12 rounded-xl bg-indigo-600 px-4 font-black text-white disabled:opacity-40" onClick={() => void submit()}>{sending ? 'Submitting...' : 'Submit'}</button>
        </div>
      )}
    </div>
  );
}

function SupervisorManualEntry({ employees, close, saved }: { employees: UserProfile[]; close: () => void; saved: () => Promise<void> }) {
  const employeeOptions = employees.filter((employee) => employee.role === 'employee');
  const [employeeId, setEmployeeId] = useState(employeeOptions[0]?.id || '');
  const selectedEmployee = employeeOptions.find((employee) => employee.id === employeeId);
  const employmentType = selectedEmployee ? getEmploymentType(selectedEmployee) : 'full-time';
  const [date, setDate] = useState(getSingaporeDate());
  const [startTime, setStartTime] = useState('18:00');
  const [endTime, setEndTime] = useState('20:00');
  const [hours, setHours] = useState('2');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  const updateHoursFromTimes = (nextStart: string, nextEnd: string, type = employmentType) => {
    const span = calculateWorkedHours(nextStart, nextEnd);
    if (span === null) return;
    const rounded = type === 'part-time' ? Math.round(span * 4) / 4 : Math.round(span * 2) / 2;
    setHours(String(rounded));
  };

  const changeEmployee = (id: string) => {
    setEmployeeId(id);
    const employee = employeeOptions.find((item) => item.id === id);
    const type = employee ? getEmploymentType(employee) : 'full-time';
    const nextStart = type === 'part-time' ? '09:00' : '18:00';
    const nextEnd = type === 'part-time' ? '17:00' : '20:00';
    setStartTime(nextStart);
    setEndTime(nextEnd);
    updateHoursFromTimes(nextStart, nextEnd, type);
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!employeeId) return;
    setSaving(true);
    setError('');
    try {
      await workflowService.manualEntry({ employeeId, date, startTime, endTime, hours: Number(hours) });
      await saved();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Manual entry failed');
    } finally {
      setSaving(false);
    }
  };

  return <form onSubmit={submit} className="grid gap-3 rounded-2xl border border-orange-200 bg-orange-50 p-4 sm:grid-cols-2">
    <div className="sm:col-span-2">
      <p className="text-xs font-black uppercase tracking-widest text-orange-700">SUPERVISOR MANUAL ENTRY / 主管补录</p>
      <p className="mt-1 text-sm font-bold text-slate-600">For missed FT OT or PT worked-hours records / 用于漏填的全职加班或兼职工时</p>
    </div>
    <label className="text-sm font-bold">Employee / 员工
      <select className="mt-1 w-full rounded-xl border p-3" value={employeeId} onChange={(event) => changeEmployee(event.target.value)}>
        {employeeOptions.map((employee) => <option key={employee.id} value={employee.id}>{employee.name} · {getEmploymentType(employee) === 'part-time' ? 'PT' : 'FT'}</option>)}
      </select>
    </label>
    <Field label="Date / 日期"><input type="date" max={getSingaporeDate()} value={date} onChange={(event) => setDate(event.target.value)} /></Field>
    <Field label="Start Time / 开始时间"><input type="time" value={startTime} onChange={(event) => { setStartTime(event.target.value); updateHoursFromTimes(event.target.value, endTime); }} /></Field>
    <Field label="End Time / 结束时间"><input type="time" value={endTime} onChange={(event) => { setEndTime(event.target.value); updateHoursFromTimes(startTime, event.target.value); }} /></Field>
    <Field label={employmentType === 'part-time' ? 'Worked Hours / 工作时长' : 'OT Hours / 加班时长'}><input type="number" min={employmentType === 'part-time' ? '0.25' : '0.5'} max={employmentType === 'part-time' ? '24' : '12'} step={employmentType === 'part-time' ? '0.25' : '0.5'} value={hours} onChange={(event) => setHours(event.target.value)} /></Field>
    <div className="rounded-xl bg-white p-3 text-sm font-bold text-slate-700">
      Type / 类型: <strong>{employmentType === 'part-time' ? 'PART-TIME WORKED HOURS / 兼职工时' : 'FULL-TIME OT / 全职加班'}</strong>
    </div>
    {error && <p className="sm:col-span-2 rounded-xl bg-red-50 p-3 text-sm font-bold text-red-700">{error}</p>}
    <div className="flex gap-2 sm:col-span-2">
      <button type="button" className="flex-1 rounded-xl border bg-white p-3 font-bold" onClick={close}>Cancel</button>
      <button disabled={saving || !employeeId || !hours} className="flex-1 rounded-xl bg-orange-500 p-3 font-black text-white disabled:opacity-40">{saving ? 'Saving...' : 'Save Manual Entry / 保存补录'}</button>
    </div>
  </form>;
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return <label className="text-sm font-bold">{label}<span className="mt-1 block [&>*]:w-full [&>*]:rounded-xl [&>*]:border [&>*]:p-3">{children}</span></label>;
}

export function WorkHistory({ employeeId, month }: { employeeId: string; month: string }) {
  const [submissions, setSubmissions] = useState<WorkSubmission[]>([]);
  const [aggregate, setAggregate] = useState<EmployeeMonthAggregate | null>(null);
  useEffect(() => {
    void Promise.all([workflowService.submissions(month), workflowService.month(month)]).then(([items, summary]) => {
      setSubmissions(items.filter((item) => item.employeeId === employeeId));
      setAggregate(summary.aggregates.find((item) => item.employeeId === employeeId) || null);
    });
  }, [employeeId, month]);
  return <section className="rounded-3xl border bg-white p-5"><h2 className="font-black">V1.3 Work History</h2>{aggregate && <p className="mt-2 text-sm font-bold text-slate-600">Month total: {aggregate.fullTimeOtHours.toFixed(1)}h FT OT · {aggregate.partTimeWorkedHours.toFixed(1)}h PT worked</p>}{submissions.map((submission) => <div key={submission.id} className="mt-2 flex justify-between rounded-xl bg-slate-50 p-3 text-sm"><span>{submission.taskDate} · {submission.actualWorkstation}{submission.lateEntry ? ' · LATE ENTRY / 主管补录' : ''}</span><strong>{submission.employmentTypeSnapshot === 'part-time' ? `${submission.effectiveWorkedHours || 0}h worked` : `${submission.effectiveOtHours || 0}h OT`}</strong></div>)}</section>;
}

export function MixedMonthAnalytics({ month }: { month: string }) {
  const [data, setData] = useState<Awaited<ReturnType<typeof workflowService.month>> | null>(null);
  useEffect(() => { void workflowService.month(month).then(setData); }, [month]);
  return <section className="rounded-3xl border bg-white p-5"><h2 className="font-black">Mixed-source Monthly Labour</h2>{data?.aggregates.map((item) => <div key={item.employeeId} className="mt-2 grid grid-cols-3 rounded-xl bg-slate-50 p-3 text-sm"><strong>{item.employeeName}</strong><span>FT OT {item.fullTimeOtHours.toFixed(1)}h</span><span>PT Worked {item.partTimeWorkedHours.toFixed(1)}h</span></div>)}{data?.forecasts.map((item) => <div key={item.employeeId} className="mt-2 rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm"><strong>{item.employeeName}</strong> · completed {item.actualWorkedHours.toFixed(1)}h · future planned {item.plannedRemainingHours.toFixed(1)}h · forecast {item.projectedMonthTotal.toFixed(1)}h</div>)}</section>;
}
