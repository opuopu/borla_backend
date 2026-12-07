// BO-4 (BB-06, CD-134): institutional contracts and schedules.
// Contract approval guard (no self-approval, two different approvers, Founder
// or deputy on the contract step), immutable versions, prospective terms, and
// the uniqueness of schedule-occurrence keys.

jest.mock('@app/shared/prisma', () => ({
  __esModule: true,
  default: {
    approvalRequest: { findUnique: jest.fn(), updateMany: jest.fn(), create: jest.fn() },
    auditLog: { create: jest.fn() },
    institutionAccount: { findUnique: jest.fn(), updateMany: jest.fn() },
    institutionContract: { findUnique: jest.fn() },
    institutionContractVersion: { findUnique: jest.fn(), findFirst: jest.fn(), updateMany: jest.fn() },
    institutionSite: { count: jest.fn() },
  },
}));
jest.mock('@app/modules/settings/settings.service', () => ({
  getSetting: jest.fn(async (key: string) => (key === 'institutional.defaultRiderShareBps' ? 7500 : key === 'institutional.enabled' ? false : 50000)),
}));

import prisma from '@app/shared/prisma';
import { accessServices } from '@app/modules/access/access.service';
import { assertCanApprove } from '@app/modules/approvals/approval.service';
import {
  executeContractApproval,
  executeTermsApproval,
  institutionalContractServices,
} from '@app/modules/institutional/institutional.contract';
import {
  appliesFromOf,
  checkAccountTransition,
  occurrenceKey,
  occurrencesOf,
  termsProblems,
  versionInForce,
} from '@app/modules/institutional/institutional.rules';

const db = prisma as unknown as Record<string, Record<string, jest.Mock>>;

const IAM = '64b7f0c2a1b2c3d4e5f60001';
const IAM2 = '64b7f0c2a1b2c3d4e5f60002';
const FAP = '64b7f0c2a1b2c3d4e5f60003';
const FAP_DEPUTY = '64b7f0c2a1b2c3d4e5f60004';
const FND = '64b7f0c2a1b2c3d4e5f60005';
const CONTRACT = '64b7f0c2a1b2c3d4e5f6000a';
const VERSION = '64b7f0c2a1b2c3d4e5f6000b';
const ACCOUNT = '64b7f0c2a1b2c3d4e5f6000c';

const staff = (id: string, profiles: string[], deputy = false) =>
  accessServices.buildAccess({ id, role: 'sub_admin' }, { profiles, zoneIds: [], allZones: true, isFounderDeputy: deputy });

const payload = (excluded: string[]) => ({ contractId: CONTRACT, versionId: VERSION, version: 1, institutionId: ACCOUNT, excludedCheckerIds: excluded });
const termsRequest = { type: 'institutional.contract_terms', makerId: IAM, amountPesewas: null, payload: payload([IAM, IAM2]) };
const contractRequest = { type: 'institutional.contract', makerId: IAM, amountPesewas: null, payload: payload([IAM, IAM2, FAP]) };

const version = (over: Record<string, unknown> = {}) => ({
  id: VERSION,
  contractId: CONTRACT,
  institutionId: ACCOUNT,
  version: 1,
  status: 'DRAFT',
  effectiveFrom: '2027-01-01',
  effectiveTo: '2027-12-31',
  scope: 'Weekly pickup',
  siteIds: [],
  pricingModel: 'per_bag',
  tariffPesewas: 4000,
  riderShareBps: 7500,
  platformShareBps: 2500,
  splitOverrideReason: null,
  slaProfile: 'institutional',
  renewalNoticeDays: 60,
  draftedById: IAM,
  lastEditedById: IAM,
  termsApprovalId: null,
  contractApprovalId: null,
  appliesFrom: null,
  ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  db.institutionContract.findUnique.mockResolvedValue({ id: CONTRACT, institutionId: ACCOUNT, reference: 'CON-TEST' });
  db.institutionAccount.findUnique.mockResolvedValue({ id: ACCOUNT, zoneId: null, status: 'CONTRACT_DRAFT', contacts: [], documents: [] });
  db.institutionAccount.updateMany.mockResolvedValue({ count: 1 });
  db.institutionContractVersion.updateMany.mockResolvedValue({ count: 1 });
  db.auditLog.create.mockResolvedValue({});
});

