// E2E-48: one place for the wording of job notices, per recipient. A notice
// is always written for the person who reads it: the customer never gets the
// rider's instruction and the rider never gets "your booking". The socket
// event names and notification `type` values are unchanged.

export type NoticeRole = 'customer' | 'rider';
export type NoticeEvent =
  | 'accepted'
  | 'arrived_pickup'
  | 'garbage_ready'
  | 'garbage_collected'
  | 'payment_initiated'
  | 'payment_success'
  | 'payment_failed'
  | 'cash_declared'
  | 'payment_collected'
  | 'heading_to_station'
  | 'completed'
  | 'search_expired'
  | 'cancelled_by_customer'
  // E2E-61: revised quote (the socket event stays; this is the stored notice).
  | 'quote_proposed'
  | 'quote_accepted'
  | 'quote_rejected'
  | 'quote_withdrawn';
export type Notice = { title: string; message: string };

type NoticeContext = {
  riderName?: string | null;
  jobNumber?: string | null;
  /** Job price in pesewas (integer); only shown, never calculated with. */
  amountPesewas?: number | null;
  /** How the job was paid, for the "payment collected" wording. */
  method?: 'cash' | 'online' | 'receivable' | null;
  /** Bags counted in a revised quote. */
  bagCount?: number | null;
};

const jobLabel = (jobNumber?: string | null) => (jobNumber ? `job ${jobNumber}` : 'the job');

/** "GHS 48.00" from integer pesewas (no float maths); empty when unknown. */
export const ghsLabel = (pesewas?: number | null) =>
  typeof pesewas === 'number' && Number.isInteger(pesewas) && pesewas >= 0
    ? `GHS ${Math.trunc(pesewas / 100)}.${String(pesewas % 100).padStart(2, '0')}`
    : '';

// E2E-FIX-S6: events only one party is told about (the other gets nothing).
const SINGLE_AUDIENCE: Partial<Record<NoticeEvent, NoticeRole>> = {
  arrived_pickup: 'customer',
  payment_initiated: 'customer',
  search_expired: 'customer',
  cancelled_by_customer: 'rider',
  // E2E-61: the party who acted is not told about its own action.
  quote_proposed: 'customer',
  quote_withdrawn: 'customer',
  quote_accepted: 'rider',
  quote_rejected: 'rider',
};

