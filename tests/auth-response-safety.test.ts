// MA-0t: auth and OTP responses never carry the password hash, OTP fields or
// 2FA secrets, and an account that may not sign in gets no role-bearing token.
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
import type { Application } from 'express';

// This file sends more auth requests than the default limit; config is read
// at import time, so raise it before loading the app.
process.env.AUTH_RATE_LIMIT_PER_15_MIN = '1000';
const app: Application = require('../src/app').default;

const USER_ID = '64b7f0c2a1b2c3d4e5f60750';
const findFirst = prisma.user.findFirst as unknown as jest.Mock;
const findUnique = prisma.user.findUnique as unknown as jest.Mock;
const findMany = prisma.user.findMany as unknown as jest.Mock;
const userCreate = prisma.user.create as unknown as jest.Mock;
const userUpdate = prisma.user.update as unknown as jest.Mock;
const reserve = prisma.verification.updateMany as unknown as jest.Mock;
const referral = prisma.referralProfile.findUnique as unknown as jest.Mock;

const accessSecret = () => process.env.JWT_ACCESS_SECRET!;
const sign = (payload: object, expiresIn: jwt.SignOptions['expiresIn'] = '5m') =>
  jwt.sign(payload, accessSecret(), { expiresIn });
const otpToken = () => sign({ userId: USER_ID, email: 'a@b.c' }, '3m');
const resetToken = () =>
  sign({ userId: USER_ID, email: 'a@b.c', purpose: 'password_reset' }, '10m');
const accessToken = (role: string) => sign({ userId: USER_ID, role });

let hash = '';
beforeAll(async () => {
  hash = await bcrypt.hash('secret-pass', 4);
});
beforeEach(() => {
  jest.resetAllMocks();
  (prisma.user as any).updateMany.mockResolvedValue({ count: 1 }); // SEC-FIX-11: refresh family write
});

// A full row as the database would return it, secrets included.
const fullRow = (over: Record<string, unknown> = {}) => ({
  updatedAt: new Date(), // SEC-FIX-11: a full row seeds the refresh family write
  refreshFamilies: null,
  id: USER_ID,
  name: 'Ama',
  email: 'a@b.c',
  role: 'user',
  status: 'active',
  isDeleted: false,
  riderVerified: true,
  password: hash,
  verification: {
    otp: 654321,
    attempts: 2,
    expiredAt: new Date(Date.now() + 60_000),
    status: true,
  },
  twoFactor: { secret: 'TOTPSECRETVALUE', recoveryCodes: ['rc-1'] },
  ...over,
});

const expectNoSecrets = (body: unknown) => {
  const text = JSON.stringify(body);
  expect(text).not.toContain('password');
  expect(text).not.toContain(hash);
  expect(text).not.toMatch(/"otp"/);
  expect(text).not.toContain('654321');
  expect(text).not.toContain('expiredAt');
  expect(text).not.toContain('attempts');
  expect(text).not.toContain('twoFactor');
  expect(text).not.toContain('TOTPSECRETVALUE');
  expect(text).not.toContain('recoveryCodes');
};

const signedInAs = (over: Record<string, unknown>) =>
  findFirst.mockResolvedValue({
    id: USER_ID,
    role: 'user',
    status: 'active',
    isDeleted: false,
    riderVerified: true,
    verification: { status: true },
    ...over,
  });

describe('password endpoints', () => {
  it('change-password returns no secrets', async () => {
    signedInAs({});
    findUnique.mockResolvedValue({ id: USER_ID, password: hash });
    userUpdate.mockResolvedValue(fullRow());
    const res = await request(app)
      .patch('/api/v1/auth/change-password')
      .set('Authorization', `Bearer ${accessToken('user')}`)
      .send({
        oldPassword: 'secret-pass',
        newPassword: 'new-secret-1',
        confirmPassword: 'new-secret-1',
      });
    expect(res.status).toBe(200);
    // MA-3u: the response is a fresh session {user, accessToken, refreshToken}.
    expect(res.body.data.user.id).toBe(USER_ID);
    expectNoSecrets(res.body);
  });

  it('reset-password returns no secrets', async () => {
    findUnique.mockResolvedValue(fullRow());
    reserve.mockResolvedValue({ count: 1 });
    userUpdate.mockResolvedValue(fullRow());
    const res = await request(app)
      .patch('/api/v1/auth/reset-password')
      .set('token', resetToken())
      .send({ newPassword: 'new-secret-1', confirmPassword: 'new-secret-1' });
    expect(res.status).toBe(200);
    expect(res.body.data.id).toBe(USER_ID);
    expectNoSecrets(res.body);
  });
});

