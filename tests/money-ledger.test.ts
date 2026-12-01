// P1-MON-1/2/4: money helpers and the ledger posting guards (sensitive money
// code, tested on purpose). The DB transaction is an in-memory fake.
jest.mock('@app/shared/prisma', () => ({ __esModule: true, default: {} }));

import {
  divRoundHalfUp,
  formatGhs,
  ghsToPesewas,
  legacyFloatToPesewas,
  splitJobPrice,
} from '@app/utils/money';
import { ACCOUNT } from '@app/modules/ledger/ledger.constants';
import {
  LedgerInsufficientFunds,
  platformAccount,
  postJournal,
  riderAccount,
} from '@app/modules/ledger/ledger.service';
import { riderMoneyBlock } from '@app/modules/ledger/ledger.postings';

type Row = Record<string, any>;
const fakeTx = () => {
  const journals = new Map<string, Row>();
  const accounts = new Map<string, Row>();
  const entries: Row[] = [];
  const tx: any = {
    ledgerJournal: {
      findUnique: async ({ where }: any) => journals.get(where.id) ?? null,
      create: async ({ data }: any) => {
        if (journals.has(data.id)) throw Object.assign(new Error('dup'), { code: 'P2002' });
        journals.set(data.id, data);
        return data;
      },
    },
    ledgerAccount: {
      // E2E-54: one write per leg (created with the amount, or raised).
      upsert: async ({ where, create, update }: any) => {
        const a = accounts.get(where.id);
        if (!a) {
          accounts.set(where.id, { balancePesewas: 0, entryCount: 0, ...create });
        } else {
          a.balancePesewas += update?.balancePesewas?.increment ?? 0;
          a.entryCount += update?.entryCount?.increment ?? 0;
        }
        return { id: where.id, balancePesewas: accounts.get(where.id)!.balancePesewas };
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
    },
    ledgerEntry: { createMany: async ({ data }: any) => entries.push(...data) },
  };
  return { tx, journals, accounts, entries };
};

describe('money helpers', () => {
  it('converts GHS to pesewas without float error', () => {
    expect(ghsToPesewas('40')).toBe(4000);
    expect(ghsToPesewas(0.1 + 0.2 === 0.3 ? 0.3 : '0.30')).toBe(30);
    expect(ghsToPesewas(19.99)).toBe(1999);
    expect(() => ghsToPesewas('1.234')).toThrow();
    expect(() => ghsToPesewas('abc')).toThrow();
    expect(legacyFloatToPesewas(39.99999999)).toBe(4000);
    expect(formatGhs(4050)).toBe('GHS 40.50');
  });

  it('rounds half up', () => {
    expect(divRoundHalfUp(5, 2)).toBe(3);
    expect(divRoundHalfUp(4, 2)).toBe(2);
    expect(divRoundHalfUp(-5, 2)).toBe(-3);
  });

  it('splits GHS 40 and GHS 120 at 25% (CD-01)', () => {
    expect(splitJobPrice(4000, 2500)).toMatchObject({ commissionPesewas: 1000, riderSharePesewas: 3000, taxPesewas: 0 });
    expect(splitJobPrice(12000, 2500)).toMatchObject({ commissionPesewas: 3000, riderSharePesewas: 9000 });
  });

  it('commission is on the pre-tax price, rider gets the remainder (CD-51)', () => {
    const s = splitJobPrice(4001, 2500, 1500); // 15% tax included
    expect(s.taxPesewas + s.netPesewas).toBe(4001);
    expect(s.commissionPesewas + s.riderSharePesewas).toBe(s.netPesewas);
    expect(s.taxPesewas).toBe(522); // 4001 * 15/115 = 521.87 -> 522
    expect(s.commissionPesewas).toBe(870); // (4001-522) * 25% = 869.75 -> 870
  });
});

describe('ledger postings', () => {
  const momo = (id: string, amount: number) => ({
    id,
    kind: 'momo_received' as const,
    actor: { type: 'system' as const },
    legs: [
      { account: platformAccount(ACCOUNT.providerCollection), side: 'DEBIT' as const, amountPesewas: amount },
      { account: riderAccount(ACCOUNT.withdrawable, 'r1'), side: 'CREDIT' as const, amountPesewas: amount },
    ],
  });

  it('posts balanced journals once (idempotent by id)', async () => {
    const { tx, accounts, entries } = fakeTx();
    expect((await postJournal(tx, momo('j1', 3000))).created).toBe(true);
    expect((await postJournal(tx, momo('j1', 3000))).created).toBe(false);
    expect(entries).toHaveLength(2);
    expect(accounts.get('rider:r1:WITHDRAWABLE_EARNINGS:GHS')!.balancePesewas).toBe(3000);
    expect(accounts.get('platform:borla:PROVIDER_COLLECTION:GHS')!.balancePesewas).toBe(3000);
  });

  it('refuses an unbalanced journal', async () => {
    const { tx } = fakeTx();
    const bad = momo('j2', 100);
    bad.legs[1].amountPesewas = 99;
    await expect(postJournal(tx, bad)).rejects.toThrow(/Unbalanced/);
  });

  it('refuses non-integer amounts', async () => {
    const { tx } = fakeTx();
    const bad = momo('j3', 10.5);
    await expect(postJournal(tx, bad)).rejects.toThrow(/pesewas/);
  });

  it('never overdraws a non-negative account', async () => {
    const { tx, accounts } = fakeTx();
    await postJournal(tx, momo('j4', 1000));
    const withdraw = {
      id: 'wd1',
      kind: 'withdrawal_hold' as const,
      actor: { type: 'rider' as const, id: 'r1' },
      legs: [
        { account: riderAccount(ACCOUNT.withdrawable, 'r1'), side: 'DEBIT' as const, amountPesewas: 1500 },
        { account: riderAccount(ACCOUNT.payoutInTransit, 'r1'), side: 'CREDIT' as const, amountPesewas: 1500 },
      ],
    };
    await expect(postJournal(tx, withdraw)).rejects.toBeInstanceOf(LedgerInsufficientFunds);
    expect(accounts.get('rider:r1:WITHDRAWABLE_EARNINGS:GHS')!.balancePesewas).toBe(1000);
  });
});

describe('rider money eligibility (CD-06, CD-34, CD-55)', () => {
  const base = { minimumPesewas: 2000, debtThresholdPesewas: 10_000, debtPesewas: 0, newCommissionPesewas: 1000 };
  it('MoMo job needs available >= minimum', () => {
    expect(riderMoneyBlock({ ...base, availablePesewas: 2000, method: 'hubtel' })).toBeNull();
    expect(riderMoneyBlock({ ...base, availablePesewas: 1999, method: 'hubtel' })).toBe('LOW_WALLET');
  });
  it('cash job needs available - commission >= minimum', () => {
    expect(riderMoneyBlock({ ...base, availablePesewas: 3000, method: 'cash' })).toBeNull();
    expect(riderMoneyBlock({ ...base, availablePesewas: 2999, method: 'cash' })).toBe('CASH_EXPOSURE');
  });
  it('undisputed debt above GHS 100 blocks any job', () => {
    expect(riderMoneyBlock({ ...base, availablePesewas: 50_000, debtPesewas: 10_001, method: 'hubtel' })).toBe('DEBT_LIMIT');
    expect(riderMoneyBlock({ ...base, availablePesewas: 50_000, debtPesewas: 10_000, method: 'hubtel' })).toBeNull();
  });
});