describe('contract approval guard', () => {
  it('the maker cannot approve their own terms request', () => {
    // Even a maker who also holds the Finance Approver profile.
    expect(() => assertCanApprove(termsRequest, staff(IAM, ['IAM', 'FAP']), 50000)).toThrow(/own request/);
  });

  it('someone who drafted or edited the version cannot approve it, even if another person submitted it', () => {
    expect(() => assertCanApprove(termsRequest, staff(IAM2, ['IAM', 'FAP']), 50000)).toThrow(/another approver/);
  });

  it('an Account Manager cannot approve terms; a Finance Approver can', () => {
    expect(() => assertCanApprove(termsRequest, staff(IAM2, ['IAM']), 50000)).toThrow();
    expect(assertCanApprove(termsRequest, staff(FAP, ['FAP']), 50000)).toEqual({ founderRequired: false });
  });

  it('the contract step needs the Founder or a deputy', () => {
    expect(() => assertCanApprove(contractRequest, staff(FAP_DEPUTY, ['FAP']), 50000)).toThrow(/Founder/);
    expect(assertCanApprove(contractRequest, staff(FAP_DEPUTY, ['FAP'], true), 50000)).toEqual({ founderRequired: true });
    expect(assertCanApprove(contractRequest, staff(FND, ['FND']), 50000)).toEqual({ founderRequired: true });
  });

  it('whoever approved the terms cannot also approve the contract', () => {
    // FAP approved the terms and is a deputy: still refused on the second step.
    expect(() => assertCanApprove(contractRequest, staff(FAP, ['FAP'], true), 50000)).toThrow(/another approver/);
  });

  it('approving the terms opens the contract request with the terms approver excluded', async () => {
    db.institutionContractVersion.findUnique.mockResolvedValue(version({ status: 'PENDING_TERMS', termsApprovalId: 'req-1' }));
    db.approvalRequest.findUnique.mockResolvedValue(null);
    db.approvalRequest.create.mockImplementation(async ({ data }) => ({ id: 'req-2', ...data }));
    await executeTermsApproval({
      request: { id: 'req-1', payload: payload([IAM, IAM2]), makerId: IAM, makerRole: 'sub_admin', makerReason: 'please approve' },
      actor: { userId: FAP, role: 'sub_admin' },
    });
    const created = db.approvalRequest.create.mock.calls[0][0].data;
    expect(created.type).toBe('institutional.contract');
    expect(created.makerId).toBe(IAM);
    expect(created.payload.excludedCheckerIds).toEqual([IAM, IAM2, FAP]);
    expect(db.institutionContractVersion.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: VERSION, status: 'PENDING_TERMS', termsApprovalId: 'req-1' },
        data: expect.objectContaining({ status: 'PENDING_CONTRACT', contractApprovalId: 'req-2' }),
      }),
    );
  });

  it('a terms request that is not the open one of the version does nothing', async () => {
    db.institutionContractVersion.findUnique.mockResolvedValue(version({ status: 'PENDING_TERMS', termsApprovalId: 'other' }));
    await expect(
      executeTermsApproval({ request: { id: 'req-1', payload: payload([IAM]), makerId: IAM }, actor: { userId: FAP, role: 'sub_admin' } }),
    ).rejects.toThrow(/not the open terms request/);
    expect(db.approvalRequest.create).not.toHaveBeenCalled();
    expect(db.institutionContractVersion.updateMany).not.toHaveBeenCalled();
  });
});

