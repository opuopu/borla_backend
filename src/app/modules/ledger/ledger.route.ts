import { Request, Response, Router } from 'express';
import httpStatus from 'http-status';
import { z } from 'zod';
import auth from '../../middleware/auth';
import validateRequest from '../../middleware/validateRequest';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import prisma from '../../shared/prisma';
import { requirePermission } from '../access/access.middleware';
import { USER_ROLE } from '../users/user.constants';
import { ledgerServices, ledgerTransaction, reverseJournal } from './ledger.service';
import AppError from '../../error/AppError';
import { audit } from '../audit/audit.service';
import { registerApprovalExecutor } from '../approvals/approval.registry';
import { moneyPostings } from './ledger.postings';
import { PAYOUT_CHANNELS, payoutServices } from '../wallets/payout.service';
import { settingsServices } from '../settings/settings.service';
import { getAccess } from '../access/access.middleware';
import { executeLegacyApproval, legacyBalanceServices } from './legacy.service';
import { listRiderWallets } from './ledger.riders';

// P1-MON-2 / CD-15 / CD-55: approval executors. Corrections are reversals
// (a replacement posting, if needed, is a separate request); write-offs need
// the Founder or a deputy (enforced by the approval type).
const REVERSIBLE_KINDS = new Set<string>(['opening_balance', 'top_up']);

registerApprovalExecutor('ledger.correction', async ({ request, actor }) => {
  const journalId = (request.payload as { journalId?: unknown })?.journalId;
  if (typeof journalId !== 'string') throw new AppError(httpStatus.BAD_REQUEST, 'payload.journalId missing');
  const result = await ledgerTransaction(async tx => {
    const original = await tx.ledgerJournal.findUnique({ where: { id: journalId } });
    if (!original) throw new AppError(httpStatus.NOT_FOUND, 'Ledger journal not found');
    // Only journals without derived rows (allocation, reservation, refund,
    // withdrawal state) can be reversed generically; the others have their own
    // correction flow (refund, release, payout reversal).
    if (!REVERSIBLE_KINDS.has(original.kind)) {
      throw new AppError(
        httpStatus.CONFLICT,
        `A ${original.kind} journal cannot be reversed directly; use its own correction flow`,
      );
    }
    if (request.amountPesewas !== null && request.amountPesewas !== original.totalPesewas) {
      throw new AppError(httpStatus.CONFLICT, 'The approved amount does not match the journal');
    }
    const r = await reverseJournal(tx, journalId, {
      reason: `Approval ${request.id}`,
      actor: { type: 'staff', id: actor.userId },
    });
    await audit.record(
      { actorId: actor.userId, actorRole: actor.role, action: 'ledger.reversed', entityType: 'ledger_journal', entityId: journalId, after: { reversal: r.journalId, approvalId: request.id } },
      tx,
    );
    return r;
  });
  return result;
});

registerApprovalExecutor('payout.writeoff', async ({ request, actor }) => {
  const p = request.payload as { bookingId?: unknown; debtor?: unknown };
  if (typeof p?.bookingId !== 'string' || (p.debtor !== 'customer' && p.debtor !== 'rider')) {
    throw new AppError(httpStatus.BAD_REQUEST, 'payload needs bookingId and debtor (customer or rider)');
  }
  return ledgerTransaction(async tx => {
    // Idempotent re-run (approvals may re-run after a crash).
    const done = await tx.ledgerJournal.findUnique({
      where: { id: `writeoff:${p.debtor}:${p.bookingId}` },
      select: { id: true, data: true },
    });
    if (done) return { created: false, journalId: done.id };
    const alloc = await tx.paymentAllocation.findUnique({ where: { id: p.bookingId as string } });
    const outstanding =
      p.debtor === 'customer'
        ? alloc?.receivableOutstandingPesewas ?? 0
        : alloc?.commissionOutstandingPesewas ?? 0;
    // The amount the Founder approved must be exactly what is written off.
    if (request.amountPesewas !== outstanding) {
      throw new AppError(
        httpStatus.CONFLICT,
        `The approved amount does not match the outstanding amount (${outstanding} pesewas)`,
      );
    }
    const r =
      p.debtor === 'customer'
        ? await moneyPostings.postCustomerWriteOff(tx, { bookingId: p.bookingId as string, approvalId: request.id, actor: { type: 'staff', id: actor.userId } })
        : await moneyPostings.postRiderCommissionWriteOff(tx, { bookingId: p.bookingId as string, approvalId: request.id, actor: { type: 'staff', id: actor.userId } });
    await audit.record(
      { actorId: actor.userId, actorRole: actor.role, action: 'ledger.write_off', entityType: 'booking', entityId: p.bookingId as string, after: { debtor: p.debtor, approvalId: request.id } },
      tx,
    );
    return r;
  });
});

