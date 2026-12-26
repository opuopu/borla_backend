// MA-6f0: thread list for the app's Messages screen (both roles).
// One row per booking the caller chatted on and still owns (customer or the
// current rider). Messages are grouped in the database; only one message per
// row on the page is read. Support: open cases of the caller with a staff
// chat reply after the case opened.
import prisma from 'app/shared/prisma';
import { visibleTo } from './message.blocks';

export const SUPPORT_THREAD_LIMIT = 5;
const CASE_SCAN_LIMIT = 50;
const CLOSED_CASE_STATUSES = ['resolved', 'closed'];

export interface IThreadQuery {
  page?: number;
  limit?: number;
}

type PartyRow = { name: string | null; profilePicture: string | null; role: string } | null;

const pageParams = (q: IThreadQuery) => {
  const page = Number(q.page) > 0 ? Number(q.page) : 1;
  const limit = Number(q.limit) > 0 ? Math.min(Number(q.limit), 100) : 20;
  return { page, limit, skip: (page - 1) * limit };
};

const toParty = (u: PartyRow) =>
  u ? { name: u.name ?? null, profilePicture: u.profilePicture ?? null, role: u.role } : null;

const partySelect = { select: { name: true, profilePicture: true, role: true } } as const;

const supportThreads = async (authUserId: string) => {
  const cases = await prisma.supportCase.findMany({
    where: {
      requesterId: authUserId,
      status: { notIn: CLOSED_CASE_STATUSES },
      chatId: { not: null },
    },
    select: { id: true, caseNumber: true, chatId: true, createdAt: true },
    orderBy: { updatedAt: 'desc' },
    take: CASE_SCAN_LIMIT,
  });
  const chatIds = [...new Set(cases.map(c => c.chatId).filter((x): x is string => !!x))];
  if (!chatIds.length) return [];

  // Last staff (non-caller) message per support chat (a support chat pairs the
  // caller with staff only, so every non-caller message is a staff reply).
  const groups = await prisma.messages.groupBy({
    by: ['chatId'],
    where: { chatId: { in: chatIds }, senderId: { not: authUserId } },
    _max: { createdAt: true },
  });
  const lastAt = new Map<string, Date>();
  for (const g of groups) if (g._max.createdAt) lastAt.set(g.chatId, g._max.createdAt);
  if (!lastAt.size) return [];

  const lastMsgs = await prisma.messages.findMany({
    where: {
      OR: [...lastAt].map(([chatId, createdAt]) => ({
        chatId,
        createdAt,
        senderId: { not: authUserId },
      })),
    },
    select: { chatId: true, text: true, createdAt: true },
  });
  const textOf = new Map<string, string | null>();
  for (const m of lastMsgs) if (!textOf.has(m.chatId)) textOf.set(m.chatId, m.text ?? null);

  return cases
    .filter(c => c.chatId && lastAt.has(c.chatId) && lastAt.get(c.chatId)! >= c.createdAt)
    .map(c => ({
      caseId: c.id,
      caseNumber: c.caseNumber,
      lastUpdateText: textOf.get(c.chatId as string) ?? null,
      lastUpdateAt: lastAt.get(c.chatId as string) as Date,
    }))
    .sort((a, b) => b.lastUpdateAt.getTime() - a.lastUpdateAt.getTime())
    .slice(0, SUPPORT_THREAD_LIMIT);
};

export const getMyThreads = async (authUserId: string, query: IThreadQuery) => {
  const { page, limit, skip } = pageParams(query);

  const visible = await visibleTo(authUserId);
  // One group per booking the caller sent or received a message on.
  const groups = await prisma.messages.groupBy({
    by: ['bookingId'],
    where: visible({
      bookingId: { not: null },
      OR: [{ senderId: authUserId }, { receiverId: authUserId }],
    }),
    _max: { createdAt: true },
  });
  const candidateIds = groups
    .map(g => g.bookingId)
    .filter((x): x is string => !!x);

  // Ownership: only bookings where the caller is the customer or the current rider.
  const owned = candidateIds.length
    ? await prisma.booking.findMany({
        where: {
          id: { in: candidateIds },
          OR: [{ userId: authUserId }, { riderId: authUserId }],
        },
        select: { id: true },
      })
    : [];
  const ownedIds = new Set(owned.map(b => b.id));

  const sorted = groups
    .filter(g => g.bookingId && ownedIds.has(g.bookingId) && g._max.createdAt)
    .map(g => ({ bookingId: g.bookingId as string, at: g._max.createdAt as Date }))
    .sort((a, b) => b.at.getTime() - a.at.getTime() || (a.bookingId < b.bookingId ? -1 : 1));

  const total = sorted.length;
  const pageRows = sorted.slice(skip, skip + limit);
  const pageIds = pageRows.map(r => r.bookingId);

  const [bookings, lastMsgs, unread] = pageIds.length
    ? await Promise.all([
        prisma.booking.findMany({
          where: { id: { in: pageIds } },
          select: {
            id: true,
            jobNumber: true,
            status: true,
            userId: true,
            riderId: true,
            user: partySelect,
            rider: partySelect,
          },
        }),
        prisma.messages.findMany({
          where: visible({
            OR: pageRows.map(r => ({
              bookingId: r.bookingId,
              createdAt: r.at,
              OR: [{ senderId: authUserId }, { receiverId: authUserId }],
            })),
          }),
          select: {
            bookingId: true,
            senderId: true,
            text: true,
            createdAt: true,
            images: { select: { id: true }, take: 1 },
          },
        }),
        prisma.messages.groupBy({
          by: ['bookingId'],
          where: visible({ bookingId: { in: pageIds }, receiverId: authUserId, seen: false }),
          _count: { _all: true },
        }),
      ])
    : [[], [], []];

  const bookingMap = new Map(bookings.map(b => [b.id, b]));
  const lastMap = new Map<string, (typeof lastMsgs)[number]>();
  for (const m of lastMsgs) if (m.bookingId && !lastMap.has(m.bookingId)) lastMap.set(m.bookingId, m);
  const unreadMap = new Map<string, number>();
  for (const u of unread) if (u.bookingId) unreadMap.set(u.bookingId, u._count._all);

  const data = pageRows
    .map(r => {
      const b = bookingMap.get(r.bookingId);
      if (!b) return null;
      const isCustomer = b.userId === authUserId;
      const last = lastMap.get(r.bookingId);
      return {
        bookingId: b.id,
        jobNumber: b.jobNumber ?? null,
        bookingStatus: b.status,
        otherParty: toParty((isCustomer ? b.rider : b.user) as PartyRow),
        lastMessage: {
          text: last?.text ?? null,
          hasImages: !!last?.images?.length,
          createdAt: last?.createdAt ?? r.at,
          fromMe: last ? last.senderId === authUserId : false,
        },
        unreadCount: unreadMap.get(r.bookingId) ?? 0,
      };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);

  const support = await supportThreads(authUserId);

  return {
    data,
    support,
    meta: { page, limit, total, totalPage: Math.ceil(total / limit) },
  };
};
