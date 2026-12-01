// E2E-48: one place for the wording of job notices, per recipient. A notice
// is always written for the person who reads it: the customer never gets the
// rider's instruction and the rider never gets "your booking". The socket
// event names and notification `type` values are unchanged.

export type NoticeRole = 'customer' | 'rider';
export type NoticeEvent = 'accepted' | 'garbage_ready' | 'garbage_collected' | 'payment_success';
export type Notice = { title: string; message: string };

type NoticeContext = { riderName?: string | null; jobNumber?: string | null };

const jobLabel = (jobNumber?: string | null) => (jobNumber ? `job ${jobNumber}` : 'the job');

/** Pure: title and message of one job notice for one recipient. */
export const jobNotice = (event: NoticeEvent, role: NoticeRole, ctx: NoticeContext = {}): Notice => {
  const job = jobLabel(ctx.jobNumber);
  switch (event) {
    case 'accepted':
      return role === 'customer'
        ? { title: 'Booking Accepted', message: `${ctx.riderName || 'A rider'} accepted your booking.` }
        : { title: 'Job Accepted', message: `You accepted ${job}. Head to the pickup point.` };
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
    case 'payment_success':
      return role === 'customer'
        ? { title: 'Payment Successful', message: `We received your payment for ${job}. Thank you.` }
        : { title: 'Customer Payment Received', message: `The customer's payment for ${job} is confirmed.` };
  }
};

/** The recipients of a job notice with their role (a missing id is skipped). */
export const noticeRecipients = (customerId?: string | null, riderId?: string | null) =>
  [
    { userId: customerId, role: 'customer' as const },
    { userId: riderId, role: 'rider' as const },
  ].filter((r): r is { userId: string; role: NoticeRole } => Boolean(r.userId));
