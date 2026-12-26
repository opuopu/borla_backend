// IOS-PUSH-1: iOS devices are sent to APNs directly, all others stay on FCM.
jest.mock('@app/shared/prisma', () => ({
  __esModule: true,
  default: { device: { findMany: jest.fn(), deleteMany: jest.fn() } },
}));
const sendEachForMulticast = jest.fn();
jest.mock('firebase-admin/app', () => ({
  initializeApp: jest.fn(() => ({ name: 'borla-push' })),
  cert: jest.fn((a: unknown) => a),
  getApps: jest.fn(() => []),
}));
jest.mock('firebase-admin/messaging', () => ({
  getMessaging: jest.fn(() => ({ sendEachForMulticast })),
}));
jest.mock('http2', () => ({
  connect: jest.fn(),
  constants: { NGHTTP2_CANCEL: 8 },
}));

import { generateKeyPairSync, verify } from 'crypto';
import { EventEmitter } from 'events';
import { connect } from 'http2';
import prisma from '@app/shared/prisma';
import config from '@app/config';
import {
  PushChannel,
  resetPushForTests,
  sendPushToUser,
} from '@app/utils/push';

const db = prisma as any;
const connectMock = connect as unknown as jest.Mock;
const { privateKey, publicKey } = generateKeyPairSync('ec', {
  namedCurve: 'prime256v1',
});
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
const PROD = 'https://api.push.apple.com';
const SANDBOX = 'https://api.sandbox.push.apple.com';
const IOS = 'ab'.repeat(32);

type Reply = { status: number; reason?: string } | 'network';
type Sent = { host: string; headers: any; payload: any };
let sent: Sent[] = [];
let sessions: { close: jest.Mock }[] = [];
let reply: (host: string, path: string) => Reply;

connectMock.mockImplementation((host: string) => {
  const session: any = new EventEmitter();
  session.connecting = false;
  session.close = jest.fn();
  session.destroy = jest.fn();
  session.request = (headers: any) => {
    const stream: any = new EventEmitter();
    stream.setEncoding = () => undefined;
    stream.close = () => undefined;
    stream.end = (payload: string) => {
      sent.push({ host, headers, payload: JSON.parse(payload) });
      const answer = reply(host, headers[':path']);
      setImmediate(() => {
        if (answer === 'network')
          return stream.emit('error', new Error('reset'));
        stream.emit('response', { ':status': answer.status });
        if (answer.reason) {
          stream.emit('data', JSON.stringify({ reason: answer.reason }));
        }
        stream.emit('end');
      });
    };
    return stream;
  };
  sessions.push(session);
  return session;
});

const flush = async () => {
  for (let i = 0; i < 10; i += 1) {
    await new Promise(resolve => setImmediate(resolve));
  }
};
const push = async (channel: PushChannel = 'job') => {
  sendPushToUser('u1', {
    channel,
    type: 'booking_update',
    title: 'Title',
    body: 'Body',
    data: { jobId: 'j1', deepLink: 'borla://job/j1', amount: 500 },
  });
  await flush();
};
const devices = (...rows: [string, string][]) =>
  db.device.findMany.mockResolvedValue(
    rows.map(([token, platform]) => ({ token, platform })),
  );
const decode = (part: string) =>
  JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));

let warn: jest.SpyInstance;
let error: jest.SpyInstance;

