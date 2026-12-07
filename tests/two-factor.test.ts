// P2-SEC-1 (CD-65): staff 2FA. TOTP vectors, enforcement in requirePermission,
// login challenge + verify, recovery code single use, lockout.
import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcrypt';

type Row = Record<string, any>;
const tf: { row: Row | null } = { row: null };

const applyData = (row: Row, data: Row) => {
  for (const [k, v] of Object.entries(data)) {
    if (v && typeof v === 'object' && !(v instanceof Date)) {
      if ('increment' in v) row[k] = (row[k] ?? 0) + v.increment;
      else if ('set' in v) row[k] = v.set;
    } else row[k] = v;
  }
};
const whereOk = (row: Row, where: Row) =>
  Object.entries(where).every(([k, v]) =>
    v && typeof v === 'object' && 'lt' in v ? row[k] < v.lt : row[k] === v,
  );

jest.mock('@app/shared/prisma', () => {
  const m: any = {
    user: { updateMany: jest.fn(), findFirst: jest.fn(), findUnique: jest.fn(), update: jest.fn() },
    staffAccess: { findUnique: jest.fn() },
    auditLog: { create: jest.fn() },
    twoFactor: {
      findUnique: jest.fn(async () => (global as any).__tf.row),
      update: jest.fn(async ({ data }: any) => {
        applyData((global as any).__tf.row, data);
        return { ...(global as any).__tf.row };
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const r = (global as any).__tf.row;
        if (!r || !(global as any).__whereOk(r, where)) return { count: 0 };
        applyData(r, data);
        return { count: 1 };
      }),
      upsert: jest.fn(),
    },
  };
  return { __esModule: true, default: m };
});
(global as any).__tf = tf;
(global as any).__whereOk = whereOk;

jest.mock('@app/modules/settings/settings.service', () => ({
  getSetting: jest.fn(async () => (global as any).__enforced),
}));
(global as any).__enforced = true;

import prisma from '@app/shared/prisma';
import app from '../src/app';
import globalErrorHandler from '../src/app/middleware/globalErrorhandler';
import { requirePermission } from '../src/app/modules/access/access.middleware';
import { TWO_FACTOR_PERMISSIONS } from '../src/app/modules/access/access.constants';
import {
  base32Decode,
  base32Encode,
  decryptSecret,
  encryptSecret,
  generateSecret,
  hashRecoveryCode,
  hotp,
  recoveryCodeMatches,
  totpAt,
  verifyTotp,
} from '../src/app/modules/auth/twofactor.totp';

const db = prisma as any;
const USER_ID = '64b7f0c2a1b2c3d4e5f60731';

describe('TOTP (RFC 6238 SHA1 vectors)', () => {
  const secret = Buffer.from('12345678901234567890');
  const vectors: [number, string][] = [
    [59, '94287082'],
    [1111111109, '07081804'],
    [1111111111, '14050471'],
    [1234567890, '89005924'],
    [2000000000, '69279037'],
    [20000000000, '65353130'],
  ];
  it.each(vectors)('time %i gives %s', (t, expected) => {
    expect(totpAt(secret, t * 1000, 8)).toBe(expected);
  });

  it('matches the RFC 4226 HOTP vector', () => {
    expect(hotp(secret, 0)).toBe('755224');
    expect(hotp(secret, 9)).toBe('520489');
  });

  it('round-trips base32 and encrypts at rest', () => {
    const s = generateSecret();
    expect(base32Encode(base32Decode(s))).toBe(s);
    expect(base32Decode(s)).toHaveLength(20);
    expect(base32Encode(secret)).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    const enc = encryptSecret(s);
    expect(enc).not.toContain(s);
    expect(decryptSecret(enc)).toBe(s);
  });

  it('accepts +-1 step and rejects beyond or wrong format', () => {
    const s = base32Encode(secret);
    const now = 1_700_000_000_000;
    const code = totpAt(secret, now);
    expect(verifyTotp(s, code, now)).not.toBeNull();
    expect(verifyTotp(s, code, now + 30_000)).not.toBeNull();
    expect(verifyTotp(s, code, now + 90_000)).toBeNull();
    expect(verifyTotp(s, '12345', now)).toBeNull();
  });

  it('matches a recovery code only with the right value', () => {
    const h = hashRecoveryCode('ABCDE-FGHJK');
    expect(recoveryCodeMatches('abcde-fghjk', h)).toBe(true);
    expect(recoveryCodeMatches('ABCDE-FGHJL', h)).toBe(false);
  });
});

