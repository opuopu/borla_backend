// MA-1z2: rider sees no customer email on GET /bookings/:id; refused chat sends delete uploads.
jest.mock('@app/shared/prisma', () => ({
  __esModule: true,
  default: {
    booking: { findUnique: jest.fn(), count: jest.fn().mockResolvedValue(1) },
    rating: { aggregate: jest.fn(), count: jest.fn() },
    paymentAllocation: { findUnique: jest.fn().mockResolvedValue(null) },
    jobEvent: { findMany: jest.fn().mockResolvedValue([]) },
  },
}));
jest.mock('@app/modules/messages/message.service', () => ({
  messageServices: { sendMessage: jest.fn() },
}));
jest.mock('@app/utils/socket', () => ({
  ADMIN_SUPPORT_ROOM: 'admin',
  emitToRooms: jest.fn(),
}));

import fs from 'fs';
import os from 'os';
import path from 'path';
import prisma from '@app/shared/prisma';
import { bookingServices } from '@app/modules/bookings/booking.service';
import { toCustomerViewForRider } from '@app/modules/bookings/booking.publicRider';
import { messageServices } from '@app/modules/messages/message.service';
import { messageControllers } from '@app/modules/messages/message.controller';
import {
  discardUploadsOnError,
  removeUploadedFiles,
} from '@app/modules/messages/message.cleanup';

const db = prisma as unknown as Record<string, Record<string, jest.Mock>>;
const CUSTOMER = '64b7f0c2a1b2c3d4e5f60801';
const RIDER = '64b7f0c2a1b2c3d4e5f60802';
const BOOKING = '64b7f0c2a1b2c3d4e5f60804';

const customerRow = {
  id: CUSTOMER,
  name: 'Ama',
  email: 'ama@example.test',
  phoneNumber: '+233201111111',
  profilePicture: '/a.png',
};
const riderRow = { id: RIDER, name: 'Kofi', phoneNumber: '+233200000000' };

const tmpFile = () => {
  const p = path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), 'chatimg-')),
    'a.png',
  );
  fs.writeFileSync(p, 'x');
  return p;
};

beforeEach(() => {
  jest.clearAllMocks();
  db.booking.count.mockResolvedValue(1);
  db.rating.aggregate.mockResolvedValue({
    _avg: { rating: 4 },
    _count: { rating: 1 },
  });
});

describe('customer view for the rider', () => {
  it('helper: no email; phone only while open', () => {
    const open = toCustomerViewForRider(customerRow, 'accepted') as Record<string, unknown>;
    expect(open).not.toHaveProperty('email');
    expect(open.phoneNumber).toBe(customerRow.phoneNumber);
    const done = toCustomerViewForRider(customerRow, 'completed') as Record<string, unknown>;
    expect(done).not.toHaveProperty('email');
    expect(done).not.toHaveProperty('phoneNumber');
    expect(done).toMatchObject({ id: CUSTOMER, name: 'Ama', profilePicture: '/a.png' });
  });

  it('GET /bookings/:id for the rider hides the email; the customer keeps it', async () => {
    const row = (status: string) => ({
      id: BOOKING, userId: CUSTOMER, riderId: RIDER, status, user: customerRow, rider: riderRow,
    });
    db.booking.findUnique.mockResolvedValue(row('accepted'));
    const asRider = await bookingServices.getBookingById(BOOKING, RIDER);
    const u = asRider.user as Record<string, unknown>;
    expect(u).not.toHaveProperty('email');
    expect(u.phoneNumber).toBe(customerRow.phoneNumber);

    db.booking.findUnique.mockResolvedValue(row('completed'));
    const finished = (await bookingServices.getBookingById(BOOKING, RIDER)).user as Record<string, unknown>;
    expect(finished).not.toHaveProperty('email');
    expect(finished).not.toHaveProperty('phoneNumber');

    db.booking.findUnique.mockResolvedValue(row('accepted'));
    const asCustomer = await bookingServices.getBookingById(BOOKING, CUSTOMER);
    expect((asCustomer.user as Record<string, unknown>).email).toBe(customerRow.email);
  });
});

describe('GET /bookings/:id ratedByMe (MA-1y)', () => {
  const row = { id: BOOKING, userId: CUSTOMER, riderId: RIDER, status: 'completed', user: customerRow, rider: riderRow };
  it('is true once the customer rated, false before', async () => {
    db.booking.findUnique.mockResolvedValue(row);
    db.rating.count.mockResolvedValue(1);
    expect(await bookingServices.getBookingById(BOOKING, CUSTOMER)).toMatchObject({ ratedByMe: true });
    expect(db.rating.count).toHaveBeenCalledWith({ where: { bookingId: BOOKING } });
    db.rating.count.mockResolvedValue(0);
    expect(await bookingServices.getBookingById(BOOKING, CUSTOMER)).toMatchObject({ ratedByMe: false });
  });
  it('is false for the rider without a lookup, and set when no rider is assigned', async () => {
    db.booking.findUnique.mockResolvedValue(row);
    expect(await bookingServices.getBookingById(BOOKING, RIDER)).toMatchObject({ ratedByMe: false });
    expect(db.rating.count).not.toHaveBeenCalled();
    db.booking.findUnique.mockResolvedValue({ ...row, riderId: null, rider: null });
    db.rating.count.mockResolvedValue(0);
    expect(await bookingServices.getBookingById(BOOKING, CUSTOMER)).toMatchObject({ ratedByMe: false });
  });
});

describe('refused chat send removes uploaded images', () => {
  it('removeUploadedFiles deletes files and ignores missing ones', () => {
    const f = tmpFile();
    removeUploadedFiles([{ path: f }, { path: f + '.missing' }]);
    expect(fs.existsSync(f)).toBe(false);
    expect(() => removeUploadedFiles(undefined)).not.toThrow();
  });

  it('controller: a 409 from the service deletes the files and rethrows', async () => {
    const f = tmpFile();
    const err = new Error('closed');
    (messageServices.sendMessage as jest.Mock).mockRejectedValue(err);
    const next = jest.fn();
    await messageControllers.sendMessage(
      { user: { userId: CUSTOMER }, params: { bookingId: BOOKING }, body: { text: 'hi' }, files: [{ path: f }] } as never,
      {} as never,
      next,
    );
    await new Promise(r => setImmediate(r));
    expect(next).toHaveBeenCalledWith(err);
    expect(fs.existsSync(f)).toBe(false);
  });

  it('validation failure deletes the files; success keeps them', () => {
    const f = tmpFile();
    const failing = discardUploadsOnError((_req, _res, next) => next(new Error('bad')));
    const next = jest.fn();
    failing({ files: [{ path: f }] } as never, {} as never, next);
    expect(next).toHaveBeenCalledWith(expect.any(Error));
    expect(fs.existsSync(f)).toBe(false);

    const g = tmpFile();
    const ok = discardUploadsOnError((_req, _res, n) => n());
    ok({ files: [{ path: g }] } as never, {} as never, jest.fn());
    expect(fs.existsSync(g)).toBe(true);
    fs.unlinkSync(g);
  });
});
