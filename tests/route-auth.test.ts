// P0-SEC-1 (K3, K5, K10): endpoints that used to be public now require a
// signed-in account with the right role.
import request from 'supertest';
import jwt from 'jsonwebtoken';

jest.mock('@app/shared/prisma', () => ({
  __esModule: true,
  default: { user: { findFirst: jest.fn() } },
}));

// Services behind the routes: replaced so an allowed request never reaches
// the database or Hubtel.
jest.mock('@app/modules/payments/payment.service', () => {
  const actual = jest.requireActual('@app/modules/payments/payment.service');
  return {
    ...actual,
    paymentServices: { ...actual.paymentServices, processRefund: jest.fn() },
  };
});
jest.mock('@app/modules/users/user.service', () => {
  const actual = jest.requireActual('@app/modules/users/user.service');
  return {
    ...actual,
    userService: { ...actual.userService, getById: jest.fn(), create: jest.fn() },
  };
});
jest.mock('@app/modules/otp/otp.service', () => {
  const actual = jest.requireActual('@app/modules/otp/otp.service');
  return {
    ...actual,
    otpServices: { ...actual.otpServices, resendOtp: jest.fn() },
  };
});
jest.mock('@app/modules/contents/content.service', () => {
  const actual = jest.requireActual('@app/modules/contents/content.service');
  return {
    ...actual,
    contentsService: {
      ...actual.contentsService,
      updateContents: jest.fn(),
      contactUs: jest.fn(),
      getContents: jest.fn(),
    },
  };
});

import prisma from '@app/shared/prisma';
import { paymentServices } from '@app/modules/payments/payment.service';
import { userService } from '@app/modules/users/user.service';
import { contentsService } from '@app/modules/contents/content.service';
import { otpServices } from '@app/modules/otp/otp.service';
import app from '../src/app';

const findUser = prisma.user.findFirst as unknown as jest.Mock;
const USER_ID = '64b7f0c2a1b2c3d4e5f60718';

function tokenFor(role: string) {
  return jwt.sign({ userId: USER_ID, role }, process.env.JWT_ACCESS_SECRET!);
}

// tokenRole lets a test give the token a different role from the database.
function signedInAs(role: string, tokenRole: string = role) {
  findUser.mockResolvedValue({
    id: USER_ID,
    role,
    status: 'active',
    isDeleted: false,
    verification: { status: true },
  });
  return `Bearer ${tokenFor(tokenRole)}`;
}

type Method = 'get' | 'post' | 'patch';
const ROUTES: Array<{
  method: Method;
  path: string;
  allowed: string;
  denied: string;
  service: () => jest.Mock;
  /** Route intentionally answers 410 Gone (replaced by the refund queue). */
  gone?: boolean;
}> = [
  {
    method: 'post',
    path: '/api/v1/payments/refund/initiate',
    allowed: 'admin',
    denied: 'sub_admin',
    service: () => paymentServices.processRefund as unknown as jest.Mock,
    gone: true,
  },
  {
    method: 'post',
    path: '/api/v1/users',
    allowed: 'admin',
    denied: 'user',
    service: () => userService.create as unknown as jest.Mock,
  },
  {
    method: 'get',
    path: `/api/v1/users/${USER_ID}`,
    allowed: 'sub_admin',
    denied: 'rider',
    service: () => userService.getById as unknown as jest.Mock,
  },
  {
    method: 'patch',
    path: '/api/v1/contents',
    allowed: 'super_admin',
    denied: 'institute',
    service: () => contentsService.updateContents as unknown as jest.Mock,
  },
  {
    method: 'post',
    path: '/api/v1/contents/contact-message',
    allowed: 'user',
    denied: 'vendor',
    service: () => contentsService.contactUs as unknown as jest.Mock,
  },
];

describe.each(ROUTES)('$method $path', route => {
  it('returns 401 without a token and never calls the service', async () => {
    const res = await request(app)[route.method](route.path).send({});
    expect(res.status).toBe(401);
    expect(route.service()).not.toHaveBeenCalled();
  });

  it('returns 401 with an invalid token', async () => {
    const res = await request(app)
      [route.method](route.path)
      .set('Authorization', 'Bearer not-a-jwt')
      .send({});
    expect(res.status).toBe(401);
    expect(route.service()).not.toHaveBeenCalled();
  });

  it(`rejects the ${route.denied} role`, async () => {
    const res = await request(app)
      [route.method](route.path)
      .set('Authorization', signedInAs(route.denied))
      .send({});
    expect(res.status).toBe(401);
    expect(route.service()).not.toHaveBeenCalled();
  });
});

describe('allowed roles reach the handler', () => {
  it.each(ROUTES)(
    '$allowed: $method $path',
    async route => {
      route.service().mockResolvedValueOnce({ ok: true });
      (otpServices.resendOtp as unknown as jest.Mock).mockResolvedValueOnce('t');
      const res = await request(app)
        [route.method](route.path)
        .set('Authorization', signedInAs(route.allowed))
        .send({ orderId: 'x', reason: 'test', name: 'N', password: 'Passw0rd1' });
      if (route.gone) {
        // Authorised callers get 410; the old handler is never reached.
        expect(res.status).toBe(410);
        expect(route.service()).not.toHaveBeenCalled();
        return;
      }
      expect(res.status).toBe(200);
      expect(route.service()).toHaveBeenCalledTimes(1);
    },
  );

  it('keeps GET /contents public', async () => {
    (contentsService.getContents as unknown as jest.Mock).mockResolvedValueOnce(
      {},
    );
    const res = await request(app).get('/api/v1/contents');
    expect(res.status).toBe(200);
  });
});

describe('POST /users body whitelist (scanner finding)', () => {
  const create = () => userService.create as unknown as jest.Mock;

  beforeEach(() => {
    create().mockResolvedValue({ email: 'a@b.c', phoneNumber: null });
    (otpServices.resendOtp as unknown as jest.Mock).mockResolvedValue('t');
  });

  it.each(['admin', 'sub_admin', 'super_admin'])(
    'rejects creating a %s account',
    async role => {
      const res = await request(app)
        .post('/api/v1/users')
        .set('Authorization', signedInAs('sub_admin'))
        .send({ name: 'N', password: 'Passw0rd1', role });
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(create()).not.toHaveBeenCalled();
    },
  );

  it('strips privileged fields before the service sees the body', async () => {
    const res = await request(app)
      .post('/api/v1/users')
      .set('Authorization', signedInAs('admin'))
      .send({
        name: 'N',
        password: 'Passw0rd1',
        role: 'rider',
        status: 'active',
        isDeleted: false,
        riderVerified: true,
        rewardPoints: 9999,
        zoneId: 'z',
        verification: { create: { status: true } },
      });
    expect(res.status).toBe(200);
    expect(create()).toHaveBeenCalledWith({
      name: 'N',
      password: 'Passw0rd1',
      role: 'rider',
    });
  });
});

describe('auth uses the role stored in the database', () => {
  it('rejects a token that still says admin after a demotion', async () => {
    const res = await request(app)
      .patch('/api/v1/contents')
      .set('Authorization', signedInAs('user', 'admin'))
      .send({});
    expect(res.status).toBe(401);
    expect(contentsService.updateContents).not.toHaveBeenCalled();
  });

  it('accepts a promotion without a new token', async () => {
    (contentsService.updateContents as unknown as jest.Mock).mockResolvedValueOnce({});
    const res = await request(app)
      .patch('/api/v1/contents')
      .set('Authorization', signedInAs('admin', 'user'))
      .send({});
    expect(res.status).toBe(200);
  });
});
