// SEC-FIX-11: refresh-token rotation with reuse detection. Each sign-in starts
// a family; a refresh swaps the token; an old token of a live family deletes
// the family; a legacy token (no fam) is accepted once and rotated into one.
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
    twoFactor: { findUnique: jest.fn() },
  },
}));

import prisma from '@app/shared/prisma';
import app from '../src/app';
import { sessionVersionOf } from '@app/modules/auth/user.utils';

const USER_ID = '64b7f0c2a1b2c3d4e5f60811';
const db = prisma.user as unknown as Record<string, jest.Mock>;

let hash = '';
let families: unknown = null;
let updatedAt = new Date(1_700_000_000_000);

const row = () => ({
  id: USER_ID,
  name: 'Ama',
  email: 'ama@example.com',
  role: 'user',
  status: 'active',
  isDeleted: false,
  riderVerified: false,
  verification: { status: true },
  password: hash,
  updatedAt,
  refreshFamilies: families,
});

const stored = () => (Array.isArray(families) ? families : []) as {
  fam: string;
  jti: string;
}[];

beforeAll(async () => {
  hash = await bcrypt.hash('secret-pass', 4);
});

beforeEach(() => {
  jest.resetAllMocks();
  families = null;
  updatedAt = new Date(1_700_000_000_000);
  db.findFirst.mockImplementation(async () => row());
  // The yield lets two parallel requests read the same row.
  db.findUnique.mockImplementation(async () => {
    const snapshot = row();
    await new Promise((r) => setImmediate(r));
    return snapshot;
  });
  db.update.mockImplementation(async ({ data }: { data: { refreshFamilies?: unknown } }) => {
    if (data.refreshFamilies) families = data.refreshFamilies;
    return row();
  });
  // Conditional write: lands only if the row was not touched since the read.
  db.updateMany.mockImplementation(
    async ({ where, data }: { where: { updatedAt?: Date }; data: { refreshFamilies: unknown } }) => {
      if (where.updatedAt && where.updatedAt.getTime() !== updatedAt.getTime()) {
        return { count: 0 };
      }
      families = data.refreshFamilies;
      updatedAt = new Date(updatedAt.getTime() + 1);
      return { count: 1 };
    },
  );
  (prisma.twoFactor.findUnique as unknown as jest.Mock).mockResolvedValue(null);
});

const login = () =>
  request(app)
    .post('/api/v1/auth/login')
    .send({ email: 'ama@example.com', password: 'secret-pass' });
const refresh = (token: string) =>
  request(app).post('/api/v1/auth/refresh-token').send({ refreshToken: token });
// Starts a family without /auth/login (the login rate limiter would stop a long
// test): a legacy token is rotated into a new family.
const newSession = async () => {
  const legacy = jwt.sign(
    { userId: USER_ID, role: 'user', sv: sessionVersionOf(hash) },
    process.env.JWT_REFRESH_SECRET!,
  );
  const res = await refresh(legacy);
  const accessToken = jwt.sign(
    { userId: USER_ID, role: 'user', sv: sessionVersionOf(hash) },
    process.env.JWT_ACCESS_SECRET!,
    { expiresIn: '5m' },
  );
  return { ...res.body.data, accessToken } as {
    accessToken: string;
    refreshToken: string;
  };
};
// Moves every rotation past the 30 s multi-tab grace.
const ageRotations = () =>
  (families as { rotatedAt?: number }[]).forEach((f) => {
    if (f.rotatedAt) f.rotatedAt = Date.now() - 31_000;
  });
const claimsOf = (token: string) => jwt.decode(token) as jwt.JwtPayload;

