// P2-SUP-13 (CD-90, X53): consent and channel preference. Append-only history,
// latest wins, own changes only, agent recording audited, canContact rules,
// outbound support email blocked when consent is withdrawn. Mailer is mocked.
jest.mock('@app/shared/prisma', () => {
  const db: any = {
    user: { findFirst: jest.fn() },
    // Only append and read methods exist: any update/delete would throw.
    consentRecord: { create: jest.fn(), findMany: jest.fn(), findFirst: jest.fn(), count: jest.fn() },
    contactPreference: { findUnique: jest.fn(), upsert: jest.fn() },
    booking: { findFirst: jest.fn() },
    supportCase: { findUnique: jest.fn(), findMany: jest.fn(), updateMany: jest.fn() },
    supportCaseEvent: { create: jest.fn() },
    auditLog: { create: jest.fn() },
  };
  return { __esModule: true, default: db };
});
jest.mock('@app/utils/mailSender', () => ({ sendEmail: jest.fn() }));
jest.mock('@app/modules/audit/audit.service', () => ({ audit: { record: jest.fn() } }));
jest.mock('@app/modules/settings/settings.service', () => ({
  getSetting: jest.fn(async (k: string) =>
    k === 'support.email' ? 'support@borlaborla.com' : k.endsWith('Minutes') || k.endsWith('Hours') ? 15 : '08:00',
  ),
}));

import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import prisma from '@app/shared/prisma';
import { audit } from '@app/modules/audit/audit.service';
import { sendEmail } from '@app/utils/mailSender';
import globalErrorHandler from '@app/middleware/globalErrorhandler';
import { PROFILE_PERMISSIONS, ProfileCode } from '@app/modules/access/access.constants';
import { accessServices } from '@app/modules/access/access.service';
import { consentRoutes } from '@app/modules/consents/consent.route';
import {
  canContact,
  consentGrid,
  consentServices,
  decideContact,
  latestByKey,
} from '@app/modules/consents/consent.service';
import { supportInboxServices } from '@app/modules/supportCases/supportCase.inbox';

const db = prisma as any;
const app = express();
app.use(express.json());
app.use('/consents', consentRoutes);
app.use(globalErrorHandler);

const CUST = '64b7f0c2a1b2c3d4e5f60001';
const OTHER = '64b7f0c2a1b2c3d4e5f60002';
const STAFF = '64b7f0c2a1b2c3d4e5f60003';
const CASE = '64b7f0c2a1b2c3d4e5f60004';

const row = (purpose: string, channel: string, status: string, at: string, id = at) => ({
  id, purpose, channel, status, source: 'app', recordedById: CUST, recordedByRole: 'user', createdAt: new Date(at),
});

const customerToken = (id = CUST) => {
  db.user.findFirst.mockResolvedValue({ id, role: 'user', status: 'active', isDeleted: false, verification: { status: true } });
  return `Bearer ${jwt.sign({ userId: id, role: 'user' }, process.env.JWT_ACCESS_SECRET!)}`;
};
const accessOf = (profile: ProfileCode) => ({
  userId: STAFF, role: 'sub_admin', profiles: [profile], permissions: PROFILE_PERMISSIONS[profile],
  zoneIds: null, isFounder: false, isFounderDeputy: false, legacy: false,
});
const staffToken = (profile: ProfileCode) => {
  db.user.findFirst.mockResolvedValue({ id: STAFF, role: 'sub_admin', status: 'active', isDeleted: false, verification: { status: true } });
  jest.spyOn(accessServices, 'resolveAccess').mockResolvedValue(accessOf(profile) as never);
  return `Bearer ${jwt.sign({ userId: STAFF, role: 'sub_admin' }, process.env.JWT_ACCESS_SECRET!)}`;
};

beforeEach(() => {
  jest.clearAllMocks();
  db.consentRecord.findMany.mockResolvedValue([]);
  db.consentRecord.findFirst.mockResolvedValue(null);
  db.consentRecord.count.mockResolvedValue(0);
  db.consentRecord.create.mockResolvedValue({});
  db.contactPreference.findUnique.mockResolvedValue(null);
  db.user.findFirst.mockResolvedValue({ id: CUST });
});

