// P2-CX-2 (CD-85): every staff response has customer and rider phones masked;
// customers and riders see their own data and in-job contact unchanged; the new
// reveal endpoints need a reason, the reveal permission and write an audit row.
jest.mock('@app/shared/prisma', () => {
  const m = () => ({ findFirst: jest.fn(), findMany: jest.fn(async () => []), count: jest.fn(async () => 0) });
  const db: any = { user: m(), booking: m(), supportCase: m(), riskAlert: m(), auditLog: m() };
  return { __esModule: true, default: db };
});
jest.mock('@app/modules/audit/audit.service', () => ({ audit: { record: jest.fn() } }));
jest.mock('@app/modules/settings/settings.service', () => ({ getSetting: jest.fn(async () => 20) }));
jest.mock('@app/modules/ledger/ledger.service', () => ({ getBalances: jest.fn(), riderWalletSummary: jest.fn() }));
jest.mock('@app/modules/dispatch/dispatch.service', () => ({ getRiderState: jest.fn() }));

import express from 'express';
import request from 'supertest';
import prisma from '@app/shared/prisma';
import { audit } from '@app/modules/audit/audit.service';
import maskStaffPhones, { isPhoneMaskExempt, maskPhonesDeep } from '@app/middleware/maskStaffPhones';
import { person360Services } from '@app/modules/person360/person360.service';

const db = prisma as any;
const FULL = '0241234567';
const MASKED = '******4567';

// A record shaped like the legacy admin responses (nested user/rider objects).
const payload = () => ({
  success: true,
  data: {
    id: 'b1',
    phoneVerified: true,
    channel: 'phone',
    createdAt: new Date('2026-11-19T10:00:00Z'),
    user: { id: 'c1', name: 'Ama', phoneNumber: FULL },
    rider: { id: 'r1', phoneNumber: '0559876543' },
    list: [{ contactPhoneNumber: FULL }, { requesterPhone: FULL }, { phone: FULL }],
    note: FULL,
  },
});

const appFor = (role: string | null) => {
  const app = express();
  app.use(express.json());
  app.use('/api/v1', maskStaffPhones);
  app.use('/api/v1', (req, _res, next) => {
    if (role) (req as any).user = { userId: 'u1', role };
    next();
  });
  app.all(/.*/, (_req, res) => {
    res.status(200).json(payload());
  });
  return app;
};

// The admin endpoints that returned full numbers before P2-CX-2.
const STAFF_PATHS = [
  '/api/v1/users',
  '/api/v1/users/64b000000000000000000001',
  '/api/v1/rider-verification',
  '/api/v1/rider-verification/64b000000000000000000001',
  '/api/v1/dispatch/jobs',
  '/api/v1/disposal-trips/flags',
  '/api/v1/realtime-monitor/riders',
  '/api/v1/messages/chat/64b000000000000000000001',
  '/api/v1/emergency-support',
  '/api/v1/dashboard/recent-users',
  '/api/v1/payments',
  '/api/v1/ratings',
  '/api/v1/rewards/redemptions',
  '/api/v1/special-access',
  '/api/v1/zones/64b000000000000000000001',
  '/api/v1/ledger/withdrawals',
];

describe('maskPhonesDeep', () => {
  it('masks every phone-named string, nested and in arrays, and leaves the rest', () => {
    const out: any = maskPhonesDeep(payload());
    expect(out.data.user.phoneNumber).toBe(MASKED);
    expect(out.data.rider.phoneNumber).toBe('******6543');
    expect(out.data.list.map((x: any) => Object.values(x)[0])).toEqual([MASKED, MASKED, MASKED]);
    expect(out.data.phoneVerified).toBe(true);
    expect(out.data.channel).toBe('phone');
    expect(out.data.note).toBe(FULL); // not a phone-named field
    expect(out.data.createdAt).toBeInstanceOf(Date);
  });
  it('is idempotent on an already masked number', () => {
    expect((maskPhonesDeep({ phone: MASKED }) as any).phone).toBe(MASKED);
  });
});

describe('exempt paths', () => {
  it('own profile, sign-in, reveal and content pages are exempt; admin lists are not', () => {
    expect(isPhoneMaskExempt('/api/v1/users/my-profile')).toBe(true);
    expect(isPhoneMaskExempt('/api/v1/auth/login')).toBe(true);
    expect(isPhoneMaskExempt('/api/v1/users/abc/reveal-phone')).toBe(true);
    expect(isPhoneMaskExempt('/api/v1/content-pages?x=1')).toBe(true);
    expect(isPhoneMaskExempt('/api/v1/users')).toBe(false);
    expect(isPhoneMaskExempt('/api/v1/users/abc')).toBe(false);
  });
});

