// K32 / CD-98: forgot-password answers the same for every email and is rate
// limited per email and per IP. K33 / CD-99: one password rule on sign-up,
// reset and change; login does not check it.
import request from 'supertest';
import jwt, { JwtPayload } from 'jsonwebtoken';
import bcrypt from 'bcrypt';

jest.mock('@app/shared/prisma', () => ({
  __esModule: true,
  default: {
    user: { updateMany: jest.fn(),
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      findMany: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
    verification: { updateMany: jest.fn() },
    referralProfile: { findUnique: jest.fn() },
  },
}));
jest.mock('../src/app/utils/mailSender', () => ({
  sendEmail: jest.fn().mockResolvedValue(undefined),
}));

import prisma from '@app/shared/prisma';
import { sendEmail } from '../src/app/utils/mailSender';
import type { Application } from 'express';

// The general auth limiter (10 per 15 min) would hide the limits under test;
// config is read at import time, so raise it before loading the app.
process.env.AUTH_RATE_LIMIT_PER_15_MIN = '1000';
const app: Application = require('../src/app').default;
const { resetRequestStores } = require('../src/app/middleware/security');

const USER_ID = '64b7f0c2a1b2c3d4e5f60790';
const findFirst = prisma.user.findFirst as unknown as jest.Mock;
const findUnique = prisma.user.findUnique as unknown as jest.Mock;
const userUpdate = prisma.user.update as unknown as jest.Mock;
const reserve = prisma.verification.updateMany as unknown as jest.Mock;
const mail = sendEmail as unknown as jest.Mock;
const secret = () => process.env.JWT_ACCESS_SECRET!;
const flush = () => new Promise(resolve => setImmediate(resolve));

const MESSAGE = 'If this email has an account, we sent a 6-digit code.';
const WEAK = 'Use at least 8 characters with a letter and a number.';

let hash = '';
beforeAll(async () => {
  hash = await bcrypt.hash('abc123', 4);
});
beforeEach(async () => {
  jest.resetAllMocks();
  (prisma.user as any).updateMany.mockResolvedValue({ count: 1 }); // SEC-FIX-11: refresh family write
  mail.mockResolvedValue(undefined);
  await resetRequestStores.ip.resetAll();
  await resetRequestStores.email.resetAll();
});

const knownUser = (over: Record<string, unknown> = {}) => ({
  updatedAt: new Date(), // SEC-FIX-11: a full row seeds the refresh family write
  refreshFamilies: null,
  id: USER_ID,
  email: 'ama@example.com',
  role: 'user',
  status: 'active',
  isDeleted: false,
  riderVerified: true,
  password: hash,
  verification: { status: true },
  ...over,
});

const forgot = (email: string) =>
  request(app).patch('/api/v1/auth/forgot-password').send({ email });

const claims = (token: string) => jwt.verify(token, secret()) as JwtPayload;

describe('PATCH /auth/forgot-password (K32)', () => {
  it('answers a known and an unknown email the same way', async () => {
    findFirst.mockResolvedValueOnce(knownUser());
    userUpdate.mockResolvedValue({});
    const known = await forgot('ama@example.com');
    await flush();
    expect(mail).toHaveBeenCalledTimes(1);

    findFirst.mockResolvedValueOnce(null);
    const unknown = await forgot('nobody@example.com');
    await flush();
    expect(mail).toHaveBeenCalledTimes(1);

    for (const res of [known, unknown]) {
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.message).toBe(MESSAGE);
      expect(Object.keys(res.body.data).sort()).toEqual(['email', 'token']);
    }
    expect(Object.keys(known.body).sort()).toEqual(
      Object.keys(unknown.body).sort(),
    );
    const a = claims(known.body.data.token);
    const b = claims(unknown.body.data.token);
    expect(Object.keys(a).sort()).toEqual(Object.keys(b).sort());
    expect(a.exp! - a.iat!).toBe(b.exp! - b.iat!);
    expect(b.userId).toMatch(/^[0-9a-f]{24}$/);
  });

  it('treats a deleted account like an unknown email', async () => {
    findFirst.mockResolvedValueOnce(knownUser({ isDeleted: true }));
    const res = await forgot('ama@example.com');
    await flush();
    expect(res.status).toBe(200);
    expect(res.body.message).toBe(MESSAGE);
    expect(userUpdate).not.toHaveBeenCalled();
    expect(mail).not.toHaveBeenCalled();
  });

  it('gives the unknown-email token only the ordinary wrong-code error', async () => {
    findFirst.mockResolvedValueOnce(null);
    const issued = await forgot('nobody@example.com');
    findUnique.mockResolvedValue(null);
    const ghost = await request(app)
      .post('/api/v1/otp/verify-otp')
      .set('token', issued.body.data.token)
      .send({ otp: '123456' });

    findUnique.mockResolvedValue({
      id: USER_ID,
      verification: {
        otp: 999999,
        status: false,
        expiredAt: new Date(Date.now() + 60_000),
        attempts: 0,
      },
    });
    reserve.mockResolvedValue({ count: 1 });
    const realToken = jwt.sign({ userId: USER_ID, email: 'a@b.c' }, secret(), {
      expiresIn: '3m',
    });
    const wrong = await request(app)
      .post('/api/v1/otp/verify-otp')
      .set('token', realToken)
      .send({ otp: '123456' });

    expect(ghost.status).toBe(400);
    expect(ghost.status).toBe(wrong.status);
    expect(ghost.body.message).toBe(wrong.body.message);
  });

  it('limits requests per email (5 an hour), whatever the case', async () => {
    findFirst.mockResolvedValue(null);
    for (let i = 0; i < 5; i++) {
      const ok = await forgot(i % 2 ? 'Ama@Example.com' : 'ama@example.com');
      expect(ok.status).toBe(200);
    }
    const res = await forgot('AMA@example.com');
    expect(res.status).toBe(429);
    expect(res.body.code).toBe('TOO_MANY_RESET_REQUESTS');
    // Another email from the same IP is still allowed.
    expect((await forgot('other@example.com')).status).toBe(200);
  });

  it('limits requests per IP (20 an hour)', async () => {
    findFirst.mockResolvedValue(null);
    for (let i = 0; i < 20; i++) {
      expect((await forgot(`u${i}@example.com`)).status).toBe(200);
    }
    const res = await forgot('u99@example.com');
    expect(res.status).toBe(429);
    expect(res.body.code).toBe('TOO_MANY_RESET_REQUESTS');
  });
});