// ---- enforcement -----------------------------------------------------------

const accessToken = (claims: Record<string, unknown> = {}) =>
  jwt.sign({ userId: USER_ID, role: 'sub_admin', ...claims }, 'test-access-secret');

const staffUser = {
  updatedAt: new Date(), // SEC-FIX-11: a full row seeds the refresh family write
  refreshFamilies: null,
  id: USER_ID,
  role: 'sub_admin',
  accountType: null,
  isDeleted: false,
  status: 'active',
  verification: { status: true },
};

const guarded = (...keys: string[]) => {
  const a = express();
  a.get('/x', requirePermission(...keys), (_req, res) => {
    res.json({ ok: true });
  });
  a.use(globalErrorHandler);
  return a;
};

const setAccess = (profiles: string[]) => {
  db.user.findFirst.mockResolvedValue(staffUser);
  db.staffAccess.findUnique.mockResolvedValue({
    profiles,
    zoneIds: [],
    allZones: true,
    isFounderDeputy: false,
  });
};

describe('requirePermission and 2FA', () => {
  beforeEach(() => {
  (prisma.user as any).updateMany.mockResolvedValue({ count: 1 }); // SEC-FIX-11: refresh family write
    (global as any).__enforced = true;
    tf.row = { userId: USER_ID, enabled: true };
  });

  it('lists money and approval permissions only', () => {
    expect(TWO_FACTOR_PERMISSIONS.has('refunds:prepare')).toBe(true);
    expect(TWO_FACTOR_PERMISSIONS.has('settings.dispatch:approve')).toBe(true);
    expect(TWO_FACTOR_PERMISSIONS.has('risk.freeze:do')).toBe(true);
    expect(TWO_FACTOR_PERMISSIONS.has('jobs.view:view')).toBe(false);
    expect(TWO_FACTOR_PERMISSIONS.has('finance.reports:view')).toBe(false);
  });

  it('refuses a 2FA permission without the mfa claim (403 TWO_FACTOR_REQUIRED)', async () => {
    setAccess(['FAN']);
    const res = await request(guarded('refunds:prepare'))
      .get('/x').set('Accept', 'application/json')
      .set('Authorization', `Bearer ${accessToken()}`);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('TWO_FACTOR_REQUIRED');
  });

  it('allows it with mfa and active 2FA', async () => {
    setAccess(['FAN']);
    const res = await request(guarded('refunds:prepare'))
      .get('/x').set('Accept', 'application/json')
      .set('Authorization', `Bearer ${accessToken({ mfa: true })}`);
    expect(res.status).toBe(200);
  });

  it('refuses an mfa claim after the 2FA was reset', async () => {
    setAccess(['FAN']);
    tf.row = { userId: USER_ID, enabled: false };
    const res = await request(guarded('refunds:prepare'))
      .get('/x').set('Accept', 'application/json')
      .set('Authorization', `Bearer ${accessToken({ mfa: true })}`);
    expect(res.status).toBe(403);
  });

  it('does not touch other permissions or a switched-off setting', async () => {
    setAccess(['DSP']);
    const view = await request(guarded('jobs.view:view'))
      .get('/x').set('Accept', 'application/json')
      .set('Authorization', `Bearer ${accessToken()}`);
    expect(view.status).toBe(200);
    setAccess(['FAN']);
    (global as any).__enforced = false;
    const off = await request(guarded('refunds:prepare'))
      .get('/x').set('Accept', 'application/json')
      .set('Authorization', `Bearer ${accessToken()}`);
    expect(off.status).toBe(200);
  });

  it('counts a legacy admin as Founder', async () => {
    db.user.findFirst.mockResolvedValue({ ...staffUser, role: 'admin' });
    db.staffAccess.findUnique.mockResolvedValue(null);
    const res = await request(guarded('refunds:approve_over_threshold'))
      .get('/x').set('Accept', 'application/json')
      .set('Authorization', `Bearer ${accessToken({ role: 'admin' })}`);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('TWO_FACTOR_REQUIRED');
  });
});

