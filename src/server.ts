import { Server } from 'http';
import app from './app';
import config from './app/config';
import colors from 'colors';
import prisma from '@app/shared/prisma';
import { defaultTask } from '@app/utils/defaultTask';
import { describeError } from '@app/utils/safeLog';
import { closeSocketServer, initializeSocket } from '@app/utils/socket';
import { closeRedis, connectRedis } from '@app/utils/redis';
import {
  startOfferTimers,
  stopOfferTimers,
} from '@app/modules/dispatch/offerTimers';
import {
  startLateRiderTimers,
  stopLateRiderTimers,
} from '@app/modules/dispatch/lateRiderTimers';
import {
  startRiderSearchJob,
  stopRiderSearchJob,
} from '@app/modules/cron/riderSearchCron';
import { startMoneyJobs, stopMoneyJobs } from '@app/modules/cron/moneyCron';
import { warnIfDerivedKey } from '@app/modules/auth/twofactor.totp';
import { initCrashReporting, reportFatal } from '@app/utils/crashReporting';
import { initFileStore } from '@app/utils/fileStore';

// P0-RT-6: must stay below the pod's terminationGracePeriodSeconds (30 s).
const SHUTDOWN_TIMEOUT_MS = 25_000;

let server: Server | undefined;
let currentPort: number = Number(config.port) || 5000;
let portCount = 0;
let shuttingDown = false;

function listen() {
  const candidate = app.listen(currentPort, config?.ip as string);
  // Longer than common proxy/client idle timeouts so kept-alive sockets are not closed first.
  candidate.keepAliveTimeout = 65000;
  candidate.headersTimeout = 66000;

  // Socket, cron and seed start only once a port is bound, so a port retry
  // does not attach Socket.IO to a server that never listened.
  candidate.once('listening', () => {
    server = candidate;
    console.log(
      colors.italic.green.bold(
        `💫 Simple Server Listening on  http://${config?.ip}:${currentPort} `,
      ),
    );
    // E2E-34: outside production, pick local disk when S3 is absent or refused.
    void initFileStore().catch(() => undefined);
    // P0-RT-4: Redis first, so the socket server starts with the cross-pod
    // adapter. Production without Redis fails fast (see utils/redis.ts).
    connectRedis()
      .then(redisClients => {
        initializeSocket(candidate, redisClients);
        // P1-DSP-2: offer timeouts (BullMQ on Redis; in-process without).
        startOfferTimers();
        startLateRiderTimers();
        startRiderSearchJob();
        startMoneyJobs();
        defaultTask();
      })
      .catch(error => {
        console.error('❌ Redis connection failed:', describeError(error));
        void shutdown('redis unavailable', 1);
      });
  });

  candidate.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE' && !server) {
      if (portCount < 10) {
        console.warn(
          `⚠️  Port ${currentPort} is in use. Trying next port...`.yellow,
        );
        currentPort++;
        portCount++;
        listen();
        return;
      }
      console.error('❌ Max retries reached. Could not start server.'.red);
      process.exit(1);
    }
    console.error('❌ Server error:', describeError(err));
    void shutdown('server error', 1);
  });
}

/**
 * P0-RT-6 graceful shutdown (realtime-architecture section 3): stop the cron,
 * tell socket clients to reconnect and close the sockets, stop accepting HTTP
 * connections and let in-flight requests finish, then disconnect Prisma.
 * A timer forces the exit if any step hangs.
 */
async function shutdown(reason: string, exitCode: number) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Shutting down (${reason})...`);

  const force = setTimeout(() => {
    console.error('Graceful shutdown timed out; forcing exit');
    server?.closeAllConnections();
    process.exit(exitCode || 1);
  }, SHUTDOWN_TIMEOUT_MS);
  force.unref();

  try {
    const closeHttp = async () => {
      const s = server;
      if (!s) return;
      // io.close() also closes the HTTP server it is attached to.
      const socketClosed = await closeSocketServer();
      if (!socketClosed && s.listening) {
        await new Promise<void>(resolve => s.close(() => resolve()));
      }
    };
    await Promise.all([
      stopRiderSearchJob(),
      stopMoneyJobs(),
      stopOfferTimers(),
      stopLateRiderTimers(),
      closeHttp(),
    ]);
    await Promise.all([prisma.$disconnect(), closeRedis()]);
  } catch (error) {
    console.error('Error during shutdown:', describeError(error));
    exitCode = exitCode || 1;
  }
  clearTimeout(force);
  process.exit(exitCode);
}

initCrashReporting(); // MA-4c: no-op without SENTRY_DSN
warnIfDerivedKey();
listen();

process.on('SIGTERM', () => void shutdown('SIGTERM', 0));
process.on('SIGINT', () => void shutdown('SIGINT', 0));

process.on('unhandledRejection', err => {
  console.error('😈 Unhandled rejection, shutting down:', describeError(err));
  void reportFatal(err).finally(() => shutdown('unhandledRejection', 1));
});

process.on('uncaughtException', err => {
  // Prisma error stacks start with the message, which repeats query arguments.
  const stack = err?.name?.startsWith('PrismaClient') ? undefined : err?.stack;
  console.error('😈 Uncaught exception, shutting down:', {
    ...describeError(err),
    stack,
  });
  void reportFatal(err).finally(() => shutdown('uncaughtException', 1));
});
