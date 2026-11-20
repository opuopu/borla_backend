// P2-CX-3 (CD-85): realtime payloads to staff sockets have phones masked; customers
// and riders get the payload unchanged, also when they share a room with staff.
// Real Socket.IO server and raw protocol clients (no socket.io-client dependency).
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Server, type Socket } from 'socket.io';
import WebSocket from 'ws';
import { emitToTargets, installStaffMask } from '@app/utils/socket.staffMask';
import { hasPhoneField } from '@app/middleware/maskStaffPhones';

const FULL = '0241234567';
const MASKED = '******4567';
const STAFF_ROLES = ['admin', 'sub_admin', 'super_admin'];

type Client = { ws: WebSocket; events: [string, any][]; send: (event: string, ...args: unknown[]) => void };

let httpServer: http.Server;
let io: Server;
let port: number;
const serverSockets = new Map<string, Socket>();
const clients: Client[] = [];

beforeAll(async () => {
  httpServer = http.createServer();
  io = new Server(httpServer, { pingInterval: 60_000, pingTimeout: 60_000 });
  io.use((socket, next) => {
    const a = socket.handshake.auth as { id: string; role: string };
    (socket as any).user = { _id: a.id, role: a.role };
    next();
  });
  // Same order as initializeSocket: mask installed first, then the joins.
  io.on('connection', (socket) => {
    const { _id, role } = (socket as any).user;
    if (STAFF_ROLES.includes(role)) installStaffMask(socket);
    socket.join(`user:${_id}`);
    if (STAFF_ROLES.includes(role)) {
      socket.join('admins:realtime-monitor');
      socket.join('admin:support');
    }
    socket.on('chat:join', (id: string) => socket.join(`chat:${id}`));
    socket.on('chat:leave', (id: string) => socket.leave(`chat:${id}`));
    serverSockets.set(`${role}:${_id}`, socket);
  });
  await new Promise<void>((r) => httpServer.listen(0, '127.0.0.1', r));
  port = (httpServer.address() as AddressInfo).port;
});

afterAll(async () => {
  clients.forEach((c) => c.ws.close());
  await io.close();
});

