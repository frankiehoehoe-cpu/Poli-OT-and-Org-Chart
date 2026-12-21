import assert from 'node:assert/strict';
import { test } from 'node:test';
import { duplicateOtGroup, existingDailyOt, mergeRows, mergeSnapshot, otHours } from '../src/lib/duplicateTasks.ts';
import { aggregateMixedMonth, type WorkAssignment, type WorkSubmission } from '../src/lib/workflows.ts';

const a: WorkAssignment = {
  id: 'task-a', date: '2026-12-20', department: 'Production', workstation: 'Sacheting / 茶袋包装',
  plannedStart: '08:30', plannedEnd: '18:00', taskType: 'output', assignmentMode: 'ot-task',
  targetRequirement: 'Sacheting', status: 'IN_PROGRESS', assignedEmployeeIds: ['1','2','3','4','5','6','7','8'],
  createdBy: 'supervisor', createdAt: '2026-12-19T00:00:00Z', updatedAt: '2026-12-20T12:00:00Z', revision: 6
};
const b: WorkAssignment = { ...a, id: 'task-b', createdAt: '2026-12-19T01:00:00Z', assignedEmployeeIds: [...a.assignedEmployeeIds] };
const record = (task: WorkAssignment, employeeId: string, hours = 8.5): WorkSubmission => ({
  id: task.id + '__' + employeeId, assignmentId: task.id, employeeId, employeeNameSnapshot: 'Employee ' + employeeId,
  taskDate: task.date, assignedWorkstation: task.workstation, actualWorkstation: task.workstation,
  employmentTypeSnapshot: 'full-time', assignmentMode: 'ot-task', submissionStatus: 'SUBMITTED',
  originalOtHours: hours, effectiveOtHours: hours, submittedAt: task.updatedAt, createdAt: task.updatedAt,
  updatedAt: task.updatedAt, correctionHistory: []
});
const submissions = [...['1','2','4','5','6','7'].map(e => record(a, e)), ...['1','5','8'].map(e => record(b, e))];

test('exact duplicate tasks are grouped but other batch/requirement/closed/shift tasks are excluded', () => {
  const group = duplicateOtGroup(b, [b, {...a,id:'other-batch',batchNo:'ABC'}, {...a,id:'different',targetRequirement:'Different'}, {...a,id:'closed',status:'CLOSED'}, {...a,id:'shift',assignmentMode:'work-shift',shiftType:'SECOND_SHIFT'}, a]);
  assert.deepEqual(group.map(t => t.id), [a.id,b.id]);
});
test('9 submissions, 7 unique employees with hours, 1 pending: 76.5h becomes 59.5h', () => {
  const rows = mergeRows([a,b], submissions);
  assert.equal(rows.length, 8);
  assert.equal(rows.filter(r => r.options.length === 0).length, 1);
  assert.equal(rows.filter(r => r.options.length === 2).length, 2);
  assert.equal(submissions.reduce((sum,s) => sum+otHours(s),0),76.5);
  const chosen = rows.flatMap(r => r.options.filter(s => s.id === r.suggestedId));
  assert.equal(chosen.length,7);
  const merged = chosen.map(s => ({...s,id:a.id+'__'+s.employeeId,assignmentId:a.id}));
  const aggregate = aggregateMixedMonth('2026-12', [], merged, [{...a,assignedEmployeeIds:rows.map(r=>r.employeeId)}, {...b,status:'CANCELLED'}]);
  assert.equal(aggregate.reduce((sum,r)=>sum+r.doubleTimeOtHours,0),59.5);
  assert.equal(aggregate.reduce((sum,r)=>sum+r.otEntryCount,0),0);
});
test('differing hours require explicit selection; snapshot changes on correction/submission/revision', () => {
  const changed = submissions.map(s => s.id === 'task-b__1' ? {...s,effectiveOtHours:9} : s);
  assert.equal(mergeRows([a,b],changed).find(r=>r.employeeId==='1')?.suggestedId,undefined);
  const snapshot = mergeSnapshot([a,b],submissions);
  assert.notEqual(snapshot, mergeSnapshot([a,b],changed));
  assert.notEqual(snapshot, mergeSnapshot([a,b],[...submissions,record(b,'3')]));
  assert.notEqual(snapshot, mergeSnapshot([{...a,revision:7},b],submissions));
  assert.equal(snapshot,mergeSnapshot([b,a],[...submissions].reverse()));
});
test('a record on another task blocks a daily OT resubmission; separate dates and PT are unaffected', () => {
  assert.equal(existingDailyOt(submissions,'1',a.date)?.assignmentId,a.id);
  assert.equal(existingDailyOt(submissions,'3',a.date),undefined);
  assert.equal(existingDailyOt(submissions,'1','2026-12-21'),undefined);
  assert.equal(existingDailyOt([{...submissions[0],employmentTypeSnapshot:'part-time',assignmentMode:'work-shift'}],'1',a.date),undefined);
});
