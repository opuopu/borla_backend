// SEC-FIX-4: staff access hardening.
// (a) security.* settings go through maker-checker + 2FA,
// (b) /special-access needs admin.staff:do + a 2FA session,
// (c) staff 2FA reset needs a reason and, for privileged targets, an approval,
// (d) FAN counts as a privileged profile.
import request from 'supertest';
import jwt from 'jsonwebtoken';

jest.mock('@app/shared/prisma', () => ({
  __esModule: true,
  default: {
    user: { findFirst: jest.fn(), findMany: jest.fn(), count: jest.fn() },
    staffAccess: { findUnique: jest.fn(), upsert: jest.fn() },
    approvalRequest: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      updateMany: jest.fn(),
      create: jest.fn(),
    },
    auditLog: { create: jest.fn() },
    booking: { findMany: jest.fn() },
    zone: { findFirst: jest.fn() },
    systemSetting: {
      findMany: jest.fn(),
      findFirst: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    },
  },
}));

jest.mock('@app/modules/auth/twofactor.service', () => {
  const actual = jest.requireActual('@app/modules/auth/twofactor.service');
  return {
    ...actual,
    twoFactorServices: {
      ...actual.twoFactorServices,
      isEnabled: jest.fn().mockResolvedValue(true),
      reset: jest.fn().mockResolvedValue({ enabled: false }),
    },
  };
});

import prisma from '@app/shared/prisma';
import { twoFactorServices } from '@app/modules/auth/twofactor.service';
import { clearSettingsCache } from '@app/modules/settings/settings.service';
import { accessServices } from '@app/modules/access/access.service';
import { PRIVILEGED_PROFILES } from '@app/modules/access/access.constants';
import { assertCanApprove } from '@app/modules/approvals/approval.service';
import { getApprovalExecutor } from '@app/modules/approvals/approval.registry';
import app from '../src/app';

const db = prisma as unknown as {
  user: Record<'findFirst' | 'findMany' | 'count', jest.Mock>;
  staffAccess: Record<'findUnique' | 'upsert', jest.Mock>;
  approvalRequest: Record<'findUnique' | 'findFirst' | 'updateMany' | 'create', jest.Mock>;
  zone: { findFirst: jest.Mock };
  systemSetting: Record<'findMany' | 'findFirst' | 'create', jest.Mock>;
};
const tf = twoFactorServices as unknown as { reset: jest.Mock };

const ACTOR = '64b7f0c2a1b2c3d4e5f60718';
const TARGET = '64b7f0c2a1b2c3d4e5f60719';
const FOUNDER = '64b7f0c2a1b2c3d4e5f60720';

type StaffSpec = { role: string; profiles: string[] };
let people: Record<string, StaffSpec>;

// Signs in `ACTOR` with the given profile; `TARGET` holds `targetProfiles`.
function setup(actor: StaffSpec, targetProfiles: string[] = ['DSP'], mfa = true) {
  people = {
    [ACTOR]: actor,
    [TARGET]: { role: 'sub_admin', profiles: targetProfiles },
    [FOUNDER]: { role: 'sub_admin', profiles: ['FND'] },
  };
  db.user.findFirst.mockImplementation(({ where }: { where: { id: string } }) => {
    const p = people[where.id];
    return p
      ? { id: where.id, role: p.role, status: 'active', isDeleted: false, verification: { status: true } }
      : null;
  });
  db.staffAccess.findUnique.mockImplementation(({ where }: { where: { userId: string } }) => {
    const p = people[where.userId];
    return p && p.profiles.length
      ? { profiles: p.profiles, zoneIds: [], allZones: true, isFounderDeputy: false }
      : null;
  });
  return `Bearer ${jwt.sign(
    { userId: ACTOR, role: actor.role, mfa },
    process.env.JWT_ACCESS_SECRET!,
  )}`;
}

const sys = (): StaffSpec => ({ role: 'sub_admin', profiles: ['SYS'] });

beforeEach(() => {
  jest.clearAllMocks();
  clearSettingsCache();
  db.approvalRequest.findUnique.mockResolvedValue(null);
  db.approvalRequest.findFirst.mockResolvedValue(null);
  db.approvalRequest.create.mockImplementation(({ data }) => ({ id: 'req1', ...data }));
  db.approvalRequest.updateMany.mockResolvedValue({ count: 1 });
  db.zone.findFirst.mockResolvedValue({ id: 'z' });
  db.systemSetting.findMany.mockResolvedValue([]);
  db.systemSetting.findFirst.mockResolvedValue(null);
  db.systemSetting.create.mockImplementation(({ data }) => ({ id: 'new', ...data }));
  db.user.findMany.mockResolvedValue([]);
  db.user.count.mockResolvedValue(0);
  db.staffAccess.upsert.mockImplementation(({ create }) => create);
  tf.reset.mockResolvedValue({ enabled: false });
});

