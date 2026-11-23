// MA-6b0 (CD-32): rider hazardous-waste report. Validation, ownership, status guard,
// state change + job event, automatic refund hook, no charge, duplicate 409, case failure never undoes the cancel.
jest.mock('@app/shared/prisma', () => {
  const db: any = {
    booking: { findUnique: jest.fn() },
    user: { findUnique: jest.fn() },
    hazardousReport: { findUnique: jest.fn(), create: jest.fn() },
    refundRequest: { create: jest.fn() },
    paymentTransaction: { create: jest.fn() },
  };
  return { __esModule: true, default: db };
});
jest.mock('@app/modules/jobEvents/jobEvent.service', () => ({
  transactionWithRetry: jest.fn(),
  recordJobEvent: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('@app/modules/ledger/ledger.postings', () => ({
  moneyPostings: {
    releaseReservations: jest.fn().mockResolvedValue(undefined),
    refundJob: jest.fn(),
    chargeCancellationFee: jest.fn(),
  },
}));
jest.mock('@app/modules/notifications/notification.service', () => ({
  notificationService: { createNotificationForUsers: jest.fn().mockResolvedValue([]) },
}));
jest.mock('@app/modules/settings/settings.service', () => ({
  getSetting: jest.fn().mockResolvedValue('Contact an authorised handler.'),
}));
jest.mock('@app/modules/supportCases/supportCase.safety', () => ({
  openFromHazardReport: jest.fn(),
}));
jest.mock('@app/utils/socket', () => ({ emitToUser: jest.fn() }));
jest.mock('@app/modules/refunds/refund.service', () => ({
  refundServices: { autoRefundIfPaidUnserved: jest.fn().mockResolvedValue([]) },
}));

import prisma from '@app/shared/prisma';
import { transactionWithRetry, recordJobEvent } from '@app/modules/jobEvents/jobEvent.service';
import { moneyPostings } from '@app/modules/ledger/ledger.postings';
import { notificationService } from '@app/modules/notifications/notification.service';
import { openFromHazardReport } from '@app/modules/supportCases/supportCase.safety';
import { emitToUser } from '@app/utils/socket';
import { refundServices } from '@app/modules/refunds/refund.service';
import { bookingValidations } from '@app/modules/bookings/booking.validation';
import { hazardServices } from '@app/modules/bookings/booking.hazard';

const db = prisma as any;
const id = (n: number) => String(n).padStart(24, '0');
const BOOKING = id(50);
const RIDER = id(1);
const CUSTOMER = id(2);
const photos = ['/uploads/a.jpg', '/uploads/b.jpg'];
const schema = bookingValidations.hazardousReportZodSchema;
const tx: any = {
  booking: { updateMany: jest.fn() },
  hazardousReport: { create: jest.fn() },
};

beforeEach(() => {
  jest.clearAllMocks();
  db.booking.findUnique.mockResolvedValue({
    id: BOOKING,
    userId: CUSTOMER,
    riderId: RIDER,
    status: 'accepted',
    jobNumber: 'BB-261121-0001',
  });
  db.hazardousReport.findUnique.mockResolvedValue(null);
  db.user.findUnique.mockResolvedValue({ role: 'rider', zoneId: id(9) });
  tx.booking.updateMany.mockResolvedValue({ count: 1 });
  tx.hazardousReport.create.mockImplementation(({ data }: any) =>
    Promise.resolve({ id: id(70), caseId: null, ...data }),
  );
  (transactionWithRetry as jest.Mock).mockImplementation((fn: any) => fn(tx));
  (openFromHazardReport as jest.Mock).mockResolvedValue({ id: id(80) });
});

describe('hazardous report validation', () => {
  const parse = (body: unknown) => schema.safeParseAsync({ params: { id: BOOKING }, body });

  it('accepts each type and rejects an unknown one', async () => {
    for (const type of ['medical', 'chemical', 'batteries', 'flammable']) {
      expect((await parse({ type })).success).toBe(true);
    }
    expect((await parse({ type: 'radioactive' })).success).toBe(false);
    expect((await parse({})).success).toBe(false);
  });

  it('requires a note for "other" and caps the note at 500', async () => {
    expect((await parse({ type: 'other' })).success).toBe(false);
    expect((await parse({ type: 'other', note: '   ' })).success).toBe(false);
    expect((await parse({ type: 'other', note: 'Asbestos sheets' })).success).toBe(true);
    expect((await parse({ type: 'medical', note: 'x'.repeat(501) })).success).toBe(false);
    expect((await parse({ type: 'medical', note: 'x'.repeat(500) })).success).toBe(true);
  });
});

describe('reportHazard', () => {
  it('needs 1 to 5 photos', async () => {
    await expect(
      hazardServices.reportHazard(BOOKING, RIDER, { type: 'medical', photos: [] }),
    ).rejects.toMatchObject({ statusCode: 400 });
    await expect(
      hazardServices.reportHazard(BOOKING, RIDER, {
        type: 'medical',
        photos: ['1', '2', '3', '4', '5', '6'],
      }),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(tx.booking.updateMany).not.toHaveBeenCalled();
  });

  it('only the assigned rider may report (403)', async () => {
    await expect(
      hazardServices.reportHazard(BOOKING, id(3), { type: 'medical', photos }),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(tx.booking.updateMany).not.toHaveBeenCalled();
  });

  it('only accepted or arrived_pickup (409 otherwise)', async () => {
    for (const status of ['pending', 'collected', 'completed', 'cancelled']) {
      db.booking.findUnique.mockResolvedValue({
        id: BOOKING,
        userId: CUSTOMER,
        riderId: RIDER,
        status,
        jobNumber: null,
      });
      await expect(
        hazardServices.reportHazard(BOOKING, RIDER, { type: 'medical', photos }),
      ).rejects.toMatchObject({ statusCode: 409, code: 'HAZARD_WRONG_STATUS' });
    }
    expect(tx.booking.updateMany).not.toHaveBeenCalled();
  });

  it('cancels with the hazard reason and records job.hazardous_reported by the rider', async () => {
    db.booking.findUnique.mockResolvedValue({
      id: BOOKING,
      userId: CUSTOMER,
      riderId: RIDER,
      status: 'arrived_pickup',
      jobNumber: 'BB-261121-0001',
    });
    const r: any = await hazardServices.reportHazard(BOOKING, RIDER, {
      type: 'chemical',
      note: ' Paint tins ',
      photos,
    });

    const upd = tx.booking.updateMany.mock.calls[0][0];
    expect(upd.where).toMatchObject({ id: BOOKING, riderId: RIDER, status: 'arrived_pickup' });
    expect(upd.data).toMatchObject({
      status: 'cancelled',
      cancellationReason: 'hazardous_waste',
      riderSearchStatus: 'cancelled',
    });
    expect(recordJobEvent).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        bookingId: BOOKING,
        type: 'job.hazardous_reported',
        fromStatus: 'arrived_pickup',
        toStatus: 'cancelled',
        actor: { type: 'rider', id: RIDER },
        data: { type: 'chemical', photoCount: 2 },
      }),
    );
    expect(tx.hazardousReport.create.mock.calls[0][0].data).toMatchObject({
      bookingId: BOOKING,
      riderId: RIDER,
      customerId: CUSTOMER,
      type: 'chemical',
      note: 'Paint tins',
      photos,
    });
    expect(moneyPostings.releaseReservations).toHaveBeenCalledWith(tx, BOOKING, 'job_cancelled');
    expect(r.caseId).toBe(id(80));
    expect(openFromHazardReport).toHaveBeenCalledTimes(1);
    // Customer notice + socket carry the guidance text.
    expect(notificationService.createNotificationForUsers).toHaveBeenCalledWith(
      [CUSTOMER],
      expect.objectContaining({ message: 'Contact an authorised handler.' }),
    );
    expect(emitToUser).toHaveBeenCalledWith(
      CUSTOMER,
      'job.hazardous_reported',
      expect.objectContaining({ bookingId: BOOKING, guidance: 'Contact an authorised handler.' }),
    );
  });

  it('runs the automatic refund once (owner decision) and creates no fee or payment', async () => {
    await hazardServices.reportHazard(BOOKING, RIDER, { type: 'medical', photos });
    expect(refundServices.autoRefundIfPaidUnserved).toHaveBeenCalledTimes(1);
    expect(refundServices.autoRefundIfPaidUnserved).toHaveBeenCalledWith(BOOKING, expect.any(String));
    expect(db.refundRequest.create).not.toHaveBeenCalled();
    expect(db.paymentTransaction.create).not.toHaveBeenCalled();
    expect(moneyPostings.refundJob).not.toHaveBeenCalled();
    expect(moneyPostings.chargeCancellationFee).not.toHaveBeenCalled();
    // Only the reservation release touches the ledger.
    expect(Object.keys(tx)).toEqual(['booking', 'hazardousReport']);
  });

  it('a refund failure never undoes the cancel', async () => {
    (refundServices.autoRefundIfPaidUnserved as jest.Mock).mockRejectedValueOnce(new Error('down'));
    const r = await hazardServices.reportHazard(BOOKING, RIDER, { type: 'medical', photos });
    expect(r.status).toBe('cancelled');
  });

  it('a second report is 409 (existing row, or the unique key under a race)', async () => {
    db.hazardousReport.findUnique.mockResolvedValue({ id: id(70) });
    await expect(
      hazardServices.reportHazard(BOOKING, RIDER, { type: 'medical', photos }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'HAZARD_ALREADY_REPORTED' });
    expect(tx.booking.updateMany).not.toHaveBeenCalled();

    db.hazardousReport.findUnique.mockResolvedValue(null);
    tx.hazardousReport.create.mockRejectedValue(Object.assign(new Error('dup'), { code: 'P2002' }));
    await expect(
      hazardServices.reportHazard(BOOKING, RIDER, { type: 'medical', photos }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'HAZARD_ALREADY_REPORTED' });
  });

  it('a lost status race is 409 and nothing else runs', async () => {
    tx.booking.updateMany.mockResolvedValue({ count: 0 });
    await expect(
      hazardServices.reportHazard(BOOKING, RIDER, { type: 'medical', photos }),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(recordJobEvent).not.toHaveBeenCalled();
    expect(moneyPostings.releaseReservations).not.toHaveBeenCalled();
  });

  it('a failed safety case does not undo the cancel', async () => {
    (openFromHazardReport as jest.Mock).mockRejectedValue(new Error('boom'));
    const spy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const r: any = await hazardServices.reportHazard(BOOKING, RIDER, { type: 'medical', photos });
    spy.mockRestore();
    expect(r.status).toBe('cancelled');
    expect(r.caseId).toBeNull();
    expect(emitToUser).toHaveBeenCalled();
  });
});

describe('getHazardReport', () => {
  const row = { id: id(70), bookingId: BOOKING, customerId: CUSTOMER, riderId: RIDER, type: 'medical' };
  beforeEach(() => db.hazardousReport.findUnique.mockResolvedValue(row));

  it('the customer (with guidance), the rider and staff can read it', async () => {
    const c: any = await hazardServices.getHazardReport(BOOKING, { userId: CUSTOMER, role: 'user' }, ['admin']);
    expect(c.guidance).toBe('Contact an authorised handler.');
    const r: any = await hazardServices.getHazardReport(BOOKING, { userId: RIDER, role: 'rider' }, ['admin']);
    expect(r.guidance).toBeUndefined();
    await expect(
      hazardServices.getHazardReport(BOOKING, { userId: id(5), role: 'admin' }, ['admin']),
    ).resolves.toBeTruthy();
  });

  it('anyone else gets 404', async () => {
    await expect(
      hazardServices.getHazardReport(BOOKING, { userId: id(5), role: 'user' }, ['admin']),
    ).rejects.toMatchObject({ statusCode: 404 });
  });
});
