// P1-MON-HUB (CD-116): Hubtel callback source address, LOG ONLY.
//
// Hubtel publishes the addresses its callbacks come from (Checkout
// 108.129.40.25, Send Money 18.202.122.131) but does not sign production
// callbacks and does not guarantee the addresses. So an unlisted address is
// logged and the callback is handled exactly the same way: every handler only
// triggers a status check with Hubtel, which is the real guard. This must
// never reject a request.
import { NextFunction, Request, Response } from 'express';
import { hubtelEnv } from '../../utils/hubtel';
import { getSetting } from '../settings/settings.service';

const normaliseIp = (ip: string | undefined) => String(ip ?? '').trim().replace(/^::ffff:/i, '');

export const parseAllowedIps = (raw: unknown) =>
  String(raw ?? '')
    .split(',')
    .map(x => normaliseIp(x))
    .filter(Boolean);

/** True when the list is empty (check off) or contains the address. */
export const isListedCallbackSource = (ip: string | undefined, allowed: string[]) =>
  allowed.length === 0 || allowed.includes(normaliseIp(ip));

export const noteHubtelCallbackSource =
  (callback: string) => async (req: Request, _res: Response, next: NextFunction) => {
    try {
      // The sandbox sends callbacks from its own hosts.
      if (hubtelEnv() !== 'sandbox') {
        const allowed = parseAllowedIps(await getSetting('hubtel.callbackAllowedIps'));
        if (!isListedCallbackSource(req.ip, allowed)) {
          console.warn('Hubtel callback from an unlisted address', {
            callback,
            ip: normaliseIp(req.ip),
          });
        }
      }
    } catch {
      // A settings read failure never blocks a callback.
    }
    next();
  };