describe('latest wins (pure)', () => {
  it('the newest row per purpose and channel is the state, whatever the input order', () => {
    const rows = [
      row('marketing', 'email', 'granted', '2026-11-01T10:00:00Z'),
      row('marketing', 'email', 'withdrawn', '2026-11-03T10:00:00Z'),
      row('marketing', 'email', 'granted', '2026-11-02T10:00:00Z'),
    ];
    expect(latestByKey(rows).get('marketing:email')!.status).toBe('withdrawn');
    const grid = consentGrid(rows);
    expect(grid.find(c => c.purpose === 'marketing' && c.channel === 'email')).toMatchObject({ status: 'withdrawn', isDefault: false });
  });

  it('defaults: support contact and service notifications granted, marketing withdrawn (opt-in)', () => {
    const grid = consentGrid([]);
    expect(grid).toHaveLength(15);
    expect(grid.find(c => c.purpose === 'support_contact' && c.channel === 'sms')).toMatchObject({ status: 'granted', isDefault: true });
    expect(grid.find(c => c.purpose === 'marketing' && c.channel === 'whatsapp')).toMatchObject({ status: 'withdrawn', isDefault: true });
  });

  it('decideContact rules', () => {
    expect(decideContact('marketing', 'email', null).allowed).toBe(false);
    expect(decideContact('marketing', 'email', { status: 'granted' }).allowed).toBe(true);
    // Marketing never rides on a case channel or an active job.
    expect(decideContact('marketing', 'email', null, { caseChannel: 'email', activeJob: true }).allowed).toBe(false);
    expect(decideContact('support_contact', 'email', { status: 'withdrawn' }).allowed).toBe(false);
    expect(decideContact('support_contact', 'email', { status: 'withdrawn' }, { caseChannel: 'email' }).allowed).toBe(true);
    expect(decideContact('support_contact', 'email', { status: 'withdrawn' }, { caseChannel: 'in_app' }).allowed).toBe(false);
    expect(decideContact('service_notifications', 'sms', { status: 'withdrawn' }).allowed).toBe(false);
    expect(decideContact('service_notifications', 'sms', { status: 'withdrawn' }, { activeJob: true }).allowed).toBe(true);
  });
});

describe('canContact', () => {
  it('reads the latest row for the user, purpose and channel', async () => {
    db.consentRecord.findFirst.mockResolvedValue({ status: 'granted' });
    expect(await canContact(CUST, 'marketing', 'sms')).toBe(true);
    expect(db.consentRecord.findFirst.mock.calls[0][0]).toMatchObject({
      where: { userId: CUST, purpose: 'marketing', channel: 'sms' },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
  });

  it('a deleted or unknown account is never contacted', async () => {
    db.user.findFirst.mockResolvedValue(null);
    expect(await canContact(CUST, 'support_contact', 'in_app')).toBe(false);
  });

  it('an active job allows a service notification after withdrawal; a finished job does not', async () => {
    db.consentRecord.findFirst.mockResolvedValue({ status: 'withdrawn' });
    db.booking.findFirst.mockResolvedValueOnce({ id: 'job1' });
    expect(await canContact(CUST, 'service_notifications', 'sms', { activeJobId: 'job1' })).toBe(true);
    expect(db.booking.findFirst.mock.calls[0][0].where.status).toEqual({ notIn: ['completed', 'cancelled'] });
    db.booking.findFirst.mockResolvedValueOnce(null);
    expect(await canContact(CUST, 'service_notifications', 'sms', { activeJobId: 'job1' })).toBe(false);
  });

  it('assertCanContact blocks a marketing email when withdrawn (403 CONSENT_WITHDRAWN)', async () => {
    db.consentRecord.findFirst.mockResolvedValue({ status: 'withdrawn' });
    await expect(consentServices.assertCanContact(CUST, 'marketing', 'email')).rejects.toMatchObject({
      statusCode: 403,
      code: 'CONSENT_WITHDRAWN',
    });
  });
});

describe('customer changes own consent (append-only)', () => {
  it('PATCH /consents/me appends rows for the signed-in user with source app; never updates', async () => {
    const token = customerToken();
    db.consentRecord.findMany.mockResolvedValue([row('marketing', 'email', 'granted', '2026-11-01T10:00:00Z')]);
    const res = await request(app)
      .patch('/consents/me')
      .set('Authorization', token)
      .send({
        consents: [
          { purpose: 'marketing', channel: 'email', status: 'withdrawn' },
          { purpose: 'support_contact', channel: 'sms', status: 'withdrawn' },
        ],
        preferredChannels: ['whatsapp', 'in_app'],
      })
      .expect(200);
    expect(db.consentRecord.create).toHaveBeenCalledTimes(2);
    for (const call of db.consentRecord.create.mock.calls) {
      expect(call[0].data).toMatchObject({ userId: CUST, source: 'app', recordedById: CUST });
    }
    expect(db.contactPreference.upsert.mock.calls[0][0]).toMatchObject({
      where: { userId: CUST },
      create: { preferredChannels: ['whatsapp', 'in_app'] },
    });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'consent.update', entityId: CUST }));
    expect(res.body.data.consents).toHaveLength(15);
  });

  it('a change equal to the recorded state adds no row', async () => {
    db.consentRecord.findMany.mockResolvedValue([row('marketing', 'email', 'granted', '2026-11-01T10:00:00Z')]);
    await consentServices.updateMine(
      { userId: CUST, role: 'user' },
      { consents: [{ purpose: 'marketing', channel: 'email', status: 'granted' }] },
    );
    expect(db.consentRecord.create).not.toHaveBeenCalled();
  });

  it('cannot target another user: userId in the body is rejected (400), writes stay on the token user', async () => {
    const token = customerToken();
    await request(app)
      .patch('/consents/me')
      .set('Authorization', token)
      .send({ userId: OTHER, consents: [{ purpose: 'marketing', channel: 'sms', status: 'granted' }] })
      .expect(400);
    expect(db.consentRecord.create).not.toHaveBeenCalled();
  });

  it('a customer cannot use the agent path (401, staff only); an unknown purpose is 400', async () => {
    const token = customerToken();
    await request(app)
      .post(`/consents/users/${OTHER}`)
      .set('Authorization', token)
      .send({ caseId: CASE, source: 'agent_call', reason: 'on the phone', consents: [{ purpose: 'marketing', channel: 'sms', status: 'granted' }] })
      .expect(401);
    await request(app)
      .patch('/consents/me')
      .set('Authorization', customerToken())
      .send({ consents: [{ purpose: 'surveys', channel: 'sms', status: 'granted' }] })
      .expect(400);
    expect(db.consentRecord.create).not.toHaveBeenCalled();
  });

  it('GET /consents/me/history hides staff ids and reasons from the customer', async () => {
    db.consentRecord.count.mockResolvedValue(1);
    db.consentRecord.findMany.mockResolvedValue([
      { ...row('marketing', 'sms', 'granted', '2026-11-02T10:00:00Z'), recordedById: STAFF, reason: 'on call', caseId: CASE },
    ]);
    const res = await request(app).get('/consents/me/history').set('Authorization', customerToken()).expect(200);
    expect(res.body.data[0]).toMatchObject({ recordedBy: 'agent' });
    expect(res.body.data[0].reason).toBeUndefined();
    expect(res.body.data[0].recordedById).toBeUndefined();
  });
});

