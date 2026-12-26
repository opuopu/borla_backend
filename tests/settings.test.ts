// P1-FND-1 / P2-PRC-2: system settings resolve zone -> global -> default, are
// append-only and versioned; technical keys publish directly, governed keys
// only through an approved request.
import request from 'supertest';
import jwt from 'jsonwebtoken';

jest.mock('@app/shared/prisma', () => ({
  __esModule: true,
  default: {
    user: { findFirst: jest.fn() },
    staffAccess: { findUnique: jest.fn() },
    approvalRequest: { findUnique: jest.fn(), updateMany: jest.fn(), create: jest.fn() },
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

jest.mock('@app/modules/auth/twofactor.service', () => ({
  twoFactorServices: { isEnabled: jest.fn().mockResolvedValue(true) },
}));

import prisma from '@app/shared/prisma';
import { settingsGovernance } from '@app/modules/settings/settings.governance';
import {
  SETTING_GOVERNANCE,
  SETTINGS,
  SETTING_KEYS,
} from '@app/modules/settings/settings.constants';
import { simulateTariff } from '@app/modules/pricing/pricing.simulation';
import { accessServices } from '@app/modules/access/access.service';
import { approvalServices, assertCanApprove } from '@app/modules/approvals/approval.service';
import {
  clearSettingsCache,
  getSetting,
  settingsServices,
} from '@app/modules/settings/settings.service';
import app from '../src/app';

const db = prisma as unknown as {
  user: { findFirst: jest.Mock };
  staffAccess: { findUnique: jest.Mock };
  approvalRequest: Record<'findUnique' | 'updateMany' | 'create', jest.Mock>;
  booking: { findMany: jest.Mock };
  zone: { findFirst: jest.Mock };
  systemSetting: Record<'findMany' | 'findFirst' | 'create' | 'update' | 'delete', jest.Mock>;
};
const USER_ID = '64b7f0c2a1b2c3d4e5f60718';
const ZONE = '64b7f0c2a1b2c3d4e5f60799';
const past = new Date(Date.now() - 3_600_000);
const future = new Date(Date.now() + 3_600_000);

const row = (o: Partial<{ key: string; zoneKey: string; version: number; value: unknown; effectiveFrom: Date }>) => ({
  key: 'dispatch.offerTimeoutSeconds',
  zoneKey: 'global',
  version: 1,
  value: 45,
  effectiveFrom: past,
  ...o,
});

function signedInAs(role: string) {
  db.user.findFirst.mockResolvedValue({
    id: USER_ID,
    role,
    status: 'active',
    isDeleted: false,
    verification: { status: true },
  });
  return `Bearer ${jwt.sign({ userId: USER_ID, role, mfa: true }, process.env.JWT_ACCESS_SECRET!)}`;
}

// A sub_admin holding one permission profile (for example FAN, DSP).
function signedInWithProfile(profile: string) {
  db.staffAccess.findUnique.mockResolvedValue({
    profiles: [profile],
    zoneIds: [],
    allZones: true,
    isFounderDeputy: false,
  });
  return signedInAs('sub_admin');
}

beforeEach(() => {
  jest.clearAllMocks();
  clearSettingsCache();
  db.staffAccess.findUnique.mockResolvedValue(null);
  db.approvalRequest.findUnique.mockResolvedValue(null);
  db.approvalRequest.create.mockImplementation(({ data }) => ({ id: 'req1', ...data }));
  db.approvalRequest.updateMany.mockResolvedValue({ count: 1 });
  db.zone.findFirst.mockResolvedValue({ id: ZONE });
  db.systemSetting.findMany.mockResolvedValue([]);
  db.systemSetting.findFirst.mockResolvedValue(null);
  db.systemSetting.create.mockImplementation(({ data }) => ({ id: 'new', ...data }));
});

describe('resolution', () => {
  it('uses the confirmed default when nothing is published', async () => {
    await expect(getSetting('dispatch.offerTimeoutSeconds')).resolves.toBe(30);
    await expect(getSetting('wallet.minimumOperatingBalance')).resolves.toBe(2000);
    await expect(getSetting('commission.rateBasisPoints')).resolves.toBe(2500);
  });

  it('zone override beats global; future and invalid rows are ignored', async () => {
    db.systemSetting.findMany.mockResolvedValue([
      row({ version: 1, value: 45 }),
      row({ version: 2, value: 60, effectiveFrom: future }),
      row({ zoneKey: ZONE, version: 1, value: 20 }),
      row({ zoneKey: ZONE, version: 2, value: 99999 }), // outside 10..300
    ]);
    const zone = await settingsServices.resolveSetting('dispatch.offerTimeoutSeconds', ZONE);
    expect(zone).toMatchObject({ value: 20, source: 'zone', version: 1 });
    const global = await settingsServices.resolveSetting('dispatch.offerTimeoutSeconds');
    expect(global).toMatchObject({ value: 45, source: 'global' });
  });

  it('ignores a zone row for a setting that has no zone override', async () => {
    db.systemSetting.findMany.mockResolvedValue([
      row({ key: 'commission.rateBasisPoints', zoneKey: ZONE, value: 1000 }),
    ]);
    const r = await settingsServices.resolveSetting('commission.rateBasisPoints', ZONE);
    expect(r).toMatchObject({ value: 2500, source: 'default' });
  });

  it('does not fall back to the default when the database fails', async () => {
    db.systemSetting.findMany.mockRejectedValue(new Error('down'));
    await expect(getSetting('wallet.minimumOperatingBalance')).rejects.toThrow('down');
  });
});

describe('POST /api/v1/settings/:key (technical keys only)', () => {
  const url = '/api/v1/settings/support.phone';
  const body = { value: '+233 20 000 0001', reason: 'New support line' };

  it.each(['rider', 'user'])('%s cannot publish', async role => {
    const res = await request(app).post(url).set('Authorization', signedInAs(role)).send(body);
    expect(res.status).toBe(401);
    expect(db.systemSetting.create).not.toHaveBeenCalled();
  });

  it.each(['FAN', 'FND', 'DSP'])('%s lacks settings.technical:do', async profile => {
    const res = await request(app).post(url).set('Authorization', signedInWithProfile(profile)).send(body);
    expect(res.status).toBe(403);
    expect(db.systemSetting.create).not.toHaveBeenCalled();
  });

  it('the System Administrator publishes a new version with the previous value and actor', async () => {
    db.systemSetting.findFirst.mockResolvedValue({ version: 3 });
    const res = await request(app).post(url).set('Authorization', signedInWithProfile('SYS')).send(body);
    expect(res.status).toBe(201);
    expect(db.systemSetting.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        key: 'support.phone',
        zoneKey: 'global',
        version: 4,
        value: body.value,
        previousValue: '+233 00 000 0000',
        reason: body.reason,
        changedById: USER_ID,
        changedByRole: 'sub_admin',
      }),
    });
    expect(db.systemSetting.update).not.toHaveBeenCalled();
    expect(db.systemSetting.delete).not.toHaveBeenCalled();
  });

  it.each([
    ['commission.rateBasisPoints'],
    ['wallet.minimumOperatingBalance'],
    ['dispatch.offerTimeoutSeconds'],
    ['pricing.standardBagPrice'],
  ])('refuses a direct publish of governed key %s with APPROVAL_REQUIRED', async key => {
    const res = await request(app)
      .post(`/api/v1/settings/${key}`)
      .set('Authorization', signedInAs('super_admin'))
      .send({ value: 5000, reason: 'try to skip approval' });
    expect(res.status).toBe(409);
    expect(JSON.stringify(res.body)).toContain('APPROVAL_REQUIRED');
    expect(db.systemSetting.create).not.toHaveBeenCalled();
  });

  it.each([
    ['too short a value', { value: 'abc', reason: 'too short value' }],
    ['missing reason', { value: '+233 20 000 0001' }],
    ['back-dated', { value: '+233 20 000 0001', reason: 'back dated', effectiveFrom: past.toISOString() }],
    ['zone on a global-only setting', { value: '+233 20 000 0001', reason: 'zone value', zoneId: ZONE }],
    ['unknown field', { value: '+233 20 000 0001', reason: 'extra field', version: 9 }],
  ])('rejects %s', async (_name, payload) => {
    const res = await request(app).post(url).set('Authorization', signedInAs('super_admin')).send(payload);
    expect(res.status).toBe(400);
    expect(db.systemSetting.create).not.toHaveBeenCalled();
  });

  it('rejects an unknown key', async () => {
    const res = await request(app)
      .post('/api/v1/settings/wallet.anything')
      .set('Authorization', signedInAs('super_admin'))
      .send(body);
    expect(res.status).toBe(404);
  });

  it('stores a slightly early effectiveFrom as now, so the new version wins', async () => {
    const before = Date.now();
    const res = await request(app)
      .post(url)
      .set('Authorization', signedInAs('super_admin'))
      .send({ ...body, effectiveFrom: new Date(before - 30_000).toISOString() });
    expect(res.status).toBe(201);
    const stored = db.systemSetting.create.mock.calls[0][0].data.effectiveFrom as Date;
    expect(stored.getTime()).toBeGreaterThanOrEqual(before);
  });

  it('retries when two publishes race for the same version', async () => {
    db.systemSetting.findFirst
      .mockResolvedValueOnce({ version: 1 })
      .mockResolvedValueOnce({ version: 2 });
    db.systemSetting.create
      .mockRejectedValueOnce(Object.assign(new Error('dup'), { code: 'P2002' }))
      .mockImplementationOnce(({ data }) => ({ id: 'new', ...data }));
    const res = await request(app).post(url).set('Authorization', signedInAs('super_admin')).send(body);
    expect(res.status).toBe(201);
    expect(db.systemSetting.create.mock.calls[1][0].data.version).toBe(3);
  });
});

describe('POST /api/v1/settings/:key/propose', () => {
  const url = '/api/v1/settings/commission.rateBasisPoints/propose';
  const body = { value: 2600, reason: 'Founder asked for 26%', idempotencyKey: 'idem-key-0001' };

  it('Finance Analyst proposes: request carries current and proposed values, nothing published', async () => {
    db.systemSetting.findFirst.mockResolvedValue({ version: 3 });
    const res = await request(app).post(url).set('Authorization', signedInWithProfile('FAN')).send(body);
    expect(res.status).toBe(201);
    expect(db.approvalRequest.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        type: 'pricing.tariff',
        makerId: USER_ID,
        payload: expect.objectContaining({
          key: 'commission.rateBasisPoints',
          zoneId: null,
          currentValue: 2500,
          currentVersion: 3,
          proposedValue: 2600,
          simulation: null,
        }),
      }),
    });
    expect(db.systemSetting.create).not.toHaveBeenCalled();
  });

  it('a Dispatch Officer cannot prepare a pricing change', async () => {
    const res = await request(app).post(url).set('Authorization', signedInWithProfile('DSP')).send(body);
    expect(res.status).toBe(403);
    expect(db.approvalRequest.create).not.toHaveBeenCalled();
  });

  it('a Finance Analyst cannot prepare a dispatch setting', async () => {
    const res = await request(app)
      .post('/api/v1/settings/dispatch.offerTimeoutSeconds/propose')
      .set('Authorization', signedInWithProfile('FAN'))
      .send({ ...body, value: 45 });
    expect(res.status).toBe(403);
  });

  it('a Dispatch Officer proposes a dispatch setting (settings.dispatch type)', async () => {
    const res = await request(app)
      .post('/api/v1/settings/dispatch.offerTimeoutSeconds/propose')
      .set('Authorization', signedInWithProfile('DSP'))
      .send({ ...body, value: 45 });
    expect(res.status).toBe(201);
    expect(db.approvalRequest.create.mock.calls[0][0].data.type).toBe('settings.dispatch');
  });

  it('refuses a technical key (publishes directly)', async () => {
    const res = await request(app)
      .post('/api/v1/settings/support.phone/propose')
      .set('Authorization', signedInWithProfile('FAN'))
      .send({ ...body, value: '+233 20 000 0001' });
    expect(res.status).toBe(400);
  });

  it.each([
    ['value outside the rule', { value: 10001 }],
    ['fractional value', { value: 25.5 }],
    ['back-dated', { effectiveFrom: past.toISOString() }],
    ['zone on a global-only setting', { zoneId: ZONE }],
    ['no idempotency key', { idempotencyKey: undefined }],
  ])('rejects %s', async (_name, patch) => {
    const res = await request(app)
      .post(url)
      .set('Authorization', signedInWithProfile('FAN'))
      .send({ ...body, ...patch });
    expect(res.status).toBe(400);
    expect(db.approvalRequest.create).not.toHaveBeenCalled();
  });

  it('keeps the no-grace rule (CD-06): grace can only be 0', async () => {
    const res = await request(app)
      .post('/api/v1/settings/wallet.minimumBalanceGrace/propose')
      .set('Authorization', signedInWithProfile('FAN'))
      .send({ ...body, value: 500 });
    expect(res.status).toBe(400);
  });

  it('rejects a payout minimum above the daily maximum', async () => {
    const res = await request(app)
      .post('/api/v1/settings/payout.minimumAmount/propose')
      .set('Authorization', signedInWithProfile('FAN'))
      .send({ ...body, value: 300_000 });
    expect(res.status).toBe(400);
  });

  it('rejects a maximum that conflicts with a scheduled minimum', async () => {
    db.systemSetting.findMany.mockResolvedValue([
      row({ key: 'payout.minimumAmount', version: 1, value: 5000, effectiveFrom: future }),
    ]);
    const res = await request(app)
      .post('/api/v1/settings/payout.maximumPerDay/propose')
      .set('Authorization', signedInWithProfile('FAN'))
      .send({ ...body, value: 3000 });
    expect(res.status).toBe(400);
    expect(db.approvalRequest.create).not.toHaveBeenCalled();
  });

  it('attaches a server-computed simulation (and refuses one for other keys)', async () => {
    db.booking.findMany.mockResolvedValue([
      { bagCount: 1, binQuantity: 1, pricePesewas: 4000, paymentMethod: 'cash' },
    ]);
    const ok = await request(app)
      .post(url)
      .set('Authorization', signedInWithProfile('FAN'))
      .send({ ...body, simulation: { days: 30 } });
    expect(ok.status).toBe(201);
    const sim = db.approvalRequest.create.mock.calls[0][0].data.payload.simulation;
    expect(sim.total.current.commissionPesewas).toBe(1000);
    expect(sim.total.proposed.commissionPesewas).toBe(1040);

    const bad = await request(app)
      .post('/api/v1/settings/pricing.maxBagsPerJob/propose')
      .set('Authorization', signedInWithProfile('FAN'))
      .send({ ...body, value: 8, simulation: {} });
    expect(bad.status).toBe(400);
  });

  it('the generic approvals endpoint refuses setting types', async () => {
    const res = await request(app)
      .post('/api/v1/approvals')
      .set('Authorization', signedInWithProfile('FAN'))
      .send({ type: 'pricing.tariff', payload: { key: 'commission.rateBasisPoints' }, reason: 'sneak in' });
    expect(res.status).toBe(400);
    expect(db.approvalRequest.create).not.toHaveBeenCalled();
  });
});

