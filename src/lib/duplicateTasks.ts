import type { WorkAssignment, WorkSubmission } from './workflows';

const normalized = (value: string | undefined) => (value || '').trim().replace(/\s+/g, ' ').toLowerCase();
export const isOpenOtTask = (assignment: WorkAssignment) =>
  assignment.assignmentMode === 'ot-task' && !assignment.manualEntry &&
  (assignment.status === 'PLANNED' || assignment.status === 'IN_PROGRESS');

// Only genuinely identical operational tasks are eligible. Distinct batches, requirements and shifts are not merged.
export function otTaskKey(a: WorkAssignment): string {
  return JSON.stringify([a.date, a.assignmentMode, a.shiftType || '', a.plannedStart, a.plannedEnd, a.taskType,
    normalized(a.department), normalized(a.workstation), normalized(a.product), normalized(a.batchNo), normalized(a.targetRequirement)]);
}

export function duplicateOtGroup(anchor: WorkAssignment, assignments: WorkAssignment[]): WorkAssignment[] {
  if (!isOpenOtTask(anchor)) return [];
  return assignments.filter(a => isOpenOtTask(a) && otTaskKey(a) === otTaskKey(anchor))
    .sort((a, b) => (a.createdAt || '').localeCompare(b.createdAt || '') || a.id.localeCompare(b.id));
}

export const otHours = (s: WorkSubmission) => s.effectiveOtHours ?? s.originalOtHours ?? 0;

export function mergeRows(tasks: WorkAssignment[], submissions: WorkSubmission[]) {
  const taskIds = new Set(tasks.map(a => a.id));
  const records = submissions.filter(s => taskIds.has(s.assignmentId));
  const employeeIds = [...new Set([...tasks.flatMap(a => a.assignedEmployeeIds), ...records.map(s => s.employeeId)])];
  return employeeIds.map(employeeId => {
    const options = records.filter(s => s.employeeId === employeeId)
      .sort((a, b) => (a.submittedAt || '').localeCompare(b.submittedAt || '') || a.id.localeCompare(b.id));
    // Automatically suggest a selection only when all substantive data agree.
    const signature = (s: WorkSubmission) => JSON.stringify([otHours(s), s.originalOtHours, s.actualWorkstation,
      s.correctedOtHours, s.correctedAt, s.correctionHistory || [], s.lateEntry || false, s.lateEntryReason || '']);
    const same = options.every(s => signature(s) === signature(options[0]));
    return { employeeId, options, suggestedId: same ? (options.find(s => s.assignmentId === tasks[0]?.id) || options[0])?.id : undefined };
  });
}

const stableValue = (value: unknown): unknown => Array.isArray(value) ? value.map(stableValue) :
  value && typeof value === 'object' ? Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, stableValue(item)])) : value;

export function mergeSnapshot(tasks: WorkAssignment[], submissions: WorkSubmission[]): string {
  const ids = new Set(tasks.map(a => a.id));
  return JSON.stringify([
    tasks.map(a => [a.id, a.revision ?? 0, a.updatedAt]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    submissions.filter(s => ids.has(s.assignmentId)).map(s => [s.id, s.assignmentId, s.employeeId, s.updatedAt, otHours(s), s.actualWorkstation, stableValue(s.correctionHistory || [])])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0])))
  ]);
}

export function existingDailyOt(submissions: WorkSubmission[], employeeId: string, date: string) {
  return submissions.find(s => s.employeeId === employeeId && s.taskDate === date &&
    s.employmentTypeSnapshot === 'full-time' && s.assignmentMode === 'ot-task' && s.shiftTypeSnapshot !== 'SECOND_SHIFT');
}
