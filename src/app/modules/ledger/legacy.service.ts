// P1-MON-7 / CD-76: legacy (pre-ledger) wallet balances are reviewed by
// Finance before anything reaches the ledger.
//
// 1. scripts/migrate-money.cjs creates one LegacyBalanceReview per legacy
//    wallet (history totals as evidence) and posts nothing.
// 2. A Finance maker classifies the balance: earnings + deposits + held -
//    commission owed must equal the legacy balance (integer pesewas). This
//    creates an approval request 'ledger.legacy_opening' (maker-checker, no
//    self-approval, Founder/deputy above the threshold, CD-60).
// 3. On approval the executor posts one balanced journal:
//      CREDIT WITHDRAWABLE_EARNINGS   earnings (verified rider earnings only)
//      CREDIT OPERATING_AVAILABLE     rider-funded deposits (never earnings)
//      CREDIT EARNINGS_HELD           reserved / disputed amounts
//      DEBIT  COMMISSION_RECEIVABLE   commission owed (plus a 'legacy'
//                                     PaymentAllocation so CD-54 recovery and
//                                     the CD-55 debt block see it)
//      net    OPENING_BALANCE_EQUITY
//    Commission owed is recovered at once from what was just credited
//    (earnings first, then the operating wallet, CD-54).
// 4. A held amount is released later ('ledger.legacy_release', always the
//    Founder or a deputy) to withdrawable earnings or the operating wallet.
// A classification that books more as earnings, or less as deposits, than the
// history-based suggestion needs override=true and goes to the Founder or a
// deputy ('ledger.legacy_opening_override').
import httpStatus from 'http-status';
import AppError from '../../error/AppError';
import prisma from '../../shared/prisma';
import { audit } from '../audit/audit.service';
import { Access } from '../access/access.service';
import { approvalServices } from '../approvals/approval.service';
import { APPROVAL_STATUS } from '../approvals/approval.types';
import type { ApprovalExecutorContext } from '../approvals/approval.registry';
import { ACCOUNT, LEDGER_KIND } from './ledger.constants';
import { Leg, ledgerTransaction, platformAccount, postJournal, riderAccount, Tx } from './ledger.service';
import { recoverRiderDebt } from './ledger.postings';

export type LegacyHistory = {
  topUpsPesewas: number; // successful TOPUP
  rideEarningsPesewas: number; // rider share of successful RIDE_PAYMENT
  bonusesPesewas: number; // successful BONUS
  commissionPesewas: number; // successful COMMISSION charged to the rider
  withdrawalsPesewas: number; // successful WITHDRAWAL
  pendingPesewas: number; // pending rows of any type (unsettled)
  pendingCount: number;
  transactionCount: number;
};

export type LegacySplit = {
  earningsPesewas: number;
  depositsPesewas: number;
  heldPesewas: number;
  commissionOwedPesewas: number;
};

export const LEGACY_STATUS = {
  PENDING_REVIEW: 'pending_review',
  SUBMITTED: 'submitted',
  POSTED: 'posted',
} as const;

const isNonNegInt = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 0;
const num = (v: unknown) => (Number.isInteger(v) ? (v as number) : 0);

export const historyDerivedBalance = (h: LegacyHistory) =>
  h.topUpsPesewas + h.rideEarningsPesewas + h.bonusesPesewas - h.commissionPesewas - h.withdrawalsPesewas;

/**
 * A suggestion only; Finance decides. Deposits first (a rider-funded deposit
 * must never be classified as earnings), then earnings explained by the
 * history, and whatever the history does not explain is held for review.
 * Always reconciles to the legacy balance.
 */
export const suggestSplit = (balancePesewas: number, h: LegacyHistory): LegacySplit => {
  if (balancePesewas <= 0) {
    return { earningsPesewas: 0, depositsPesewas: 0, heldPesewas: 0, commissionOwedPesewas: -balancePesewas };
  }
  const deposits = Math.min(balancePesewas, Math.max(0, h.topUpsPesewas - h.commissionPesewas));
  const earnings = Math.min(
    balancePesewas - deposits,
    Math.max(0, h.rideEarningsPesewas + h.bonusesPesewas - h.withdrawalsPesewas),
  );
  return {
    earningsPesewas: earnings,
    depositsPesewas: deposits,
    heldPesewas: balancePesewas - deposits - earnings,
    commissionOwedPesewas: 0,
  };
};

