// P2-FIN-1 / CD-28: reconciliation and daily close.
//
// Once per Ghana day (= UTC day) the run compares, for that day:
//   ledger journals (collections, payouts, refunds, charges)
//   against Hubtel (stored transactions confirmed by status checks, plus an
//   optional uploaded provider statement CSV)
//   against the bank (optional uploaded settlement CSV, compared as a total)
// and controls completed jobs against payment allocations. Differences become
// exceptions with a status history. THE RUN NEVER WRITES THE LEDGER; a fix is a
// separate ledger.correction request that Finance links to the exception.
//
// Run id "recon:<YYYY-MM-DD>" (unique _id, claimed once). A day is closed only
// by the approved finance.daily_close request (maker-checker); a closed day is
// never re-run. Postings found later in a closed day are reported in the next
// run as LATE_POSTING.
import { unset } from '../../utils/unset';
import httpStatus from 'http-status';
import AppError from '../../error/AppError';
import prisma from '../../shared/prisma';
import { createHash } from 'node:crypto';
import { legacyFloatToPesewas } from '../../utils/money';
import { Access } from '../access/access.service';
import { approvalServices } from '../approvals/approval.service';
import { APPROVAL_STATUS, EXECUTION_CLAIM_STALE_MS } from '../approvals/approval.types';
import type { ApprovalExecutorContext } from '../approvals/approval.registry';
import { audit } from '../audit/audit.service';
import { ACCOUNT, LEDGER_KIND } from '../ledger/ledger.constants';
import { accountId, platformAccount } from '../ledger/ledger.service';
import { getSetting } from '../settings/settings.service';
import { checkDrift } from '../ledger/ledger.service';
import { parseBankStatement, parseProviderStatement } from './reconciliation.csv';
import {
  DetectedException,
  EXCEPTION_KIND,
  LedgerLine,
  LineKind,
  matchSources,
  ProviderLine,
} from './reconciliation.matching';

type Actor = { userId: string; role: string; ip?: string | null };
type ExceptionEvent = { at: string; by: string; from: string | null; to: string; note?: string };

export const RUN_STALE_MS = 15 * 60_000;
const DAY_MS = 86_400_000;
const LATE_LOOKBACK_DAYS = 31;
const MAX_RERUN_DAYS = 120;
const BANK_LAG_DAYS = 3; // settlements dated up to 3 days after the run day belong to it (provisional)

const COLLECTION_KINDS: string[] = [LEDGER_KIND.momoReceived, LEDGER_KIND.receivableCollected, LEDGER_KIND.topUp];
const PAYOUT_KINDS: string[] = [LEDGER_KIND.withdrawalPaid];
const REFUND_KINDS: string[] = [LEDGER_KIND.refundPaid];
const PROVIDER_JOURNAL_KINDS = [...COLLECTION_KINDS, ...PAYOUT_KINDS, ...REFUND_KINDS];

export const runIdOf = (date: string) => `recon:${date}`;

export const assertDate = (date: string) => {
  const d = /^\d{4}-\d{2}-\d{2}$/.test(date) ? new Date(`${date}T00:00:00.000Z`) : null;
  if (!d || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== date) {
    throw new AppError(httpStatus.BAD_REQUEST, 'date must be YYYY-MM-DD');
  }
  return d;
};

export const ghanaDay = (now: Date) => now.toISOString().slice(0, 10);
export const previousDay = (now: Date) => new Date(now.getTime() - DAY_MS).toISOString().slice(0, 10);

/** Only a finished day can be reconciled or closed. */
const assertFinished = (date: string, now: Date) => {
  if (date >= ghanaDay(now)) {
    throw new AppError(httpStatus.CONFLICT, 'The day is not finished yet; only days before today (Ghana time) can be reconciled');
  }
};

const bounds = (date: string) => {
  const start = assertDate(date);
  return { start, end: new Date(start.getTime() + DAY_MS) };
};

const chunk = <T>(items: T[], size: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
};

const tolerance = async () => Number(await getSetting('reconciliation.tolerancePesewas'));

// ---- gathering ---------------------------------------------------------------

const providerAccountId = accountId(platformAccount(ACCOUNT.providerCollection));
const feeAccountId = accountId(platformAccount(ACCOUNT.providerFeesExpense));

const txKind = (type: string): LineKind => (type === 'WITHDRAWAL' || type === 'BONUS' ? 'payout' : 'collection');

const gatherLedger = async (start: Date, end: Date) => {
  const journals = await prisma.ledgerJournal.findMany({
    where: { createdAt: { gte: start, lt: end }, kind: { in: PROVIDER_JOURNAL_KINDS } },
    select: { id: true, kind: true, transactionId: true },
  });
  const entries: { journalId: string; accountId: string; direction: string; amountPesewas: number }[] = [];
  for (const ids of chunk(
    journals.map(j => j.id),
    500,
  )) {
    entries.push(
      ...(await prisma.ledgerEntry.findMany({
        where: { journalId: { in: ids }, accountId: { in: [providerAccountId, feeAccountId] } },
        select: { journalId: true, accountId: true, direction: true, amountPesewas: true },
      })),
    );
  }
  const entriesBy = new Map<string, typeof entries>();
  for (const e of entries) entriesBy.set(e.journalId, [...(entriesBy.get(e.journalId) ?? []), e]);

  const txIds = [...new Set(journals.map(j => j.transactionId).filter((v): v is string => !!v))];
  const txs = txIds.length
    ? await prisma.transaction.findMany({
        where: { id: { in: txIds } },
        select: { id: true, clientReference: true, hubtelId: true, status: true, amountPesewas: true, amount: true, type: true, updatedAt: true },
      })
    : [];
  const txById = new Map(txs.map(t => [t.id, t]));

  const refundIds = journals.filter(j => REFUND_KINDS.includes(j.kind) && j.id.endsWith(':paid')).map(j => j.id.slice(0, -5));
  const refunds = refundIds.length ? await prisma.refund.findMany({ where: { id: { in: refundIds } } }) : [];
  const refundById = new Map(refunds.map(r => [r.id, r]));
  const payTxIds = [...new Set(refunds.map(r => r.transactionId).filter((v): v is string => !!v))];
  const payTxs = payTxIds.length
    ? await prisma.transaction.findMany({
        where: { id: { in: payTxIds } },
        select: { id: true, clientReference: true, hubtelId: true },
      })
    : [];
  const payTxById = new Map(payTxs.map(t => [t.id, t]));

  const lines: LedgerLine[] = [];
  for (const j of journals) {
    const es = entriesBy.get(j.id) ?? [];
    const sum = (acc: string, dir: string) =>
      es.filter(e => e.accountId === acc && e.direction === dir).reduce((s, e) => s + e.amountPesewas, 0);
    const fee = sum(feeAccountId, 'DEBIT');
    if (COLLECTION_KINDS.includes(j.kind)) {
      const tx = j.transactionId ? txById.get(j.transactionId) : undefined;
      lines.push({
        kind: 'collection',
        ref: tx?.clientReference ?? `journal:${j.id}`,
        hubtelId: tx?.hubtelId,
        amountPesewas: sum(providerAccountId, 'DEBIT') + fee,
        feePesewas: fee,
        journalIds: [j.id],
      });
    } else if (PAYOUT_KINDS.includes(j.kind)) {
      const tx = j.transactionId ? txById.get(j.transactionId) : undefined;
      lines.push({
        kind: 'payout',
        ref: tx?.clientReference ?? `journal:${j.id}`,
        hubtelId: tx?.hubtelId,
        amountPesewas: sum(providerAccountId, 'CREDIT') - fee,
        feePesewas: fee,
        journalIds: [j.id],
      });
    } else {
      const refund = refundById.get(j.id.slice(0, -5));
      const pay = refund?.transactionId ? payTxById.get(refund.transactionId) : undefined;
      lines.push({
        kind: 'refund',
        ref: pay?.clientReference ?? refund?.providerReference ?? `journal:${j.id}`,
        hubtelId: pay?.hubtelId,
        amountPesewas: sum(providerAccountId, 'CREDIT'),
        feePesewas: 0,
        journalIds: [j.id],
      });
    }
  }
  return { lines, journals, txById, refundById, payTxById };
};

