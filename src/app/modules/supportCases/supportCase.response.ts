import prisma from '../../shared/prisma';
import { CASE_EVENT, OPEN_STATUSES } from './supportCase.constants';

/**
 * P2-SUP-2: marks the first response of the open case(s) of a conversation, or
 * of one case. The first response is the first staff message in the case's
 * chat; email and call notes (P2-SUP-3) call this with their own `source`.
 * A conditional update makes the first writer win; never throws (a failure
 * must not break sending the message).
 */
export const markFirstResponse = async (
  match: { chatId?: string; caseId?: string },
  source: 'chat' | 'email' | 'call',
  at = new Date(),
): Promise<number> => {
  try {
    if (!match.chatId && !match.caseId) return 0;
    const cases = await prisma.supportCase.findMany({
      where: {
        ...(match.caseId ? { id: match.caseId } : { chatId: match.chatId }),
        firstResponseAt: null,
        status: { in: OPEN_STATUSES },
      },
      select: { id: true },
      take: 5,
    });
    let marked = 0;
    for (const c of cases) {
      const res = await prisma.supportCase.updateMany({
        where: { id: c.id, firstResponseAt: null },
        data: { firstResponseAt: at },
      });
      if (res.count === 1) {
        marked++;
        await prisma.supportCaseEvent.create({
          data: { caseId: c.id, kind: CASE_EVENT.firstResponse, data: { source } as never },
        });
      }
    }
    return marked;
  } catch (e) {
    console.error('First response marking failed:', (e as Error)?.message);
    return 0;
  }
};