/** Throws unless the split is four non-negative integers that reconcile to the balance. */
export const assertSplitReconciles = (balancePesewas: number, s: LegacySplit) => {
  const parts = [s.earningsPesewas, s.depositsPesewas, s.heldPesewas, s.commissionOwedPesewas];
  if (!parts.every(isNonNegInt)) {
    throw new AppError(httpStatus.UNPROCESSABLE_ENTITY, 'Every amount must be a whole number of pesewas, 0 or more');
  }
  const net = s.earningsPesewas + s.depositsPesewas + s.heldPesewas - s.commissionOwedPesewas;
  if (net !== balancePesewas) {
    throw new AppError(
      httpStatus.UNPROCESSABLE_ENTITY,
      `The classification does not reconcile: earnings + deposits + held - commission owed = ${net}, legacy balance = ${balancePesewas} pesewas`,
    );
  }
  const gross = grossOf(s);
  if (gross <= 0) throw new AppError(httpStatus.UNPROCESSABLE_ENTITY, 'Nothing to classify');
  return gross;
};

export const grossOf = (s: LegacySplit) =>
  s.earningsPesewas + s.depositsPesewas + s.heldPesewas + s.commissionOwedPesewas;

/** The opening journal legs for an approved split (balanced by construction). */
export const openingLegs = (riderId: string, s: LegacySplit): Leg[] => {
  const legs: Leg[] = [
    { account: riderAccount(ACCOUNT.withdrawable, riderId), side: 'CREDIT', amountPesewas: s.earningsPesewas },
    { account: riderAccount(ACCOUNT.operatingAvailable, riderId), side: 'CREDIT', amountPesewas: s.depositsPesewas },
    { account: riderAccount(ACCOUNT.earningsHeld, riderId), side: 'CREDIT', amountPesewas: s.heldPesewas },
    { account: riderAccount(ACCOUNT.commissionReceivable, riderId), side: 'DEBIT', amountPesewas: s.commissionOwedPesewas },
  ];
  const net = s.earningsPesewas + s.depositsPesewas + s.heldPesewas - s.commissionOwedPesewas;
  if (net > 0) legs.push({ account: platformAccount(ACCOUNT.openingBalanceEquity), side: 'DEBIT', amountPesewas: net });
  if (net < 0) legs.push({ account: platformAccount(ACCOUNT.openingBalanceEquity), side: 'CREDIT', amountPesewas: -net });
  return legs;
};

const splitOf = (v: unknown): LegacySplit => {
  const o = (v ?? {}) as Record<string, unknown>;
  return {
    earningsPesewas: o.earningsPesewas as number,
    depositsPesewas: o.depositsPesewas as number,
    heldPesewas: o.heldPesewas as number,
    commissionOwedPesewas: o.commissionOwedPesewas as number,
  };
};

const historyOf = (v: unknown): LegacyHistory => {
  const o = (v ?? {}) as Record<string, unknown>;
  return {
    topUpsPesewas: num(o.topUpsPesewas),
    rideEarningsPesewas: num(o.rideEarningsPesewas),
    bonusesPesewas: num(o.bonusesPesewas),
    commissionPesewas: num(o.commissionPesewas),
    withdrawalsPesewas: num(o.withdrawalsPesewas),
    pendingPesewas: num(o.pendingPesewas),
    pendingCount: num(o.pendingCount),
    transactionCount: num(o.transactionCount),
  };
};

type Row = NonNullable<Awaited<ReturnType<typeof prisma.legacyBalanceReview.findUnique>>>;

/** A submitted row whose request was rejected or cancelled is back in review. */
const effectiveStatus = (row: Row, requestStatus: string | null | undefined) => {
  if (
    row.status === LEGACY_STATUS.SUBMITTED &&
    (requestStatus === APPROVAL_STATUS.REJECTED || requestStatus === APPROVAL_STATUS.CANCELLED)
  ) {
    return LEGACY_STATUS.PENDING_REVIEW;
  }
  return row.status;
};

const present = (row: Row, requestStatus?: string | null) => ({
  ...row,
  status: effectiveStatus(row, requestStatus),
  approvalStatus: requestStatus ?? null,
  historyDerivedPesewas: historyDerivedBalance(historyOf(row.history)),
  suggested: suggestSplit(row.legacyBalancePesewas, historyOf(row.history)),
});

