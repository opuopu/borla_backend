// P2-FIN-1 / CD-28: reconciliation matching, CSV limits, run idempotency,
// closed-day refusal and the maker-checker close. Money code: tested on purpose.
jest.mock('@app/shared/prisma', () => {
  const db: any = {
    reconciliationRun: { create: jest.fn(), findUnique: jest.fn(), updateMany: jest.fn() },
    reconciliationException: { count: jest.fn(), findUnique: jest.fn(), updateMany: jest.fn() },
    reconciliationStatementLine: { deleteMany: jest.fn(), createMany: jest.fn() },
    ledgerJournal: { groupBy: jest.fn() },
    ledgerEntry: { groupBy: jest.fn() },
    auditLog: { create: jest.fn() },
    approvalRequest: { findUnique: jest.fn(), updateMany: jest.fn(), create: jest.fn(), findFirst: jest.fn() },
  };
  db.$transaction = (fn: (tx: unknown) => unknown) => fn(db);
  return { __esModule: true, default: db };
});
jest.mock('@app/modules/settings/settings.service', () => ({
  getSetting: jest.fn().mockResolvedValue('01:00'),
}));

import { unset } from '@app/utils/unset';
import prisma from '@app/shared/prisma';
import { getSetting } from '@app/modules/settings/settings.service';
import { accessServices } from '@app/modules/access/access.service';
import { assertCanApprove } from '@app/modules/approvals/approval.service';
import {
  CSV_MAX_LINES,
  parseBankStatement,
  parseCsvRows,
  parseProviderStatement,
} from '@app/modules/reconciliation/reconciliation.csv';
import { EXCEPTION_KIND, matchSources } from '@app/modules/reconciliation/reconciliation.matching';
import { reconciliationServices, executeClose, runReconciliation, runScheduledReconciliation } from '@app/modules/reconciliation/reconciliation.service';

const db = prisma as any;
const MAKER = '64b7f0c2a1b2c3d4e5f60001';
const CHECKER = '64b7f0c2a1b2c3d4e5f60002';

