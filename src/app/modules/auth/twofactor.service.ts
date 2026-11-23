import crypto from 'crypto';
import httpStatus from 'http-status';
import jwt from 'jsonwebtoken';
import config from '../../config';
import AppError from '../../error/AppError';
import prisma from '../../shared/prisma';
import { TWO_FACTOR_PERMISSIONS } from '../access/access.constants';
import { Access } from '../access/access.service';
import { audit } from '../audit/audit.service';
import { getSetting } from '../settings/settings.service';
import {
  decryptSecret,
  encryptSecret,
  generateRecoveryCode,
  generateSecret,
  hashRecoveryCode,
  otpauthUri,
  recoveryCodeMatches,
  verifyTotp,
} from './twofactor.totp';

// P2-SEC-1 (CD-65): staff authenticator-app 2FA. See
// documentation/docs/04-proposed-workflows/roles-and-permissions.md.

export const TWO_FACTOR_MAX_ATTEMPTS = 5;
export const TWO_FACTOR_LOCK_MS = 15 * 60_000;
export const CHALLENGE_TTL_SECONDS = 300;
export const RECOVERY_CODE_COUNT = 10;

type Actor = { userId: string; role: string; ip?: string | null };
type Proof = { code?: string; recoveryCode?: string };

const challengeSecret = () => `${config.jwt_access_secret as string}:2fa-challenge`;

/** True when the access holds any permission that needs a 2FA session. */
export const accessNeedsTwoFactor = (access: Access): boolean =>
  Array.from(access.permissions).some(k => TWO_FACTOR_PERMISSIONS.has(k));

const row = (userId: string) => prisma.twoFactor.findUnique({ where: { userId } });

const isEnabled = async (userId: string) => !!(await row(userId))?.enabled;

const lockedError = () =>
  new AppError(
    httpStatus.TOO_MANY_REQUESTS,
    'Too many wrong codes. Try again later.',
    '',
    'TWO_FACTOR_LOCKED',
  );

const invalidError = () =>
  new AppError(
    httpStatus.UNAUTHORIZED,
    'Invalid authentication code',
    '',
    'TWO_FACTOR_INVALID',
  );

/**
 * Checks a code (or recovery code) for `userId`. The attempt is counted
 * atomically before anything is compared, so parallel guesses cannot beat the
 * limit. Five wrong codes lock 2FA for 15 minutes and are audited. A TOTP step
 * is accepted once, and a recovery code once.
 */
const checkProof = async (
  userId: string,
  proof: Proof,
  opts: { pending?: boolean; actor?: Actor } = {},
): Promise<'totp' | 'recovery'> => {
  const current = await row(userId);
  if (!current) throw invalidError();
  if (current.lockedUntil && current.lockedUntil.getTime() > Date.now()) {
    throw lockedError();
  }
  const reserved = await prisma.twoFactor.update({
    where: { userId },
    data: { failedAttempts: { increment: 1 } },
  });
  if (reserved.failedAttempts > TWO_FACTOR_MAX_ATTEMPTS) throw lockedError();

  let method: 'totp' | 'recovery' | null = null;
  const encrypted = opts.pending ? reserved.pendingSecretEnc : reserved.secretEnc;

  if (proof.code && encrypted) {
    const step = verifyTotp(decryptSecret(encrypted), proof.code);
    if (step !== null) {
      const taken = await prisma.twoFactor.updateMany({
        where: { userId, lastUsedStep: { lt: step } },
        data: { lastUsedStep: step },
      });
      if (taken.count === 1) method = 'totp';
    }
  } else if (proof.recoveryCode && !opts.pending) {
    const idx = reserved.recoveryCodes.findIndex(h =>
      recoveryCodeMatches(proof.recoveryCode as string, h),
    );
    if (idx >= 0) {
      const rest = reserved.recoveryCodes.filter((_, i) => i !== idx);
      const used = await prisma.twoFactor.updateMany({
        where: { userId, recoveryVersion: reserved.recoveryVersion },
        data: { recoveryCodes: { set: rest }, recoveryVersion: { increment: 1 } },
      });
      if (used.count === 1) {
        method = 'recovery';
        await audit.record({
          actorId: userId,
          actorRole: opts.actor?.role ?? null,
          action: 'auth.2fa_recovery_used',
          entityType: 'user',
          entityId: userId,
          after: { remaining: rest.length },
          ip: opts.actor?.ip ?? null,
        });
      }
    }
  }

  if (method) {
    await prisma.twoFactor.updateMany({
      where: { userId },
      data: { failedAttempts: 0 },
    });
    return method;
  }

  if (reserved.failedAttempts >= TWO_FACTOR_MAX_ATTEMPTS) {
    await prisma.twoFactor.updateMany({
      where: { userId },
      data: {
        failedAttempts: 0,
        lockedUntil: new Date(Date.now() + TWO_FACTOR_LOCK_MS),
        challengeJti: null,
      },
    });
    await audit.record({
      actorId: userId,
      actorRole: opts.actor?.role ?? null,
      action: 'auth.2fa_locked',
      entityType: 'user',
      entityId: userId,
      after: { attempts: TWO_FACTOR_MAX_ATTEMPTS, lockMinutes: TWO_FACTOR_LOCK_MS / 60_000 },
      ip: opts.actor?.ip ?? null,
    });
  }
  throw invalidError();
};