describe('approver 2FA (CD-65)', () => {
  it('approving without a 2FA session is refused', async () => {
    signedInWithProfile('FND');
    const token = `Bearer ${jwt.sign({ userId: USER_ID, role: 'sub_admin' }, process.env.JWT_ACCESS_SECRET!)}`;
    const res = await request(app)
      .post('/api/v1/approvals/64b7f0c2a1b2c3d4e5f60abc/approve')
      .set('Authorization', token)
      .send({});
    expect(res.status).toBe(403);
    expect(JSON.stringify(res.body)).toContain('TWO_FACTOR_REQUIRED');
  });
});

describe('checker eligibility on reject and retry', () => {
  const dispatchReq = (payload: Record<string, unknown>) => ({
    id: 'req9',
    type: 'settings.dispatch',
    status: 'PENDING',
    makerId: 'maker1',
    amountPesewas: null,
    payload,
  });
  const opm = (zoneIds: string[], allZones = false) =>
    accessServices.buildAccess(
      { id: USER_ID, role: 'sub_admin' },
      { profiles: ['OPM'], zoneIds, allZones, isFounderDeputy: false },
    );

  it('a zone-A checker cannot reject a zone-B or global dispatch proposal', async () => {
    const actor = { userId: USER_ID, role: 'sub_admin' };
    db.approvalRequest.findUnique.mockResolvedValue(dispatchReq({ key: 'dispatch.offerTimeoutSeconds', zoneId: ZONE }));
    await expect(
      approvalServices.decide('req9', 'reject', 'not now', actor, opm(['64b7f0c2a1b2c3d4e5f60aaa'])),
    ).rejects.toThrow(/assigned zones/);
    db.approvalRequest.findUnique.mockResolvedValue(dispatchReq({ key: 'dispatch.matchingValidityMinutes', zoneId: null }));
    await expect(
      approvalServices.decide('req9', 'reject', 'not now', actor, opm(['64b7f0c2a1b2c3d4e5f60aaa'])),
    ).rejects.toThrow(/all-zone/);
    expect(db.approvalRequest.updateMany).not.toHaveBeenCalled();
  });

  it('reject by the original decider of an appeal is refused (CD-59)', async () => {
    const actor = { userId: USER_ID, role: 'sub_admin' };
    db.approvalRequest.findUnique.mockResolvedValue({
      id: 'req8', type: 'risk.appeal', status: 'PENDING', makerId: 'maker1',
      amountPesewas: null, payload: { originalDeciderId: USER_ID },
    });
    await expect(
      approvalServices.decide('req8', 'reject', 'upheld', actor, opm([], true)),
    ).rejects.toThrow(/original decider/);
  });

  it('retry uses the Founder requirement stored at approval, not the current threshold', () => {
    const req = { type: 'refund.manual', makerId: 'maker1', amountPesewas: 100_000, payload: {} };
    const fap = accessServices.buildAccess(
      { id: USER_ID, role: 'sub_admin' },
      { profiles: ['FAP'], zoneIds: [], allZones: true, isFounderDeputy: false },
    );
    // Approved when no Founder was required (threshold was higher): still fine now.
    expect(assertCanApprove(req, fap, 50_000, false)).toEqual({ founderRequired: false });
    // Without the stored value the lowered threshold would demand the Founder.
    expect(() => assertCanApprove(req, fap, 50_000)).toThrow(/Founder/);
  });

  it('retry applies the approver rules: not the maker, not out of zone', async () => {
    const actor = { userId: USER_ID, role: 'sub_admin' };
    const base = { ...dispatchReq({ key: 'dispatch.offerTimeoutSeconds', zoneId: ZONE }), status: 'APPROVED' };
    db.approvalRequest.findUnique.mockResolvedValue({ ...base, makerId: USER_ID });
    await expect(approvalServices.retryExecution('req9', actor, opm([], true))).rejects.toThrow(/own request/);
    db.approvalRequest.findUnique.mockResolvedValue(base);
    await expect(
      approvalServices.retryExecution('req9', actor, opm(['64b7f0c2a1b2c3d4e5f60aaa'])),
    ).rejects.toThrow(/assigned zones/);
    expect(db.approvalRequest.updateMany).not.toHaveBeenCalled();
  });
});

