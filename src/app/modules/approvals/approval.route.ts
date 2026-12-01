import { randomUUID } from 'node:crypto';
import { Request, Response, Router } from 'express';
import httpStatus from 'http-status';
import validateRequest from '../../middleware/validateRequest';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { assertTwoFactorSession, getAccess, resolveStaffAccess } from '../access/access.middleware';
import AppError from '../../error/AppError';
import { GOVERNANCE_CLASSES } from '../settings/settings.constants';
import { approvalServices } from './approval.service';
import { approvalValidations } from './approval.validation';

const SETTING_APPROVAL_TYPES = new Set<string>(
  Object.values(GOVERNANCE_CLASSES).map(c => c.approvalType),
);

const router = Router();

const actorOf = (req: Request) => ({
  userId: (req.user as { userId: string }).userId,
  role: req.user.role as string,
  ip: req.ip ?? null,
});

// Any staff member signs in; what they can see or do is decided by the
// permissions inside the service (per request type).
router.use(resolveStaffAccess);

router.get(
  '/types',
  catchAsync(async (_req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Approval types retrieved successfully',
      data: approvalServices.listTypes(getAccess(res)),
    });
  }),
);

router.get(
  '/',
  validateRequest(approvalValidations.listApprovalZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    const q = req.query as Record<string, string>;
    const result = await approvalServices.listRequests(
      {
        status: q.status,
        type: q.type,
        mine: q.mine === 'true',
        entityType: q.entityType,
        entityId: q.entityId,
        page: q.page ? Number(q.page) : undefined,
        limit: q.limit ? Number(q.limit) : undefined,
      },
      getAccess(res),
    );
    res.status(httpStatus.OK).json({
      success: true,
      message: 'Approval requests retrieved successfully',
      data: result.data,
      meta: result.meta,
    });
  }),
);

router.post(
  '/',
  validateRequest(approvalValidations.createApprovalZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    // Setting changes are prepared through POST /settings/:key/propose (it
    // validates the value and zone and fixes the payload shape).
    if (SETTING_APPROVAL_TYPES.has(req.body.type)) {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        'Use POST /settings/:key/propose for setting changes',
      );
    }
    // P1-MON-HUB4b: a refund close is prepared from the refund only (wait,
    // eligibility, one open request per refund).
    if (req.body.type === 'refund.close_confirmed') {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        'Use POST /refunds/:id/close-confirmed to close a refund',
      );
    }
    const header = req.headers['idempotency-key'];
    const key =
      (Array.isArray(header) ? header[0] : header) ?? req.body.idempotencyKey ?? randomUUID();
    const { request, created } = await approvalServices.createRequest(
      { ...req.body, idempotencyKey: String(key) },
      actorOf(req),
      getAccess(res),
    );
    sendResponse(res, {
      statusCode: created ? httpStatus.CREATED : httpStatus.OK,
      success: true,
      message: created ? 'Approval request created' : 'Approval request already exists',
      data: request,
    });
  }),
);

router.get(
  '/:id',
  validateRequest(approvalValidations.idParamZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Approval request retrieved successfully',
      data: await approvalServices.getRequest(String(req.params.id), getAccess(res)),
    });
  }),
);

const decision = (kind: 'approve' | 'reject') =>
  catchAsync(async (req: Request, res: Response) => {
    // Every approval permission needs a 2FA session (CD-65).
    await assertTwoFactorSession(req);
    const data = await approvalServices.decide(
      String(req.params.id),
      kind,
      req.body?.reason,
      actorOf(req),
      getAccess(res),
    );
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: kind === 'approve' ? 'Request approved' : 'Request rejected',
      data,
    });
  });

router.post('/:id/approve', validateRequest(approvalValidations.decisionZodSchema), decision('approve'));
router.post('/:id/reject', validateRequest(approvalValidations.decisionZodSchema), decision('reject'));

router.post(
  '/:id/cancel',
  validateRequest(approvalValidations.decisionZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Request cancelled',
      data: await approvalServices.cancelRequest(
        String(req.params.id),
        req.body?.reason,
        actorOf(req),
        getAccess(res),
      ),
    });
  }),
);

// Retry a failed execution of an approved request (needs the type's approve permission).
router.post(
  '/:id/execute',
  validateRequest(approvalValidations.idParamZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    await assertTwoFactorSession(req);
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Execution attempted',
      data: await approvalServices.retryExecution(String(req.params.id), actorOf(req), getAccess(res)),
    });
  }),
);

export const approvalRoutes = router;