describe('agent records consent captured on a call', () => {
  const body = {
    caseId: CASE,
    source: 'agent_call',
    reason: 'Customer asked on the call to stop SMS',
    consents: [{ purpose: 'support_contact', channel: 'sms', status: 'withdrawn' }],
  };

  it('needs support.cases:do (FAN 403)', async () => {
    await request(app).post(`/consents/users/${CUST}`).set('Authorization', staffToken('FAN')).send(body).expect(403);
    expect(db.consentRecord.create).not.toHaveBeenCalled();
  });

  it('a reason is required (400)', async () => {
    await request(app)
      .post(`/consents/users/${CUST}`)
      .set('Authorization', staffToken('CSA'))
      .send({ ...body, reason: '' })
      .expect(400);
  });

  it('records with source, reason and case, and writes an audit row', async () => {
    const token = staffToken('CSA');
    db.user.findFirst.mockImplementation(async (q: any) =>
      q.where.id === STAFF
        ? { id: STAFF, role: 'sub_admin', status: 'active', isDeleted: false, verification: { status: true } }
        : { id: CUST },
    );
    db.supportCase.findUnique.mockResolvedValue({ id: CASE, requesterId: CUST, zoneId: null });
    await request(app).post(`/consents/users/${CUST}`).set('Authorization', token).send(body).expect(200);
    expect(db.consentRecord.create.mock.calls[0][0].data).toMatchObject({
      userId: CUST, source: 'agent_call', reason: body.reason, caseId: CASE, recordedById: STAFF, status: 'withdrawn',
    });
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'consent.record_by_agent', entityId: CUST, actorId: STAFF, reason: body.reason }),
    );
  });

  it('refuses a case of another customer (400) with no write and no audit', async () => {
    db.supportCase.findUnique.mockResolvedValue(null);
    await expect(
      consentServices.recordByAgent(CUST, body as never, { userId: STAFF, role: 'sub_admin' }, accessOf('CSA') as never),
    ).rejects.toMatchObject({ statusCode: 400 });
    db.supportCase.findUnique.mockResolvedValue({ id: CASE, requesterId: OTHER, zoneId: null });
    await expect(
      consentServices.recordByAgent(CUST, body as never, { userId: STAFF, role: 'sub_admin' }, accessOf('CSA') as never),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(db.consentRecord.create).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });
});

describe('support email respects consent', () => {
  const access: any = { userId: STAFF, profiles: [], permissions: new Set(), zoneIds: null };
  const actor = { userId: STAFF, role: 'sub_admin' };
  const supportCase = (channel: string) => ({
    id: CASE, status: 'new', zoneId: null, caseNumber: 'SC-261119-AB12CD', subject: 'Help',
    requesterId: CUST, requesterEmail: 'ama@example.com', channel,
  });

  it('blocked on an in-app case when email support contact is withdrawn (403, no mail)', async () => {
    db.supportCase.findUnique.mockResolvedValue(supportCase('in_app'));
    db.consentRecord.findFirst.mockResolvedValue({ status: 'withdrawn' });
    await expect(supportInboxServices.sendCaseEmail(CASE, { body: 'Hi' }, actor, access)).rejects.toMatchObject({
      statusCode: 403,
      code: 'CONSENT_WITHDRAWN',
    });
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('allowed on a case the customer opened by email, even when withdrawn', async () => {
    db.supportCase.findUnique.mockResolvedValue(supportCase('email'));
    db.consentRecord.findFirst.mockResolvedValue({ status: 'withdrawn' });
    db.supportCaseEvent.create.mockResolvedValue({ id: 'e1' });
    db.supportCase.findMany.mockResolvedValue([]);
    await supportInboxServices.sendCaseEmail(CASE, { body: 'Hi' }, actor, access);
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });
});
