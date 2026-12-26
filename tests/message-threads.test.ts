// MA-6f0: GET /messages/my-threads (Messages screen thread list).
jest.mock('@app/shared/prisma', () => ({
  __esModule: true,
  default: {
    userBlock: { findMany: jest.fn().mockResolvedValue([]) },
    booking: { findMany: jest.fn() },
    messages: { groupBy: jest.fn(), findMany: jest.fn() },
    supportCase: { findMany: jest.fn() },
  },
}));

import prisma from '@app/shared/prisma';
import { getMyThreads } from '@app/modules/messages/message.threads';

const db = prisma as unknown as Record<string, Record<string, jest.Mock>>;

const CUSTOMER = 'c1';
const RIDER = 'r1';
const OLD_RIDER = 'r0';
const STRANGER = 's1';

type Msg = {
  id: string;
  bookingId: string | null;
  chatId: string;
  senderId: string;
  receiverId: string;
  text: string | null;
  seen: boolean;
  createdAt: Date;
  images: { id: string }[];
};

const t = (m: number) => new Date(Date.UTC(2026, 10, 20, 10, m));

const users: Record<string, Record<string, unknown>> = {
  [CUSTOMER]: { name: 'Ama', profilePicture: '/a.png', role: 'user', phoneNumber: '+233201', email: 'a@x.test' },
  [RIDER]: { name: 'Kofi', profilePicture: '/k.png', role: 'rider', phoneNumber: '+233202', email: 'k@x.test' },
  [STRANGER]: { name: 'Yaw', profilePicture: null, role: 'user', phoneNumber: '+233203', email: 'y@x.test' },
};

const bookings = [
  { id: 'b1', jobNumber: 'BB-261120-0001', status: 'completed', userId: CUSTOMER, riderId: RIDER },
  { id: 'b2', jobNumber: 'BB-261120-0002', status: 'accepted', userId: CUSTOMER, riderId: RIDER },
  // Stranger's booking with the same rider.
  { id: 'b3', jobNumber: 'BB-261120-0003', status: 'accepted', userId: STRANGER, riderId: RIDER },
  // Reassigned: OLD_RIDER chatted but is no longer the rider.
  { id: 'b4', jobNumber: 'BB-261120-0004', status: 'accepted', userId: CUSTOMER, riderId: RIDER },
];

let messages: Msg[] = [];
const msg = (p: Partial<Msg> & Pick<Msg, 'bookingId' | 'senderId' | 'receiverId' | 'createdAt'>): Msg => ({
  id: `m${messages.length + 1}`,
  chatId: 'chat1',
  text: 'hi',
  seen: false,
  images: [],
  ...p,
});

// Minimal evaluators for the where-shapes the service uses.
const matchMsg = (m: Msg, w: any): boolean => {
  if (!w) return true;
  if (w.OR && !w.OR.some((o: any) => matchMsg(m, o))) return false;
  if (w.bookingId !== undefined) {
    if (w.bookingId === null) { if (m.bookingId !== null) return false; }
    else if (typeof w.bookingId === 'string') { if (m.bookingId !== w.bookingId) return false; }
    else if (w.bookingId.not === null) { if (m.bookingId === null) return false; }
    else if (w.bookingId.in && !w.bookingId.in.includes(m.bookingId)) return false;
  }
  if (w.chatId !== undefined) {
    if (typeof w.chatId === 'string') { if (m.chatId !== w.chatId) return false; }
    else if (w.chatId.in && !w.chatId.in.includes(m.chatId)) return false;
  }
  if (w.senderId !== undefined) {
    if (typeof w.senderId === 'string') { if (m.senderId !== w.senderId) return false; }
    else if (w.senderId.not !== undefined && m.senderId === w.senderId.not) return false;
  }
  if (w.receiverId !== undefined && m.receiverId !== w.receiverId) return false;
  if (w.seen !== undefined && m.seen !== w.seen) return false;
  if (w.createdAt instanceof Date && m.createdAt.getTime() !== w.createdAt.getTime()) return false;
  return true;
};

