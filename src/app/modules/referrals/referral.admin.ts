import { Prisma } from '../../../generated/prisma';
import prisma from 'app/shared/prisma';
import { maskedPhone } from '../person360/person360.masking';
import { accessHelpers } from '../access/access.service';
import type { Access } from '../access/access.service';

// Rules: CD-20 (rider referral), CD-21 (customer referral), CD-63.
export const CUSTOMER_TARGET_PICKUPS = 1;
export const RIDER_TARGET_PICKUPS = 25;
export const RIDER_WINDOW_DAYS = 90;
// Provisional: reward amounts in pesewas (GHS 150 rider, GHS 10 customer). No setting exists yet.
export const RIDER_REWARD_PESEWAS = 15000;
export const CUSTOMER_REWARD_PESEWAS = 1000;
const STATUS_SCAN_CAP = 2000;
const DAY_MS = 86_400_000;

export type TReferralAdminQuery = {
  page?: number;
  limit?: number;
  type?: 'customer' | 'rider';
  status?: 'pending' | 'qualified';
  search?: string;
  from?: string;
  to?: string;
};

type Referred = {
  id: string;
  name: string;
  role: string;
  phoneNumber: string | null;
  createdAt: Date;
  status: string;
  riderVerified: boolean;
  safetyToolkitAcceptedAt: Date | null;
  zoneId: string | null;
  referredById: string | null;
  verification: { status: boolean } | null;
};

const typeOf = (role: string) => (role === 'rider' ? 'rider' : 'customer');

const buildWhere = async (
  q: TReferralAdminQuery,
  access: Access,
): Promise<Prisma.UserWhereInput> => {
  const and: Prisma.UserWhereInput[] = [];
  const created: Prisma.DateTimeFilter = {};
  if (q.from) created.gte = new Date(q.from);
  if (q.to) created.lte = new Date(q.to);
  if (q.search) {
    const s = q.search.trim();
    const profiles = await prisma.referralProfile.findMany({
      where: { code: { contains: s, mode: 'insensitive' } },
      select: { userId: true },
      take: 200,
    });
    const codeIds = profiles.map(p => p.userId);
    and.push({
      OR: [
        { name: { contains: s, mode: 'insensitive' } },
        { referredBy: { is: { name: { contains: s, mode: 'insensitive' } } } },
        ...(codeIds.length ? [{ referredById: { in: codeIds } }] : []),
      ],
    });
  }
  const zones = accessHelpers.zoneFilter(access);
  return {
    isDeleted: false,
    referredById: { not: null },
    role:
      q.type === 'rider'
        ? 'rider'
        : q.type === 'customer'
          ? { in: ['user', 'institute'] }
          : { in: ['user', 'institute', 'rider'] },
    ...(Object.keys(created).length ? { createdAt: created } : {}),
    ...(zones ? { zoneId: zones } : {}),
    ...(and.length ? { AND: and } : {}),
  };
};

const SELECT = {
  id: true,
  name: true,
  role: true,
  phoneNumber: true,
  createdAt: true,
  status: true,
  riderVerified: true,
  safetyToolkitAcceptedAt: true,
  zoneId: true,
  referredById: true,
  verification: { select: { status: true } },
} satisfies Prisma.UserSelect;