describe('login and signup', () => {
  it('login returns no secrets', async () => {
    findFirst.mockResolvedValue(fullRow());
    userUpdate.mockResolvedValue({});
    const res = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'ama@example.com', password: 'secret-pass' });
    expect(res.status).toBe(200);
    expect(res.body.data.accessToken).toBeTruthy();
    expect(res.body.data.user.verification).toEqual({ status: true });
    expectNoSecrets(res.body);
  });

  it('signup returns no secrets', async () => {
    findMany.mockResolvedValue([]);
    referral.mockResolvedValue(null);
    userCreate.mockResolvedValue(
      fullRow({ referralProfile: { code: 'REF123' } }),
    );
    const res = await request(app).post('/api/v1/auth/signup').send({
      name: 'Ama',
      email: 'ama@example.com',
      password: 'secret-pass-1',
      confirmPassword: 'secret-pass-1',
    });
    expect(res.status).toBe(201);
    expect(res.body.data.verificationToken).toBeTruthy();
    expectNoSecrets(res.body);
  });
});

describe('POST /otp/verify-otp', () => {
  const pending = (expireAt: Date | null) =>
    findUnique.mockResolvedValue({
      id: USER_ID,
      expireAt,
      verification: {
        otp: 123456,
        status: false,
        expiredAt: new Date(Date.now() + 60_000),
        attempts: 0,
      },
    });
  const verify = () =>
    request(app)
      .post('/api/v1/otp/verify-otp')
      .set('token', otpToken())
      .send({ otp: '123456' });
  const pendingRider = () => fullRow({ role: 'rider', riderVerified: false });

  it('sign-up: no secrets, legacy token expires with the access token', async () => {
    pending(new Date());
    reserve.mockResolvedValue({ count: 1 });
    userUpdate.mockResolvedValue(fullRow());
    const res = await verify();
    expect(res.status).toBe(200);
    expectNoSecrets(res.body);
    const legacy = jwt.decode(res.body.data.token) as JwtPayload;
    const access = jwt.decode(res.body.data.accessToken) as JwtPayload;
    expect(legacy.role).toBe('user');
    expect(legacy.exp! - legacy.iat!).toBe(access.exp! - access.iat!);
  });

  it('sign-up: a rider awaiting approval gets no token of any kind', async () => {
    pending(new Date());
    reserve.mockResolvedValue({ count: 1 });
    userUpdate.mockResolvedValue(pendingRider());
    const res = await verify();
    expect(res.status).toBe(200);
    expect(Object.keys(res.body.data).sort()).toEqual(['sessionCode', 'user']);
    expect(res.body.data.sessionCode).toBe('ACCOUNT_NOT_VERIFIED');
    expect(res.headers['set-cookie']).toBeUndefined();
    expectNoSecrets(res.body);
  });

  it('password reset: a pending rider gets a role-less token auth() refuses', async () => {
    pending(null);
    reserve.mockResolvedValue({ count: 1 });
    userUpdate.mockResolvedValue(pendingRider());
    const res = await verify();
    expect(res.status).toBe(200);
    expect(res.body.data.sessionCode).toBe('ACCOUNT_NOT_VERIFIED');
    expect(res.body.data.accessToken).toBeUndefined();
    const token = jwt.decode(res.body.data.token) as JwtPayload;
    expect(token.role).toBeUndefined();
    expect(token.exp! - token.iat!).toBe(600);
    expectNoSecrets(res.body);

    const asSession = await request(app)
      .patch('/api/v1/auth/change-password')
      .set('Authorization', `Bearer ${res.body.data.token}`)
      .send({});
    expect(asSession.status).toBe(401);
  });
});