describe('matching', () => {
  const ledger = [
    { kind: 'collection' as const, ref: 'BB1', hubtelId: 'H1', amountPesewas: 4000, feePesewas: 40, journalIds: ['j1'] },
    { kind: 'collection' as const, ref: 'BB2', hubtelId: 'H2', amountPesewas: 4000, feePesewas: 40, journalIds: ['j2'] },
    { kind: 'collection' as const, ref: 'BB3', hubtelId: null, amountPesewas: 5000, feePesewas: 0, journalIds: ['j3'] },
    { kind: 'payout' as const, ref: 'WD1', hubtelId: null, amountPesewas: 3000, feePesewas: 50, journalIds: ['j4'] },
    { kind: 'refund' as const, ref: 'BB9', hubtelId: 'H9', amountPesewas: 4000, feePesewas: 0, journalIds: ['j5'] },
  ];
  const stored = [
    { kind: 'collection' as const, ref: 'BB1', hubtelId: 'H1', amountPesewas: 4000, feePesewas: null, source: 'stored' as const },
    { kind: 'collection' as const, ref: 'BB2', hubtelId: 'H2', amountPesewas: 4000, feePesewas: null, source: 'stored' as const },
    { kind: 'payout' as const, ref: 'WD1', hubtelId: null, amountPesewas: 3000, feePesewas: null, source: 'stored' as const },
    { kind: 'collection' as const, ref: 'BB7', hubtelId: 'H7', amountPesewas: 1000, feePesewas: null, source: 'stored' as const },
  ];
  // Matches BB1 by id (different reference), BB2 with a wrong amount and fee, BB3 missing.
  const statement = [
    { kind: 'collection' as const, ref: 'OTHER', hubtelId: 'H1', amountPesewas: 4000, feePesewas: 40, source: 'statement' as const },
    { kind: 'collection' as const, ref: 'BB2', hubtelId: 'H2', amountPesewas: 3900, feePesewas: 60, source: 'statement' as const },
  ];

  it('classifies ledger vs provider vs bank differences', () => {
    const r = matchSources({ ledger, stored, statement, bankTotalPesewas: 7000, tolerancePesewas: 0, date: '2026-11-13' });
    const by = (k: string) => r.exceptions.filter(e => e.kind === k);
    expect(by(EXCEPTION_KIND.ledgerNotProvider).map(e => e.reference).sort()).toEqual(['collection:BB3', 'refund:BB9']);
    expect(by(EXCEPTION_KIND.providerNotLedger).map(e => e.reference)).toEqual(['collection:BB7']);
    const am = by(EXCEPTION_KIND.amountMismatch);
    expect(am).toHaveLength(1);
    expect(am[0]).toMatchObject({ reference: 'collection:BB2', ledgerPesewas: 4000, providerPesewas: 3900, diffPesewas: -100 });
    expect(by(EXCEPTION_KIND.feeMismatch)).toHaveLength(1);
    expect(by(EXCEPTION_KIND.feeMismatch)[0]).toMatchObject({ reference: 'collection:BB2', ledgerPesewas: 40, providerPesewas: 60 });
    // BB1 matched through the Hubtel id: no exception for it.
    expect(r.exceptions.some(e => e.reference.includes('BB1') || e.reference.includes('OTHER'))).toBe(false);
    // ledger net = (4000-40)+(4000-40)+5000-(3000+50)-4000 = 5870
    expect(r.ledgerNetPesewas).toBe(5870);
    const bank = by(EXCEPTION_KIND.bankDifference);
    expect(bank).toHaveLength(1);
    expect(bank[0]).toMatchObject({ bankPesewas: 7000, ledgerPesewas: 5870, diffPesewas: 1130 });
    expect(r.matched).toBe(2); // BB1 and WD1
  });

  it('respects the tolerance and skips the bank check without an upload', () => {
    const r = matchSources({ ledger, stored, statement, bankTotalPesewas: null, tolerancePesewas: 100, date: '2026-11-13' });
    expect(r.exceptions.some(e => e.kind === EXCEPTION_KIND.amountMismatch)).toBe(false);
    expect(r.exceptions.some(e => e.kind === EXCEPTION_KIND.feeMismatch)).toBe(false);
    expect(r.exceptions.some(e => e.kind === EXCEPTION_KIND.bankDifference)).toBe(false);
  });

  it('a refund and its payment with the same reference stay separate', () => {
    const r = matchSources({
      ledger: [
        { kind: 'collection', ref: 'P', amountPesewas: 100, feePesewas: 0, journalIds: ['a'] },
        { kind: 'refund', ref: 'P', amountPesewas: 100, feePesewas: 0, journalIds: ['b'] },
      ],
      stored: [{ kind: 'collection', ref: 'P', amountPesewas: 100, feePesewas: null, source: 'stored' }],
      statement: [],
      bankTotalPesewas: null,
      tolerancePesewas: 0,
      date: '2026-11-13',
    });
    expect(r.exceptions.map(e => e.reference)).toEqual(['refund:P']);
  });
});

