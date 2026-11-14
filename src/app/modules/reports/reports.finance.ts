import { ACCOUNT, LEDGER_KIND } from '../ledger/ledger.constants';

// P2-RPT-1: pure aggregation of ledger journals into the finance report.
// Entries are signed naturally (a reversal journal posts the opposite side), so
// a reversal nets against the journal it reverses; for kind-based columns the
// effective kind of a reversal is the kind of the original journal.

export type FinJournal = {
  id: string;
  kind: string;
  reversesId?: string | null;
  day: string;
  data?: unknown;
};
export type FinEntry = { journalId: string; accountId: string; direction: string; amountPesewas: number };
export type FinOriginal = { kind: string; data?: unknown };

export const FINANCE_COLUMNS = [
  'momoCollected',
  'commissionRevenue',
  'tax',
  'riderPayable',
  'payouts',
  'refunds',
  'providerFees',
  'receivablesOpened',
  'receivablesCollected',
  'topUps',
  'commissionReceivableOpened',
  'writeOffs',
  'cashMemo',
] as const;

const codeOf = (accountId: string) => accountId.split(':')[2] ?? '';

export const aggregateFinance = (
  journals: FinJournal[],
  entries: FinEntry[],
  originals: Map<string, FinOriginal>,
  days: string[],
): Record<string, Record<string, number>> => {
  const byDay: Record<string, Record<string, number>> = {};
  for (const d of days) {
    byDay[d] = Object.fromEntries(FINANCE_COLUMNS.map(k => [k, 0]));
  }
  const entriesByJournal = new Map<string, FinEntry[]>();
  for (const e of entries) {
    const list = entriesByJournal.get(e.journalId) ?? [];
    list.push(e);
    entriesByJournal.set(e.journalId, list);
  }

  for (const j of journals) {
    const row = byDay[j.day];
    if (!row) continue;
    const reversed = j.kind === LEDGER_KIND.reversal && !!j.reversesId;
    const original = reversed ? originals.get(j.reversesId as string) : undefined;
    const kind = reversed ? (original?.kind ?? j.kind) : j.kind;
    const es = entriesByJournal.get(j.id) ?? [];
    const sum = (code: string, side: 'DEBIT' | 'CREDIT') =>
      es
        .filter(e => codeOf(e.accountId) === code)
        .reduce((s, e) => s + (e.direction === side ? e.amountPesewas : -e.amountPesewas), 0);

    const provider = ACCOUNT.providerCollection.code;
    const fees = ACCOUNT.providerFeesExpense.code;
    // Every journal: revenue, tax, fees.
    row.commissionRevenue += sum(ACCOUNT.commissionRevenue.code, 'CREDIT');
    row.tax += sum(ACCOUNT.taxPayable.code, 'CREDIT');
    row.providerFees += sum(fees, 'DEBIT');

    if (kind === LEDGER_KIND.momoReceived || kind === LEDGER_KIND.receivableCollected) {
      row.momoCollected += sum(provider, 'DEBIT') + sum(fees, 'DEBIT');
    }
    if (kind === LEDGER_KIND.topUp) {
      row.topUps += sum(provider, 'DEBIT') + sum(fees, 'DEBIT');
    }
    if (kind === LEDGER_KIND.writeOff) {
      row.writeOffs += sum(ACCOUNT.badDebtExpense.code, 'DEBIT');
    }
    if (kind === LEDGER_KIND.allocationCash) {
      row.commissionReceivableOpened += sum(ACCOUNT.commissionReceivable.code, 'DEBIT');
    }
    if (kind === LEDGER_KIND.receivableCollected) {
      row.receivablesCollected += sum(ACCOUNT.customerReceivable.code, 'CREDIT');
    }
    if (kind === LEDGER_KIND.allocationMomo || kind === LEDGER_KIND.allocationReceivable) {
      row.riderPayable += sum(ACCOUNT.withdrawable.code, 'CREDIT');
    }
    if (kind === LEDGER_KIND.allocationReceivable) {
      row.receivablesOpened += sum(ACCOUNT.customerReceivable.code, 'DEBIT');
    }
    if (kind === LEDGER_KIND.withdrawalPaid) {
      row.payouts += sum(provider, 'CREDIT') - sum(fees, 'DEBIT');
    }
    if (kind === LEDGER_KIND.refundPaid) {
      row.refunds += sum(provider, 'CREDIT');
    }
    if (kind === LEDGER_KIND.allocationCash) {
      // Memo only. Taken from the journal data, never from an entry.
      const data = (reversed ? original?.data : j.data) as { grossPesewas?: unknown } | null | undefined;
      const gross = data?.grossPesewas;
      if (typeof gross === 'number' && Number.isSafeInteger(gross)) row.cashMemo += reversed ? -gross : gross;
    }
  }
  return byDay;
};
