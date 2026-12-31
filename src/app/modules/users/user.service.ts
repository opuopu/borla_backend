import { canonicalPhone, phoneLookupValues, samePhone } from '../../utils/phone';
import AppError from '../../error/AppError';
import httpStatus from 'http-status';
import HashPassword from '../../shared/hashPassword';
import pickQuery from '../../utils/pickQuery';
import { paginationHelper } from '../../helpers/pagination.helpers';
import { User } from '../../../generated/prisma';
import { sanitationChecklistServices } from '../sanitationChecklist/sanitationChecklist.service';
import prisma from '../../shared/prisma';
import {
  buildUserWhereClause,
  buildRiderDetailsPayload,
  enrichRidersWithStats,
  filterUsersByRadius,
  buildSortArray,
} from './user.helpers';

import { getS3KeyFromUrl, generatePresignedUrl } from '../../utils/s3';
import { disconnectUser } from '../../utils/socket';
import { getRiderVehicleLimits } from '../dispatch/dispatch.service';
import { closeRiderShift, openRiderShift } from '../riders/rider.shift';
import {
  assertCanSelfDelete,
  eraseAccountData,
  softDeleteIfClear,
  STAFF_OPEN_ITEMS,
} from './user.deletion';
import { SAFE_USER_OMIT, SAFE_VERIFICATION_OMIT } from '../../utils/safeUser';

// Fields whose change ends the user's live sockets (K23).
const SESSION_FIELDS = [
  'role',
  'status',
  'isDeleted',
  'riderVerified',
  'accountType',
] as const;

// E2E-42 (provisional): an account made by staff through `POST /users` is
// verified at creation. Staff set the password and hand it over, so there is
// no OTP step the new user could complete.
const STAFF_VERIFIED = { otp: 0, status: true, attempts: 0 } as const;

const create = async (payload: User) => {
  try {
    // E2E-13: one stored form for the phone; the check also matches older spellings.
    if (payload.phoneNumber) {
      payload.phoneNumber = canonicalPhone(payload.phoneNumber) || null;
    }
    if (!payload.email && !payload.phoneNumber) {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        'Either email or phone number is required',
      );
    }
    const isExist = await prisma.user.findFirst({
      where: {
        OR: [
          ...(payload.email ? [{ email: payload.email }] : []),
          ...(payload.phoneNumber
            ? [{ phoneNumber: { in: phoneLookupValues(payload.phoneNumber) } }]
            : []),
        ],
      },
      include: {
        verification: {
          select: {
            status: true,
          },
        },
      },
    });

    payload['password'] = await HashPassword(payload?.password as string);

    if (isExist) {
      if (isExist.isDeleted) {
        throw new AppError(httpStatus.FORBIDDEN, 'This user was deleted');
      }

      if (isExist.status === 'blocked') {
        throw new AppError(httpStatus.FORBIDDEN, 'This user was blocked');
      }

      if (!isExist.verification?.status) {
        return await prisma.user.update({
          where: { id: isExist.id },
          data: {
            ...payload,
            expireAt: null,
            verification: {
              upsert: {
                create: STAFF_VERIFIED,
                update: { ...STAFF_VERIFIED, expiredAt: null },
              },
            },
          },
          omit: SAFE_USER_OMIT,
          include: { verification: { select: { status: true } } },
        });
      }

      throw new AppError(
        httpStatus.CONFLICT,
        samePhone(isExist.phoneNumber, payload.phoneNumber)
          ? 'A user with this phone number already exists'
          : 'A user with this email already exists',
      );
    }
    const result = await prisma.user.create({
      data: {
        ...payload,
        expireAt: null,
        verification: { create: STAFF_VERIFIED },
      },
      omit: SAFE_USER_OMIT,
      include: { verification: { select: { status: true } } },
    });

    return result;
  } catch (error: any) {
    // E2E-52: a refusal made above keeps its own status (409, 403, 400).
    if (error instanceof AppError) throw error;
    // Two creates at the same moment: the unique index refuses the second.
    if (error?.code === 'P2002') {
      throw new AppError(
        httpStatus.CONFLICT,
        'A user with this email or phone number already exists',
      );
    }
    throw new AppError(httpStatus?.BAD_GATEWAY, error?.message);
  }
};

