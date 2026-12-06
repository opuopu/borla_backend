// AP-15d: candidate reasons grouped by check, ETA estimate, and the manual
// offer (a targeted offer, never a forced assignment).
jest.mock('@app/shared/prisma', () => ({
  __esModule: true,
  default: {
    booking: { findUnique: jest.fn() },
    jobOffer: { findFirst: jest.fn() },
  },
}));
jest.mock('@app/modules/dispatch/dispatch.offers.service', () => ({
  OFFER_STATUS: { pending: 'pending' },
  OFFER_ACCEPT_GRACE_MS: 3000,
}));
jest.mock('@app/modules/dispatch/dispatch.service', () => ({
  evaluateRidersForJob: jest.fn(),
}));
jest.mock('@app/modules/audit/audit.service', () => ({
  audit: { record: jest.fn().mockResolvedValue({}) },
}));

import prisma from '@app/shared/prisma';
import { evaluateRidersForJob } from '@app/modules/dispatch/dispatch.service';
import { audit } from '@app/modules/audit/audit.service';
import { sendManualOffer } from '@app/modules/dispatch/dispatch.manual';
import { candidateChecks, etaMinutesOf } from '@app/modules/dispatch/dispatch.checks';

const db = prisma as any;
const BOOKING = '64b7f0c2a1b2c3d4e5f60742';
const RIDER = '64b7f0c2a1b2c3d4e5f60701';
const input = {
  bookingId: BOOKING,
  riderId: RIDER,
  reason: 'Customer called twice',
  actor: { userId: '64b7f0c2a1b2c3d4e5f60799', role: 'admin' },
};
const openJob = { id: BOOKING, jobNumber: 'BB-1', status: 'pending', riderId: null, riderSearchStatus: 'active' };
const candidate = (over: Record<string, unknown> = {}) => ({
  riderId: RIDER, zoneId: 'z1', eligible: true, reasons: [], ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  db.booking.findUnique.mockResolvedValue(openJob);
  db.jobOffer.findFirst.mockResolvedValue(null);
  (evaluateRidersForJob as jest.Mock).mockResolvedValue({ riders: [candidate()] });
});

describe('candidate checks and ETA', () => {
  it('groups reason codes by check and never reports unset checks as passed', () => {
    const { checks } = candidateChecks(['LOW_WALLET', 'OFFLINE', 'OVER_WEIGHT']);
    expect(checks.wallet).toEqual({ status: 'fail', reasons: ['LOW_WALLET'] });
    expect(checks.availability.status).toBe('fail');
    expect(checks.capacity.reasons).toEqual(['OVER_WEIGHT']);
    expect(checks.account.status).toBe('pass');
    expect(checks.distance.status).toBe('not_checked');
    expect(checks.acceptance.status).toBe('not_checked');
  });
  it('estimates minutes from distance, null when unknown', () => {
    expect(etaMinutesOf(null)).toBeNull();
    expect(etaMinutesOf(5)).toBe(12);
    expect(etaMinutesOf(0)).toBe(1);
  });
});

describe('sendManualOffer', () => {
  const search = jest.fn();
  beforeEach(() => search.mockReset());

  it('sends one targeted offer and writes an audit row with the reason', async () => {
    search.mockResolvedValue({ status: 'offered' });
    db.jobOffer.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'o1' });
    const r = await sendManualOffer(input, search);
    expect(r.duplicate).toBe(false);
    expect(search).toHaveBeenCalledWith(BOOKING, expect.objectContaining({ riderId: RIDER, reason: input.reason }));
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'dispatch.manual_offer', reason: input.reason }));
  });
  it('refuses an ineligible rider with the reason codes and sends nothing', async () => {
    (evaluateRidersForJob as jest.Mock).mockResolvedValue({
      riders: [candidate({ eligible: false, reasons: ['LOW_WALLET'] })],
    });
    await expect(sendManualOffer(input, search)).rejects.toMatchObject({ statusCode: 409, code: 'RIDER_NOT_ELIGIBLE' });
    expect(search).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });
  it('refuses a rider who is not in the candidate pool', async () => {
    (evaluateRidersForJob as jest.Mock).mockResolvedValue({ riders: [] });
    await expect(sendManualOffer(input, search)).rejects.toMatchObject({ code: 'NOT_CANDIDATE' });
  });
  it('refuses a job that is assigned or no longer pending', async () => {
    db.booking.findUnique.mockResolvedValue({ ...openJob, status: 'accepted', riderId: 'x' });
    await expect(sendManualOffer(input, search)).rejects.toMatchObject({ code: 'JOB_NOT_OPEN' });
    expect(search).not.toHaveBeenCalled();
  });
  it('refuses while matching is paused or stopped', async () => {
    db.booking.findUnique.mockResolvedValue({ ...openJob, riderSearchStatus: 'paused_review' });
    await expect(sendManualOffer(input, search)).rejects.toMatchObject({ code: 'SEARCH_NOT_ACTIVE' });
  });
  it('returns the existing live offer on a double click', async () => {
    db.jobOffer.findFirst.mockResolvedValue({ id: 'o1' });
    const r = await sendManualOffer(input, search);
    expect(r).toMatchObject({ duplicate: true, offer: { id: 'o1' } });
    expect(search).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });
  it('treats a lost race as the first click\'s offer, and a refused step as a conflict', async () => {
    search.mockResolvedValue(null);
    db.jobOffer.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'o1' });
    expect(await sendManualOffer(input, search)).toMatchObject({ duplicate: true });
    search.mockResolvedValue({ status: 'refused', reasons: ['LIVE_OFFER_EXISTS'] });
    await expect(sendManualOffer(input, search)).rejects.toMatchObject({ code: 'LIVE_OFFER_EXISTS' });
  });
});
