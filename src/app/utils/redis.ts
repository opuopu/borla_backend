import { createClient } from 'redis';
import config from '../config';

// P0-RT-4 (K21): Redis for the Socket.IO adapter (cross-pod rooms and
// broadcasts) and rider presence / last-known location (realtime-architecture
// section 3: "Redis serves the adapter, presence and last-known location,
// rate-limit counters and BullMQ queues; pods stay stateless").
//
// Without REDIS_URL (local development, tests) the server runs single-process
// with the in-memory adapter and in-memory presence. In production REDIS_URL
// is required: with several replicas, events would otherwise reach only the
// sockets on the same pod.

export type TRedis = ReturnType<typeof createClient>;

let main: TRedis | null = null;
let pub: TRedis | null = null;
let sub: TRedis | null = null;

const CONNECT_TIMEOUT_MS = 5_000;

const quietErrors = (client: TRedis, name: string) => {
  // node-redis reconnects by itself; log the class only (the URL may carry a
  // password).
  let last = 0;
  client.on('error', (error: Error) => {
    const now = Date.now();
    if (now - last > 30_000) {
      console.error(`Redis ${name} error:`, error?.name || 'Error');
      last = now;
    }
  });
};

/** Connects the three clients (commands, adapter publish, adapter subscribe). */
export const connectRedis = async (): Promise<{ pub: TRedis; sub: TRedis } | null> => {
  const url = config.redis_url;
  if (!url) {
    if (config.NODE_ENV === 'production') {
      throw new Error('REDIS_URL is required in production (Socket.IO adapter, presence)');
    }
    console.warn('REDIS_URL not set: single-process sockets and in-memory presence');
    return null;
  }
  if (main) return { pub: pub!, sub: sub! };
  const client = createClient({
    url,
    socket: { connectTimeout: CONNECT_TIMEOUT_MS },
  });
  quietErrors(client, 'commands');
  await client.connect();
  const p = client.duplicate();
  const s = client.duplicate();
  quietErrors(p, 'adapter-pub');
  quietErrors(s, 'adapter-sub');
  await Promise.all([p.connect(), s.connect()]);
  main = client;
  pub = p;
  sub = s;
  return { pub: p, sub: s };
};

/** Command client, or null when Redis is not configured or not connected. */
export const getRedis = (): TRedis | null => (main?.isReady ? main : null);

/** True when Redis is configured (even if momentarily disconnected). */
export const redisConfigured = () => !!main;

/** Ping with a bounded wait, for /health. */
export const pingRedis = async (timeoutMs = 2_000): Promise<'up' | 'down' | 'not_configured'> => {
  if (!main) return 'not_configured';
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      main.ping(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), timeoutMs);
      }),
    ]);
    return 'up';
  } catch {
    return 'down';
  } finally {
    if (timer) clearTimeout(timer);
  }
};

/** Closes all clients (graceful shutdown, after the socket server closed). */
export const closeRedis = async () => {
  const clients = [sub, pub, main].filter(Boolean) as TRedis[];
  main = pub = sub = null;
  await Promise.all(
    clients.map(c => c.quit().catch(() => c.destroy())),
  );
};
