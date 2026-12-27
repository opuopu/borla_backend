// IOS-PUSH-1 (RT-D5): iOS devices register a raw APNs token, which FCM rejects,
// so they are sent to Apple directly (HTTP/2 with a provider token). Without
// valid APNS_* settings iOS push is off with one warning; nothing here ever
// logs a device token, the key or the JWT.
import { createPrivateKey, KeyObject, sign } from 'crypto';
import { ClientHttp2Session, connect, constants } from 'http2';
import config from '../config';
import { describeError } from './safeLog';

const PRODUCTION_HOST = 'https://api.push.apple.com';
const SANDBOX_HOST = 'https://api.sandbox.push.apple.com';
// Apple refuses a new token under 20 minutes and rejects one over 60 minutes old.
const JWT_TTL_MS = 50 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_PARALLEL_STREAMS = 100;

export type ApnsMessage = {
  title: string;
  body: string;
  sound: string;
  priority: '10' | '5';
  data: Record<string, string>;
};

export type ApnsClient = {
  keyId: string;
  teamId: string;
  topic: string;
  key: KeyObject;
};

type ApnsResult = { status: number; reason: string };

let client: ApnsClient | null | undefined;
let jwtCache: { token: string; createdAt: number } | null = null;

const parseKey = (raw: string): KeyObject => {
  const text = raw.includes('BEGIN')
    ? raw
    : Buffer.from(raw, 'base64').toString('utf8');
  // A PEM pasted on one line keeps its newlines as the two characters "\n".
  const key = createPrivateKey(text.replace(/\\n/g, '\n'));
  if (key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
    throw new Error('not a P-256 key');
  }
  return key;
};

/** Lazy init; returns null (iOS push disabled) when a setting is missing or invalid. */
export const getApnsClient = (): ApnsClient | null => {
  if (client !== undefined) return client;
  client = null;
  const raw = config.apns_key_p8?.trim();
  const keyId = config.apns_key_id?.trim();
  const teamId = config.apns_team_id?.trim();
  if (!raw || !keyId || !teamId) {
    console.warn(
      'iOS push disabled: APNS_KEY_P8, APNS_KEY_ID and APNS_TEAM_ID are not all set.',
    );
    return client;
  }
  try {
    client = {
      keyId,
      teamId,
      topic: config.apns_bundle_id,
      key: parseKey(raw),
    };
  } catch (error) {
    console.warn(
      'iOS push disabled: APNS_KEY_P8 is invalid.',
      describeError(error).name,
    );
  }
  return client;
};

/** Test hook: forget the cached init state and provider token. */
export const resetApnsForTests = () => {
  client = undefined;
  jwtCache = null;
};

const encode = (value: object) =>
  Buffer.from(JSON.stringify(value)).toString('base64url');

const providerToken = (apns: ApnsClient): string => {
  const now = Date.now();
  if (jwtCache && now - jwtCache.createdAt < JWT_TTL_MS) return jwtCache.token;
  const unsigned = `${encode({ alg: 'ES256', kid: apns.keyId })}.${encode({
    iss: apns.teamId,
    iat: Math.floor(now / 1000),
  })}`;
  const signature = sign('sha256', Buffer.from(unsigned), {
    key: apns.key,
    dsaEncoding: 'ieee-p1363',
  }).toString('base64url');
  jwtCache = { token: `${unsigned}.${signature}`, createdAt: now };
  return jwtCache.token;
};

/** One notification; status 0 = no answer (network error or timeout). */
const post = (
  session: ClientHttp2Session,
  headers: Record<string, string>,
  deviceToken: string,
  payload: string,
): Promise<ApnsResult> =>
  new Promise(resolve => {
    let status = 0;
    let text = '';
    let timer: NodeJS.Timeout | undefined;
    const done = (result: ApnsResult) => {
      clearTimeout(timer);
      resolve(result);
    };
    try {
      const request = session.request({
        ...headers,
        ':method': 'POST',
        ':path': `/3/device/${encodeURIComponent(deviceToken)}`,
      });
      timer = setTimeout(() => {
        done({ status: 0, reason: 'Timeout' });
        request.close(constants.NGHTTP2_CANCEL);
      }, REQUEST_TIMEOUT_MS);
      request.setEncoding('utf8');
      request.on('response', response => {
        status = Number(response[':status']) || 0;
      });
      request.on('data', chunk => {
        text += chunk;
      });
      request.on('error', () => done({ status: 0, reason: 'NetworkError' }));
      request.on('close', () => done({ status: 0, reason: 'NetworkError' }));
      request.on('end', () => {
        let reason = '';
        try {
          reason = text ? String(JSON.parse(text).reason ?? '') : '';
        } catch {
          // no readable reason: the status alone decides
        }
        done({ status, reason });
      });
      request.end(payload);
    } catch {
      done({ status: 0, reason: 'NetworkError' });
    }
  });

/** Sends to every token over one session, which is always closed. */
const sendToHost = async (
  host: string,
  headers: Record<string, string>,
  tokens: string[],
  payload: string,
): Promise<ApnsResult[]> => {
  const session = connect(host);
  // Stream errors report the failure; this only stops an unhandled 'error'.
  session.on('error', () => undefined);
  try {
    const results: ApnsResult[] = [];
    for (let i = 0; i < tokens.length; i += MAX_PARALLEL_STREAMS) {
      const batch = tokens.slice(i, i + MAX_PARALLEL_STREAMS);
      results.push(
        ...(await Promise.all(
          batch.map(token => post(session, headers, token, payload)),
        )),
      );
    }
    return results;
  } finally {
    // close() waits for a pending connect, so drop an unconnected socket.
    if (session.connecting) session.destroy();
    else session.close();
  }
};

const isBadToken = (r: ApnsResult) =>
  r.status === 400 && r.reason === 'BadDeviceToken';
const isUnregistered = (r: ApnsResult) =>
  r.status === 410 && r.reason === 'Unregistered';

/** Returns the tokens whose device rows must be deleted. */
export const sendApns = async (
  apns: ApnsClient,
  tokens: string[],
  message: ApnsMessage,
): Promise<string[]> => {
  const headers = {
    authorization: `bearer ${providerToken(apns)}`,
    'apns-topic': apns.topic,
    'apns-push-type': 'alert',
    'apns-priority': message.priority,
  };
  // expo-notifications on iOS reads a remote push's `content.data` from `body`.
  const payload = JSON.stringify({
    aps: {
      alert: { title: message.title, body: message.body },
      sound: message.sound,
    },
    body: message.data,
  });

  const dead: string[] = [];
  const failures = new Set<string>();
  const record = (token: string, result: ApnsResult) => {
    if (result.status === 200) return;
    if (isUnregistered(result)) dead.push(token);
    else failures.add(`${result.status} ${result.reason}`.trim());
  };

  const sandboxTokens: string[] = [];
  const first = await sendToHost(PRODUCTION_HOST, headers, tokens, payload);
  first.forEach((result, i) => {
    // A development build's token is only known to the sandbox host.
    if (isBadToken(result)) sandboxTokens.push(tokens[i]);
    else record(tokens[i], result);
  });

  if (sandboxTokens.length) {
    const second = await sendToHost(
      SANDBOX_HOST,
      headers,
      sandboxTokens,
      payload,
    );
    second.forEach((result, i) => {
      if (isBadToken(result)) dead.push(sandboxTokens[i]);
      else record(sandboxTokens[i], result);
    });
  }

  if (failures.size)
    console.error('APNs push failed:', [...failures].join(', '));
  return dead;
};
