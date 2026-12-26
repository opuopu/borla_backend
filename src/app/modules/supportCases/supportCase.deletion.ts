// STORE-2: account deletion request from the public web page. The sender is not
// verified, so the case is never linked to an account: staff confirm who is
// asking before anything is closed. Only the contact and message are stored.
import prisma from '../../shared/prisma';
import { autoAssignSafe } from './supportCase.assign';
import { CASE_EVENT } from './supportCase.constants';
import { detectDuplicatesSafe } from './supportCase.merge';
import { detectRepeatContactSafe } from './supportCase.followUp.service';
import { addEvent, initialDue, newCaseNumber } from './supportCase.service';

export const createDeletionRequestCase = async (input: {
  email?: string;
  phone?: string;
  message?: string;
}) => {
  const now = new Date();
  const channel = input.email ? 'email' : 'phone';
  const created = await prisma.supportCase.create({
    data: {
      ...(await initialDue(now)),
      caseNumber: newCaseNumber(),
      channel,
      requesterId: null,
      requesterRole: 'guest',
      requesterEmail: input.email ?? null,
      requesterPhone: input.phone ?? null,
      category: 'account_deletion',
      subject: 'Account deletion request (web)',
      lastMessageAt: now,
      lastInboundAt: now,
      lastMessagePreview: input.message?.slice(0, 120) ?? null,
    },
  });
  await addEvent(created.id, CASE_EVENT.created, null, input.message, {
    category: 'account_deletion',
    channel,
    source: 'web',
  });
  await autoAssignSafe(created.id);
  await detectDuplicatesSafe(created.id);
  await detectRepeatContactSafe(created.id, 'new');
  return created;
};