describe('(a) security.* settings', () => {
  const key = 'security.staffTwoFactorEnforced';
  const body = { value: false, reason: 'Emergency: lost all devices', idempotencyKey: 'idem-sec-0001' };

  it('SYS can no longer publish it directly (409 APPROVAL_REQUIRED)', async () => {
    const res = await request(app)
      .post(`/api/v1/settings/${key}`)
      .set('Authorization', setup(sys()))
      .send({ value: false, reason: 'Emergency: lost all devices' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('APPROVAL_REQUIRED');
    expect(db.systemSetting.create).not.toHaveBeenCalled();
  });

  it('a Finance Analyst cannot propose it', async () => {
    const res = await request(app)
      .post(`/api/v1/settings/${key}/propose`)
      .set('Authorization', setup({ role: 'sub_admin', profiles: ['FAN'] }))
      .send(body);
    expect(res.status).toBe(403);
    expect(db.approvalRequest.create).not.toHaveBeenCalled();
  });

  it('SYS needs a 2FA session to propose it', async () => {
    const res = await request(app)
      .post(`/api/v1/settings/${key}/propose`)
      .set('Authorization', setup(sys(), ['DSP'], false))
      .send(body);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('TWO_FACTOR_REQUIRED');
    expect(db.approvalRequest.create).not.toHaveBeenCalled();
  });

  it('SYS with 2FA proposes it: a settings.security request, nothing published', async () => {
    const res = await request(app)
      .post(`/api/v1/settings/${key}/propose`)
      .set('Authorization', setup(sys()))
      .send(body);
    expect(res.status).toBe(201);
    expect(db.approvalRequest.create.mock.calls[0][0].data).toMatchObject({
      type: 'settings.security',
      makerId: ACTOR,
      entityId: key,
    });
    expect(db.systemSetting.create).not.toHaveBeenCalled();
  });

  it('only the Founder approves it; the maker cannot approve their own request', () => {
    const request_ = { type: 'settings.security', makerId: ACTOR, payload: { key } };
    const access = (id: string, profiles: string[]) =>
      accessServices.buildAccess(
        { id, role: 'sub_admin' },
        { profiles, zoneIds: [], allZones: true, isFounderDeputy: false },
      );
    expect(() => assertCanApprove(request_, access(ACTOR, ['SYS']), 50000)).toThrow(/own request/);
    expect(() => assertCanApprove(request_, access(TARGET, ['FAP']), 50000)).toThrow(
      /cannot approve/,
    );
    expect(assertCanApprove(request_, access(FOUNDER, ['FND']), 50000)).toEqual({
      founderRequired: false,
    });
  });
});

describe('(b) /special-access', () => {
  it('refuses a staff member without admin.staff:do', async () => {
    const res = await request(app)
      .get('/api/v1/special-access')
      .set('Authorization', setup({ role: 'sub_admin', profiles: ['DSP'] }));
    expect(res.status).toBe(403);
    expect(db.user.findMany).not.toHaveBeenCalled();
  });

  it('refuses SYS without a 2FA session (create and delete)', async () => {
    const token = setup(sys(), ['DSP'], false);
    const create = await request(app)
      .post('/api/v1/special-access')
      .set('Authorization', token)
      .send({ name: 'A B', email: 'a@b.test', password: 'Secret#1234', accountType: 'sales_lead' });
    expect(create.status).toBe(403);
    expect(create.body.code).toBe('TWO_FACTOR_REQUIRED');
    const del = await request(app).delete(`/api/v1/special-access/${TARGET}`).set('Authorization', token);
    expect(del.status).toBe(403);
    expect(del.body.code).toBe('TWO_FACTOR_REQUIRED');
    expect(db.user.findMany).not.toHaveBeenCalled();
  });

  it('SYS with a 2FA session can list special-access users', async () => {
    const res = await request(app).get('/api/v1/special-access').set('Authorization', setup(sys()));
    expect(res.status).toBe(200);
    expect(db.user.findMany).toHaveBeenCalled();
  });
});

describe('(c) staff 2FA reset', () => {
  const url = `/api/v1/access/staff/${TARGET}/2fa-reset`;
  const reason = 'Lost phone, identity checked by video';

  it.each([
    ['no body', undefined],
    ['no reason', {}],
    ['reason under 10 characters', { reason: 'lost it' }],
  ])('rejects %s', async (_n, body) => {
    const res = await request(app).post(url).set('Authorization', setup(sys())).send(body);
    expect(res.status).toBe(400);
    expect(tf.reset).not.toHaveBeenCalled();
    expect(db.approvalRequest.create).not.toHaveBeenCalled();
  });

  it('nobody resets their own 2FA', async () => {
    const res = await request(app)
      .post(`/api/v1/access/staff/${ACTOR}/2fa-reset`)
      .set('Authorization', setup(sys()))
      .send({ reason });
    expect(res.status).toBe(403);
    expect(tf.reset).not.toHaveBeenCalled();
  });

  it('a target with money power (FAN) is not reset at once: an admin.2fa_reset request is made', async () => {
    const res = await request(app)
      .post(url)
      .set('Authorization', setup(sys(), ['FAN']))
      .send({ reason });
    expect(res.status).toBe(202);
    expect(res.body.data.approvalRequired).toBe(true);
    expect(tf.reset).not.toHaveBeenCalled();
    expect(db.approvalRequest.create.mock.calls[0][0].data).toMatchObject({
      type: 'admin.2fa_reset',
      makerId: ACTOR,
      entityType: 'user',
      entityId: TARGET,
      payload: { userId: TARGET, reason },
    });
  });

  it('preparing the request needs a 2FA session', async () => {
    const res = await request(app)
      .post(url)
      .set('Authorization', setup(sys(), ['FAP'], false))
      .send({ reason });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('TWO_FACTOR_REQUIRED');
    expect(db.approvalRequest.create).not.toHaveBeenCalled();
  });

  it('a second call returns the pending request instead of a new one', async () => {
    db.approvalRequest.findFirst.mockResolvedValue({ id: 'old', type: 'admin.2fa_reset' });
    const res = await request(app)
      .post(url)
      .set('Authorization', setup(sys(), ['FAP']))
      .send({ reason });
    expect(res.status).toBe(202);
    expect(res.body.data.request.id).toBe('old');
    expect(db.approvalRequest.create).not.toHaveBeenCalled();
  });

  it('a target without 2FA-gated permissions (DSP) is reset at once with the reason', async () => {
    const res = await request(app)
      .post(url)
      .set('Authorization', setup(sys(), ['DSP']))
      .send({ reason });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ approvalRequired: false, enabled: false });
    expect(tf.reset).toHaveBeenCalledWith(
      TARGET,
      expect.objectContaining({ userId: ACTOR }),
      expect.anything(),
      reason,
    );
    expect(db.approvalRequest.create).not.toHaveBeenCalled();
  });

  it('the Founder approves the request but never the reset of their own 2FA', () => {
    const founderAccess = accessServices.buildAccess(
      { id: FOUNDER, role: 'sub_admin' },
      { profiles: ['FND'], zoneIds: [], allZones: true, isFounderDeputy: false },
    );
    const req = (userId: string) => ({
      type: 'admin.2fa_reset',
      makerId: ACTOR,
      payload: { userId },
    });
    expect(assertCanApprove(req(TARGET), founderAccess, 50000)).toEqual({ founderRequired: false });
    expect(() => assertCanApprove(req(FOUNDER), founderAccess, 50000)).toThrow(/own 2FA/);
  });

  it('the executor clears the target 2FA as the approver', async () => {
    setup(sys());
    const executor = getApprovalExecutor('admin.2fa_reset');
    expect(executor).toBeDefined();
    const result = await executor!({
      request: {
        id: 'req1',
        type: 'admin.2fa_reset',
        payload: { userId: TARGET, reason },
        amountPesewas: null,
        currency: 'GHS',
        entityType: 'user',
        entityId: TARGET,
        makerId: ACTOR,
        checkerId: FOUNDER,
      },
      actor: { userId: FOUNDER, role: 'sub_admin' },
    });
    expect(result).toEqual({ userId: TARGET, enabled: false });
    expect(tf.reset).toHaveBeenCalledWith(
      TARGET,
      expect.objectContaining({ userId: FOUNDER }),
      expect.anything(),
      expect.stringContaining('approval req1'),
    );
  });
});

