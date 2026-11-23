import crypto from 'crypto';
import httpStatus from 'http-status';
import AppError from '../../error/AppError';
import prisma from '../../shared/prisma';
import { registerApprovalExecutor } from '../approvals/approval.registry';
import { approvalServices } from '../approvals/approval.service';
import { APPROVAL_STATUS } from '../approvals/approval.types';
import { accessNeedsTwoFactor, twoFactorServices } from '../auth/twofactor.service';
import { PRIVILEGED_PROFILES } from './access.constants';
import { Access, accessServices } from './access.service';

// SEC-FIX-4 (c): staff 2FA reset. A target without money or approval power is
// reset at once (reason required). A target who holds any 2FA-gated permission
// or a privileged profile is reset only through an `admin.2fa_reset` approval
// request (SYS prepares, the Founder approves, both with 2FA). Nobody resets
// their own 2FA through this path, and nobody approves the reset of their own.

type Actor = { userId: string; role: string; ip?: string | null };

export const APPROVAL_TYPE_2FA_RESET = 'admin.2fa_reset' as const;

/** True when the target holds money/approval power (any 2FA-gated permission or a privileged profile). */
export const holdsPrivilegedAccess = (access: Access): boolean =>
  accessNeedsTwoFactor(access) ||
  access.isFounder ||
  access.profiles.some(p => PRIVILEGED_PROFILES.includes(p));

const requestReset = async (
  targetId: string,
  reason: string,
  actor: Actor,
  access: Access,
  options: { assertTwoFactor?: () => Promise<void> } = {},
) => {
  if (targetId === actor.userId) {
    throw new AppError(httpStatus.FORBIDDEN, 'You cannot reset your own 2FA');
  }
  const target = await prisma.user.findFirst({
    where: { id: targetId, isDeleted: false },
    select: { id: true, role: true, accountType: true },
  });
  if (!target) throw new AppError(httpStatus.NOT_FOUND, 'User not found');

  const targetAccess = await accessServices.resolveAccess(target);
  if (!holdsPrivilegedAccess(targetAccess)) {
    const result = await twoFactorServices.reset(targetId, actor, access, reason);
    return { mode: 'reset' as const, ...result };
  }

  // Privileged target: preparing the request is itself a 2FA-gated action.
  if (!access.permissions.has('admin.privileged:prepare')) {
    throw new AppError(
      httpStatus.FORBIDDEN,
      'Resetting 2FA for a user with money or approval power needs an approval request from a System Administrator',
    );
  }
  if (options.assertTwoFactor) await options.assertTwoFactor();

  const pending = await prisma.approvalRequest.findFirst({
    where: {
      type: APPROVAL_TYPE_2FA_RESET,
      entityType: 'user',
      entityId: targetId,
      makerId: actor.userId,
      status: APPROVAL_STATUS.PENDING,
    },
  });
  if (pending) return { mode: 'approval' as const, request: pending, created: false };

  const { request, created } = await approvalServices.createRequest(
    {
      type: APPROVAL_TYPE_2FA_RESET,
      payload: { userId: targetId, reason },
      entityType: 'user',
      entityId: targetId,
      reason,
      idempotencyKey: `2fa-reset:${targetId}:${crypto.randomUUID()}`,
    },
    actor,
    access,
  );
  return { mode: 'approval' as const, request, created };
};

// Idempotent: clearing an already cleared 2FA row changes nothing.
registerApprovalExecutor(APPROVAL_TYPE_2FA_RESET, async ({ request, actor }) => {
  const p = request.payload as { userId?: unknown; reason?: unknown } | null;
  if (typeof p?.userId !== 'string') {
    throw new AppError(httpStatus.BAD_REQUEST, 'Invalid 2FA reset request');
  }
  const approverId = request.checkerId ?? actor.userId;
  const approver = await prisma.user.findFirst({
    where: { id: approverId, isDeleted: false },
    select: { id: true, role: true, accountType: true },
  });
  if (!approver) throw new AppError(httpStatus.NOT_FOUND, 'Approver not found');
  const approverAccess = await accessServices.resolveAccess(approver);
  const note = typeof p.reason === 'string' ? p.reason : '';
  await twoFactorServices.reset(
    p.userId,
    { userId: approver.id, role: approver.role },
    approverAccess,
    `approval ${request.id}: ${note}`.slice(0, 500),
  );
  return { userId: p.userId, enabled: false };
});

export const twoFactorResetServices = { requestReset };