// P1-MON-7 / CD-76: legacy wallet balance opening and held-amount release.
registerApprovalExecutor('ledger.legacy_opening', executeLegacyApproval);
registerApprovalExecutor('ledger.legacy_opening_override', executeLegacyApproval);
registerApprovalExecutor('ledger.legacy_release', executeLegacyApproval);

// P1-MON-2: ledger reads. Riders see their own balances; staff with
// ledger.view see accounts, entries, allocations and the drift check.
const router = Router();
const ok = (res: Response, message: string, data: unknown, meta?: unknown) =>
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message, data, meta: meta as never });

const objectId = z.string().regex(/^[a-f\d]{24}$/i, 'Invalid id');
const page = {
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
};
const VIEW = requirePermission('ledger.view:view', 'finance.reports:view');

router.get(
  '/me',
  auth(USER_ROLE.rider),
  catchAsync(async (req: Request, res: Response) => {
    const riderId = (req.user as { userId: string }).userId;
    const [summary, debt] = await Promise.all([
      ledgerServices.riderWalletSummary(riderId),
      moneyPostings.undisputedDebtPesewas(riderId),
    ]);
    ok(res, 'Wallet balances retrieved successfully', { ...summary, undisputedDebtPesewas: debt });
  }),
);

router.get(
  '/me/entries',
  auth(USER_ROLE.rider),
  validateRequest(z.object({ query: z.object(page).passthrough() })),
  catchAsync(async (req: Request, res: Response) => {
    const q = req.query as Record<string, string | undefined>;
    const r = await ledgerServices.listEntries({
      ownerType: 'rider',
      ownerId: (req.user as { userId: string }).userId,
      page: Number(q.page ?? 1),
      limit: Number(q.limit ?? 20),
    });
    ok(res, 'Wallet entries retrieved successfully', r.items, r.meta);
  }),
);

/** P1-MON-5: the MoMo network used for the rider's scheduled payouts. */
router.patch(
  '/me/payout-channel',
  auth(USER_ROLE.rider),
  validateRequest(z.object({ body: z.object({ channel: z.enum(PAYOUT_CHANNELS) }).strict() })),
  catchAsync(async (req: Request, res: Response) =>
    ok(
      res,
      'Payout channel saved',
      await payoutServices.setPayoutChannel((req.user as { userId: string }).userId, req.body.channel),
    ),
  ),
);

/** P1-MON-5: scheduled payout runs (summary per day) for Finance. */
router.get(
  '/payout-runs',
  VIEW,
  catchAsync(async (_req: Request, res: Response) =>
    ok(res, 'Payout runs retrieved successfully', {
      enabled: (await settingsServices.resolveSetting('payout.scheduledEnabled')).value === true,
      hubtelConfigured: payoutServices.hubtelPayoutConfigured(),
      runs: await payoutServices.listRuns(),
    }),
  ),
);

/** AP-17b: every rider with their wallet balances (read-only, zone-scoped). */
router.get(
  '/riders',
  VIEW,
  validateRequest(
    z.object({
      query: z
        .object({
          search: z.string().max(100).optional(),
          zoneId: objectId.optional(),
          page: z.coerce.number().int().min(1).max(10_000).optional(),
          limit: z.coerce.number().int().min(1).max(100).optional(),
        })
        .passthrough(),
    }),
  ),
  catchAsync(async (req: Request, res: Response) => {
    const q = req.query as Record<string, string | undefined>;
    const r = await listRiderWallets(
      {
        search: q.search,
        zoneId: q.zoneId,
        page: Number(q.page ?? 1),
        limit: Number(q.limit ?? 20),
      },
      res.locals.access,
    );
    ok(res, 'Rider wallets retrieved successfully', r.items, r.meta);
  }),
);

router.get(
  '/riders/:riderId',
  VIEW,
  validateRequest(z.object({ params: z.object({ riderId: objectId }) })),
  catchAsync(async (req: Request, res: Response) => {
    const riderId = String(req.params.riderId);
    const [summary, debt] = await Promise.all([
      ledgerServices.riderWalletSummary(riderId),
      moneyPostings.undisputedDebtPesewas(riderId),
    ]);
    ok(res, 'Rider balances retrieved successfully', { riderId, ...summary, undisputedDebtPesewas: debt });
  }),
);