describe('staff responses', () => {
  it.each(['admin', 'sub_admin', 'super_admin'])('%s gets masked phones on every admin endpoint', async (role) => {
    const app = appFor(role);
    for (const path of STAFF_PATHS) {
      const res = await request(app).get(path);
      expect(res.body.data.user.phoneNumber).toBe(MASKED);
      expect(res.body.data.list[0].contactPhoneNumber).toBe(MASKED);
      expect(JSON.stringify({ ...res.body.data, note: null })).not.toContain(FULL.slice(0, 6));
    }
  });
  it('staff own profile and a reveal response are not masked', async () => {
    const app = appFor('admin');
    expect((await request(app).get('/api/v1/users/my-profile')).body.data.user.phoneNumber).toBe(FULL);
    expect((await request(app).post('/api/v1/users/x/reveal-phone')).body.data.user.phoneNumber).toBe(FULL);
  });
});

describe('customer and rider responses are unchanged', () => {
  it.each(['user', 'institute', 'rider'])('%s sees full numbers (own profile, active job contact)', async (role) => {
    const app = appFor(role);
    for (const path of ['/api/v1/users/my-profile', '/api/v1/bookings/b1', '/api/v1/messages/chat/b1']) {
      const res = await request(app).get(path);
      expect(res.body.data.user.phoneNumber).toBe(FULL);
      expect(res.body.data.rider.phoneNumber).toBe('0559876543');
    }
  });
  it('anonymous responses are unchanged', async () => {
    const res = await request(appFor(null)).get('/api/v1/contents');
    expect(res.body.data.user.phoneNumber).toBe(FULL);
  });
});

const acc = (perms: string[], zoneIds: string[] | null = null): any => ({
  userId: 'staff1', role: 'sub_admin', profiles: ['CSA'], permissions: new Set(perms), zoneIds,
});
const ctx = (perms = ['support.cases:do'], zoneIds: string[] | null = null) => ({ access: acc(perms, zoneIds), ip: '1.1.1.1' });

describe('reveal endpoints (users, rider verification, bookings)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    db.auditLog.count.mockResolvedValue(0);
    db.user.findFirst.mockResolvedValue({ id: 'c1', zoneId: 'z1', phoneNumber: FULL, role: 'user' });
    db.booking.findFirst.mockResolvedValue({ id: 'b1', userId: 'c1', riderId: null });
  });

  it('needs a reason', async () => {
    await expect(person360Services.revealUserPhone('c1', 'no', ctx(), { via: 'user' })).rejects.toMatchObject({
      code: 'REVEAL_REASON_REQUIRED',
    });
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('needs the reveal permission', async () => {
    await expect(
      person360Services.revealUserPhone('c1', 'customer verification call', ctx(['jobs.view:view']), { via: 'user' }),
    ).rejects.toMatchObject({ code: 'REVEAL_FORBIDDEN' });
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('users list reveal returns the number and writes the audit row first', async () => {
    const r = await person360Services.revealUserPhone('c1', 'customer verification call', ctx(), { via: 'user' });
    expect(r.phone).toBe(FULL);
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'contact.phone_reveal',
        actorId: 'staff1',
        entityType: 'user',
        entityId: 'c1',
        reason: 'customer verification call',
        after: { via: 'user', caseId: null, bookingId: null },
      }),
    );
    expect(JSON.stringify((audit.record as jest.Mock).mock.calls)).not.toContain(FULL);
  });

  it('only customers and riders; rider verification only riders', async () => {
    await person360Services.revealUserPhone('r1', 'calling applicant', ctx(), { via: 'rider_verification', riderOnly: true });
    expect(db.user.findFirst.mock.calls[0][0].where.role).toBe('rider');
    await person360Services.revealUserPhone('c1', 'calling customer', ctx(), { via: 'user' });
    expect(db.user.findFirst.mock.calls[1][0].where.role).toEqual({ in: ['user', 'institute', 'rider'] });
  });

  it('respects zone reach', async () => {
    await expect(
      person360Services.revealUserPhone('c1', 'calling customer', ctx(['support.cases:do'], ['z9']), { via: 'user' }),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('rate limited per staff user', async () => {
    db.auditLog.count.mockResolvedValue(20);
    await expect(
      person360Services.revealUserPhone('c1', 'calling customer', ctx(), { via: 'user' }),
    ).rejects.toMatchObject({ code: 'REVEAL_LIMIT' });
  });

  it('booking reveal picks the party and records the job', async () => {
    const r = await person360Services.revealBookingPhone('b1', 'customer', 'pickup address check', ctx());
    expect(r.phone).toBe(FULL);
    expect(db.user.findFirst.mock.calls[0][0].where.id).toBe('c1');
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ after: { via: 'booking', caseId: null, bookingId: 'b1' } }),
    );
  });

  it('booking reveal of a missing rider is 404 and not audited', async () => {
    await expect(
      person360Services.revealBookingPhone('b1', 'rider', 'pickup address check', ctx()),
    ).rejects.toMatchObject({ statusCode: 404 });
    expect(audit.record).not.toHaveBeenCalled();
  });
});
