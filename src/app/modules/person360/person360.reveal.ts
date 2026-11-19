import httpStatus from 'http-status';
import AppError from '../../error/AppError';
import prisma from '../../shared/prisma';
import { Access } from '../access/access.service';
import { audit } from '../audit/audit.service';
import { getSetting } from '../settings/settings.service';
import { canRevealPhone } from './person360.masking';

// P2-SUP-8 (CD-85): phones are masked for every staff role. A reveal returns one
// number, needs a reason, is limited to staff who may already open the case or
// person (the caller checks that), is rate limited per staff user and writes an
// audit row (who, whose, reason, time). The number itself is never logged.

export const REVEAL_ACTION = 'contact.phone_reveal';
export const REVEAL_REASON_MIN = 5;
const HOUR_MS = 60 * 60 * 1000;

export type RevealVia = 'case' | 'customer360' | 'rider360' | 'user' | 'rider_verification' | 'booking';

export const revealPhone = async (input: {
  access: Access;
  ip?: string | null;
  reason: string;
  via: RevealVia;
  /** The person whose number is revealed; null for a caller without an account. */
  subjectUserId: string | null;
  phone: string | null | undefined;
  caseId?: string | null;
  bookingId?: string | null;
}) => {
  const { access } = input;
  const reason = (input.reason ?? '').trim();
  if (reason.length < REVEAL_REASON_MIN) {
    throw new AppError(httpStatus.BAD_REQUEST, 'A reason is required to reveal a phone number', '', 'REVEAL_REASON_REQUIRED');
  }
  if (!canRevealPhone(access)) {
    throw new AppError(httpStatus.FORBIDDEN, 'You may not reveal phone numbers', '', 'REVEAL_FORBIDDEN');
  }
  if (!input.phone) throw new AppError(httpStatus.NOT_FOUND, 'No phone number on record');

  const max = Number(await getSetting('support.phoneReveal.maxPerHour'));
  const used = await prisma.auditLog.count({
    where: {
      actorId: access.userId,
      action: REVEAL_ACTION,
      createdAt: { gte: new Date(Date.now() - HOUR_MS) },
    },
  });
  if (used >= max) {
    throw new AppError(
      httpStatus.TOO_MANY_REQUESTS,
      'Phone reveal limit reached; try again later',
      '',
      'REVEAL_LIMIT',
    );
  }

  // Audit first: no audit row, no number.
  await audit.record({
    actorId: access.userId,
    actorRole: access.role,
    actorProfiles: access.profiles,
    action: REVEAL_ACTION,
    entityType: input.subjectUserId ? 'user' : 'support_case',
    entityId: input.subjectUserId ?? input.caseId ?? null,
    reason,
    after: { via: input.via, caseId: input.caseId ?? null, bookingId: input.bookingId ?? null },
    ip: input.ip ?? null,
  });
  return { userId: input.subjectUserId, phone: input.phone, revealedAt: new Date() };
};
