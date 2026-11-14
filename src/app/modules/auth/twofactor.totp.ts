import crypto from 'crypto';
import config from '../../config';

// P2-SEC-1 (CD-65): TOTP (RFC 6238 over RFC 4226 HOTP, HMAC-SHA1) with Node
// crypto only, and AES-256-GCM encryption of the stored secret.

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export const base32Encode = (buf: Buffer): string => {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    value &= (1 << bits) - 1;
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
};

export const base32Decode = (text: string): Buffer => {
  const clean = text.replace(/=+$/g, '').replace(/\s+/g, '').toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = B32.indexOf(ch);
    if (idx < 0) throw new Error('Invalid base32');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
      value &= (1 << bits) - 1;
    }
  }
  return Buffer.from(out);
};

/** New 20-byte secret, base32 encoded. */
export const generateSecret = (): string => base32Encode(crypto.randomBytes(20));

export const STEP_SECONDS = 30;

/** RFC 4226 HOTP. */
export const hotp = (secret: Buffer, counter: number, digits = 6): string => {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', secret).update(msg).digest();
  const offset = h[h.length - 1] & 0xf;
  const bin =
    ((h[offset] & 0x7f) << 24) |
    (h[offset + 1] << 16) |
    (h[offset + 2] << 8) |
    h[offset + 3];
  return (bin % 10 ** digits).toString().padStart(digits, '0');
};

export const totpAt = (secret: Buffer, timeMs: number, digits = 6): string =>
  hotp(secret, Math.floor(timeMs / 1000 / STEP_SECONDS), digits);

/** Constant-time string compare (hashes first so lengths do not leak). */
export const safeEqual = (a: string, b: string): boolean => {
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
};

/**
 * Checks a 6-digit code against the secret within +-`window` steps.
 * Returns the matched time step, or null. Every step is compared, so timing
 * does not reveal which one matched.
 */
export const verifyTotp = (
  secretBase32: string,
  code: string,
  nowMs = Date.now(),
  window = 1,
): number | null => {
  if (!/^\d{6}$/.test(code)) return null;
  const secret = base32Decode(secretBase32);
  const current = Math.floor(nowMs / 1000 / STEP_SECONDS);
  let matched: number | null = null;
  for (let step = current - window; step <= current + window; step++) {
    if (safeEqual(hotp(secret, step), code)) matched = step;
  }
  return matched;
};

export const otpauthUri = (
  secretBase32: string,
  account: string,
  issuer = 'Borla Borla',
) =>
  `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(account)}` +
  `?secret=${secretBase32}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=${STEP_SECONDS}`;

// ---- encryption at rest ---------------------------------------------------

let warned = false;
let cachedKey: Buffer | null = null;

const encryptionKey = (): Buffer => {
  if (cachedKey) return cachedKey;
  const configured = config.two_factor_enc_key;
  const ikm = configured || (config.jwt_access_secret as string);
  if (!ikm) throw new Error('No secret available for 2FA encryption');
  if (!configured && !warned) {
    warned = true;
    console.warn(
      '[2fa] TWO_FACTOR_ENC_KEY is not set; the 2FA key is derived from the access-token secret. Set TWO_FACTOR_ENC_KEY.',
    );
  }
  cachedKey = Buffer.from(
    crypto.hkdfSync('sha256', ikm, 'borla-2fa-salt', 'borla-2fa-secret-v1', 32),
  );
  return cachedKey;
};

/** Called once at startup so the missing-key warning appears early. */
export const warnIfDerivedKey = () => {
  try {
    encryptionKey();
  } catch {
    /* no secret configured: surfaced when 2FA is used */
  }
};

export const encryptSecret = (plain: string): string => {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey(), iv);
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return [
    'v1',
    iv.toString('base64'),
    cipher.getAuthTag().toString('base64'),
    ct.toString('base64'),
  ].join(':');
};

export const decryptSecret = (stored: string): string => {
  const [v, iv, tag, ct] = stored.split(':');
  if (v !== 'v1' || !iv || !tag || !ct) throw new Error('Bad 2FA secret format');
  const d = crypto.createDecipheriv(
    'aes-256-gcm',
    encryptionKey(),
    Buffer.from(iv, 'base64'),
  );
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(ct, 'base64')), d.final()]).toString('utf8');
};

// ---- recovery codes -------------------------------------------------------

const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/** Format XXXXX-XXXXX (about 50 bits). */
export const generateRecoveryCode = (): string => {
  const bytes = crypto.randomBytes(10);
  let s = '';
  for (let i = 0; i < 10; i++) s += RECOVERY_ALPHABET[bytes[i] % 32];
  return `${s.slice(0, 5)}-${s.slice(5)}`;
};

export const normalizeRecoveryCode = (c: string) =>
  c.replace(/[\s-]/g, '').toUpperCase();

export const hashRecoveryCode = (code: string): string => {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto
    .createHash('sha256')
    .update(salt + normalizeRecoveryCode(code))
    .digest('hex');
  return `${salt}:${hash}`;
};

export const recoveryCodeMatches = (code: string, stored: string): boolean => {
  const [salt, hash] = stored.split(':');
  if (!salt || !hash) return false;
  const actual = crypto
    .createHash('sha256')
    .update(salt + normalizeRecoveryCode(code))
    .digest('hex');
  return safeEqual(actual, hash);
};
