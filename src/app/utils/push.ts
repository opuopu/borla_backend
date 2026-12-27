// P0-RT-5 (K28): push through Firebase Cloud Messaging; iOS devices go straight
// to APNs (./apns, IOS-PUSH-1). Best effort and silent: a provider without its
// settings (or with invalid ones) is disabled with one warning, the other still
// works, and a failed send never throws or blocks the caller. The payload carries ids and a deep link only (no PII, amounts or
// addresses); the app refetches on open and never trusts the push body.
import config from '../config';
import prisma from '../shared/prisma';
import { ApnsClient, getApnsClient, resetApnsForTests, sendApns } from './apns';
import { describeError } from './safeLog';

export type PushChannel = 'offers' | 'job' | 'chat' | 'system';

export type PushInput = {
  channel: PushChannel;
  type: string;
  title: string;
  body: string;
  /** Extra string fields (ids, deepLink). Non-string values are dropped. */
  data?: Record<string, unknown>;
};

const INVALID_TOKEN_CODES = [
  'registration-token-not-registered',
  'invalid-registration-token',
];

let messagingState: 'unset' | 'off' | 'on' = 'unset';
let messagingClient: any = null;

const parseServiceAccount = (raw: string): Record<string, unknown> | null => {
  const attempts = [raw, Buffer.from(raw, 'base64').toString('utf8')];
  for (const text of attempts) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {
      // try the next form
    }
  }
  return null;
};

/** Lazy init; returns null (FCM push disabled) when the key is missing or invalid. */
const getMessaging = (): any => {
  if (messagingState === 'on') return messagingClient;
  if (messagingState === 'off') return null;
  const raw = config.firebase_service_account_json;
  if (!raw || !raw.trim()) {
    messagingState = 'off';
    console.warn('Push disabled: FIREBASE_SERVICE_ACCOUNT_JSON is not set.');
    return null;
  }
  try {
    const account = parseServiceAccount(raw.trim());
    if (!account) throw new Error('not JSON');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { initializeApp, cert, getApps } = require('firebase-admin/app');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { getMessaging: messaging } = require('firebase-admin/messaging');
    const app =
      getApps().find((a: any) => a.name === 'borla-push') ||
      initializeApp({ credential: cert(account) }, 'borla-push');
    messagingClient = messaging(app);
    messagingState = 'on';
    return messagingClient;
  } catch (error) {
    messagingState = 'off';
    console.warn(
      'Push disabled: FIREBASE_SERVICE_ACCOUNT_JSON is invalid.',
      describeError(error).name,
    );
    return null;
  }
};

/** Test hook: forget the cached init state. */
export const resetPushForTests = () => {
  messagingState = 'unset';
  messagingClient = null;
  resetApnsForTests();
};

const toStringData = (type: string, data?: Record<string, unknown>) => {
  const out: Record<string, string> = { type };
  for (const [key, value] of Object.entries(data ?? {})) {
    if (typeof value === 'string' && value) out[key] = value;
  }
  return out;
};

const isInvalidToken = (code: unknown) =>
  typeof code === 'string' && INVALID_TOKEN_CODES.some(c => code.includes(c));

const deleteDevices = async (tokens: string[]) => {
  if (!tokens.length) return;
  await (prisma as any).device.deleteMany({ where: { token: { in: tokens } } });
};

const sendFcm = async (messaging: any, tokens: string[], input: PushInput) => {
  const high = input.channel === 'offers';
  const message = {
    notification: { title: input.title, body: input.body },
    data: toStringData(input.type, input.data),
    android: {
      priority: high ? 'high' : 'normal',
      notification: { channelId: input.channel },
    },
  };

  // FCM caps one multicast at 500 tokens.
  for (let i = 0; i < tokens.length; i += 500) {
    const batch = tokens.slice(i, i + 500);
    const res = await messaging.sendEachForMulticast({
      ...message,
      tokens: batch,
    });
    const dead: string[] = [];
    (res?.responses ?? []).forEach((r: any, idx: number) => {
      if (!r?.success && isInvalidToken(r?.error?.code)) dead.push(batch[idx]);
    });
    await deleteDevices(dead);
  }
};

const sendIos = async (
  apns: ApnsClient,
  tokens: string[],
  input: PushInput,
) => {
  const high = input.channel === 'offers';
  const dead = await sendApns(apns, tokens, {
    title: input.title,
    body: input.body,
    // `dispatch_tone.mp3` is bundled in the iOS app (expo-notifications `sounds`).
    sound: high ? 'dispatch_tone.mp3' : 'default',
    priority: high ? '10' : '5',
    data: toStringData(input.type, input.data),
  });
  await deleteDevices(dead);
};

const sendToUsers = async (userIds: string[], input: PushInput) => {
  const ids = [...new Set(userIds.filter(Boolean))];
  if (!ids.length) return;
  const messaging = getMessaging();
  const apns = getApnsClient();
  if (!messaging && !apns) return;

  const devices: { token: string; platform: string }[] = await (
    prisma as any
  ).device.findMany({
    where: { userId: { in: ids } },
    select: { token: true, platform: true },
  });
  const ios = devices.filter(d => d.platform === 'ios').map(d => d.token);
  const others = devices.filter(d => d.platform !== 'ios').map(d => d.token);

  // One provider failing must not stop the other.
  const results = await Promise.allSettled([
    messaging && others.length ? sendFcm(messaging, others, input) : null,
    apns && ios.length ? sendIos(apns, ios, input) : null,
  ]);
  for (const result of results) {
    if (result.status === 'rejected') {
      console.error('Push failed:', describeError(result.reason).name);
    }
  }
};

/** Fire and forget: returns at once for the caller; never throws. */
export const sendPushToUsers = (userIds: string[], input: PushInput): void => {
  try {
    sendToUsers(userIds, input).catch(error =>
      console.error('Push failed:', describeError(error).name),
    );
  } catch (error) {
    console.error('Push failed:', describeError(error).name);
  }
};

export const sendPushToUser = (userId: string, input: PushInput): void =>
  sendPushToUsers([userId], input);
