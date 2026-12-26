// SEC-FIX-2: PATCH /users/:id is an allow-list of profile fields, and
// toggle-status / DELETE /users/:id refuse self-action and equal or higher rank.
import request from 'supertest';
import jwt from 'jsonwebtoken';

jest.mock('@app/shared/prisma', () => ({
  __esModule: true,
  default: {
    user: {
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      update: jest.fn(),
    },
    // SEC-FIX-5: toggle-status/DELETE also check `admin.staff:do` for profiled staff. Legacy
    // admins have no row; the sub_admin here holds SYS (a sub_admin is always held to it).
    staffAccess: { findUnique: jest.fn() },
  },
}));

// Staff delete runs the open-items guard and the erasure (account-erasure.test.ts covers both).
jest.mock('../src/app/modules/users/user.deletion', () => ({
  ...jest.requireActual('../src/app/modules/users/user.deletion'),
  softDeleteIfClear: jest.fn(),
  eraseAccountData: jest.fn(),
}));

import prisma from '@app/shared/prisma';
import {
  eraseAccountData,
  softDeleteIfClear,
  STAFF_OPEN_ITEMS,
} from '../src/app/modules/users/user.deletion';
import type { Application } from 'express';

const app: Application = require('../src/app').default;

const findFirst = prisma.user.findFirst as unknown as jest.Mock;
const findUnique = prisma.user.findUnique as unknown as jest.Mock;
const userUpdate = prisma.user.update as unknown as jest.Mock;

const ids = {
  superAdmin: '64b7f0c2a1b2c3d4e5f60001',
  admin: '64b7f0c2a1b2c3d4e5f60002',
  subAdmin: '64b7f0c2a1b2c3d4e5f60003',
  customer: '64b7f0c2a1b2c3d4e5f60004',
  rider: '64b7f0c2a1b2c3d4e5f60005',
};
const roles: Record<string, string> = {
  [ids.superAdmin]: 'super_admin',
  [ids.admin]: 'admin',
  [ids.subAdmin]: 'sub_admin',
  [ids.customer]: 'user',
  [ids.rider]: 'rider',
};

const token = (userId: string) =>
  jwt.sign({ userId, role: roles[userId] }, process.env.JWT_ACCESS_SECRET!);
const bearer = (userId: string) => `Bearer ${token(userId)}`;

beforeEach(() => {
  jest.resetAllMocks();
  // SEC-FIX-5: toggle-status/DELETE also check `admin.staff:do` for profiled staff. Legacy
  // admins have no row; the sub_admin here holds SYS (a sub_admin is always held to it).
  (prisma.staffAccess.findUnique as unknown as jest.Mock).mockImplementation(
    async ({ where }: { where: { userId: string } }) =>
      where.userId === ids.subAdmin
        ? { profiles: ['SYS'], zoneIds: [], allZones: true, isFounderDeputy: false }
        : null,
  );
  // auth() loads the caller by id; the guard and controller load the target.
  findFirst.mockImplementation(async ({ where }: any) => ({
    id: where.id,
    role: roles[where.id],
    status: 'active',
    isDeleted: false,
    riderVerified: true,
    password: 'hash',
    verification: { status: true },
  }));
  findUnique.mockImplementation(async ({ where }: any) =>
    roles[where.id]
      ? {
          id: where.id,
          role: roles[where.id],
          status: 'active',
          isDeleted: false,
          profilePicture: null,
          ghanaCardId: [],
        }
      : null,
  );
  userUpdate.mockImplementation(async ({ where, data }: any) => ({
    id: where.id,
    role: roles[where.id],
    status: 'active',
    ...data,
  }));
});

const patch = (as: string, target: string, body: Record<string, unknown>) =>
  request(app)
    .patch(`/api/v1/users/${target}`)
    .set('Authorization', bearer(as))
    .send(body);

