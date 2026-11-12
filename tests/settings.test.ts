// P1-FND-1: system settings resolve zone -> global -> default, are
// append-only and versioned, and only admin/super_admin can publish.
import request from 'supertest';
import jwt from 'jsonwebtoken';

jest.mock('@app/shared/prisma', () => ({
  __esModule: true,
  default: {
    user: { findFirst: jest.fn() },
    zone: { findFirst: jest.fn() },
    systemSetting: {
      findMany: jest.fn(),
      findFirst: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    },
  },
}));

import prisma from '@app/shared/prisma';
import {
  clearSettingsCache,
  getSetting,
  settingsServices,
} from '@app/modules/settings/settings.service';
import app from '../src/app';

const db = prisma as unknown as {
  user: { findFirst: jest.Mock };
  zone: { findFirst: jest.Mock };
  systemSetting: Record<'findMany' | 'findFirst' | 'create' | 'update' | 'delete', jest.Mock>;
};
const USER_ID = '64b7f0c2a1b2c3d4e5f60718';
const ZONE = '64b7f0c2a1b2c3d4e5f60799';
const past = new Date(Date.now() - 3_600_000);
const future = new Date(Date.now() + 3_600_000);

const row = (o: Partial<{ key: string; zoneKey: string; version: number; value: unknown; effectiveFrom: Date }>) => ({
  key: 'dispatch.offerTimeoutSeconds',
  zoneKey: 'global',
  version: 1,
  value: 45,
  effectiveFrom: past,
  ...o,
});

function signedInAs(role: string) {
  db.user.findFirst.mockResolvedValue({
    id: USER_ID,
    role,
    status: 'active',
    isDeleted: false,
    verification: { status: true },
  });
  return `Bearer ${jwt.sign({ userId: USER_ID, role }, process.env.JWT_ACCESS_SECRET!)}`;
}

beforeEach(() => {
  jest.clearAllMocks();
  clearSettingsCache();
  db.zone.findFirst.mockResolvedValue({ id: ZONE });
  db.systemSetting.findMany.mockResolvedValue([]);
  db.systemSetting.findFirst.mockResolvedValue(null);
  db.systemSetting.create.mockImplementation(({ data }) => ({ id: 'new', ...data }));
});

describe('resolution', () => {
  it('uses the confirmed default when nothing is published', async () => {
    await expect(getSetting('dispatch.offerTimeoutSeconds')).resolves.toBe(30);
    await expect(getSetting('wallet.minimumOperatingBalance')).resolves.toBe(2000);
    await expect(getSetting('commission.rateBasisPoints')).resolves.toBe(2500);
  });

  it('zone override beats global; future and invalid rows are ignored', async () => {
    db.systemSetting.findMany.mockResolvedValue([
      row({ version: 1, value: 45 }),
      row({ version: 2, value: 60, effectiveFrom: future }),
      row({ zoneKey: ZONE, version: 1, value: 20 }),
      row({ zoneKey: ZONE, version: 2, value: 99999 }), // outside 10..300
    ]);
    const zone = await settingsServices.resolveSetting('dispatch.offerTimeoutSeconds', ZONE);
    expect(zone).toMatchObject({ value: 20, source: 'zone', version: 1 });
    const global = await settingsServices.resolveSetting('dispatch.offerTimeoutSeconds');
    expect(global).toMatchObject({ value: 45, source: 'global' });
  });

  it('ignores a zone row for a setting that has no zone override', async () => {
    db.systemSetting.findMany.mockResolvedValue([
      row({ key: 'commission.rateBasisPoints', zoneKey: ZONE, value: 1000 }),
    ]);
    const r = await settingsServices.resolveSetting('commission.rateBasisPoints', ZONE);
    expect(r).toMatchObject({ value: 2500, source: 'default' });
  });

  it('does not fall back to the default when the database fails', async () => {
    db.systemSetting.findMany.mockRejectedValue(new Error('down'));
    await expect(getSetting('wallet.minimumOperatingBalance')).rejects.toThrow('down');
  });
});