/** Stored provider lines: transactions Hubtel confirmed, linked to the day's postings or settled that day. */
const gatherStored = async (
  start: Date,
  end: Date,
  ledger: Awaited<ReturnType<typeof gatherLedger>>,
) => {
  const stored: ProviderLine[] = [];
  const linkedTx = new Set<string>();
  for (const t of ledger.txById.values()) {
    linkedTx.add(t.id);
    if (t.status !== 'success') continue;
    stored.push({
      kind: txKind(t.type),
      ref: t.clientReference,
      hubtelId: t.hubtelId,
      amountPesewas: t.amountPesewas ?? legacyFloatToPesewas(t.amount),
      feePesewas: null,
      source: 'stored',
    });
  }
  let crossDay = 0;
  // Settled that day but posted on another day: skip (it is matched there).
  const dayTxs = await prisma.transaction.findMany({
    where: {
      status: 'success',
      type: { in: ['RIDE_PAYMENT', 'TOPUP', 'WITHDRAWAL', 'BONUS'] },
      updatedAt: { gte: start, lt: end },
    },
    select: { id: true, clientReference: true, hubtelId: true, amountPesewas: true, amount: true, type: true, bookingId: true, reference: true },
    take: 50_000,
  });
  const candidates = dayTxs.filter(t => !linkedTx.has(t.id) && !(t.bookingId && t.reference === `BK-${t.bookingId}`));
  const postedElsewhere = new Set<string>();
  for (const ids of chunk(
    candidates.map(t => t.id),
    500,
  )) {
    const rows = await prisma.ledgerJournal.findMany({
      where: { transactionId: { in: ids }, kind: { in: PROVIDER_JOURNAL_KINDS } },
      select: { transactionId: true },
    });
    rows.forEach(r => r.transactionId && postedElsewhere.add(r.transactionId));
  }
  for (const t of candidates) {
    if (postedElsewhere.has(t.id)) {
      crossDay++;
      continue;
    }
    stored.push({
      kind: txKind(t.type),
      ref: t.clientReference,
      hubtelId: t.hubtelId,
      amountPesewas: t.amountPesewas ?? legacyFloatToPesewas(t.amount),
      feePesewas: null,
      source: 'stored',
    });
  }

  // Refunds Hubtel completed (status check read `Refunded`).
  const linkedRefund = new Set(ledger.refundById.keys());
  for (const r of ledger.refundById.values()) {
    if (r.status === 'succeeded') {
      const pay = r.transactionId ? ledger.payTxById.get(r.transactionId) : undefined;
      stored.push({
        kind: 'refund',
        ref: pay?.clientReference ?? r.providerReference ?? `journal:${r.id}:paid`,
        hubtelId: pay?.hubtelId,
        amountPesewas: r.amountPesewas,
        feePesewas: null,
        source: 'stored',
      });
    }
  }
  const dayRefunds = await prisma.refund.findMany({
    where: { status: 'succeeded', completedAt: { gte: start, lt: end } },
    take: 20_000,
  });
  const extra = dayRefunds.filter(r => !linkedRefund.has(r.id));
  const extraPaid = extra.length
    ? new Set(
        (
          await prisma.ledgerJournal.findMany({
            where: { id: { in: extra.map(r => `${r.id}:paid`) } },
            select: { id: true },
          })
        ).map(j => j.id),
      )
    : new Set<string>();
  const extraPay = extra.length
    ? await prisma.transaction.findMany({
        where: { id: { in: extra.map(r => r.transactionId).filter((v): v is string => !!v) } },
        select: { id: true, clientReference: true, hubtelId: true },
      })
    : [];
  const extraPayById = new Map(extraPay.map(t => [t.id, t]));
  for (const r of extra) {
    if (extraPaid.has(`${r.id}:paid`)) {
      crossDay++;
      continue;
    }
    const pay = r.transactionId ? extraPayById.get(r.transactionId) : undefined;
    stored.push({
      kind: 'refund',
      ref: pay?.clientReference ?? r.providerReference ?? `journal:${r.id}:paid`,
      hubtelId: pay?.hubtelId,
      amountPesewas: r.amountPesewas,
      feePesewas: null,
      source: 'stored',
    });
  }
  return { stored, crossDay };
};

const gatherStatement = async (runId: string) => {
  const rows = await prisma.reconciliationStatementLine.findMany({ where: { runId }, orderBy: { lineNo: 'asc' } });
  const provider: ProviderLine[] = rows
    .filter(r => r.source === 'provider' && r.type)
    .map(r => ({
      kind: r.type as LineKind,
      ref: r.reference,
      hubtelId: r.transactionId,
      amountPesewas: r.amountPesewas,
      feePesewas: r.chargesPesewas,
      source: 'statement' as const,
    }));
  const bank = rows.filter(r => r.source === 'bank');
  return {
    provider,
    bank: bank.length ? { rows: bank.length, totalPesewas: bank.reduce((s, r) => s + r.amountPesewas, 0) } : null,
    providerRows: rows.filter(r => r.source === 'provider').length,
  };
};

