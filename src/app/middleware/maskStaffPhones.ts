import { NextFunction, Request, Response } from 'express';
import { ADMIN_ROLES } from '../modules/users/user.constants';
import { maskedPhone } from '../modules/person360/person360.masking';

// P2-CX-2 (CD-85): every API response sent to a staff account has customer and
// rider phone numbers masked, whatever the endpoint. Customers and riders are
// not affected (their own profile and the in-job contact rules stay as they
// are). A full number comes only from a reason-logged reveal endpoint
// (person360.reveal.ts). Field names that hold a phone: any string field whose
// name contains "phone" or "msisdn" (phoneNumber, contactPhoneNumber,
// requesterPhone, phone, ...).

const PHONE_KEY = /phone|msisdn/i;

/**
 * Paths a staff account may receive unmasked: its own profile and sign-in, the
 * reveal endpoints, and public content pages (the support phone).
 */
const EXEMPT = [
  /^\/api\/v1\/auth(\/|$)/,
  /^\/api\/v1\/otp(\/|$)/,
  /^\/api\/v1\/me(\/|$)/,
  /^\/api\/v1\/users\/(my-profile|update-my-profile|toggle-my-status|update-my-location)(\/|$)/,
  /^\/api\/v1\/(contents|content-pages)(\/|$)/,
  /\/reveal-phone\/?$/,
];

export const isPhoneMaskExempt = (url: string) => {
  const path = url.split('?')[0];
  return EXEMPT.some((re) => re.test(path));
};

const isPlainObject = (v: unknown): v is Record<string, unknown> => {
  if (v === null || typeof v !== 'object') return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

/** True when `value` holds a phone-named string field at any depth. */
export const hasPhoneField = (value: unknown, depth = 0): boolean => {
  if (depth > 20) return false;
  if (Array.isArray(value)) return value.some((v) => hasPhoneField(v, depth + 1));
  if (!isPlainObject(value)) return false;
  return Object.entries(value).some(
    ([key, v]) => (typeof v === 'string' && PHONE_KEY.test(key)) || hasPhoneField(v, depth + 1),
  );
};

/** A copy of `value` with every phone-named string field masked. */
export const maskPhonesDeep = (value: unknown, depth = 0): unknown => {
  if (depth > 20) return value;
  if (Array.isArray(value)) return value.map((v) => maskPhonesDeep(v, depth + 1));
  if (!isPlainObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value)) {
    if (typeof v === 'string' && PHONE_KEY.test(key)) out[key] = maskedPhone(v);
    else out[key] = maskPhonesDeep(v, depth + 1);
  }
  return out;
};

const isStaff = (req: Request) => {
  const role = (req as Request & { user?: { role?: string } }).user?.role;
  return !!role && ADMIN_ROLES.includes(role);
};

/**
 * Mounted once in front of the API router. The decision is taken when the
 * response is sent, so `req.user` (set by the route's auth guard) is known.
 */
const maskStaffPhones = (req: Request, res: Response, next: NextFunction) => {
  const json = res.json.bind(res);
  res.json = ((body: unknown) => {
    if (isStaff(req) && !isPhoneMaskExempt(req.originalUrl)) {
      return json(maskPhonesDeep(body));
    }
    return json(body);
  }) as Response['json'];
  next();
};

export default maskStaffPhones;
