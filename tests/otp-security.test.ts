// P0-SEC-4 (K11): OTP attempt limit, no secrets in the verify response, and
// OTP/verification tokens are not access tokens.
import request from 'supertest';
import jwt from 'jsonwebtoken';

jest.mock('@app/shared/prisma', () => ({
  __esModule: true,
  default: {
    user: { findFirst: jest.fn(), findUnique: jest.fn(), update: jest.fn() },
    verification: { updateMany: jest.fn() },
  },
}));

import prisma from '@app/shared/prisma';
import app from '../src/app';

const USER_ID = '64b7f0c2a1b2c3d4e5f60720';
const secret = () => process.env.JWT_ACCESS_SECRET!;
const findUnique = prisma.user.findUnique as unknown as jest.Mock;
const userUpdate = prisma.user.update as unknown as jest.Mock;
const reserve = prisma.verification.updateMany as unknown as jest.Mock;

// The token resend-otp / signup / forgot-password hand out: no role.
const otpToken = () =>
  jwt.sign({ userId: USER_ID, email: 'a@b.c' }, secret(), { expiresIn: '3m' });

function pendingOtp(otp = 123456) {
  findUnique.mockResolvedValue({
    id: USER_ID,
    verification: {
      otp,
      status: false,
      expiredAt: new Date(Date.now() + 60_000),
      attempts: 0,
    },
  });
}

const verify = (otp: string) =>
  request(app).post('/api/v1/otp/verify-otp').set('token', otpToken()).send({ otp });

describe('OTP tokens are not access tokens', () => {
  it('auth() rejects a token without a role even for a verified user', async () => {
    (prisma.user.findFirst as unknown as jest.Mock).mockResolvedValue({
      id: USER_ID,
      role: 'admin',
      status: 'active',
      isDeleted: false,
      verification: { status: true },
    });
    const res = await request(app)
      .get('/api/v1/users')
      .set('Authorization', `Bearer ${otpToken()}`);
    expect(res.status).toBe(401);
  });
});

describe('POST /otp/verify-otp attempt limit', () => {
  it('refuses with 429 once the attempts are used up, without checking the code', async () => {
    pendingOtp();
    reserve.mockResolvedValue({ count: 0 });
    const res = await verify('123456');
    expect(res.status).toBe(429);
    expect(userUpdate).not.toHaveBeenCalled();
  });

  it('counts a wrong code and rejects it', async () => {
    pendingOtp();
    reserve.mockResolvedValue({ count: 1 });
    const res = await verify('999999');
    expect(res.status).toBe(400);
    expect(reserve.mock.calls[0][0].data).toEqual({ attempts: { increment: 1 } });
    expect(userUpdate).not.toHaveBeenCalled();
  });

  it('accepts the right code, resets the counter and omits the password hash', async () => {
    pendingOtp();
    reserve.mockResolvedValue({ count: 1 });
    userUpdate.mockResolvedValue({ id: USER_ID, role: 'user', email: 'a@b.c' });
    const res = await verify('123456');
    expect(res.status).toBe(200);
    const args = userUpdate.mock.calls[0][0];
    expect(args.omit).toEqual({ password: true });
    expect(args.data.verification.update.data.attempts).toBe(0);
  });
});