// ---- enrolment -------------------------------------------------------------

const setup = async (userId: string) => {
  const user = await prisma.user.findFirst({
    where: { id: userId, isDeleted: false },
    select: { id: true, email: true, phoneNumber: true, name: true },
  });
  if (!user) throw new AppError(httpStatus.NOT_FOUND, 'User not found');
  const existing = await row(userId);
  if (existing?.enabled) {
    throw new AppError(
      httpStatus.CONFLICT,
      'Two-factor authentication is already enabled',
      '',
      'TWO_FACTOR_ALREADY_ENABLED',
    );
  }
  const secret = generateSecret();
  const pendingSecretEnc = encryptSecret(secret);
  await prisma.twoFactor.upsert({
    where: { userId },
    create: { userId, pendingSecretEnc },
    update: { pendingSecretEnc },
  });
  return {
    secret,
    otpauthUri: otpauthUri(secret, user.email || user.phoneNumber || user.name),
  };
};

const enable = async (userId: string, code: string, actor: Actor, access?: Access) => {
  const existing = await row(userId);
  if (!existing?.pendingSecretEnc) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Call setup first');
  }
  if (existing.enabled) {
    throw new AppError(httpStatus.CONFLICT, 'Two-factor authentication is already enabled');
  }
  await checkProof(userId, { code }, { pending: true, actor });
  const recoveryCodes = Array.from({ length: RECOVERY_CODE_COUNT }, generateRecoveryCode);
  const activated = await prisma.twoFactor.updateMany({
    where: { userId, enabled: false },
    data: {
      secretEnc: existing.pendingSecretEnc,
      pendingSecretEnc: null,
      enabled: true,
      enabledAt: new Date(),
      recoveryCodes: { set: recoveryCodes.map(hashRecoveryCode) },
      recoveryVersion: { increment: 1 },
      challengeJti: null,
    },
  });
  if (activated.count !== 1) {
    throw new AppError(httpStatus.CONFLICT, 'Two-factor authentication is already enabled');
  }
  await audit.record({
    actorId: actor.userId,
    actorRole: actor.role,
    actorProfiles: access?.profiles,
    action: 'auth.2fa_enabled',
    entityType: 'user',
    entityId: userId,
    after: { enabled: true },
    ip: actor.ip ?? null,
  });
  return { enabled: true, recoveryCodes };
};

const clearRow = (userId: string) =>
  prisma.twoFactor.updateMany({
    where: { userId },
    data: {
      enabled: false,
      secretEnc: null,
      pendingSecretEnc: null,
      recoveryCodes: { set: [] },
      recoveryVersion: { increment: 1 },
      failedAttempts: 0,
      lockedUntil: null,
      challengeJti: null,
    },
  });

