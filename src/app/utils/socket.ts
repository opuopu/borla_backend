import { Server as HttpServer } from 'http';
import { Server, type Socket } from 'socket.io';
import jwt from 'jsonwebtoken';
import config from 'app/config';
import prisma from 'app/shared/prisma';
import { corsOrigin } from '../middleware/security';
import { emitToTargets, installStaffMask } from './socket.staffMask';
import { createAdapter } from '@socket.io/redis-adapter';
import { randomUUID } from 'node:crypto';
import { getRedis, TRedis } from './redis';
import { recordRiderMovement } from '../modules/cancellation/cancellation.movement';
import { riskHooks } from '../modules/risk/risk.hooks';
import {
  PRESENCE,
  readLastLocation,
  recordLastLocation,
  sweepOfflineRiders,
  touchRiderPresence,
} from './presence';
import { closeRiderShift, resumeRiderShift } from '../modules/riders/rider.shift';
import {
  LOCATION_LIMITS,
  RiderLocationTracker,
  distanceMeters,
  idleLocationPayloadSchema,
  locationPayloadSchema,
} from './riderLocation';

type IJwtSocketPayload = {
  userId: string;
  role?: string;
  exp?: number;
};

export class SocketAuthError extends Error {}

/**
 * K23 (P0-RT-1): the handshake applies the same account rules as REST `auth`
 * and sign-in: a session access token (has a role), a user who exists, is not
 * deleted or blocked, has a verified account and, for riders, is approved.
 * The role used for rooms is the stored one, not the token's.
 */
export const authenticateSocketToken = async (token: string | null) => {
  if (!token) throw new SocketAuthError('Unauthorized socket connection');
  let decoded: IJwtSocketPayload;
  try {
    decoded = jwt.verify(
      token,
      config.jwt_access_secret as string,
    ) as IJwtSocketPayload;
  } catch {
    throw new SocketAuthError('Unauthorized socket connection');
  }
  // OTP / reset tokens share the secret but carry no role.
  if (!decoded?.userId || !decoded.role) {
    throw new SocketAuthError('Unauthorized socket connection');
  }
  const user = await prisma.user.findUnique({
    where: { id: decoded.userId },
    select: {
      id: true,
      email: true,
      role: true,
      status: true,
      isDeleted: true,
      riderVerified: true,
      verification: { select: { status: true } },
    },
  });
  if (!user || user.isDeleted) throw new SocketAuthError('Account not found');
  if (user.status === 'blocked') throw new SocketAuthError('Account is blocked');
  if (!user.verification?.status) {
    throw new SocketAuthError('Account is not verified');
  }
  if (user.role === 'rider' && !user.riderVerified) {
    throw new SocketAuthError('Rider account is pending approval');
  }
  return {
    userId: user.id,
    email: user.email || '',
    role: String(user.role),
    exp: typeof decoded.exp === 'number' ? decoded.exp : undefined,
  };
};

type IBookingLocationPayload = {
  bookingId: string;
  latitude: number;
  longitude: number;
  heading?: number;
  speed?: number;
  accuracy?: number;
  timestamp?: string;
};

const ADMIN_SOCKET_ROLES = [
  'admin',
  'sub_admin',
  'super_admin',
] as const;

export const REALTIME_MONITOR_ADMINS_ROOM = 'admins:realtime-monitor';
// Every connected staff socket; support messages go here so all agents see
// them, not only the one admin who is a participant (K25).
export const ADMIN_SUPPORT_ROOM = 'admin:support';

const SUPPORT_CUSTOMER_ROLES = ['user', 'institute', 'rider'];

/**
 * P0-RT-6: transport settings from realtime-architecture section 3. A client
 * that misses pings for pingInterval + pingTimeout (45 s) is dropped; no
 * single packet may exceed 1 MB (Socket.IO's default, pinned here).
 */
export const SOCKET_TRANSPORT = {
  pingInterval: 25_000,
  pingTimeout: 20_000,
  maxHttpBufferSize: 1_000_000,
  connectTimeout: 10_000,
  /** Time for `server:shutdown` to reach clients before the transports close. */
  shutdownNoticeMs: 500,
} as const;