const groupDayTotals = async (start: Date, end: Date) => {
  const [byKind, byAccount] = await Promise.all([
    prisma.ledgerJournal.groupBy({
      by: ['kind'],
      where: { createdAt: { gte: start, lt: end } },
      _count: { _all: true },
      _sum: { totalPesewas: true },
    }),
    prisma.ledgerEntry.groupBy({
      by: ['accountId', 'direction'],
      where: { createdAt: { gte: start, lt: end } },
      _sum: { amountPesewas: true },
    }),
  ]);
  const kinds: Record<string, { count: number; totalPesewas: number }> = {};
  let journalCount = 0;
  let journalTotal = 0;
  for (const k of byKind) {
    kinds[k.kind] = { count: k._count._all, totalPesewas: k._sum.totalPesewas ?? 0 };
    journalCount += k._count._all;
    journalTotal += k._sum.totalPesewas ?? 0;
  }
  const codes: Record<string, { debitPesewas: number; creditPesewas: number }> = {};
  for (const a of byAccount) {
    const parts = a.accountId.split(':');
    const code = parts.length >= 4 ? parts[parts.length - 2] : a.accountId;
    const row = (codes[code] ??= { debitPesewas: 0, creditPesewas: 0 });
    if (a.direction === 'DEBIT') row.debitPesewas += a._sum.amountPesewas ?? 0;
    else row.creditPesewas += a._sum.amountPesewas ?? 0;
  }
  return { byKind: kinds, byAccountCode: codes, journalCount, journalTotalPesewas: journalTotal };
};

/** Jobs control: completed jobs vs allocations (cash only as a memo). */
const gatherJobs = async (start: Date, end: Date) => {
  const completedEvents = await prisma.jobEvent.findMany({
    where: { type: 'job.completed', createdAt: { gte: start, lt: end } },
    select: { bookingId: true },
    take: 50_000,
  });
  const completedIds = [...new Set(completedEvents.map(e => e.bookingId))];
  const exceptions: DetectedException[] = [];
  let completedPaid = 0;
  for (const ids of chunk(completedIds, 500)) {
    const [bookings, allocs] = await Promise.all([
      prisma.booking.findMany({ where: { id: { in: ids } }, select: { id: true, jobNumber: true, isPaid: true, status: true } }),
      prisma.paymentAllocation.findMany({ where: { id: { in: ids } }, select: { id: true, status: true } }),
    ]);
    const allocById = new Map(allocs.map(a => [a.id, a]));
    for (const b of bookings) {
      if (!b.isPaid) continue; // an unpaid completed job has no allocation to compare
      completedPaid++;
      if (allocById.get(b.id)?.status !== 'allocated') {
        exceptions.push({
          kind: EXCEPTION_KIND.jobWithoutAllocation,
          reference: b.id,
          ledgerPesewas: null,
          providerPesewas: null,
          bankPesewas: null,
          diffPesewas: 0,
          details: { jobNumber: b.jobNumber ?? null, allocation: allocById.get(b.id)?.status ?? 'missing' },
        });
      }
    }
  }
  const allocations = await prisma.paymentAllocation.findMany({
    where: { allocatedAt: { gte: start, lt: end }, method: { not: 'legacy' } },
    select: { id: true, method: true, grossPesewas: true, commissionPesewas: true, taxPesewas: true, status: true, jobNumber: true },
    take: 50_000,
  });
  // P1-TAX-1: commission (revenue) and tax (TAX_PAYABLE) kept apart; owed = both.
  const cash = { count: 0, grossPesewas: 0, commissionPesewas: 0, taxPesewas: 0, owedPesewas: 0 };
  for (const ids of chunk(
    allocations.map(a => a.id),
    500,
  )) {
    const bookings = await prisma.booking.findMany({ where: { id: { in: ids } }, select: { id: true, status: true } });
    const byId = new Map(bookings.map(b => [b.id, b.status]));
    for (const a of allocations.filter(x => ids.includes(x.id))) {
      const st = byId.get(a.id);
      if (a.status === 'allocated' && (st === undefined || st === 'cancelled')) {
        exceptions.push({
          kind: EXCEPTION_KIND.allocationWithoutJob,
          reference: a.id,
          ledgerPesewas: a.grossPesewas,
          providerPesewas: null,
          bankPesewas: null,
          diffPesewas: a.grossPesewas,
          details: { jobNumber: a.jobNumber ?? null, job: st ?? 'missing' },
        });
      }
    }
  }
  for (const a of allocations) {
    if (a.method === 'cash' && a.status === 'allocated') {
      cash.count++;
      cash.grossPesewas += a.grossPesewas;
      cash.commissionPesewas += a.commissionPesewas;
      cash.taxPesewas += a.taxPesewas;
      cash.owedPesewas += a.commissionPesewas + a.taxPesewas;
    }
  }
  return {
    exceptions,
    summary: {
      completedJobs: completedIds.length,
      completedPaidJobs: completedPaid,
      allocationsInDay: allocations.length,
      // Memo only: cash collected by riders is never platform cash or revenue.
      cashMemo: { ...cash, note: 'Rider-collected cash; memo only, not platform revenue' },
    },
  };
};

// ---- exceptions ----------------------------------------------------------------

const eventOf = (by: string, from: string | null, to: string, note?: string): ExceptionEvent => ({
  at: new Date().toISOString(),
  by,
  from,
  to,
  ...(note ? { note } : {}),
});

const recount = async (runId: string) => {
  const open = await prisma.reconciliationException.count({ where: { runId, status: 'open' } });
  await prisma.reconciliationRun.updateMany({ where: { id: runId, status: 'open' }, data: { openExceptions: open } });
  return open;
};