describe('CSV parser', () => {
  const header = 'date,clientReference,transactionId,type,amount,charges\n';
  it('parses quoted fields, CRLF, BOM and decimal amounts to pesewas', () => {
    const csv = `﻿${header.replace('\n', '\r\n')}2026-11-13,"BB-1",H1,collection,40.00,0.4\r\n2026-11-13,BB-2,,payout,12.5,\r\n`;
    const r = parseProviderStatement(csv);
    expect(r.rows).toHaveLength(2);
    expect(r.rows[0]).toMatchObject({ reference: 'BB-1', amountPesewas: 4000, chargesPesewas: 40, type: 'collection' });
    expect(r.rows[1]).toMatchObject({ amountPesewas: 1250, chargesPesewas: null });
    expect(r.totalPesewas).toBe(5250);
  });

  it('rejects bad lines as a whole and lists them', () => {
    const csv = `${header}2026-13-40,BB-1,,collection,40.00,\n2026-11-13,=cmd|x,,collection,1.234,\n2026-11-13,BB-3,,sale,5,\n`;
    expect(() => parseProviderStatement(csv)).toThrow(/invalid lines/);
    try {
      parseProviderStatement(csv);
    } catch (e: any) {
      expect(e.details.join('|')).toMatch(/line 2: date/);
      expect(e.details.join('|')).toMatch(/line 3/);
      expect(e.details.join('|')).toMatch(/line 4: type/);
    }
  });

  it('rejects duplicates, missing columns, unclosed quotes and NUL bytes', () => {
    expect(() => parseProviderStatement(`${header}2026-11-13,A,,collection,1,\n2026-11-13,A,,collection,1,\n`)).toThrow();
    expect(() => parseBankStatement('date,amount\n2026-11-13,1\n')).toThrow(/Missing column/);
    expect(() => parseCsvRows('a,"b\n')).toThrow(/not closed/);
    expect(() => parseCsvRows('a,b\u0000\n')).toThrow(/not a text CSV/);
    expect(() => parseCsvRows('a,"b"c\n')).toThrow(/closing quote/);
  });

  it('enforces the line, size and field limits', () => {
    const ok = 'date,reference,amount\n' + Array.from({ length: CSV_MAX_LINES }, (_, i) => `2026-11-13,R${i},1`).join('\n');
    expect(parseBankStatement(ok).rows).toHaveLength(CSV_MAX_LINES);
    expect(() => parseCsvRows(ok + '\n2026-11-13,RX,1')).toThrow(/more than 20000 lines/);
    expect(() => parseCsvRows('x'.repeat(5 * 1024 * 1024 + 1))).toThrow(/5 MB/);
    expect(() => parseCsvRows(`a,${'y'.repeat(201)}\n`)).toThrow(/200 characters/);
  });

  it('rejects rows outside the run day and amounts beyond 32 bits', () => {
    expect(() => parseProviderStatement(`${header}2026-11-12,A,,collection,1,\n`, { date: '2026-11-13' })).toThrow(/invalid lines/);
    expect(parseProviderStatement(`${header}2026-11-13,A,,collection,1,\n`, { date: '2026-11-13' }).rows).toHaveLength(1);
    const bank = 'date,reference,amount\n';
    expect(() => parseBankStatement(`${bank}2026-11-20,S1,1\n`, { from: '2026-11-13', to: '2026-11-16' })).toThrow();
    expect(parseBankStatement(`${bank}2026-11-15,S1,1\n`, { from: '2026-11-13', to: '2026-11-16' }).rows).toHaveLength(1);
    expect(() => parseBankStatement(`${bank}2026-11-13,S1,25000000.00\n`)).toThrow();
  });

  it('bank amounts may be negative, provider amounts may not', () => {
    expect(parseBankStatement('date,reference,amount\n2026-11-13,S1,-5.50\n').totalPesewas).toBe(-550);
    expect(() => parseProviderStatement(`${header}2026-11-13,A,,collection,-1,\n`)).toThrow();
  });
});

describe('run claim', () => {
  const NOW = new Date('2026-11-14T01:05:00.000Z');
  beforeEach(() => {
    jest.resetAllMocks();
    (getSetting as jest.Mock).mockResolvedValue('01:00');
    db.reconciliationRun.create.mockRejectedValue(Object.assign(new Error('dup'), { code: 'P2002' }));
  });

  it('refuses a day that is not finished', async () => {
    await expect(runReconciliation('2026-11-14', { by: 'x', now: NOW })).rejects.toMatchObject({ statusCode: 409 });
    expect(db.reconciliationRun.create).not.toHaveBeenCalled();
  });

  it('never re-runs a closed day', async () => {
    db.reconciliationRun.findUnique.mockResolvedValue({ id: 'recon:2026-11-13', status: 'closed' });
    await expect(runReconciliation('2026-11-13', { by: 'x', now: NOW })).rejects.toThrow(/closed/);
    await expect(runReconciliation('2026-11-13', { by: 'cron', scheduled: true, now: NOW })).rejects.toThrow(/closed/);
    expect(db.reconciliationRun.updateMany).not.toHaveBeenCalled();
  });

  it('the nightly job does not repeat a finished run', async () => {
    db.reconciliationRun.findUnique.mockResolvedValue({ finishedAt: new Date(), status: 'open' });
    await expect(runScheduledReconciliation(NOW)).resolves.toMatchObject({ ran: false, reason: 'already_ran' });
    expect(db.reconciliationRun.create).not.toHaveBeenCalled();
  });

  it('the nightly job waits for the run time', async () => {
    await expect(runScheduledReconciliation(new Date('2026-11-14T00:30:00.000Z'))).resolves.toMatchObject({ ran: false, reason: 'not_due' });
  });

  it('a run in progress is not started twice', async () => {
    db.reconciliationRun.findUnique.mockResolvedValue({ id: 'recon:2026-11-13', status: 'open', runningSince: NOW, finishedAt: null });
    db.reconciliationRun.updateMany.mockResolvedValue({ count: 0 });
    await expect(runReconciliation('2026-11-13', { by: 'x', now: NOW })).rejects.toMatchObject({ statusCode: 409 });
  });
});