/*
 * Logging rule (K29, P0-RT-6): socket code logs no payloads, coordinates,
 * names, emails, phone numbers or tokens, and no per-connection or per-emit
 * lines. A user id appears only on a rejected or suspicious action (for
 * example a rejected location jump), never on routine traffic.
 */

const locationTracker = new RiderLocationTracker();
// In-memory fallback (no Redis: local development, tests). With Redis,
// presence lives in Redis and works across pods (P0-RT-4).
const riderOfflineTimers = new Map<string, NodeJS.Timeout>();
let shuttingDown = false;
let presenceSweeper: NodeJS.Timeout | null = null;
const POD_ID = randomUUID();

/** Refreshes a rider's presence key; errors only logged (best effort). */
const touchPresence = (riderId: string) => {
  const redis = getRedis();
  if (!redis || !riderId) return;
  touchRiderPresence(redis, riderId).catch(error =>
    console.error('Presence refresh failed:', (error as Error)?.name),
  );
};

const startPresenceSweeper = () => {
  if (presenceSweeper) return;
  presenceSweeper = setInterval(() => {
    const redis = getRedis();
    if (!redis || shuttingDown) return;
    sweepOfflineRiders(redis, markRiderOffline, POD_ID).catch(error =>
      console.error('Presence sweep failed:', (error as Error)?.name),
    );
  }, PRESENCE.SWEEP_EVERY_MS);
  presenceSweeper.unref?.();
};

const stopPresenceSweeper = () => {
  if (presenceSweeper) clearInterval(presenceSweeper);
  presenceSweeper = null;
};

const userSocketCount = (userId: string) =>
  io?.sockets.adapter.rooms.get(`user:${userId}`)?.size ?? 0;

/** K27: cancels a pending offline mark (rider reconnected). */
const cancelRiderOffline = (userId: string) => {
  const t = riderOfflineTimers.get(userId);
  if (t) clearTimeout(t);
  riderOfflineTimers.delete(userId);
};

/**
 * K27 (P0-RT-3): when a rider's last socket closes, wait OFFLINE_GRACE_MS
 * (a reconnect cancels it), then persist the last-known position, set
 * `onlineStatus: offline` (dispatch skips offline riders) and tell the admin
 * map. Only without Redis; with Redis the presence key and the sweeper do
 * this across pods (P0-RT-4).
 */
export const scheduleRiderOffline = (userId: string) => {
  if (!userId || userSocketCount(userId) > 0) return;
  cancelRiderOffline(userId);
  const timer = setTimeout(() => {
    riderOfflineTimers.delete(userId);
    if (userSocketCount(userId) > 0) return;
    void markRiderOffline(userId);
  }, LOCATION_LIMITS.OFFLINE_GRACE_MS);
  timer.unref?.();
  riderOfflineTimers.set(userId, timer);
};

export const markRiderOffline = async (userId: string) => {
  const redis = getRedis();
  const fromRedis = redis
    ? await readLastLocation(redis, userId).catch(() => null)
    : null;
  const last = fromRedis ?? locationTracker.lastKnown(userId);
  locationTracker.forget(userId);
  adminMapBuffer.delete(userId);
  try {
    await prisma.user.update({
      where: { id: userId },
      data: {
        onlineStatus: 'offline',
        ...(last
          ? { location: { type: 'Point', coordinates: [last.lng, last.lat] } }
          : {}),
      },
      select: { id: true },
    });
    await closeRiderShift(userId, 'disconnected'); // AP-16b (never throws)
    if (io) {
      emitToTargets(io, REALTIME_MONITOR_ADMINS_ROOM, 'realtime:rider:offline', {
        id: userId,
        timestamp: new Date().toISOString(),
      });
    }
  } catch (error) {
    console.error('Failed to mark rider offline:', (error as Error)?.name);
  }
};
const OBJECT_ID = /^[a-f0-9]{24}$/i;

/**
 * K12/K24 (P0-RT-2): a socket may join `chat:<id>` only if the user is a
 * participant of that chat, or is staff and the chat is a support chat (staff
 * read support chats over REST without being participants). Booking chats are
 * participants only.
 */