describe('governance classes', () => {
  it('classifies every key, and money-valued keys are never technical', () => {
    for (const key of SETTING_KEYS) {
      const cls = SETTING_GOVERNANCE[key];
      expect(['pricing', 'money', 'dispatch', 'security', 'technical']).toContain(cls);
      const unit = SETTINGS[key].unit;
      if (unit === 'pesewas' || unit === 'basis_points') expect(cls).not.toBe('technical');
    }
    // P2-SUP-5, P2-SUP-6: team task deadlines, who is notified, assignment caps (all technical).
    const supportTaskKeys = SETTING_KEYS.filter(
      k =>
        k.startsWith('support.task.') ||
        k.startsWith('support.team.') ||
        k.startsWith('support.assignment.') ||
        k === 'support.cxSupervisorIds' ||
        k === 'support.operationsManagerIds' ||
        k === 'support.emergencyResponderIds' ||
        k === 'support.emergencyOnCallEnabled',
    );
    // P2-SUP-10: accept minutes by priority (4 keys replace 1).
    expect(supportTaskKeys).toHaveLength(36);
    expect(SETTING_KEYS.filter(k => SETTING_GOVERNANCE[k] === 'technical').sort()).toEqual([
      ...supportTaskKeys,
      'app.latestVersion.android',
      'app.latestVersion.ios',
      'app.minimumVersion.android',
      'app.minimumVersion.ios',
      'app.storeUrl.ios',
      'hazard.customerGuidance',
      'hubtel.callbackAllowedIps',
      'privacy.kycRetentionDays',
      'sla.department.compliance.acceptMinutes',
      'sla.department.compliance.headIds',
      'sla.department.compliance.resolveMinutes',
      'sla.department.compliance.supervisorIds',
      'sla.department.finance.acceptMinutes',
      'sla.department.finance.headIds',
      'sla.department.finance.resolveMinutes',
      'sla.department.finance.supervisorIds',
      'sla.department.operations.acceptMinutes',
      'sla.department.operations.headIds',
      'sla.department.operations.resolveMinutes',
      'sla.department.operations.supervisorIds',
      'sla.department.reminderPercent',
      'sla.department.risk.acceptMinutes',
      'sla.department.risk.headIds',
      'sla.department.risk.resolveMinutes',
      'sla.department.risk.supervisorIds',
      'sla.department.seniorEscalationMinutes',
      'sla.department.seniorManagementIds',
      'sla.department.supervisorPercent',
      'sla.department.support.acceptMinutes',
      'sla.department.support.headIds',
      'sla.department.support.resolveMinutes',
      'sla.department.support.supervisorIds',
      'support.duplicate.windowHours',
      'support.email',
      'support.firstResponseTargetMinutes',
      'support.followUp.highMinutes',
      'support.followUp.lowMinutes',
      'support.followUp.normalMinutes',
      'support.followUp.urgentMinutes',
      'support.hoursEnd',
      'support.hoursStart',
      'support.phone',
      'support.phoneReveal.maxPerHour',
      'support.reopenReviewThreshold',
      'support.repeatContact.windowDays',
      'support.resolutionTargetHours',
      'support.sla.high.firstReplyMinutes',
      'support.sla.high.resolutionMinutes',
      'support.sla.institutional.enabled',
      'support.sla.institutional.firstReplyMinutes',
      'support.sla.institutional.resolutionMinutes',
      'support.sla.low.firstReplyMinutes',
      'support.sla.low.resolutionMinutes',
      'support.sla.normal.firstReplyMinutes',
      'support.sla.normal.resolutionMinutes',
      'support.sla.urgent.firstReplyMinutes',
      'support.sla.urgent.resolutionMinutes',
    ].sort());
  });
});