/** Upserts one exception keeping its status and history; returns whether it changed. */
const syncExceptions = async (runId: string, date: string, detected: DetectedException[], by: string) => {
  const existing = await prisma.reconciliationException.findMany({ where: { runId }, take: 50_000 });
  const byId = new Map(existing.map(e => [e.id, e]));
  const seen = new Set<string>();
  for (const d of detected) {
    const id = `${runId}:${d.kind}:${d.reference}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const row = byId.get(id);
    const data = {
      ledgerPesewas: d.ledgerPesewas,
      providerPesewas: d.providerPesewas,
      bankPesewas: d.bankPesewas,
      diffPesewas: d.diffPesewas,
      details: d.details as never,
    };
    if (!row) {
      try {
        await prisma.reconciliationException.create({
          data: { id, runId, date, kind: d.kind, reference: d.reference, ...data, status: 'open', events: [eventOf(by, null, 'open', 'detected')] as never },
        });
      } catch (e) {
        if ((e as { code?: string })?.code !== 'P2002') throw e;
      }
      continue;
    }
    const changed =
      row.diffPesewas !== d.diffPesewas ||
      row.ledgerPesewas !== d.ledgerPesewas ||
      row.providerPesewas !== d.providerPesewas ||
      row.bankPesewas !== d.bankPesewas;
    let status = row.status;
    let events = (row.events as unknown as ExceptionEvent[]) ?? [];
    if (row.status === 'cleared' || (changed && (row.status === 'explained' || row.status === 'corrected'))) {
      status = 'open';
      events = [...events, eventOf(by, row.status, 'open', row.status === 'cleared' ? 'detected again' : 'figures changed')];
    }
    if (!changed && status === row.status) continue; // nothing to write
    // Conditional on the row version we read, so a concurrent explanation or
    // note (which also moves updatedAt) wins and its history entry is kept.
    await prisma.reconciliationException.updateMany({
      where: { id, status: row.status, updatedAt: row.updatedAt },
      data: { ...data, status, events: events as never },
    });
  }
  for (const row of existing) {
    if (!seen.has(row.id) && row.status === 'open') {
      const events = [...((row.events as unknown as ExceptionEvent[]) ?? []), eventOf(by, 'open', 'cleared', 'no longer detected')];
      await prisma.reconciliationException.updateMany({ where: { id: row.id, status: 'open', updatedAt: row.updatedAt }, data: { status: 'cleared', events: events as never } });
    }
  }
  return recount(runId);
};

const driftExceptions = (r: Awaited<ReturnType<typeof checkDrift>>): DetectedException[] =>
  !r.balanced || r.drift.length
    ? [
        {
          kind: EXCEPTION_KIND.ledgerDrift,
          reference: 'ledger',
          ledgerPesewas: null,
          providerPesewas: null,
          bankPesewas: null,
          diffPesewas: r.debits - r.credits,
          details: { balanced: r.balanced, driftAccounts: r.drift.length, accounts: r.drift.slice(0, 20) },
        },
      ]
    : [];

/**
 * Postings found later in days that were already closed.
 * 1. Snapshot check: a closed day now holds more journals than at close.
 * 2. Provider-time check: a payment Hubtel confirmed in a closed day (its
 *    transaction settled before this day) that was only posted in this day.
 * Journals carry no business date (createdAt is the write time), so (2) is the
 * check that can fire for a normal late webhook. The history on the closed run
 * is written only after this run is saved (see `recordLateHistory`).
 */
const latePostings = async (
  now: Date,
  currentRunId: string,
  currentDate: string,
  ledger: Awaited<ReturnType<typeof gatherLedger>>,
  start: Date,
) => {
  const since = new Date(now.getTime() - LATE_LOOKBACK_DAYS * DAY_MS).toISOString().slice(0, 10);
  const closed = await prisma.reconciliationRun.findMany({
    where: { status: 'closed', date: { gte: since, lt: currentDate } },
  });
  const out: DetectedException[] = [];
  const history: { runId: string; entry: Record<string, unknown> }[] = [];
  for (const run of closed) {
    const snap = run.closeSnapshot as { journalCount?: number; journalTotalPesewas?: number } | null;
    if (!snap || typeof snap.journalCount !== 'number') continue;
    const { start: s0, end: e0 } = bounds(run.date);
    const t = await groupDayTotals(s0, e0);
    const count = t.journalCount - snap.journalCount;
    const total = t.journalTotalPesewas - (snap.journalTotalPesewas ?? 0);
    if (count <= 0) continue;
    // Skip only a finding an EARLIER run already reported with the same figures
    // (a re-run of the same day must keep reporting it).
    const prior = ((run.latePostings as { detectedInRun: string; count: number; totalPesewas: number }[] | null) ?? []).filter(
      h => h.detectedInRun !== currentRunId,
    );
    const last = prior[prior.length - 1];
    if (last && last.count === count && last.totalPesewas === total) continue;
    out.push({
      kind: EXCEPTION_KIND.latePosting,
      reference: run.date,
      ledgerPesewas: total,
      providerPesewas: null,
      bankPesewas: null,
      diffPesewas: total,
      details: { closedDate: run.date, closedRunId: run.id, lateJournals: count, lateTotalPesewas: total },
    });
    history.push({ runId: run.id, entry: { detectedInRun: currentRunId, count, totalPesewas: total, at: now.toISOString() } });
  }
  // Provider-time check.
  const closedDates = new Set(closed.map(r => r.date));
  const txByRef = new Map([...ledger.txById.values()].map(t => [t.clientReference, t]));
  for (const line of ledger.lines) {
    if (line.kind === 'refund') continue;
    const tx = txByRef.get(line.ref);
    if (!tx || tx.status !== 'success' || tx.updatedAt >= start) continue;
    const day = tx.updatedAt.toISOString().slice(0, 10);
    if (!closedDates.has(day)) continue;
    out.push({
      kind: EXCEPTION_KIND.latePosting,
      reference: `tx:${line.ref}`,
      ledgerPesewas: line.amountPesewas,
      providerPesewas: null,
      bankPesewas: null,
      diffPesewas: line.amountPesewas,
      details: { closedDate: day, postedInDay: currentDate, journalIds: line.journalIds.slice(0, 10) },
    });
  }
  return { exceptions: out, history };
};

const recordLateHistory = async (history: { runId: string; entry: Record<string, unknown> }[]) => {
  for (const h of history) {
    const run = await prisma.reconciliationRun.findUnique({ where: { id: h.runId }, select: { latePostings: true } });
    const list = (run?.latePostings as Record<string, unknown>[] | null) ?? [];
    if (list.some(x => x.detectedInRun === h.entry.detectedInRun && x.count === h.entry.count && x.totalPesewas === h.entry.totalPesewas)) continue;
    await prisma.reconciliationRun.updateMany({ where: { id: h.runId, status: 'closed' }, data: { latePostings: [...list, h.entry] as never } });
  }
};

// ---- the run ------------------------------------------------------------------

type RunOptions = { by: string; scheduled?: boolean; now?: Date };

const claimRun = async (date: string, opts: Required<RunOptions>) => {
  const id = runIdOf(date);
  try {
    const row = await prisma.reconciliationRun.create({
      data: { id, date, status: 'open', startedAt: opts.now, runningSince: opts.now, triggeredBy: opts.by },
    });
    return { run: row, ran: true as const };
  } catch (error) {
    if ((error as { code?: string })?.code !== 'P2002') throw error;
  }
  const existing = await prisma.reconciliationRun.findUnique({ where: { id } });
  if (!existing) throw new AppError(httpStatus.CONFLICT, 'Busy; please try again');
  if (existing.status === 'closed') {
    throw new AppError(httpStatus.CONFLICT, 'This day is closed and is never re-run');
  }
  // The nightly job only completes a run that died before finishing.
  if (opts.scheduled && existing.finishedAt) return { run: existing, ran: false as const, reason: 'already_ran' };
  const stale = new Date(opts.now.getTime() - RUN_STALE_MS);
  const claimed = await prisma.reconciliationRun.updateMany({
    where: { id, status: 'open', OR: [{ runningSince: null }, { runningSince: { isSet: false } }, { runningSince: { lt: stale } }] },
    data: { runningSince: opts.now, triggeredBy: opts.by },
  });
  if (claimed.count !== 1) {
    if (opts.scheduled) return { run: existing, ran: false as const, reason: 'running' };
    throw new AppError(httpStatus.CONFLICT, 'A run for this day is in progress');
  }
  return { run: (await prisma.reconciliationRun.findUnique({ where: { id } }))!, ran: true as const };
};

export const runReconciliation = async (date: string, options: RunOptions) => {
  const now = options.now ?? new Date();
  assertFinished(date, now);
  if (date < new Date(now.getTime() - MAX_RERUN_DAYS * DAY_MS).toISOString().slice(0, 10)) {
    throw new AppError(httpStatus.BAD_REQUEST, `Only the last ${MAX_RERUN_DAYS} days can be reconciled`);
  }
  const { start, end } = bounds(date);
  const claim = await claimRun(date, { by: options.by, scheduled: options.scheduled ?? false, now });
  if (!claim.ran) return { ran: false, reason: claim.reason, date };
  const runId = runIdOf(date);
  const startedCount = claim.run.runCount;
  try {
    const tol = await tolerance();
    const ledger = await gatherLedger(start, end);
    const { stored, crossDay } = await gatherStored(start, end, ledger);
    const statement = await gatherStatement(runId);
    const jobs = await gatherJobs(start, end);
    const dayTotals = await groupDayTotals(start, end);
    const drift = await checkDrift();
    const match = matchSources({
      ledger: ledger.lines,
      stored,
      statement: statement.provider,
      bankTotalPesewas: statement.bank?.totalPesewas ?? null,
      tolerancePesewas: tol,
      date,
    });
    const late = await latePostings(now, runId, date, ledger, start);
    const detected = [...match.exceptions, ...jobs.exceptions, ...driftExceptions(drift), ...late.exceptions];
    const open = await syncExceptions(runId, date, detected, options.by);
    const totals = {
      ledger: { ...dayTotals, providerNetPesewas: match.ledgerNetPesewas, providerLines: match.ledgerLineCount },
      provider: {
        storedLines: stored.length,
        statementRows: statement.providerRows,
        providerNetPesewas: match.providerNetPesewas,
        postedOnAnotherDay: crossDay,
        lines: match.providerLineCount,
      },
      bank: statement.bank
        ? {
            uploaded: true,
            rows: statement.bank.rows,
            totalPesewas: statement.bank.totalPesewas,
            expectedPesewas: match.ledgerNetPesewas,
            diffPesewas: statement.bank.totalPesewas - match.ledgerNetPesewas,
          }
        : { uploaded: false },
      jobs: jobs.summary,
      matching: { matchedLines: match.matched, tolerancePesewas: tol },
    };
    const driftSummary = {
      balanced: drift.balanced,
      driftAccounts: drift.drift.length,
      checkedAccounts: drift.checkedAccounts,
      checkedAt: now.toISOString(),
    };
    // Conditional on the run count we started with: an upload or a close that
    // landed meanwhile makes this result stale, so it is not stored.
    const saved = await prisma.reconciliationRun.updateMany({
      where: { id: runId, status: 'open', runCount: startedCount },
      data: {
        finishedAt: new Date(),
        runningSince: null,
        totals: totals as never,
        drift: driftSummary as never,
        openExceptions: open,
        dirty: false,
        runCount: { increment: 1 },
      },
    });
    if (saved.count !== 1) {
      throw new AppError(httpStatus.CONFLICT, 'The day changed while the run was in progress; run it again');
    }
    await recordLateHistory(late.history); // only after this run is saved
    await audit.record({
      actorId: options.by === 'cron' ? null : options.by,
      actorRole: options.by === 'cron' ? 'system' : undefined,
      action: 'reconciliation.run',
      entityType: 'reconciliation_run',
      entityId: runId,
      after: { openExceptions: open, matchedLines: match.matched, ledgerNetPesewas: match.ledgerNetPesewas },
    });
    return { ran: true, date, openExceptions: open, totals };
  } catch (error) {
    // Release only our own claim (another runner may have taken over a stale one).
    await prisma.reconciliationRun.updateMany({ where: { id: runId, status: 'open', runningSince: now }, data: { runningSince: null } });
    throw error;
  }
};

const isDue = (now: Date, hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number);
  return now.getUTCHours() * 60 + now.getUTCMinutes() >= h * 60 + m;
};

// A scheduled run that keeps failing is retried with a growing pause (per pod,
// 5 min doubling up to 60 min) instead of every minute, and each failure is
// logged as an alert (money-reviewer 2026-11-14).
const scheduledBackoff = new Map<string, { failures: number; nextAt: number }>();
const SCHEDULED_BACKOFF_BASE_MS = 5 * 60_000;
const SCHEDULED_BACKOFF_MAX_MS = 60 * 60_000;

/** Cron tick: reconciles yesterday once the run time has passed (no-op afterwards). */
export const runScheduledReconciliation = async (now: Date = new Date()) => {
  if (!isDue(now, String(await getSetting('reconciliation.runTime')))) return { ran: false, reason: 'not_due' };
  const date = previousDay(now);
  const backoff = scheduledBackoff.get(date);
  if (backoff && now.getTime() < backoff.nextAt) return { ran: false, reason: 'backoff' };
  // Cheap guard before claiming: a finished run (or a closed day) is left alone.
  const existing = await prisma.reconciliationRun.findUnique({ where: { id: runIdOf(date) }, select: { finishedAt: true, status: true } });
  if (existing?.finishedAt || existing?.status === 'closed') return { ran: false, reason: 'already_ran' };
  try {
    const result = await runReconciliation(date, { by: 'cron', scheduled: true, now });
    scheduledBackoff.delete(date);
    return result;
  } catch (error) {
    const failures = (backoff?.failures ?? 0) + 1;
    const pause = Math.min(SCHEDULED_BACKOFF_BASE_MS * 2 ** (failures - 1), SCHEDULED_BACKOFF_MAX_MS);
    scheduledBackoff.set(date, { failures, nextAt: now.getTime() + pause });
    console.error('ALERT RECONCILIATION_RUN_FAILED', { date, failures, retryInMinutes: pause / 60_000 });
    throw error;
  }
};

/** The 02:00 drift check keeps its result on the previous day's open run (and raises LEDGER_DRIFT there). */
export const recordNightlyDrift = async (result: Awaited<ReturnType<typeof checkDrift>>, now: Date = new Date()) => {
  const date = previousDay(now);
  const runId = runIdOf(date);
  const run = await prisma.reconciliationRun.findUnique({ where: { id: runId }, select: { status: true } });
  if (!run || run.status !== 'open') return { recorded: false };
  const summary = {
    balanced: result.balanced,
    driftAccounts: result.drift.length,
    checkedAccounts: result.checkedAccounts,
    checkedAt: now.toISOString(),
    source: 'nightly',
  };
  await prisma.reconciliationRun.updateMany({ where: { id: runId, status: 'open' }, data: { drift: summary as never } });
  const detected = driftExceptions(result);
  if (detected.length) {
    const d = detected[0];
    const id = `${runId}:${d.kind}:${d.reference}`;
    // One transaction that also writes the run row, so a close landing at the
    // same time conflicts instead of leaving an open exception on a closed day.
    await withBusy(() =>
      prisma.$transaction(async tx => {
        const row = await tx.reconciliationException.findUnique({ where: { id } });
        if (!row) {
          await tx.reconciliationException.create({
            data: {
              id,
              runId,
              date,
              kind: d.kind,
              reference: d.reference,
              ledgerPesewas: null,
              providerPesewas: null,
              bankPesewas: null,
              diffPesewas: d.diffPesewas,
              details: d.details as never,
              status: 'open',
              events: [eventOf('cron', null, 'open', 'detected by the nightly drift check')] as never,
            },
          });
        } else if (row.status === 'cleared') {
          const events = [...((row.events as unknown as ExceptionEvent[]) ?? []), eventOf('cron', 'cleared', 'open', 'detected again by the nightly drift check')];
          await tx.reconciliationException.updateMany({
            where: { id, status: 'cleared', updatedAt: row.updatedAt },
            data: { status: 'open', diffPesewas: d.diffPesewas, details: d.details as never, events: events as never },
          });
        }
        const open = await tx.reconciliationException.count({ where: { runId, status: 'open' } });
        const upd = await tx.reconciliationRun.updateMany({ where: { id: runId, status: 'open' }, data: { openExceptions: open } });
        if (upd.count !== 1) throw new AppError(httpStatus.CONFLICT, 'The day is closed');
      }),
    ).catch(e => {
      // A day closed meanwhile is simply not touched. P2002: another pod
      // created the same exception row first (the drift check runs on every
      // pod), so the data is already right.
      if ((e as { statusCode?: number })?.statusCode === httpStatus.CONFLICT) return;
      if ((e as { code?: string })?.code === 'P2002') return;
      throw e;
    });
  }
  return { recorded: true, drift: detected.length > 0 };
};

// ---- uploads ---------------------------------------------------------------------

const openRunOrThrow = async (date: string) => {
  assertDate(date);
  const run = await prisma.reconciliationRun.findUnique({ where: { id: runIdOf(date) } });
  if (!run) throw new AppError(httpStatus.NOT_FOUND, 'No run for this day yet; run the day first');
  if (run.status === 'closed') throw new AppError(httpStatus.CONFLICT, 'This day is closed');
  return run;
};

const uploadStatement = async (date: string, source: 'provider' | 'bank', buffer: Buffer, actor: Actor) => {
  const text = buffer.toString('utf8');
  let parsed: { rows: Record<string, unknown>[]; totalPesewas: number };
  try {
    const lag = new Date(assertDate(date).getTime() + BANK_LAG_DAYS * DAY_MS).toISOString().slice(0, 10);
    parsed = (
      source === 'provider'
        ? parseProviderStatement(text, { date })
        : parseBankStatement(text, { from: date, to: lag })
    ) as never;
  } catch (e) {
    const err = e as { message: string; details?: string[] };
    throw new AppError(httpStatus.UNPROCESSABLE_ENTITY, [err.message, ...(err.details ?? [])].join('; ').slice(0, 1500));
  }
  const runId = runIdOf(date);
  const sha256 = createHash('sha256').update(buffer).digest('hex');
  await prisma.$transaction(
    async tx => {
      const run = await tx.reconciliationRun.findUnique({ where: { id: runId } });
      if (!run) throw new AppError(httpStatus.NOT_FOUND, 'No run for this day yet; run the day first');
      if (run.status === 'closed') throw new AppError(httpStatus.CONFLICT, 'This day is closed');
      if (run.runningSince && Date.now() - run.runningSince.getTime() < RUN_STALE_MS) {
        throw new AppError(httpStatus.CONFLICT, 'A run for this day is in progress');
      }
      // Bumping runCount also invalidates a close request prepared before this upload.
      const uploads = [
        ...((run.uploads as unknown[] | null) ?? []),
        { source, rows: parsed.rows.length, totalPesewas: parsed.totalPesewas, at: new Date().toISOString(), by: actor.userId, sha256 },
      ];
      const claimed = await tx.reconciliationRun.updateMany({
        where: { id: runId, status: 'open', runCount: run.runCount },
        data: { uploads: uploads as never, dirty: true, runCount: { increment: 1 } },
      });
      if (claimed.count !== 1) throw new AppError(httpStatus.CONFLICT, 'The run changed; try again');
      await tx.reconciliationStatementLine.deleteMany({ where: { runId, source } });
      for (const part of chunk(parsed.rows, 1000)) {
        await tx.reconciliationStatementLine.createMany({
          data: part.map(r => ({
            runId,
            source,
            lineNo: r.lineNo as number,
            date: r.date as string,
            reference: r.reference as string,
            transactionId: (r.transactionId as string | null | undefined) ?? null,
            type: (r.type as string | undefined) ?? null,
            amountPesewas: r.amountPesewas as number,
            chargesPesewas: (r.chargesPesewas as number | null | undefined) ?? null,
          })),
        });
      }
    },
    { maxWait: 10_000, timeout: 60_000 },
  );
  await audit.record({
    actorId: actor.userId,
    actorRole: actor.role,
    action: `reconciliation.${source}_statement_uploaded`,
    entityType: 'reconciliation_run',
    entityId: runId,
    after: { rows: parsed.rows.length, totalPesewas: parsed.totalPesewas, sha256 },
    ip: actor.ip,
  });
  return { date, source, rows: parsed.rows.length, totalPesewas: parsed.totalPesewas, sha256, note: 'Run the day again to match the new statement' };
};

// ---- reads and exception handling ------------------------------------------------

const listRuns = (limit = 31) =>
  prisma.reconciliationRun.findMany({ orderBy: { date: 'desc' }, take: Math.min(Math.max(limit, 1), 100) });

const CLOSE_TYPES = ['finance.daily_close', 'finance.daily_close_override'];

const getRun = async (date: string) => {
  assertDate(date);
  const run = await prisma.reconciliationRun.findUnique({ where: { id: runIdOf(date) } });
  if (!run) throw new AppError(httpStatus.NOT_FOUND, 'No run for this day');
  const [exceptions, closeRequests] = await Promise.all([
    prisma.reconciliationException.findMany({ where: { runId: run.id }, orderBy: [{ status: 'asc' }, { kind: 'asc' }], take: 2000 }),
    prisma.approvalRequest.findMany({
      where: { entityType: 'reconciliation_run', entityId: run.id, type: { in: CLOSE_TYPES } },
      orderBy: { createdAt: 'desc' },
      take: 10,
      select: { id: true, type: true, status: true, makerId: true, checkerId: true, founderRequired: true, createdAt: true, executedAt: true, executionError: true },
    }),
  ]);
  return { run, exceptions, closeRequests };
};

type ExceptionStatus = 'open' | 'explained' | 'corrected';
const OBJECT_ID = /^[a-f\d]{24}$/i;

/** Maps a Mongo write conflict to a clean 409. */
const withBusy = async <T>(fn: () => Promise<T>): Promise<T> => {
  try {
    return await fn();
  } catch (e) {
    if ((e as { code?: string })?.code === 'P2034') throw new AppError(httpStatus.CONFLICT, 'Busy; please try again');
    throw e;
  }
};

const updateException = async (
  id: string,
  body: { status: ExceptionStatus; note: string; correctionApprovalId?: string },
  actor: Actor,
) => {
  const row = await prisma.reconciliationException.findUnique({ where: { id } });
  if (!row) throw new AppError(httpStatus.NOT_FOUND, 'Exception not found');
  const run = await prisma.reconciliationRun.findUnique({ where: { id: row.runId }, select: { status: true } });
  if (!run || run.status === 'closed') throw new AppError(httpStatus.CONFLICT, 'The day is closed; its exceptions are frozen');
  if (row.status === 'cleared') throw new AppError(httpStatus.CONFLICT, 'This exception is no longer detected');
  if (body.status === 'corrected') {
    if (!body.correctionApprovalId || !OBJECT_ID.test(body.correctionApprovalId)) {
      throw new AppError(httpStatus.BAD_REQUEST, 'correctionApprovalId (the ledger.correction request) is required');
    }
    const req = await prisma.approvalRequest.findUnique({
      where: { id: body.correctionApprovalId },
      select: { type: true, status: true, payload: true },
    });
    if (!req || req.type !== 'ledger.correction') {
      throw new AppError(httpStatus.BAD_REQUEST, 'The linked request must be a ledger.correction request');
    }
    // Only a posted correction counts, and it must reverse a journal of THIS exception.
    if (req.status !== APPROVAL_STATUS.EXECUTED) {
      throw new AppError(httpStatus.BAD_REQUEST, 'The linked correction has not been executed yet');
    }
    const journalId = (req.payload as { journalId?: unknown } | null)?.journalId;
    const own = ((row.details as { journalIds?: unknown } | null)?.journalIds as unknown[] | undefined) ?? [];
    if (typeof journalId !== 'string' || !own.includes(journalId)) {
      throw new AppError(httpStatus.BAD_REQUEST, 'The linked correction does not reverse a journal of this exception (use explained otherwise)');
    }
  }
  const events = [...((row.events as unknown as ExceptionEvent[]) ?? []), eventOf(actor.userId, row.status, body.status, body.note)];
  // One transaction that also writes the run row: a close that lands meanwhile
  // conflicts with it, so a closed day's exceptions can never change.
  await withBusy(() =>
    prisma.$transaction(async tx => {
      const upd = await tx.reconciliationException.updateMany({
        where: { id, status: row.status, updatedAt: row.updatedAt },
        data: {
          status: body.status,
          note: body.note,
          correctionApprovalId: body.status === 'corrected' ? body.correctionApprovalId : row.correctionApprovalId,
          events: events as never,
        },
      });
      if (upd.count !== 1) throw new AppError(httpStatus.CONFLICT, 'The exception changed; reload and try again');
      const open = await tx.reconciliationException.count({ where: { runId: row.runId, status: 'open' } });
      const runRow = await tx.reconciliationRun.updateMany({ where: { id: row.runId, status: 'open' }, data: { openExceptions: open } });
      if (runRow.count !== 1) throw new AppError(httpStatus.CONFLICT, 'The day is closed; its exceptions are frozen');
    }),
  );
  await audit.record({
    actorId: actor.userId,
    actorRole: actor.role,
    action: 'reconciliation.exception_updated',
    entityType: 'reconciliation_exception',
    entityId: id,
    before: { status: row.status },
    after: { status: body.status, correctionApprovalId: body.correctionApprovalId ?? null },
    reason: body.note,
    ip: actor.ip,
  });
  return prisma.reconciliationException.findUnique({ where: { id } });
};

// ---- daily close (maker-checker) ---------------------------------------------------

type CloseBody = { idempotencyKey: string; note: string; override?: boolean };

const prepareClose = async (date: string, body: CloseBody, actor: Actor, access: Access, now = new Date()) => {
  assertDate(date);
  assertFinished(date, now);
  const run = await prisma.reconciliationRun.findUnique({ where: { id: runIdOf(date) } });
  if (!run) throw new AppError(httpStatus.NOT_FOUND, 'No run for this day');
  if (run.status === 'closed') throw new AppError(httpStatus.CONFLICT, 'This day is already closed');
  if (!run.finishedAt || run.runningSince) throw new AppError(httpStatus.CONFLICT, 'The run is not finished');
  if (run.dirty) throw new AppError(httpStatus.CONFLICT, 'A statement was uploaded after the last run; run the day again first');
  const open = await prisma.reconciliationException.count({ where: { runId: run.id, status: 'open' } });
  const needsOverride = open > 0;
  if (needsOverride && body.override !== true) {
    throw new AppError(httpStatus.CONFLICT, `${open} exception(s) are still open: explain or correct them, or close with override and a note (Founder or deputy approves)`);
  }
  // An approved close that could not execute (stale: the day was re-run or
  // changed) can never succeed and cannot be cancelled by anyone, so it is
  // superseded here; otherwise it would block the day for good.
  const stuck = await prisma.approvalRequest.findMany({
    where: { entityType: 'reconciliation_run', entityId: run.id, type: { in: CLOSE_TYPES }, status: APPROVAL_STATUS.APPROVED, executionError: { not: null } },
    select: { id: true, payload: true, executionClaimedAt: true },
  });
  const claimStale = new Date(now.getTime() - EXECUTION_CLAIM_STALE_MS);
  const staleIds = stuck
    .filter(r => (r.payload as { runCount?: number } | null)?.runCount !== run.runCount)
    .filter(r => !r.executionClaimedAt || r.executionClaimedAt < claimStale)
    .map(r => r.id);
  let supersededCount = 0;
  if (staleIds.length) {
    // Conditional again on "approved, not claimed": a retry that started meanwhile wins.
    const res = await prisma.approvalRequest.updateMany({
      where: { id: { in: staleIds }, status: APPROVAL_STATUS.APPROVED, AND: [unset('executionClaimedAt')] },
      data: { status: APPROVAL_STATUS.CANCELLED, decisionReason: 'Superseded: the day changed after it was prepared and a new close was prepared', decidedAt: now },
    });
    supersededCount = res.count;
  }
  if (supersededCount > 0) {
    await audit.record({
      actorId: actor.userId,
      actorRole: actor.role,
      action: 'reconciliation.close_superseded',
      entityType: 'reconciliation_run',
      entityId: run.id,
      after: { requestIds: staleIds, superseded: supersededCount },
    });
  }
  const pending = await prisma.approvalRequest.findFirst({
    where: { entityType: 'reconciliation_run', entityId: run.id, type: { in: CLOSE_TYPES }, status: { in: [APPROVAL_STATUS.PENDING, APPROVAL_STATUS.APPROVED] } },
    select: { id: true, makerId: true, idempotencyKey: true },
  });
  // The run count is part of the key, so a replay of an old key after a re-run
  // creates a fresh request instead of returning the stale one.
  const key = `recon-close:${run.id}:${run.runCount}:${body.idempotencyKey}`;
  if (pending && !(pending.makerId === actor.userId && pending.idempotencyKey === key)) {
    throw new AppError(httpStatus.CONFLICT, 'A close request for this day is already waiting');
  }
  const t = (run.totals ?? {}) as { ledger?: { providerNetPesewas?: number; journalCount?: number; journalTotalPesewas?: number } };
  const { request, created } = await approvalServices.createRequest(
    {
      type: needsOverride ? 'finance.daily_close_override' : 'finance.daily_close',
      payload: {
        date,
        runId: run.id,
        runCount: run.runCount,
        openExceptions: open,
        override: needsOverride,
        ledgerNetPesewas: t.ledger?.providerNetPesewas ?? null,
        journalCount: t.ledger?.journalCount ?? null,
        journalTotalPesewas: t.ledger?.journalTotalPesewas ?? null,
      },
      entityType: 'reconciliation_run',
      entityId: run.id,
      reason: body.note,
      idempotencyKey: key,
    },
    actor,
    access,
  );
  return { request, created, openExceptions: open, override: needsOverride };
};

/** Approval executor for both close types. Idempotent. */
export const executeClose = async (ctx: ApprovalExecutorContext) => {
  const p = (ctx.request.payload ?? {}) as {
    date?: unknown;
    runId?: unknown;
    runCount?: unknown;
    override?: unknown;
    journalCount?: unknown;
  };
  if (typeof p.date !== 'string' || typeof p.runId !== 'string' || typeof p.runCount !== 'number') {
    throw new AppError(httpStatus.BAD_REQUEST, 'payload needs date, runId and runCount');
  }
  assertDate(p.date);
  if (p.runId !== runIdOf(p.date)) throw new AppError(httpStatus.BAD_REQUEST, 'payload.runId does not match the date');
  const isOverrideType = ctx.request.type === 'finance.daily_close_override';
  if ((p.override === true) !== isOverrideType) {
    throw new AppError(httpStatus.BAD_REQUEST, 'The override flag does not match the approval type');
  }
  if (ctx.request.makerId === ctx.actor.userId) throw new AppError(httpStatus.FORBIDDEN, 'You cannot approve your own request');
  const run = await prisma.reconciliationRun.findUnique({ where: { id: p.runId } });
  if (!run) throw new AppError(httpStatus.NOT_FOUND, 'Run not found');
  if (run.status === 'closed') {
    if (run.closeApprovalId === ctx.request.id) return { closed: true, date: run.date, already: true };
    throw new AppError(httpStatus.CONFLICT, 'This day was closed by another request');
  }
  if (!run.finishedAt || run.runningSince) throw new AppError(httpStatus.CONFLICT, 'The run is not finished');
  if (run.dirty) throw new AppError(httpStatus.CONFLICT, 'A statement was uploaded after the last run; run the day again');
  if (run.runCount !== p.runCount) {
    throw new AppError(httpStatus.CONFLICT, 'The day was re-run or changed after this request was prepared; prepare a new close');
  }
  const { start, end } = bounds(run.date);
  const snapshot = await groupDayTotals(start, end);
  const totals = (run.totals ?? {}) as { ledger?: { journalCount?: number } };
  if (typeof totals.ledger?.journalCount === 'number' && totals.ledger.journalCount !== snapshot.journalCount) {
    throw new AppError(httpStatus.CONFLICT, 'Ledger postings changed since the run; run the day again');
  }
  // The open count and the close are one transaction; every exception edit
  // writes the run row too, so a concurrent reopen conflicts instead of slipping through.
  const open = await withBusy(() =>
    prisma.$transaction(async tx => {
      const n = await tx.reconciliationException.count({ where: { runId: run.id, status: 'open' } });
      if (n > 0 && !isOverrideType) {
        throw new AppError(httpStatus.CONFLICT, `${n} exception(s) are open; a close with open exceptions needs the override request`);
      }
      const { count } = await tx.reconciliationRun.updateMany({
        where: { id: run.id, status: 'open', runCount: run.runCount, dirty: false, AND: [unset('runningSince')] },
        data: {
          status: 'closed',
          closedAt: new Date(),
          closedById: ctx.actor.userId,
          closeApprovalId: ctx.request.id,
          closeOverride: isOverrideType,
          openExceptions: n,
          closeSnapshot: { journalCount: snapshot.journalCount, journalTotalPesewas: snapshot.journalTotalPesewas, openExceptions: n } as never,
        },
      });
      if (count !== 1) throw new AppError(httpStatus.CONFLICT, 'The day changed while closing; try again');
      return n;
    }),
  );
  await audit.record({
    actorId: ctx.actor.userId,
    actorRole: ctx.actor.role,
    action: 'reconciliation.closed',
    entityType: 'reconciliation_run',
    entityId: run.id,
    after: { openExceptions: open, override: isOverrideType, approvalId: ctx.request.id, makerId: ctx.request.makerId },
  });
  return { closed: true, date: run.date, openExceptions: open, override: isOverrideType };
};

export const reconciliationServices = {
  runReconciliation,
  runScheduledReconciliation,
  recordNightlyDrift,
  uploadStatement,
  listRuns,
  getRun,
  updateException,
  prepareClose,
  openRunOrThrow,
};
