import { NextFunction, Request, Response } from 'express';
import httpStatus from 'http-status';
import AppError from '../../error/AppError';
import catchAsync from '../../utils/catchAsync';
import prisma from '../../shared/prisma';
import { USER_ROLE } from './user.constants';

// SEC-FIX-2: staff rank, super_admin > admin > sub_admin > everyone else.
const STAFF_RANK: Record<string, number> = {
  [USER_ROLE.super_admin]: 3,
  [USER_ROLE.admin]: 2,
  [USER_ROLE.sub_admin]: 1,
};

// Roles a sub_admin may act on (customers, riders and institutes only).
const SUB_ADMIN_TARGETS = [
  USER_ROLE.user,
  USER_ROLE.rider,
  USER_ROLE.institute,
];

const rankOf = (role?: string | null) => STAFF_RANK[role ?? ''] ?? 0;

/**
 * Throws 403 unless `actor` may manage `target` through the staff user routes:
 * never the actor's own account, never a target of equal or higher staff rank,
 * and a sub_admin only customers, riders and institutes.
 */
export const assertCanManageUser = (
  actor: { userId?: string; role?: string },
  target: { id: string; role?: string | null },
) => {
  if (actor.userId && String(actor.userId) === String(target.id)) {
    throw new AppError(
      httpStatus.FORBIDDEN,
      'You cannot do this to your own account',
    );
  }
  if (rankOf(target.role) >= rankOf(actor.role) && rankOf(target.role) > 0) {
    throw new AppError(
      httpStatus.FORBIDDEN,
      'You cannot manage an account of equal or higher rank',
    );
  }
  if (
    actor.role === USER_ROLE.sub_admin &&
    !SUB_ADMIN_TARGETS.includes(target.role as string)
  ) {
    throw new AppError(
      httpStatus.FORBIDDEN,
      'Sub admins can only manage customers, riders and institutes',
    );
  }
};

/**
 * Route guard for PATCH /:id, PATCH /:id/toggle-status and DELETE /:id. Runs
 * before any upload so a refused request never writes files.
 */
export const guardUserTarget = catchAsync(
  async (req: Request, _res: Response, next: NextFunction) => {
    const target = await prisma.user.findUnique({
      where: { id: req.params.id as string },
      select: { id: true, role: true },
    });
    if (!target) throw new AppError(httpStatus.NOT_FOUND, 'User not found');
    assertCanManageUser(req.user as { userId?: string; role?: string }, target);
    next();
  },
);