/** Batch the progress inputs for a page of referred users (no per-row queries). */
const buildRows = async (users: Referred[]) => {
  const referrerIds = [...new Set(users.map(u => u.referredById).filter(Boolean))] as string[];
  const customerIds = users.filter(u => typeOf(u.role) === 'customer').map(u => u.id);
  const riders = users.filter(u => typeOf(u.role) === 'rider');
  const [referrers, customerCounts, riderBookings, rewards, zones] = await Promise.all([
    prisma.user.findMany({
      where: { id: { in: referrerIds } },
      select: {
        id: true,
        name: true,
        role: true,
        phoneNumber: true,
        referralProfile: { select: { code: true } },
      },
    }),
    customerIds.length
      ? prisma.booking.groupBy({
          by: ['userId'],
          where: { userId: { in: customerIds }, status: 'completed' },
          _count: { _all: true },
        })
      : Promise.resolve([]),
    riders.length
      ? prisma.booking.findMany({
          where: { riderId: { in: riders.map(r => r.id) }, status: 'completed' },
          select: { riderId: true, completedAt: true, updatedAt: true },
        })
      : Promise.resolve([]),
    prisma.rewardPointLedger.findMany({
      where: {
        eventKey: {
          in: users.map(u =>
            typeOf(u.role) === 'rider'
              ? `qualified_rider_referral:${u.id}`
              : `qualified_customer_referral:${u.id}`,
          ),
        },
      },
      select: { eventKey: true },
    }),
    prisma.zone.findMany({
      where: { id: { in: [...new Set(users.map(u => u.zoneId).filter(Boolean))] as string[] } },
      select: { id: true, name: true },
    }),
  ]);
  const referrerById = new Map(referrers.map(r => [r.id, r]));
  const customerCount = new Map(customerCounts.map(c => [c.userId, c._count._all]));
  const rewarded = new Set(rewards.map(r => r.eventKey));
  const zoneName = new Map(zones.map(z => [z.id, z.name]));
  const userById = new Map(users.map(u => [u.id, u]));
  const riderCount = new Map<string, number>();
  for (const b of riderBookings) {
    const rider = b.riderId ? userById.get(b.riderId) : undefined;
    if (!rider) continue;
    const at = (b.completedAt ?? b.updatedAt).getTime();
    const start = rider.createdAt.getTime();
    if (at >= start && at <= start + RIDER_WINDOW_DAYS * DAY_MS) {
      riderCount.set(rider.id, (riderCount.get(rider.id) ?? 0) + 1);
    }
  }
  const now = Date.now();

  return users.map(u => {
    const type = typeOf(u.role);
    const referrer = u.referredById ? referrerById.get(u.referredById) : undefined;
    const accountVerified = u.verification?.status === true;
    let progress;
    let qualified: boolean;
    if (type === 'customer') {
      const completedPickups = customerCount.get(u.id) ?? 0;
      qualified = accountVerified && completedPickups >= CUSTOMER_TARGET_PICKUPS;
      progress = {
        accountVerified,
        completedPickups,
        targetPickups: CUSTOMER_TARGET_PICKUPS,
      };
    } else {
      const completedPickups = riderCount.get(u.id) ?? 0;
      const windowEndsAt = new Date(u.createdAt.getTime() + RIDER_WINDOW_DAYS * DAY_MS);
      const activated = u.status === 'active';
      qualified =
        u.riderVerified &&
        !!u.safetyToolkitAcceptedAt &&
        activated &&
        completedPickups >= RIDER_TARGET_PICKUPS;
      progress = {
        kycApproved: u.riderVerified,
        safetyTrainingDone: !!u.safetyToolkitAcceptedAt,
        activated,
        completedPickups,
        targetPickups: RIDER_TARGET_PICKUPS,
        windowDays: RIDER_WINDOW_DAYS,
        windowEndsAt: windowEndsAt.toISOString(),
        windowOpen: now <= windowEndsAt.getTime(),
      };
    }
    const eventKey =
      type === 'rider'
        ? `qualified_rider_referral:${u.id}`
        : `qualified_customer_referral:${u.id}`;
    return {
      referrer: referrer
        ? {
            id: referrer.id,
            name: referrer.name,
            role: referrer.role,
            maskedPhone: maskedPhone(referrer.phoneNumber),
            referralCode: referrer.referralProfile?.code ?? null,
          }
        : null,
      referred: {
        id: u.id,
        name: u.name,
        role: u.role,
        maskedPhone: maskedPhone(u.phoneNumber),
        createdAt: u.createdAt.toISOString(),
      },
      type,
      progress,
      status: qualified ? ('qualified' as const) : ('pending' as const),
      rewardPesewas: type === 'rider' ? RIDER_REWARD_PESEWAS : CUSTOMER_REWARD_PESEWAS,
      // Loyalty points were awarded for this referral (reward_point_ledger). Not a cash payout.
      pointsAwarded: rewarded.has(eventKey),
      zone: u.zoneId ? { id: u.zoneId, name: zoneName.get(u.zoneId) ?? null } : null,
    };
  });
};

export const listReferralsAdmin = async (q: TReferralAdminQuery, access: Access) => {
  const page = Math.max(1, Number(q.page ?? 1));
  const limit = Math.min(100, Math.max(1, Number(q.limit ?? 20)));
  const where = await buildWhere(q, access);

  if (!q.status) {
    const [users, total] = await Promise.all([
      prisma.user.findMany({
        where,
        select: SELECT,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.user.count({ where }),
    ]);
    return { data: await buildRows(users), meta: { page, limit, total, totalPage: Math.ceil(total / limit) } };
  }

  // Status is derived from live counts, so it is filtered after computing (capped scan).
  const users = await prisma.user.findMany({
    where,
    select: SELECT,
    orderBy: { createdAt: 'desc' },
    take: STATUS_SCAN_CAP,
  });
  const rows = (await buildRows(users)).filter(r => r.status === q.status);
  return {
    data: rows.slice((page - 1) * limit, page * limit),
    meta: { page, limit, total: rows.length, totalPage: Math.ceil(rows.length / limit) },
  };
};
