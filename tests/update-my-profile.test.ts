// P0-SEC-2 (K4): update-my-profile only changes whitelisted fields.
import request from 'supertest';
import jwt from 'jsonwebtoken';

jest.mock('@app/shared/prisma', () => ({
  __esModule: true,
  default: {
    user: { findFirst: jest.fn(), findUnique: jest.fn(), update: jest.fn() },
  },
}));
jest.mock('@app/modules/users/user.service', () => {
  const actual = jest.requireActual('@app/modules/users/user.service');
  return {
    ...actual,
    userService: { ...actual.userService, update: jest.fn() },
  };
});

import prisma from '@app/shared/prisma';
import { userService } from '@app/modules/users/user.service';
import app from '../src/app';

const USER_ID = '64b7f0c2a1b2c3d4e5f60718';
const update = userService.update as unknown as jest.Mock;
const PATH = '/api/v1/users/update-my-profile';

function signedInAs(role: string) {
  (prisma.user.findFirst as unknown as jest.Mock).mockResolvedValue({
    id: USER_ID,
    role,
    status: 'active',
    isDeleted: false,
    verification: { status: true },
  });
  (prisma.user.findUnique as unknown as jest.Mock).mockResolvedValue({
    profilePicture: null,
    ghanaCardId: [],
    profilePictureS3: null,
    ghanaCardIdS3: [],
  });
  const token = jwt.sign(
    { userId: USER_ID, role },
    process.env.JWT_ACCESS_SECRET!,
  );
  return `Bearer ${token}`;
}

const FORBIDDEN = {
  role: 'admin',
  status: 'active',
  accountType: 'finance',
  isDeleted: false,
  riderVerified: true,
  rewardPoints: 99999,
  zoneId: '64b7f0c2a1b2c3d4e5f60799',
  referredById: '64b7f0c2a1b2c3d4e5f60798',
  email: 'attacker@example.com',
  phoneNumber: '0249999999',
  password: 'new-password',
  verification: { update: { status: true } },
  wallet: { update: { balance: 1000000 } },
  ghanaCardId: ['public/uploads/someone-else.png'],
};

beforeEach(() => update.mockResolvedValue({ id: USER_ID }));

describe('PATCH /users/update-my-profile', () => {
  it('strips privileged fields and keeps the allowed ones (JSON body)', async () => {
    const res = await request(app)
      .patch(PATH)
      .set('Authorization', signedInAs('rider'))
      .send({ ...FORBIDDEN, name: 'Ama', wasteCapacity: '120' });

    expect(res.status).toBe(200);
    expect(update).toHaveBeenCalledWith(USER_ID, {
      name: 'Ama',
      wasteCapacity: '120',
    });
  });

  it('strips privileged fields sent as multipart fields (mobile app shape)', async () => {
    const req = request(app)
      .patch(PATH)
      .set('Authorization', signedInAs('user'))
      .field('name', 'Kofi')
      .field('locationName', 'Accra')
      .field('latitude', '5.6037')
      .field('longitude', '-0.1870');
    for (const [key, value] of Object.entries(FORBIDDEN)) {
      req.field(key, typeof value === 'string' ? value : JSON.stringify(value));
    }
    const res = await req;

    expect(res.status).toBe(200);
    expect(update).toHaveBeenCalledWith(USER_ID, {
      name: 'Kofi',
      locationName: 'Accra',
      location: { type: 'Point', coordinates: [-0.187, 5.6037] },
    });
  });

  it('strips privileged fields inside the JSON `data` field', async () => {
    const res = await request(app)
      .patch(PATH)
      .set('Authorization', signedInAs('user'))
      .field('data', JSON.stringify({ ...FORBIDDEN, name: 'Esi' }));

    expect(res.status).toBe(200);
    expect(update).toHaveBeenCalledWith(USER_ID, { name: 'Esi' });
  });

  it('returns 400 and does not update when only forbidden fields are sent', async () => {
    const res = await request(app)
      .patch(PATH)
      .set('Authorization', signedInAs('user'))
      .send(FORBIDDEN);

    expect(res.status).toBe(400);
    expect(update).not.toHaveBeenCalled();
  });

  it('still requires a token', async () => {
    const res = await request(app).patch(PATH).send({ name: 'x' });
    expect(res.status).toBe(401);
    expect(update).not.toHaveBeenCalled();
  });
});

describe('update-my-profile field rules (security review follow-ups)', () => {
  it('ignores wasteCapacity from a non-rider', async () => {
    const res = await request(app)
      .patch(PATH)
      .set('Authorization', signedInAs('user'))
      .send({ name: 'Ama', wasteCapacity: 500 });
    expect(res.status).toBe(200);
    expect(update).toHaveBeenCalledWith(USER_ID, { name: 'Ama' });
  });

  it('accepts 0 as a coordinate', async () => {
    const res = await request(app)
      .patch(PATH)
      .set('Authorization', signedInAs('user'))
      .send({ latitude: 0, longitude: '0' });
    expect(res.status).toBe(200);
    expect(update).toHaveBeenCalledWith(USER_ID, {
      location: { type: 'Point', coordinates: [0, 0] },
    });
  });

  it.each([
    [{ latitude: 5.6 }],
    [{ latitude: 91, longitude: 0 }],
    [{ latitude: 0, longitude: -181 }],
    [{ latitude: 'abc', longitude: '1' }],
    [{ dateOfBirth: '2999-01-01' }],
    [{ dateOfBirth: 'not-a-date' }],
  ])('rejects %j with 400', async body => {
    const res = await request(app)
      .patch(PATH)
      .set('Authorization', signedInAs('user'))
      .send(body);
    expect(res.status).toBe(400);
    expect(update).not.toHaveBeenCalled();
  });
});

describe('userService.update response', () => {
  it('asks Prisma to omit the password hash and the OTP', async () => {
    const actual = jest.requireActual('@app/modules/users/user.service');
    const prismaUpdate = prisma.user.update as unknown as jest.Mock;
    prismaUpdate.mockResolvedValueOnce({ id: USER_ID });

    await actual.userService.update(USER_ID, { name: 'Ama' });

    const args = prismaUpdate.mock.calls[0][0];
    expect(args.omit).toEqual({ password: true, refreshFamilies: true });
    expect(args.include.verification).toEqual({ omit: { otp: true } });
  });
});