describe('POST /api/v1/settings/:key', () => {
  const url = '/api/v1/settings/commission.rateBasisPoints';
  const body = { value: 2600, reason: 'Founder approved new rate' };

  it.each(['sub_admin', 'rider', 'user'])('%s cannot publish', async role => {
    const res = await request(app).post(url).set('Authorization', signedInAs(role)).send(body);
    expect(res.status).toBe(401);
    expect(db.systemSetting.create).not.toHaveBeenCalled();
  });

  it('admin publishes a new version with the previous value and actor', async () => {
    db.systemSetting.findFirst.mockResolvedValue({ version: 3 });
    const res = await request(app).post(url).set('Authorization', signedInAs('admin')).send(body);
    expect(res.status).toBe(201);
    expect(db.systemSetting.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        key: 'commission.rateBasisPoints',
        zoneKey: 'global',
        version: 4,
        value: 2600,
        previousValue: 2500,
        reason: body.reason,
        changedById: USER_ID,
        changedByRole: 'admin',
      }),
    });
    expect(db.systemSetting.update).not.toHaveBeenCalled();
    expect(db.systemSetting.delete).not.toHaveBeenCalled();
  });

  it.each([
    ['value outside the rule', { value: 10001, reason: 'too high value' }],
    ['fractional value', { value: 25.5, reason: 'fractional rate' }],
    ['missing reason', { value: 2600 }],
    ['back-dated', { value: 2600, reason: 'back dated', effectiveFrom: past.toISOString() }],
    ['zone on a global-only setting', { value: 2600, reason: 'zone rate', zoneId: ZONE }],
    ['unknown field', { value: 2600, reason: 'extra field', version: 9 }],
  ])('rejects %s', async (_name, payload) => {
    const res = await request(app).post(url).set('Authorization', signedInAs('super_admin')).send(payload);
    expect(res.status).toBe(400);
    expect(db.systemSetting.create).not.toHaveBeenCalled();
  });

  it('rejects an unknown key', async () => {
    const res = await request(app)
      .post('/api/v1/settings/wallet.anything')
      .set('Authorization', signedInAs('admin'))
      .send(body);
    expect(res.status).toBe(404);
  });

  it('rejects a payout minimum above the daily maximum', async () => {
    const res = await request(app)
      .post('/api/v1/settings/payout.minimumAmount')
      .set('Authorization', signedInAs('admin'))
      .send({ value: 300_000, reason: 'raise minimum payout' });
    expect(res.status).toBe(400);
  });

  it('rejects a maximum that conflicts with a scheduled minimum', async () => {
    db.systemSetting.findMany.mockResolvedValue([
      row({ key: 'payout.minimumAmount', version: 1, value: 5000, effectiveFrom: future }),
    ]);
    const res = await request(app)
      .post('/api/v1/settings/payout.maximumPerDay')
      .set('Authorization', signedInAs('admin'))
      .send({ value: 3000, reason: 'lower daily maximum' });
    expect(res.status).toBe(400);
    expect(db.systemSetting.create).not.toHaveBeenCalled();
  });

  it('stores a slightly early effectiveFrom as now, so the new version wins', async () => {
    const before = Date.now();
    const res = await request(app)
      .post(url)
      .set('Authorization', signedInAs('admin'))
      .send({ ...body, effectiveFrom: new Date(before - 30_000).toISOString() });
    expect(res.status).toBe(201);
    const stored = db.systemSetting.create.mock.calls[0][0].data.effectiveFrom as Date;
    expect(stored.getTime()).toBeGreaterThanOrEqual(before);
  });

  it('keeps the no-grace rule (CD-06): grace can only be 0', async () => {
    const res = await request(app)
      .post('/api/v1/settings/wallet.minimumBalanceGrace')
      .set('Authorization', signedInAs('admin'))
      .send({ value: 500, reason: 'introduce grace' });
    expect(res.status).toBe(400);
  });

  it('retries when two publishes race for the same version', async () => {
    db.systemSetting.findFirst
      .mockResolvedValueOnce({ version: 1 })
      .mockResolvedValueOnce({ version: 2 });
    db.systemSetting.create
      .mockRejectedValueOnce(Object.assign(new Error('dup'), { code: 'P2002' }))
      .mockImplementationOnce(({ data }) => ({ id: 'new', ...data }));
    const res = await request(app).post(url).set('Authorization', signedInAs('admin')).send(body);
    expect(res.status).toBe(201);
    expect(db.systemSetting.create.mock.calls[1][0].data.version).toBe(3);
  });
});

describe('GET /api/v1/settings', () => {
  it('lists every key with its effective value for staff', async () => {
    const res = await request(app).get('/api/v1/settings').set('Authorization', signedInAs('sub_admin'));
    expect(res.status).toBe(200);
    const offer = res.body.data.find((s: { key: string }) => s.key === 'dispatch.offerTimeoutSeconds');
    expect(offer).toMatchObject({ zoneOverridable: true, effective: { value: 30, source: 'default' } });
  });

  it('is not readable by riders', async () => {
    const res = await request(app).get('/api/v1/settings').set('Authorization', signedInAs('rider'));
    expect(res.status).toBe(401);
  });
});
