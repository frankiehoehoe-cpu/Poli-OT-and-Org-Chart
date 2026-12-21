// Node 24 isolated backend test. All Firestore operations are replaced by an in-memory atomic store.
import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { test } from 'node:test';

const database = new Map();
let counter = 1;
const dbKey = (collection, id) => collection + '/' + id;
let injectConflict = false;
globalThis.__duplicateMergeTestDb = {
  async getServerDocument(c, id) { return structuredClone(database.get(dbKey(c,id)) || null); },
  async listServerDocuments(c) {
    return [...database.entries()].filter(([key]) => key.startsWith(c+'/')).map(([,doc]) => structuredClone(doc));
  },
  async commitServerDocuments(writes) {
    if (injectConflict) throw Object.assign(new Error('Concurrent change'), { statusCode: 409 });
    const seen = new Set();
    for (const w of writes) {
      const key = dbKey(w.collection, w.id);
      assert(!seen.has(key), 'Writes must not repeat a document'); seen.add(key);
      const old = database.get(key);
      if ((w.exists === false && old) || (w.updateTime && old?.updateTime !== w.updateTime)) throw new Error('Precondition failed');
    }
    for (const w of writes) {
      const key = dbKey(w.collection, w.id);
      if (w.delete) database.delete(key);
      else database.set(key, { id: w.id, data: structuredClone(w.data), updateTime: 'v'+counter++ });
    }
  }
};
const mock = code => 'data:text/javascript,' + encodeURIComponent(code);
const dbModule = mock(`export const {getServerDocument,listServerDocuments,commitServerDocuments}=globalThis.__duplicateMergeTestDb;`);
const apiModule = mock(`export const conflict = message => Object.assign(new Error(message), {statusCode:409}); export const badRequest = message => Object.assign(new Error(message), {statusCode:400});`);
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier.endsWith('/_firebaseAdmin.js')) return { url: dbModule, shortCircuit: true };
  if (specifier.endsWith('/_v13.js')) return { url: apiModule, shortCircuit: true };
  if (specifier.startsWith('.') && specifier.endsWith('.js') && context.parentURL?.startsWith('file:')) {
    const url = new URL(specifier.replace(/\.js$/, '.ts'), context.parentURL);
    if (existsSync(fileURLToPath(url))) return nextResolve(url.href, context);
  }
  return nextResolve(specifier,context);
} });
process.env.OT_V13_ISOLATED_TEST_MODE = 'true';
const { mergeDuplicateOtTasks } = await import('../api/_mergeOtTasks.ts');
const { mergeSnapshot, mergeRows, otHours } = await import('../src/lib/duplicateTasks.ts');
const { assertNoDailyOtSubmission } = await import('../api/_otDayGuard.ts');
const assignmentsCollection = 'otv13_test_workAssignments';
const submissionsCollection = 'otv13_test_workSubmissions';
const archiveCollection = 'otv13_test_otMergeAudit';

const a = { id:'A', date:'2026-12-20', department:'Production', workstation:'Sacheting', plannedStart:'08:30',
  plannedEnd:'18:00', taskType:'output', assignmentMode:'ot-task', targetRequirement:'Same task', status:'IN_PROGRESS',
  assignedEmployeeIds:['1','2','3','4','5'], createdBy:'supervisor', createdAt:'2026-12-19T00:00:00Z', updatedAt:'2026-12-20T12:00:00Z', revision:6 };
const b = {...a,id:'B',assignedEmployeeIds:['1','2','3','6','7','8'],createdAt:'2026-12-19T01:00:00Z'};
const submission = (task, employeeId, hours=8.5) => ({
  id:task.id+'__'+employeeId, assignmentId:task.id, employeeId, employeeNameSnapshot:'Employee '+employeeId,
  employmentTypeSnapshot:'full-time',assignmentMode:'ot-task',taskDate:a.date,assignedWorkstation:a.workstation,actualWorkstation:a.workstation,
  submissionStatus:'SUBMITTED',originalOtHours:hours,effectiveOtHours:hours,submittedAt:a.updatedAt,createdAt:a.updatedAt,updatedAt:a.updatedAt,correctionHistory:[]
});
const original = [...a.assignedEmployeeIds.map(e=>submission(a,e)), ...b.assignedEmployeeIds.slice(0,-1).map(e=>submission(b,e))];
const seed = () => {
  database.clear(); injectConflict = false;
  for (const task of [a,b]) database.set(dbKey(assignmentsCollection,task.id), {id:task.id,data:structuredClone(task),updateTime:'v'+counter++});
  for (const s of original) database.set(dbKey(submissionsCollection,s.id), {id:s.id,data:structuredClone(s),updateTime:'v'+counter++});
};
const input = () => ({id:b.id,date:a.date,snapshot:mergeSnapshot([a,b],original),
  chosenIds:mergeRows([a,b],original).flatMap(r=>r.suggestedId?[r.suggestedId]:[]),actor:'manager'});
test('merge atomically archives all original records, retains unique hours, preserves pending employee, and disables second entry', async () => {
  seed();
  const request = input();
  const result = await mergeDuplicateOtTasks(request);
  assert.equal(result.id,'A');
  assert.equal(result.assignedEmployeeIds.length,8);
  assert.equal(result.status,'IN_PROGRESS');
  const archivedTask = await globalThis.__duplicateMergeTestDb.getServerDocument(assignmentsCollection,'B');
  assert.equal(archivedTask.data.status,'CANCELLED');
  assert.equal(archivedTask.data.mergedIntoAssignmentId,'A');
  const live = await globalThis.__duplicateMergeTestDb.listServerDocuments(submissionsCollection);
  assert.equal(live.length,7);
  assert(live.every(doc=>doc.id===doc.data.id && doc.data.assignmentId==='A'));
  assert.equal(live.reduce((sum,d)=>sum+otHours(d.data),0),59.5);
  const audit = await globalThis.__duplicateMergeTestDb.listServerDocuments(archiveCollection);
  assert.equal(audit.filter(d=>d.data.kind==='submission').length,10);
  assert.equal(audit.filter(d=>d.data.kind==='assignment').length,2);
  assert.equal(audit.find(d=>d.data.kind==='merge').data.rawHours,85);
  assert.equal(audit.find(d=>d.data.kind==='merge').data.retainedHours,59.5);
  await assert.rejects(assertNoDailyOtSubmission('6',a.date), /already submitted/);
  await assertNoDailyOtSubmission('8',a.date);
  await assert.rejects(mergeDuplicateOtTasks(request), /duplicate|changed/i);
});
test('stale preview, missing selection and competing writes cannot modify existing data', async () => {
  seed();
  const stale = input();
  const initial = structuredClone([...database]);
  await assert.rejects(mergeDuplicateOtTasks({...stale,snapshot:'stale'}), /changed/i);
  await assert.rejects(mergeDuplicateOtTasks({...stale,chosenIds:stale.chosenIds.slice(1)}), /choose exactly one/i);
  injectConflict=true;
  await assert.rejects(mergeDuplicateOtTasks(stale), /Concurrent change/);
  assert.deepEqual([...database],initial);
});
