// P2-SUP-13: /consents. The customer reads and changes their own consent and
// channel preference; an agent records a consent captured on a call or by email.
import { Request, Response, Router } from 'express';
import httpStatus from 'http-status';
import auth from '../../middleware/auth';
import validateRequest from '../../middleware/validateRequest';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { getAccess, requirePermission } from '../access/access.middleware';
import { USER_ROLE } from '../users/user.constants';
import { consentServices as svc } from './consent.service';
import { consentValidations as v } from './consent.validation';

const router = Router();

const actorOf = (req: Request) => ({
  userId: (req.user as { userId: string }).userId,
  role: req.user.role as string,
  ip: req.ip ?? null,
});
const ok = (res: Response, message: string, data: unknown) =>
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message, data });

const customerAuth = auth(USER_ROLE.user, USER_ROLE.institute, USER_ROLE.rider);

router.get(
  '/me',
  customerAuth,
  catchAsync(async (req: Request, res: Response) => {
    ok(res, 'Consent retrieved successfully', await svc.consentState(actorOf(req).userId));
  }),
);

router.patch(
  '/me',
  customerAuth,
  validateRequest(v.updateMineZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    ok(res, 'Consent updated', await svc.updateMine(actorOf(req), req.body));
  }),
);

router.get(
  '/me/history',
  customerAuth,
  validateRequest(v.historyZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    const q = req.query as Record<string, string>;
    const r = await svc.history(
      actorOf(req).userId,
      { page: q.page ? Number(q.page) : undefined, limit: q.limit ? Number(q.limit) : undefined },
      false,
    );
    res.status(httpStatus.OK).json({ success: true, message: 'Consent history retrieved', data: r.data, meta: r.meta });
  }),
);

router.post(
  '/users/:userId',
  requirePermission('support.cases:do'),
  validateRequest(v.recordByAgentZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    ok(res, 'Consent recorded', await svc.recordByAgent(String(req.params.userId), req.body, actorOf(req), getAccess(res)));
  }),
);

export const consentRoutes = router;
