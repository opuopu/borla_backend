// AP-17b: GET /ledger/riders (permission, zone scope, paging bounds, balances).
import request from 'supertest';
import jwt from 'jsonwebtoken';

jest.mock('@app/shared/prisma', () => ({
  __esModule: true,
  default: {
    user: { findFirst: jest.fn(), findMany: jest.fn(), count: jest.fn() },
    staffAccess: { findUnique: jest.fn() },
    ledgerAccount: { findMany: jest.fn() },
    zone: { findMany: jest.fn() },
    systemSetting: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
    },
  },
}));

import prisma from '@app/shared/prisma';
import app from '../src/app';
import { ACCOUNT } from '../src/app/modules/ledger/ledger.constants';
import { listRiderWallets } from '../src/app/modules/ledger/ledger.riders';

const db = prisma as any;
const id = (n: number) => String(n).padStart(24, '0');
const ACTOR = id(1);
const RIDER = id(2);
const ZONE = id(10);
const OTHER_ZONE = id(11);
const URL = '/api/v1/ledger/riders';

function signIn(profiles: string[], zoneIds: string[] = []) {
  db.user.findFirst.mockResolvedValue({
    id: ACTOR,
    role: 'sub_admin',
    status: 'active',
    isDeleted: false,
    verification: { status: true },
  });
  db.staffAccess.findUnique.mockResolvedValue({
    profiles,
    zoneIds,
    allZones: zoneIds.length === 0,
    isFounderDeputy: false,
  });
  return `Bearer ${jwt.sign({ userId: ACTOR, role: 'sub_admin' }, process.env.JWT_ACCESS_SECRET!)}`;
}

beforeEach(() => {
  jest.clearAllMocks();
  db.user.findMany.mockResolvedValue([{ id: RIDER, name: 'Kofi', zoneId: ZONE }]);
  db.user.count.mockResolvedValue(1);
  db.ledgerAccount.findMany.mockResolvedValue([
    { ownerId: RIDER, code: ACCOUNT.operatingAvailable.code, balancePesewas: 2500 },
    { ownerId: RIDER, code: ACCOUNT.commissionReceivable.code, balancePesewas: 300 },
  ]);
  db.zone.findMany.mockResolvedValue([{ id: ZONE, name: 'Adenta' }]);
});

it('refuses staff without a finance permission', async () => {
  const res = await request(app).get(URL).set('Authorization', signIn(['DSP']));
  expect(res.status).toBe(403);
  expect(db.ledgerAccount.findMany).not.toHaveBeenCalled();
});

it('returns one page of riders with integer balances, without phone numbers', async () => {
  const res = await request(app).get(`${URL}?page=2&limit=10`).set('Authorization', signIn(['FAN']));
  expect(res.status).toBe(200);
  expect(db.user.findMany).toHaveBeenCalledWith(expect.objectContaining({ skip: 10, take: 10 }));
  expect(res.body.meta).toMatchObject({ page: 2, limit: 10, total: 1 });
  expect(res.body.data[0]).toMatchObject({
    riderId: RIDER,
    zoneName: 'Adenta',
    operatingAvailablePesewas: 2500,
    operatingReservedPesewas: 0,
    commissionOwedPesewas: 300,
  });
  expect(res.body.data[0]).not.toHaveProperty('phoneNumber');
});

// Every profile with a finance view permission has all-zone scope today, so the
// scope rule is tested on the service with a zone-limited access.
it('limits a zone-scoped user to their zones and refuses another zone', async () => {
  const access = { zoneIds: [ZONE] } as any;
  await listRiderWallets({ page: 1, limit: 20 }, access);
  expect(db.user.findMany.mock.calls[0][0].where.zoneId).toEqual({ in: [ZONE] });
  await expect(
    listRiderWallets({ page: 1, limit: 20, zoneId: OTHER_ZONE }, access),
  ).rejects.toMatchObject({ statusCode: 403 });
});

it.each(['limit=101', 'limit=0', 'page=0', 'zoneId=abc'])('rejects %s', async query => {
  const res = await request(app).get(`${URL}?${query}`).set('Authorization', signIn(['FAN']));
  expect(res.status).toBe(400);
});