export const canJoinChat = async (
  userId: string,
  role: string,
  chatId: string,
) => {
  if (!userId || !OBJECT_ID.test(chatId)) return false;
  const chat = await prisma.chat.findUnique({
    where: { id: chatId },
    select: {
      participants: {
        select: { userId: true, user: { select: { role: true } } },
      },
    },
  });
  if (!chat) return false;
  if (chat.participants.some(p => p.userId === userId)) return true;
  if (!isAdminSocketRole(role)) return false;
  const roles = chat.participants.map(p => String(p.user?.role || ''));
  return (
    roles.some(r => SUPPORT_CUSTOMER_ROLES.includes(r)) &&
    roles.some(r => isAdminSocketRole(r))
  );
};

let io: Server | null = null;

const emitOperationSuccess = (
  socket: Parameters<Server['on']>[1] extends (arg: infer S) => any ? S : any,
  event: string,
  payload: Record<string, unknown>,
) => {
  socket.emit(`${event}:success`, {
    success: true,
    ...payload,
  });
};

const emitOperationFailure = (
  socket: Parameters<Server['on']>[1] extends (arg: infer S) => any ? S : any,
  event: string,
  message: string,
  payload: Record<string, unknown> = {},
) => {
  socket.emit(`${event}:failure`, {
    success: false,
    message,
    ...payload,
  });
};

/** Booking statuses in which the assigned rider sends `booking:location:update`. */
const JOB_LOCATION_STATUSES = [
  'accepted',
  'arrived_pickup',
  'garbage_ready',
  'garbage_collected',
  'payment_collected',
  'heading_to_station',
  'in_progress',
  'awaiting_payment',
] as const;

/**
 * Shared by the job and idle location handlers (P0-RT-4): last-known position
 * in Redis (hash + GEO) and a presence refresh at most every TOUCH_MIN_MS.
 */
const cacheRiderFix = (
  socket: Socket,
  riderId: string,
  lat: number,
  lng: number,
  now: number,
) => {
  const redis = getRedis();
  if (!redis) return;
  recordLastLocation(redis, riderId, lat, lng, now).catch(error =>
    console.error('Location cache failed:', (error as Error)?.name),
  );
  if (now - (Number(socket.data.lastPresenceTouch) || 0) >= PRESENCE.TOUCH_MIN_MS) {
    socket.data.lastPresenceTouch = now;
    touchPresence(riderId);
  }
};

/**
 * RT-S3 (realtime-architecture s. 9): the admin map gets one batch every
 * ADMIN_MAP_BATCH_MS instead of a packet per rider position. Per-pod buffer,
 * riderId -> latest item; a rider going offline is dropped from it.
 */
type AdminMapItem = {
  id: string;
  name: string | null;
  avatar: string | null;
  vehicleType: string | null;
  status: 'Busy' | 'Available' | 'Paused';
  mapStatus: 'active' | 'available' | 'pending';
  latitude: number;
  longitude: number;
  heading: number | null;
  bookingId: string | null;
  bookingStatus?: string;
  timestamp: string;
  receivedAt: string;
};
const adminMapBuffer = new Map<string, AdminMapItem>();
let adminMapTimer: NodeJS.Timeout | null = null;

const flushAdminMapBatch = () => {
  if (!io || adminMapBuffer.size === 0) return;
  const items = Array.from(adminMapBuffer.values());
  adminMapBuffer.clear();
  emitToTargets(io, REALTIME_MONITOR_ADMINS_ROOM, 'rider.location.batch', { items });
};

const startAdminMapBatcher = () => {
  if (adminMapTimer) return;
  adminMapTimer = setInterval(flushAdminMapBatch, LOCATION_LIMITS.ADMIN_MAP_BATCH_MS);
  adminMapTimer.unref?.();
};

const stopAdminMapBatcher = () => {
  if (adminMapTimer) clearInterval(adminMapTimer);
  adminMapTimer = null;
  adminMapBuffer.clear();
};

