// K33 / CD-99: staff-created accounts follow the one password rule.
// K32 / CD-98: a reset token for an unknown email locks out after 5 wrong
// codes exactly like a real account, and no code ever succeeds for it.
import request from 'supertest';
import jwt from 'jsonwebtoken';

jest.mock('@app/shared/prisma', () => ({
  __esModule: true,
  default: {
    user: {
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
    verification: { updateMany: jest.fn(), upsert: jest.fn() },
    staffAccess: { findUnique: jest.fn() },
    twoFactor: { findUnique: jest.fn() },
  },
}));
jest.mock('../src/app/modules/settings/settings.service', () => ({
  ...jest.requireActual('../src/app/modules/settings/settings.service'),
  getSetting: jest.fn(),
}));
jest.mock('../src/app/utils/mailSender', () => ({
  sendEmail: jest.fn().mockResolvedValue(undefined),
}));

import prisma from '@app/shared/prisma';
import type { Application } from 'express';
import { getSetting } from '../src/app/modules/settings/settings.service';
import {
  GHOST_ATTEMPTS_CAP,
  ghostAttemptsSize,
  reserveGhostAttempt,
  resetGhostAttempts,
} from '../src/app/modules/otp/otp.ghostAttempts';

process.env.AUTH_RATE_LIMIT_PER_15_MIN = '1000';
const app: Application = require('../src/app').default;

const ADMIN_ID = '64b7f0c2a1b2c3d4e5f60791';
const REAL_ID = '64b7f0c2a1b2c3d4e5f60792';
const findFirst = prisma.user.findFirst as unknown as jest.Mock;
const findUnique = prisma.user.findUnique as unknown as jest.Mock;
const userCreate = prisma.user.create as unknown as jest.Mock;
const reserve = prisma.verification.updateMany as unknown as jest.Mock;
const secret = () => process.env.JWT_ACCESS_SECRET!;
const WEAK = 'Use at least 8 characters with a letter and a number.';

const admin = {
  id: ADMIN_ID,
  email: 'admin@example.com',
  role: 'super_admin',
  status: 'active',
  isDeleted: false,
  riderVerified: true,
  password: 'x',
  verification: { status: true },
};
const staffAccessFind = prisma.staffAccess.findUnique as unknown as jest.Mock;
const twoFactorFind = prisma.twoFactor.findUnique as unknown as jest.Mock;
const getSettingMock = getSetting as unknown as jest.Mock;
// SEC-FIX-4: /special-access needs the staff-admin permission and a 2FA session.
const mfaToken = () =>
  jwt.sign({ userId: ADMIN_ID, role: 'super_admin', mfa: true }, secret(), {
    expiresIn: '5m',
  });
const adminToken = () =>
  jwt.sign({ userId: ADMIN_ID, role: 'super_admin' }, secret(), {
    expiresIn: '5m',
  });

beforeEach(() => {
  jest.resetAllMocks();
  resetGhostAttempts();
  staffAccessFind.mockResolvedValue(null); // legacy super_admin: every permission
  twoFactorFind.mockResolvedValue({ enabled: true });
  getSettingMock.mockResolvedValue(true); // security.staffTwoFactorEnforced
});

describe('staff-created passwords (K33)', () => {
  const expectWeak = (res: request.Response) => {
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('WEAK_PASSWORD');
    expect(JSON.stringify(res.body)).toContain(WEAK);
  };

  it.each(['abc123', 'abcdefgh', '12345678'])(
    'POST /users refuses %s',
    async password => {
      findFirst.mockResolvedValueOnce(admin);
      const res = await request(app)
        .post('/api/v1/users')
        .set('Authorization', `Bearer ${adminToken()}`)
        .send({ name: 'Kofi', email: 'kofi@example.com', password });
      expectWeak(res);
      expect(userCreate).not.toHaveBeenCalled();
    },
  );

  it('POST /users accepts a strong password', async () => {
    const created = {
      id: 'u1',
      name: 'Kofi',
      email: 'kofi@example.com',
      status: 'active',
      isDeleted: false,
    };
    findFirst
      .mockResolvedValueOnce(admin)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(created);
    userCreate.mockResolvedValue(created);
    (prisma.verification.upsert as unknown as jest.Mock).mockResolvedValue({});
    const res = await request(app)
      .post('/api/v1/users')
      .set('Authorization', `Bearer ${adminToken()}`)
      .send({ name: 'Kofi', email: 'kofi@example.com', password: 'abcdefg1' });
    expect(res.status).toBeLessThan(300);
    expect(userCreate).toHaveBeenCalledTimes(1);
  });

  it('POST /special-access refuses a weak password', async () => {
    findFirst.mockResolvedValue(admin);
    const res = await request(app)
      .post('/api/v1/special-access')
      .set('Authorization', `Bearer ${mfaToken()}`)
      .send({
        name: 'Esi',
        email: 'esi@example.com',
        password: 'short1',
        accountType: 'support_team',
      });
    expectWeak(res);
    expect(userCreate).not.toHaveBeenCalled();
  });

  it('POST /special-access accepts a strong password', async () => {
    findFirst
      .mockResolvedValueOnce(admin) // requirePermission sign-in
      .mockResolvedValueOnce(admin) // requirePermission access lookup
      .mockResolvedValueOnce(admin) // route auth(admin, super_admin)
      .mockResolvedValueOnce(null); // no existing user
    userCreate.mockResolvedValue({
      id: 'u2',
      name: 'Esi',
      email: 'esi@example.com',
      phoneNumber: null,
      role: 'sub_admin',
      accountType: 'support_team',
      customerId: null,
      status: 'active',
      createdAt: new Date(),
    });
    const res = await request(app)
      .post('/api/v1/special-access')
      .set('Authorization', `Bearer ${mfaToken()}`)
      .send({
        name: 'Esi',
        email: 'esi@example.com',
        password: 'abcdefg1',
        accountType: 'support_team',
      });
    expect(res.status).toBeLessThan(300);
    expect(userCreate).toHaveBeenCalledTimes(1);
  });

  it('POST /special-access without a 2FA session is refused (403 TWO_FACTOR_REQUIRED)', async () => {
    findFirst.mockResolvedValue(admin);
    const res = await request(app)
      .post('/api/v1/special-access')
      .set('Authorization', `Bearer ${adminToken()}`)
      .send({
        name: 'Esi',
        email: 'esi@example.com',
        password: 'abcdefg1',
        accountType: 'support_team',
      });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('TWO_FACTOR_REQUIRED');
    expect(userCreate).not.toHaveBeenCalled();
  });
});

describe('unknown-email reset token lockout (K32)', () => {
  const verify = (token: string, otp: string) =>
    request(app).post('/api/v1/otp/verify-otp').set('token', token).send({ otp });

  const strip = (body: Record<string, unknown>) => {
    // Stack traces are only present outside production; compare the rest.
    const { stack: _stack, err: _err, requestId: _requestId, ...rest } = body;
    return rest;
  };

  it('answers 5 wrong codes then the same 429 as a real account', async () => {
    // Real account: 5 wrong codes are counted, the 6th is refused.
    let used = 0;
    findUnique.mockImplementation(async () => ({
      id: REAL_ID,
      verification: {
        otp: 999999,
        status: false,
        expiredAt: new Date(Date.now() + 60_000),
        attempts: used,
      },
    }));
    reserve.mockImplementation(async () =>
      used < 5 ? ((used += 1), { count: 1 }) : { count: 0 },
    );
    const realToken = jwt.sign({ userId: REAL_ID, email: 'a@b.c' }, secret(), {
      expiresIn: '3m',
    });
    const real: request.Response[] = [];
    for (let i = 0; i < 6; i++) real.push(await verify(realToken, '123456'));

    // Unknown email: same token shape, no account behind it.
    findUnique.mockReset();
    findUnique.mockResolvedValue(null);
    const ghostToken = jwt.sign(
      { userId: 'aaaaaaaaaaaaaaaaaaaaaaaa', email: 'nobody@example.com' },
      secret(),
      { expiresIn: '3m' },
    );
    const ghost: request.Response[] = [];
    for (let i = 0; i < 6; i++) ghost.push(await verify(ghostToken, '123456'));

    for (let i = 0; i < 6; i++) {
      expect(ghost[i].status).toBe(real[i].status);
      expect(strip(ghost[i].body)).toEqual(strip(real[i].body));
    }
    expect(real[4].status).toBe(400);
    expect(real[5].status).toBe(429);
    // Still locked out, and any code (even a "right-looking" one) fails.
    for (const otp of ['000000', '999999']) {
      const again = await verify(ghostToken, otp);
      expect(again.status).toBe(429);
    }
  });

  it('never accepts any code for an unknown-email token', async () => {
    findUnique.mockResolvedValue(null);
    const token = jwt.sign(
      { userId: 'bbbbbbbbbbbbbbbbbbbbbbbb', email: 'x@example.com' },
      secret(),
      { expiresIn: '3m' },
    );
    for (const otp of ['000000', '123456', '999999']) {
      const res = await verify(token, otp);
      expect(res.status).toBe(400);
      expect(res.body.data?.token).toBeUndefined();
    }
  });

  it('keeps the attempt map bounded and evicts the oldest', () => {
    const now = Date.now();
    for (let i = 0; i < GHOST_ATTEMPTS_CAP + 50; i++) {
      reserveGhostAttempt(`id-${i}`, now + 60_000, 5, now);
    }
    expect(ghostAttemptsSize()).toBe(GHOST_ATTEMPTS_CAP);
    // The oldest entry was evicted, so it starts again at one attempt.
    for (let i = 0; i < 5; i++) {
      expect(reserveGhostAttempt('id-0', now + 60_000, 5, now)).toBe(true);
    }
    expect(reserveGhostAttempt('id-0', now + 60_000, 5, now)).toBe(false);
    expect(ghostAttemptsSize()).toBe(GHOST_ATTEMPTS_CAP);
  });

  it('forgets an entry once its token has expired', () => {
    const now = Date.now();
    for (let i = 0; i < 5; i++) reserveGhostAttempt('old', now + 1000, 5, now);
    expect(reserveGhostAttempt('old', now + 1000, 5, now)).toBe(false);
    expect(reserveGhostAttempt('old', now + 9000, 5, now + 2000)).toBe(true);
  });
});
