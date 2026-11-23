// P0-SEC-5 (K13): KYC files (Ghana card, tricycle licence, sanitation permit,
// all stored under public/uploads/ghana-cards) are no longer public. The API
// returns their paths with a short-lived HMAC signature; the static file
// server only serves them when the signature is valid.
import crypto from 'crypto';
import path from 'path';
import { NextFunction, Request, Response } from 'express';
import config from '../config';
import { getRequestId } from './requestContext';

const PROTECTED_FOLDERS = ['ghana-cards'];

const ttlSeconds = () => {
  const n = Number(config.file_url_ttl_seconds);
  return Number.isInteger(n) && n > 0 ? n : 15 * 60;
};

// Separate key derived from the access secret unless FILE_URL_SECRET is set.
const key = () =>
  crypto
    .createHash('sha256')
    .update(`signed-files:${config.file_url_secret || config.jwt_access_secret || ''}`)
    .digest();

// Returns the canonical key ("ghana-cards/<file>") for a protected path, or
// null. Accepts stored paths ("public/uploads/ghana-cards/x.jpg") and request
// paths ("/uploads/ghana-cards/x.jpg"), after decoding and normalising, so
// "..", "%2e%2e" and case tricks cannot reach the folder unsigned.
export const protectedKey = (rawPath: string): string | null => {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    decoded = rawPath;
  }
  const normalized = path.posix
    .normalize('/' + decoded.replace(/\\/g, '/'))
    .replace(/^\/+/, '');
  const match = /^(?:public\/)?uploads\/([^/]+)\/(.+)$/i.exec(normalized);
  if (!match) return null;
  const folder = match[1].toLowerCase();
  if (!PROTECTED_FOLDERS.includes(folder)) return null;
  return `${folder}/${match[2]}`;
};

const signature = (canonical: string, exp: number) =>
  crypto.createHmac('sha256', key()).update(`${canonical}\n${exp}`).digest('base64url');

// Adds ?exp=&sig= to a protected stored path; other values are returned as is.
export const signFilePath = (value: string, now = Date.now()): string => {
  if (/^https?:\/\//i.test(value) || value.includes('?')) return value;
  const canonical = protectedKey(value);
  if (!canonical) return value;
  const exp = Math.floor(now / 1000) + ttlSeconds();
  return `${value}?exp=${exp}&sig=${signature(canonical, exp)}`;
};

export const verifySignedRequest = (
  reqPath: string,
  exp: unknown,
  sig: unknown,
  now = Date.now(),
): boolean => {
  const canonical = protectedKey(reqPath);
  if (!canonical) return true; // not protected
  if (typeof exp !== 'string' || typeof sig !== 'string') return false;
  const expNum = Number(exp);
  if (!Number.isInteger(expNum) || expNum * 1000 < now) return false;
  const expected = Buffer.from(signature(canonical, expNum));
  const given = Buffer.from(sig);
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
};

// Mount before express.static.
export const protectUploads = (req: Request, res: Response, next: NextFunction) => {
  if (verifySignedRequest(req.path, req.query.exp, req.query.sig)) return next();
  res.status(401).json({
    success: false,
    message: 'File link is missing or expired',
    requestId: getRequestId(),
  });
};

// Signs every protected path inside a response payload (plain objects and
// arrays only; Dates and other class instances are left untouched).
export const signFilePathsDeep = <T>(value: T, depth = 0): T => {
  if (depth > 20 || value === null || value === undefined) return value;
  if (typeof value === 'string') return signFilePath(value) as unknown as T;
  if (Array.isArray(value)) {
    return value.map(item => signFilePathsDeep(item, depth + 1)) as unknown as T;
  }
  if (typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = signFilePathsDeep(v, depth + 1);
    }
    return out as T;
  }
  return value;
};