/** Shared: one rider point to the admin map (name/avatar loaded once per socket). */
const emitRiderLocationToAdmins = async (
  socket: Socket,
  riderId: string,
  point: {
    status: 'Busy' | 'Available' | 'Paused';
    mapStatus: 'active' | 'available' | 'pending';
    latitude: number;
    longitude: number;
    bookingId: string | null;
    bookingStatus?: string;
    heading?: number | null;
    timestamp: string;
  },
) => {
  if (!socket.data.riderProfile) {
    socket.data.riderProfile = await prisma.user.findUnique({
      where: { id: riderId },
      select: { name: true, profilePicture: true, vehicleType: true },
    });
  }
  const profile = socket.data.riderProfile as {
    name?: string | null;
    profilePicture?: string | null;
    vehicleType?: string | null;
  } | null;

  // RT-S3: buffered per pod, flushed as `rider.location.batch` every
  // ADMIN_MAP_BATCH_MS; the latest packet per rider wins.
  adminMapBuffer.set(riderId, {
    id: riderId,
    name: profile?.name ?? null,
    avatar: profile?.profilePicture || null,
    vehicleType: profile?.vehicleType ?? null,
    heading: null,
    ...point,
    receivedAt: point.timestamp,
  });
};

/**
 * RT-S1: an idle rider's availability and whether a job is active, cached on
 * the socket and re-read at most every IDLE_STATE_CACHE_MS (the job handler
 * clears the cache so the next idle packet re-checks).
 */
const readIdleRiderState = async (socket: Socket, riderId: string, now: number) => {
  const cached = socket.data.idleState as
    | { availability: string | null; onJob: boolean; at: number }
    | undefined;
  if (cached && now - cached.at < LOCATION_LIMITS.IDLE_STATE_CACHE_MS) return cached;
  const [user, job] = await Promise.all([
    prisma.user.findUnique({
      where: { id: riderId },
      select: { riderAvailability: true, onlineStatus: true },
    }),
    prisma.booking.findFirst({
      where: { riderId, status: { in: [...JOB_LOCATION_STATUSES] } },
      select: { id: true },
    }),
  ]);
  const next = {
    // Same rule as dispatch (dispatch.service evaluate): no stored choice =
    // legacy toggle, online counts as available.
    availability: user?.riderAvailability
      ? String(user.riderAvailability)
      : user?.onlineStatus === 'online'
        ? 'available'
        : null,
    onJob: !!job,
    at: now,
  };
  socket.data.idleState = next;
  return next;
};

const getSocketToken = (socket: any): string | null => {
  const authToken = socket?.handshake?.auth?.token;
  const headerToken = socket?.handshake?.headers?.authorization;

  if (typeof authToken === 'string' && authToken.trim()) {
    return authToken.trim().replace(/^Bearer\s+/i, '');
  }

  if (typeof headerToken === 'string' && headerToken.trim()) {
    return headerToken.trim().replace(/^Bearer\s+/i, '');
  }

  return null;
};


const isAdminSocketRole = (role: unknown) => {
  return typeof role === 'string' && ADMIN_SOCKET_ROLES.includes(role as any);
};

