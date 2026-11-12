import prisma from '@app/shared/prisma';
import { pingRedis } from '@app/utils/redis';

export type THealthCheck = 'up' | 'down';

export type THealthStatus = {
  status: 'ok' | 'degraded';
  uptimeSeconds: number;
  timestamp: string;
  checks: {
    database: THealthCheck;
    // P0-RT-4: 'not_configured' when the server runs without Redis (dev).
    redis: THealthCheck | 'not_configured';
  };
};

const DB_PING_TIMEOUT_MS = 2000;

// Pings MongoDB with a bounded wait so a slow or unreachable database makes the
// probe fail fast instead of hanging. Redis is pinged the same way (P0-RT-4).
// Error details are never returned to the caller.
const pingDatabase = async (): Promise<THealthCheck> => {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error('database ping timed out')),
      DB_PING_TIMEOUT_MS,
    );
  });
  try {
    await Promise.race([prisma.$runCommandRaw({ ping: 1 }), timeout]);
    return 'up';
  } catch {
    return 'down';
  } finally {
    if (timer) clearTimeout(timer);
  }
};

const getHealth = async (): Promise<THealthStatus> => {
  const [database, redis] = await Promise.all([pingDatabase(), pingRedis()]);
  return {
    status: database === 'up' && redis !== 'down' ? 'ok' : 'degraded',
    uptimeSeconds: Math.round(process.uptime()),
    timestamp: new Date().toISOString(),
    checks: { database, redis },
  };
};

export const healthService = { getHealth };