describe('approved proposal executor', () => {
  const req = (over: Record<string, unknown> = {}) => ({
    id: 'req1',
    type: 'pricing.tariff',
    makerId: '64b7f0c2a1b2c3d4e5f60001',
    payload: {
      key: 'commission.rateBasisPoints',
      zoneId: null,
      currentValue: 2500,
      currentVersion: 3,
      proposedValue: 2600,
      effectiveFrom: new Date().toISOString(),
    },
    ...over,
  });
  const approver = { userId: USER_ID, role: 'sub_admin' };

  it('publishes once, with the approver as publisher and the maker kept', async () => {
    db.systemSetting.findFirst
      .mockResolvedValueOnce(null) // already published by this request?
      .mockResolvedValueOnce({ version: 3 }); // newest version
    const out = (await settingsGovernance.executeProposal({ request: req(), actor: approver })) as {
      version: number;
    };
    expect(out.version).toBe(4);
    expect(db.systemSetting.create).toHaveBeenCalledTimes(1);
    expect(db.systemSetting.create.mock.calls[0][0].data).toMatchObject({
      key: 'commission.rateBasisPoints',
      value: 2600,
      version: 4,
      changedById: USER_ID,
      proposedById: '64b7f0c2a1b2c3d4e5f60001',
      approvalRequestId: 'req1',
    });
  });

  it('a re-run finds the version the first run wrote and publishes nothing', async () => {
    db.systemSetting.findFirst.mockResolvedValueOnce({ version: 4, effectiveFrom: past });
    const out = (await settingsGovernance.executeProposal({ request: req(), actor: approver })) as {
      version: number;
    };
    expect(out.version).toBe(4);
    expect(db.systemSetting.create).not.toHaveBeenCalled();
  });

  it('refuses when the setting moved after the proposal and closes the request', async () => {
    db.systemSetting.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ version: 4 });
    await expect(
      settingsGovernance.executeProposal({ request: req(), actor: approver }),
    ).rejects.toMatchObject({ code: 'SETTING_VERSION_MOVED' });
    expect(db.systemSetting.create).not.toHaveBeenCalled();
    expect(db.approvalRequest.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'CANCELLED' }) }),
    );
  });

  it('refuses a request whose key does not match its type', async () => {
    await expect(
      settingsGovernance.executeProposal({
        request: req({ type: 'settings.money' }),
        actor: approver,
      }),
    ).rejects.toThrow(/Invalid setting/);
    await expect(
      settingsGovernance.executeProposal({
        request: req({ payload: { ...req().payload, key: 'support.phone' } }),
        actor: approver,
      }),
    ).rejects.toThrow(/Invalid setting/);
    expect(db.systemSetting.create).not.toHaveBeenCalled();
  });

  it('the maker cannot approve their own setting request', () => {
    const founder = accessServices.buildAccess(
      { id: USER_ID, role: 'sub_admin' },
      { profiles: ['FND'], zoneIds: [], allZones: true, isFounderDeputy: false },
    );
    expect(() =>
      assertCanApprove({ type: 'pricing.tariff', makerId: USER_ID, amountPesewas: null, payload: {} }, founder, 50000),
    ).toThrow(/own request/);
    expect(
      assertCanApprove({ type: 'pricing.tariff', makerId: 'other', amountPesewas: null, payload: {} }, founder, 50000),
    ).toEqual({ founderRequired: false });
  });
});

