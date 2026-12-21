import type { EmployeeMonthAggregate, MonthlyOtSession, FullTimeOtAvailability, PartTimeAvailability, PartTimeMonthlyForecast, ShiftNotice, ShiftType, WorkAssignment, WorkSubmission } from './workflows';

export interface PublicAssignmentParticipant {
  employeeId: string;
  employeeName: string;
  employmentType: 'full-time' | 'part-time';
  status: 'PENDING' | 'SUBMITTED' | 'MISMATCH';
  effectiveHours?: number;
}

export interface PublicAssignment {
  id: string;
  date: string;
  assignmentMode: 'ot-task' | 'work-shift';
  shiftType?: ShiftType;
  department: string;
  workstation: string;
  product?: string;
  batchNo?: string;
  targetRequirement: string;
  plannedStart: string;
  plannedEnd: string;
  status: WorkAssignment['status'];
  participants: PublicAssignmentParticipant[];
}

export interface PublicOverviewResponse {
  schemaVersion: 4;
  date: string;
  assignments: PublicAssignment[];
  notices: ShiftNotice[];
  fullTimeOtAvailability: FullTimeOtAvailability[];
  monthlyFullTimeOtHours: Record<string, number>;
  updatedAt: string;
  realtime: {
    collection: string;
    documentId: string;
  };
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: { accept: 'application/json', ...(init?.body ? { 'content-type': 'application/json' } : {}), ...init?.headers },
    credentials: 'same-origin',
    cache: 'no-store'
  });
  const result = await response.json().catch(() => ({})) as T & { error?: string; message?: string };
  if (!response.ok) throw new Error(result.message || result.error || `Request failed (${response.status})`);
  return result;
}

