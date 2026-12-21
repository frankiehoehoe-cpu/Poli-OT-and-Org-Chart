import { getServerDocument, listServerDocuments, type ServerCommitWrite } from './_firebaseAdmin.js';
import { getV13Collections } from './_v13Collections.js';
import { conflict } from './_v13.js';
import { existingDailyOt } from '../src/lib/duplicateTasks.js';
import type { WorkSubmission } from '../src/lib/workflows.js';

export async function readOtDayGuard(date: string): Promise<ServerCommitWrite> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw conflict('Valid assignment date required.');
  const collection = getV13Collections().assignments.startsWith('otv13_test_') ? 'otv13_test_otDayGuards' : 'otDayGuards';
  const current = await getServerDocument<{ revision: number }>(collection, date);
  if (current && !current.updateTime) throw conflict('Unable to verify concurrent changes. Refresh and retry.');
  return { collection, id: date, data: { revision: (current?.data.revision || 0) + 1, updatedAt: new Date().toISOString() },
    ...(current ? { updateTime: current.updateTime } : { exists: false }) };
}

export async function assertNoDailyOtSubmission(employeeId: string, date: string) {
  const records = (await listServerDocuments<WorkSubmission>(getV13Collections().submissions))
    .map(d => ({ ...d.data, id: d.id }));
  if (existingDailyOt(records, employeeId, date)) {
    throw conflict('OT already submitted for this employee/date. Use the existing record or merge duplicate tasks.');
  }
}