describe('refresh-token rotation (SEC-FIX-11)', () => {
  it('the previous token within 30 s gets an access token only; the family survives', async () => {
    const t1 = (await newSession()).refreshToken;
    const t2 = (await refresh(t1)).body.data.refreshToken as string;
    const before = JSON.stringify(families);
    const res = await refresh(t1); // second tab, same old cookie
    expect(res.status).toBe(200);
    expect(Object.keys(res.body.data)).toEqual(['accessToken']);
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(JSON.stringify(families)).toBe(before); // no rotation, no change
    expect((await refresh(t2)).status).toBe(200); // the current token still works
  });

  it('the previous token after 30 s revokes the family', async () => {
    const t1 = (await newSession()).refreshToken;
    const t2 = (await refresh(t1)).body.data.refreshToken as string;
    (families as { rotatedAt: number }[])[0].rotatedAt = Date.now() - 31_000;
    const res = await refresh(t1);
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('SESSION_REVOKED');
    expect(stored()).toHaveLength(0);
    expect((await refresh(t2)).status).toBe(401);
  });

  it('a token older than the previous one revokes the family even within 30 s', async () => {
    const t1 = (await newSession()).refreshToken;
    const t2 = (await refresh(t1)).body.data.refreshToken as string;
    await refresh(t2); // t1 is now two rotations old
    expect((await refresh(t1)).status).toBe(401);
    expect(stored()).toHaveLength(0);
  });

  it('login starts a family; refresh returns a new refresh token of the same family', async () => {
    const first = await login();
    expect(first.status).toBe(200);
    const t1 = first.body.data.refreshToken as string;
    expect(stored()).toHaveLength(1);
    expect(stored()[0]).toMatchObject({ fam: claimsOf(t1).fam, jti: claimsOf(t1).jti });
    expect(JSON.stringify(first.body)).not.toContain('refreshFamilies');

    const res = await refresh(t1);
    expect(res.status).toBe(200);
    const t2 = res.body.data.refreshToken as string;
    expect(typeof res.body.data.accessToken).toBe('string');
    expect(t2).not.toBe(t1);
    expect(claimsOf(t2).fam).toBe(claimsOf(t1).fam);
    expect(claimsOf(t2).jti).not.toBe(claimsOf(t1).jti);
    expect(stored()).toEqual([
      expect.objectContaining({ fam: claimsOf(t2).fam, jti: claimsOf(t2).jti }),
    ]);
    // the cookies carry the new token for the dashboard
    expect(res.headers['set-cookie']?.join(';')).toContain(`refreshToken=${t2}`);
    // the new token keeps rotating
    expect((await refresh(t2)).status).toBe(200);
  });

  it('reusing an old token ends the family: 401, and the newest token is refused too', async () => {
    const t1 = (await newSession()).refreshToken;
    const t2 = (await refresh(t1)).body.data.refreshToken as string;

    ageRotations();
    const reuse = await refresh(t1);
    expect(reuse.status).toBe(401);
    expect(reuse.body.code).toBe('SESSION_REVOKED');
    expect(stored()).toHaveLength(0);

    const after = await refresh(t2);
    expect(after.status).toBe(401);
    expect(JSON.stringify(after.body)).not.toContain('accessToken');
  });

  it('a reused token only ends its own device; other families stay', async () => {
    const a1 = (await newSession()).refreshToken;
    const b1 = (await newSession()).refreshToken;
    expect(stored()).toHaveLength(2);
    await refresh(a1);
    ageRotations();
    expect((await refresh(a1)).status).toBe(401); // reuse on device A
    expect(stored()).toHaveLength(1);
    expect((await refresh(b1)).status).toBe(200); // device B is unaffected
  });

  it('SEC-FIX-12: the family read opts back in to the globally omitted field', async () => {
    await newSession();
    expect(db.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ omit: { refreshFamilies: false } }),
    );
  });

  it('a token of an unknown family is refused', async () => {
    const t1 = (await newSession()).refreshToken;
    families = [];
    expect((await refresh(t1)).status).toBe(401);
  });

  it('a legacy token (no fam) works and is rotated into a new family', async () => {
    const legacy = jwt.sign(
      { userId: USER_ID, role: 'user', sv: sessionVersionOf(hash) },
      process.env.JWT_REFRESH_SECRET!,
    );
    const res = await refresh(legacy);
    expect(res.status).toBe(200);
    const next = res.body.data.refreshToken as string;
    expect(typeof claimsOf(next).fam).toBe('string');
    expect(stored()).toHaveLength(1);
    expect((await refresh(next)).status).toBe(200);
    // a legacy token with a stale sv is still refused
    const stale = jwt.sign(
      { userId: USER_ID, role: 'user', sv: 'old' },
      process.env.JWT_REFRESH_SECRET!,
    );
    expect((await refresh(stale)).status).toBe(401);
  });

  it('two refreshes with the same token cannot both win', async () => {
    const t1 = (await newSession()).refreshToken;
    const [a, b] = await Promise.all([refresh(t1), refresh(t1)]);
    // Only one rotates; the other lands in the 30 s multi-tab grace.
    expect([a.status, b.status]).toEqual([200, 200]);
    const rotated = [a, b].filter((r) => r.body.data.refreshToken);
    expect(rotated).toHaveLength(1);
    expect(stored()).toHaveLength(1);
    expect(stored()[0].jti).toBe(claimsOf(rotated[0].body.data.refreshToken).jti);
  });

  it('logout ends the family of the presented refresh token', async () => {
    const session = await newSession();
    const out = await request(app)
      .post('/api/v1/auth/logout')
      .set('Authorization', `Bearer ${session.accessToken}`)
      .send({ refreshToken: session.refreshToken });
    expect(out.status).toBe(200);
    expect(stored()).toHaveLength(0);
    expect((await refresh(session.refreshToken)).status).toBe(401);
  });

  it('logout with another user\'s refresh token removes nothing', async () => {
    const session = await newSession();
    const foreign = jwt.sign(
      { userId: '64b7f0c2a1b2c3d4e5f60899', role: 'user', sv: 'x', fam: 'f', jti: 'j' },
      process.env.JWT_REFRESH_SECRET!,
    );
    await request(app)
      .post('/api/v1/auth/logout')
      .set('Authorization', `Bearer ${session.accessToken}`)
      .send({ refreshToken: foreign });
    expect(stored()).toHaveLength(1);
  });

  it('keeps at most 10 families (oldest dropped)', async () => {
    const first = (await newSession()).refreshToken;
    for (let i = 0; i < 10; i++) await newSession();
    expect(stored()).toHaveLength(10);
    expect((await refresh(first)).status).toBe(401); // its family was dropped
  });

  it('password change clears every family and starts one for this device', async () => {
    const old = await newSession();
    await newSession();
    const res = await request(app)
      .patch('/api/v1/auth/change-password')
      .set('Authorization', `Bearer ${old.accessToken}`)
      .send({
        oldPassword: 'secret-pass',
        newPassword: 'new-pass-123',
        confirmPassword: 'new-pass-123',
      });
    expect(res.status).toBe(200);
    expect(db.update.mock.calls[0][0].data.refreshFamilies).toEqual([]);
    expect(stored()).toHaveLength(1);
    expect(stored()[0].fam).toBe(claimsOf(res.body.data.refreshToken).fam);
  });
});

