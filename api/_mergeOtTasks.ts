import { createHash, randomUUID } from 'node:crypto';
import { commitServerDocuments, listServerDocuments, type ServerCommitWrite } from './_firebaseAdmin.js';
import { getV13Collections } from './_v13Collections.js';
import { readOtDayGuard } from './_otDayGuard.js';
import { badRequest, conflict } from './_v13.js';
import { deterministicSubmissionId, type WorkAssignment, type WorkSubmission } from '../src/lib/workflows.js';
import { duplicateOtGroup, mergeRows, mergeSnapshot, otHours } from '../src/lib/duplicateTasks.js';

export async function mergeDuplicateOtTasks(input: {
  id: string; date: string; snapshot: unknown; chosenIds: string[]; actor: string;
}): Promise<WorkAssignment> {
  const collections = getV13Collections();
  // Read guard before querying records; any competing guarded write invalidates the commit.
  const guard = await readOtDayGuard(input.date);
  const [assignmentDocs, submissionDocs] = await Promise.all([
    listServerDocuments<WorkAssignment>(collections.assignments),
    listServerDocuments<WorkSubmission>(collections.submissions)
  ]);
  const assignments = assignmentDocs.map(d => ({ ...d.data, id: d.id }));
  const submissions = submissionDocs.map(d => ({ ...d.data, id: d.id }));
  const anchor = assignments.find(a => a.id === input.id);
  if (!anchor || anchor.date !== input.date) throw conflict('Assignment changed. Refresh and review the merge again.');
  const tasks = duplicateOtGroup(anchor, assignments);
  if (tasks.length < 2) throw conflict('No matching open duplicate OT tasks remain.');
  if (input.snapshot !== mergeSnapshot(tasks, submissions)) throw conflict('Tasks or submissions changed. Refresh and review the merge again.');
  const taskIds = new Set(tasks.map(a => a.id));
  const rows = mergeRows(tasks, submissions);
  const sourceRecords = submissions.filter(s => taskIds.has(s.assignmentId));
  if (sourceRecords.some(s => s.taskDate !== anchor.date || s.assignmentMode !== 'ot-task' ||
      s.employmentTypeSnapshot !== 'full-time' || s.shiftTypeSnapshot || !Number.isFinite(otHours(s)))) {
    throw conflict('Unexpected submission type. Review these records individually.');
  }
  const employeeIds = rows.map(row => row.employeeId);
  if (!collections.assignments.startsWith('otv13_test_')) {
    const reports = await listServerDocuments<{ month: string; employeeId: string; signature?: string }>('monthlyReports');
    if (reports.some(d => d.data.month === anchor.date.slice(0, 7) && (employeeIds.includes(d.data.employeeId) || d.data.employeeId === 'MANAGER_GLOBAL') && d.data.signature)) {
      throw conflict('An affected monthly report is already signed. Merge requires separate report review before changing signed OT totals.');
    }
  }
  // No merge may conceal a further overlapping task or external daily OT entry.
  if (assignments.some(a => !taskIds.has(a.id) && a.status !== 'CANCELLED' && a.date === anchor.date &&
    a.assignedEmployeeIds.some(id => employeeIds.includes(id)))) {
    throw conflict('Another task on this date contains an affected employee. Review it before merging.');
  }
  if (submissions.some(s => !taskIds.has(s.assignmentId) && s.taskDate === anchor.date &&
    s.assignmentMode === 'ot-task' && employeeIds.includes(s.employeeId))) {
    throw conflict('An affected employee has another OT submission outside these tasks. Review it before merging.');
  }
  const selected = new Set(input.chosenIds);
  const selectedRecords = rows.flatMap(row => {
    if (!row.options.length) return [];
    const choices = row.options.filter(s => selected.has(s.id));
    if (choices.length !== 1) throw badRequest('Choose exactly one submission for each employee with recorded hours.');
    return choices;
  });
  if (selected.size !== selectedRecords.length) throw badRequest('Invalid submission selection.');
  const canonical = tasks[0];
  const now = new Date().toISOString();
  const auditId = randomUUID();
  const archiveCollection = collections.assignments.startsWith('otv13_test_') ? 'otv13_test_otMergeAudit' : 'otMergeAudit';
  const canWrite = (doc: { updateTime?: string } | undefined) => {
    if (!doc?.updateTime) throw conflict('Record changed. Refresh and review the merge again.');
    return doc.updateTime;
  };
  const updated: WorkAssignment = {
    ...canonical, assignedEmployeeIds: employeeIds, status: selectedRecords.length ? 'IN_PROGRESS' : canonical.status,
    revision: (canonical.revision || 0) + 1, updatedAt: now, mergeAuditId: auditId, mergedAt: now, mergedBy: input.actor
  };
  const writes: ServerCommitWrite[] = [guard];
  // Preserve *every* pre-merge task and submission, including records whose IDs are reused.
  const archive = (kind: string, id: string, snapshot: object) => {
    writes.push({ collection: archiveCollection, id: createHash('sha256').update(auditId + ':' + kind + ':' + id).digest('hex'),
      exists: false, data: { auditId, kind, sourceId: id, canonicalAssignmentId: canonical.id, mergedAt: now, mergedBy: input.actor, snapshot } });
  };
  for (const task of tasks) {
    const doc = assignmentDocs.find(d => d.id === task.id);
    archive('assignment', task.id, task);
    const data = task.id === canonical.id ? updated : {
      ...task, status: 'CANCELLED' as const, cancelledAt: now, cancelledBy: input.actor,
      mergedIntoAssignmentId: canonical.id, mergeAuditId: auditId, mergedAt: now, mergedBy: input.actor,
      updatedAt: now, revision: (task.revision || 0) + 1
    };
    writes.push({ collection: collections.assignments, id: task.id, data: data as unknown as Record<string, unknown>, updateTime: canWrite(doc) });
  }
  const destinations = new Map(selectedRecords.map(s => [deterministicSubmissionId(canonical.id, s.employeeId), s]));
  const originals = new Map(sourceRecords.map(s => [s.id, s]));
  for (const record of sourceRecords) {
    archive('submission', record.id, record);
    const replacement = destinations.get(record.id);
    const updateTime = canWrite(submissionDocs.find(d => d.id === record.id));
    if (replacement) {
      writes.push({ collection: collections.submissions, id: record.id, updateTime,
        data: { ...replacement, id: record.id, assignmentId: canonical.id, updatedAt: now } });
    } else {
      writes.push({ collection: collections.submissions, id: record.id, updateTime, delete: true, data: {} });
    }
  }
  for (const [id, record] of destinations) {
    if (originals.has(id)) continue;
    if (submissionDocs.some(d => d.id === id)) throw conflict('Unexpected submission ID collision. No records were changed.');
    writes.push({ collection: collections.submissions, id, exists: false,
      data: { ...record, id, assignmentId: canonical.id, updatedAt: now } });
  }
  writes.push({ collection: archiveCollection, id: auditId, exists: false, data: {
    auditId, kind: 'merge', canonicalAssignmentId: canonical.id, sourceAssignmentIds: tasks.map(a => a.id),
    selectedSubmissionIds: selectedRecords.map(s => s.id), assignedEmployeeIds: employeeIds,
    rawHours: sourceRecords.reduce((sum, s) => sum + otHours(s), 0),
    retainedHours: selectedRecords.reduce((sum, s) => sum + otHours(s), 0),
    mergedAt: now, mergedBy: input.actor
  } });
  if (writes.length > 450) throw conflict('Too many records for one safe atomic merge. No records were changed.');
  await commitServerDocuments(writes);
  return updated;
}
