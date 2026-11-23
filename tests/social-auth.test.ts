// MA-3d: Google/Apple sign-in trusts only a verified provider token.
import request from 'supertest';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { OAuth2Client } from 'google-auth-library';

const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const other = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

jest.mock('axios', () => {
  const get = jest.fn(async (url: string) => {
    if (url !== 'https://appleid.apple.com/auth/keys')
      throw new Error('blocked');
    const { applePublicKey } = require('./helpers/socialKeys');
    const { createPublicKey } = require('crypto');
    const jwk = createPublicKey(applePublicKey()).export({ format: 'jwk' });
    return { data: { keys: [{ ...jwk, kid: 'apple-kid', alg: 'RS256' }] } };
  });
  const instance = { get, post: jest.fn(), create: () => instance };
  return { __esModule: true, default: instance, ...instance };
});

jest.mock('@app/shared/prisma', () => ({
  __esModule: true,
  default: {
    user: { updateMany: jest.fn(),
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
    referralProfile: { findUnique: jest.fn().mockResolvedValue(null) },
  },
}));

jest.mock('../src/app/modules/auth/twofactor.service', () => ({
  twoFactorServices: {
    isEnabled: jest.fn().mockResolvedValue(false),
    issueChallenge: jest.fn().mockResolvedValue('challenge-token'),
  },
}));

import prisma from '@app/shared/prisma';
import type { Application } from 'express';
// More auth requests than the default limit; config is read at import time.
process.env.AUTH_RATE_LIMIT_PER_15_MIN = '1000';
const config = require('../src/app/config').default;
const app: Application = require('../src/app').default;
import { setApplePublicKey } from './helpers/socialKeys';
import { twoFactorServices } from '../src/app/modules/auth/twofactor.service';

const USER_ID = '64b7f0c2a1b2c3d4e5f60731';
const GOOGLE_AUD = 'web-client.apps.googleusercontent.com';
const APPLE_AUD = 'com.borla.app';
const RAW_NONCE = 'raw-nonce-0123456789abcdef';
const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

const mocks = prisma as unknown as {
  user: Record<'findFirst' | 'findUnique' | 'create' | 'update', jest.Mock>;
};

const account = (over: Record<string, unknown> = {}) => ({
  updatedAt: new Date(), // SEC-FIX-11: a full row seeds the refresh family write
  refreshFamilies: null,
  id: USER_ID,
  email: 'person@example.com',
  password: null,
  role: 'user',
  status: 'active',
  isDeleted: false,
  riderVerified: true,
  verification: { status: true },
  ...over,
});

const now = () => Math.floor(Date.now() / 1000);

const googleToken = (claims: Record<string, unknown> = {}, key = privateKey) =>
  jwt.sign(
    {
      iss: 'https://accounts.google.com',
      aud: GOOGLE_AUD,
      sub: 'google-sub-1',
      email: 'Person@Example.com',
      email_verified: true,
      name: 'Pat Person',
      iat: now(),
      exp: now() + 600,
      ...claims,
    },
    key,
    { algorithm: 'RS256', keyid: 'google-kid' },
  );

const appleToken = (claims: Record<string, unknown> = {}, key = privateKey) =>
  jwt.sign(
    {
      iss: 'https://appleid.apple.com',
      aud: APPLE_AUD,
      sub: 'apple-sub-1',
      email: 'person@example.com',
      email_verified: 'true',
      nonce: sha(RAW_NONCE),
      iat: now(),
      exp: now() + 600,
      ...claims,
    },
    key,
    { algorithm: 'RS256', keyid: 'apple-kid' },
  );

beforeAll(() => {
  setApplePublicKey(publicKey);
  jest
    .spyOn(OAuth2Client.prototype, 'getFederatedSignonCertsAsync')
    .mockResolvedValue({
      certs: { 'google-kid': publicKey },
      format: 'PEM',
    } as never);
});

beforeEach(() => {
(prisma.user as any).updateMany.mockResolvedValue({ count: 1 }); // SEC-FIX-11: refresh family write
  config.google_web_client_id = GOOGLE_AUD;
  config.apple_bundle_id = APPLE_AUD;
  mocks.user.findFirst.mockResolvedValue(account());
  mocks.user.update.mockImplementation(async () => account());
  mocks.user.create.mockImplementation(async ({ data }) =>
    account({ email: data.email, name: data.name }),
  );
  (twoFactorServices.isEnabled as jest.Mock).mockResolvedValue(false);
});

const google = (body: Record<string, unknown>) =>
  request(app).post('/api/v1/auth/google').send(body);
const apple = (body: Record<string, unknown>) =>
  request(app).post('/api/v1/auth/apple').send(body);

describe('POST /auth/google', () => {
  it('signs in with a valid token; email comes from the token', async () => {
    const res = await google({ idToken: googleToken() });
    expect(res.status).toBe(200);
    expect(res.body.data.accessToken).toBeTruthy();
    expect(res.body.data.refreshToken).toBeTruthy();
    expect(res.body.data.user.password).toBeUndefined();
    expect(jwt.decode(res.body.data.accessToken)).toMatchObject({
      sv: expect.any(String),
    });
    expect(mocks.user.findFirst.mock.calls[0][0].where).toEqual({
      email: 'person@example.com',
    });
  });

  it('refuses a client-supplied email (old contract)', async () => {
    const res = await google({
      email: 'victim@example.com',
      name: 'x',
      socialId: '1',
      provider: 'google',
    });
    expect(res.status).toBe(400);
    expect(mocks.user.findFirst).not.toHaveBeenCalled();
  });

  it('refuses a token signed by another key', async () => {
    const res = await google({ idToken: googleToken({}, other.privateKey) });
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('SOCIAL_TOKEN_INVALID');
  });

  it('refuses a token for another audience', async () => {
    const res = await google({ idToken: googleToken({ aud: 'someone-else' }) });
    expect(res.status).toBe(401);
  });

  it('refuses an expired token', async () => {
    const res = await google({
      idToken: googleToken({ iat: now() - 7200, exp: now() - 3600 }),
    });
    expect(res.status).toBe(401);
  });

  it('refuses an unverified email', async () => {
    const res = await google({
      idToken: googleToken({ email_verified: false }),
    });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('SOCIAL_EMAIL_UNVERIFIED');
  });

  it('answers 503 when no audience is configured', async () => {
    config.google_web_client_id = '';
    const res = await google({ idToken: googleToken() });
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('SOCIAL_AUTH_NOT_CONFIGURED');
  });

  it('applies the password-login guards', async () => {
    mocks.user.findFirst.mockResolvedValue(account({ status: 'blocked' }));
    expect((await google({ idToken: googleToken() })).body.code).toBe(
      'ACCOUNT_BLOCKED',
    );
    mocks.user.findFirst.mockResolvedValue(
      account({ role: 'rider', riderVerified: false }),
    );
    expect((await google({ idToken: googleToken() })).body.code).toBe(
      'ACCOUNT_NOT_VERIFIED',
    );
    mocks.user.findFirst.mockResolvedValue(
      account({ verification: { status: false } }),
    );
    expect((await google({ idToken: googleToken() })).body.code).toBe(
      'OTP_NOT_VERIFIED',
    );
    mocks.user.findFirst.mockResolvedValue(account({ isDeleted: true }));
    expect((await google({ idToken: googleToken() })).body.code).toBe(
      'ACCOUNT_DELETED',
    );
  });

  it('gives staff with 2FA a challenge, not tokens', async () => {
    mocks.user.findFirst.mockResolvedValue(account({ role: 'admin' }));
    (twoFactorServices.isEnabled as jest.Mock).mockResolvedValue(true);
    const res = await google({ idToken: googleToken() });
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      twoFactorRequired: true,
      challengeToken: 'challenge-token',
    });
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('creates a new customer, but not a new rider', async () => {
    mocks.user.findFirst.mockResolvedValue(null);
    const ok = await google({ idToken: googleToken(), role: 'user' });
    expect(ok.status).toBe(200);
    expect(mocks.user.create.mock.calls[0][0].data).toMatchObject({
      email: 'person@example.com',
      role: 'user',
    });
    mocks.user.create.mockClear();
    const rider = await google({ idToken: googleToken(), role: 'rider' });
    expect(rider.status).toBe(403);
    expect(rider.body.code).toBe('RIDER_SIGNUP_REQUIRED');
    expect(mocks.user.create).not.toHaveBeenCalled();
  });
});

describe('POST /auth/apple', () => {
  it('signs in with a valid token and matching nonce', async () => {
    const res = await apple({ identityToken: appleToken(), nonce: RAW_NONCE });
    expect(res.status).toBe(200);
    expect(res.body.data.accessToken).toBeTruthy();
  });

  it('refuses a wrong nonce', async () => {
    const res = await apple({
      identityToken: appleToken(),
      nonce: 'another-nonce-0123456789',
    });
    expect(res.status).toBe(401);
    expect(mocks.user.findFirst).not.toHaveBeenCalled();
  });

  it('refuses a token without a nonce', async () => {
    const res = await apple({
      identityToken: appleToken({ nonce: undefined }),
      nonce: RAW_NONCE,
    });
    expect(res.status).toBe(401);
  });

  it('refuses wrong issuer, audience, key or expiry', async () => {
    for (const token of [
      appleToken({ iss: 'https://evil.example' }),
      appleToken({ aud: 'com.other.app' }),
      appleToken({}, other.privateKey),
      appleToken({ iat: now() - 7200, exp: now() - 3600 }),
    ]) {
      const res = await apple({ identityToken: token, nonce: RAW_NONCE });
      expect(res.status).toBe(401);
    }
    expect(mocks.user.findFirst).not.toHaveBeenCalled();
  });

  it('refuses an HS256 token signed with the public key', async () => {
    const forged = jwt.sign(
      {
        iss: 'https://appleid.apple.com',
        aud: APPLE_AUD,
        sub: 'x',
        email: 'v@example.com',
        email_verified: 'true',
        nonce: sha(RAW_NONCE),
      },
      'secret',
      { algorithm: 'HS256', keyid: 'apple-kid', expiresIn: 600 },
    );
    const res = await apple({ identityToken: forged, nonce: RAW_NONCE });
    expect(res.status).toBe(401);
  });
});
