// P0-RT-4 (K21, K27): two Socket.IO servers sharing one Redis behave as one
// cluster, and Redis presence marks a rider offline once its key expires.
// Runs only with TEST_REDIS_URL (e.g. redis://127.0.0.1:6379/15); skipped
// otherwise (CI has no Redis). Uses raw WebSocket frames, no client library.
import http from 'node:http';
import { AddressInfo } from 'node:net';
import WebSocket from 'ws';
import { Server } from 'socket.io';
import { createClient } from 'redis';
import { createAdapter } from '@socket.io/redis-adapter';
import {
  ONLINE_RIDERS_SET,
  isRiderOnline,
  presenceKey,
  readLastLocation,
  recordLastLocation,
  sweepOfflineRiders,
  touchRiderPresence,
} from '../src/app/utils/presence';

const url = process.env.TEST_REDIS_URL;
const maybe = url ? describe : describe.skip;

type Client = ReturnType<typeof createClient>;

maybe('Redis adapter and presence (integration)', () => {
  const clients: Client[] = [];
  const servers: Server[] = [];
  const https: http.Server[] = [];
  let redis: Client;

  const newClient = async () => {
    const c = createClient({ url });
    await c.connect();
    clients.push(c);
    return c;
  };

  const newIo = async () => {
    const httpServer = http.createServer();
    await new Promise<void>(r => httpServer.listen(0, '127.0.0.1', () => r()));
    const io = new Server(httpServer);
    io.adapter(createAdapter(await newClient(), await newClient()));
    io.on('connection', s => s.join('user:rider-1'));
    servers.push(io);
    https.push(httpServer);
    return { io, port: (httpServer.address() as AddressInfo).port };
  };

  // Connects a raw Engine.IO v4 websocket and completes the Socket.IO connect.
  const connectRaw = (port: number) =>
    new Promise<{ ws: WebSocket; frames: string[] }>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/socket.io/?EIO=4&transport=websocket`);
      const frames: string[] = [];
      ws.on('message', d => {
        const f = d.toString();
        frames.push(f);
        if (f.startsWith('0')) ws.send('40');
        if (f.startsWith('2')) ws.send('3'); // engine ping -> pong
        if (f.startsWith('40')) resolve({ ws, frames });
      });
      ws.on('error', reject);
    });

  const waitFor = async (check: () => boolean, ms = 3000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (check()) return;
      await new Promise(r => setTimeout(r, 25));
    }
    throw new Error('timed out');
  };

  beforeAll(async () => {
    redis = await newClient();
  });

  afterAll(async () => {
    await Promise.all(servers.map(io => io.close()));
    https.forEach(h => h.closeAllConnections?.());
    await redis.del([presenceKey('rider-1'), presenceKey('rider-2'), ONLINE_RIDERS_SET, 'rider:loc:rider-1', 'presence:sweep:lock']);
    await redis.zRem('riders:geo', ['rider-1']);
    await Promise.all(clients.map(c => c.quit().catch(() => undefined)));
  });

  it('an emit on pod A reaches a socket connected to pod B', async () => {
    const a = await newIo();
    const b = await newIo();
    const { frames } = await connectRaw(b.port);
    // Let the subscription settle, then emit from the other server.
    await new Promise(r => setTimeout(r, 200));
    a.io.to('user:rider-1').emit('cluster:test', { from: 'A' });
    await waitFor(() => frames.some(f => f === '42["cluster:test",{"from":"A"}]'));
  });

  it('disconnectSockets on pod A closes the socket on pod B', async () => {
    const a = servers[0];
    const b = servers[1];
    const { ws } = await connectRaw((https[1].address() as AddressInfo).port);
    let closed = false;
    ws.on('close', () => (closed = true));
    await new Promise(r => setTimeout(r, 200));
    const before = (await b.in('user:rider-1').fetchSockets()).length;
    expect(before).toBeGreaterThan(0);
    a.in('user:rider-1').disconnectSockets(true);
    await waitFor(() => closed);
  });

  it('presence: touched rider is online; an expired one is swept offline once', async () => {
    await touchRiderPresence(redis, 'rider-1');
    await touchRiderPresence(redis, 'rider-2');
    expect(await isRiderOnline(redis, 'rider-1')).toBe(true);
    expect(Number(await redis.ttl(presenceKey('rider-1')))).toBeGreaterThan(80);

    // rider-2 has no socket anywhere: its key expires.
    await redis.del(presenceKey('rider-2'));
    await redis.del('presence:sweep:lock');
    const offline: string[] = [];
    const swept = await sweepOfflineRiders(redis, async id => void offline.push(id), 'pod-a');
    expect(swept).toEqual(['rider-2']);
    expect(offline).toEqual(['rider-2']);
    expect(await redis.sIsMember(ONLINE_RIDERS_SET, 'rider-1')).toBeTruthy();

    // The lock stops a second pod sweeping at the same time.
    expect(await sweepOfflineRiders(redis, async () => undefined, 'pod-b')).toEqual([]);
  });

  it('last-known location round-trips through Redis', async () => {
    await recordLastLocation(redis, 'rider-1', 5.6037, -0.187, 1_700_000_000_000);
    await expect(readLastLocation(redis, 'rider-1')).resolves.toEqual({
      lat: 5.6037,
      lng: -0.187,
      receivedAt: 1_700_000_000_000,
    });
  });
});