export const initializeSocket = (
  server: HttpServer,
  redisClients?: { pub: TRedis; sub: TRedis } | null,
) => {
  if (io) return io;

  shuttingDown = false;
  io = new Server(server, {
    // Same allow-list as REST (K29: was '*' with credentials).
    cors: { origin: corsOrigin(), credentials: true },
    pingInterval: SOCKET_TRANSPORT.pingInterval,
    pingTimeout: SOCKET_TRANSPORT.pingTimeout,
    maxHttpBufferSize: SOCKET_TRANSPORT.maxHttpBufferSize,
    connectTimeout: SOCKET_TRANSPORT.connectTimeout,
  });
  // K21 (P0-RT-4): rooms, broadcasts, disconnectSockets and fetchSockets work
  // across pods through Redis pub/sub. Without Redis: in-memory (one process).
  if (redisClients) {
    io.adapter(createAdapter(redisClients.pub, redisClients.sub));
    startPresenceSweeper();
  }
  startAdminMapBatcher();

  io.use(async (socket, next) => {
    try {
      const session = await authenticateSocketToken(getSocketToken(socket));
      socket.user = {
        _id: session.userId,
        email: session.email,
        role: session.role,
      };
      socket.data.tokenExp = session.exp;
      return next();
    } catch (error) {
      return next(
        new Error(
          error instanceof SocketAuthError
            ? error.message
            : 'Unauthorized socket connection',
        ),
      );
    }
  });

  io.on('connection', socket => {
    const userId = String(socket.user?._id || '');
    const socketRole = String(socket.user?.role || '');
    // P2-CX-3: staff sockets get masked phones; must run before any join.
    if (isAdminSocketRole(socketRole)) installStaffMask(socket);

    // Disconnect when the access token expires; the client refreshes and
    // reconnects with the new token (realtime-architecture section 4).
    const exp = socket.data.tokenExp as number | undefined;
    const expiryTimer = exp
      ? setTimeout(
          () => {
            socket.emit('session:expired', {});
            socket.disconnect(true);
          },
          // setTimeout overflows above ~24.8 days; long tokens are re-checked on reconnect.
          Math.min(Math.max(exp * 1000 - Date.now(), 0), 2_147_000_000),
        )
      : null;
    socket.on('disconnect', () => {
      if (expiryTimer) clearTimeout(expiryTimer);
    });
    if (userId) {
      socket.join(`user:${userId}`);
      if (socketRole === 'rider') {
        cancelRiderOffline(userId); // K27 (in-memory fallback)
        touchPresence(userId);
        void resumeRiderShift(userId); // AP-16b
        // Keeps the rider online while this socket is open (idle riders too).
        const touch = setInterval(() => touchPresence(userId), PRESENCE.TOUCH_EVERY_MS);
        touch.unref?.();
        socket.on('disconnect', () => clearInterval(touch));
      }
      emitOperationSuccess(socket, 'socket:connection', {
        userId,
      });
    }

    if (isAdminSocketRole(socketRole)) {
      socket.join(REALTIME_MONITOR_ADMINS_ROOM);
      socket.join(ADMIN_SUPPORT_ROOM);
    }

    socket.on('chat:join', async (rawChatId: unknown) => {
      // Flutter sends a one-element Set (arrives as an array).
      const chatId = String(
        Array.isArray(rawChatId) ? rawChatId[0] ?? '' : rawChatId ?? '',
      ).trim();
      try {
        if (!chatId) {
          emitOperationFailure(socket, 'chat:join', 'chatId is required');
          return;
        }

        if (!(await canJoinChat(userId, socketRole, chatId))) {
          emitOperationFailure(
            socket,
            'chat:join',
            'You are not a participant of this chat',
            { chatId },
          );
          return;
        }

        socket.join(`chat:${chatId}`);

        emitOperationSuccess(socket, 'chat:join', {
          chatId,
          userId,
        });
      } catch (_error) {
        emitOperationFailure(socket, 'chat:join', 'Failed to join chat room', {
          chatId,
        });
      }
    });

    socket.on('chat:leave', (chatId: string) => {
      try {
        if (!chatId || !String(chatId).trim()) {
          emitOperationFailure(socket, 'chat:leave', 'chatId is required');
          return;
        }

        socket.leave(`chat:${chatId}`);
        emitOperationSuccess(socket, 'chat:leave', {
          chatId,
          userId,
        });
      } catch (_error) {
        emitOperationFailure(
          socket,
          'chat:leave',
          'Failed to leave chat room',
          { chatId },
        );
      }
    });

    socket.on(
      'chat:typing',
      (payload: { chatId: string; isTyping: boolean }) => {
        try {
          if (!payload?.chatId || !String(payload.chatId).trim()) {
            emitOperationFailure(socket, 'chat:typing', 'chatId is required');
            return;
          }

          // K24: only into a chat room this socket was allowed to join.
          if (!socket.rooms.has(`chat:${payload.chatId}`)) {
            emitOperationFailure(
              socket,
              'chat:typing',
              'Join the chat before sending typing state',
              { chatId: payload.chatId },
            );
            return;
          }

          socket.to(`chat:${payload.chatId}`).emit('chat:typing', {
            chatId: payload.chatId,
            userId,
            isTyping: !!payload.isTyping,
          });

          emitOperationSuccess(socket, 'chat:typing', {
            chatId: payload.chatId,
            userId,
            isTyping: !!payload.isTyping,
          });
        } catch (_error) {
          emitOperationFailure(
            socket,
            'chat:typing',
            'Failed to send typing state',
            {
              chatId: payload?.chatId || null,
            },
          );
        }
      },
    );

    socket.on(
      'booking:location:update',
      async (rawPayload: unknown) => {
        const payload = rawPayload as IBookingLocationPayload | undefined;
        try {
          if (socket.user?.role !== 'rider') {
            emitOperationFailure(
              socket,
              'booking:location:update',
              'Only riders can send booking location updates',
            );
            return;
          }

          // K26: validate the whole packet (ranges, types, sizes).
          const parsed = locationPayloadSchema.safeParse(rawPayload);
          if (!parsed.success) {
            emitOperationFailure(
              socket,
              'booking:location:update',
              'Valid bookingId, latitude and longitude are required',
            );
            return;
          }
          const loc = parsed.data;
          const now = Date.now();

          // K26: drop packets that come too fast; reject impossible jumps.
          const verdict = locationTracker.check(
            userId,
            loc.latitude,
            loc.longitude,
            now,
          );
          if (verdict === 'throttled') return; // coalesced, no ack
          if (verdict === 'jump') {
            console.warn(`Location jump rejected for rider ${userId}`);
            // P2-RSK-1: impossible-speed signal (never throws, not awaited).
            const prevPoint = locationTracker.lastKnown(userId);
            if (prevPoint) {
              void riskHooks.onJump({
                riderId: userId,
                bookingId: loc.bookingId,
                distanceM: distanceMeters(prevPoint, { lat: loc.latitude, lng: loc.longitude }),
                dtMs: now - prevPoint.at,
                now,
              });
            }
            emitOperationFailure(
              socket,
              'booking:location:update',
              'Location rejected: impossible movement',
              { bookingId: loc.bookingId },
            );
            return;
          }

          // K26: booking assignment cached for BOOKING_CACHE_MS, not read per packet.
          const cached = locationTracker.getBooking(loc.bookingId, now);
          let booking: {
            id: string;
            userId: string;
            riderId: string | null;
            status: string;
          } | null = cached ? { id: loc.bookingId, ...cached } : null;
          if (!booking) {
            booking = await prisma.booking.findUnique({
              where: { id: loc.bookingId },
              select: {
                id: true,
                userId: true,
                riderId: true,
                status: true,
              },
            });
            if (booking) {
              locationTracker.setBooking(booking.id, booking, now);
            }
          }

          if (!booking) {
            emitOperationFailure(
              socket,
              'booking:location:update',
              'Booking not found',
              { bookingId: loc.bookingId },
            );
            return;
          }

          if (booking.riderId !== userId) {
            emitOperationFailure(
              socket,
              'booking:location:update',
              'You are not assigned to this booking',
              { bookingId: loc.bookingId },
            );
            return;
          }

          if (
            !(JOB_LOCATION_STATUSES as readonly string[]).includes(booking.status)
          ) {
            emitOperationFailure(
              socket,
              'booking:location:update',
              `Cannot send location update for booking status: ${booking.status}`,
              { bookingId: loc.bookingId, status: booking.status },
            );
            return;
          }

          locationTracker.accept(userId, loc.latitude, loc.longitude, now);
          // P2-RSK-1: reported mock location (never throws, not awaited).
          if (loc.isMockLocation === true) {
            void riskHooks.onMockLocation({ riderId: userId, bookingId: booking.id, now });
          }
          // RT-S1: the idle feed re-checks the job state on its next packet.
          socket.data.idleState = undefined;
          // P0-RT-4: last-known position in Redis (hash + GEO) for every pod.
          cacheRiderFix(socket, userId, loc.latitude, loc.longitude, now);
          // Server time is authoritative; the client's own time is kept apart.
          const receivedAt = new Date(now).toISOString();

          emitToUser(booking.userId, 'booking:location:update', {
            bookingId: booking.id,
            riderId: userId,
            userId: booking.userId,
            status: booking.status,
            location: {
              type: 'Point',
              coordinates: [loc.longitude, loc.latitude],
            },
            latitude: loc.latitude,
            longitude: loc.longitude,
            heading: loc.heading ?? null,
            speed: loc.speed ?? null,
            accuracy: loc.accuracy ?? null,
            timestamp: receivedAt,
            receivedAt,
            clientTimestamp: loc.timestamp ?? null,
          });

          // K26: last-known position persisted at most every DB_WRITE_INTERVAL_MS
          // (dispatch reads it), not per packet.
          const dbWriteTaken = locationTracker.takeDbWrite(userId, now);
          if (dbWriteTaken) {
            await prisma.user.update({
              where: { id: userId },
              data: {
                location: {
                  type: 'Point',
                  coordinates: [loc.longitude, loc.latitude],
                },
                onlineStatus: 'online',
              },
              select: { id: true },
            });
          }

          // P1-DSP-6 (CD-72): GPS movement evidence for an accepted job (largest
          // distance from the accept position), written with the same throttle.
          if (booking.status === 'accepted' && dbWriteTaken) {
            await recordRiderMovement(booking.id, userId, loc.latitude, loc.longitude).catch(
              error => console.error('Movement evidence failed:', (error as Error)?.name),
            );
          }

          await emitRiderLocationToAdmins(socket, userId, {
            status: 'Busy',
            mapStatus: 'active',
            latitude: loc.latitude,
            longitude: loc.longitude,
            bookingId: booking.id,
            bookingStatus: booking.status,
            heading: loc.heading ?? null,
            timestamp: receivedAt,
          });

          emitOperationSuccess(socket, 'booking:location:update', {
            bookingId: booking.id,
            userId: booking.userId,
            riderId: userId,
            status: booking.status,
          });
        } catch (_error) {
          emitOperationFailure(
            socket,
            'booking:location:update',
            'Failed to send booking location update',
            { bookingId: payload?.bookingId || null },
          );
        }
      },
    );

    /**
     * RT-S1 (realtime-architecture s. 9): an online rider with no active job
     * sends a position every 30-60 s so dispatch ranks by where the rider is,
     * not where the last job ended. No customer emit. Packets from a rider on
     * a job are refused (`ON_JOB`): the job feed handles them.
     */
    socket.on('rider:location:update', async (rawPayload: unknown) => {
      const EVENT = 'rider:location:update';
      try {
        if (socket.user?.role !== 'rider') {
          emitOperationFailure(socket, EVENT, 'Only riders can send location updates');
          return;
        }
        const parsed = idleLocationPayloadSchema.safeParse(rawPayload);
        if (!parsed.success) {
          emitOperationFailure(socket, EVENT, 'Valid latitude and longitude are required');
          return;
        }
        const loc = parsed.data;
        const now = Date.now();

        const verdict = locationTracker.check(
          userId,
          loc.latitude,
          loc.longitude,
          now,
          LOCATION_LIMITS.IDLE_MIN_INTERVAL_MS,
        );
        if (verdict === 'throttled') return; // coalesced, no ack
        if (verdict === 'jump') {
          console.warn(`Location jump rejected for rider ${userId}`);
          emitOperationFailure(socket, EVENT, 'Location rejected: impossible movement');
          return;
        }

        const state = await readIdleRiderState(socket, userId, now);
        if (state.onJob) {
          emitOperationFailure(socket, EVENT, 'Rider is on a job; job location applies', {
            code: 'ON_JOB',
          });
          return;
        }
        if (state.availability !== 'available' && state.availability !== 'paused') {
          emitOperationFailure(socket, EVENT, 'Rider is offline', { code: 'OFFLINE' });
          return;
        }

        locationTracker.accept(userId, loc.latitude, loc.longitude, now);
        cacheRiderFix(socket, userId, loc.latitude, loc.longitude, now);
        const receivedAt = new Date(now).toISOString();

        // Dispatch reads `user.location`; persisted at most every 60 s.
        if (
          locationTracker.takeDbWrite(userId, now, LOCATION_LIMITS.IDLE_DB_WRITE_INTERVAL_MS)
        ) {
          await prisma.user.update({
            where: { id: userId },
            data: {
              location: { type: 'Point', coordinates: [loc.longitude, loc.latitude] },
              onlineStatus: 'online',
            },
            select: { id: true },
          });
        }

        const available = state.availability === 'available';
        await emitRiderLocationToAdmins(socket, userId, {
          status: available ? 'Available' : 'Paused',
          mapStatus: available ? 'available' : 'pending',
          latitude: loc.latitude,
          longitude: loc.longitude,
          bookingId: null,
          timestamp: receivedAt,
        });

        emitOperationSuccess(socket, EVENT, { riderId: userId, receivedAt });
      } catch (_error) {
        emitOperationFailure(socket, EVENT, 'Failed to send location update');
      }
    });

    socket.on('disconnect', reason => {
      emitOperationSuccess(socket, 'socket:disconnect', {
        userId,
        reason,
      });
      // K27: a rider with no socket left goes offline after the grace period.
      // With Redis the presence key simply expires (a socket on another pod
      // keeps it alive) and the sweeper marks the rider offline. Not during a
      // shutdown: the rider reconnects to another pod.
      if (socketRole === 'rider' && !shuttingDown && !getRedis()) {
        scheduleRiderOffline(userId);
      }
    });
  });

  return io;
};

