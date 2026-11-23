// SEC-FIX-1: resend-otp never un-verifies an account, sign-up never overwrites
// an existing account, and resending a code gives no fresh guesses.
// The general auth limiter would hide what is under test; config is read when
// its module first loads, so raise it before any import.
process.env.AUTH_RATE_LIMIT_PER_15_MIN = '1000';
import request from 'supertest';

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
    verification: { upsert: jest.fn(), updateMany: jest.fn() },
    referralProfile: { findUnique: jest.fn() },
  },
}));
jest.mock('../src/app/utils/mailSender', () => ({
  sendEmail: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../src/app/utils/referralCode', () => ({
  generateUniqueReferralCode: jest.fn().mockResolvedValue('REFCODE1'),
}));

import prisma from '@app/shared/prisma';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import type { Application } from 'express';
import { authServices } from '../src/app/modules/auth/auth.service';
import {
  MAX_RESENDS_PER_WINDOW,
  RESEND_WINDOW_MS,
} from '../src/app/modules/otp/otp.service';
import { resetGhostAttempts } from '../src/app/modules/otp/otp.ghostAttempts';

const app: Application = require('../src/app').default;
const { resetRequestStores } = require('../src/app/middleware/security');

const findFirst = prisma.user.findFirst as unknown as jest.Mock;
const findMany = prisma.user.findMany as unknown as jest.Mock;
const userCreate = prisma.user.create as unknown as jest.Mock;
const userUpdate = prisma.user.update as unknown as jest.Mock;
const upsert = prisma.verification.upsert as unknown as jest.Mock;

const VICTIM_ID = '64b7f0c2a1b2c3d4e5f60801';

const victim = (verification: Record<string, unknown> | null) => ({
  id: VICTIM_ID,
  email: 'victim@example.com',
  phoneNumber: '0240000001',
  name: 'Victim',
  role: 'user',
  status: 'active',
  isDeleted: false,
  password: 'victim-hash',
  verification,
});

const resend = (email = 'victim@example.com') =>
  request(app).post('/api/v1/otp/resend-otp').field('email', email);

const signupPayload = (over: Record<string, unknown> = {}) => ({
  name: 'Attacker',
  email: 'victim@example.com',
  phoneNumber: '0249999999',
  password: 'Attacker-Pass-1!',
  confirmPassword: 'Attacker-Pass-1!',
  ...over,
});

beforeEach(() => {
(prisma.user as any).updateMany.mockResolvedValue({ count: 1 }); // SEC-FIX-11: refresh family write
  jest.clearAllMocks();
  resetGhostAttempts();
  upsert.mockResolvedValue({ id: 'v1' });
});

describe('POST /otp/resend-otp', () => {
  it('never un-verifies a verified account and issues no code', async () => {
    findFirst.mockResolvedValue(
      victim({ status: true, otp: 0, attempts: 0, expiredAt: null }),
    );
    const res = await resend();
    expect(res.status).toBe(200);
    expect(res.body.data.token).toBeTruthy();
    expect(upsert).not.toHaveBeenCalled();
    expect(userUpdate).not.toHaveBeenCalled();
  });

  it('issues a new code for a pending account without touching status or attempts', async () => {
    findFirst.mockResolvedValue(
      victim({ status: false, otp: 111111, attempts: 4, expiredAt: new Date() }),
    );
    const res = await resend();
    expect(res.status).toBe(200);
    expect(upsert).toHaveBeenCalledTimes(1);
    const args = upsert.mock.calls[0][0];
    expect(args.update).not.toHaveProperty('attempts');
    expect(args.update).not.toHaveProperty('status');
    expect(typeof args.update.otp).toBe('number');
    expect(args.update.expiredAt).toBeInstanceOf(Date);
  });

  it('caps new codes per account', async () => {
    findFirst.mockResolvedValue(
      victim({ status: false, otp: 111111, attempts: 0, expiredAt: new Date() }),
    );
    for (let i = 0; i < MAX_RESENDS_PER_WINDOW; i++) {
      expect((await resend()).status).toBe(200);
    }
    const res = await resend();
    expect(res.status).toBe(429);
    expect(upsert).toHaveBeenCalledTimes(MAX_RESENDS_PER_WINDOW);
    expect(RESEND_WINDOW_MS).toBeGreaterThan(0);
  });
});

describe('auth signup against an existing account', () => {
  it.each([
    ['verified', { status: true, otp: 0, attempts: 0 }],
    ['unverified', { status: false, otp: 123456, attempts: 2 }],
  ])('409 and no write for a %s account matched by email', async (_n, v) => {
    findMany.mockResolvedValue([victim(v)]);
    await expect(authServices.signup(signupPayload() as any)).rejects.toMatchObject(
      { statusCode: 409, message: 'User with this email already exists' },
    );
    expect(userUpdate).not.toHaveBeenCalled();
    expect(userCreate).not.toHaveBeenCalled();
    expect(upsert).not.toHaveBeenCalled();
  });

  it('409 when only the phone number matches an unverified account', async () => {
    findMany.mockResolvedValue([
      victim({ status: false, otp: 123456, attempts: 0 }),
    ]);
    await expect(
      authServices.signup(
        signupPayload({
          email: 'other@example.com',
          phoneNumber: '0240000001',
        }) as any,
      ),
    ).rejects.toMatchObject({
      statusCode: 409,
      message: 'User with this phone number already exists',
    });
    expect(userUpdate).not.toHaveBeenCalled();
  });

  it('still creates a brand-new account', async () => {
    findMany.mockResolvedValue([]);
    userCreate.mockResolvedValue({
      id: VICTIM_ID,
      email: 'new@example.com',
      phoneNumber: null,
      name: 'New',
      referralProfile: { code: 'REFCODE1' },
    });
    const out = await authServices.signup(
      signupPayload({ email: 'new@example.com', phoneNumber: undefined }) as any,
    );
    expect(userCreate).toHaveBeenCalledTimes(1);
    expect(userUpdate).not.toHaveBeenCalled();
    expect(out.verificationToken).toBeTruthy();
  });
});

