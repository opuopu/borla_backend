// STORE-1 (Apple 1.2): report and block in the customer-rider booking chat.
// A block only hides chat messages (messages/message.blocks.ts); it never
// touches the booking, dispatch, payment or support.
import httpStatus from 'http-status';
import prisma from '../../shared/prisma';
import AppError from '../../error/AppError';
import { audit } from '../audit/audit.service';
import { CHAT_REPORT_REASONS } from './chatSafety.validation';

type ReportInput = {
  bookingId: string;
  messageId?: string;
  reason: (typeof CHAT_REPORT_REASONS)[number];
  note?: string;
};

const EXCERPT_LENGTH = 200;

const report = async (reporterId: string, input: ReportInput) => {
  const booking = await prisma.booking.findUnique({
    where: { id: input.bookingId },
    select: { id: true, userId: true, riderId: true },
  });
  if (!booking) throw new AppError(httpStatus.NOT_FOUND, 'Booking not found');
  if (reporterId !== booking.userId && reporterId !== booking.riderId) {
    throw new AppError(httpStatus.FORBIDDEN, 'You are not a participant of this chat');
  }
  const reportedUserId = reporterId === booking.userId ? booking.riderId : booking.userId;
  if (!reportedUserId) {
    throw new AppError(httpStatus.BAD_REQUEST, 'This booking has no chat yet');
  }

  if (input.messageId) {
    const message = await prisma.messages.findUnique({
      where: { id: input.messageId },
      select: { senderId: true, receiverId: true, bookingId: true },
    });
    // Old rows have no bookingId: the two parties are the check for them.
    if (
      !message ||
      message.senderId !== reportedUserId ||
      message.receiverId !== reporterId ||
      (message.bookingId && message.bookingId !== booking.id)
    ) {
      throw new AppError(httpStatus.BAD_REQUEST, 'That message is not from this chat');
    }
  }

  return prisma.chatReport.create({
    data: {
      reporterId,
      reportedUserId,
      bookingId: booking.id,
      messageId: input.messageId ?? null,
      reason: input.reason,
      note: input.note || null,
      status: 'open',
    },
    select: { id: true, status: true, createdAt: true },
  });
};

/** Only the other party of a booking the caller shares can be blocked (never staff). */
const block = async (blockerId: string, blockedId: string) => {
  const shared = await prisma.booking.findFirst({
    where: {
      OR: [
        { userId: blockerId, riderId: blockedId },
        { userId: blockedId, riderId: blockerId },
      ],
    },
    select: { id: true },
  });
  if (!shared || blockerId === blockedId) {
    throw new AppError(httpStatus.FORBIDDEN, 'You can only block someone from your own chats');
  }
  const row = await prisma.userBlock.upsert({
    where: { blockerId_blockedId: { blockerId, blockedId } },
    create: { blockerId, blockedId },
    update: {},
  });
  return { userId: row.blockedId, createdAt: row.createdAt };
};

const unblock = async (blockerId: string, blockedId: string) => {
  await prisma.userBlock.deleteMany({ where: { blockerId, blockedId } });
  return { userId: blockedId };
};

const myBlocks = async (blockerId: string) => {
  const rows = await prisma.userBlock.findMany({
    where: { blockerId },
    select: { blockedId: true, createdAt: true },
    orderBy: { createdAt: 'desc' },
  });
  return rows.map(r => ({ userId: r.blockedId, createdAt: r.createdAt }));
};

const list = async (query: { status?: 'open' | 'reviewed' | 'actioned'; page?: number; limit?: number }) => {
  const page = Number(query.page) || 1;
  const limit = Number(query.limit) || 20;
  const where = query.status ? { status: query.status } : {};
  const [rows, total] = await Promise.all([
    prisma.chatReport.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.chatReport.count({ where }),
  ]);

  const userIds = [...new Set(rows.flatMap(r => [r.reporterId, r.reportedUserId, r.reviewedBy]))]
    .filter((x): x is string => !!x);
  const messageIds = rows.map(r => r.messageId).filter((x): x is string => !!x);
  const [users, messages, bookings] = rows.length
    ? await Promise.all([
        prisma.user.findMany({
          where: { id: { in: userIds } },
          select: { id: true, name: true, role: true },
        }),
        prisma.messages.findMany({
          where: { id: { in: messageIds } },
          select: { id: true, text: true, images: { select: { id: true }, take: 1 } },
        }),
        prisma.booking.findMany({
          where: { id: { in: rows.map(r => r.bookingId) } },
          select: { id: true, jobNumber: true },
        }),
      ])
    : [[], [], []];
  const userOf = new Map(users.map(u => [u.id, u]));
  const messageOf = new Map(messages.map(m => [m.id, m]));
  const jobOf = new Map(bookings.map(b => [b.id, b.jobNumber]));

  const data = rows.map(r => {
    const m = r.messageId ? messageOf.get(r.messageId) : undefined;
    return {
      id: r.id,
      reporter: userOf.get(r.reporterId) ?? null,
      reportedUser: userOf.get(r.reportedUserId) ?? null,
      bookingId: r.bookingId,
      jobNumber: jobOf.get(r.bookingId) ?? null,
      messageExcerpt: m?.text?.slice(0, EXCERPT_LENGTH) ?? (m?.images?.length ? '[photo]' : null),
      reason: r.reason,
      note: r.note,
      status: r.status,
      reviewNote: r.reviewNote,
      reviewedBy: (r.reviewedBy && userOf.get(r.reviewedBy)) || null,
      reviewedAt: r.reviewedAt,
      createdAt: r.createdAt,
    };
  });
  return { data, meta: { page, limit, total, totalPage: Math.ceil(total / limit) } };
};

/** open -> reviewed | actioned, reviewed -> actioned. */
const review = async (
  id: string,
  input: { status: 'reviewed' | 'actioned'; note?: string },
  actor: { userId: string; role: string },
) => {
  const current = await prisma.chatReport.findUnique({ where: { id } });
  if (!current) throw new AppError(httpStatus.NOT_FOUND, 'Report not found');
  const from = input.status === 'reviewed' ? ['open' as const] : ['open' as const, 'reviewed' as const];
  return prisma.$transaction(async tx => {
    const changed = await tx.chatReport.updateMany({
      where: { id, status: { in: from } },
      data: {
        status: input.status,
        reviewNote: input.note || current.reviewNote,
        reviewedBy: actor.userId,
        reviewedAt: new Date(),
      },
    });
    if (!changed.count) {
      throw new AppError(httpStatus.CONFLICT, `Report is already ${current.status}`);
    }
    await audit.record(
      {
        actorId: actor.userId,
        actorRole: actor.role,
        action: `chat_report.${input.status}`,
        entityType: 'chat_report',
        entityId: id,
        before: { status: current.status },
        after: { status: input.status },
        reason: input.note || null,
      },
      tx,
    );
    return { id, status: input.status };
  });
};

export const chatSafetyServices = { report, block, unblock, myBlocks, list, review };