describe('tariff simulation', () => {
  // P1-TAX-1 (CD-115): tax on top, VAT 15% + NHIL 2.5% + GETFund 2.5%.
  const current = { standardBagPricePesewas: 4000, commissionBps: 2500, vatBps: 1500, nhilBps: 250, getFundBps: 250 };
  const rows = [{ method: 'cash' as const, bagCount: 1, subtotalPesewas: 4000 }];

  it('GHS 40 at 25% splits 10 / 30 with 8.00 tax on top, and a 26% proposal moves 4 pesewas', () => {
    const r = simulateTariff(rows, current, { commissionBps: 2600 });
    expect(r.byMethod.cash.current).toMatchObject({
      jobs: 1,
      subtotalPesewas: 4000,
      vatPesewas: 600,
      nhilPesewas: 100,
      getFundPesewas: 100,
      taxPesewas: 800,
      grossPesewas: 4800,
      commissionPesewas: 1000,
      riderSharePesewas: 3000,
    });
    expect(r.byMethod.cash.proposed.commissionPesewas).toBe(1040);
    expect(r.total.difference).toEqual({
      subtotalPesewas: 0,
      vatPesewas: 0,
      nhilPesewas: 0,
      getFundPesewas: 0,
      grossPesewas: 0,
      taxPesewas: 0,
      commissionPesewas: 40,
      riderSharePesewas: -40,
    });
    expect(r.byMethod.momo.current.jobs).toBe(0);
  });

  it('a VAT proposal changes tax and total only, never commission or rider share', () => {
    const r = simulateTariff(rows, current, { vatBps: 1250 });
    expect(r.total.difference).toMatchObject({
      vatPesewas: -100,
      taxPesewas: -100,
      grossPesewas: -100,
      commissionPesewas: 0,
      riderSharePesewas: 0,
    });
  });

  it('a new bag price reprices both sides by bags', () => {
    const r = simulateTariff(
      [{ method: 'momo', bagCount: 3, subtotalPesewas: 9999 }],
      current,
      { standardBagPricePesewas: 5000 },
    );
    expect(r.byMethod.momo.current.subtotalPesewas).toBe(12000);
    expect(r.byMethod.momo.current.grossPesewas).toBe(14400);
    expect(r.byMethod.momo.proposed).toMatchObject({
      subtotalPesewas: 15000,
      grossPesewas: 18000,
      commissionPesewas: 3750,
      riderSharePesewas: 11250,
    });
  });
});

describe('GET /api/v1/settings', () => {
  it('lists every key with its effective value for staff', async () => {
    const res = await request(app).get('/api/v1/settings').set('Authorization', signedInAs('sub_admin'));
    expect(res.status).toBe(200);
    const offer = res.body.data.find((s: { key: string }) => s.key === 'dispatch.offerTimeoutSeconds');
    expect(offer).toMatchObject({ zoneOverridable: true, effective: { value: 30, source: 'default' } });
  });

  it('is not readable by riders', async () => {
    const res = await request(app).get('/api/v1/settings').set('Authorization', signedInAs('rider'));
    expect(res.status).toBe(401);
  });
});
