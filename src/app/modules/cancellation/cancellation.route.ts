import { Request, Response, Router } from 'express';
import httpStatus from 'http-status';
import { z } from 'zod';
import auth from '../../middleware/auth';
import validateRequest from '../../middleware/validateRequest';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { requirePermission } from '../access/access.middleware';
import { USER_ROLE } from '../users/user.constants';
import { cancellationServices } from './cancellation.service';

// P1-DSP-4: cancellation fee (CD-41, CD-56).
const router = Router();
const objectId = z.string().regex(/^[a-f\d]{24}$/i, 'Invalid id');
const bookingParam = z.object({ params: z.object({ bookingId: objectId }) });
const ok = (res: Response, message: string, data: unknown, meta?: unknown) =>
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message, data, meta: meta as never });
const userId = (req: Request) => (req.user as { userId: string }).userId;

/** Customer: what cancelling now would mean (stage, warning, fee to acknowledge). */
router.get(
  '/preview/:bookingId',
  auth(USER_ROLE.user, USER_ROLE.institute, USER_ROLE.vendor),
  validateRequest(bookingParam),
  catchAsync(async (req, res) =>
    ok(res, 'Cancellation preview', await cancellationServices.preview(String(req.params.bookingId), userId(req))),
  ),
);

/** Rider: the customer paid the fee in cash at the door. */
router.patch(
  '/:bookingId/cash-received',
  auth(USER_ROLE.rider),
  validateRequest(bookingParam),
  catchAsync(async (req, res) =>
    ok(res, 'Cancellation fee recorded as paid in cash', await cancellationServices.confirmCashFee(String(req.params.bookingId), userId(req))),
  ),
);

router.get(
  '/',
  requirePermission('jobs.view:view', 'jobs.cancel:do', 'refunds:view'),
  validateRequest(
    z.object({
      query: z
        .object({
          status: z.enum(['due', 'paid_cash', 'waived']).optional(),
          customerId: objectId.optional(),
          riderId: objectId.optional(),
          page: z.coerce.number().int().min(1).optional(),
          limit: z.coerce.number().int().min(1).max(100).optional(),
        })
        .passthrough(),
    }),
  ),
  catchAsync(async (req, res) => {
    const q = req.query as Record<string, string | undefined>;
    const r = await cancellationServices.listFees({
      status: q.status,
      customerId: q.customerId,
      riderId: q.riderId,
      page: Number(q.page ?? 1),
      limit: Number(q.limit ?? 20),
    });
    ok(res, 'Cancellation fees retrieved successfully', r.items, r.meta);
  }),
);

router.patch(
  '/:bookingId/waive',
  requirePermission('jobs.cancel:do'),
  validateRequest(bookingParam.extend({ body: z.object({ reason: z.string().trim().min(5).max(500) }).strict() })),
  catchAsync(async (req, res) =>
    ok(
      res,
      'Cancellation fee waived',
      await cancellationServices.waiveFee(String(req.params.bookingId), req.body.reason, {
        userId: userId(req),
        role: req.user.role as string,
      }),
    ),
  ),
);

export const cancellationRoutes = router;