describe('daily close', () => {
  const run = (o: Record<string, unknown> = {}) => ({
    id: 'recon:2026-11-13',
    date: '2026-11-13',
    status: 'open',
    runCount: 3,
    runningSince: null,
    dirty: false,
    finishedAt: new Date(),
    totals: { ledger: { journalCount: 5 } },
    ...o,
  });
  const ctx = (type: string, over: Record<string, unknown> = {}, actor = CHECKER) => ({
    request: {
      id: '64b7f0c2a1b2c3d4e5f60099',
      type,
      payload: { date: '2026-11-13', runId: 'recon:2026-11-13', runCount: 3, override: type.endsWith('override'), ...over },
      amountPesewas: null,
      currency: 'GHS',
      entityType: 'reconciliation_run',
      entityId: 'recon:2026-11-13',
      makerId: MAKER,
      checkerId: actor,
    },
    actor: { userId: actor, role: 'sub_admin' },
  });
  beforeEach(() => {
    jest.resetAllMocks();
    db.ledgerJournal.groupBy.mockResolvedValue([{ kind: 'momo_received', _count: { _all: 5 }, _sum: { totalPesewas: 20000 } }]);
    db.ledgerEntry.groupBy.mockResolvedValue([]);
    db.reconciliationRun.updateMany.mockResolvedValue({ count: 1 });
    db.reconciliationException.count.mockResolvedValue(0);
  });

  it('closes a clean day once', async () => {
    db.reconciliationRun.findUnique.mockResolvedValue(run());
    const r: any = await executeClose(ctx('finance.daily_close') as never);
    expect(r).toMatchObject({ closed: true, override: false });
    const where = db.reconciliationRun.updateMany.mock.calls[0][0].where;
    expect(where).toMatchObject({ status: 'open', runCount: 3, dirty: false });
  });

  it('is idempotent for the request that closed it, refuses another', async () => {
    db.reconciliationRun.findUnique.mockResolvedValue(run({ status: 'closed', closeApprovalId: '64b7f0c2a1b2c3d4e5f60099' }));
    await expect(executeClose(ctx('finance.daily_close') as never)).resolves.toMatchObject({ already: true });
    db.reconciliationRun.findUnique.mockResolvedValue(run({ status: 'closed', closeApprovalId: 'other' }));
    await expect(executeClose(ctx('finance.daily_close') as never)).rejects.toMatchObject({ statusCode: 409 });
  });

  it('refuses the maker as executor, a stale run count and unfinished or dirty runs', async () => {
    db.reconciliationRun.findUnique.mockResolvedValue(run());
    await expect(executeClose(ctx('finance.daily_close', {}, MAKER) as never)).rejects.toMatchObject({ statusCode: 403 });
    await expect(executeClose(ctx('finance.daily_close', { runCount: 2 }) as never)).rejects.toThrow(/re-run/);
    db.reconciliationRun.findUnique.mockResolvedValue(run({ dirty: true }));
    await expect(executeClose(ctx('finance.daily_close') as never)).rejects.toThrow(/uploaded/);
    db.reconciliationRun.findUnique.mockResolvedValue(run({ finishedAt: null }));
    await expect(executeClose(ctx('finance.daily_close') as never)).rejects.toThrow(/not finished/);
    expect(db.reconciliationRun.updateMany).not.toHaveBeenCalled();
  });

  it('open exceptions need the override type', async () => {
    db.reconciliationRun.findUnique.mockResolvedValue(run());
    db.reconciliationException.count.mockResolvedValue(2);
    await expect(executeClose(ctx('finance.daily_close') as never)).rejects.toThrow(/override/);
    const r: any = await executeClose(ctx('finance.daily_close_override') as never);
    expect(r).toMatchObject({ closed: true, openExceptions: 2, override: true });
  });

  it('refuses when postings changed since the run or the flag and type disagree', async () => {
    db.reconciliationRun.findUnique.mockResolvedValue(run({ totals: { ledger: { journalCount: 4 } } }));
    await expect(executeClose(ctx('finance.daily_close') as never)).rejects.toThrow(/postings changed/);
    db.reconciliationRun.findUnique.mockResolvedValue(run());
    await expect(executeClose(ctx('finance.daily_close', { override: true }) as never)).rejects.toMatchObject({ statusCode: 400 });
  });

  it('approver rules: FAP approves, FAN cannot, override needs Founder or a deputy, no self-approval', () => {
    const staff = (id: string, profiles: string[], deputy = false) =>
      accessServices.buildAccess({ id, role: 'sub_admin' }, { profiles, zoneIds: [], allZones: true, isFounderDeputy: deputy });
    const req = (type: string) => ({ type, makerId: MAKER, amountPesewas: null, payload: {} });
    const fap = staff(CHECKER, ['FAP']);
    expect(() => assertCanApprove(req('finance.daily_close'), fap, 50000)).not.toThrow();
    expect(() => assertCanApprove(req('finance.daily_close'), staff(CHECKER, ['FAN']), 50000)).toThrow();
    expect(() => assertCanApprove(req('finance.daily_close'), staff(MAKER, ['FAP']), 50000)).toThrow(/own request/);
    expect(() => assertCanApprove(req('finance.daily_close_override'), fap, 50000)).toThrow(/Founder/);
    expect(() => assertCanApprove(req('finance.daily_close_override'), staff(CHECKER, ['FAP'], true), 50000)).not.toThrow();
    expect(() => assertCanApprove(req('finance.daily_close_override'), staff(CHECKER, ['FND']), 50000)).not.toThrow();
  });
});

