// P2-SUP-3: inbound secret / 404 when unset, threading by tag + dedup, call note = first response.
// The mailer is mocked: no test sends mail.
jest.mock('@app/shared/prisma', () => {
  const db: any = {
    supportCase: { findUnique: jest.fn(), findMany: jest.fn(), findFirst: jest.fn(), create: jest.fn(), updateMany: jest.fn() },
    supportCaseEvent: { findFirst: jest.fn(), create: jest.fn() },
    user: { findFirst: jest.fn() },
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

import { unset } from '@app/utils/unset';
import express from 'express';
import request from 'supertest';
import config from '@app/config';
import prisma from '@app/shared/prisma';
import { sendEmail } from '@app/utils/mailSender';
import { supportInboxRoutes } from '@app/modules/supportCases/support.route';
import globalErrorHandler from '@app/middleware/globalErrorhandler';
import {
  extractCaseTag,
  parseAddress,
  secretMatches,
  supportInboxServices,
} from '@app/modules/supportCases/supportCase.inbox';

const db = prisma as any;
const app = express();
app.use(express.json());
app.use('/support', supportInboxRoutes);
app.use(globalErrorHandler);

const mail = { from: 'Ama <ama@example.com>', subject: 'Help', text: 'hello', messageId: '<m1@x>' };
const access: any = { userId: 'u1', profiles: [], permissions: new Set(), zoneIds: null };
const actor = { userId: 'a'.repeat(24), role: 'admin' };

describe('inbound email endpoint', () => {
  afterEach(() => {
    (config as any).support_inbound_secret = undefined;
  });

  it('answers 404 when the secret is not configured', async () => {
    const res = await request(app).post('/support/inbound-email').set('X-Inbound-Secret', 'x').send(mail);
    expect(res.status).toBe(404);
  });

  it('rejects a wrong or missing secret with 401', async () => {
    (config as any).support_inbound_secret = 'right-secret';
    expect((await request(app).post('/support/inbound-email').send(mail)).status).toBe(401);
    expect(
      (await request(app).post('/support/inbound-email').set('X-Inbound-Secret', 'wrong-secret').send(mail)).status,
    ).toBe(401);
  });

  it('accepts the right secret and refuses oversized text', async () => {
    (config as any).support_inbound_secret = 'right-secret';
    const big = await request(app)
      .post('/support/inbound-email')
      .set('X-Inbound-Secret', 'right-secret')
      .send({ ...mail, text: 'x'.repeat(20_001) });
    expect(big.status).toBe(400);
  });
});

describe('helpers', () => {
  it('reads the case tag and the sender address', () => {
    expect(extractCaseTag('Re: [BB-SC-261114-ab12cd] Help')).toBe('SC-261114-AB12CD');
    expect(extractCaseTag('no tag')).toBeNull();
    expect(parseAddress('Ama <Ama@Example.com>')).toBe('ama@example.com');
    expect(parseAddress('not an address')).toBeNull();
  });
  it('compares secrets in constant time and fails closed', () => {
    expect(secretMatches('abc', 'abc')).toBe(true);
    expect(secretMatches('abd', 'abc')).toBe(false);
    expect(secretMatches('abc', undefined)).toBe(false);
    expect(secretMatches(undefined, 'abc')).toBe(false);
  });
});

describe('inboundEmail', () => {
  beforeEach(() => {
    db.supportCaseEvent.findFirst.mockResolvedValue(null);
    db.supportCaseEvent.create.mockResolvedValue({ id: 'e1' });
    db.supportCase.updateMany.mockResolvedValue({ count: 1 });
  });

  it('ignores a repeated messageId', async () => {
    db.supportCaseEvent.findFirst.mockResolvedValue({ id: 'e0', caseId: 'c0' });
    const r = await supportInboxServices.inboundEmail(mail);
    expect(r).toEqual({ duplicate: true, caseId: 'c0' });
    expect(db.supportCaseEvent.create).not.toHaveBeenCalled();
    expect(db.supportCase.create).not.toHaveBeenCalled();
  });

  it('threads a tagged reply onto the case', async () => {
    db.supportCase.findUnique.mockResolvedValue({ id: 'c1', status: 'investigating', requesterEmail: 'ama@example.com' });
    const r = await supportInboxServices.inboundEmail({ ...mail, subject: 'Re: [BB-SC-261114-AB12CD] Help' });
    expect(db.supportCase.findUnique).toHaveBeenCalledWith({ where: { caseNumber: 'SC-261114-AB12CD' } });
    expect(r).toMatchObject({ caseId: 'c1', created: false });
    expect(db.supportCaseEvent.create.mock.calls[0][0].data).toMatchObject({
      caseId: 'c1',
      kind: 'email_in',
      messageId: '<m1@x>',
    });
    expect(db.supportCase.create).not.toHaveBeenCalled();
  });

  it('opens an email case, linked to the user by email when SPF and DKIM passed', async () => {
    db.user.findFirst.mockResolvedValue({ id: 'user1', role: 'user', zoneId: null });
    db.supportCase.create.mockResolvedValue({ id: 'c2' });
    const r = await supportInboxServices.inboundEmail({ ...mail, authenticationResults: 'mx; spf=pass; dkim=pass' });
    expect(r).toMatchObject({ caseId: 'c2', created: true });
    expect(db.supportCase.create.mock.calls[0][0].data).toMatchObject({
      channel: 'email',
      requesterId: 'user1',
      requesterEmail: 'ama@example.com',
      subject: 'Help',
    });
  });
});

describe('call note and email out', () => {
  it('a call note on a case marks the first response', async () => {
    const caseId = 'b'.repeat(24);
    db.supportCase.findUnique.mockResolvedValue({ id: caseId, status: 'new', zoneId: null });
    db.supportCaseEvent.create.mockResolvedValue({ id: 'e9' });
    db.supportCase.updateMany.mockResolvedValue({ count: 1 });
    db.supportCase.findMany.mockResolvedValue([{ id: caseId }]);
    await supportInboxServices.logCall(
      { phone: '0240000000', direction: 'in', durationSeconds: 60, summary: 'asked about pickup', caseId },
      actor,
      access,
    );
    const kinds = db.supportCaseEvent.create.mock.calls.map((c: any) => c[0].data.kind);
    expect(kinds).toEqual(expect.arrayContaining(['call_in', 'first_response']));
    expect(db.supportCase.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: caseId, AND: [unset('firstResponseAt')] }, data: { firstResponseAt: expect.any(Date) } }),
    );
  });

  it('sends the email with the case tag through the (mocked) mailer', async () => {
    db.supportCase.findUnique.mockResolvedValue({
      id: 'c3',
      status: 'new',
      zoneId: null,
      caseNumber: 'SC-261114-AB12CD',
      subject: 'Help',
      requesterEmail: 'ama@example.com',
    });
    db.supportCaseEvent.create.mockResolvedValue({ id: 'e5' });
    db.supportCase.findMany.mockResolvedValue([]);
    await supportInboxServices.sendCaseEmail('c3', { body: 'We are on it <b>' }, actor, access);
    expect(sendEmail).toHaveBeenCalledWith(
      'ama@example.com',
      '[BB-SC-261114-AB12CD] Re: Help',
      expect.stringContaining('&lt;b&gt;'),
      'support@borlaborla.com',
    );
  });
});