describe('(d) money-bearing profiles are privileged', () => {
  const assign = (actorId: string, actorProfiles: string[], viaApproval = false) => {
    setup({ role: 'sub_admin', profiles: actorProfiles }, []);
    const actorAccess = accessServices.buildAccess(
      { id: actorId, role: 'sub_admin' },
      { profiles: actorProfiles, zoneIds: [], allZones: true, isFounderDeputy: false },
    );
    return accessServices.assignProfiles(
      TARGET,
      { profiles: ['FAN'], reason: 'New finance analyst' },
      { userId: actorId, role: 'sub_admin' },
      actorAccess,
      viaApproval,
    );
  };

  it('lists FAN with FND, FAP and SYS', () => {
    expect(PRIVILEGED_PROFILES).toEqual(expect.arrayContaining(['FND', 'FAP', 'SYS', 'FAN']));
    const fan = accessServices.catalogue().profiles.find(p => p.code === 'FAN');
    expect(fan?.privileged).toBe(true);
  });

  it('SYS cannot grant FAN directly', async () => {
    await expect(assign(ACTOR, ['SYS'])).rejects.toThrow(/needs an approval request/);
    expect(db.staffAccess.upsert).not.toHaveBeenCalled();
  });

  it('the Founder grants FAN directly, and an approved request grants it too', async () => {
    await expect(assign(ACTOR, ['FND'])).resolves.toMatchObject({ profiles: ['FAN'] });
    db.staffAccess.upsert.mockClear();
    await expect(assign(ACTOR, ['SYS'], true)).resolves.toMatchObject({ profiles: ['FAN'] });
    expect(db.staffAccess.upsert).toHaveBeenCalledTimes(1);
  });
});