describe('password rule (K33)', () => {
  const expectWeak = (res: request.Response) => {
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('WEAK_PASSWORD');
    expect(JSON.stringify(res.body)).toContain(WEAK);
  };

  it.each([
    ['too short', 'abc123'],
    ['no number', 'abcdefgh'],
    ['no letter', '12345678'],
  ])('sign-up refuses a password that is %s', async (_label, password) => {
    const res = await request(app).post('/api/v1/auth/signup').send({
      name: 'Ama',
      email: 'ama@example.com',
      password,
      confirmPassword: password,
    });
    expectWeak(res);
  });

  it('reset-password refuses a weak password', async () => {
    const token = jwt.sign(
      { userId: USER_ID, email: 'a@b.c', purpose: 'password_reset' },
      secret(),
      { expiresIn: '10m' },
    );
    const res = await request(app)
      .patch('/api/v1/auth/reset-password')
      .set('token', token)
      .send({ newPassword: 'password', confirmPassword: 'password' });
    expectWeak(res);
    expect(reserve).not.toHaveBeenCalled();
  });

  it('change-password refuses a weak new password', async () => {
    findFirst.mockResolvedValue(knownUser());
    const access = jwt.sign({ userId: USER_ID, role: 'user' }, secret(), {
      expiresIn: '5m',
    });
    const res = await request(app)
      .patch('/api/v1/auth/change-password')
      .set('Authorization', `Bearer ${access}`)
      .send({
        oldPassword: 'abc123',
        newPassword: 'short1',
        confirmPassword: 'short1',
      });
    expectWeak(res);
    expect(userUpdate).not.toHaveBeenCalled();
  });

  it('accepts a password with 8 characters, a letter and a number', async () => {
    findFirst.mockResolvedValue(knownUser());
    findUnique.mockResolvedValue({ id: USER_ID, password: hash });
    userUpdate.mockResolvedValue(knownUser());
    const access = jwt.sign({ userId: USER_ID, role: 'user' }, secret(), {
      expiresIn: '5m',
    });
    const res = await request(app)
      .patch('/api/v1/auth/change-password')
      .set('Authorization', `Bearer ${access}`)
      .send({
        oldPassword: 'abc123',
        newPassword: 'abcdefg1',
        confirmPassword: 'abcdefg1',
      });
    expect(res.status).toBe(200);
  });

  it('login still accepts an old 6-character password', async () => {
    findFirst.mockResolvedValue(knownUser());
    userUpdate.mockResolvedValue({});
    const res = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'ama@example.com', password: 'abc123' });
    expect(res.status).toBe(200);
    expect(res.body.data.accessToken).toBeTruthy();
  });
});