const disable = async (userId: string, proof: Proof, actor: Actor, access: Access) => {
  const existing = await row(userId);
  if (!existing?.enabled) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Two-factor authentication is not enabled');
  }
  if (accessNeedsTwoFactor(access)) {
    throw new AppError(
      httpStatus.FORBIDDEN,
      'Your profiles require two-factor authentication; it cannot be turned off',
      '',
      'TWO_FACTOR_MANDATORY',
    );
  }
  await checkProof(userId, proof, { actor });
  await clearRow(userId);
  await audit.record({
    actorId: actor.userId,
    actorRole: actor.role,
    actorProfiles: access.profiles,
    action: 'auth.2fa_disabled',
    entityType: 'user',
    entityId: userId,
    before: { enabled: true },
    after: { enabled: false },
    ip: actor.ip ?? null,
  });
  return { enabled: false };
};

/** SYS (admin.staff:do) clears 2FA of another user who lost the device. */
const reset = async (
  targetId: string,
  actor: Actor,
  access: Pick<Access, 'profiles'>,
  reason?: string,
) => {
  if (targetId === actor.userId) {
    throw new AppError(httpStatus.FORBIDDEN, 'You cannot reset your own 2FA');
  }
  const target = await prisma.user.findFirst({
    where: { id: targetId, isDeleted: false },
    select: { id: true },
  });
  if (!target) throw new AppError(httpStatus.NOT_FOUND, 'User not found');
  const before = await row(targetId);
  await clearRow(targetId);
  await audit.record({
    actorId: actor.userId,
    actorRole: actor.role,
    actorProfiles: access.profiles,
    action: 'auth.2fa_reset',
    entityType: 'user',
    entityId: targetId,
    before: { enabled: !!before?.enabled },
    after: { enabled: false },
    reason: reason ?? null,
    ip: actor.ip ?? null,
  });
  return { enabled: false };
};

const status = async (userId: string, access: Access, mfa: boolean) => {
  const current = await row(userId);
  const enforced = await getSetting('security.staffTwoFactorEnforced');
  return {
    enabled: !!current?.enabled,
    required: enforced && accessNeedsTwoFactor(access),
    verifiedThisSession: mfa,
    recoveryCodesRemaining: current?.enabled ? current.recoveryCodes.length : 0,
  };
};

// ---- login challenge -------------------------------------------------------

/** Called after the password step for a user with 2FA on; replaces any older challenge. */
const issueChallenge = async (userId: string) => {
  const jti = crypto.randomBytes(16).toString('hex');
  await prisma.twoFactor.update({ where: { userId }, data: { challengeJti: jti } });
  return jwt.sign({ userId, purpose: '2fa', jti }, challengeSecret(), {
    expiresIn: CHALLENGE_TTL_SECONDS,
  });
};

/** Returns the user id when the challenge and the code (or recovery code) are valid. */
const verifyChallenge = async (
  challengeToken: string,
  proof: Proof,
  ip?: string | null,
) => {
  let decoded: jwt.JwtPayload;
  try {
    decoded = jwt.verify(challengeToken, challengeSecret()) as jwt.JwtPayload;
  } catch {
    throw new AppError(
      httpStatus.UNAUTHORIZED,
      'The sign-in challenge expired. Sign in again.',
      '',
      'TWO_FACTOR_CHALLENGE_INVALID',
    );
  }
  const userId = decoded.userId as string;
  const current = decoded.purpose === '2fa' && userId ? await row(userId) : null;
  if (!current?.enabled || !current.challengeJti || current.challengeJti !== decoded.jti) {
    throw new AppError(
      httpStatus.UNAUTHORIZED,
      'The sign-in challenge is no longer valid. Sign in again.',
      '',
      'TWO_FACTOR_CHALLENGE_INVALID',
    );
  }
  await checkProof(userId, proof, { actor: { userId, role: '', ip } });
  // A challenge works once.
  const used = await prisma.twoFactor.updateMany({
    where: { userId, challengeJti: decoded.jti as string },
    data: { challengeJti: null },
  });
  if (used.count !== 1) {
    throw new AppError(
      httpStatus.UNAUTHORIZED,
      'The sign-in challenge is no longer valid. Sign in again.',
      '',
      'TWO_FACTOR_CHALLENGE_INVALID',
    );
  }
  return userId;
};

export const twoFactorServices = {
  isEnabled,
  setup,
  enable,
  disable,
  reset,
  status,
  issueChallenge,
  verifyChallenge,
};
