// MA-6d0: rider side of disposal review: rider view (held and payable figures,
// review states, no internal fields), extra evidence, appeal validation and
// ownership, and the independent-decider guard.
jest.mock('@app/shared/prisma', () => {
  const db: any = {
    user: { findMany: jest.fn(), findUnique: jest.fn(), findFirst: jest.fn() },
    booking: { findMany: jest.fn(), findUnique: jest.fn(), updateMany: jest.fn() },
    disposalTrip: {
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      findUniqueOrThrow: jest.fn(),
      updateMany: jest.fn(),
      update: jest.fn(),
    },
    disposalTripEvidence: {
      findMany: jest.fn(),
      count: jest.fn(),
      create: jest.fn(),
      createMany: jest.fn(),
    },
    station: { findUnique: jest.fn() },
    paymentAllocation: { findMany: jest.fn() },
    supportCase: { create: jest.fn(), findUnique: jest.fn() },
    supportCaseTask: { updateMany: jest.fn() },
    systemSetting: { findMany: jest.fn() },
  };
  return { __esModule: true, default: db };
});
jest.mock('@app/modules/jobEvents/jobEvent.service', () => ({
  recordJobEvent: jest.fn(),
  transactionWithRetry: jest.fn(async (fn: any) => fn(require('@app/shared/prisma').default)),
}));
jest.mock('@app/utils/socket', () => ({
  emitToUser: jest.fn(),
  emitToRooms: jest.fn(),
  REALTIME_MONITOR_ADMINS_ROOM: 'x',
}));
jest.mock('@app/utils/fileStore', () => ({
  storeUpload: jest.fn(async () => 'https://s3.test/evidence.jpg'),
}));
jest.mock('@app/modules/audit/audit.service', () => ({
  audit: { record: jest.fn(async () => ({})) },
}));
jest.mock('@app/modules/notifications/notification.service', () => ({
  notificationService: {
    createNotificationForUser: jest.fn(async () => ({})),
    createNotificationForUsers: jest.fn(async () => ({})),
  },
}));
jest.mock('@app/modules/dispatch/dispatch.hooks', () => ({
  onDisposalCleared: jest.fn(),
  onDisposalFlagged: jest.fn(),
  runHook: jest.fn(async (_n: string, fn: () => Promise<void>) => fn()),
}));
jest.mock('@app/modules/supportCases/supportCase.service', () => ({
  addEvent: jest.fn(async () => ({})),
  initialDue: jest.fn(async () => ({})),
  moveStatus: jest.fn(async () => ({})),
  newCaseNumber: jest.fn(() => 'SC-TEST-000001'),
}));
jest.mock('@app/modules/supportCases/supportCase.assign', () => ({
  autoAssignSafe: jest.fn(async () => undefined),
}));
jest.mock('@app/modules/supportCases/supportCase.tasks.service', () => ({
  supportTaskServices: { createTask: jest.fn(async () => ({})) },
  teamMembers: jest.fn(async () => ['64b7f0c2a1b2c3d4e5f6aaaa']),
}));

import prisma from '@app/shared/prisma';
import { emitToUser } from '@app/utils/socket';
import { disposalServices } from '@app/modules/disposal/disposal.service';
import { addExtraEvidence, submitAppeal } from '@app/modules/disposal/disposal.appeal';
import { buildRiderTrip, reviewStateOf } from '@app/modules/disposal/disposal.rider';
import { disposalValidations } from '@app/modules/disposal/disposal.validation';
import { supportTaskServices } from '@app/modules/supportCases/supportCase.tasks.service';
import { clearSettingsCache } from '@app/modules/settings/settings.service';
import { storeUpload } from '@app/utils/fileStore';
import { onDisposalCleared } from '@app/modules/dispatch/dispatch.hooks';
import { recordJobEvent } from '@app/modules/jobEvents/jobEvent.service';

const db = prisma as any;
const RIDER = '64b7f0c2a1b2c3d4e5f60001';
const OTHER = '64b7f0c2a1b2c3d4e5f60002';
const STAFF_A = '64b7f0c2a1b2c3d4e5f60003';
const STAFF_B = '64b7f0c2a1b2c3d4e5f60004';
const STATION = '64b7f0c2a1b2c3d4e5f60010';
const TRIP = '64b7f0c2a1b2c3d4e5f60020';
const CASE = '64b7f0c2a1b2c3d4e5f60030';
const B1 = '64b7f0c2a1b2c3d4e5f60701';
const B2 = '64b7f0c2a1b2c3d4e5f60702';
const OFF_TRIP = '64b7f0c2a1b2c3d4e5f60799';
const DAY = 86_400_000;
const photo = { buffer: Buffer.from('x'), mimetype: 'image/jpeg', size: 10 };
const fix = { latitude: 5.6, longitude: -0.1 };