const connect = (id: string, role: string) =>
  new Promise<Client>((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/socket.io/?EIO=4&transport=websocket`);
    const events: [string, any][] = [];
    const client: Client = {
      ws,
      events,
      send: (event, ...args) => ws.send(`42${JSON.stringify([event, ...args])}`),
    };
    ws.on('error', reject);
    ws.on('message', (d) => {
      const m = d.toString();
      if (m.startsWith('0')) ws.send(`40${JSON.stringify({ id, role })}`);
      else if (m.startsWith('40')) resolve(client);
      else if (m.startsWith('42')) events.push(JSON.parse(m.slice(2)));
    });
    clients.push(client);
  });

const settle = () => new Promise((r) => setTimeout(r, 60));
const got = (c: Client, event: string) => c.events.filter(([e]) => e === event).map(([, p]) => p);

const payload = () => ({
  bookingId: 'b1',
  user: { name: 'Ama', phoneNumber: FULL },
  rider: { phoneNumber: '0559876543' },
  list: [{ contactPhoneNumber: FULL }],
});

describe('hasPhoneField', () => {
  it('finds phone-named strings at any depth and ignores the rest', () => {
    expect(hasPhoneField(payload())).toBe(true);
    expect(hasPhoneField({ a: [{ b: { msisdn: FULL } }] })).toBe(true);
    expect(hasPhoneField({ phoneVerified: true, channel: 'phone', note: FULL })).toBe(false);
  });
});

describe('emitToTargets on a real server', () => {
  it.each(STAFF_ROLES)('%s gets masked phones, customer and rider get the payload unchanged (one shared room)', async (role) => {
    const staff = await connect(`s-${role}`, role);
    const customer = await connect('c1', 'user');
    const rider = await connect('r1', 'rider');
    [staff, customer, rider].forEach((c) => c.send('chat:join', `room-${role}`));
    await settle();

    emitToTargets(io, `chat:room-${role}`, 'message:new', payload());
    await settle();

    const s = got(staff, 'message:new');
    expect(s).toHaveLength(1);
    expect(s[0].user.phoneNumber).toBe(MASKED);
    expect(s[0].rider.phoneNumber).toBe('******6543');
    expect(s[0].list[0].contactPhoneNumber).toBe(MASKED);
    expect(JSON.stringify(s[0])).not.toContain(FULL);
    expect(s[0].bookingId).toBe('b1');
    for (const c of [customer, rider]) {
      const r = got(c, 'message:new');
      expect(r).toEqual([payload()]);
    }
  });

  it('a staff socket in two target rooms gets one masked copy; the original object is untouched', async () => {
    const staff = await connect('s-two', 'admin');
    const customer = await connect('c-two', 'user');
    staff.send('chat:join', 'two');
    customer.send('chat:join', 'two');
    await settle();
    const original = payload();
    emitToTargets(io, ['chat:two', 'admin:support', 'user:c-two'], 'chat:message', original);
    await settle();
    expect(got(staff, 'chat:message')).toHaveLength(1);
    expect(got(staff, 'chat:message')[0].user.phoneNumber).toBe(MASKED);
    expect(got(customer, 'chat:message')).toEqual([payload()]);
    expect(original.user.phoneNumber).toBe(FULL);
  });

  it('admin room events (monitor) are masked for staff only', async () => {
    const staff = await connect('s-mon', 'sub_admin');
    const rider = await connect('r-mon', 'rider');
    emitToTargets(io, 'admins:realtime-monitor', 'realtime:rider', { id: 'r1', phoneNumber: FULL });
    await settle();
    expect(got(staff, 'realtime:rider')).toEqual([{ id: 'r1', phoneNumber: MASKED }]);
    expect(got(rider, 'realtime:rider')).toEqual([]);
  });

  it("an event to a rider's own room is unchanged for the rider and not seen by staff", async () => {
    const staff = await connect('s-own', 'admin');
    const rider = await connect('r-own', 'rider');
    emitToTargets(io, 'user:r-own', 'booking:new', payload());
    await settle();
    expect(got(rider, 'booking:new')).toEqual([payload()]);
    expect(got(staff, 'booking:new')).toEqual([]);
  });

  it("an event to the staff member's own user room is masked", async () => {
    const staff = await connect('s-self', 'super_admin');
    emitToTargets(io, 'user:s-self', 'notification', { phoneNumber: FULL, title: 'x' });
    await settle();
    expect(got(staff, 'notification')).toEqual([{ phoneNumber: MASKED, title: 'x' }]);
  });

  it('payloads without a phone field are sent as they are to everyone', async () => {
    const staff = await connect('s-plain', 'admin');
    const customer = await connect('c-plain', 'user');
    staff.send('chat:join', 'plain');
    customer.send('chat:join', 'plain');
    await settle();
    const p = { chatId: 'plain', phoneVerified: true, text: `call ${FULL}` };
    emitToTargets(io, 'chat:plain', 'chat:message', p);
    await settle();
    expect(got(staff, 'chat:message')).toEqual([p]);
    expect(got(customer, 'chat:message')).toEqual([p]);
  });

  it('a staff socket that left the room gets nothing, neither raw nor masked', async () => {
    const staff = await connect('s-leave', 'admin');
    staff.send('chat:join', 'leave');
    await settle();
    staff.send('chat:leave', 'leave');
    await settle();
    emitToTargets(io, 'chat:leave', 'message:new', payload());
    await settle();
    expect(got(staff, 'message:new')).toEqual([]);
  });
});

describe('direct socket.emit on a staff socket', () => {
  it('is masked for staff and not for others', async () => {
    const staff = await connect('s-direct', 'admin');
    const customer = await connect('c-direct', 'user');
    await settle();
    serverSockets.get('admin:s-direct')!.emit('chat:join:success', { success: true, phoneNumber: FULL });
    serverSockets.get('user:c-direct')!.emit('chat:join:success', { success: true, phoneNumber: FULL });
    await settle();
    expect(got(staff, 'chat:join:success')).toEqual([{ success: true, phoneNumber: MASKED }]);
    expect(got(customer, 'chat:join:success')).toEqual([{ success: true, phoneNumber: FULL }]);
  });
});

describe('wiring in socket.ts', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src/app/utils/socket.ts'), 'utf8');
  it('every room emit goes through emitToTargets and staff sockets are installed before joining', () => {
    // Direct io emits left carry no payload data (session:revoked reason only).
    const direct = [...src.matchAll(/\bio\??\.(?:to|in)\([^)]*\)\.emit\('([^']+)'/g)].map((m) => m[1]);
    expect(direct).toEqual(['session:revoked']);
    expect(src).not.toMatch(/io\?\.to\(/);
    expect(src.match(/emitToTargets\(/g)!.length).toBeGreaterThanOrEqual(5);
    const install = src.indexOf('installStaffMask(socket)');
    const firstJoin = src.indexOf('socket.join(`user:');
    expect(install).toBeGreaterThan(0);
    expect(install).toBeLessThan(firstJoin);
  });
});
