// E2E-FIX-S6: a full job walked step by step, asserting who is told what
// (E2E-48), the rider's cancel event (E2E-53) and station addresses (E2E-56).
jest.mock('@app/shared/prisma', () => ({
  __esModule: true,
  default: {
    booking: {
      findUnique: jest.fn(),
      findUniqueOrThrow: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    user: { findUnique: jest.fn() },
    $transaction: jest.fn(),
  },
}));
jest.mock('@app/utils/socket', () => ({
  __esModule: true,
  emitToUser: jest.fn(() => 1),
  emitToRooms: jest.fn(),
  emitToChat: jest.fn(),
}));
jest.mock('@app/utils/redis', () => ({ __esModule: true, getRedis: jest.fn(() => null) }));
jest.mock('@app/modules/jobEvents/jobEvent.service', () => ({
  ...jest.requireActual('@app/modules/jobEvents/jobEvent.service'),
  transactionWithRetry: jest.fn(),
  recordJobEvent: jest.fn(async () => undefined),
  recordNumberedJobEvents: jest.fn(async () => undefined),
  updateBookingWithEvent: jest.fn(),
}));
jest.mock('@app/modules/dispatch/dispatch.service', () => ({
  ...jest.requireActual('@app/modules/dispatch/dispatch.service'),
  assertRiderCanTakeJob: jest.fn(async () => ({ capacityBags: 10, bindingLimit: 'policy' })),
  recheckRiderInTransaction: jest.fn(async () => undefined),
}));
jest.mock('@app/modules/dispatch/dispatch.offers.service', () => ({
  ...jest.requireActual('@app/modules/dispatch/dispatch.offers.service'),
  acceptOfferInTransaction: jest.fn(async () => []),
}));
jest.mock('@app/modules/dispatch/dispatch.late.service', () => ({
  ...jest.requireActual('@app/modules/dispatch/dispatch.late.service'),
  onRiderAccepted: jest.fn(async () => null),
}));
jest.mock('@app/modules/dispatch/dispatch.releaseReason', () => ({
  ...jest.requireActual('@app/modules/dispatch/dispatch.releaseReason'),
  getReassignmentInfo: jest.fn(async () => new Map()),
}));
jest.mock('@app/modules/disposal/disposal.guard', () => ({
  __esModule: true,
  assertLegacyDisposalStepAllowed: jest.fn(async () => undefined),
}));
jest.mock('@app/modules/pricing/pricing.service', () => ({
  ...jest.requireActual('@app/modules/pricing/pricing.service'),
  hasPendingQuote: jest.fn(async () => false),
}));
jest.mock('@app/modules/bookings/booking.payment', () => ({
  ...jest.requireActual('@app/modules/bookings/booking.payment'),
  confirmJobPayment: jest.fn(),
}));

import prisma from '@app/shared/prisma';
import { emitToUser } from '@app/utils/socket';
import { flushAfterResponse } from '@app/utils/afterResponse';
import { bookingServices } from '@app/modules/bookings/booking.service';
import { confirmJobPayment } from '@app/modules/bookings/booking.payment';
import { ghsLabel, jobNotice, noticeRecipients } from '@app/modules/bookings/booking.notices';
import { transactionWithRetry, updateBookingWithEvent } from '@app/modules/jobEvents/jobEvent.service';
import { notificationService } from '@app/modules/notifications/notification.service';
import { moneyPostings } from '@app/modules/ledger/ledger.postings';
import { cancellationServices } from '@app/modules/cancellation/cancellation.service';
import { rewardPointServices } from '@app/modules/rewards/rewardPoints.service';
import { paymentControllers } from '@app/modules/payments/payment.controller';
import { paymentServices } from '@app/modules/payments/payment.service';
import {
  keepStoredMapsLink,
  splitStationAddress,
  stationView,
} from '@app/modules/stations/station.view';

const CUSTOMER = '64b7f0c2a1b2c3d4e5f60701';
const RIDER = '64b7f0c2a1b2c3d4e5f60703';
const BOOKING = '6b0f215a4e4debc83e326d35';
const JOB = 'BB-261201-0047';

const db = prisma as any;
const emit = emitToUser as unknown as jest.Mock;
type Row = Record<string, any>;
let job: Row;
const withPeople = () => ({
  ...job,
  user: { id: CUSTOMER, name: 'Ama' },
  rider: job.riderId ? { id: RIDER, name: 'Kofi Rider' } : null,
  station: null,
});

let created: jest.SpyInstance;
/** The notices stored since the last call: `{to, type, title, message}`. */
const notices = async () => {
  await new Promise(resolve => setTimeout(resolve, 5));
  await flushAfterResponse();
  const out = created.mock.calls.map(([ids, p]: [string[], Row]) => ({
    to: ids[0],
    type: p.type,
    title: p.title,
    message: p.message,
    data: p.data,
  }));
  created.mockClear();
  return out;
};
const to = (list: Row[], userId: string) => list.filter(n => n.to === userId);

beforeEach(() => {
  job = {
    id: BOOKING,
    jobNumber: JOB,
    userId: CUSTOMER,
    riderId: null,
    status: 'pending',
    riderSearchStatus: 'active',
    riderSearchExpiresAt: null,
    wasteSize: 10,
    paymentMethod: 'cash',
    price: 48,
    pricePesewas: 4800,
    isPaid: false,
    isPaidByCustomer: false,
    paymentReceivable: false,
  };
  db.booking.findUnique.mockImplementation(async () => withPeople());
  db.booking.findUniqueOrThrow.mockImplementation(async () => withPeople());
  db.booking.update.mockImplementation(async ({ data }: Row) => {
    Object.assign(job, data);
    return withPeople();
  });
  db.booking.updateMany.mockImplementation(async ({ data }: Row) => {
    Object.assign(job, data);
    return { count: 1 };
  });
  // E2E-FIX-S7: the accept answer's rider block comes from this read (no
  // longer loaded inside the accept transaction).
  db.user.findUnique.mockResolvedValue({
    id: RIDER,
    name: 'Kofi Rider',
    role: 'rider',
    riderVerified: true,
    isDeleted: false,
    location: null,
    wasteCapacity: 50,
    zoneId: null,
  });
  db.$transaction.mockImplementation((fn: (tx: unknown) => unknown) => fn(prisma));
  (transactionWithRetry as jest.Mock).mockImplementation((fn: (tx: unknown) => unknown) => fn(prisma));
  (updateBookingWithEvent as jest.Mock).mockImplementation(async (_where: Row, data: Row) => {
    Object.assign(job, data);
    return 1;
  });
  (confirmJobPayment as jest.Mock).mockImplementation(async () => {
    Object.assign(job, { status: 'payment_collected', isPaid: true });
    return { ...job };
  });
  created = jest
    .spyOn(notificationService, 'createNotificationForUsers')
    .mockResolvedValue([] as never);
  jest.spyOn(moneyPostings, 'splitForBooking').mockResolvedValue({
    commissionPesewas: 1000,
    taxPesewas: 800,
  } as never);
  jest.spyOn(moneyPostings, 'assertRiderMoneyInTx').mockResolvedValue(undefined as never);
  jest.spyOn(moneyPostings, 'reserveCommission').mockResolvedValue(undefined as never);
  jest.spyOn(moneyPostings, 'releaseReservations').mockResolvedValue(undefined as never);
  jest
    .spyOn(rewardPointServices, 'applyBookingCompletionPointRewards')
    .mockResolvedValue(undefined as never);
  jest.spyOn(cancellationServices, 'assessCustomerCancel').mockResolvedValue({
    stage: 'before_travel',
    warning: null,
    feePesewas: 0,
    travelBasis: null,
    gps: null,
  } as never);
  jest.spyOn(cancellationServices, 'afterCustomerCancel').mockResolvedValue(undefined as never);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
});

const callController = async (handler: unknown, userId: string, role: string) => {
  const res: Row = { status: jest.fn(() => res), json: jest.fn(() => res), locals: {} };
  const next = jest.fn();
  await (handler as (...a: unknown[]) => unknown)(
    { body: { bookingId: BOOKING }, params: {}, query: {}, user: { userId, role } },
    res,
    next,
  );
  await new Promise(resolve => setTimeout(resolve, 5));
  expect(next).not.toHaveBeenCalled();
};

describe('a full cash job: who is told what (E2E-48)', () => {
  it('gives every notice to the right party in its own words', async () => {
    const all: Row[] = [];
    const step = async () => {
      const list = await notices();
      all.push(...list);
      return list;
    };

    // 1. The rider accepts.
    await bookingServices.acceptBooking(BOOKING, RIDER);
    let n = await step();
    expect(to(n, CUSTOMER)).toEqual([
      expect.objectContaining({ type: 'booking_accepted', message: 'Kofi Rider accepted your booking.' }),
    ]);
    expect(to(n, RIDER)).toEqual([
      expect.objectContaining({ title: 'Job Accepted', message: `You accepted job ${JOB}. Head to the pickup point.` }),
    ]);
    expect(emit).toHaveBeenCalledWith(CUSTOMER, 'booking:accepted', expect.objectContaining({ bookingId: BOOKING }));

    // 2. The rider arrives: only the customer is told.
    await bookingServices.markArrivedAtPickup(BOOKING, RIDER);
    n = await step();
    expect(n).toEqual([
      expect.objectContaining({
        to: CUSTOMER,
        type: 'rider_arrived_pickup',
        message: 'Your rider has arrived at the pickup point.',
      }),
    ]);

    // 3. Garbage ready (customer), 4. collected (rider).
    await bookingServices.giveGarbage(BOOKING, CUSTOMER);
    n = await step();
    expect(to(n, CUSTOMER)[0].title).toBe('Rider Notified');
    expect(to(n, RIDER)[0].message).toMatch(/Confirm collection/);
    await bookingServices.collectGarbage(BOOKING, RIDER);
    n = await step();
    expect(to(n, CUSTOMER)[0].message).toMatch(/You can now pay/);
    expect(to(n, RIDER)[0].message).toBe(`You confirmed the collection for job ${JOB}. The customer can now pay.`);

    // 5. The customer starts an online payment: the rider gets no notice.
    jest.spyOn(paymentServices, 'initiateBookingPayment').mockResolvedValue({ reused: false } as never);
    await callController(paymentControllers.initiatePayment, CUSTOMER, 'user');
    n = await step();
    expect(n).toEqual([
      expect.objectContaining({ to: CUSTOMER, type: 'booking_payment_initiated', title: 'Payment Started' }),
    ]);
    expect(emit).toHaveBeenCalledWith(RIDER, 'payment:initiated', expect.anything());

    // 6. The customer chooses cash instead.
    job.isPaidByCustomer = true;
    jest.spyOn(paymentServices, 'initiateBookingPaymentCash').mockResolvedValue({ ...job } as never);
    await callController(paymentControllers.initiateBookingPaymentCash, CUSTOMER, 'user');
    n = await step();
    expect(to(n, CUSTOMER)).toEqual([
      expect.objectContaining({
        type: 'booking_payment_cash_completed',
        message: `You chose to pay GHS 48.00 in cash for job ${JOB}. Hand the cash to your rider.`,
      }),
    ]);
    expect(to(n, RIDER)[0].message).toBe(
      `The customer pays GHS 48.00 in cash for job ${JOB}. Confirm once you receive it.`,
    );

    // 7. The rider confirms the cash.
    await bookingServices.markPaymentCollectedAtPickup(BOOKING, RIDER);
    n = await step();
    expect(to(n, CUSTOMER)[0].message).toBe(
      `You paid GHS 48.00 in cash for job ${JOB}. Your rider confirmed it.`,
    );
    expect(to(n, RIDER)[0].message).toBe(`You confirmed GHS 48.00 in cash for job ${JOB}.`);

    // 8. To the station, 9. completed.
    await bookingServices.markHeadingToStation(BOOKING, RIDER, '64b7f0c2a1b2c3d4e5f60799');
    n = await step();
    expect(to(n, CUSTOMER)[0].message).toBe('Your rider is taking your waste to the disposal station.');
    expect(to(n, RIDER)[0].message).toBe(`You are heading to the station with job ${JOB}.`);
    await bookingServices.markCompleted(BOOKING, RIDER);
    n = await step();
    expect(to(n, CUSTOMER)).toEqual([
      expect.objectContaining({ type: 'booking_completed', message: `Your pickup ${JOB} is complete. Thank you.` }),
    ]);
    expect(to(n, RIDER)[0].message).toBe(`You completed job ${JOB}.`);

    // Across the whole job: never the database id, never third-person wording
    // to the customer, never "your booking"/"your rider" to the rider.
    expect(all.length).toBe(16);
    for (const notice of all) {
      expect(`${notice.title} ${notice.message}`).not.toContain(BOOKING);
      expect(notice.data).toEqual(expect.objectContaining({ bookingId: BOOKING, jobNumber: JOB }));
      if (notice.to === CUSTOMER) expect(notice.message).not.toMatch(/^Customer |The customer/);
      if (notice.to === RIDER) expect(notice.message).not.toMatch(/your (booking|rider|garbage|waste)/i);
    }
  });

  it('names the audience of one-party events', () => {
    expect(noticeRecipients(CUSTOMER, RIDER, 'arrived_pickup')).toEqual([{ userId: CUSTOMER, role: 'customer' }]);
    expect(noticeRecipients(CUSTOMER, RIDER, 'payment_initiated')).toEqual([{ userId: CUSTOMER, role: 'customer' }]);
    expect(noticeRecipients(CUSTOMER, RIDER, 'cancelled_by_customer')).toEqual([{ userId: RIDER, role: 'rider' }]);
    expect(noticeRecipients(CUSTOMER, RIDER, 'completed')).toHaveLength(2);
    expect(ghsLabel(4805)).toBe('GHS 48.05');
    expect(ghsLabel(null)).toBe('');
    expect(jobNotice('cash_declared', 'customer', {}).message).toBe(
      'You chose to pay in cash for the job. Hand the cash to your rider.',
    );
  });
});

describe('customer cancels after the rider accepted (E2E-53)', () => {
  it('tells the rider on the socket and in a notification; the customer gets no notice', async () => {
    Object.assign(job, { riderId: RIDER, status: 'accepted', acceptedAt: new Date() });
    const out = await bookingServices.declineBooking(BOOKING, CUSTOMER, '  Changed my mind ', 'user');
    expect(out.message).toBe('Booking cancelled successfully');
    const n = await notices();
    expect(n).toEqual([
      expect.objectContaining({
        to: RIDER,
        type: 'booking_cancelled',
        title: 'Job Cancelled',
        message: `The customer cancelled job ${JOB}. You do not need to go to the pickup.`,
        data: expect.objectContaining({
          bookingId: BOOKING,
          jobNumber: JOB,
          reason: 'Changed my mind',
          cancelledBy: 'customer',
          status: 'cancelled',
        }),
      }),
    ]);
    expect(emit).toHaveBeenCalledWith(RIDER, 'booking:cancelled', {
      bookingId: BOOKING,
      jobNumber: JOB,
      reason: 'Changed my mind',
      cancelledBy: 'customer',
      status: 'cancelled',
      message: `The customer cancelled job ${JOB}. You do not need to go to the pickup.`,
    });
  });

  it('sends nothing when no rider is assigned', async () => {
    await bookingServices.declineBooking(BOOKING, CUSTOMER, undefined, 'user');
    expect(await notices()).toEqual([]);
    expect(emit).not.toHaveBeenCalledWith(expect.anything(), 'booking:cancelled', expect.anything());
  });
});

describe('station address and map link (E2E-56)', () => {
  it('splits the stored text into a clean address and a full link', () => {
    expect(splitStationAddress('Spintex area, Accra (Google Maps: maps.app.goo.gl/XdKh6pvj66gjeBc2A)')).toEqual({
      address: 'Spintex area, Accra',
      mapsUrl: 'https://maps.app.goo.gl/XdKh6pvj66gjeBc2A',
    });
    expect(splitStationAddress('Achimota (near the mall), Accra - https://maps.app.goo.gl/q1uX')).toEqual({
      address: 'Achimota (near the mall), Accra',
      mapsUrl: 'https://maps.app.goo.gl/q1uX',
    });
    expect(splitStationAddress('Pantang, Adenta area, Accra')).toEqual({
      address: 'Pantang, Adenta area, Accra',
      mapsUrl: null,
    });
  });

  it('builds the view without changing other fields; falls back to the coordinates', () => {
    const view = stationView({
      id: 's1',
      name: 'Zoompak Spintex',
      address: 'Spintex area, Accra (Google Maps: maps.app.goo.gl/XdKh6pvj66gjeBc2A)',
      location: { type: 'Point', coordinates: [-0.1, 5.6] },
    });
    expect(view).toEqual({
      id: 's1',
      name: 'Zoompak Spintex',
      address: 'Spintex area, Accra',
      mapsUrl: 'https://maps.app.goo.gl/XdKh6pvj66gjeBc2A',
      location: { type: 'Point', coordinates: [-0.1, 5.6] },
    });
    expect(stationView({ address: 'Plain', location: { coordinates: [-0.1, 5.6] } }).mapsUrl).toBe(
      'https://www.google.com/maps/search/?api=1&query=5.6,-0.1',
    );
    expect(stationView({ address: 'Plain' }).mapsUrl).toBeNull();
  });

  it('keeps the stored link when an edit sends the clean address', () => {
    const stored = 'Spintex area, Accra (Google Maps: maps.app.goo.gl/XdKh6pvj66gjeBc2A)';
    expect(keepStoredMapsLink('Spintex Road, Accra', stored)).toBe(
      'Spintex Road, Accra (Google Maps: maps.app.goo.gl/XdKh6pvj66gjeBc2A)',
    );
    expect(keepStoredMapsLink('New (Google Maps: maps.app.goo.gl/abc)', stored)).toBe(
      'New (Google Maps: maps.app.goo.gl/abc)',
    );
    expect(keepStoredMapsLink('Plain', 'Old plain')).toBe('Plain');
  });
});
