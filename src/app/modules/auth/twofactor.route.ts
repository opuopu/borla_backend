import { Request, Response, Router } from 'express';
import httpStatus from 'http-status';
import validateRequest from '../../middleware/validateRequest';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { getAccess, resolveStaffAccess } from '../access/access.middleware';
import { twoFactorServices } from './twofactor.service';
import { twoFactorValidations } from './twofactor.validation';

// P2-SEC-1 (CD-65): enrolment endpoints, mounted at /auth/2fa. They need a
// signed-in staff user but no 2FA session, so nobody is locked out of enrolling.
// (POST /auth/2fa/verify is public and lives in auth.route.ts.)

const router = Router();

const actorOf = (req: Request) => ({
  userId: (req.user as { userId: string }).userId,
  role: req.user.role as string,
  ip: req.ip ?? null,
});

const reply = (res: Response, message: string, data: unknown) =>
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message, data });

router.get(
  '/status',
  resolveStaffAccess,
  catchAsync(async (req: Request, res: Response) => {
    const mfa = (req.user as { mfa?: boolean }).mfa === true;
    reply(
      res,
      'Two-factor status retrieved',
      await twoFactorServices.status(actorOf(req).userId, getAccess(res), mfa),
    );
  }),
);

router.post(
  '/setup',
  resolveStaffAccess,
  catchAsync(async (req: Request, res: Response) => {
    reply(res, 'Scan the code with an authenticator app, then enable', await twoFactorServices.setup(actorOf(req).userId));
  }),
);

router.post(
  '/enable',
  resolveStaffAccess,
  validateRequest(twoFactorValidations.enableZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    const actor = actorOf(req);
    reply(
      res,
      'Two-factor authentication enabled. Save the recovery codes now.',
      await twoFactorServices.enable(actor.userId, req.body.code, actor, getAccess(res)),
    );
  }),
);

router.post(
  '/disable',
  resolveStaffAccess,
  validateRequest(twoFactorValidations.disableZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    const actor = actorOf(req);
    reply(
      res,
      'Two-factor authentication disabled',
      await twoFactorServices.disable(actor.userId, req.body, actor, getAccess(res)),
    );
  }),
);

export const twoFactorRoutes = router;