export const workflowService = {
  async assignments(): Promise<WorkAssignment[]> {
    return (await api<{ assignments: WorkAssignment[] }>('/api/v13/assignments')).assignments;
  },
  async publicOverview(): Promise<PublicOverviewResponse> {
    return api('/api/v13/public-overview');
  },
  async saveAssignment(assignment: Partial<WorkAssignment>, existing?: WorkAssignment): Promise<WorkAssignment> {
    if (existing) {
      return (await api<{ assignment: WorkAssignment }>('/api/v13/assignments', {
        method: 'PATCH', body: JSON.stringify({ id: existing.id, action: 'edit', expectedRevision: existing.revision, assignment })
      })).assignment;
    }
    return (await api<{ assignment: WorkAssignment }>('/api/v13/assignments', { method: 'POST', body: JSON.stringify(assignment) })).assignment;
  },
  async assignmentAction(assignment: WorkAssignment, action: 'cancel' | 'close' | 'late-close', details: Record<string, unknown> = {}): Promise<WorkAssignment> {
    return (await api<{ assignment: WorkAssignment }>('/api/v13/assignments', {
      method: 'PATCH', body: JSON.stringify({ id: assignment.id, action, expectedRevision: assignment.revision, ...details })
    })).assignment;
  },
  async mergeDuplicateTasks(assignment: WorkAssignment, snapshot: string, chosenIds: string[]): Promise<WorkAssignment> {
    return (await api<{ assignment: WorkAssignment }>('/api/v13/assignments', {
      method: 'PATCH', body: JSON.stringify({ id: assignment.id, action: 'merge-duplicates', date: assignment.date, snapshot, chosenIds })
    })).assignment;
  },
  async submissions(month?: string): Promise<WorkSubmission[]> {
    return (await api<{ submissions: WorkSubmission[] }>(`/api/v13/submissions${month ? `?month=${encodeURIComponent(month)}` : ''}`)).submissions;
  },
  async submit(input: Record<string, unknown>): Promise<WorkSubmission> {
    return (await api<{ submission: WorkSubmission }>('/api/v13/submissions', { method: 'POST', body: JSON.stringify(input) })).submission;
  },
  async partTimeSelfSubmit(input: { date: string; actualStart: string; actualEnd: string }): Promise<WorkSubmission> {
    return (await api<{ submission: WorkSubmission }>('/api/v13/submissions', {
      method: 'POST',
      body: JSON.stringify({ action: 'part-time-self-submit', ...input })
    })).submission;
  },
  async lateSubmit(input: { assignmentId: string; employeeId: string; reason: string; otHours?: number; actualStart?: string; actualEnd?: string }): Promise<WorkSubmission> {
    return (await api<{ submission: WorkSubmission }>('/api/v13/submissions', { method: 'POST', body: JSON.stringify({ action: 'late-submit', ...input }) })).submission;
  },
  async manualEntry(input: { employeeId: string; date: string; startTime: string; endTime: string; hours: number; actualWorkstation?: string; reason?: string }): Promise<WorkSubmission> {
    return (await api<{ submission: WorkSubmission }>('/api/v13/submissions', {
      method: 'POST',
      body: JSON.stringify({ action: 'manual-entry', ...input })
    })).submission;
  },
  async correct(id: string, correction: { hours?: number; start?: string; end?: string; note: string }): Promise<WorkSubmission> {
    return (await api<{ submission: WorkSubmission }>('/api/v13/submissions', { method: 'PATCH', body: JSON.stringify({ id, ...correction }) })).submission;
  },
  async fullTimeOtAvailability(): Promise<FullTimeOtAvailability[]> {
    return (await api<{ availability: FullTimeOtAvailability[] }>('/api/v13/assignments?resource=ft-availability')).availability;
  },
  async addFullTimeOtAvailability(date: string): Promise<FullTimeOtAvailability> {
    return (await api<{ availability: FullTimeOtAvailability }>('/api/v13/assignments', {
      method: 'POST',
      body: JSON.stringify({ action: 'ft-availability-add', date })
    })).availability;
  },
  async removeFullTimeOtAvailability(date: string): Promise<void> {
    await api<{ deleted: boolean }>('/api/v13/assignments', {
      method: 'DELETE',
      body: JSON.stringify({ action: 'ft-availability-remove', date })
    });
  },
  async availability(month: string): Promise<PartTimeAvailability[]> {
    return (await api<{ availability: PartTimeAvailability[] }>(`/api/v13/assignments?resource=availability&month=${encodeURIComponent(month)}`)).availability;
  },
  async addAvailability(date: string): Promise<PartTimeAvailability> {
    return (await api<{ availability: PartTimeAvailability }>('/api/v13/assignments', { method: 'POST', body: JSON.stringify({ action: 'availability-add', date }) })).availability;
  },
  async removeAvailability(date: string): Promise<void> {
    await api<{ deleted: boolean }>('/api/v13/assignments', { method: 'DELETE', body: JSON.stringify({ action: 'availability-remove', date }) });
  },
  async notices(): Promise<ShiftNotice[]> {
    return (await api<{ notices: ShiftNotice[] }>('/api/v13/shift-notices')).notices;
  },
  async createNotice(notice: Partial<ShiftNotice>): Promise<ShiftNotice> {
    return (await api<{ notice: ShiftNotice }>('/api/v13/shift-notices', { method: 'POST', body: JSON.stringify(notice) })).notice;
  },
  async noticeAction(id: string, action: 'end' | 'visibility', visibility?: ShiftNotice['visibility']): Promise<ShiftNotice> {
    return (await api<{ notice: ShiftNotice }>('/api/v13/shift-notices', { method: 'PATCH', body: JSON.stringify({ id, action, visibility }) })).notice;
  },
  async month(month: string): Promise<{ aggregates: EmployeeMonthAggregate[]; forecasts: Array<PartTimeMonthlyForecast & { employeeId: string; employeeName: string }>; otSessions: MonthlyOtSession[] }> {
    return api(`/api/v13/month?month=${encodeURIComponent(month)}`);
  }
};

