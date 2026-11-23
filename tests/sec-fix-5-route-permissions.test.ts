// SEC-FIX-5: legacy role-list staff routes now also need a permission.
// One route per module: riderVerification, support chats (messages), users.
import request from 'supertest';
import jwt from 'jsonwebtoken';

jest.mock('@app/shared/prisma', () => ({
  __esModule: true,
  default: {
    user: {
      findFirst: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
    },
    staffAccess: { findUnique: jest.fn() },
    systemSetting: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
    },
  },
}));

import prisma from '@app/shared/prisma';
import app from '../src/app';

const db = prisma as unknown as {
  user: { findFirst: jest.Mock };
  staffAccess: { findUnique: jest.Mock };
};

const ACTOR = '64b7f0c2a1b2c3d4e5f60718';
const OTHER = '64b7f0c2a1b2c3d4e5f60719';

function signIn(role: string, profiles: string[]) {
  db.user.findFirst.mockImplementation(({ where }: { where: { id: string } }) =>
    where.id === ACTOR
      ? { id: ACTOR, role, status: 'active', isDeleted: false, verification: { status: true } }
      : null,
  );
  db.staffAccess.findUnique.mockResolvedValue(
    profiles.length
      ? { profiles, zoneIds: [], allZones: true, isFounderDeputy: false }
      : null,
  );
  return `Bearer ${jwt.sign({ userId: ACTOR, role }, process.env.JWT_ACCESS_SECRET!)}`;
}

const DENIED = 'You do not have permission for this';

// riderVerification keeps auth(super_admin, admin) in front (SEC-FIX-5 brief), so its
// profile holders sign in as role 'admin' here; sub_admin gets 401 from that role list.
type Call = { role: string; name: string; method: 'get' | 'patch'; url: string; allowed: string; denied: string };

const calls: Call[] = [
  // riders.view:view (OPM yes, DSP no)
  { role: 'admin', name: 'riderVerification list', method: 'get', url: '/api/v1/rider-verification', allowed: 'OPM', denied: 'DSP' },
  // riders.onboard:do (OPM yes, FAN no)
  { role: 'admin', name: 'riderVerification reject', method: 'patch', url: `/api/v1/rider-verification/${OTHER}/reject`, allowed: 'OPM', denied: 'FAN' },
  // support.cases:view (CSA yes, DSP no)
  { role: 'sub_admin', name: 'support admin chats', method: 'get', url: '/api/v1/messages/support/admin/chats', allowed: 'CSA', denied: 'DSP' },
  // admin.staff:do (SYS yes, CSA no)
  { role: 'sub_admin', name: 'users toggle-status', method: 'patch', url: `/api/v1/users/${OTHER}/toggle-status`, allowed: 'SYS', denied: 'CSA' },
];

beforeEach(() => jest.clearAllMocks());

describe('legacy admin (no StaffAccess row) vs restricted admin', () => {
  const approve = `/api/v1/rider-verification/${OTHER}/approve`;
  const block = `/api/v1/users/${OTHER}/toggle-status`;

  it('legacy admin without a row keeps access', async () => {
    const auth = signIn('admin', []);
    for (const [url] of [[approve], [block]]) {
      const res = await request(app).patch(url).set('Authorization', auth);
      expect(res.body.message).not.toBe(DENIED);
      expect([401, 403]).not.toContain(res.status);
    }
  });

  it('admin with a restricted row (CSA) gets 403 on rider approve and user block', async () => {
    for (const url of [approve, block]) {
      const res = await request(app).patch(url).set('Authorization', signIn('admin', ['CSA']));
      expect(res.status).toBe(403);
      expect(res.body.message).toBe(DENIED);
    }
  });

  it('admin with the right profile passes', async () => {
    let res = await request(app).patch(approve).set('Authorization', signIn('admin', ['OPM']));
    expect([401, 403]).not.toContain(res.status);
    res = await request(app).patch(block).set('Authorization', signIn('admin', ['SYS']));
    expect([401, 403]).not.toContain(res.status);
  });
});

describe.each(calls)('$name', ({ role, method, url, allowed, denied }) => {
  it(`403 for a staff user without the permission (${denied})`, async () => {
    const res = await request(app)[method](url).set('Authorization', signIn(role, [denied]));
    expect(res.status).toBe(403);
    expect(res.body.message).toBe(DENIED);
  });

  it(`passes the permission check with the right profile (${allowed})`, async () => {
    const res = await request(app)[method](url).set('Authorization', signIn(role, [allowed]));
    expect(res.body.message).not.toBe(DENIED);
    expect([401, 403]).not.toContain(res.status);
  });

  it('super_admin passes', async () => {
    const res = await request(app)[method](url).set('Authorization', signIn('super_admin', []));
    expect(res.body.message).not.toBe(DENIED);
    expect([401, 403]).not.toContain(res.status);
  });
});