const getAll = async (query: Record<string, any>) => {
  const { filters, pagination } = await pickQuery(query);
  const normalizedFilters: Record<string, any> = {
    ...filters,
    riderVerified:
      filters.riderVerified === 'true'
        ? true
        : filters.riderVerified === 'false'
          ? false
          : filters.riderVerified,
  };

  const { latitude, longitude, radius, role } = normalizedFilters;
  console.log('Filters received in service:', normalizedFilters);
  // Build where clause from filters
  const whereClause = buildUserWhereClause(normalizedFilters);

  // Calculate pagination
  const { page, limit, skip, sort } =
    paginationHelper.calculatePagination(pagination);
  const sortArray = buildSortArray(sort);

  // Fetch users from database
  let users = await prisma.user.findMany({
    where: whereClause,
    skip,
    take: limit,
    orderBy: sortArray,
    select: {
      id: true,
      name: true,
      email: true,
      status: true,
      role: true,
      profilePicture: true,
      phoneNumber: true,
      expireAt: false,
      createdAt: true,
      updatedAt: false,
      verification: {
        select: {
          status: true,
        },
      },
      deviceHistory: true,
      location: true,
      locationName: true,
      onlineStatus: true,
      riderVerified: true,
    },
  });

  // Apply location-based filtering if parameters provided
  if (latitude && longitude && radius) {
    users = filterUsersByRadius(users, latitude, longitude, parseFloat(radius));
  }

  // Enrich rider data with statistics
  if (role === 'rider' && users.length > 0) {
    users = await enrichRidersWithStats(users);
  }

  // Count total for metadata
  const totalCount = await prisma.user.count({ where: whereClause });
  const total = latitude && longitude && radius ? users.length : totalCount;

  return {
    users,
    meta: { page, limit, total, totalPage: Math.ceil(total / limit) },
  };
};

const getById = async (
  id: string,
  includeDeviceHistory = false,
  includeRiderDocuments = false,
  role?: string,
  includeRiderDashboard = false,
) => {
  const result = await prisma.user.findUniqueOrThrow({
    where: {
      id,
      isDeleted: false,
    },
    select: {
      id: true,
      name: true,
      email: true,
      status: true,
      onlineStatus: true,
      role: true,
      profilePicture: true,
      profilePictureS3: true,
      phoneNumber: true,
      rewardPoints: true,
      createdAt: true,
      verification: {
        select: {
          status: true,
        },
      },
      deviceHistory: includeDeviceHistory,
      documents: includeRiderDocuments,
      dateOfBirth: true,
      location: true,
      locationName: true,
      ghanaCardId: true,
      tricycleLicense: true,
      sanitationPermit: true,
      wasteCapacity: true,
      riderVerified: true,
      vehicleType: true,
      safetyToolkitAcceptedAt: true,
      safetyToolkitAcceptedVersion: true,
      safetyToolkitAcceptedSectionIds: true,
      ghanaCardIdS3: true,
      referralProfile: {
        select: {
          code: true,
        },
      },
      zone: {
        select: {
          id: true,
          name: true,
        },
      },
    },
  });

  const referralCode = result.referralProfile?.code ?? null;
  const { referralProfile: _referralProfile, ...profile } = result;
  // MA-3u: riders also get their vehicle type and its limits (same helper
  // as GET /dispatch/me/state).
  const sanitationStatus =
    result.role === 'rider'
      ? {
          isSanitationCkecked: await sanitationChecklistServices.isFullyChecked(
            result.id,
          ),
          ...(await getRiderVehicleLimits(result.vehicleType)),
        }
      : {};

  if ((includeRiderDashboard || role === 'rider') && result.role === 'rider') {
    const riderDetails = await buildRiderDetailsPayload(
      result.id,
      result.name,
      result.status,
      result.zone,
    );

    return {
      ...profile,
      ...sanitationStatus,
      referralCode,
      riderDetails,
    };
  }

  if (profile.ghanaCardIdS3 && Array.isArray(profile.ghanaCardIdS3)) {
    const ghanaCardPresignedUrls = await Promise.all(
      profile.ghanaCardIdS3.map((url: string) => {
        // A stored path is signed with the response (signedFiles.ts); only
        // older rows hold an S3 URL.
        const key = getS3KeyFromUrl(url);
        return key ? generatePresignedUrl(key) : url;
      }),
    );
    profile.ghanaCardIdS3 = ghanaCardPresignedUrls;
  }

  return {
    ...profile,
    ...sanitationStatus,
    referralCode,
  };
};

const update = async (id: string, payload: Partial<User>) => {
  if (payload.wasteCapacity !== undefined) {
    const capacity = Number(payload.wasteCapacity);
    if (!Number.isFinite(capacity) || capacity <= 0) {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        'Waste capacity must be a positive number in kg',
      );
    }
    payload.wasteCapacity = capacity;
  }
  // Check if payload has data to update
  if (!payload || !Object.keys(payload).length) {
    throw new AppError(httpStatus.BAD_REQUEST, 'No data provided for update');
  }

  const touchesSession = SESSION_FIELDS.some(f => f in payload);
  const before = touchesSession
    ? await prisma.user.findUnique({ where: { id } })
    : null;

  // Let Prisma errors bubble up to global error handler
  const result = await prisma.user.update({
    where: { id },
    data: payload,
    // Never return the password hash or the live OTP (security review).
    omit: SAFE_USER_OMIT,
    include: {
      verification: { omit: SAFE_VERIFICATION_OMIT },
      deviceHistory: true,
    },
  });

  // K23: a change of role, access type, block/delete or rider approval ends
  // the live sockets (the dashboard form may resend unchanged values).
  if (before) {
    const changed = SESSION_FIELDS.filter(
      f => (before as any)[f] !== (result as any)[f],
    );
    if (changed.length) {
      disconnectUser(
        id,
        changed.includes('isDeleted') && result.isDeleted
          ? 'deleted'
          : changed.includes('status') && result.status === 'blocked'
            ? 'blocked'
            : changed.includes('role')
              ? 'role_changed'
              : 'account_changed',
      );
    }
  }

  return result;
};