export const getIO = () => {
  if (!io) {
    throw new Error('Socket server has not been initialized');
  }

  return io;
};

export const emitToUser = (
  userId: string,
  event: string,
  payload: Record<string, unknown>,
) => {
  if (!io || !userId) return 0;

  const room = `user:${userId}`;
  // Sockets on this pod only (the emit itself reaches every pod via Redis).
  const connectedSocketCount = io.sockets.adapter.rooms.get(room)?.size || 0;
  emitToTargets(io, room, event, payload);
  return connectedSocketCount;
};

/**
 * P0-RT-6: graceful shutdown of the realtime layer. Tells every client
 * `server:shutdown` (reconnect), waits briefly so the notice is flushed, then
 * closes the sockets without a Socket.IO disconnect packet, so clients see a
 * transport close and reconnect on their own (to another pod). Pending
 * rider-offline timers are dropped: a deploy is not the rider going offline.
 * `io.close()` also stops the HTTP server from accepting connections and
 * resolves when in-flight requests have finished.
 */
export const closeSocketServer = async (): Promise<boolean> => {
  if (!io) return false;
  shuttingDown = true;
  stopPresenceSweeper();
  stopAdminMapBatcher();
  riderOfflineTimers.forEach(t => clearTimeout(t));
  riderOfflineTimers.clear();
  const server = io;
  server.emit('server:shutdown', { reconnect: true });
  await new Promise(resolve =>
    setTimeout(resolve, SOCKET_TRANSPORT.shutdownNoticeMs),
  );
  await server.close();
  io = null;
  return true;
};

