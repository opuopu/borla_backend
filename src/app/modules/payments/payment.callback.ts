// Hubtel callbacks are not signed (Hubtel, 2026-11-14: "Callback signing is
// currently not supported"), so a callback body is never trusted for a state
// change. It only names the reference to re-check with Hubtel's status APIs.
//
// Hubtel's sample failed checkout callback is the flat object
// { Amount, Status, CheckoutId, Description, PaymentDetails, SalesInvoiceId,
//   ClientReference, CustomerPhoneNumber }; the documented success callback
// wraps the same fields in `Data`. Both shapes (and camelCase keys) are read.

type Obj = Record<string, unknown>;

// One status check per reference every 10 s on the public callback routes
// (refund payouts, withdrawals, bonuses): a replayed callback cannot make the
// server call Hubtel in a loop. Per instance; the status check is idempotent.
export const CALLBACK_COOLDOWN_MS = 10_000;
const lastCallbackCheck = new Map<string, number>();
/** True when this reference was checked less than 10 s ago (else it is noted now). */
export const callbackRecentlyChecked = (reference: string, now = Date.now()) => {
  if (lastCallbackCheck.size > 2000) {
    for (const [ref, at] of lastCallbackCheck) {
      if (now - at >= CALLBACK_COOLDOWN_MS) lastCallbackCheck.delete(ref);
    }
  }
  const last = lastCallbackCheck.get(reference);
  if (last !== undefined && now - last < CALLBACK_COOLDOWN_MS) return true;
  lastCallbackCheck.set(reference, now);
  return false;
};

const asObj = (v: unknown): Obj | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : undefined;

const str = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() ? v.trim() : undefined;

const field = (o: Obj | undefined, ...keys: string[]): unknown => {
  if (!o) return undefined;
  for (const k of keys) {
    if (o[k] !== undefined) return o[k];
    const lower = k.charAt(0).toLowerCase() + k.slice(1);
    if (o[lower] !== undefined) return o[lower];
  }
  return undefined;
};

export type HubtelCallbackRefs = {
  responseCode?: string;
  status?: string;
  clientReference?: string;
  checkoutId?: string;
  orderId?: string;
  message?: string;
};

export const hubtelCallbackRefs = (body: unknown): HubtelCallbackRefs => {
  const top = asObj(body);
  const data = asObj(field(top, 'Data')) ?? top;
  return {
    responseCode: str(field(top, 'ResponseCode')),
    status: str(field(data, 'Status')) ?? str(field(top, 'Status')),
    clientReference: str(field(data, 'ClientReference')) ?? str(field(top, 'ClientReference')),
    checkoutId: str(field(data, 'CheckoutId')) ?? str(field(top, 'CheckoutId')),
    orderId: str(field(data, 'OrderId')) ?? str(field(top, 'OrderId')),
    message: str(field(top, 'Message')) ?? str(field(data, 'Description')),
  };
};
