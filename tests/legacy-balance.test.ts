// P1-MON-7 / CD-76: legacy wallet balances. Sensitive money code, tested on
// purpose: the split must reconcile, deposits never become earnings, the
// opening journal posts once and only for the approved classification, and a
// release never exceeds the held amount.
const mockTx: any = {};
jest.mock('@app/shared/prisma', () => ({
  __esModule: true,
  default: { $transaction: (fn: (tx: unknown) => unknown) => fn(mockTx) },
}));

import { postRiderCommissionWriteOff } from '@app/modules/ledger/ledger.postings';
import {
  assertSplitReconciles,
  executeLegacyApproval,
  openingLegs,
  suggestSplit,
} from '@app/modules/ledger/legacy.service';

type Row = Record<string, any>;
const RIDER = '64b7f0c2a1b2c3d4e5f60011';
const WALLET = '64b7f0c2a1b2c3d4e5f60022';
const REVIEW = `legacy:${WALLET}`;

const history = (o: Partial<Record<string, number>> = {}) => ({
  topUpsPesewas: 0,
  rideEarningsPesewas: 0,
  bonusesPesewas: 0,
  commissionPesewas: 0,
  withdrawalsPesewas: 0,
  pendingPesewas: 0,
  pendingCount: 0,
  transactionCount: 0,
  ...o,
});

const setup = (review: Row) => {
  const journals = new Map<string, Row>();
  const accounts = new Map<string, Row>();
  const allocations = new Map<string, Row>();
  const reviews = new Map<string, Row>([[review.id, review]]);
  const bal = (code: string, owner = `rider:${RIDER}`) => accounts.get(`${owner}:${code}:GHS`)?.balancePesewas ?? 0;
  Object.assign(mockTx, {
    legacyBalanceReview: {
      findUnique: async ({ where }: any) => reviews.get(where.id) ?? null,
      updateMany: async ({ where, data }: any) => {
        const r = reviews.get(where.id);
        if (!r) return { count: 0 };
        if (where.status && r.status !== where.status) return { count: 0 };
        if (where.approvalRequestId && r.approvalRequestId !== where.approvalRequestId) return { count: 0 };
        if (where.heldOutstandingPesewas && r.heldOutstandingPesewas < where.heldOutstandingPesewas.gte) return { count: 0 };
        for (const [k, v] of Object.entries(data)) {
          r[k] = v && typeof v === 'object' && 'decrement' in (v as Row) ? r[k] - (v as Row).decrement : v;
        }
        return { count: 1 };
      },
    },
    ledgerJournal: {
      findUnique: async ({ where }: any) => journals.get(where.id) ?? null,
      create: async ({ data }: any) => {
        if (journals.has(data.id)) throw Object.assign(new Error('dup'), { code: 'P2002' });
        journals.set(data.id, data);
        return data;
      },
    },
    ledgerAccount: {
      // Same as Prisma: create with the given balance, else apply the increment.
      upsert: async ({ where, create, update }: any) => {
        const a = accounts.get(where.id);
        if (!a) accounts.set(where.id, { ...create, balancePesewas: create.balancePesewas ?? 0 });
        else if (update?.balancePesewas?.increment) a.balancePesewas += update.balancePesewas.increment;
        const r = accounts.get(where.id)!;
        return { id: where.id, balancePesewas: r.balancePesewas };
      },
      updateMany: async ({ where, data }: any) => {
        const a = accounts.get(where.id);
        if (!a || a.balancePesewas < where.balancePesewas.gte) return { count: 0 };
        a.balancePesewas += data.balancePesewas.increment;
        return { count: 1 };
      },
      update: async ({ where, data }: any) => {
        const a = accounts.get(where.id)!;
        a.balancePesewas += data.balancePesewas.increment;
        return a;
      },
      findUniqueOrThrow: async ({ where }: any) => accounts.get(where.id),
      findUnique: async ({ where }: any) => accounts.get(where.id) ?? null,
    },
    ledgerEntry: { createMany: async () => ({ count: 0 }) },
    paymentAllocation: {
      create: async ({ data }: any) => {
        if (allocations.has(data.id)) throw Object.assign(new Error('dup'), { code: 'P2002' });
        allocations.set(data.id, { ...data });
        return data;
      },
      findUnique: async ({ where }: any) => (allocations.has(where.id) ? { ...allocations.get(where.id) } : null),
      findMany: async ({ where }: any) =>
        [...allocations.values()].filter(
          a => a.riderId === where.riderId && !a.disputed && a.commissionOutstandingPesewas > 0,
        ),
      updateMany: async ({ where, data }: any) => {
        const a = allocations.get(where.id);
        if (!a || a.commissionOutstandingPesewas !== where.commissionOutstandingPesewas) return { count: 0 };
        Object.assign(a, data);
        return { count: 1 };
      },
    },
    auditLog: { create: async () => ({}) },
  });
  return { journals, accounts, allocations, reviews, bal };
};

