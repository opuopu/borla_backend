// SEC-FIX-8: inbound email never trusts From. A tagged reply appends only from the case's
// requester; an account link needs a passed SPF + DKIM verdict.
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

import prisma from '@app/shared/prisma';
import { senderVerified, supportInboxServices } from '@app/modules/supportCases/supportCase.inbox';

const db = prisma as any;
const tagged = {
  from: 'Mallory <mallory@evil.test>',
  subject: 'Re: [BB-SC-261114-AB12CD] Help',
  text: 'injected',
  messageId: '<m1@x>',
};

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  db.supportCaseEvent.findFirst.mockResolvedValue(null);
  db.supportCaseEvent.create.mockResolvedValue({ id: 'e1' });
  db.supportCase.updateMany.mockResolvedValue({ count: 1 });
  db.supportCase.create.mockResolvedValue({ id: 'new1', caseNumber: 'SC-1' });
  db.user.findFirst.mockResolvedValue(null);
});

describe('tagged replies', () => {
  it('does not append a spoofed sender to the tagged case', async () => {
    db.supportCase.findUnique.mockResolvedValue({ id: 'c1', status: 'new', requesterEmail: 'ama@example.com' });
    const r = await supportInboxServices.inboundEmail(tagged);
    expect(r).toMatchObject({ caseId: 'new1', created: true });
    const caseIds = db.supportCaseEvent.create.mock.calls.map((c: any) => c[0].data.caseId);
    expect(caseIds).not.toContain('c1');
    expect(db.supportCase.create.mock.calls[0][0].data).toMatchObject({
      requesterId: null,
      requesterEmail: 'mallory@evil.test',
    });
  });

  it('appends when the sender equals the requester email (case-insensitive)', async () => {
    db.supportCase.findUnique.mockResolvedValue({ id: 'c1', status: 'new', requesterEmail: 'Ama@Example.com' });
    const r = await supportInboxServices.inboundEmail({ ...tagged, from: 'Ama <AMA@example.com>' });
    expect(r).toMatchObject({ caseId: 'c1', created: false });
    expect(db.supportCase.create).not.toHaveBeenCalled();
  });

  it('uses the linked requester user email when the case has none', async () => {
    db.supportCase.findUnique.mockResolvedValue({ id: 'c1', status: 'new', requesterEmail: null, requesterId: 'u1' });
    db.user.findFirst.mockResolvedValue({ email: 'ama@example.com' });
    const r = await supportInboxServices.inboundEmail({ ...tagged, from: 'ama@example.com' });
    expect(r).toMatchObject({ caseId: 'c1', created: false });
  });

  it('does not append when the case has no known requester email', async () => {
    db.supportCase.findUnique.mockResolvedValue({ id: 'c1', status: 'new', requesterEmail: null, requesterId: null });
    const r = await supportInboxServices.inboundEmail(tagged);
    expect(r).toMatchObject({ caseId: 'new1', created: true });
  });
});

describe('account linking', () => {
  const plain = { from: 'ama@example.com', subject: 'Help', text: 'hi', messageId: '<m2@x>' };

  it('does not set requesterId from a From without a verdict', async () => {
    db.user.findFirst.mockResolvedValue({ id: 'user1', role: 'user', zoneId: 'z1' });
    await supportInboxServices.inboundEmail(plain);
    expect(db.user.findFirst).not.toHaveBeenCalled();
    expect(db.supportCase.create.mock.calls[0][0].data).toMatchObject({
      requesterId: null,
      requesterRole: 'guest',
      requesterEmail: 'ama@example.com',
    });
  });

  it('does not link on a failed or partial verdict', async () => {
    await supportInboxServices.inboundEmail({ ...plain, authenticationResults: 'mx; spf=pass; dkim=fail' });
    expect(db.supportCase.create.mock.calls[0][0].data.requesterId).toBeNull();
  });

  it('links to the user on an spf=pass and dkim=pass verdict', async () => {
    db.user.findFirst.mockResolvedValue({ id: 'user1', role: 'user', zoneId: 'z1' });
    await supportInboxServices.inboundEmail({ ...plain, authenticationResults: 'mx.x; spf=pass; dkim=pass' });
    expect(db.supportCase.create.mock.calls[0][0].data).toMatchObject({ requesterId: 'user1', requesterRole: 'user' });
  });

  it('senderVerified needs both passes', () => {
    expect(senderVerified(undefined)).toBe(false);
    expect(senderVerified('spf=pass')).toBe(false);
    expect(senderVerified('dkim=pass; spf=pass')).toBe(true);
  });
});