const requestStatuses = async (ids: (string | null)[]) => {
  const list = ids.filter((x): x is string => !!x);
  if (!list.length) return new Map<string, string>();
  const rows = await prisma.approvalRequest.findMany({ where: { id: { in: list } }, select: { id: true, status: true } });
  return new Map(rows.map(r => [r.id, r.status]));
};

/** Puts submitted rows whose request was rejected or cancelled back in review (stored, so lists filter in the DB). */
const syncRejected = async () => {
  const submitted = await prisma.legacyBalanceReview.findMany({
    where: { status: LEGACY_STATUS.SUBMITTED },
    select: { id: true, approvalRequestId: true },
    take: 500,
  });
  const statuses = await requestStatuses(submitted.map(r => r.approvalRequestId));
  for (const r of submitted) {
    const st = r.approvalRequestId ? statuses.get(r.approvalRequestId) : null;
    if (st === APPROVAL_STATUS.REJECTED || st === APPROVAL_STATUS.CANCELLED) {
      await prisma.legacyBalanceReview.updateMany({
        where: { id: r.id, status: LEGACY_STATUS.SUBMITTED, approvalRequestId: r.approvalRequestId },
        data: { status: LEGACY_STATUS.PENDING_REVIEW },
      });
    }
  }
};

const list = async (q: { status?: string; riderId?: string; page: number; limit: number }) => {
  await syncRejected();
  const where = {
    ...(q.riderId ? { riderId: q.riderId } : {}),
    ...(q.status ? { status: q.status } : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.legacyBalanceReview.findMany({ where, orderBy: { createdAt: 'asc' }, skip: (q.page - 1) * q.limit, take: q.limit }),
    prisma.legacyBalanceReview.count({ where }),
  ]);
  const statuses = await requestStatuses(rows.map(r => r.approvalRequestId));
  const items = rows.map(r => present(r, r.approvalRequestId ? statuses.get(r.approvalRequestId) : null));
  return { items, meta: { page: q.page, limit: q.limit, total, totalPage: Math.ceil(total / q.limit) } };
};

const findOrThrow = async (id: string) => {
  const row = await prisma.legacyBalanceReview.findUnique({ where: { id } });
  if (!row) throw new AppError(httpStatus.NOT_FOUND, 'Legacy balance review not found');
  return row;
};

const getOne = async (id: string) => {
  const row = await findOrThrow(id);
  const statuses = await requestStatuses([row.approvalRequestId, ...row.releaseRequestIds]);
  return {
    ...present(row, row.approvalRequestId ? statuses.get(row.approvalRequestId) : null),
    releases: row.releaseRequestIds.map(rid => ({ approvalRequestId: rid, status: statuses.get(rid) ?? null })),
  };
};

type Staff = { userId: string; role: string; ip?: string | null };