const ctx = (requestId: string, payload: Row, amountPesewas: number, type = 'ledger.legacy_opening') => ({
  request: {
    id: requestId,
    type,
    payload,
    amountPesewas,
    currency: 'GHS',
    entityType: 'legacy_balance_review',
    entityId: REVIEW,
    makerId: 'maker',
    checkerId: 'checker',
  },
  actor: { userId: '64b7f0c2a1b2c3d4e5f60099', role: 'sub_admin' },
});

const submitted = (balance: number, extra: Row = {}) => ({
  id: REVIEW,
  walletId: WALLET,
  riderId: RIDER,
  currency: 'GHS',
  legacyBalancePesewas: balance,
  status: 'submitted',
  approvalRequestId: 'req1',
  legacyJournalId: null,
  heldOutstandingPesewas: 0,
  releaseRequestIds: [],
  ...extra,
});

describe('legacy balance split (CD-76)', () => {
  it('suggests deposits first, then explained earnings, the rest held; always reconciles', () => {
    const s = suggestSplit(10000, history({ topUpsPesewas: 3000, rideEarningsPesewas: 9000, withdrawalsPesewas: 4000 }));
    expect(s).toEqual({ earningsPesewas: 5000, depositsPesewas: 3000, heldPesewas: 2000, commissionOwedPesewas: 0 });
    expect(assertSplitReconciles(10000, s)).toBe(10000);
  });

  it('treats a negative balance as commission owed', () => {
    expect(suggestSplit(-1500, history())).toEqual({
      earningsPesewas: 0,
      depositsPesewas: 0,
      heldPesewas: 0,
      commissionOwedPesewas: 1500,
    });
  });

  it('rejects a split that does not reconcile or is not whole pesewas', () => {
    expect(() =>
      assertSplitReconciles(5000, { earningsPesewas: 5000, depositsPesewas: 1, heldPesewas: 0, commissionOwedPesewas: 0 }),
    ).toThrow(/does not reconcile/);
    expect(() =>
      assertSplitReconciles(5000, { earningsPesewas: 4999.5, depositsPesewas: 0.5, heldPesewas: 0, commissionOwedPesewas: 0 }),
    ).toThrow(/whole number/);
    expect(() =>
      assertSplitReconciles(0, { earningsPesewas: 0, depositsPesewas: 0, heldPesewas: 0, commissionOwedPesewas: 0 }),
    ).toThrow(/Nothing/);
  });

  it('builds balanced legs with deposits in the operating wallet, not earnings', () => {
    const legs = openingLegs(RIDER, { earningsPesewas: 4000, depositsPesewas: 3000, heldPesewas: 1000, commissionOwedPesewas: 500 });
    const debit = legs.filter(l => l.side === 'DEBIT').reduce((a, l) => a + l.amountPesewas, 0);
    const credit = legs.filter(l => l.side === 'CREDIT').reduce((a, l) => a + l.amountPesewas, 0);
    expect(debit).toBe(credit);
    expect(legs.find(l => l.account.def.code === 'OPERATING_AVAILABLE')?.amountPesewas).toBe(3000);
    expect(legs.find(l => l.account.def.code === 'WITHDRAWABLE_EARNINGS')?.amountPesewas).toBe(4000);
  });
});

