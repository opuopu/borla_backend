// STORE-1: /chat/reports and /chat/blocks (participants), report review (staff).
import { Request, Response, Router } from 'express';
import rateLimit from 'express-rate-limit';
import httpStatus from 'http-status';
import auth from '../../middleware/auth';
import validateRequest from '../../middleware/validateRequest';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { requirePermission } from '../access/access.middleware';
import { USER_ROLE } from '../users/user.constants';
import { chatSafetyServices as service } from './chatSafety.service';
import { chatSafetyValidations as v } from './chatSafety.validation';

export const CHAT_REPORTS_PER_HOUR = 10;

const router = Router();
const participant = auth(USER_ROLE.user, USER_ROLE.institute, USER_ROLE.rider);

/** Per signed-in user (runs after auth). In-memory, per pod, like the other limiters. */
const reportLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: CHAT_REPORTS_PER_HOUR,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: (req: Request) => `chat-report:${req.user.userId}`,
  message: () => ({ success: false, message: 'Too many reports. Please try again later' }),
});

const ok = (res: Response, message: string, data: unknown, statusCode: number = httpStatus.OK) =>
  sendResponse(res, { statusCode, success: true, message, data });

router.post(
  '/reports',
  participant,
  reportLimiter,
  validateRequest(v.report),
  catchAsync(async (req: Request, res: Response) => {
    ok(res, 'Report sent', await service.report(req.user.userId, req.body), httpStatus.CREATED);
  }),
);

router.post(
  '/blocks',
  participant,
  validateRequest(v.block),
  catchAsync(async (req: Request, res: Response) => {
    ok(res, 'User blocked', await service.block(req.user.userId, req.body.userId));
  }),
);

router.get(
  '/blocks/me',
  participant,
  catchAsync(async (req: Request, res: Response) => {
    ok(res, 'Blocks retrieved', await service.myBlocks(req.user.userId));
  }),
);

router.delete(
  '/blocks/:userId',
  participant,
  validateRequest(v.unblock),
  catchAsync(async (req: Request, res: Response) => {
    ok(res, 'User unblocked', await service.unblock(req.user.userId, req.params.userId as string));
  }),
);

router.get(
  '/reports',
  requirePermission('support.cases:view'),
  validateRequest(v.list),
  catchAsync(async (req: Request, res: Response) => {
    const r = await service.list(req.query as Parameters<typeof service.list>[0]);
    res.status(httpStatus.OK).json({ success: true, message: 'Reports retrieved', data: r.data, meta: r.meta });
  }),
);

router.patch(
  '/reports/:id',
  requirePermission('support.cases:do'),
  validateRequest(v.review),
  catchAsync(async (req: Request, res: Response) => {
    const actor = req.user as { userId: string; role: string };
    ok(res, 'Report updated', await service.review(req.params.id as string, req.body, actor));
  }),
);

export const chatSafetyRoutes = router;