/** Maker: classify the legacy balance and ask for approval. */
const classify = async (
  id: string,
  body: LegacySplit & { note: string; idempotencyKey: string; override?: boolean },
  actor: Staff,
  access: Access,
) => {
  const row = await findOrThrow(id);
  if (row.ownerRole !== 'rider') {
    throw new AppError(httpStatus.CONFLICT, 'This legacy wallet does not belong to a rider; handle it outside this flow');
  }
  if (row.status === LEGACY_STATUS.POSTED) throw new AppError(httpStatus.CONFLICT, 'Already posted');
  if (row.status === LEGACY_STATUS.SUBMITTED && row.approvalRequestId) {
    const current = await prisma.approvalRequest.findUnique({ where: { id: row.approvalRequestId }, select: { status: true } });
    if (current && current.status !== APPROVAL_STATUS.REJECTED && current.status !== APPROVAL_STATUS.CANCELLED) {
      throw new AppError(httpStatus.CONFLICT, 'A classification is already waiting for approval');
    }
  }
  const split = splitOf(body);
  const gross = assertSplitReconciles(row.legacyBalancePesewas, split);
  // "Only verified rider earnings" / "a deposit should not be classified as
  // earnings": going beyond what the history supports is an explicit override.
  const suggested = suggestSplit(row.legacyBalancePesewas, historyOf(row.history));
  const outside =
    split.earningsPesewas > suggested.earningsPesewas || split.depositsPesewas < suggested.depositsPesewas;
  if (outside && body.override !== true) {
    throw new AppError(
      httpStatus.UNPROCESSABLE_ENTITY,
      `The history supports at most ${suggested.earningsPesewas} pesewas of earnings and at least ${suggested.depositsPesewas} of deposits; send override=true (Founder or deputy approval) to go beyond it`,
    );
  }

  const { request, created } = await approvalServices.createRequest(
    {
      type: outside ? 'ledger.legacy_opening_override' : 'ledger.legacy_opening',
      payload: { action: 'open', reviewId: row.id, riderId: row.riderId, walletId: row.walletId, override: outside, ...split },
      amountPesewas: gross,
      entityType: 'legacy_balance_review',
      entityId: row.id,
      reason: body.note,
      idempotencyKey: `legacy:${row.id}:${body.idempotencyKey}`,
    },
    actor,
    access,
  );
  if (!created) {
    if (request.entityId === row.id && request.status === APPROVAL_STATUS.PENDING && row.approvalRequestId === request.id) {
      return { reviewId: row.id, approvalRequestId: request.id, classification: splitOf(request.payload), duplicate: true };
    }
    throw new AppError(httpStatus.CONFLICT, 'This idempotency key was already used; send a new one');
  }
  // Only move the row from the state read above (a concurrent classify loses).
  const moved = await prisma.legacyBalanceReview.updateMany({
    where: { id: row.id, status: row.status, approvalRequestId: row.approvalRequestId },
    data: {
      status: LEGACY_STATUS.SUBMITTED,
      classification: split as never,
      note: body.note,
      preparedById: actor.userId,
      preparedAt: new Date(),
      approvalRequestId: request.id,
    },
  });
  if (moved.count !== 1) {
    await approvalServices.cancelRequest(request.id, 'Superseded by a concurrent classification', actor, access);
    throw new AppError(httpStatus.CONFLICT, 'The review changed meanwhile; reload and try again');
  }
  await audit.record({
    actorId: actor.userId,
    actorRole: actor.role,
    ip: actor.ip,
    action: 'legacy_balance.classified',
    entityType: 'legacy_balance_review',
    entityId: row.id,
    after: { ...split, override: outside, approvalRequestId: request.id },
    reason: body.note,
  });
  return { reviewId: row.id, approvalRequestId: request.id, classification: split, override: outside };
};

/** Maker: release (part of) a posted legacy held amount once the dispute is resolved in the rider's favour. */
const requestRelease = async (
  id: string,
  body: { amountPesewas: number; destination: 'withdrawable' | 'operating'; note: string; idempotencyKey: string },
  actor: Staff,
  access: Access,
) => {
  const row = await findOrThrow(id);
  if (row.status !== LEGACY_STATUS.POSTED) throw new AppError(httpStatus.CONFLICT, 'The opening balance is not posted yet');
  if (!isNonNegInt(body.amountPesewas) || body.amountPesewas <= 0 || body.amountPesewas > row.heldOutstandingPesewas) {
    throw new AppError(
      httpStatus.UNPROCESSABLE_ENTITY,
      `Amount must be between 1 and the held amount still outstanding (${row.heldOutstandingPesewas} pesewas)`,
    );
  }
  const { request, created } = await approvalServices.createRequest(
    {
      type: 'ledger.legacy_release',
      payload: { action: 'release', reviewId: row.id, riderId: row.riderId, destination: body.destination },
      amountPesewas: body.amountPesewas,
      entityType: 'legacy_balance_review',
      entityId: row.id,
      reason: body.note,
      idempotencyKey: `legacy-release:${row.id}:${body.idempotencyKey}`,
    },
    actor,
    access,
  );
  if (!created) {
    if (request.entityId === row.id && row.releaseRequestIds.includes(request.id)) {
      return { reviewId: row.id, approvalRequestId: request.id, duplicate: true };
    }
    // A crash between create and link left the request unlinked: link it now.
    if (request.entityId === row.id && request.status === APPROVAL_STATUS.PENDING) {
      await prisma.legacyBalanceReview.update({
        where: { id: row.id },
        data: { releaseRequestIds: { push: request.id } },
      });
      return { reviewId: row.id, approvalRequestId: request.id, duplicate: true };
    }
    throw new AppError(httpStatus.CONFLICT, 'This idempotency key was already used; send a new one');
  }
  await prisma.legacyBalanceReview.update({
    where: { id: row.id },
    data: { releaseRequestIds: { push: request.id } },
  });
  return { reviewId: row.id, approvalRequestId: request.id };
};