const flaggedTrip = (over: Record<string, unknown> = {}) => ({
  id: TRIP,
  riderId: RIDER,
  stationId: STATION,
  zoneId: null,
  status: 'flagged',
  bookingIds: [B1, B2],
  bagCount: 4,
  startedAt: new Date(),
  geofenceRadiusM: 100,
  flagSeverity: 'minor',
  flaggedById: STAFF_A,
  flaggedAt: new Date(Date.now() - DAY),
  updatedAt: new Date(),
  appealCaseId: null,
  appealedAt: null,
  validation: { failed: ['SHORT_DWELL'], distanceAtPhotoM: 3 },
  ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  clearSettingsCache();
  db.systemSetting.findMany.mockResolvedValue([]);
  db.disposalTrip.findUnique.mockResolvedValue(flaggedTrip());
  db.disposalTrip.updateMany.mockResolvedValue({ count: 1 });
  db.disposalTrip.update.mockResolvedValue({});
  db.disposalTrip.findUniqueOrThrow.mockResolvedValue(flaggedTrip({ appealCaseId: CASE }));
  db.booking.findMany.mockResolvedValue([
    { id: B1, jobNumber: 'J1' },
    { id: B2, jobNumber: 'J2' },
  ]);
  db.paymentAllocation.findMany.mockResolvedValue([]);
  db.disposalTripEvidence.findMany.mockResolvedValue([]);
  db.disposalTripEvidence.count.mockResolvedValue(0);
  db.disposalTripEvidence.create.mockResolvedValue({ id: 'ev1', createdAt: new Date() });
  db.station.findUnique.mockResolvedValue({ name: 'Spintex' });
  db.supportCase.create.mockResolvedValue({ id: CASE, caseNumber: 'SC-TEST-000001' });
});

describe('rider view figures', () => {
  const ctx = {
    stationName: 'Spintex',
    bookings: [
      { id: B1, jobNumber: 'J1' },
      { id: B2, jobNumber: 'J2' },
    ],
    allocations: [
      { id: B1, status: 'allocated', riderSharePesewas: 3000, disputed: true, heldPesewas: 1200 },
      { id: B2, status: 'allocated', riderSharePesewas: 2500, disputed: false, heldPesewas: 0 },
    ],
    extraEvidence: [],
    appealCase: null,
    appealWindowDays: 7,
    payout: { minimumPesewas: 2000, runTime: null },
  };

  it('reads payable and held per job from the allocations and sums them', () => {
    const v = buildRiderTrip(flaggedTrip() as any, ctx);
    expect(v.jobs).toEqual([
      { bookingId: B1, jobNumber: 'J1', riderPayablePesewas: 3000, heldPesewas: 1200 },
      { bookingId: B2, jobNumber: 'J2', riderPayablePesewas: 2500, heldPesewas: 0 },
    ]);
    expect(v.riderPayableTotalPesewas).toBe(5500);
    expect(v.heldTotalPesewas).toBe(1200);
    expect(Number.isInteger(v.heldTotalPesewas)).toBe(true);
  });

  it('shows null payable and zero held when nothing is allocated or it was reversed', () => {
    const v = buildRiderTrip(flaggedTrip() as any, {
      ...ctx,
      allocations: [{ id: B2, status: 'reversed', riderSharePesewas: 2500, disputed: true, heldPesewas: 900 }],
    });
    expect(v.jobs.map(j => [j.riderPayablePesewas, j.heldPesewas])).toEqual([
      [null, 0],
      [null, 0],
    ]);
    expect(v.riderPayableTotalPesewas).toBe(0);
  });

  it('never carries staff ids or notes, keeps check codes and the station name', () => {
    const v: any = buildRiderTrip(
      flaggedTrip({ flagReason: 'staff note', verifiedBy: STAFF_A, disputedAmountPesewas: 99 }) as any,
      ctx,
    );
    for (const key of ['flaggedById', 'verifiedBy', 'flagReason', 'disputedAmountPesewas', 'validation']) {
      expect(v).not.toHaveProperty(key);
    }
    expect(v.checks).toEqual(['SHORT_DWELL']);
    expect(v.stationName).toBe('Spintex');
    expect(v.payout).toEqual({ minimumPesewas: 2000, runTime: null });
  });

  it('maps review states and resume rights', () => {
    expect(reviewStateOf({ status: 'flagged', flagSeverity: 'minor', flaggedById: null })).toBe('checking');
    expect(reviewStateOf({ status: 'flagged', flagSeverity: 'minor', flaggedById: STAFF_A })).toBe('flagged');
    expect(reviewStateOf({ status: 'flagged', flagSeverity: 'serious', flaggedById: STAFF_A })).toBe('blocked');
    expect(reviewStateOf({ status: 'rejected' })).toBe('blocked');
    expect(reviewStateOf({ status: 'verified' })).toBe('verified');
    expect(reviewStateOf({ status: 'at_site' })).toBeNull();
    expect(buildRiderTrip(flaggedTrip({ flagSeverity: 'serious' }) as any, ctx).canResume).toBe(false);
    expect(buildRiderTrip(flaggedTrip() as any, ctx).canResume).toBe(true);
  });

  it('exposes the appeal summary with the decision due date', () => {
    const due = new Date(Date.now() + 5 * DAY);
    const v = buildRiderTrip(
      flaggedTrip({ appealCaseId: CASE, appealedAt: new Date(), appealDueAt: due }) as any,
      { ...ctx, appealCase: { id: CASE, caseNumber: 'SC-1', status: 'assigned' } },
    );
    expect(v.appeal).toMatchObject({ caseId: CASE, status: 'under_review', decisionDueAt: due });
    expect(v.canAppeal).toBe(false);
  });

  it('is sent on the socket event instead of the raw row', async () => {
    db.disposalTrip.findFirst.mockResolvedValue(flaggedTrip());
    const view: any = await disposalServices.getMyActiveTrip(RIDER);
    expect(view.reviewState).toBe('flagged');
    expect(view).not.toHaveProperty('flaggedById');
  });
});

