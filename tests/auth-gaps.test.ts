// MA-0s: sign-up OTP opens a session like /auth/login, refused sign-ins carry a
// machine-readable code, riders may change their password, and a rider records
// acceptance of the Safety & Sanitation Toolkit.
import request from 'supertest';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcrypt';

jest.mock('@app/shared/prisma', () => ({
  __esModule: true,
  default: {
    user: {
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    verification: { updateMany: jest.fn() },
    safetyToolkitSection: { findMany: jest.fn() },
  },
}));

import prisma from '@app/shared/prisma';
import app from '../src/app';

const USER_ID = '64b7f0c2a1b2c3d4e5f60740';
const findFirst = prisma.user.findFirst as unknown as jest.Mock;
const findUnique = prisma.user.findUnique as unknown as jest.Mock;
const userUpdate = prisma.user.update as unknown as jest.Mock;
const userUpdateMany = prisma.user.updateMany as unknown as jest.Mock;
const reserve = prisma.verification.updateMany as unknown as jest.Mock;
const sections = prisma.safetyToolkitSection.findMany as unknown as jest.Mock;

const accessSecret = () => process.env.JWT_ACCESS_SECRET!;
const refreshSecret = () => process.env.JWT_REFRESH_SECRET!;
const otpToken = () =>
  jwt.sign({ userId: USER_ID, email: 'a@b.c' }, accessSecret(), {
    expiresIn: '3m',
  });
const accessToken = (role: string) =>
  jwt.sign({ userId: USER_ID, role }, accessSecret(), { expiresIn: '5m' });

let hash = '';
beforeAll(async () => {
  hash = await bcrypt.hash('secret-pass', 4);
});
beforeEach(() => {
  jest.resetAllMocks();
  (prisma.user as any).updateMany.mockResolvedValue({ count: 1 }); // SEC-FIX-11: refresh family write
});

// What auth() loads for the caller.
const signedInAs = (role: string) =>
  findFirst.mockResolvedValue({
    id: USER_ID,
    role,
    status: 'active',
    isDeleted: false,
    verification: { status: true },
  });

describe('POST /otp/verify-otp (sign-up verification)', () => {
  // `expireAt` set = the account was never verified (sign-up); null = reset.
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

  it('returns the same token pair and cookies as /auth/login', async () => {
    pending(new Date());
    reserve.mockResolvedValue({ count: 1 });
    userUpdate.mockResolvedValue({
      id: USER_ID,
      role: 'user',
      email: 'a@b.c',
      status: 'active',
      isDeleted: false,
      riderVerified: true,
    });
    const res = await verify();
    expect(res.status).toBe(200);
    const { accessToken: access, refreshToken: refresh, user } = res.body.data;
    expect(jwt.verify(access, accessSecret())).toMatchObject({
      userId: USER_ID,
      role: 'user',
    });
    expect(jwt.verify(refresh, refreshSecret())).toMatchObject({
      userId: USER_ID,
      role: 'user',
    });
    expect(user.id).toBe(USER_ID);
    expect(JSON.stringify(res.body)).not.toContain('password');
    expect(String(res.headers['set-cookie'])).toContain('refreshToken=');
  });

  it('gives a rider awaiting approval no session, with the reason code', async () => {
    pending(new Date());
    reserve.mockResolvedValue({ count: 1 });
    userUpdate.mockResolvedValue({
      id: USER_ID,
      role: 'rider',
      status: 'active',
      isDeleted: false,
      riderVerified: false,
    });
    const res = await verify();
    expect(res.status).toBe(200);
    expect(res.body.data.sessionCode).toBe('ACCOUNT_NOT_VERIFIED');
    expect(res.body.data.accessToken).toBeUndefined();
    expect(res.body.data.refreshToken).toBeUndefined();
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('leaves the password-reset response unchanged (no session)', async () => {
    pending(null);
    reserve.mockResolvedValue({ count: 1 });
    userUpdate.mockResolvedValue({ id: USER_ID, role: 'user', email: 'a@b.c' });
    const res = await verify();
    expect(res.status).toBe(200);
    expect(Object.keys(res.body.data).sort()).toEqual(['token', 'user']);
    expect(res.headers['set-cookie']).toBeUndefined();
  });
});

describe('POST /auth/login refusal codes', () => {
  const account = (over: Record<string, unknown>) => ({
    id: USER_ID,
    email: 'rider@example.com',
    password: hash,
    role: 'rider',
    status: 'active',
    isDeleted: false,
    riderVerified: true,
    verification: { status: true },
    ...over,
  });
  const login = () =>
    request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'rider@example.com', password: 'secret-pass' });

  it.each([
    [{ riderVerified: false }, 'ACCOUNT_NOT_VERIFIED', /pending admin approval/],
    [{ status: 'blocked' }, 'ACCOUNT_BLOCKED', /blocked/],
    [{ verification: { status: false } }, 'OTP_NOT_VERIFIED', /not verified/],
  ])('%j -> 403 %s, message kept', async (over, code, message) => {
    findFirst.mockResolvedValue(account(over));
    const res = await login();
    expect(res.status).toBe(403);
    expect(res.body.code).toBe(code);
    expect(res.body.message).toMatch(message);
    expect(JSON.stringify(res.body)).not.toContain('accessToken');
  });
});

describe('PATCH /auth/change-password', () => {
  it('lets a rider change the password', async () => {
    signedInAs('rider');
    findUnique.mockResolvedValue({ id: USER_ID, password: hash });
    userUpdate.mockResolvedValue({ id: USER_ID });
    const res = await request(app)
      .patch('/api/v1/auth/change-password')
      .set('Authorization', `Bearer ${accessToken('rider')}`)
      .send({
        oldPassword: 'secret-pass',
        newPassword: 'new-secret-1',
        confirmPassword: 'new-secret-1',
      });
    expect(res.status).toBe(200);
    const stored = userUpdate.mock.calls[0][0].data.password;
    expect(await bcrypt.compare('new-secret-1', stored)).toBe(true);
  });

  it('still refuses a wrong old password', async () => {
    signedInAs('rider');
    findUnique.mockResolvedValue({ id: USER_ID, password: hash });
    const res = await request(app)
      .patch('/api/v1/auth/change-password')
      .set('Authorization', `Bearer ${accessToken('rider')}`)
      .send({
        oldPassword: 'wrong-pass',
        newPassword: 'new-secret-1',
        confirmPassword: 'new-secret-1',
      });
    expect(res.status).toBe(403);
    expect(userUpdate).not.toHaveBeenCalled();
  });
});

describe('POST /safety-toolkit/accept', () => {
  const accept = (role: string) =>
    request(app)
      .post('/api/v1/safety-toolkit/accept')
      .set('Authorization', `Bearer ${accessToken(role)}`);

  it('records the acceptance time, version and section ids for a rider', async () => {
    signedInAs('rider');
    const updatedAt = new Date('2026-11-01T10:00:00.000Z');
    sections.mockResolvedValue([
      { id: 's1', updatedAt: new Date('2026-10-01T00:00:00.000Z') },
      { id: 's2', updatedAt },
    ]);
    findUnique
      .mockResolvedValueOnce({ safetyToolkitAcceptedAt: null })
      .mockResolvedValueOnce({
        safetyToolkitAcceptedAt: new Date(),
        safetyToolkitAcceptedVersion: updatedAt.toISOString(),
        safetyToolkitAcceptedSectionIds: ['s1', 's2'],
      });
    userUpdateMany.mockResolvedValue({ count: 1 });

    const res = await accept('rider');
    expect(res.status).toBe(200);
    const args = userUpdateMany.mock.calls[0][0];
    expect(args.where.id).toBe(USER_ID);
    expect(args.data.safetyToolkitAcceptedAt).toBeInstanceOf(Date);
    expect(args.data.safetyToolkitAcceptedVersion).toBe(updatedAt.toISOString());
    expect(args.data.safetyToolkitAcceptedSectionIds).toEqual(['s1', 's2']);
    expect(res.body.data.safetyToolkitAcceptedSectionIds).toEqual(['s1', 's2']);
  });

  it('is idempotent: a repeat keeps the first acceptance', async () => {
    signedInAs('rider');
    const first = '2026-11-02T08:00:00.000Z';
    findUnique.mockResolvedValue({
      safetyToolkitAcceptedAt: new Date(first),
      safetyToolkitAcceptedVersion: 'v',
      safetyToolkitAcceptedSectionIds: ['s1'],
    });
    const res = await accept('rider');
    expect(res.status).toBe(200);
    expect(res.body.data.safetyToolkitAcceptedAt).toBe(first);
    expect(userUpdateMany).not.toHaveBeenCalled();
  });

  it('refuses a customer (wrong role) and an anonymous caller', async () => {
    signedInAs('user');
    const res = await accept('user');
    // auth() answers 401 for a wrong role across the API (not 403).
    expect(res.status).toBe(401);
    expect(userUpdateMany).not.toHaveBeenCalled();

    const anonymous = await request(app).post('/api/v1/safety-toolkit/accept');
    expect(anonymous.status).toBe(401);
  });
});
