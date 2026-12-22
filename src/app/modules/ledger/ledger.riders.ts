import prisma from '../../shared/prisma';
import { Prisma } from '../../../generated/prisma';
import { Access, accessHelpers } from '../access/access.service';
import { summariseRiderBalances } from './ledger.service';

// AP-17b: read-only list of rider wallets for Finance. One page of riders and
// one balance query for that page; nothing is written.

export const listRiderWallets = async (
  opts: { search?: string; zoneId?: string; page: number; limit: number },
  access: Access,
) => {
  if (opts.zoneId) accessHelpers.assertZoneAccess(access, opts.zoneId);
  // A zone-limited staff member only sees riders assigned to their zones.
  const zone = opts.zoneId ?? accessHelpers.zoneFilter(access);
  const search = opts.search?.trim();
  const where: Prisma.UserWhereInput = {
    role: 'rider',
    isDeleted: false,
    ...(zone ? { zoneId: zone } : {}),
    ...(search
      ? {
          OR: [
            { name: { contains: search, mode: 'insensitive' } },
            { email: { contains: search, mode: 'insensitive' } },
            { phoneNumber: { contains: search } },
          ],
        }
      : {}),
  };

  const [riders, total] = await Promise.all([
    prisma.user.findMany({
      where,
      select: { id: true, name: true, zoneId: true },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      skip: (opts.page - 1) * opts.limit,
      take: opts.limit,
    }),
    prisma.user.count({ where }),
  ]);

  const zoneIds = Array.from(new Set(riders.map(r => r.zoneId).filter((z): z is string => !!z)));
  const [accounts, zones] = await Promise.all([
    riders.length
      ? prisma.ledgerAccount.findMany({
          where: { ownerType: 'rider', ownerId: { in: riders.map(r => r.id) } },
          select: { ownerId: true, code: true, balancePesewas: true },
        })
      : [],
    zoneIds.length
      ? prisma.zone.findMany({ where: { id: { in: zoneIds } }, select: { id: true, name: true } })
      : [],
  ]);

  const balances = new Map<string, Record<string, number>>();
  for (const a of accounts) {
    const own = balances.get(a.ownerId) ?? {};
    own[a.code] = a.balancePesewas;
    balances.set(a.ownerId, own);
  }
  const zoneName = new Map(zones.map(z => [z.id, z.name]));

  return {
    items: riders.map(r => ({
      riderId: r.id,
      name: r.name,
      zoneId: r.zoneId,
      zoneName: r.zoneId ? (zoneName.get(r.zoneId) ?? null) : null,
      ...summariseRiderBalances(balances.get(r.id) ?? {}),
    })),
    meta: {
      page: opts.page,
      limit: opts.limit,
      total,
      totalPage: Math.ceil(total / opts.limit),
    },
  };
};
