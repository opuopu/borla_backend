import { unset } from '../../utils/unset';
import prisma from '../../shared/prisma';
import { CASE_EVENT, OPEN_STATUSES } from './supportCase.constants';
import { notificationService } from '../notifications/notification.service';
import { autoAckText, isMeaningfulReply, isStaffedAt, nextStaffedAt } from './supportCase.sla';
import { loadHours } from './supportCase.slaConfig';
import { clearFollowUpOnReply } from './supportCase.followUp.service';

/**
 * P2-SUP-2, P2-SUP-4 (CD-78): marks the first response of the open case(s) of a
 * conversation, or of one case. The first response is the first meaningful
 * human staff reply: a status move, an assignment or an automated
 * acknowledgement never counts (pass `reply` to have the content checked; email
 * and call notes (P2-SUP-3) call this with their own `source`). A conditional
 * update makes the first writer win; never throws (a failure must not break
 * sending the message). Every meaningful staff reply (not only the first) also
 * clears the case's follow-up deadline (P2-SUP-14).
 */
export const markFirstResponse = async (
  match: { chatId?: string; caseId?: string },
  source: 'chat' | 'email' | 'call',
  at = new Date(),
  reply?: { text?: string | null; hasImages?: boolean; automated?: boolean },
): Promise<number> => {
  try {
    if (!match.chatId && !match.caseId) return 0;
    if (reply && !isMeaningfulReply(reply)) return 0;
    const cases = await prisma.supportCase.findMany({
      where: {
        ...(match.caseId ? { id: match.caseId } : { chatId: match.chatId }),
        AND: [unset('firstResponseAt')],
        status: { in: OPEN_STATUSES },
      },
      select: { id: true },
      take: 5,
    });
    let marked = 0;
    for (const c of cases) {
      const res = await prisma.supportCase.updateMany({
        where: { id: c.id, AND: [unset('firstResponseAt')] },
        data: { firstResponseAt: at },
      });
      if (res.count === 1) {
        marked++;
        await prisma.supportCaseEvent.create({
          data: { caseId: c.id, kind: CASE_EVENT.firstResponse, data: { source } as never },
        });
      }
    }
    // P2-SUP-14: a customer-facing staff reply clears the follow-up deadline (never throws).
    await clearFollowUpOnReply(match, source);
    return marked;
  } catch (e) {
    console.error('First response marking failed:', (e as Error)?.message);
    return 0;
  }
};

/** MA-3u: at most one reply notification per case per this window. */
export const REPLY_NOTIFY_THROTTLE_MS = 60_000;
const lastReplyNotice = new Map<string, number>();

/** Test hook: forget the throttle state. */
export const resetReplyNotifyThrottle = () => lastReplyNotice.clear();

/**
 * MA-3u: a staff reply in a support chat tells the requester of the open
 * case(s) of that chat (`support_case_update`, data `{caseId, caseNumber}`).
 * Called after the message is stored; throttled in memory to one per case per
 * minute (per server instance). Never throws.
 */
export const notifyRequesterOfReply = async (
  chatId: string,
  now = Date.now(),
): Promise<number> => {
  try {
    const cases = await prisma.supportCase.findMany({
      where: { chatId, status: { in: OPEN_STATUSES } },
      select: { id: true, caseNumber: true, requesterId: true },
      take: 5,
    });
    let sent = 0;
    for (const c of cases) {
      if (!c.requesterId) continue;
      const last = lastReplyNotice.get(c.id);
      if (last !== undefined && now - last < REPLY_NOTIFY_THROTTLE_MS) continue;
      lastReplyNotice.set(c.id, now);
      await notificationService.createNotificationForUser({
        userId: c.requesterId,
        type: 'support_case_update',
        title: 'Support replied',
        message: `Support replied to your case ${c.caseNumber}.`,
        data: { caseId: c.id, caseNumber: c.caseNumber },
      });
      sent++;
    }
    // Keep the map small: drop entries older than the window.
    if (lastReplyNotice.size > 1000) {
      for (const [id, at] of lastReplyNotice) {
        if (now - at >= REPLY_NOTIFY_THROTTLE_MS) lastReplyNotice.delete(id);
      }
    }
    return sent;
  } catch (e) {
    console.error('Support reply notification failed:', (e as Error)?.name);
    return 0;
  }
};

/**
 * CD-81: a case opened outside support hours gets an automatic acknowledgement
 * with the next staffed time. It is a case event plus a notification to the
 * requester (when known); it is never a first reply. Returns whether it was sent;
 * never throws.
 */
export const acknowledgeOutOfHours = async (
  c: { id: string; caseNumber: string; requesterId: string | null },
  now = new Date(),
): Promise<boolean> => {
  try {
    const hours = await loadHours();
    if (isStaffedAt(now, hours)) return false;
    const next = nextStaffedAt(now, hours);
    const text = autoAckText(c.caseNumber, next, hours);
    await prisma.supportCaseEvent.create({
      data: { caseId: c.id, kind: CASE_EVENT.autoAck, text, data: { nextStaffedAt: next.toISOString() } as never },
    });
    if (c.requesterId) {
      await notificationService.createNotificationForUser({
        userId: c.requesterId,
        type: 'support_case_update',
        title: 'We have received your request',
        message: text,
        data: { caseId: c.id, caseNumber: c.caseNumber, nextStaffedAt: next.toISOString() },
      });
    }
    return true;
  } catch (e) {
    console.error('Support auto-acknowledgement failed:', (e as Error)?.name);
    return false;
  }
};