// Dashboard reload: the browser holds only the cookie of the login response.
describe('login, then refresh with the issued cookie', () => {
  const cookiePair = (res: request.Response) => {
    const cookies = ([] as string[]).concat(res.headers['set-cookie'] || []);
    expect(cookies).toHaveLength(1);
    expect(cookies[0]).toMatch(/^borla_refreshToken=/);
    expect(cookies[0]).toMatch(/HttpOnly/i);
    return cookies[0].split(';')[0];
  };
  const refreshWith = (cookie: string) =>
    request(app)
      .post('/api/v1/auth/refresh-token')
      .set('Origin', 'http://localhost:5071')
      .set('Cookie', cookie);

  it('renews with the login cookie alone, and again with the rotated cookie', async () => {
    const signedIn = await login();
    expect(signedIn.status).toBe(200);
    const first = await refreshWith(cookiePair(signedIn));
    expect(first.status).toBe(200);
    expect(typeof first.body.data.accessToken).toBe('string');
    ageRotations();
    const second = await refreshWith(cookiePair(first));
    expect(second.status).toBe(200);
  });

  it("is not shadowed by another app's refreshToken cookie on the same host", async () => {
    const signedIn = await login();
    // What Chrome sent on localhost: a foreign cookie with the generic name
    // (signed with another secret) ahead of ours.
    const foreign = jwt.sign({ userId: 'someone-else' }, 'another-apps-secret');
    const res = await refreshWith(
      `refreshToken=${foreign}; other=1; ${cookiePair(signedIn)}; token=${foreign}`,
    );
    expect(res.status).toBe(200);
    expect(claimsOf(res.body.data.accessToken).userId).toBe(USER_ID);
  });

  it('the foreign cookie alone is refused', async () => {
    const foreign = jwt.sign({ userId: USER_ID }, 'another-apps-secret');
    const res = await refreshWith(`refreshToken=${foreign}`);
    expect(res.status).toBe(401);
  });
});
