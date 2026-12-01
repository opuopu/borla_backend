// E2E-FIX-S6 (E2E-48): the one sender of job notices. A stored notification
// about a job goes through here, so each party gets its own wording
// (booking.notices.ts) and a party that is not told about an event gets
// nothing. The notification `type` values are unchanged.
import { emitToUser } from '../../utils/socket';
import { notificationService } from '../notifications/notification.service';
import { jobNotice, NoticeEvent, noticeRecipients, NoticeRole } from './booking.notices';

type NoticeJob = {
  id: string;
  userId: string;
  riderId?: string | null;
  jobNumber?: string | null;
  status?: string | null;
};

type SendOptions = {
  /** Stored notification type (unchanged values; the app keys on them). */
  type: string;
  riderName?: string | null;
  amountPesewas?: number | null;
  method?: 'cash' | 'online' | 'receivable' | null;
  bagCount?: number | null;
  /** Extra fields of the notification `data`. */
  data?: Record<string, unknown>;
  /** Also emit this socket event to each recipient, with its own message. */
  socketEvent?: string;
  socketData?: Record<string, unknown>;
};

/** Stores (and pushes) one notice per recipient of the event. */
export const sendJobNotices = async (event: NoticeEvent, job: NoticeJob, options: SendOptions) => {
  const recipients = noticeRecipients(job.userId, job.riderId, event);
  return Promise.all(
    recipients.map(async r => {
      const notice = jobNotice(event, r.role, {
        riderName: options.riderName,
        jobNumber: job.jobNumber,
        amountPesewas: options.amountPesewas,
        method: options.method,
        bagCount: options.bagCount,
      });
      if (options.socketEvent) {
        emitToUser(r.userId, options.socketEvent, {
          bookingId: job.id,
          jobNumber: job.jobNumber ?? null,
          ...options.socketData,
          message: notice.message,
        });
      }
      await notificationService.createNotificationForUsers([r.userId], {
        type: options.type,
        ...notice,
        data: {
          bookingId: job.id,
          jobNumber: job.jobNumber ?? null,
          userId: job.userId,
          riderId: job.riderId ?? null,
          // The status at the event: no booking lookup per notice, and it
          // stays right when the notice is stored after the response.
          ...(job.status ? { status: job.status, bookingStatus: job.status } : {}),
          ...options.data,
        },
      } as never);
      return { userId: r.userId, role: r.role as NoticeRole, ...notice };
    }),
  );
};
