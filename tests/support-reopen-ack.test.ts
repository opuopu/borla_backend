// CD-93: acknowledging the reopen review. Only the CX Supervisor or an Operations
// Manager (the reassignment rule); the flag is cleared conditionally, with who, when
// and note kept, a case event and an audit row.
jest.mock('@app/shared/prisma', () => {
  const db: any = {
    supportCase: { findUnique: jest.fn(), updateMany: jest.fn() },
    supportCaseEvent: { create: jest.fn() },
  };
  return { __esModule: true, default: db };
});
jest.mock('@app/modules/notifications/notification.service', () => ({
  notificationService: { createNotificationForUsers: jest.fn(), createNotificationForUser: jest.fn() },
}));
jest.mock('@app/modules/audit/audit.service', () => ({ audit: { record: jest.fn() } }));
jest.mock('@app/modules/settings/settings.service', () => ({ getSetting: jest.fn() }));
jest.mock('@app/modules/supportCases/supportCase.assign', () => ({
  autoAssignSafe: jest.fn(),
  canReassign: jest.fn(),
}));
jest.mock('@app/modules/supportCases/supportCase.response', () => ({ acknowledgeOutOfHours: jest.fn() }));
jest.mock('@app/modules/supportCases/supportCase.slaConfig', () => ({
  loadHours: jest.fn(),
  dueFor: jest.fn(),
  loadTargets: jest.fn(),
}));

import prisma from '@app/shared/prisma';
import { audit } from '@app/modules/audit/audit.service';
import { canReassign } from '@app/modules/supportCases/supportCase.assign';
import { supportCaseServices } from '@app/modules/supportCases/supportCase.service';
import { supportCaseValidations } from '@app/modules/supportCases/supportCase.validation';

const db = prisma as any;
const id = (n: number) => String(n).padStart(24, '0');
const actor = { userId: id(7), role: 'sub_admin' };
const access: any = {
  userId: id(7),
  profiles: ['CXS'],
  permissions: new Set(['support.cases:view']),
  zoneIds: null,
};
const flaggedAt = new Date('2026-12-01T10:00:00Z');
const kase = (over: Record<string, unknown> = {}) => ({
  id: id(50),
  caseNumber: 'SC-1',
  zoneId: null,
  reopenCount: 2,
  reopenReviewAt: flaggedAt,
  ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  (canReassign as jest.Mock).mockResolvedValue(true);
  db.supportCase.findUnique.mockResolvedValue(kase());
  db.supportCase.updateMany.mockResolvedValue({ count: 1 });
  db.supportCaseEvent.create.mockResolvedValue({ id: 'e' });
});

describe('reopen review acknowledgement (CD-93)', () => {
  it('refuses anyone who is not the CX Supervisor or an Operations Manager', async () => {
    (canReassign as jest.Mock).mockResolvedValue(false);
    await expect(
      supportCaseServices.acknowledgeReopenReview(id(50), undefined, actor, { ...access, profiles: ['CSA'] }),
    ).rejects.toMatchObject({ statusCode: 403, code: 'REOPEN_REVIEW_FORBIDDEN' });
    expect(db.supportCase.updateMany).not.toHaveBeenCalled();
  });

  it('clears the flag once, keeps who/when/note, and writes an event and an audit row', async () => {
    await supportCaseServices.acknowledgeReopenReview(id(50), '  Spoke to the agent  ', actor, access);
    const q = db.supportCase.updateMany.mock.calls[0][0];
    expect(q.where).toEqual({ id: id(50), reopenReviewAt: flaggedAt });
    expect(q.data).toMatchObject({
      reopenReviewAt: null,
      reopenReviewAckById: actor.userId,
      reopenReviewAckNote: 'Spoke to the agent',
    });
    expect(q.data.reopenReviewAckAt).toBeInstanceOf(Date);
    const ev = db.supportCaseEvent.create.mock.calls[0][0].data;
    expect(ev.kind).toBe('reopen_review_ack');
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'support.reopen_review_ack' }));
  });

  it('a case that is not flagged is refused; a lost race writes nothing more', async () => {
    db.supportCase.findUnique.mockResolvedValueOnce(kase({ reopenReviewAt: null }));
    await expect(supportCaseServices.acknowledgeReopenReview(id(50), undefined, actor, access)).rejects.toMatchObject({
      statusCode: 400,
    });
    db.supportCase.updateMany.mockResolvedValueOnce({ count: 0 });
    await supportCaseServices.acknowledgeReopenReview(id(50), undefined, actor, access);
    expect(db.supportCaseEvent.create).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('the note is optional and limited to 500 characters', () => {
    const s = supportCaseValidations.reopenReviewAckZodSchema;
    expect(s.safeParse({ params: { id: id(50) } }).success).toBe(true);
    expect(s.safeParse({ params: { id: id(50) }, body: { note: 'x'.repeat(501) } }).success).toBe(false);
  });
});