describe('immutable contract versions', () => {
  const edit = (status: string) => {
    db.institutionContractVersion.findFirst.mockResolvedValue(version({ status, appliesFrom: '2027-01-01' }));
    return institutionalContractServices.updateDraftVersion(
      CONTRACT,
      VERSION,
      { tariffPesewas: 9999 },
      { userId: IAM, role: 'sub_admin' },
      staff(IAM, ['IAM']),
    );
  };

  it.each(['APPROVED', 'REJECTED'])('a %s version cannot be edited', async status => {
    await expect(edit(status)).rejects.toMatchObject({ statusCode: 409, code: 'CONTRACT_VERSION_IMMUTABLE' });
    expect(db.institutionContractVersion.updateMany).not.toHaveBeenCalled();
  });

  it('a version awaiting approval cannot be edited', async () => {
    db.approvalRequest.findUnique.mockResolvedValue({ id: 'req-1', status: 'PENDING' });
    db.institutionContractVersion.findFirst.mockResolvedValue(version({ status: 'PENDING_TERMS', termsApprovalId: 'req-1' }));
    await expect(
      institutionalContractServices.updateDraftVersion(CONTRACT, VERSION, { tariffPesewas: 1 }, { userId: IAM, role: 'sub_admin' }, staff(IAM, ['IAM'])),
    ).rejects.toMatchObject({ code: 'CONTRACT_VERSION_IMMUTABLE' });
    expect(db.institutionContractVersion.updateMany).not.toHaveBeenCalled();
  });

  it('a draft edit is written only while the row is still DRAFT', async () => {
    db.institutionContractVersion.findFirst.mockResolvedValue(version());
    db.institutionContractVersion.updateMany.mockResolvedValue({ count: 0 }); // submitted meanwhile
    await expect(
      institutionalContractServices.updateDraftVersion(CONTRACT, VERSION, { tariffPesewas: 4500 }, { userId: IAM, role: 'sub_admin' }, staff(IAM, ['IAM'])),
    ).rejects.toMatchObject({ code: 'CONTRACT_VERSION_IMMUTABLE' });
    expect(db.institutionContractVersion.updateMany.mock.calls[0][0].where).toEqual({ id: VERSION, status: 'DRAFT' });
  });

  it('approving twice changes nothing the second time', async () => {
    db.institutionContractVersion.findUnique.mockResolvedValue(version({ status: 'APPROVED', contractApprovalId: 'req-2', appliesFrom: '2027-01-01' }));
    const out = await executeContractApproval({ request: { id: 'req-2', payload: payload([]) }, actor: { userId: FND, role: 'super_admin' } });
    expect(out).toEqual({ versionId: VERSION, appliesFrom: '2027-01-01' });
    expect(db.institutionContractVersion.updateMany).not.toHaveBeenCalled();
    expect(db.institutionAccount.updateMany).not.toHaveBeenCalled();
  });

  it('approved terms never apply before the approval day, and an older version keeps its period', () => {
    expect(appliesFromOf('2027-01-01', '2027-02-10')).toBe('2027-02-10');
    expect(appliesFromOf('2027-03-01', '2027-02-10')).toBe('2027-03-01');
    const versions = [
      { id: 'v1', version: 1, status: 'APPROVED', appliesFrom: '2027-01-01', effectiveTo: null },
      { id: 'v2', version: 2, status: 'APPROVED', appliesFrom: '2027-06-01', effectiveTo: '2027-12-31' },
      { id: 'v3', version: 3, status: 'DRAFT', appliesFrom: null, effectiveTo: null },
    ];
    expect(versionInForce(versions, '2027-05-31')?.id).toBe('v1');
    expect(versionInForce(versions, '2027-06-01')?.id).toBe('v2');
    expect(versionInForce(versions, '2028-01-01')).toBeNull();
    expect(versionInForce(versions, '2026-12-31')).toBeNull();
  });

  it('a split other than 75/25 needs a reason and must add up to 100%', () => {
    const base = { effectiveFrom: '2027-01-01', pricingModel: 'per_bag', tariffPesewas: 4000, slaProfile: 'institutional' };
    expect(termsProblems({ ...base, riderShareBps: 7500, platformShareBps: 2500 }, 7500)).toEqual([]);
    expect(termsProblems({ ...base, riderShareBps: 8000, platformShareBps: 2000 }, 7500)).toHaveLength(1);
    expect(termsProblems({ ...base, riderShareBps: 8000, platformShareBps: 2000, splitOverrideReason: 'Board decision' }, 7500)).toEqual([]);
    expect(termsProblems({ ...base, riderShareBps: 8000, platformShareBps: 2500 }, 7500)).toHaveLength(1);
    expect(termsProblems({ ...base, tariffPesewas: 40.5, riderShareBps: 7500, platformShareBps: 2500 }, 7500)).toHaveLength(1);
  });
});