router.get(
  '/accounts',
  VIEW,
  validateRequest(
    z.object({
      query: z
        .object({ ownerType: z.enum(['rider', 'customer', 'platform']).optional(), ownerId: z.string().max(40).optional(), code: z.string().max(60).optional(), ...page })
        .passthrough(),
    }),
  ),
  catchAsync(async (req: Request, res: Response) => {
    const q = req.query as Record<string, string | undefined>;
    const p = Number(q.page ?? 1);
    const l = Number(q.limit ?? 50);
    const where = {
      ...(q.ownerType ? { ownerType: q.ownerType } : {}),
      ...(q.ownerId ? { ownerId: q.ownerId } : {}),
      ...(q.code ? { code: q.code } : {}),
    };
    const [items, total] = await Promise.all([
      prisma.ledgerAccount.findMany({ where, orderBy: { updatedAt: 'desc' }, skip: (p - 1) * l, take: l }),
      prisma.ledgerAccount.count({ where }),
    ]);
    ok(res, 'Ledger accounts retrieved successfully', items, { page: p, limit: l, total, totalPage: Math.ceil(total / l) });
  }),
);

router.get(
  '/entries',
  VIEW,
  validateRequest(
    z.object({
      query: z
        .object({ accountId: z.string().max(120).optional(), bookingId: objectId.optional(), ownerType: z.enum(['rider', 'customer', 'platform']).optional(), ownerId: z.string().max(40).optional(), ...page })
        .passthrough()
        // E2E-43: an owner filter needs both parts; half of it used to be
        // dropped and the whole ledger came back.
        .refine(q => !q.ownerId || !!q.ownerType, {
          message: 'ownerType is required with ownerId',
          path: ['ownerType'],
        }),
    }),
  ),
  catchAsync(async (req: Request, res: Response) => {
    const q = req.query as Record<string, string | undefined>;
    const r = await ledgerServices.listEntries({
      accountId: q.accountId,
      bookingId: q.bookingId,
      ownerType: q.ownerType as never,
      ownerId: q.ownerId,
      page: Number(q.page ?? 1),
      limit: Number(q.limit ?? 50),
    });
    ok(res, 'Ledger entries retrieved successfully', r.items, r.meta);
  }),
);

router.get(
  '/allocations',
  VIEW,
  validateRequest(
    z.object({
      query: z
        .object({ riderId: objectId.optional(), customerId: objectId.optional(), method: z.enum(['cash', 'momo', 'receivable']).optional(), outstanding: z.enum(['commission', 'receivable']).optional(), ...page })
        .passthrough(),
    }),
  ),
  catchAsync(async (req: Request, res: Response) => {
    const q = req.query as Record<string, string | undefined>;
    const p = Number(q.page ?? 1);
    const l = Number(q.limit ?? 50);
    const where = {
      ...(q.riderId ? { riderId: q.riderId } : {}),
      ...(q.customerId ? { customerId: q.customerId } : {}),
      ...(q.method ? { method: q.method } : {}),
      ...(q.outstanding === 'commission' ? { commissionOutstandingPesewas: { gt: 0 } } : {}),
      ...(q.outstanding === 'receivable' ? { receivableOutstandingPesewas: { gt: 0 } } : {}),
    };
    const [items, total] = await Promise.all([
      prisma.paymentAllocation.findMany({ where, orderBy: { allocatedAt: 'desc' }, skip: (p - 1) * l, take: l }),
      prisma.paymentAllocation.count({ where }),
    ]);
    ok(res, 'Allocations retrieved successfully', items, { page: p, limit: l, total, totalPage: Math.ceil(total / l) });
  }),
);

/** Finance summary: platform account balances (revenue, custody, payables). */
router.get(
  '/summary',
  VIEW,
  catchAsync(async (_req: Request, res: Response) => {
    const [platform, byCode] = await Promise.all([
      ledgerServices.getBalances('platform', 'borla'),
      prisma.ledgerAccount.groupBy({ by: ['code'], _sum: { balancePesewas: true } }),
    ]);
    ok(res, 'Ledger summary retrieved successfully', {
      currency: 'GHS',
      platform,
      totalsByCode: Object.fromEntries(byCode.map(r => [r.code, r._sum.balancePesewas ?? 0])),
    });
  }),
);

/** One journal with its entries (the total is the approval amount of a reversal). */
router.get(
  '/journals/:id',
  VIEW,
  validateRequest(z.object({ params: z.object({ id: z.string().min(1).max(200) }) })),
  catchAsync(async (req: Request, res: Response) => {
    const id = String(req.params.id);
    const journal = await prisma.ledgerJournal.findUnique({ where: { id } });
    if (!journal) throw new AppError(httpStatus.NOT_FOUND, 'Ledger journal not found');
    const [entries, reversal] = await Promise.all([
      prisma.ledgerEntry.findMany({ where: { journalId: id }, orderBy: { createdAt: 'asc' } }),
      prisma.ledgerJournal.findUnique({ where: { id: `${id}:rev` }, select: { id: true, createdAt: true } }),
    ]);
    ok(res, 'Ledger journal retrieved successfully', { ...journal, entries, reversedBy: reversal });
  }),
);