// ---- login challenge -------------------------------------------------------

describe('staff login with 2FA', () => {
  let hash = '';
  const secret = generateSecret();
  const recovery = 'ABCDE-FGHJK';
  beforeAll(async () => {
    hash = await bcrypt.hash('secret-pass', 4);
  });
  beforeEach(() => {
  (prisma.user as any).updateMany.mockResolvedValue({ count: 1 }); // SEC-FIX-11: refresh family write
    db.user.findFirst.mockResolvedValue({
      ...staffUser,
      email: 'staff@example.com',
      password: hash,
      riderVerified: true,
    });
    db.user.update.mockResolvedValue({});
    db.auditLog.create.mockClear();
    tf.row = {
      userId: USER_ID,
      enabled: true,
      secretEnc: encryptSecret(secret),
      pendingSecretEnc: null,
      recoveryCodes: [hashRecoveryCode(recovery), hashRecoveryCode('KKKKK-LLLLL')],
      recoveryVersion: 1,
      lastUsedStep: 0,
      failedAttempts: 0,
      lockedUntil: null,
      challengeJti: null,
    };
  });

  const login = async () =>
    request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'staff@example.com', password: 'secret-pass' });

  const currentCode = () => totpAt(base32Decode(secret), Date.now());

  it('returns a challenge and no tokens, then tokens with mfa after verify', async () => {
    const res = await login();
    expect(res.status).toBe(200);
    expect(res.body.data.twoFactorRequired).toBe(true);
    expect(res.body.data.accessToken).toBeUndefined();
    expect(res.headers['set-cookie']).toBeUndefined();

    const ok = await request(app)
      .post('/api/v1/auth/2fa/verify')
      .send({ challengeToken: res.body.data.challengeToken, code: currentCode() });
    expect(ok.status).toBe(200);
    const claims = jwt.decode(ok.body.data.accessToken) as Record<string, unknown>;
    expect(claims.mfa).toBe(true);
    expect((jwt.decode(ok.body.data.refreshToken) as Record<string, unknown>).mfa).toBe(true);
    expect(ok.body.data.user.password).toBeUndefined();

    // the challenge works once
    const again = await request(app)
      .post('/api/v1/auth/2fa/verify')
      .send({ challengeToken: res.body.data.challengeToken, code: currentCode() });
    expect(again.status).toBe(401);
  });

  it('accepts a recovery code once only', async () => {
    const first = (await login()).body.data.challengeToken;
    const ok = await request(app)
      .post('/api/v1/auth/2fa/verify')
      .send({ challengeToken: first, recoveryCode: recovery });
    expect(ok.status).toBe(200);
    expect(tf.row?.recoveryCodes).toHaveLength(1);

    const second = (await login()).body.data.challengeToken;
    const reused = await request(app)
      .post('/api/v1/auth/2fa/verify')
      .send({ challengeToken: second, recoveryCode: recovery });
    expect(reused.status).toBe(401);
    expect(reused.body.code).toBe('TWO_FACTOR_INVALID');
  });

  it('locks after five wrong codes and audits the lockout', async () => {
    const challengeToken = (await login()).body.data.challengeToken;
    for (let i = 0; i < 5; i++) {
      const res = await request(app)
        .post('/api/v1/auth/2fa/verify')
        .send({ challengeToken, code: '000000' });
      expect(res.status).toBe(401);
    }
    const audited = db.auditLog.create.mock.calls.map((c: any) => c[0].data.action);
    expect(audited).toContain('auth.2fa_locked');
    // even the right code is refused now, and the challenge is dead
    const late = await request(app)
      .post('/api/v1/auth/2fa/verify')
      .send({ challengeToken, code: currentCode() });
    expect(late.status).toBe(401);
    expect(tf.row?.lockedUntil).toBeInstanceOf(Date);
  });

  it('rejects a forged challenge token', async () => {
    const forged = jwt.sign({ userId: USER_ID, purpose: '2fa', jti: 'x' }, 'wrong');
    const res = await request(app)
      .post('/api/v1/auth/2fa/verify')
      .send({ challengeToken: forged + 'aaaaaaaaaaaaaaaa', code: currentCode() });
    expect(res.status).toBe(401);
  });
});
