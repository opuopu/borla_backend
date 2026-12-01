// P1-MON-HUB4 (CD-119): two-person close of a refund the Hubtel Refund API
// answered "nothing left to refund" for. Core rules: the wait, no
// self-approval, a `Paid` status refuses the close, the close posts once, and
// a `Refunded` status completes the refund the normal way.
jest.mock('@app/shared/prisma', () => {
  const { createFakePrisma } = require('./helpers/fakePrisma');
  // Lenient null matching: the fake ledger relies on it. The empty-field
  // guard itself (`unset`) is covered by null-match.test.ts.
  return { __esModule: true, default: createFakePrisma() };
});
jest.mock('../src/app/modules/settings/settings.service', () => ({
  ...jest.requireActual('../src/app/modules/settings/settings.service'),
  getSetting: jest.fn(),
}));
jest.mock('../src/app/modules/payments/payment.service', () => ({
  ...jest.requireActual('../src/app/modules/payments/payment.service'),
  fetchCollectionStatus: jest.fn(),
}));
jest.mock('../src/app/modules/supportCases/supportCase.service', () => ({
  __esModule: true,
  newCaseNumber: () => 'SC-TEST-1',
  initialDue: async () => ({}),
  addEvent: jest.fn(async () => undefined),
}));

import prisma from '@app/shared/prisma';
import { accessServices } from '../src/app/modules/access/access.service';
import { approvalServices } from '../src/app/modules/approvals/approval.service';
import { ACCOUNT } from '../src/app/modules/ledger/ledger.constants';
import { customerAccount, platformAccount, postJournal } from '../src/app/modules/ledger/ledger.service';
import { fetchCollectionStatus } from '../src/app/modules/payments/payment.service';
import { getSetting } from '../src/app/modules/settings/settings.service';
import { nothingLeftSince, refundServices } from '../src/app/modules/refunds/refund.service';
// Registers the `refund.close_confirmed` executor.
import '../src/app/modules/refunds/refund.route';
import { acc } from './helpers/fakePrisma';

const db = prisma as any;
const T = () => db.__tables as Record<string, any[]>;
const setting = getSetting as jest.Mock;
const hubtel = fetchCollectionStatus as jest.Mock;

const MAKER = '64b7f0c2a1b2c3d4e5f60001';
const CHECKER = '64b7f0c2a1b2c3d4e5f60002';
const CUSTOMER = '64b7f0c2a1b2c3d4e5f60a01';
const BOOKING = '64b7f0c2a1b2c3d4e5f60a02';
const REFUND = `refund:${BOOKING}:auto_unassigned:t1`;
const ORDER = 'c'.repeat(32);
const HOUR = 3_600_000;

const access = (id: string, profiles: string[]) =>
  accessServices.buildAccess({ id, role: 'sub_admin' }, { profiles, zoneIds: [], allZones: true, isFounderDeputy: false });
const maker = { userId: MAKER, role: 'sub_admin', ip: null };
const checker = { userId: CHECKER, role: 'sub_admin', ip: null };
const makerAccess = access(MAKER, ['FAN', 'FAP']);
const checkerAccess = access(CHECKER, ['FAP']);

const refund = () => T().refund.find(r => r.id === REFUND)!;
const paidJournals = () => T().ledgerJournal.filter(j => j.id === `${REFUND}:paid`);
const payable = () => db.__balance(acc.customer(CUSTOMER, ACCOUNT.refundPayable.code));
const request = () => T().approvalRequest[0];

const seed = async (hoursAgo: number) => {
  const answeredAt = new Date(Date.now() - hoursAgo * HOUR);
  T().booking.push({ id: BOOKING, userId: CUSTOMER, isRefunded: false });
  T().transaction.push({
    id: 't1', reference: 'BKpay1', clientReference: 'BKpay1', type: 'RIDE_PAYMENT', status: 'success',
    userId: CUSTOMER, bookingId: BOOKING, amountPesewas: 4800, hubtelId: ORDER,
  });
  T().refund.push({
    id: REFUND, bookingId: BOOKING, customerId: CUSTOMER, transactionId: 't1', kind: 'auto_unassigned',
    amountPesewas: 4800, status: 'processing', reason: 'No rider', providerRoute: 'refundApi',
    providerReference: ORDER, refundApiOrderId: ORDER, providerSentAt: answeredAt, nothingLeftAt: answeredAt,
    failureReason: 'Refund API 4000: Hubtel says nothing is left to refund on this payment',
  });
  await postJournal(db, {
    id: 'seed:refund-payable',
    kind: 'momo_received',
    actor: { type: 'system' },
    legs: [
      { account: platformAccount(ACCOUNT.providerCollection), side: 'DEBIT', amountPesewas: 4800 },
      { account: customerAccount(ACCOUNT.refundPayable, CUSTOMER), side: 'CREDIT', amountPesewas: 4800 },
    ],
  });
};