describe('appeal validation', () => {
  const parse = (body: unknown) =>
    disposalValidations.appealZodSchema.safeParse({ params: { id: TRIP }, body });

  it('needs a statement of 10 to 1000 characters and a trip job id', () => {
    expect(parse({ statement: 'too short' }).success).toBe(false);
    expect(parse({ statement: 'x'.repeat(1001) }).success).toBe(false);
    expect(parse({ statement: 'I disposed of the bags at the gate.' }).success).toBe(true);
    expect(parse({ statement: 'I disposed of the bags.', bookingId: 'nope' }).success).toBe(false);
  });
});

describe('appeal rules and ownership', () => {
  const input = { statement: 'I disposed of the bags at the gate.' };

  it('is 404 for another rider and 409 TRIP_NOT_FLAGGED for a verified trip', async () => {
    await expect(submitAppeal(TRIP, OTHER, input, [])).rejects.toMatchObject({ statusCode: 404 });
    db.disposalTrip.findUnique.mockResolvedValue(flaggedTrip({ status: 'verified' }));
    await expect(submitAppeal(TRIP, RIDER, input, [])).rejects.toMatchObject({
      statusCode: 409,
      code: 'TRIP_NOT_FLAGGED',
    });
  });

  it('refuses a job that is not on the trip and more than 3 photos', async () => {
    await expect(
      submitAppeal(TRIP, RIDER, { ...input, bookingId: OFF_TRIP }, []),
    ).rejects.toMatchObject({ statusCode: 400 });
    await expect(submitAppeal(TRIP, RIDER, input, [photo, photo, photo, photo])).rejects.toMatchObject({
      statusCode: 400,
    });
  });

  it('closes after risk.appealWindowDays from the flag (APPEAL_WINDOW_CLOSED)', async () => {
    db.disposalTrip.findUnique.mockResolvedValue(flaggedTrip({ flaggedAt: new Date(Date.now() - 8 * DAY) }));
    await expect(submitAppeal(TRIP, RIDER, input, [])).rejects.toMatchObject({
      statusCode: 409,
      code: 'APPEAL_WINDOW_CLOSED',
    });
    expect(db.supportCase.create).not.toHaveBeenCalled();
  });

  it('allows one appeal per flag (APPEAL_ALREADY_OPEN), also when the claim is lost', async () => {
    db.disposalTrip.findUnique.mockResolvedValue(flaggedTrip({ appealedAt: new Date(), appealCaseId: CASE }));
    await expect(submitAppeal(TRIP, RIDER, input, [])).rejects.toMatchObject({
      code: 'APPEAL_ALREADY_OPEN',
    });
    db.disposalTrip.findUnique.mockResolvedValue(flaggedTrip());
    db.disposalTrip.updateMany.mockResolvedValue({ count: 0 });
    await expect(submitAppeal(TRIP, RIDER, input, [])).rejects.toMatchObject({
      code: 'APPEAL_ALREADY_OPEN',
    });
    expect(db.supportCase.create).not.toHaveBeenCalled();
  });

  it('creates a disposal case linked to the jobs and a minor Compliance task', async () => {
    const result = await submitAppeal(TRIP, RIDER, input, [photo]);
    const data = db.supportCase.create.mock.calls[0][0].data;
    expect(data).toMatchObject({
      requesterId: RIDER,
      requesterRole: 'rider',
      category: 'disposal',
      bookingId: B1,
      bookingIds: [B2],
    });
    expect(supportTaskServices.createTask).toHaveBeenCalledWith(
      CASE,
      expect.objectContaining({ type: 'compliance_minor' }),
      expect.anything(),
      expect.anything(),
    );
    // Linked only while this claim still stands (same appealedAt as the claim).
    const [claim, link] = db.disposalTrip.updateMany.mock.calls.map((c: any[]) => c[0]);
    expect(claim.data).toMatchObject({ appealOutcome: null, appealCaseId: null });
    expect(link).toEqual({
      where: { id: TRIP, appealedAt: claim.data.appealedAt },
      data: { appealCaseId: CASE },
    });
    expect(result).toMatchObject({ caseId: CASE, status: 'under_review' });
    expect(result.decisionDueAt.getTime()).toBeGreaterThan(Date.now());
  });

  it('uses the serious task type for a serious flag and a single linked job when named', async () => {
    db.disposalTrip.findUnique.mockResolvedValue(flaggedTrip({ flagSeverity: 'serious' }));
    await submitAppeal(TRIP, RIDER, { ...input, bookingId: B2 }, []);
    expect(db.supportCase.create.mock.calls[0][0].data).toMatchObject({ bookingId: B2, bookingIds: [] });
    expect(supportTaskServices.createTask).toHaveBeenCalledWith(
      CASE,
      expect.objectContaining({ type: 'compliance_serious' }),
      expect.anything(),
      expect.anything(),
    );
  });
});