describe('PATCH /users/:id', () => {
  it('a sub_admin cannot set its own role (role unchanged)', async () => {
    const res = await patch(ids.subAdmin, ids.subAdmin, {
      role: 'super_admin',
    });
    expect([400, 403]).toContain(res.status);
    expect(userUpdate).not.toHaveBeenCalled();
  });

  it.each(['role', 'status', 'isDeleted', 'accountType', 'riderVerified'])(
    'an admin cannot write %s through PATCH',
    async field => {
      const value =
        field === 'role'
          ? 'admin'
          : field === 'status'
            ? 'blocked'
            : field === 'accountType'
              ? 'finance'
              : true;
      const res = await patch(ids.admin, ids.customer, { [field]: value });
      expect(res.status).toBe(400);
      expect(userUpdate).not.toHaveBeenCalled();
    },
  );

  it('still updates an allowed profile field', async () => {
    const res = await patch(ids.admin, ids.customer, { name: 'New Name' });
    expect(res.status).toBe(200);
    expect(userUpdate).toHaveBeenCalledTimes(1);
    expect(userUpdate.mock.calls[0][0].data).toEqual({ name: 'New Name' });
  });

  it('refuses a staff change of the phone number (sign-in identifier)', async () => {
    const res = await patch(ids.admin, ids.customer, { phoneNumber: '0240000009' });
    expect(res.status).toBe(400);
    expect(userUpdate).not.toHaveBeenCalled();
  });

  it('converts latitude and longitude into a GeoJSON location', async () => {
    const res = await patch(ids.admin, ids.rider, {
      latitude: 5.6,
      longitude: -0.2,
    });
    expect(res.status).toBe(200);
    expect(userUpdate.mock.calls[0][0].data).toEqual({
      location: { type: 'Point', coordinates: [-0.2, 5.6] },
    });
  });

  it('refuses editing an admin as a sub_admin and a peer as an admin', async () => {
    const a = await patch(ids.subAdmin, ids.admin, { name: 'x' });
    expect(a.status).toBe(403);
    const b = await patch(ids.admin, ids.superAdmin, { name: 'x' });
    expect(b.status).toBe(403);
    expect(userUpdate).not.toHaveBeenCalled();
  });
});

describe('toggle-status and delete guards', () => {
  const toggle = (as: string, target: string) =>
    request(app)
      .patch(`/api/v1/users/${target}/toggle-status`)
      .set('Authorization', bearer(as));
  const del = (as: string, target: string) =>
    request(app)
      .delete(`/api/v1/users/${target}`)
      .set('Authorization', bearer(as));

  it('a sub_admin cannot block or delete an admin', async () => {
    expect((await toggle(ids.subAdmin, ids.admin)).status).toBe(403);
    expect((await del(ids.subAdmin, ids.admin)).status).toBe(403);
    expect(userUpdate).not.toHaveBeenCalled();
    expect(softDeleteIfClear).not.toHaveBeenCalled();
    expect(eraseAccountData).not.toHaveBeenCalled();
  });

  it('nobody can block or delete themselves', async () => {
    for (const id of [ids.superAdmin, ids.admin, ids.subAdmin]) {
      expect((await toggle(id, id)).status).toBe(403);
      expect((await del(id, id)).status).toBe(403);
    }
    expect(userUpdate).not.toHaveBeenCalled();
    expect(softDeleteIfClear).not.toHaveBeenCalled();
    expect(eraseAccountData).not.toHaveBeenCalled();
  });

  it('an admin cannot block or delete another admin or a super_admin', async () => {
    expect((await toggle(ids.admin, ids.superAdmin)).status).toBe(403);
    expect((await del(ids.admin, ids.superAdmin)).status).toBe(403);
  });

  it('a sub_admin can still block a customer and delete a rider', async () => {
    findUnique.mockImplementation(async ({ where }: any) => ({
      id: where.id,
      role: roles[where.id],
      status: 'active',
      isDeleted: false,
    }));
    const t = await toggle(ids.subAdmin, ids.customer);
    expect(t.status).toBe(200);
    expect(userUpdate.mock.calls[0][0].data).toEqual({ status: 'blocked' });
    const d = await del(ids.subAdmin, ids.rider);
    expect(d.status).toBe(200);
    expect(softDeleteIfClear).toHaveBeenCalledWith(
      ids.rider,
      'rider',
      STAFF_OPEN_ITEMS,
    );
    expect(eraseAccountData).toHaveBeenCalledWith(ids.rider);
  });

  it('a super_admin can block an admin', async () => {
    const t = await toggle(ids.superAdmin, ids.admin);
    expect(t.status).toBe(200);
  });
});