beforeEach(() => {
  jest.clearAllMocks();
  messages = [];
  db.messages.groupBy.mockImplementation(async (args: any) => {
    const key = args.by[0] as 'bookingId' | 'chatId';
    const out = new Map<string, any>();
    for (const m of messages.filter(x => matchMsg(x, args.where))) {
      const k = m[key] as string;
      const g = out.get(k) ?? { [key]: k, _max: { createdAt: null }, _count: { _all: 0 } };
      g._count._all += 1;
      if (!g._max.createdAt || m.createdAt > g._max.createdAt) g._max.createdAt = m.createdAt;
      out.set(k, g);
    }
    return [...out.values()];
  });
  db.messages.findMany.mockImplementation(async (args: any) =>
    messages.filter(x => matchMsg(x, args.where)),
  );
  db.booking.findMany.mockImplementation(async (args: any) => {
    const w = args.where;
    return bookings
      .filter(b => w.id.in.includes(b.id))
      .filter(
        b =>
          !w.OR ||
          w.OR.some(
            (o: any) =>
              ('userId' in o && o.userId === b.userId) ||
              ('riderId' in o && o.riderId === b.riderId),
          ),
      )
      .map(b => ({
        ...b,
        // Mirror the select: only name, profilePicture, role are requested.
        user: args.select?.user ? pick(users[b.userId], args.select.user.select) : undefined,
        rider: args.select?.rider ? pick(users[b.riderId as string], args.select.rider.select) : undefined,
      }));
  });
  db.supportCase.findMany.mockResolvedValue([]);
});

const pick = (u: Record<string, unknown>, sel: Record<string, boolean>) =>
  Object.fromEntries(Object.keys(sel).map(k => [k, u[k] ?? null]));