describe('extra evidence', () => {
  it('is only for a flagged trip of the rider', async () => {
    await expect(addExtraEvidence(TRIP, OTHER, photo, fix)).rejects.toMatchObject({ statusCode: 404 });
    db.disposalTrip.findUnique.mockResolvedValue(flaggedTrip({ status: 'verified' }));
    await expect(addExtraEvidence(TRIP, RIDER, photo, fix)).rejects.toMatchObject({
      code: 'TRIP_NOT_FLAGGED',
    });
  });

  it('is appended and never clears the flag, releases a hold or touches the trip', async () => {
    const out = await addExtraEvidence(TRIP, RIDER, photo, fix);
    expect(out.url).toBe('https://s3.test/evidence.jpg');
    expect(db.disposalTripEvidence.create).toHaveBeenCalledTimes(1);
    expect(db.disposalTrip.updateMany).not.toHaveBeenCalled();
    expect(db.disposalTrip.update).not.toHaveBeenCalled();
    expect(emitToUser).toHaveBeenCalledWith(RIDER, 'disposal:trip:updated', expect.anything());
  });
});

describe('independent decider', () => {
  const appealed = (over: Record<string, unknown> = {}) =>
    flaggedTrip({
      photoUrl: 'https://s3.test/p.jpg',
      appealCaseId: CASE,
      appealedAt: new Date(),
      ...over,
    });

  it('refuses the person who raised the flag when the flag is under appeal', async () => {
    db.disposalTrip.findUnique.mockResolvedValue(appealed());
    await expect(disposalServices.verifyTrip(TRIP, STAFF_A, 'cleared on review')).rejects.toMatchObject({
      statusCode: 409,
      code: 'INDEPENDENT_DECIDER_REQUIRED',
    });
    expect(db.disposalTrip.updateMany).not.toHaveBeenCalled();
  });

  it('records the appeal as upheld for the rider when another person clears it', async () => {
    db.disposalTrip.findUnique.mockResolvedValue(appealed());
    db.supportCase.findUnique.mockResolvedValue({ id: CASE, status: 'awaiting_internal' });
    db.supportCaseTask.updateMany.mockResolvedValue({ count: 1 });
    await disposalServices.verifyTrip(TRIP, STAFF_B, 'cleared on review');
    const data = db.disposalTrip.updateMany.mock.calls[0][0].data;
    expect(data).toMatchObject({ status: 'verified', appealOutcome: 'upheld' });
    expect(db.supportCaseTask.updateMany).toHaveBeenCalled();
  });

  it('does not restrict a flag without an appeal', async () => {
    db.disposalTrip.findUnique.mockResolvedValue(flaggedTrip({ photoUrl: 'https://s3.test/p.jpg' }));
    await disposalServices.verifyTrip(TRIP, STAFF_A, 'cleared on review');
    expect(db.disposalTrip.updateMany.mock.calls[0][0].data).not.toHaveProperty('appealOutcome');
  });
});