beforeEach(() => {
  resetPushForTests();
  sent = [];
  sessions = [];
  reply = () => ({ status: 200 });
  db.device.findMany.mockReset();
  db.device.deleteMany.mockReset().mockResolvedValue({ count: 0 });
  sendEachForMulticast
    .mockReset()
    .mockResolvedValue({ responses: [{ success: true }] });
  Object.assign(config as any, {
    firebase_service_account_json: JSON.stringify({ project_id: 'p' }),
    apns_key_p8: PEM,
    apns_key_id: 'KEYID12345',
    apns_team_id: 'TEAMID1234',
    apns_bundle_id: 'com.example.app',
  });
  warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('APNs push', () => {
  it('routes ios devices to APNs and all others to FCM', async () => {
    devices([IOS, 'ios'], ['fcm-token', 'android']);
    await push();
    expect(sendEachForMulticast.mock.calls[0][0].tokens).toEqual(['fcm-token']);
    expect(sent).toHaveLength(1);
    expect(sent[0].host).toBe(PROD);
    expect(sent[0].headers[':path']).toBe(`/3/device/${IOS}`);
    expect(sessions[0].close).toHaveBeenCalled();
  });

  it('signs an ES256 provider token and reuses it for 50 minutes', async () => {
    devices([IOS, 'ios']);
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
    await push();
    now.mockReturnValue(1_800_000_000_000 + 49 * 60_000);
    await push();
    now.mockReturnValue(1_800_000_000_000 + 51 * 60_000);
    await push();
    const tokens = sent.map(s =>
      s.headers.authorization.replace('bearer ', ''),
    );
    expect(tokens[1]).toBe(tokens[0]);
    expect(tokens[2]).not.toBe(tokens[0]);
    const [header, claims, signature] = tokens[0].split('.');
    expect(decode(header)).toEqual({ alg: 'ES256', kid: 'KEYID12345' });
    expect(decode(claims)).toEqual({ iss: 'TEAMID1234', iat: 1_800_000_000 });
    expect(
      verify(
        'sha256',
        Buffer.from(`${header}.${claims}`),
        { key: publicKey, dsaEncoding: 'ieee-p1363' },
        Buffer.from(signature, 'base64url'),
      ),
    ).toBe(true);
  });

  it('shapes headers and payload for the app', async () => {
    devices([IOS, 'ios']);
    await push('offers');
    await push('chat');
    expect(sent[0].headers).toMatchObject({
      'apns-topic': 'com.example.app',
      'apns-push-type': 'alert',
      'apns-priority': '10',
    });
    expect(sent[0].payload).toEqual({
      aps: {
        alert: { title: 'Title', body: 'Body' },
        sound: 'dispatch_tone.mp3',
      },
      body: { type: 'booking_update', jobId: 'j1', deepLink: 'borla://job/j1' },
    });
    expect(sent[1].headers['apns-priority']).toBe('5');
    expect(sent[1].payload.aps.sound).toBe('default');
  });

  it('retries BadDeviceToken once on the sandbox host', async () => {
    devices([IOS, 'ios']);
    reply = host =>
      host === PROD
        ? { status: 400, reason: 'BadDeviceToken' }
        : { status: 200 };
    await push();
    expect(sent.map(s => s.host)).toEqual([PROD, SANDBOX]);
    expect(db.device.deleteMany).not.toHaveBeenCalled();
    sessions.forEach(s => expect(s.close).toHaveBeenCalled());
  });

  it('deletes only unregistered tokens and tokens bad on both hosts', async () => {
    devices(['gone', 'ios'], ['bad', 'ios'], ['ok', 'ios']);
    reply = (_host, path) => {
      if (path.endsWith('gone')) return { status: 410, reason: 'Unregistered' };
      if (path.endsWith('bad'))
        return { status: 400, reason: 'BadDeviceToken' };
      return { status: 200 };
    };
    await push();
    expect(db.device.deleteMany).toHaveBeenCalledTimes(1);
    expect(db.device.deleteMany).toHaveBeenCalledWith({
      where: { token: { in: ['gone', 'bad'] } },
    });
  });

  it.each<[string, Reply]>([
    ['auth', { status: 403, reason: 'InvalidProviderToken' }],
    ['rate limit', { status: 429, reason: 'TooManyRequests' }],
    ['server error', { status: 503, reason: 'ServiceUnavailable' }],
    ['wrong topic', { status: 400, reason: 'DeviceTokenNotForTopic' }],
    ['network error', 'network'],
  ])(
    'keeps the device row on %s and never logs the token',
    async (_n, answer) => {
      devices([IOS, 'ios']);
      reply = () => answer;
      await push();
      expect(sent).toHaveLength(1);
      expect(db.device.deleteMany).not.toHaveBeenCalled();
      expect(JSON.stringify(error.mock.calls)).not.toContain(IOS);
      expect(sessions[0].close).toHaveBeenCalled();
    },
  );

  it('accepts a base64 key', async () => {
    (config as any).apns_key_p8 = Buffer.from(PEM).toString('base64');
    devices([IOS, 'ios']);
    await push();
    expect(sent).toHaveLength(1);
  });

  it.each([
    ['missing', undefined],
    ['invalid', 'not a key'],
  ])('keeps Android working when the APNs key is %s', async (_n, key) => {
    (config as any).apns_key_p8 = key;
    devices([IOS, 'ios'], ['fcm-token', 'android']);
    await push();
    await push();
    expect(sent).toHaveLength(0);
    expect(sendEachForMulticast).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(db.device.deleteMany).not.toHaveBeenCalled();
  });

  it('keeps iOS working without the Firebase key', async () => {
    (config as any).firebase_service_account_json = undefined;
    devices([IOS, 'ios'], ['fcm-token', 'android']);
    await push();
    expect(sent).toHaveLength(1);
    expect(sendEachForMulticast).not.toHaveBeenCalled();
  });
});
