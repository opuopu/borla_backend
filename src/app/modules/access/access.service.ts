import httpStatus from 'http-status';
import AppError from '../../error/AppError';
import prisma from '../../shared/prisma';
import { audit } from '../audit/audit.service';
import {
  ALL_PERMISSIONS,
  INCOMPATIBLE_PAIRS,
  LEGACY_ACCOUNT_PROFILES,
  PERMISSION_TABLE,
  PRIVILEGED_PROFILES,
  PROFILES,
  PROFILE_INFO,
  PROFILE_PERMISSIONS,
  ProfileCode,
  isProfileCode,
} from './access.constants';

/** What one staff member may do. Built per request from StaffAccess or the legacy role. */
export type Access = {
  userId: string;
  role: string;
  profiles: ProfileCode[];
  permissions: Set<string>;
  /** null = all zones, otherwise the zone ids the user is scoped to. */
  zoneIds: string[] | null;
  /** FND profile, or the legacy super_admin / admin acting as Founder. */
  isFounder: boolean;
  isFounderDeputy: boolean;
  /** true when no StaffAccess row exists and the legacy role mapping applies. */
  legacy: boolean;
};

type AccessUser = { id: string; role: string; accountType?: string | null };

export const hasPermission = (access: Access, key: string) =>
  access.permissions.has(key);

export const hasAnyPermission = (access: Access, keys: string[]) =>
  keys.some(k => access.permissions.has(k));

const buildAccess = (
  user: AccessUser,
  row: {
    profiles: string[];
    zoneIds: string[];
    allZones: boolean;
    isFounderDeputy: boolean;
  } | null,
): Access => {
  const isSuperAdmin = user.role === 'super_admin';
  let profiles: ProfileCode[] = [];
  let legacy = false;

  if (row && row.profiles.length > 0) {
    profiles = row.profiles.filter(isProfileCode);
  } else {
    legacy = true;
    if (user.role === 'super_admin' || user.role === 'admin') profiles = ['FND'];
    else if (user.role === 'sub_admin' && user.accountType) {
      const mapped = LEGACY_ACCOUNT_PROFILES[user.accountType];
      if (mapped) profiles = [mapped];
    }
  }

  const permissions = new Set<string>();
  if (isSuperAdmin) ALL_PERMISSIONS.forEach(p => permissions.add(p));
  profiles.forEach(p => PROFILE_PERMISSIONS[p].forEach(k => permissions.add(k)));

  // Zone scope: the most open rule among the profiles wins.
  let zoneIds: string[] | null;
  if (isSuperAdmin || legacy || row?.allZones) {
    zoneIds = null;
  } else {
    const assigned = row?.zoneIds ?? [];
    const open = profiles.some(
      p =>
        PROFILE_INFO[p].zoneScope === 'all' ||
        (PROFILE_INFO[p].zoneScope === 'assigned_or_all' && assigned.length === 0),
    );
    zoneIds = open ? null : assigned;
  }

  return {
    userId: user.id,
    role: user.role,
    profiles,
    permissions,
    zoneIds,
    isFounder: isSuperAdmin || profiles.includes('FND'),
    isFounderDeputy: !!row?.isFounderDeputy,
    legacy,
  };
};

const resolveAccess = async (user: AccessUser): Promise<Access> => {
  const row = await prisma.staffAccess.findUnique({ where: { userId: user.id } });
  return buildAccess(user, row);
};

/** Zone filter for queries: undefined = no filter (all zones), else `{ in: ids }`. */
const zoneFilter = (access: Access) =>
  access.zoneIds === null ? undefined : { in: access.zoneIds };

/** Throws 403 when the user is not allowed to act in this zone. */
const assertZoneAccess = (access: Access, zoneId?: string | null) => {
  if (access.zoneIds === null) return;
  if (!zoneId || !access.zoneIds.includes(zoneId)) {
    throw new AppError(httpStatus.FORBIDDEN, 'Outside your assigned zones');
  }
};

export const accessHelpers = { zoneFilter, assertZoneAccess };

// ---- staff assignment --------------------------------------------------

type Actor = { userId: string; role: string; ip?: string | null };

const assertCompatible = (profiles: ProfileCode[]) => {
  for (const [a, b] of INCOMPATIBLE_PAIRS) {
    if (profiles.includes(a) && profiles.includes(b)) {
      throw new AppError(
        httpStatus.CONFLICT,
        `Profiles ${a} and ${b} cannot be held by the same person`,
      );
    }
  }
};

export type AssignInput = {
  profiles: string[];
  zoneIds?: string[];
  allZones?: boolean;
  reason: string;
};

/**
 * Sets a staff user's profiles and zone scope (replaces the previous set).
 * Changing FND, FAP or SYS (granting or removing) is not allowed here unless
 * the actor is the Founder acting directly (legacy admin / super_admin);
 * everyone else files an `admin.privileged_profile` approval request.
 * `viaApproval` is set by that request's executor.
 */
