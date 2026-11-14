// P2-RPT-1: report totals, CSV safety and the finance rules (cash is a memo).

import { csvCell, toCsv } from '@app/modules/reports/reports.csv';
import { aggregateFinance } from '@app/modules/reports/reports.finance';
import { REPORTS } from '@app/modules/reports/reports.constants';

jest.mock('@app/shared/prisma', () => ({ __esModule: true, default: {} }));

const e = (journalId: string, code: string, direction: string, amountPesewas: number, owner = 'platform:borla') => ({
  journalId,
  accountId: `${owner}:${code}:GHS`,
  direction,
  amountPesewas,
});

describe('csv', () => {
  it('escapes quotes, commas and line breaks', () => {
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('a\nb')).toBe('"a\nb"');
  });

  it('neutralises formula cells but keeps negative numbers numeric', () => {
    for (const s of ['=1+1', '+1', '-1', '@SUM(A1)']) expect(csvCell(s)).toBe(`'${s}`);
    expect(csvCell(-500)).toBe('-500');
  });

  it('totals row equals the JSON totals', () => {
    const columns = [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }];
    const rows = [{ date: '2026-11-01', a: 1, b: -2 }, { date: '2026-11-02', a: 3, b: 4 }];
    const totals = { a: 4, b: 2 };
    const lines = toCsv({ columns, rows, totals }).trim().split('\r\n');
    expect(lines[lines.length - 1]).toBe('TOTAL,4,2');
    expect(totals.a).toBe(rows.reduce((s, r) => s + r.a, 0));
  });
});

describe('catalogue', () => {
  it('has no personal-data columns', () => {
    const banned = /name|phone|email|address|user/i;
    for (const r of REPORTS) {
      for (const c of r.columns) {
        expect(c.key).not.toMatch(banned);
        expect(c.label).not.toMatch(banned);
      }
    }
  });
});

describe('finance', () => {
  const days = ['2026-11-01'];

  it('excludes rider-collected cash from revenue (memo only)', () => {
    const journals = [{ id: 'j1', kind: 'allocation_cash', day: days[0], data: { grossPesewas: 4000 } }];
    const entries = [
      e('j1', 'COMMISSION_RECEIVABLE', 'DEBIT', 1000, 'rider:r1'),
      e('j1', 'PLATFORM_COMMISSION_REVENUE', 'CREDIT', 1000),
    ];
    const r = aggregateFinance(journals, entries, new Map(), days)[days[0]];
    expect(r.cashMemo).toBe(4000);
    expect(r.commissionRevenue).toBe(1000); // commission only, never the 4000 cash
    expect(r.momoCollected).toBe(0);
  });

  it('collections, payable and payouts from MoMo journals', () => {
    const journals = [
      { id: 'a', kind: 'momo_received', day: days[0] },
      { id: 'b', kind: 'allocation_momo', day: days[0] },
      { id: 'c', kind: 'withdrawal_paid', day: days[0] },
    ];
    const entries = [
      e('a', 'PROVIDER_COLLECTION', 'DEBIT', 3900),
      e('a', 'PROVIDER_FEES_EXPENSE', 'DEBIT', 100),
      e('b', 'PLATFORM_COMMISSION_REVENUE', 'CREDIT', 1000),
      e('b', 'WITHDRAWABLE_EARNINGS', 'CREDIT', 3000, 'rider:r1'),
      e('c', 'PROVIDER_COLLECTION', 'CREDIT', 2005),
      e('c', 'PROVIDER_FEES_EXPENSE', 'DEBIT', 5),
    ];
    const r = aggregateFinance(journals, entries, new Map(), days)[days[0]];
    expect(r.momoCollected).toBe(4000);
    expect(r.riderPayable).toBe(3000);
    expect(r.payouts).toBe(2000);
    expect(r.providerFees).toBe(105);
  });

  it('a reversal nets against the original (revenue and cash memo)', () => {
    const journals = [
      { id: 'j1', kind: 'allocation_cash', day: days[0], data: { grossPesewas: 4000 } },
      { id: 'j1:rev', kind: 'reversal', reversesId: 'j1', day: days[0] },
    ];
    const entries = [
      e('j1', 'PLATFORM_COMMISSION_REVENUE', 'CREDIT', 1000),
      e('j1:rev', 'PLATFORM_COMMISSION_REVENUE', 'DEBIT', 1000),
    ];
    const originals = new Map([['j1', { kind: 'allocation_cash', data: { grossPesewas: 4000 } }]]);
    const r = aggregateFinance(journals, entries, originals, days)[days[0]];
    expect(r.commissionRevenue).toBe(0);
    expect(r.cashMemo).toBe(0);
  });
});
