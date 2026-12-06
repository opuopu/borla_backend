// AP-15e (CD-125): create a staff user from the Staff & Access screen.
// The account gets a one-time temporary password (returned once, stored only
// as a hash) and `mustChangePassword`; the first login forces a new password
// and then the existing staff 2FA enrolment. Privileged profiles are never
// granted here by anyone but the Founder: others file the existing
// `admin.privileged_profile` approval request (maker-checker, no self-approval).
import bcrypt from 'bcrypt';
import crypto from 'crypto';
import httpStatus from 'http-status';
import config from '../../config';
import AppError from '../../error/AppError';
import prisma from '../../shared/prisma';
import { canonicalPhone, phoneLookupValues } from '../../utils/phone';
import { audit } from '../audit/audit.service';
import { approvalServices } from '../approvals/approval.service';
import {
  INCOMPATIBLE_PAIRS,
  PRIVILEGED_PROFILES,
  ProfileCode,
  isProfileCode,
} from './access.constants';
import { Access, accessServices, accessHelpers } from './access.service';

type Actor = { userId: string; role: string; ip?: string | null };

export type CreateStaffInput = {
  name: string;
  email: string;
  phoneNumber?: string;
  profiles: string[];
  zoneIds?: string[];
  allZones?: boolean;
  reason: string;
};

const LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz';
const DIGITS = '23456789';
const SYMBOLS = '-_#@';

const pick = (set: string) => set[crypto.randomInt(set.length)];

/** 14 characters, crypto random, always passes the password rule (letter + number). */
export const generateTemporaryPassword = (): string => {
  const chars = [pick(LETTERS), pick(DIGITS), pick(DIGITS), pick(SYMBOLS)];
  const all = LETTERS + DIGITS;
  while (chars.length < 14) chars.push(pick(all));
  for (let i = chars.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
};

const createStaff = async (
  input: CreateStaffInput,
  actor: Actor,
  access: Access,
) => {
  const profiles = Array.from(new Set(input.profiles));
  if (profiles.length === 0) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Pick at least one profile');
  }
  const bad = profiles.filter(p => !isProfileCode(p));
  if (bad.length) {
    throw new AppError(httpStatus.BAD_REQUEST, `Unknown profile: ${bad.join(', ')}`);
  }
  const typed = profiles as ProfileCode[];
  for (const [a, b] of INCOMPATIBLE_PAIRS) {
    if (typed.includes(a) && typed.includes(b)) {
      throw new AppError(
        httpStatus.CONFLICT,
        `Profiles ${a} and ${b} cannot be held by the same person`,
      );
    }
  }

  const privileged = typed.filter(p => PRIVILEGED_PROFILES.includes(p));
  const direct = access.isFounder; // the Founder grants privileged profiles directly
  if (privileged.length && !direct && !access.permissions.has('admin.privileged:prepare')) {
    throw new AppError(
      httpStatus.FORBIDDEN,
      'You cannot prepare a privileged profile (FND, FAP, SYS or FAN)',
    );
  }

  const email = input.email.trim().toLowerCase();
  const phone = input.phoneNumber ? canonicalPhone(input.phoneNumber.trim()) : null;
  const clash = await prisma.user.findFirst({
    where: {
      OR: [
        { email },
        ...(phone ? [{ phoneNumber: { in: phoneLookupValues(phone) } }] : []),
      ],
    },
    select: { id: true },
  });
  if (clash) {
    throw new AppError(
      httpStatus.CONFLICT,
      'A user with this email or phone number already exists',
    );
  }

  const zoneIds = Array.from(new Set(input.zoneIds ?? []));
  if (zoneIds.length) {
    zoneIds.forEach(z => accessHelpers.assertZoneAccess(access, z));
    const found = await prisma.zone.findMany({
      where: { id: { in: zoneIds }, isDeleted: false },
      select: { id: true },
    });
    if (found.length !== zoneIds.length) {
      throw new AppError(httpStatus.BAD_REQUEST, 'Unknown zone');
    }
  }
  if (input.allZones && access.zoneIds !== null) {
    throw new AppError(httpStatus.FORBIDDEN, 'Outside your assigned zones');
  }

  const temporaryPassword = generateTemporaryPassword();
  const hashed = await bcrypt.hash(temporaryPassword, Number(config.bcrypt_salt_rounds));

  const user = await prisma.user.create({
    data: {
      name: input.name.trim(),
      email,
      phoneNumber: phone,
      role: 'sub_admin',
      password: hashed,
      mustChangePassword: true,
      verification: { create: { otp: 0, status: true } },
    },
    select: { id: true, name: true, email: true, phoneNumber: true, role: true },
  });

  const immediate = direct ? typed : typed.filter(p => !PRIVILEGED_PROFILES.includes(p));
  const scope = { zoneIds, allZones: !!input.allZones };
  if (immediate.length) {
    await accessServices.assignProfiles(
      user.id,
      { profiles: immediate, ...scope, reason: input.reason },
      actor,
      access,
    );
  }

  let approval: { id: string; status: string } | null = null;
  const pending = typed.filter(p => !immediate.includes(p));
  if (pending.length) {
    // The approved request sets the whole profile list, so it carries all of it.
    const { request } = await approvalServices.createRequest(
      {
        type: 'admin.privileged_profile',
        payload: { userId: user.id, profiles: typed, ...scope },
        entityType: 'user',
        entityId: user.id,
        reason: input.reason,
        idempotencyKey: `staff.create:${user.id}`,
      },
      actor,
      access,
    );
    approval = { id: request.id, status: String(request.status) };
  }

  await audit.record({
    actorId: actor.userId,
    actorRole: actor.role,
    actorProfiles: access.profiles,
    action: 'staff.created',
    entityType: 'user',
    entityId: user.id,
    after: {
      email,
      role: 'sub_admin',
      profilesRequested: typed,
      profilesGranted: immediate,
      zoneIds,
      allZones: !!input.allZones,
      approvalId: approval?.id ?? null,
      mustChangePassword: true,
    },
    reason: input.reason,
    ip: actor.ip,
  });

  return {
    user,
    profiles: immediate,
    pendingProfiles: pending,
    approval,
    mustChangePassword: true as const,
    // Shown once. Never stored in clear, logged or returned by any read.
    temporaryPassword,
  };
};

export const createStaffServices = { createStaff, generateTemporaryPassword };