// SEC-FIX-1b: the reset flow never changes the verified state.
describe('password reset keeps the account verified', () => {
  const findUnique = prisma.user.findUnique as unknown as jest.Mock;
  const reserve = prisma.verification.updateMany as unknown as jest.Mock;
  let db: any;

  const view = () => ({ ...db, verification: { ...db.verification } });

  beforeEach(async () => {
    jest.resetAllMocks();
  (prisma.user as any).updateMany.mockResolvedValue({ count: 1 }); // SEC-FIX-11: refresh family write
    resetGhostAttempts();
    await resetRequestStores.ip.resetAll();
    await resetRequestStores.email.resetAll();
    db = {
      id: VICTIM_ID,
      email: 'victim@example.com',
      phoneNumber: '0240000001',
      name: 'Victim',
      role: 'user',
      status: 'active',
      isDeleted: false,
      riderVerified: true,
      expireAt: null,
      password: await bcrypt.hash('old-pass-1', 4),
      verification: { status: true, otp: 0, attempts: 0, expiredAt: null },
    };
    findFirst.mockImplementation(async () => view());
    findUnique.mockImplementation(async () => view());
    userUpdate.mockImplementation(async ({ data }: any) => {
      const v = data.verification?.update;
      if (v) Object.assign(db.verification, v.data ?? v);
      if (data.password) db.password = data.password;
      if (data.expireAt === null) db.expireAt = null;
      return view();
    });
    reserve.mockImplementation(async ({ where, data }: any) => {
      const v = db.verification;
      if (where.status !== undefined && v.status !== where.status) return { count: 0 };
      if (where.otp !== undefined && v.otp !== where.otp) return { count: 0 };
      if (where.expiredAt?.gt && !(v.expiredAt && v.expiredAt > where.expiredAt.gt))
        return { count: 0 };
      if (where.OR && !(v.attempts < 5)) return { count: 0 };
      if (data.attempts?.increment) v.attempts += data.attempts.increment;
      if (data.expiredAt === null) v.expiredAt = null;
      return { count: 1 };
    });
  });

  const login = (password: string) =>
    request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'victim@example.com', password });
  const forgot = () =>
    request(app)
      .patch('/api/v1/auth/forgot-password')
      .send({ email: 'victim@example.com' });
  const verify = (token: string, otp: number) =>
    request(app).post('/api/v1/otp/verify-otp').set('token', token).send({ otp: String(otp) });
  const reset = (token: string, pw: string) =>
    request(app)
      .patch('/api/v1/auth/reset-password')
      .set('token', token)
      .send({ newPassword: pw, confirmPassword: pw });

  it('forgot-password does not block login with the old password', async () => {
    const res = await forgot();
    expect(res.status).toBe(200);
    expect(db.verification.status).toBe(true);
    expect(db.verification.otp).not.toBe(0);
    expect((await login('old-pass-1')).status).toBe(200);
  });

  it('reset works end to end, the new password logs in and the token is single use', async () => {
    const f = await forgot();
    const code = db.verification.otp;
    const v = await verify(f.body.data.token, code);
    expect(v.status).toBe(200);
    expect(v.body.data.token).toBeTruthy();
    const resetToken = v.body.data.token;

    const first = await reset(resetToken, 'new-pass-2');
    expect(first.status).toBe(200);
    expect((await login('new-pass-2')).status).toBe(200);
    expect((await login('old-pass-1')).status).toBe(400);

    const second = await reset(resetToken, 'third-pass-3');
    expect(second.status).toBe(401);
    expect((await login('new-pass-2')).status).toBe(200);
  });

  it('an old reset token cannot use a code a later forgot-password left pending', async () => {
    const f = await forgot();
    const v = await verify(f.body.data.token, db.verification.otp);
    const resetToken = v.body.data.token;
    await forgot(); // new pending code, window not consumed by the token
    const res = await reset(resetToken, 'new-pass-2');
    expect(res.status).toBe(401);
    expect((await login('old-pass-1')).status).toBe(200);
  });

  it('resend-otp still sends a code for a pending reset on a verified account', async () => {
    db.verification.otp = 654321; // outstanding code from forgot-password
    (prisma.verification.upsert as unknown as jest.Mock).mockResolvedValue({});
    const res = await resend();
    expect(res.status).toBe(200);
    expect(prisma.verification.upsert).toHaveBeenCalledTimes(1);
    expect(db.verification.status).toBe(true);
  });

  it('a reset token without a verified code is refused', async () => {
    const forged = jwt.sign(
      { userId: VICTIM_ID, email: db.email },
      process.env.JWT_ACCESS_SECRET!,
      { expiresIn: '10m' },
    );
    expect((await reset(forged, 'new-pass-2')).status).toBe(401);
  });
});
