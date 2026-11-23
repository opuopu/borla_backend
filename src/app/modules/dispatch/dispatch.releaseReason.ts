import prisma from '../../shared/prisma';
import { JOB_EVENT } from '../jobEvents/jobEvent.constants';

// MA-6c0 (customer C40 "new rider took over", C41 "pickup delayed"): why the
// previous rider left a job, as a code the app can show. Stored on the
// job.rider_released event (data.releaseReason). The customer never sees who
// the previous rider was.

export const RELEASE_REASON = {
  late: 'late',
  riderCancelled: 'rider_cancelled',
  staffReleased: 'staff_released',
} as const;
export type ReleaseReasonCode = (typeof RELEASE_REASON)[keyof typeof RELEASE_REASON];

const CODES = new Set<string>(Object.values(RELEASE_REASON));

/** Code from the actor (and the late-rider reason text for older events). */
export const releaseReasonFor = (
  actorType: string,
  reason?: string | null,
): ReleaseReasonCode | null => {
  if (actorType === 'rider') return RELEASE_REASON.riderCancelled;
  if (actorType === 'staff') return RELEASE_REASON.staffReleased;
  if (reason?.startsWith('LATE_RIDER')) return RELEASE_REASON.late;
  return null;
};

type ReleaseEventRow = {
  bookingId: string;
  actorType: string;
  reason: string | null;
  data: unknown;
};

const codeOfEvent = (row: ReleaseEventRow): ReleaseReasonCode | null => {
  const stored =
    row.data && typeof row.data === 'object'
      ? (row.data as Record<string, unknown>).releaseReason
      : undefined;
  if (typeof stored === 'string' && CODES.has(stored)) {
    return stored as ReleaseReasonCode;
  }
  return releaseReasonFor(row.actorType, row.reason);
};

export type ReassignmentInfo = {
  reassigned: boolean;
  lastReason: ReleaseReasonCode | null;
};

const NONE: ReassignmentInfo = { reassigned: false, lastReason: null };

/** Per booking: any earlier rider release, and the code of the latest one. */
export const getReassignmentInfo = async (
  bookingIds: string[],
): Promise<Map<string, ReassignmentInfo>> => {
  const result = new Map<string, ReassignmentInfo>();
  if (bookingIds.length === 0) return result;
  const rows = (await prisma.jobEvent.findMany({
    where: { bookingId: { in: bookingIds }, type: JOB_EVENT.riderReleased },
    orderBy: { seq: 'desc' },
    select: { bookingId: true, actorType: true, reason: true, data: true },
  })) as ReleaseEventRow[];
  for (const row of rows) {
    if (result.has(row.bookingId)) continue; // newest first
    result.set(row.bookingId, { reassigned: true, lastReason: codeOfEvent(row) });
  }
  return result;
};

export const reassignmentOf = (
  map: Map<string, ReassignmentInfo>,
  bookingId: string,
): ReassignmentInfo => map.get(bookingId) ?? NONE;