describe('prepare close and exception correction', () => {
  const NOW = new Date('2026-11-14T10:00:00.000Z');
  const access = accessServices.buildAccess(
    { id: MAKER, role: 'sub_admin' },
    { profiles: ['FAN'], zoneIds: [], allZones: true, isFounderDeputy: false },
  );
  const run = (o: Record<string, unknown> = {}) => ({
    id: 'recon:2026-11-13',
    date: '2026-11-13',
    status: 'open',
    runCount: 4,
    runningSince: null,
    dirty: false,
    finishedAt: new Date(),
    totals: { ledger: { journalCount: 5 } },
    ...o,
  });
  beforeEach(() => {
    jest.resetAllMocks();
    db.approvalRequest.updateMany.mockResolvedValue({ count: 0 });
    db.approvalRequest.findMany = jest.fn().mockResolvedValue([]);
    db.approvalRequest.findFirst.mockResolvedValue(null);
    db.approvalRequest.findUnique.mockResolvedValue(null);
    db.approvalRequest.create.mockImplementation(async ({ data }: any) => ({ id: 'req1', ...data }));
  });
  const actor = { userId: MAKER, role: 'sub_admin' };

  it('open exceptions need override: true and use the override type', async () => {
    db.reconciliationRun.findUnique.mockResolvedValue(run());
    db.reconciliationException.count.mockResolvedValue(2);
    await expect(
      reconciliationServices.prepareClose('2026-11-13', { idempotencyKey: 'key-12345', note: 'ten chars note' }, actor, access, NOW),
    ).rejects.toMatchObject({ statusCode: 409 });
    const r: any = await reconciliationServices.prepareClose('2026-11-13', { idempotencyKey: 'key-12345', note: 'ten chars note', override: true }, actor, access, NOW);
    expect(r.override).toBe(true);
    expect(db.approvalRequest.create.mock.calls[0][0].data.type).toBe('finance.daily_close_override');
  });

  it('refuses a dirty run, an unfinished day and a closed day', async () => {
    const body = { idempotencyKey: 'key-12345', note: 'ten chars note' };
    db.reconciliationRun.findUnique.mockResolvedValue(run({ dirty: true }));
    await expect(reconciliationServices.prepareClose('2026-11-13', body, actor, access, NOW)).rejects.toThrow(/uploaded/);
    await expect(reconciliationServices.prepareClose('2026-11-14', body, actor, access, NOW)).rejects.toThrow(/not finished/);
    db.reconciliationRun.findUnique.mockResolvedValue(run({ status: 'closed' }));
    await expect(reconciliationServices.prepareClose('2026-11-13', body, actor, access, NOW)).rejects.toThrow(/already closed/);
  });

  it('supersedes only a stale approved close and binds the key to the run count', async () => {
    db.reconciliationRun.findUnique.mockResolvedValue(run());
    db.reconciliationException.count.mockResolvedValue(0);
    db.approvalRequest.findMany = jest.fn().mockResolvedValue([
      { id: 'stale1', payload: { runCount: 3 }, executionClaimedAt: null },
      { id: 'retryable', payload: { runCount: 4 }, executionClaimedAt: null }, // same run count: kept for retryExecution
      { id: 'running', payload: { runCount: 3 }, executionClaimedAt: new Date(NOW.getTime() - 1000) }, // executing now
    ]);
    db.approvalRequest.updateMany.mockResolvedValue({ count: 1 });
    await reconciliationServices.prepareClose('2026-11-13', { idempotencyKey: 'key-12345', note: 'ten chars note' }, actor, access, NOW);
    const call = db.approvalRequest.updateMany.mock.calls[0][0];
    expect(call.where.id.in).toEqual(['stale1']);
    expect(call.where).toMatchObject({ status: 'APPROVED', AND: [unset('executionClaimedAt')] });
    expect(db.approvalRequest.create.mock.calls[0][0].data.idempotencyKey).toBe('recon-close:recon:2026-11-13:4:key-12345');
  });

  it('a second pending close for the day is refused', async () => {
    db.reconciliationRun.findUnique.mockResolvedValue(run());
    db.reconciliationException.count.mockResolvedValue(0);
    db.approvalRequest.findFirst.mockResolvedValue({ id: 'x', makerId: CHECKER, idempotencyKey: 'other' });
    await expect(
      reconciliationServices.prepareClose('2026-11-13', { idempotencyKey: 'key-12345', note: 'ten chars note' }, actor, access, NOW),
    ).rejects.toThrow(/already waiting/);
  });

  const exc = (o: Record<string, unknown> = {}) => ({
    id: 'recon:2026-11-13:LEDGER_NOT_PROVIDER:collection:A',
    runId: 'recon:2026-11-13',
    status: 'open',
    events: [],
    updatedAt: new Date(),
    details: { journalIds: ['j1'] },
    ...o,
  });
  const corr = '64b7f0c2a1b2c3d4e5f60077';

  it('corrected needs an executed correction that reverses a journal of this exception', async () => {
    db.reconciliationException.findUnique.mockResolvedValue(exc());
    db.reconciliationRun.findUnique.mockResolvedValue({ status: 'open' });
    const body = { status: 'corrected' as const, note: 'ten chars note', correctionApprovalId: corr };
    db.approvalRequest.findUnique.mockResolvedValue({ type: 'ledger.correction', status: 'PENDING', payload: { journalId: 'j1' } });
    await expect(reconciliationServices.updateException('x', body, actor)).rejects.toThrow(/not been executed/);
    db.approvalRequest.findUnique.mockResolvedValue({ type: 'ledger.correction', status: 'EXECUTED', payload: { journalId: 'other' } });
    await expect(reconciliationServices.updateException('x', body, actor)).rejects.toThrow(/does not reverse/);
    db.approvalRequest.findUnique.mockResolvedValue({ type: 'refund.manual', status: 'EXECUTED', payload: {} });
    await expect(reconciliationServices.updateException('x', body, actor)).rejects.toThrow(/ledger.correction/);
  });

  it('an explanation appends to the history; a closed day is frozen', async () => {
    db.reconciliationException.findUnique.mockResolvedValue(exc());
    db.reconciliationRun.findUnique.mockResolvedValue({ status: 'open' });
    db.reconciliationException.updateMany.mockResolvedValue({ count: 1 });
    db.reconciliationException.count.mockResolvedValue(0);
    db.reconciliationRun.updateMany.mockResolvedValue({ count: 1 });
    await reconciliationServices.updateException('x', { status: 'explained', note: 'Hubtel settled it late' }, actor);
    const call = db.reconciliationException.updateMany.mock.calls[0][0];
    expect(call.where).toHaveProperty('updatedAt');
    expect(call.data.events).toHaveLength(1);
    expect(call.data.events[0]).toMatchObject({ from: 'open', to: 'explained', by: MAKER });
    // The close landing meanwhile (run row no longer open) rolls the edit back with a 409.
    db.reconciliationRun.updateMany.mockResolvedValue({ count: 0 });
    await expect(reconciliationServices.updateException('x', { status: 'explained', note: 'Hubtel settled it late' }, actor)).rejects.toThrow(/closed/);
    db.reconciliationRun.findUnique.mockResolvedValue({ status: 'closed' });
    await expect(reconciliationServices.updateException('x', { status: 'explained', note: 'Hubtel settled it late' }, actor)).rejects.toThrow(/frozen/);
  });
});
