// STORE-1: what a blocker no longer sees. Only chat delivery and reads use this;
// bookings, dispatch, payments and support chats never look at blocks.
import prisma from 'app/shared/prisma';
import { Prisma } from '../../../generated/prisma';

export const hasBlocked = async (blockerId: string, blockedId: string) =>
  (await prisma.userBlock.findMany({
    where: { blockerId, blockedId },
    select: { id: true },
    take: 1,
  })).length > 0;

/**
 * Adds "not a message the viewer has blocked" to a message filter: messages a
 * blocked user sent from the block on. Unchanged when the viewer blocked nobody.
 */
export const visibleTo = async (viewerId: string) => {
  const blocks = await prisma.userBlock.findMany({
    where: { blockerId: viewerId },
    select: { blockedId: true, createdAt: true },
  });
  const hidden: Prisma.MessagesWhereInput[] = blocks.map(b => ({
    senderId: b.blockedId,
    createdAt: { gte: b.createdAt },
  }));
  return (where: Prisma.MessagesWhereInput): Prisma.MessagesWhereInput =>
    hidden.length ? { AND: [where, { NOT: { OR: hidden } }] } : where;
};