/**
 * MA-3u: the caller deletes their own account (soft delete). Refused with 409
 * ACCOUNT_HAS_OPEN_ITEMS while jobs or money are open (see user.deletion.ts).
 * Returns no user row (the old response carried the whole document).
 */
const deleteMyAccount = async (id: string) => {
  const user = await prisma.user.findFirst({
    where: { id, isDeleted: false },
    select: { id: true, role: true },
  });
  if (!user) throw new AppError(httpStatus.NOT_FOUND, 'User not found');
  await softDeleteIfClear(user.id, user.role as string);
  disconnectUser(id, 'deleted');
  await eraseAccountData(id);
  return { id, isDeleted: true };
};

/**
 * Staff delete (`DELETE /users/:id`): same open-items guard and erasure as
 * self-delete. An already deleted account is erased too (older soft deletes,
 * or an erasure that failed part way).
 */
const deleteUser = async (id: string) => {
  const user = await prisma.user.findUnique({
    where: { id },
    select: { id: true, role: true, isDeleted: true },
  });
  if (!user) throw new AppError(httpStatus.NOT_FOUND, 'User not found');
  const role = user.role as string;
  if (user.isDeleted) await assertCanSelfDelete(id, role, STAFF_OPEN_ITEMS);
  else await softDeleteIfClear(id, role, STAFF_OPEN_ITEMS);
  disconnectUser(id, 'deleted');
  await eraseAccountData(id);
  return { id, isDeleted: true };
};

const toggleUserStatus = async (userId: string) => {
  // Get current user status
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { onlineStatus: true, isDeleted: true, role: true, riskStatus: true },
  });

  if (!user) {
    throw new AppError(httpStatus.NOT_FOUND, 'User not found');
  }

  if (user.isDeleted) {
    throw new AppError(httpStatus.FORBIDDEN, 'User is deleted');
  }

  // P2-RSK-2: a restricted or frozen rider cannot go online (going offline is fine).
  if (
    user.role === 'rider' &&
    user.onlineStatus !== 'online' &&
    (user.riskStatus === 'restricted' || user.riskStatus === 'frozen')
  ) {
    throw new AppError(
      httpStatus.FORBIDDEN,
      'Your account is restricted; you cannot go online',
      '',
      'RISK_RESTRICTED',
    );
  }

  // Toggle the status
  const newStatus = user.onlineStatus === 'online' ? 'offline' : 'online';

  const result = await prisma.user.update({
    where: { id: userId },
    data: {
      onlineStatus: newStatus,
      // P1-DSP-1: the legacy toggle sets the rider's choice too (no pause;
      // PATCH /dispatch/me/state offers available, paused and offline).
      ...(user.role === 'rider'
        ? {
            riderAvailability: newStatus === 'online' ? 'available' : 'offline',
            riderStateChangedAt: new Date(),
          }
        : {}),
    },
    select: {
      id: true,
      name: true,
      email: true,
      onlineStatus: true,
    },
  });

  if (user.role === 'rider') {
    // AP-16b: shift record (never throws).
    if (newStatus === 'online') await openRiderShift(userId);
    else await closeRiderShift(userId, 'offline');
  }

  return result;
};

const toggleAccountStatus = async (userId: string) => {
  // Get current user status
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { status: true, isDeleted: true },
  });

  if (!user) {
    throw new AppError(httpStatus.NOT_FOUND, 'User not found');
  }

  if (user.isDeleted) {
    throw new AppError(httpStatus.FORBIDDEN, 'User is deleted');
  }

  // Toggle the account status
  const newStatus = user.status === 'active' ? 'blocked' : 'active';

  const result = await prisma.user.update({
    where: { id: userId },
    data: { status: newStatus },
    select: {
      id: true,
      name: true,
      email: true,
      status: true,
    },
  });
  if (result.status === 'blocked') disconnectUser(userId, 'blocked');

  return result;
};

const updateMyLocation = async (
  userId: string,
  payload: { latitude: number; longitude: number; locationName?: string },
) => {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { isDeleted: true },
  });

  if (!user) {
    throw new AppError(httpStatus.NOT_FOUND, 'User not found');
  }

  if (user.isDeleted) {
    throw new AppError(httpStatus.FORBIDDEN, 'User is deleted');
  }

  // Create GeoJSON Point format
  const location = {
    type: 'Point',
    coordinates: [payload.longitude, payload.latitude],
  };

  const result = await prisma.user.update({
    where: { id: userId },
    data: {
      location,
      locationName: payload.locationName || null,
    },
    select: {
      id: true,
      name: true,
      email: true,
      location: true,
      locationName: true,
    },
  });

  return result;
};

export const userService = {
  create,
  update,
  getAll,
  getById,
  deleteUser,
  deleteMyAccount,
  toggleUserStatus,
  toggleAccountStatus,
  updateMyLocation,
};