describe('auth() middleware', () => {
  it('refuses a pending rider even with a valid role-bearing token', async () => {
    signedInAs({ role: 'rider', riderVerified: false });
    const res = await request(app)
      .patch('/api/v1/auth/change-password')
      .set('Authorization', `Bearer ${accessToken('rider')}`)
      .send({
        oldPassword: 'secret-pass',
        newPassword: 'new-secret-1',
        confirmPassword: 'new-secret-1',
      });
    expect(res.status).toBe(401);
    expect(findUnique).not.toHaveBeenCalled();
    expect(userUpdate).not.toHaveBeenCalled();
  });
});

describe('MA-0u: password-reset token', () => {
  const reset = (token: string) =>
    request(app)
      .patch('/api/v1/auth/reset-password')
      .set('token', token)
      .send({ newPassword: 'new-secret-1', confirmPassword: 'new-secret-1' });

  it.each([
    ['a login access token', () => accessToken('user')],
    ['an OTP token without a purpose', otpToken],
    [
      'a token with another purpose',
      () => sign({ userId: USER_ID, purpose: 'something_else' }),
    ],
  ])('reset-password refuses %s', async (_label, token) => {
    findUnique.mockResolvedValue(fullRow());
    reserve.mockResolvedValue({ count: 1 });
    const res = await reset(token());
    expect(res.status).toBe(401);
    expect(reserve).not.toHaveBeenCalled();
    expect(userUpdate).not.toHaveBeenCalled();
  });

  it('a reset token works once: a used or expired window is refused', async () => {
    findUnique.mockResolvedValue(fullRow());
    reserve.mockResolvedValue({ count: 0 });
    const res = await reset(resetToken());
    expect(res.status).toBe(401);
    expect(userUpdate).not.toHaveBeenCalled();
    const where = reserve.mock.calls[0][0].where;
    expect(where.userId).toBe(USER_ID);
    expect(where.expiredAt.gt).toBeInstanceOf(Date);
    expect(reserve.mock.calls[0][0].data).toEqual({ expiredAt: null });
  });

  it('a deleted account cannot reset', async () => {
    findUnique.mockResolvedValue(fullRow({ isDeleted: true }));
    const res = await reset(resetToken());
    expect(res.status).toBe(404);
    expect(userUpdate).not.toHaveBeenCalled();
  });

  it('verify-otp (reset) gives an active user a role-less purpose token and opens a 10-min window', async () => {
    findUnique.mockResolvedValue({
      id: USER_ID,
      expireAt: null,
      verification: {
        otp: 123456,
        status: false,
        expiredAt: new Date(Date.now() + 60_000),
        attempts: 0,
      },
    });
    reserve.mockResolvedValue({ count: 1 });
    userUpdate.mockResolvedValue(fullRow());
    const res = await request(app)
      .post('/api/v1/otp/verify-otp')
      .set('token', otpToken())
      .send({ otp: '123456' });
    expect(res.status).toBe(200);
    expect(res.body.data.accessToken).toBeUndefined();
    expect(res.body.data.sessionCode).toBeUndefined();
    const token = jwt.decode(res.body.data.token) as JwtPayload;
    expect(token.role).toBeUndefined();
    expect(token.purpose).toBe('password_reset');
    expect(token.exp! - token.iat!).toBe(600);
    const window =
      userUpdate.mock.calls[0][0].data.verification.update.data.expiredAt;
    expect(window.getTime() - Date.now()).toBeGreaterThan(590_000);
    expect(window.getTime() - Date.now()).toBeLessThanOrEqual(600_000);

    const asSession = await request(app)
      .patch('/api/v1/auth/change-password')
      .set('Authorization', `Bearer ${res.body.data.token}`)
      .send({});
    expect(asSession.status).toBe(401);
  });

  it('auth() refuses a purpose token even if it carries a role', async () => {
    findFirst.mockResolvedValue(fullRow());
    const res = await request(app)
      .patch('/api/v1/auth/change-password')
      .set(
        'Authorization',
        `Bearer ${sign({ userId: USER_ID, role: 'user', purpose: 'password_reset' })}`,
      )
      .send({
        oldPassword: 'secret-pass',
        newPassword: 'new-secret-1',
        confirmPassword: 'new-secret-1',
      });
    expect(res.status).toBe(401);
    expect(findFirst).not.toHaveBeenCalled();
  });
});
