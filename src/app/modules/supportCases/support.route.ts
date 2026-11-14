// P2-SUP-3: /support/inbox (staff) and /support/inbound-email (mail provider webhook).
import { Request, Response, Router } from 'express';
import httpStatus from 'http-status';
import config from '../../config';
import AppError from '../../error/AppError';
import validateRequest from '../../middleware/validateRequest';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { getAccess, requirePermission } from '../access/access.middleware';
import { supportInboxServices, secretMatches } from './supportCase.inbox';
import { supportCaseValidations as v } from './supportCase.validation';

const router = Router();

// No secret configured: the endpoint does not exist (404). A wrong secret is 401.
router.post(
  '/inbound-email',
  (req: Request, _res: Response, next) => {
    if (!config.support_inbound_secret) return next(new AppError(httpStatus.NOT_FOUND, 'Not found'));
    if (!secretMatches(req.header('x-inbound-secret'), config.support_inbound_secret)) {
      return next(new AppError(httpStatus.UNAUTHORIZED, 'Invalid secret'));
    }
    next();
  },
  validateRequest(v.inboundEmailZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    const r = await supportInboxServices.inboundEmail(req.body);
    sendResponse(res, {
      statusCode: r.duplicate ? httpStatus.OK : httpStatus.CREATED,
      success: true,
      message: r.duplicate ? 'Already received' : 'Email received',
      data: r,
    });
  }),
);

router.get(
  '/inbox',
  requirePermission('support.cases:view'),
  validateRequest(v.inboxZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    const q = req.query as Record<string, string>;
    const r = await supportInboxServices.inbox(
      { ...q, page: q.page ? Number(q.page) : undefined, limit: q.limit ? Number(q.limit) : undefined },
      getAccess(res),
    );
    res.status(httpStatus.OK).json({ success: true, message: 'Inbox retrieved successfully', data: r.data, meta: r.meta });
  }),
);

export const supportInboxRoutes = router;
