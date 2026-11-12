import { Request, Response, Router } from 'express';
import httpStatus from 'http-status';
import AppError from '../../error/AppError';
import validateRequest from '../../middleware/validateRequest';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { getAccess, requirePermission } from '../access/access.middleware';
import { approvalServices } from '../approvals/approval.service';
import { registerApprovalExecutor } from '../approvals/approval.registry';
import { refundServices } from './refund.service';
import { refundValidations } from './refund.validation';

// P1-MON-6: refund queue. Approval of a refund is a `refund.manual` request
// (maker-checker, no self-approval, Founder or deputy above the threshold).
registerApprovalExecutor('refund.manual', async ({ request, actor }) => {
  const refundId = (request.payload as { refundId?: unknown })?.refundId;
  if (typeof refundId !== 'string') throw new AppError(httpStatus.BAD_REQUEST, 'payload.refundId missing');
  return refundServices.executeApprovedRefund(refundId, request.id, actor);
});

const router = Router();
const staffOf = (req: Request) => ({
  userId: (req.user as { userId: string }).userId,
  role: req.user.role as string,
  ip: req.ip ?? null,
});
const ok = (res: Response, message: string, data: unknown, meta?: never) =>
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message, data, meta });

const VIEW = ['refunds:view', 'refunds:prepare', 'refunds:approve', 'ledger.view:view'];

router.get(
  '/',
  requirePermission(...VIEW),
  validateRequest(refundValidations.listRefundsZodSchema),
  catchAsync(async (req, res) => {
    const q = req.query as Record<string, string | undefined>;
    const result = await refundServices.list({
      status: q.status,
      kind: q.kind,
      bookingId: q.bookingId,
      page: Number(q.page ?? 1),
      limit: Number(q.limit ?? 20),
    });
    ok(res, 'Refunds retrieved successfully', result.items, result.meta as never);
  }),
);

router.get(
  '/:id',
  requirePermission(...VIEW),
  catchAsync(async (req, res) => ok(res, 'Refund retrieved successfully', await refundServices.getOne(String(req.params.id)))),
);

/** Maker: starts a manual refund and its approval request in one step. */
router.post(
  '/',
  requirePermission('refunds:prepare'),
  validateRequest(refundValidations.createRefundZodSchema),
  catchAsync(async (req, res) => {
    const actor = staffOf(req);
    const access = getAccess(res);
    const refund = await refundServices.createManualRefund(req.body, actor);
    const { request } = await approvalServices.createRequest(
      {
        type: 'refund.manual',
        payload: { refundId: refund.id, bookingId: refund.bookingId },
        amountPesewas: refund.amountPesewas,
        entityType: 'refund',
        entityId: refund.id,
        reason: req.body.reason,
        idempotencyKey: `refund:${req.body.idempotencyKey}`,
      },
      actor as never,
      access,
    );
    await refundServices.linkApproval(refund.id, request.id);
    sendResponse(res, {
      statusCode: httpStatus.CREATED,
      success: true,
      message: 'Refund requested; waiting for approval',
      data: { refund, approvalRequestId: request.id },
    });
  }),
);

/** Maker: asks approval for a refund the system queued (e.g. duplicate payment). */
router.post(
  '/:id/request-approval',
  requirePermission('refunds:prepare'),
  validateRequest(refundValidations.requestApprovalZodSchema),
  catchAsync(async (req, res) => {
    const refund = await refundServices.getOne(String(req.params.id));
    const { request } = await approvalServices.createRequest(
      {
        type: 'refund.manual',
        payload: { refundId: refund.id, bookingId: refund.bookingId },
        amountPesewas: refund.amountPesewas,
        entityType: 'refund',
        entityId: refund.id,
        reason: req.body.reason,
        idempotencyKey: `refund:${req.body.idempotencyKey}`,
      },
      staffOf(req) as never,
      getAccess(res),
    );
    await refundServices.linkApproval(refund.id, request.id);
    ok(res, 'Approval requested', { refundId: refund.id, approvalRequestId: request.id });
  }),
);

router.post(
  '/:id/reject',
  requirePermission('refunds:approve'),
  validateRequest(refundValidations.rejectZodSchema),
  catchAsync(async (req, res) => {
    await refundServices.rejectRefund(String(req.params.id), req.body.reason, staffOf(req));
    ok(res, 'Refund rejected', { id: req.params.id });
  }),
);

/** Finance records a refund paid by hand while Hubtel calls are off (CD-70). */
router.post(
  '/:id/mark-paid',
  requirePermission('refunds:approve'),
  validateRequest(refundValidations.markPaidZodSchema),
  catchAsync(async (req, res) =>
    ok(res, 'Refund marked as paid', await refundServices.markPaid(String(req.params.id), req.body.providerReference, staffOf(req))),
  ),
);

router.post(
  '/process-provider-queue',
  requirePermission('refunds:approve'),
  catchAsync(async (_req, res) => ok(res, 'Provider queue processed', await refundServices.processProviderQueue())),
);

export const refundRoutes = router;