export type TSessionRevokeReason =
  | 'blocked'
  | 'deleted'
  | 'role_changed'
  | 'account_changed'
  | 'logout';

/**
 * K23 (P0-RT-1): closes every live socket of a user (block, delete, role or
 * access change, logout). The client gets `session:revoked` first. Reconnects
 * go through the handshake checks again. Cluster-wide through the Redis
 * adapter (P0-RT-4); single process without Redis.
 */
export const disconnectUser = (userId: string, reason: TSessionRevokeReason) => {
  if (!io || !userId) return;
  const room = `user:${userId}`;
  io.to(room).emit('session:revoked', { reason });
  io.in(room).disconnectSockets(true);
};

/**
 * K25 (P0-RT-2): one emit to several rooms. Socket.IO delivers it once per
 * socket even when a socket is in more than one of the rooms, so a receiver in
 * both `chat:<id>` and `user:<id>` gets the message once.
 */
export const emitToRooms = (
  rooms: string[],
  event: string,
  payload: Record<string, unknown>,
) => {
  const targets = Array.from(new Set(rooms.filter(Boolean)));
  if (!io || !targets.length) return;
  emitToTargets(io, targets, event, payload);
};

export const emitToChat = (
  chatId: string,
  event: string,
  payload: Record<string, unknown>,
) => {
  if (!io || !chatId) return;
  emitToTargets(io, `chat:${chatId}`, event, payload);
};
