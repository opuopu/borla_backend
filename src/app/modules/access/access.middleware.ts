import { NextFunction, Request, RequestHandler, Response } from 'express';
import httpStatus from 'http-status';
import AppError from '../../error/AppError';
import auth from '../../middleware/auth';
import prisma from '../../shared/prisma';
import catchAsync from '../../utils/catchAsync';
import { ADMIN_ROLES } from '../users/user.constants';
import { getSetting } from '../settings/settings.service';
import { twoFactorServices } from '../auth/twofactor.service';
import { TWO_FACTOR_PERMISSIONS } from './access.constants';
import { Access, accessServices, hasAnyPermission } from './access.service';

/** The resolved access of the signed-in staff user (set by requirePermission). */
export const getAccess = (res: Response): Access => {
  const access = res.locals.access as Access | undefined;
  if (!access) {
    throw new AppError(httpStatus.INTERNAL_SERVER_ERROR, 'Access not resolved');
  }
  return access;
};

/**
 * Staff route guard. Signs the request in (same checks as `auth(...ADMIN_ROLES)`),
 * resolves the user's profiles, and passes only if the user holds at least one
 * of `keys` (e.g. `'refunds:prepare'`, see access.constants.ts). `super_admin`
 * holds every permission; users without a StaffAccess row use the legacy role
 * mapping. The resolved Access is in `getAccess(res)`.
 *
 *   router.get('/x', requirePermission('ledger.view:view'), ctrl);
 */
export const requirePermission = (...keys: string[]): RequestHandler => {
  const signIn = auth(...ADMIN_ROLES);
  const check = catchAsync(
    async (req: Request, res: Response, next: NextFunction) => {
      const userId = (req.user as { userId: string }).userId;
      const user = await prisma.user.findFirst({
        where: { id: userId, isDeleted: false },
        select: { id: true, role: true, accountType: true },
      });
      if (!user) throw new AppError(httpStatus.NOT_FOUND, 'user not found');
      const access = await accessServices.resolveAccess(user);
      if (!hasAnyPermission(access, keys)) {
        throw new AppError(httpStatus.FORBIDDEN, 'You do not have permission for this');
      }
      // P2-SEC-1 (CD-65): money and approval permissions need a 2FA session.
      // The route needs it when every permission that lets this user in is on
      // the list (a user who gets in on another permission is unaffected).
      const granted = keys.filter(k => access.permissions.has(k));
      if (
        granted.every(k => TWO_FACTOR_PERMISSIONS.has(k)) &&
        (await getSetting('security.staffTwoFactorEnforced'))
      ) {
        const mfa = (req.user as { mfa?: boolean }).mfa === true;
        // The claim only counts while 2FA is still on for the user (a reset ends it).
        if (!mfa || !(await twoFactorServices.isEnabled(userId))) {
          throw new AppError(
            httpStatus.FORBIDDEN,
            'Two-factor authentication is required for this action',
            '',
            'TWO_FACTOR_REQUIRED',
          );
        }
      }
      res.locals.access = access;
      next();
    },
  );
  return (req, res, next) =>
    signIn(req, res, err => (err ? next(err) : check(req, res, next)));
};

/**
 * SEC-FIX-5 (provisional): like requirePermission, but a legacy `admin` /
 * `super_admin` with no StaffAccess profiles keeps today's access. Staff who
 * have a StaffAccess row are held to `keys`, so a restricted admin is blocked.
 */
export const requirePermissionIfProfiled = (...keys: string[]): RequestHandler => {
  const strict = requirePermission(...keys);
  const signIn = auth(...ADMIN_ROLES);
  const check = catchAsync(
    async (req: Request, res: Response, next: NextFunction) => {
      const userId = (req.user as { userId: string }).userId;
      const user = await prisma.user.findFirst({
        where: { id: userId, isDeleted: false },
        select: { id: true, role: true, accountType: true },
      });
      if (!user) throw new AppError(httpStatus.NOT_FOUND, 'user not found');
      const access = await accessServices.resolveAccess(user);
      if (access.legacy && (user.role === 'admin' || user.role === 'super_admin')) {
        res.locals.access = access;
        return next();
      }
      return strict(req, res, next);
    },
  );
  return (req, res, next) =>
    signIn(req, res, err => (err ? next(err) : check(req, res, next)));
};

/**
 * 2FA check for a request that is already signed in (CD-65): the token needs
 * `mfa` and 2FA must still be on for the user, while enforcement is on. For
 * routes whose permission is only known after the request is read (approvals,
 * settings proposals).
 */
export const assertTwoFactorSession = async (req: Request) => {
  if (!(await getSetting('security.staffTwoFactorEnforced'))) return;
  const userId = (req.user as { userId: string }).userId;
  const mfa = (req.user as { mfa?: boolean }).mfa === true;
  if (!mfa || !(await twoFactorServices.isEnabled(userId))) {
    throw new AppError(
      httpStatus.FORBIDDEN,
      'Two-factor authentication is required for this action',
      '',
      'TWO_FACTOR_REQUIRED',
    );
  }
};

/** Route middleware form of assertTwoFactorSession: place it after requirePermission. */
export const requireTwoFactorSession: RequestHandler = catchAsync(
  async (req: Request, _res: Response, next: NextFunction) => {
    await assertTwoFactorSession(req);
    next();
  },
);

/** Same as requirePermission but only resolves access (any staff member). */
export const resolveStaffAccess: RequestHandler = (() => {
  const signIn = auth(...ADMIN_ROLES);
  const resolve = catchAsync(
    async (req: Request, res: Response, next: NextFunction) => {
      const userId = (req.user as { userId: string }).userId;
      const user = await prisma.user.findFirst({
        where: { id: userId, isDeleted: false },
        select: { id: true, role: true, accountType: true },
      });
      if (!user) throw new AppError(httpStatus.NOT_FOUND, 'user not found');
      res.locals.access = await accessServices.resolveAccess(user);
      next();
    },
  );
  return (req, res, next) =>
    signIn(req, res, err => (err ? next(err) : resolve(req, res, next)));
})();