/** Pure: title and message of one job notice for one recipient. */
export const jobNotice = (event: NoticeEvent, role: NoticeRole, ctx: NoticeContext = {}): Notice => {
  const job = jobLabel(ctx.jobNumber);
  const amount = ghsLabel(ctx.amountPesewas);
  const cash = amount ? `${amount} in cash` : 'in cash';
  switch (event) {
    case 'accepted':
      return role === 'customer'
        ? { title: 'Booking Accepted', message: `${ctx.riderName || 'A rider'} accepted your booking.` }
        : { title: 'Job Accepted', message: `You accepted ${job}. Head to the pickup point.` };
    case 'arrived_pickup':
      return role === 'customer'
        ? { title: 'Rider Arrived', message: 'Your rider has arrived at the pickup point.' }
        : { title: 'Arrival Confirmed', message: `You arrived at the pickup point for ${job}.` };
    case 'garbage_ready':
      return role === 'rider'
        ? {
            title: 'Garbage Ready',
            message: 'The customer is ready to give the garbage. Confirm collection after receiving it.',
          }
        : {
            title: 'Rider Notified',
            message: 'We told your rider the garbage is ready. The rider confirms once it is collected.',
          };
    case 'garbage_collected':
      return role === 'customer'
        ? { title: 'Garbage Collected', message: 'The rider has collected your garbage. You can now pay.' }
        : { title: 'Collection Confirmed', message: `You confirmed the collection for ${job}. The customer can now pay.` };
    case 'payment_initiated':
      return role === 'customer'
        ? { title: 'Payment Started', message: `You started the online payment for ${job}. Approve it on your phone.` }
        : { title: 'Customer Is Paying', message: `The customer started the online payment for ${job}.` };
    case 'payment_success':
      return role === 'customer'
        ? { title: 'Payment Successful', message: `We received your payment for ${job}. Thank you.` }
        : { title: 'Customer Payment Received', message: `The customer's payment for ${job} is confirmed.` };
    case 'payment_failed':
      return role === 'customer'
        ? { title: 'Payment Failed', message: `Your payment for ${job} did not go through. Please try again.` }
        : { title: 'Customer Payment Failed', message: `The customer's payment for ${job} did not go through yet.` };
    case 'cash_declared':
      return role === 'customer'
        ? { title: 'Cash Payment', message: `You chose to pay ${cash} for ${job}. Hand the cash to your rider.` }
        : { title: 'Customer Pays Cash', message: `The customer pays ${cash} for ${job}. Confirm once you receive it.` };
    case 'payment_collected':
      if (ctx.method === 'cash') {
        return role === 'customer'
          ? { title: 'Cash Payment Confirmed', message: `You paid ${cash} for ${job}. Your rider confirmed it.` }
          : { title: 'Cash Received', message: `You confirmed ${cash} for ${job}.` };
      }
      if (ctx.method === 'receivable') {
        return role === 'customer'
          ? {
              title: 'Payment Still Due',
              message: `We did not receive your payment for ${job}. Please pay it before you book again.`,
            }
          : { title: 'You Can Continue', message: `You can continue with ${job}. Your share is paid in the next payout.` };
      }
      return role === 'customer'
        ? { title: 'Payment Confirmed', message: `Your payment for ${job} is confirmed.` }
        : { title: 'Payment Confirmed', message: `The payment for ${job} is confirmed. You can go to the station.` };
    case 'heading_to_station':
      return role === 'customer'
        ? { title: 'On The Way To Disposal', message: 'Your rider is taking your waste to the disposal station.' }
        : { title: 'Heading to Station', message: `You are heading to the station with ${job}.` };
    case 'completed':
      return role === 'customer'
        ? {
            title: 'Pickup Completed',
            message: ctx.jobNumber
              ? `Your pickup ${ctx.jobNumber} is complete. Thank you.`
              : 'Your pickup is complete. Thank you.',
          }
        : { title: 'Job Completed', message: `You completed ${job}.` };
    case 'search_expired':
      return role === 'customer'
        ? {
            title: 'No Rider Accepted Your Booking',
            message: 'No rider accepted your booking within the search time. You can request another rider search.',
          }
        : { title: 'Search Ended', message: `The search for ${job} has ended.` };
    case 'cancelled_by_customer':
      return role === 'rider'
        ? { title: 'Job Cancelled', message: `The customer cancelled ${job}. You do not need to go to the pickup.` }
        : { title: 'Booking Cancelled', message: `You cancelled ${job}.` };
    case 'quote_proposed': {
      const bags =
        typeof ctx.bagCount === 'number' ? `${ctx.bagCount} bag${ctx.bagCount === 1 ? '' : 's'}` : 'the bags';
      const price = amount ? ` The new price is ${amount}.` : '';
      return role === 'customer'
        ? {
            title: 'Revised Price',
            message: `Your rider counted ${bags} for ${job}.${price} Open the booking to accept or decline.`,
          }
        : { title: 'Revised Price Sent', message: `You sent a revised price for ${job}. Wait for the customer's answer.` };
    }
    case 'quote_accepted':
      return role === 'rider'
        ? {
            title: 'Revised Price Accepted',
            message: `The customer accepted the revised price${amount ? ` of ${amount}` : ''} for ${job}. You can collect the bags.`,
          }
        : { title: 'Revised Price Accepted', message: `You accepted the revised price${amount ? ` of ${amount}` : ''} for ${job}.` };
    case 'quote_rejected':
      return role === 'rider'
        ? {
            title: 'Revised Price Declined',
            message: `The customer declined the revised price for ${job}. The original price stays.`,
          }
        : { title: 'Revised Price Declined', message: `You declined the revised price for ${job}. The original price stays.` };
    case 'quote_withdrawn':
      return role === 'customer'
        ? {
            title: 'Revised Price Withdrawn',
            message: `Your rider withdrew the revised price for ${job}. The original price stays.`,
          }
        : { title: 'Revised Price Withdrawn', message: `You withdrew the revised price for ${job}.` };
  }
};

/**
 * The recipients of a job notice with their role (a missing id is skipped).
 * With `event`, a party that is not told about that event is left out (the
 * rider is never told he arrived; the customer's "payment started" stays his).
 */
export const noticeRecipients = (
  customerId?: string | null,
  riderId?: string | null,
  event?: NoticeEvent,
) =>
  [
    { userId: customerId, role: 'customer' as const },
    { userId: riderId, role: 'rider' as const },
  ]
    .filter((r): r is { userId: string; role: NoticeRole } => Boolean(r.userId))
    .filter(r => !event || !SINGLE_AUDIENCE[event] || SINGLE_AUDIENCE[event] === r.role);
