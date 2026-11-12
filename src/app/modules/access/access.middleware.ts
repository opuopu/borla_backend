import { NextFunction, Request, RequestHandler, Response } from 'express';
import httpStatus from 'http-status';
import AppError from '../../error/AppError';
import auth from '../../middleware/auth';
import prisma from '../../shared/prisma';
import catchAsync from '../../utils/catchAsync';
import { ADMIN_ROLES } from '../users/user.constants';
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
      res.locals.access = access;
      next();
    },
  );
  return (req, res, next) =>
    signIn(req, res, err => (err ? next(err) : check(req, res, next)));
};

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
