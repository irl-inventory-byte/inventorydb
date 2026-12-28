'use server';

import { requireRole } from '@/lib/authz';
import { getStore } from '@/lib/store';
import { QC_TRACKER_IM_ROLES, QC_TRACKER_QC_ROLES } from '@/lib/qc-tracker';
import { currentAllocations } from '@/lib/qc-cycle';
import { reportingList } from './reporting-list';

// Update only reminders when an open ticket or active input pauses queue refreshes.
export async function reportingUpdate(team: 'qc' | 'im') {
  if (team !== 'qc' && team !== 'im') throw new Error('Invalid team');
  await requireRole(...(team === 'qc' ? QC_TRACKER_QC_ROLES : QC_TRACKER_IM_ROLES));
  const store = getStore();
  const [rows, hubs, checks, people] = await Promise.all([store.list('qc_tracker'),store.list('hubs'),store.list('qc_checks'),store.list('people')]);
  const now = Date.now();
  return reportingList(team, currentAllocations(rows, checks, now), hubs, now, people);
}