/** A close request made straight in the approvals module (no maker-step check). */
const makeRequest = async (payload: Record<string, unknown> = {}) => {
  const { request: made } = await approvalServices.createRequest(
    {
      type: 'refund.close_confirmed',
      payload: { refundId: REFUND, providerEvidence: 'HUB-CASE-4411', note: 'Refunded from the Hubtel portal', ...payload },
      amountPesewas: 4800,
      entityType: 'refund',
      entityId: REFUND,
      reason: 'Refunded from the Hubtel portal',
      idempotencyKey: 'refund-close:key-00001',
    },
    maker as never,
    makerAccess,
  );
  return made.id as string;
};
const approve = (id: string) => approvalServices.decide(id, 'approve', undefined, checker as never, checkerAccess);

beforeEach(() => {
  for (const k of Object.keys(T())) T()[k].length = 0;
  setting.mockReset();
  setting.mockImplementation(async (key: string) =>
    key === 'approvals.founderThresholdPesewas' ? 50_000 : key === 'refund.closeConfirmed.minWaitHours' ? 24 : undefined,
  );
  hubtel.mockReset();
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('refund.close_confirmed', () => {
  it('is refused before the wait has passed, at the maker step and at execution', async () => {
    await seed(23);
    await expect(refundServices.prepareCloseConfirmed(REFUND, maker, 'refund-close:key-00001')).rejects.toMatchObject({
      statusCode: 409,
      code: 'REFUND_CLOSE_WAIT',
    });
    const out = await approve(await makeRequest());
    expect(out).toMatchObject({ status: 'APPROVED' });
    expect(out.executionError).toMatch(/24 hours/);
    expect(hubtel).not.toHaveBeenCalled();
    expect(refund().status).toBe('processing');
    expect(paidJournals()).toHaveLength(0);
  });

  it('is only for a processing refund with the nothing-left answer', async () => {
    await seed(30);
    expect(nothingLeftSince(refund())).toBeInstanceOf(Date);
    expect(nothingLeftSince({ ...refund(), failureReason: null })).toBeNull();
    expect(nothingLeftSince({ ...refund(), status: 'failed' })).toBeNull();
    expect(nothingLeftSince({ ...refund(), providerRoute: 'sendMoney' })).toBeNull();
    // A row from before `nothingLeftAt` counts from the send.
    expect(nothingLeftSince({ ...refund(), nothingLeftAt: undefined })).toEqual(refund().providerSentAt);
    refund().failureReason = 'Hubtel refused the refund (4101); pay by hand';
    await expect(refundServices.prepareCloseConfirmed(REFUND, maker, 'refund-close:key-00001')).rejects.toMatchObject({
      statusCode: 409,
      code: 'REFUND_CLOSE_NOT_ELIGIBLE',
    });
  });

  it('refuses self-approval', async () => {
    await seed(30);
    hubtel.mockResolvedValue({ status: 'Unpaid' });
    const id = await makeRequest();
    await expect(approvalServices.decide(id, 'approve', undefined, maker as never, makerAccess)).rejects.toMatchObject({
      statusCode: 403,
    });
    expect(request().status).toBe('PENDING');
    // The executor refuses the maker too, whatever called it.
    await expect(refundServices.executeCloseConfirmed(request(), maker)).rejects.toMatchObject({ statusCode: 403 });
    expect(refund().status).toBe('processing');
    expect(paidJournals()).toHaveLength(0);
  });

  it('refuses the close while Hubtel reads Paid and opens one Finance case', async () => {
    await seed(30);
    hubtel.mockResolvedValue({ status: 'Paid', amount: 48 });
    const id = await makeRequest();
    const out = await approve(id);
    expect(out).toMatchObject({ status: 'APPROVED' });
    expect(out.executionError).toMatch(/still reads this payment as Paid/);
    expect(refund()).toMatchObject({ status: 'processing' });
    expect(refund().closeApprovalId).toBeUndefined();
    expect(paidJournals()).toHaveLength(0);
    expect(payable()).toBe(4800);
    expect(T().supportCase).toHaveLength(1);
    expect(T().supportCase[0]).toMatchObject({ category: 'payment', priority: 'high', bookingId: BOOKING });

    // A retry reads Hubtel again and is refused again; still one case.
    await approvalServices.retryExecution(id, checker as never, checkerAccess);
    expect(T().supportCase).toHaveLength(1);
    expect(paidJournals()).toHaveLength(0);
  });

  it('refuses the close when Hubtel gives no answer or no status', async () => {
    await seed(30);
    hubtel.mockRejectedValueOnce(new Error('timeout'));
    const id = await makeRequest();
    expect((await approve(id)).executionError).toMatch(/did not answer/);
    hubtel.mockResolvedValueOnce(null);
    expect((await approvalServices.retryExecution(id, checker as never, checkerAccess)).executionError).toMatch(/no status/);
    expect(refund().status).toBe('processing');
    expect(paidJournals()).toHaveLength(0);
  });

  it('closes once: one ledger entry, evidence on the row, repeats change nothing', async () => {
    await seed(30);
    hubtel.mockResolvedValue({ status: 'Unpaid' });
    await refundServices.prepareCloseConfirmed(REFUND, maker, 'refund-close:key-00001');
    const id = await makeRequest({ providerEvidence: '  HUB-CASE-4411  ' });
    const out = await approve(id);
    expect(out).toMatchObject({ status: 'EXECUTED' });
    expect(out.executionResult).toMatchObject({ status: 'succeeded', outcome: 'closed_by_provider_evidence' });
    expect(refund()).toMatchObject({
      status: 'succeeded',
      closeEvidence: 'HUB-CASE-4411',
      closeNote: 'Refunded from the Hubtel portal',
      closeApprovalId: id,
      providerReference: ORDER,
    });
    expect(refund().refundApiRecheck).toBeUndefined();
    expect(paidJournals()).toHaveLength(1);
    expect(payable()).toBe(0);
    expect(T().booking[0].isRefunded).toBe(true);
    expect(T().auditLog.filter(a => a.action === 'refund.closed_confirmed')).toHaveLength(1);

    // Re-runs (crash recovery, retry, two at once) post nothing more.
    const again = await Promise.all([
      refundServices.executeCloseConfirmed(request(), checker),
      refundServices.executeCloseConfirmed(request(), checker),
    ]);
    expect(again[0]).toMatchObject({ outcome: 'closed_by_provider_evidence' });
    await approvalServices.retryExecution(id, checker as never, checkerAccess);
    expect(paidJournals()).toHaveLength(1);
    expect(payable()).toBe(0);
    expect(T().auditLog.filter(a => a.action === 'refund.closed_confirmed')).toHaveLength(1);
  });

  it('two executions at the same moment claim the refund once', async () => {
    await seed(30);
    hubtel.mockResolvedValue({ status: 'Unpaid' });
    await makeRequest();
    const req = { ...request(), status: 'APPROVED' };
    await Promise.all([
      refundServices.executeCloseConfirmed(req, checker),
      refundServices.executeCloseConfirmed(req, checker),
    ]);
    expect(refund().status).toBe('succeeded');
    expect(paidJournals()).toHaveLength(1);
    expect(payable()).toBe(0);
  });

  it('Refunded at Hubtel: completed the normal way, no close stored', async () => {
    await seed(30);
    hubtel.mockResolvedValue({ status: 'Refunded', amount: 48 });
    const out = await approve(await makeRequest());
    expect(out).toMatchObject({ status: 'EXECUTED' });
    expect(out.executionResult).toMatchObject({ status: 'succeeded', outcome: 'refunded_at_provider' });
    expect(refund().status).toBe('succeeded');
    expect(refund().closeApprovalId).toBeUndefined();
    expect(paidJournals()).toHaveLength(1);
    expect(payable()).toBe(0);
  });

  it('reads the status word without case; a word Hubtel does not document closes nothing', async () => {
    await seed(30);
    hubtel.mockResolvedValueOnce({ status: ' PAID ' });
    const id = await makeRequest();
    expect((await approve(id)).executionError).toMatch(/still reads this payment as Paid/);
    hubtel.mockResolvedValueOnce({ status: 'Success' });
    expect((await approvalServices.retryExecution(id, checker as never, checkerAccess)).executionError).toMatch(
      /not understood/,
    );
    expect(refund().status).toBe('processing');
    expect(paidJournals()).toHaveLength(0);
    expect(payable()).toBe(4800);
  });

  it('refuses a request whose entity or amount is not this refund', async () => {
    await seed(30);
    hubtel.mockResolvedValue({ status: 'Unpaid' });
    await makeRequest();
    for (const forged of [{ amountPesewas: 100 }, { entityId: 'refund:other' }, { entityType: null }]) {
      await expect(
        refundServices.executeCloseConfirmed({ ...request(), ...forged }, checker),
      ).rejects.toMatchObject({ statusCode: 409, code: 'REFUND_CLOSE_REQUEST_MISMATCH' });
    }
    expect(hubtel).not.toHaveBeenCalled();
    expect(refund().status).toBe('processing');
    expect(paidJournals()).toHaveLength(0);
  });

  it('Refunded with another amount closes nothing', async () => {
    await seed(30);
    hubtel.mockResolvedValue({ status: 'Refunded', amount: 40 });
    const out = await approve(await makeRequest());
    expect(out).toMatchObject({ status: 'APPROVED' });
    expect(out.executionError).toMatch(/not the refund amount/);
    expect(refund().status).toBe('processing');
    expect(paidJournals()).toHaveLength(0);
  });
});