// ---- executor ----------------------------------------------------------------

const openingJournalId = (walletId: string) => `legacy-opening:${walletId}`;

const executeOpen = async (tx: Tx, ctx: ApprovalExecutorContext) => {
  const { request, actor } = ctx;
  const p = request.payload as { reviewId?: unknown };
  if (typeof p?.reviewId !== 'string' || request.entityId !== p.reviewId) {
    throw new AppError(httpStatus.BAD_REQUEST, 'payload.reviewId missing or not the request entity');
  }
  const row = await tx.legacyBalanceReview.findUnique({ where: { id: p.reviewId } });
  if (!row) throw new AppError(httpStatus.NOT_FOUND, 'Legacy balance review not found');

  // Idempotent re-run after a crash.
  if (row.status === LEGACY_STATUS.POSTED) {
    if (row.approvalRequestId === request.id) return { created: false, journalId: row.journalId };
    throw new AppError(httpStatus.CONFLICT, 'This legacy balance was already posted by another approval');
  }
  if (row.approvalRequestId !== request.id) {
    throw new AppError(httpStatus.CONFLICT, 'This approval was superseded by a newer classification');
  }
  // An opening journal from the old migration must be reversed first (ledger.correction).
  if (row.legacyJournalId) {
    const old = await tx.ledgerJournal.findUnique({ where: { id: row.legacyJournalId }, select: { id: true } });
    const rev = await tx.ledgerJournal.findUnique({ where: { id: `${row.legacyJournalId}:rev` }, select: { id: true } });
    if (old && !rev) {
      throw new AppError(
        httpStatus.CONFLICT,
        `Reverse the unreviewed opening journal ${row.legacyJournalId} (ledger.correction) before posting`,
      );
    }
  }

  // The approved payload is the source of truth; it must still reconcile.
  const split = splitOf(request.payload);
  const gross = assertSplitReconciles(row.legacyBalancePesewas, split);
  if (request.amountPesewas !== gross) {
    throw new AppError(httpStatus.CONFLICT, 'The approved amount does not match the classification');
  }

  const claimed = await tx.legacyBalanceReview.updateMany({
    where: { id: row.id, status: LEGACY_STATUS.SUBMITTED, approvalRequestId: request.id },
    data: {
      status: LEGACY_STATUS.POSTED,
      journalId: openingJournalId(row.walletId),
      postedAt: new Date(),
      heldOutstandingPesewas: split.heldPesewas,
    },
  });
  if (claimed.count !== 1) throw Object.assign(new Error('legacy review changed'), { code: 'P2034' });

  const r = await postJournal(tx, {
    id: openingJournalId(row.walletId),
    kind: LEDGER_KIND.openingBalance,
    reasonCode: 'LEGACY_WALLET_REVIEWED',
    memo: `Legacy wallet ${row.walletId}, Finance-reviewed (approval ${request.id})`,
    legs: openingLegs(row.riderId, split),
    riderId: row.riderId,
    actor: { type: 'staff', id: actor.userId },
    currency: row.currency,
    data: { reviewId: row.id, approvalId: request.id, ...split },
  });

  if (split.commissionOwedPesewas > 0) {
    // A per-debt row so CD-54 recovery and the CD-55 debt block include it.
    // bookingId carries the legacy wallet id (no job); customerId is the rider
    // (required field; there is no customer and nothing is receivable).
    await tx.paymentAllocation.create({
      data: {
        id: `legacy:${row.walletId}`,
        bookingId: row.walletId,
        riderId: row.riderId,
        customerId: row.riderId,
        method: 'legacy',
        grossPesewas: 0,
        taxPesewas: 0,
        netPesewas: 0,
        commissionPesewas: split.commissionOwedPesewas,
        riderSharePesewas: 0,
        commissionBps: 0,
        taxBps: 0,
        currency: row.currency,
        status: 'allocated',
        commissionOutstandingPesewas: split.commissionOwedPesewas,
      },
    });
    // CD-54: recover it now from what was just credited, so nothing becomes
    // withdrawable while the legacy debt is still open.
    await recoverRiderDebt(tx, row.riderId);
  }

  await audit.record(
    {
      actorId: actor.userId,
      actorRole: actor.role,
      action: 'legacy_balance.posted',
      entityType: 'legacy_balance_review',
      entityId: row.id,
      after: { journalId: r.journalId, approvalId: request.id, ...split },
    },
    tx,
  );
  return r;
};