// E2E-38: a failed photo upload must not use up the rider's one appeal.
describe('appeal upload failure (E2E-38)', () => {
  const input = { statement: 'The site attendant asked me to wait outside.' };

  it('does not claim the appeal when the upload fails', async () => {
    (storeUpload as jest.Mock).mockRejectedValueOnce(new Error('storage down'));
    await expect(submitAppeal(TRIP, RIDER, input, [photo])).rejects.toThrow('storage down');
    expect(db.disposalTrip.updateMany).not.toHaveBeenCalled();
    expect(db.supportCase.create).not.toHaveBeenCalled();
  });

  it('gives the appeal back with a filter that matches a missing appealCaseId', async () => {
    db.supportCase.create.mockRejectedValue(new Error('db down'));
    await expect(submitAppeal(TRIP, RIDER, input, [])).rejects.toThrow('db down');
    const giveBack = db.disposalTrip.updateMany.mock.calls[1][0];
    expect(giveBack.where).not.toHaveProperty('appealCaseId');
    expect(giveBack.where.AND[0].OR).toEqual([
      { appealCaseId: null },
      { appealCaseId: { isSet: false } },
    ]);
    expect(giveBack.data).toMatchObject({ appealedAt: null, appealDueAt: null });
  });

  it('lets a stale claim without a case be taken again, but not a fresh one', async () => {
    const stale = new Date(Date.now() - 10 * 60_000);
    db.disposalTrip.findUnique.mockResolvedValue(flaggedTrip({ appealedAt: stale }));
    await expect(submitAppeal(TRIP, RIDER, input, [])).resolves.toMatchObject({ caseId: CASE });
    const claim = db.disposalTrip.updateMany.mock.calls[0][0];
    expect(claim.where.OR).toContainEqual(expect.objectContaining({ appealedAt: stale }));

    db.disposalTrip.findUnique.mockResolvedValue(flaggedTrip({ appealedAt: new Date() }));
    await expect(submitAppeal(TRIP, RIDER, input, [])).rejects.toMatchObject({
      code: 'APPEAL_ALREADY_OPEN',
    });
  });
});

// E2E-39: a flag needs the evidence first; an old flag without a photo is
// cleared back to at_site, never verified.
describe('flag before evidence (E2E-39)', () => {
  it('refuses a staff flag while the trip has no disposal photo', async () => {
    db.disposalTrip.findUnique.mockResolvedValue(flaggedTrip({ status: 'at_site', flaggedAt: null }));
    await expect(
      disposalServices.flagTrip(TRIP, STAFF_A, { severity: 'serious', reason: 'looks wrong' }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'EVIDENCE_REQUIRED' });
    expect(db.disposalTrip.updateMany).not.toHaveBeenCalled();
  });

  it('clears a photo-less flag back to at_site without verifying or marking payout eligible', async () => {
    db.disposalTrip.findUnique.mockResolvedValue(flaggedTrip({ flagSeverity: 'serious' }));
    await disposalServices.verifyTrip(TRIP, STAFF_B, 'flag raised before the photo');
    const call = db.disposalTrip.updateMany.mock.calls[0][0];
    expect(call.where).toMatchObject({ id: TRIP, status: 'flagged' });
    expect(call.data).toMatchObject({ status: 'at_site', flagSeverity: null, disputedAmountPesewas: null });
    expect(call.data).not.toHaveProperty('verifiedAt');
    const types = (recordJobEvent as jest.Mock).mock.calls.map(c => c[1].type);
    expect(types).toHaveLength(2); // one "cleared" event per job, nothing else
    expect(new Set(types).size).toBe(1);
    expect(onDisposalCleared).toHaveBeenCalledTimes(2);
  });

  it('still refuses to verify an at_site trip with no photo', async () => {
    db.disposalTrip.findUnique.mockResolvedValue(flaggedTrip({ status: 'at_site' }));
    await expect(disposalServices.verifyTrip(TRIP, STAFF_B, 'ok')).rejects.toMatchObject({
      statusCode: 409,
    });
  });
});
