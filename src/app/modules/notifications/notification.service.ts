import httpStatus from 'http-status';
import AppError from 'app/error/AppError';
import prisma from 'app/shared/prisma';
import { emitToUser } from 'app/utils/socket';
import { sendPushToUser, PushChannel } from 'app/utils/push';
import {
  ICreateNotificationPayload,
  IGetNotificationsQuery,
} from './notification.interface';

type NotificationData = Record<string, unknown> | null | undefined;

/**
 * MA-3s: booking notifications carry the booking status for tap routing.
 * `data.bookingStatus` is always the booking's current status; `data.status`
 * is filled with it only when the caller did not set one (payment
 * notifications keep `status` as the payment outcome). Best effort: a failed
 * lookup leaves the data as given.
 */
const withBookingStatus = async (
  data: NotificationData,
): Promise<NotificationData> => {
  const bookingId = data?.bookingId;
  if (!data || typeof bookingId !== 'string' || data.bookingStatus !== undefined) {
    return data;
  }
  try {
    const booking = await (prisma as any).booking.findUnique({
      where: { id: bookingId },
      select: { status: true },
    });
    if (!booking?.status) return data;
    return {
      ...data,
      bookingStatus: booking.status,
      ...(data.status === undefined ? { status: booking.status } : {}),
    };
  } catch {
    return data;
  }
};

// P0-RT-5: types that already push through their own path (no double push).
const PUSH_SKIPPED_TYPES = new Set(['new_booking_available']);

const pushChannelOf = (type: string): PushChannel => {
  if (/^(chat|message|support)/.test(type)) return 'chat';
  if (/^(booking|payment)/.test(type)) return 'job';
  return 'system';
};

/**
 * Push for a stored notification: ids and a deep link only. The title is the
 * notification title; the body is generic because the message text can carry
 * names or amounts that must not show on a lock screen. The app refetches.
 */
const pushForNotification = (
  userId: string,
  type: string,
  title: string,
  data: NotificationData,
) => {
  if (PUSH_SKIPPED_TYPES.has(type)) return;
  const bookingId = typeof data?.bookingId === 'string' ? data.bookingId : '';
  const jobId = typeof data?.jobId === 'string' ? data.jobId : bookingId;
  sendPushToUser(userId, {
    channel: pushChannelOf(type),
    type,
    title,
    body: 'Open Borla Borla to see the details.',
    data: {
      ...(bookingId ? { bookingId } : {}),
      ...(jobId ? { jobId, deepLink: `borla://job/${jobId}` } : {}),
    },
  });
};

const createNotificationForUser = async (
  payload: ICreateNotificationPayload,
) => {
  const data = await withBookingStatus(payload.data as NotificationData);
  const notification = await (prisma as any).notification.create({
    data: {
      userId: payload.userId,
      type: payload.type,
      title: payload.title,
      message: payload.message,
      data: data || null,
    },
  });

  emitToUser(payload.userId, 'notification:new', {
    id: notification.id,
    userId: notification.userId,
    type: notification.type,
    title: notification.title,
    message: notification.message,
    data: notification.data,
    isRead: notification.isRead,
    createdAt: notification.createdAt,
    updatedAt: notification.updatedAt,
  });
  pushForNotification(payload.userId, payload.type, payload.title, data);

  return notification;
};

const createNotificationForUsers = async (
  userIds: string[],
  payload: Omit<ICreateNotificationPayload, 'userId'>,
) => {
  if (!userIds.length) return [];

  // One booking lookup for all recipients.
  const data = await withBookingStatus(payload.data as NotificationData);
  const notifications = await Promise.all(
    userIds.map(userId =>
      createNotificationForUser({
        userId,
        ...payload,
        data: data as ICreateNotificationPayload['data'],
      }),
    ),
  );

  return notifications;
};

const getMyNotifications = async (
  userId: string,
  query: IGetNotificationsQuery,
) => {
  const page = Number(query.page) > 0 ? Number(query.page) : 1;
  const limit = Number(query.limit) > 0 ? Number(query.limit) : 20;
  const skip = (page - 1) * limit;

  const whereClause: Record<string, unknown> = {
    userId,
  };

  if (query.isRead === 'true') {
    whereClause.isRead = true;
  } else if (query.isRead === 'false') {
    whereClause.isRead = false;
  }

  const [notifications, total, unreadCount] = await Promise.all([
    (prisma as any).notification.findMany({
      where: whereClause,
      orderBy: { createdAt: 'desc' },
      skip,
      take: limit,
    }),
    (prisma as any).notification.count({
      where: whereClause,
    }),
    (prisma as any).notification.count({
      where: {
        userId,
        isRead: false,
      },
    }),
  ]);

  return {
    notifications,
    meta: {
      page,
      limit,
      total,
      totalPage: Math.ceil(total / limit),
      unreadCount,
    },
  };
};

const markNotificationAsRead = async (
  userId: string,
  notificationId: string,
) => {
  // MA-3s: only the owner may mark it read; not-found and not-yours give the
  // same 404 so ids cannot be probed.
  const res = await (prisma as any).notification.updateMany({
    where: { id: notificationId, userId },
    data: { isRead: true },
  });
  if (res.count === 0) {
    throw new AppError(httpStatus.NOT_FOUND, 'Notification not found');
  }
  return (prisma as any).notification.findFirst({
    where: { id: notificationId, userId },
  });
};

const markAllNotificationsAsRead = async (userId: string) => {
  await (prisma as any).notification.updateMany({
    where: {
      userId,
      isRead: false,
    },
    data: {
      isRead: true,
    },
  });

  return {
    success: true,
  };
};

const notifyRiderSignup = async (params: { userId: string; name: string }) => {
  const { userId, name } = params;

  await notificationService.createNotificationForUser({
    userId,
    type: 'rider_signup_pending_approval',
    title: 'Rider Registration Submitted',
    message:
      'Your rider account has been created and is pending admin approval.',
    data: {
      riderUserId: userId,
    },
  });

  const admins = await prisma.user.findMany({
    where: {
      isDeleted: false,
      status: 'active',
      role: {
        in: ['admin', 'sub_admin', 'super_admin'],
      },
    },
    select: {
      id: true,
    },
  });

  await notificationService.createNotificationForUsers(
    admins.map(admin => admin.id),
    {
      type: 'new_rider_registration',
      title: 'New Rider Registration',
      message: `${name} registered as a rider and is waiting for approval.`,
      data: {
        riderUserId: userId,
        riderName: name,
      },
    },
  );
};

export const notificationService = {
  createNotificationForUser,
  createNotificationForUsers,
  getMyNotifications,
  markNotificationAsRead,
  markAllNotificationsAsRead,
  notifyRiderSignup,
};