const assignProfiles = async (
  targetUserId: string,
  input: AssignInput,
  actor: Actor,
  actorAccess: Access | null,
  viaApproval = false,
) => {
  const profiles = Array.from(new Set(input.profiles));
  const bad = profiles.filter(p => !isProfileCode(p));
  if (bad.length) {
    throw new AppError(httpStatus.BAD_REQUEST, `Unknown profile: ${bad.join(', ')}`);
  }
  const typed = profiles as ProfileCode[];
  assertCompatible(typed);

  const target = await prisma.user.findFirst({
    where: { id: targetUserId, isDeleted: false },
    select: { id: true, role: true },
  });
  if (!target) throw new AppError(httpStatus.NOT_FOUND, 'User not found');
  if (!['admin', 'sub_admin', 'super_admin'].includes(target.role)) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Only staff accounts take profiles');
  }
  if (target.id === actor.userId && !viaApproval) {
    throw new AppError(httpStatus.FORBIDDEN, 'You cannot change your own profiles');
  }

  const before = await prisma.staffAccess.findUnique({
    where: { userId: targetUserId },
  });
  const beforeProfiles = (before?.profiles ?? []) as string[];
  const changed = [
    ...typed.filter(p => !beforeProfiles.includes(p)),
    ...beforeProfiles.filter(p => !typed.includes(p as ProfileCode)),
  ];
  const touchesPrivileged = changed.some(p =>
    PRIVILEGED_PROFILES.includes(p as ProfileCode),
  );
  if (touchesPrivileged && !viaApproval && !actorAccess?.isFounder) {
    throw new AppError(
      httpStatus.FORBIDDEN,
      'Granting or removing FND, FAP, SYS or FAN needs an approval request (admin.privileged_profile)',
    );
  }

  const zoneIds = input.zoneIds ?? [];
  const row = await prisma.staffAccess.upsert({
    where: { userId: targetUserId },
    create: {
      userId: targetUserId,
      profiles: typed,
      zoneIds,
      allZones: !!input.allZones,
      updatedById: actor.userId,
    },
    update: {
      profiles: typed,
      zoneIds,
      allZones: !!input.allZones,
      updatedById: actor.userId,
    },
  });

  await audit.record({
    actorId: actor.userId,
    actorRole: actor.role,
    actorProfiles: actorAccess?.profiles ?? [],
    action: 'access.assigned',
    entityType: 'user',
    entityId: targetUserId,
    before: before
      ? { profiles: before.profiles, zoneIds: before.zoneIds, allZones: before.allZones }
      : null,
    after: { profiles: typed, zoneIds, allZones: !!input.allZones, viaApproval },
    reason: input.reason,
    ip: actor.ip,
  });
  return row;
};

/** Founder only (admin.privileged:approve): designate or remove a deputy (CD-60). */
const setFounderDeputy = async (
  targetUserId: string,
  isDeputy: boolean,
  reason: string,
  actor: Actor,
  actorAccess: Access,
) => {
  const target = await prisma.user.findFirst({
    where: { id: targetUserId, isDeleted: false },
    select: { id: true, role: true },
  });
  if (!target) throw new AppError(httpStatus.NOT_FOUND, 'User not found');
  const before = await prisma.staffAccess.findUnique({
    where: { userId: targetUserId },
  });
  if (isDeputy && !['admin', 'sub_admin', 'super_admin'].includes(target.role)) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Only staff can be a deputy');
  }
  const row = await prisma.staffAccess.upsert({
    where: { userId: targetUserId },
    create: {
      userId: targetUserId,
      isFounderDeputy: isDeputy,
      updatedById: actor.userId,
    },
    update: { isFounderDeputy: isDeputy, updatedById: actor.userId },
  });
  await audit.record({
    actorId: actor.userId,
    actorRole: actor.role,
    actorProfiles: actorAccess.profiles,
    action: 'access.deputy_set',
    entityType: 'user',
    entityId: targetUserId,
    before: { isFounderDeputy: before?.isFounderDeputy ?? false },
    after: { isFounderDeputy: isDeputy },
    reason,
    ip: actor.ip,
  });
  return row;
};

const listStaff = async () => {
  const staff = await prisma.user.findMany({
    where: { isDeleted: false, role: { in: ['admin', 'sub_admin', 'super_admin'] } },
    select: { id: true, name: true, email: true, role: true, accountType: true, status: true, mustChangePassword: true },
    orderBy: { name: 'asc' },
  });
  const rows = await prisma.staffAccess.findMany({
    where: { userId: { in: staff.map(s => s.id) } },
  });
  const byUser = new Map(rows.map(r => [r.userId, r]));
  return staff.map(s => {
    const r = byUser.get(s.id) ?? null;
    return {
      ...s,
      profiles: r?.profiles ?? [],
      zoneIds: r?.zoneIds ?? [],
      allZones: r?.allZones ?? false,
      isFounderDeputy: r?.isFounderDeputy ?? false,
      legacy: !r || r.profiles.length === 0,
    };
  });
};

const catalogue = () => ({
  profiles: PROFILES.map(code => ({
    code,
    ...PROFILE_INFO[code],
    privileged: PRIVILEGED_PROFILES.includes(code),
    permissions: Array.from(PROFILE_PERMISSIONS[code]).sort(),
  })),
  resources: Object.entries(PERMISSION_TABLE).map(([key, v]) => ({
    key,
    label: v.label,
  })),
  permissions: ALL_PERMISSIONS,
  incompatible: INCOMPATIBLE_PAIRS,
});

const toMe = (access: Access) => ({
  userId: access.userId,
  role: access.role,
  profiles: access.profiles,
  permissions: Array.from(access.permissions).sort(),
  zoneIds: access.zoneIds,
  allZones: access.zoneIds === null,
  isFounder: access.isFounder,
  isFounderDeputy: access.isFounderDeputy,
  legacy: access.legacy,
});

export const accessServices = {
  resolveAccess,
  buildAccess,
  assignProfiles,
  setFounderDeputy,
  listStaff,
  catalogue,
  toMe,
};