describe('legacy opening executor', () => {
  const split = { earningsPesewas: 4000, depositsPesewas: 3000, heldPesewas: 1000, commissionOwedPesewas: 500 };
  const payload = { action: 'open', reviewId: REVIEW, ...split };

  it('posts the approved classification once and recovers the legacy debt at once (CD-54)', async () => {
    const s = setup(submitted(7500));
    const r1: any = await executeLegacyApproval(ctx('req1', payload, 8500) as any);
    expect(r1.created).toBe(true);
    // 4000 earnings credited, then the 500 debt recovered from them.
    expect(s.bal('WITHDRAWABLE_EARNINGS')).toBe(3500);
    expect(s.bal('OPERATING_AVAILABLE')).toBe(3000);
    expect(s.bal('EARNINGS_HELD')).toBe(1000);
    expect(s.bal('COMMISSION_RECEIVABLE')).toBe(0);
    expect(s.allocations.get(`legacy:${WALLET}`)?.commissionOutstandingPesewas).toBe(0);
    expect(s.reviews.get(REVIEW)).toMatchObject({ status: 'posted', heldOutstandingPesewas: 1000 });

    // A re-run after a crash changes nothing.
    const r2: any = await executeLegacyApproval(ctx('req1', payload, 8500) as any);
    expect(r2.created).toBe(false);
    expect(s.bal('WITHDRAWABLE_EARNINGS')).toBe(3500);
  });

  it('refuses an override classification approved under the normal type', async () => {
    setup(submitted(7500));
    await expect(
      executeLegacyApproval(ctx('req1', { ...payload, override: true }, 8500) as any),
    ).rejects.toThrow(/override approval type/);
    await expect(
      executeLegacyApproval(ctx('req1', payload, 8500, 'ledger.legacy_release') as any),
    ).rejects.toThrow(/does not match the approval type/);
  });

  it('writes off a legacy debt with the wallet id as the journal booking id', async () => {
    const s = setup(submitted(-500));
    await executeLegacyApproval(
      ctx('req1', { action: 'open', reviewId: REVIEW, earningsPesewas: 0, depositsPesewas: 0, heldPesewas: 0, commissionOwedPesewas: 500 }, 500) as any,
    );
    expect(s.bal('COMMISSION_RECEIVABLE')).toBe(500);
    await postRiderCommissionWriteOff(mockTx, { bookingId: `legacy:${WALLET}`, approvalId: 'wo1', actor: { type: 'staff', id: 'x' } } as any);
    expect(s.bal('COMMISSION_RECEIVABLE')).toBe(0);
    expect(s.journals.get(`writeoff:rider:legacy:${WALLET}`)?.bookingId).toBe(WALLET);
  });

  it('refuses a superseded request, a changed amount and an unreversed old opening journal', async () => {
    setup(submitted(7500, { approvalRequestId: 'req2' }));
    await expect(executeLegacyApproval(ctx('req1', payload, 8500) as any)).rejects.toThrow(/superseded/);

    setup(submitted(7500));
    await expect(executeLegacyApproval(ctx('req1', payload, 9000) as any)).rejects.toThrow(/amount does not match/);

    const s = setup(submitted(7500, { legacyJournalId: `opening:${WALLET}` }));
    s.journals.set(`opening:${WALLET}`, { id: `opening:${WALLET}` });
    await expect(executeLegacyApproval(ctx('req1', payload, 8500) as any)).rejects.toThrow(/Reverse the unreviewed/);
  });

  it('releases a held amount at most up to what is outstanding, only for linked requests', async () => {
    const s = setup(submitted(7500, { releaseRequestIds: ['rel1', 'rel2'] }));
    await executeLegacyApproval(ctx('req1', payload, 8500) as any);
    const release = { action: 'release', reviewId: REVIEW, destination: 'withdrawable' };
    const REL = 'ledger.legacy_release';
    await executeLegacyApproval(ctx('rel1', release, 600, REL) as any);
    expect(s.bal('EARNINGS_HELD')).toBe(400);
    expect(s.bal('WITHDRAWABLE_EARNINGS')).toBe(4100);
    await expect(executeLegacyApproval(ctx('rel2', release, 500, REL) as any)).rejects.toThrow(/larger than the held/);
    await expect(executeLegacyApproval(ctx('rel9', release, 100, REL) as any)).rejects.toThrow(/through the legacy balance review/);
    // Same request again: idempotent.
    const again: any = await executeLegacyApproval(ctx('rel1', release, 600, REL) as any);
    expect(again.created).toBe(false);
    expect(s.bal('EARNINGS_HELD')).toBe(400);
  });
});