describe('my-threads', () => {
  it('lists only bookings the caller owns, newest first, with unread counts', async () => {
    messages.push(
      msg({ bookingId: 'b1', senderId: CUSTOMER, receiverId: RIDER, createdAt: t(1), seen: true }),
      msg({ bookingId: 'b1', senderId: RIDER, receiverId: CUSTOMER, createdAt: t(2), seen: false, text: null, images: [{ id: 'i1' }] }),
      msg({ bookingId: 'b2', senderId: RIDER, receiverId: CUSTOMER, createdAt: t(5) }),
      msg({ bookingId: 'b2', senderId: RIDER, receiverId: CUSTOMER, createdAt: t(6) }),
      msg({ bookingId: 'b2', senderId: CUSTOMER, receiverId: RIDER, createdAt: t(7), text: 'ok' }),
      msg({ bookingId: 'b3', senderId: STRANGER, receiverId: RIDER, createdAt: t(9) }),
    );
    const res = await getMyThreads(CUSTOMER, {});
    expect(res.data.map(r => r.bookingId)).toEqual(['b2', 'b1']);
    expect(res.meta).toEqual({ page: 1, limit: 20, total: 2, totalPage: 1 });

    const [b2, b1] = res.data;
    expect(b2.unreadCount).toBe(2);
    expect(b2.lastMessage).toEqual({ text: 'ok', hasImages: false, createdAt: t(7), fromMe: true });
    expect(b2.jobNumber).toBe('BB-261120-0002');
    expect(b2.bookingStatus).toBe('accepted');
    expect(b1.unreadCount).toBe(1);
    expect(b1.lastMessage).toEqual({ text: null, hasImages: true, createdAt: t(2), fromMe: false });
  });

  it('never returns another user booking, even when the caller once chatted on it', async () => {
    messages.push(
      msg({ bookingId: 'b3', senderId: STRANGER, receiverId: RIDER, createdAt: t(1) }),
      msg({ bookingId: 'b4', senderId: OLD_RIDER, receiverId: CUSTOMER, createdAt: t(2) }),
    );
    const stranger = await getMyThreads(CUSTOMER, {});
    // b3 is not the customer's; b4 is (customer), so it is listed.
    expect(stranger.data.map(r => r.bookingId)).toEqual(['b4']);

    // The former rider of b4 no longer sees it.
    const old = await getMyThreads(OLD_RIDER, {});
    expect(old.data).toEqual([]);
    expect(old.meta.total).toBe(0);

    // Booking lookup is scoped to the caller.
    const ownCall = db.booking.findMany.mock.calls.filter(c => c[0].where.OR).pop()![0];
    expect(ownCall.where.OR).toEqual([{ userId: OLD_RIDER }, { riderId: OLD_RIDER }]);
  });

  it('shows the other party without phone or email, by role', async () => {
    messages.push(msg({ bookingId: 'b2', senderId: CUSTOMER, receiverId: RIDER, createdAt: t(1) }));
    const asCustomer = await getMyThreads(CUSTOMER, {});
    expect(asCustomer.data[0].otherParty).toEqual({ name: 'Kofi', profilePicture: '/k.png', role: 'rider' });

    const asRider = await getMyThreads(RIDER, {});
    const party = asRider.data[0].otherParty as Record<string, unknown>;
    expect(party).toEqual({ name: 'Ama', profilePicture: '/a.png', role: 'user' });
    expect(party).not.toHaveProperty('phoneNumber');
    expect(party).not.toHaveProperty('email');

    const sel = db.booking.findMany.mock.calls.find(c => c[0].select?.user)[0].select;
    expect(Object.keys(sel.user.select).sort()).toEqual(['name', 'profilePicture', 'role']);
    expect(Object.keys(sel.rider.select).sort()).toEqual(['name', 'profilePicture', 'role']);
  });

  it('paginates the sorted rows', async () => {
    messages.push(
      msg({ bookingId: 'b1', senderId: CUSTOMER, receiverId: RIDER, createdAt: t(3) }),
      msg({ bookingId: 'b2', senderId: CUSTOMER, receiverId: RIDER, createdAt: t(2) }),
      msg({ bookingId: 'b4', senderId: CUSTOMER, receiverId: RIDER, createdAt: t(1) }),
    );
    const p2 = await getMyThreads(CUSTOMER, { page: 2, limit: 2 });
    expect(p2.data.map(r => r.bookingId)).toEqual(['b4']);
    expect(p2.meta).toEqual({ page: 2, limit: 2, total: 3, totalPage: 2 });
  });

  it('lists open support cases with a staff reply after the case opened', async () => {
    db.supportCase.findMany.mockResolvedValue([
      { id: 'sc1', caseNumber: 'SC-261120-AAAAAA', chatId: 'sup1', createdAt: t(0) },
      { id: 'sc2', caseNumber: 'SC-261120-BBBBBB', chatId: 'sup2', createdAt: t(30) },
    ]);
    messages.push(
      msg({ bookingId: null, chatId: 'sup1', senderId: CUSTOMER, receiverId: 'staff', createdAt: t(1) }),
      msg({ bookingId: null, chatId: 'sup1', senderId: 'staff', receiverId: CUSTOMER, createdAt: t(4), text: 'We are on it' }),
      // sup2: staff reply predates the case -> not an update of it.
      msg({ bookingId: null, chatId: 'sup2', senderId: 'staff', receiverId: CUSTOMER, createdAt: t(10) }),
    );
    const res = await getMyThreads(CUSTOMER, {});
    expect(res.data).toEqual([]);
    expect(res.support).toEqual([
      { caseId: 'sc1', caseNumber: 'SC-261120-AAAAAA', lastUpdateText: 'We are on it', lastUpdateAt: t(4) },
    ]);
    const where = db.supportCase.findMany.mock.calls[0][0].where;
    expect(where.requesterId).toBe(CUSTOMER);
    expect(where.status).toEqual({ notIn: ['resolved', 'closed'] });
  });
});