describe('schedule occurrences', () => {
  const schedule = {
    id: 'sched-1',
    frequency: 'weekly',
    weekdays: [1, 3, 5],
    dayOfMonth: null,
    startDate: '2027-01-01',
    endDate: null,
    windowStart: '08:00',
    windowEnd: '10:00',
    expectedBags: 12,
    vehicleRequirement: 'tricycle',
    active: true,
    exceptions: [
      { date: '2027-01-06', action: 'skip', reason: 'Public holiday' },
      // Monday moved onto a day that already has its own occurrence.
      { date: '2027-01-11', action: 'move', moveTo: '2027-01-13' },
    ],
  };

  it('every occurrence has a different key, also when two fall on one day', () => {
    const list = occurrencesOf(schedule, '2027-01-01', '2027-03-31');
    expect(list.length).toBeGreaterThan(30);
    expect(new Set(list.map(o => o.key)).size).toBe(list.length);
    const onThe13th = list.filter(o => o.date === '2027-01-13');
    expect(onThe13th.map(o => o.key).sort()).toEqual(['sched-1:2027-01-11', 'sched-1:2027-01-13']);
  });

  it('the key is the schedule plus the planned day and survives a move or a skip', () => {
    const list = occurrencesOf(schedule, '2027-01-04', '2027-01-17');
    const moved = list.find(o => o.status === 'moved');
    expect(moved).toMatchObject({ key: occurrenceKey('sched-1', '2027-01-11'), plannedDate: '2027-01-11', date: '2027-01-13' });
    expect(list.find(o => o.status === 'skipped')).toMatchObject({ key: 'sched-1:2027-01-06', reason: 'Public holiday' });
  });

  it('asking again, or with an overlapping window, gives the same keys', () => {
    const a = occurrencesOf(schedule, '2027-01-01', '2027-01-31').map(o => o.key);
    const b = occurrencesOf(schedule, '2027-01-01', '2027-01-31').map(o => o.key);
    const c = occurrencesOf(schedule, '2027-01-15', '2027-02-15').map(o => o.key);
    expect(a).toEqual(b);
    const overlap = occurrencesOf(schedule, '2027-01-15', '2027-01-31').map(o => o.key);
    expect(a.filter(k => c.includes(k))).toEqual(overlap);
  });

  it('keys of two schedules never collide, and an inactive schedule gives nothing', () => {
    const other = { ...schedule, id: 'sched-2' };
    const keys = [...occurrencesOf(schedule, '2027-01-01', '2027-01-31'), ...occurrencesOf(other, '2027-01-01', '2027-01-31')].map(o => o.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(occurrencesOf({ ...schedule, active: false }, '2027-01-01', '2027-01-31')).toEqual([]);
  });

  it('bags above the nominal vehicle load are flagged, not refused', () => {
    expect(occurrencesOf(schedule, '2027-01-01', '2027-01-02')[0].overNominalCapacity).toBe(true);
  });
});

describe('account state machine and the switch', () => {
  const base = { reason: null, hasApprovedContract: true, hasContractInForce: true };
  it('an account cannot be activated while institutional services are off', () => {
    expect(checkAccountTransition({ ...base, from: 'APPROVED', to: 'ACTIVE', enabled: false })).toMatchObject({ ok: false, code: 'INSTITUTIONAL_NOT_LIVE' });
    expect(checkAccountTransition({ ...base, from: 'APPROVED', to: 'ACTIVE', enabled: true })).toEqual({ ok: true });
  });
  it('steps cannot be skipped and approval needs an approved contract', () => {
    expect(checkAccountTransition({ ...base, from: 'PROSPECT', to: 'ACTIVE', enabled: true }).ok).toBe(false);
    expect(checkAccountTransition({ ...base, from: 'CONTRACT_DRAFT', to: 'APPROVED', enabled: false, hasApprovedContract: false }).ok).toBe(false);
    expect(checkAccountTransition({ ...base, from: 'ACTIVE', to: 'SUSPENDED', enabled: true }).ok).toBe(false); // no reason
    expect(checkAccountTransition({ ...base, from: 'CLOSED', to: 'ACTIVE', enabled: true }).ok).toBe(false);
  });
});