const executeRelease = async (tx: Tx, ctx: ApprovalExecutorContext) => {
  const { request, actor } = ctx;
  const p = request.payload as { reviewId?: unknown; destination?: unknown };
  if (
    typeof p?.reviewId !== 'string' ||
    request.entityId !== p.reviewId ||
    (p.destination !== 'withdrawable' && p.destination !== 'operating')
  ) {
    throw new AppError(httpStatus.BAD_REQUEST, 'payload needs reviewId (the request entity) and destination');
  }
  const journalId = `legacy-release:${request.id}`;
  const done = await tx.ledgerJournal.findUnique({ where: { id: journalId }, select: { id: true } });
  if (done) return { created: false, journalId };

  const amount = request.amountPesewas ?? 0;
  if (!isNonNegInt(amount) || amount <= 0) throw new AppError(httpStatus.BAD_REQUEST, 'Release amount missing');
  const row = await tx.legacyBalanceReview.findUnique({ where: { id: p.reviewId } });
  if (!row || row.status !== LEGACY_STATUS.POSTED) throw new AppError(httpStatus.CONFLICT, 'The opening balance is not posted');
  if (!row.releaseRequestIds.includes(request.id)) {
    throw new AppError(httpStatus.CONFLICT, 'Release requests must be made through the legacy balance review');
  }
  const claimed = await tx.legacyBalanceReview.updateMany({
    where: { id: row.id, heldOutstandingPesewas: { gte: amount } },
    data: { heldOutstandingPesewas: { decrement: amount } },
  });
  if (claimed.count !== 1) {
    throw new AppError(httpStatus.CONFLICT, 'The release is larger than the held amount still outstanding');
  }
  const to = p.destination === 'withdrawable' ? ACCOUNT.withdrawable : ACCOUNT.operatingAvailable;
  const r = await postJournal(tx, {
    id: journalId,
    kind: LEDGER_KIND.earningsHoldRelease,
    reasonCode: 'LEGACY_HELD_RELEASED',
    memo: `Legacy held amount released to ${p.destination} (approval ${request.id})`,
    legs: [
      { account: riderAccount(ACCOUNT.earningsHeld, row.riderId), side: 'DEBIT', amountPesewas: amount },
      { account: riderAccount(to, row.riderId), side: 'CREDIT', amountPesewas: amount },
    ],
    riderId: row.riderId,
    actor: { type: 'staff', id: actor.userId },
    currency: row.currency,
    data: { reviewId: row.id, approvalId: request.id, destination: p.destination },
  });
  // A released amount could otherwise be withdrawn while commission is owed (CD-54).
  await recoverRiderDebt(tx, row.riderId);
  await audit.record(
    {
      actorId: actor.userId,
      actorRole: actor.role,
      action: 'legacy_balance.held_released',
      entityType: 'legacy_balance_review',
      entityId: row.id,
      after: { journalId, amountPesewas: amount, destination: p.destination, approvalId: request.id },
    },
    tx,
  );
  return r;
};

const OPEN_TYPES = new Set(['ledger.legacy_opening', 'ledger.legacy_opening_override']);

export const executeLegacyApproval = async (ctx: ApprovalExecutorContext) => {
  const payload = (ctx.request.payload ?? {}) as { action?: unknown; override?: unknown };
  const typeOk =
    (payload.action === 'open' && OPEN_TYPES.has(ctx.request.type)) ||
    (payload.action === 'release' && ctx.request.type === 'ledger.legacy_release');
  if (!typeOk) throw new AppError(httpStatus.BAD_REQUEST, 'payload.action does not match the approval type');
  // An override classification must have gone through the Founder-level type.
  if (payload.override === true && ctx.request.type !== 'ledger.legacy_opening_override') {
    throw new AppError(httpStatus.BAD_REQUEST, 'An override classification needs the override approval type');
  }
  const action = payload.action;
  return ledgerTransaction(tx => (action === 'open' ? executeOpen(tx, ctx) : executeRelease(tx, ctx)));
};

export const legacyBalanceServices = { list, getOne, classify, requestRelease };