/** Rider withdrawals (payout queue until aggregated payouts exist, P1-MON-5). */
router.get(
  '/withdrawals',
  VIEW,
  validateRequest(
    z.object({
      query: z
        .object({ status: z.enum(['pending', 'success', 'failed']).optional(), riderId: objectId.optional(), ...page })
        .passthrough(),
    }),
  ),
  catchAsync(async (req: Request, res: Response) => {
    const q = req.query as Record<string, string | undefined>;
    const p = Number(q.page ?? 1);
    const l = Number(q.limit ?? 50);
    const where = {
      type: 'WITHDRAWAL' as const,
      ...(q.status ? { status: q.status } : {}),
      ...(q.riderId ? { userId: q.riderId } : {}),
    };
    const [items, total] = await Promise.all([
      prisma.transaction.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (p - 1) * l,
        take: l,
        select: {
          id: true,
          userId: true,
          amountPesewas: true,
          amount: true,
          currency: true,
          status: true,
          clientReference: true,
          hubtelId: true,
          description: true,
          createdAt: true,
          updatedAt: true,
          user: { select: { name: true, phoneNumber: true } },
        },
      }),
      prisma.transaction.count({ where }),
    ]);
    ok(res, 'Withdrawals retrieved successfully', items, { page: p, limit: l, total, totalPage: Math.ceil(total / l) });
  }),
);

// P1-MON-7 / CD-76: Finance review of legacy (pre-ledger) wallet balances.
const legacyId = z.string().regex(/^legacy:[a-f\d]{24}$/i, 'Invalid review id');
const staffOf = (req: Request) => ({
  userId: (req.user as { userId: string }).userId,
  role: req.user.role as string,
  ip: req.ip ?? null,
});
const pesewas = z.number().int().min(0).max(100_000_000);

router.get(
  '/legacy-balances',
  VIEW,
  validateRequest(
    z.object({
      query: z
        .object({ status: z.enum(['pending_review', 'submitted', 'posted']).optional(), riderId: objectId.optional(), ...page })
        .passthrough(),
    }),
  ),
  catchAsync(async (req: Request, res: Response) => {
    const q = req.query as Record<string, string | undefined>;
    const r = await legacyBalanceServices.list({
      status: q.status,
      riderId: q.riderId,
      page: Number(q.page ?? 1),
      limit: Number(q.limit ?? 50),
    });
    ok(res, 'Legacy balance reviews retrieved successfully', r.items, r.meta);
  }),
);

router.get(
  '/legacy-balances/:id',
  VIEW,
  validateRequest(z.object({ params: z.object({ id: legacyId }) })),
  catchAsync(async (req: Request, res: Response) =>
    ok(res, 'Legacy balance review retrieved successfully', await legacyBalanceServices.getOne(String(req.params.id))),
  ),
);

/** Maker: classify the legacy balance; creates the ledger.legacy_opening approval request. */
router.patch(
  '/legacy-balances/:id/classify',
  requirePermission('ledger.correction:prepare'),
  validateRequest(
    z.object({
      params: z.object({ id: legacyId }),
      body: z
        .object({
          earningsPesewas: pesewas,
          depositsPesewas: pesewas,
          heldPesewas: pesewas,
          commissionOwedPesewas: pesewas,
          note: z.string().trim().min(10).max(1000),
          idempotencyKey: z.string().min(8).max(100),
          override: z.boolean().optional(),
        })
        .strict(),
    }),
  ),
  catchAsync(async (req: Request, res: Response) =>
    ok(
      res,
      'Classification submitted; waiting for approval',
      await legacyBalanceServices.classify(String(req.params.id), req.body, staffOf(req), getAccess(res)),
    ),
  ),
);

/** Maker: release a posted legacy held amount (dispute resolved for the rider). */
router.post(
  '/legacy-balances/:id/release',
  requirePermission('ledger.correction:prepare'),
  validateRequest(
    z.object({
      params: z.object({ id: legacyId }),
      body: z
        .object({
          amountPesewas: pesewas.min(1),
          destination: z.enum(['withdrawable', 'operating']),
          note: z.string().trim().min(10).max(1000),
          idempotencyKey: z.string().min(8).max(100),
        })
        .strict(),
    }),
  ),
  catchAsync(async (req: Request, res: Response) =>
    ok(
      res,
      'Release requested; waiting for approval',
      await legacyBalanceServices.requestRelease(String(req.params.id), req.body, staffOf(req), getAccess(res)),
    ),
  ),
);

router.get(
  '/drift',
  VIEW,
  catchAsync(async (_req: Request, res: Response) => ok(res, 'Ledger drift check', await ledgerServices.checkDrift())),
);

export const ledgerRoutes = router;
