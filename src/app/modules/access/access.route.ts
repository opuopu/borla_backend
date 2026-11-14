import { Request, Response, Router } from 'express';
import httpStatus from 'http-status';
import validateRequest from '../../middleware/validateRequest';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { getAccess, requirePermission, resolveStaffAccess } from './access.middleware';
import { twoFactorServices } from '../auth/twofactor.service';
import { accessServices } from './access.service';
import { accessValidations } from './access.validation';

const router = Router();
const meRouter = Router();

const actorOf = (req: Request) => ({
  userId: (req.user as { userId: string }).userId,
  role: req.user.role as string,
  ip: req.ip ?? null,
});

// Any staff member: the profile catalogue and their own permissions.
router.get(
  '/profiles',
  resolveStaffAccess,
  catchAsync(async (_req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Profiles retrieved successfully',
      data: accessServices.catalogue(),
    });
  }),
);

const mePermissions = [
  resolveStaffAccess,
  catchAsync(async (_req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Permissions retrieved successfully',
      data: accessServices.toMe(getAccess(res)),
    });
  }),
];
router.get('/me', ...mePermissions);
meRouter.get('/permissions', ...mePermissions);

router.get(
  '/staff',
  requirePermission('admin.staff:do', 'admin.privileged:prepare', 'admin.privileged:approve', 'admin.staff:view'),
  catchAsync(async (_req: Request, res: Response) => {
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Staff retrieved successfully',
      data: await accessServices.listStaff(),
    });
  }),
);

router.put(
  '/staff/:userId/assignment',
  requirePermission('admin.staff:do', 'admin.privileged:approve'),
  validateRequest(accessValidations.assignZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    const result = await accessServices.assignProfiles(
      String(req.params.userId),
      req.body,
      actorOf(req),
      getAccess(res),
    );
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Profiles assigned successfully',
      data: result,
    });
  }),
);

// P2-SEC-1: lost device. SYS clears another user's 2FA (never their own).
router.post(
  '/staff/:userId/2fa-reset',
  requirePermission('admin.staff:do'),
  validateRequest(accessValidations.twoFactorResetZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    const result = await twoFactorServices.reset(
      String(req.params.userId),
      actorOf(req),
      getAccess(res),
      req.body?.reason,
    );
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Two-factor authentication reset',
      data: result,
    });
  }),
);

router.put(
  '/staff/:userId/deputy',
  requirePermission('admin.privileged:approve'),
  validateRequest(accessValidations.deputyZodSchema),
  catchAsync(async (req: Request, res: Response) => {
    const result = await accessServices.setFounderDeputy(
      String(req.params.userId),
      req.body.isDeputy,
      req.body.reason,
      actorOf(req),
      getAccess(res),
    );
    sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: 'Deputy updated successfully',
      data: result,
    });
  }),
);

export const accessRoutes = router;
export const meAccessRoutes = meRouter;
