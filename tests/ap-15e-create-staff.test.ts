// AP-15e (CD-125): create a staff user with a temporary password.
import request from 'supertest';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcrypt';

jest.mock('@app/shared/prisma', () => ({
  __esModule: true,
  default: {
    user: {
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      findMany: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    staffAccess: { findUnique: jest.fn(), findMany: jest.fn(), upsert: jest.fn() },
    approvalRequest: { findUnique: jest.fn(), create: jest.fn() },
    auditLog: { create: jest.fn() },
    zone: { findMany: jest.fn() },
  },
}));

jest.mock('@app/modules/auth/twofactor.service', () => {
  const actual = jest.requireActual('@app/modules/auth/twofactor.service');
  return {
    ...actual,
    twoFactorServices: {
      ...actual.twoFactorServices,
      isEnabled: jest.fn().mockResolvedValue(true),
    },
  };
});

import prisma from '@app/shared/prisma';
import app from '../src/app';
import { accessServices } from '@app/modules/access/access.service';
import { generateTemporaryPassword } from '@app/modules/access/access.createStaff';
import { assertCanApprove } from '@app/modules/approvals/approval.service';
import { isStrongPassword } from '@app/utils/passwordPolicy';

const db = prisma as unknown as {
  user: Record<'findFirst' | 'findUnique' | 'findMany' | 'create' | 'updateMany' | 'update', jest.Mock>;
  staffAccess: Record<'findUnique' | 'findMany' | 'upsert', jest.Mock>;
  approvalRequest: Record<'findUnique' | 'create', jest.Mock>;
  auditLog: { create: jest.Mock };
  zone: { findMany: jest.Mock };
};

const ACTOR = '64b7f0c2a1b2c3d4e5f60718';
const NEW_ID = '64b7f0c2a1b2c3d4e5f60777';
const secret = () => process.env.JWT_ACCESS_SECRET!;

let actorProfiles: string[] = [];
let actorRole = 'sub_admin';
const signIn = (profiles: string[], role = 'sub_admin') => {
  actorProfiles = profiles;
  actorRole = role;
  return `Bearer ${jwt.sign({ userId: ACTOR, role, mfa: true }, secret())}`;
};

const body = {
  name: 'Ama Mensah',
  email: 'Ama@Example.com',
  profiles: ['DSP'],
  reason: 'New dispatcher for Tema',
};

beforeEach(() => {
  jest.resetAllMocks();
  db.user.findFirst.mockImplementation(({ where }: { where: { id?: string; OR?: unknown } }) =>
    where.id === ACTOR
      ? { id: ACTOR, role: actorRole, status: 'active', isDeleted: false, verification: { status: true } }
      : where.id === NEW_ID
        ? { id: NEW_ID, role: 'sub_admin', isDeleted: false }
        : null,
  );
  db.staffAccess.findUnique.mockImplementation(({ where }: { where: { userId: string } }) =>
    where.userId === ACTOR && actorProfiles.length
      ? { profiles: actorProfiles, zoneIds: [], allZones: true, isFounderDeputy: false }
      : null,
  );
  db.user.create.mockImplementation(({ data }: { data: Record<string, unknown> }) => ({
    id: NEW_ID,
    name: data.name,
    email: data.email,
    phoneNumber: data.phoneNumber ?? null,
    role: data.role,
  }));
  db.user.findUnique.mockImplementation(({ where }: { where: { id: string } }) =>
    where.id === NEW_ID ? { id: NEW_ID, role: 'sub_admin', status: 'active', isDeleted: false } : null,
  );
  db.staffAccess.upsert.mockImplementation(({ create }: { create: unknown }) => create);
  db.approvalRequest.findUnique.mockResolvedValue(null);
  db.approvalRequest.create.mockImplementation(({ data }: { data: Record<string, unknown> }) => ({ id: 'req1', ...data }));
  db.zone.findMany.mockResolvedValue([]);
});

describe('POST /access/staff', () => {
  it('is refused without admin.staff:do', async () => {
    const res = await request(app)
      .post('/api/v1/access/staff')
      .set('Authorization', signIn(['OPM']))
      .send(body);
    expect(res.status).toBe(403);
    expect(db.user.create).not.toHaveBeenCalled();
  });

  it('creates the user: hashed password, must-change flag, password returned once', async () => {
    const res = await request(app)
      .post('/api/v1/access/staff')
      .set('Authorization', signIn(['SYS']))
      .send(body);
    expect(res.status).toBe(201);
    const temp = res.body.data.temporaryPassword as string;
    expect(isStrongPassword(temp)).toBe(true);
    expect(res.headers['cache-control']).toBe('no-store');
    const data = db.user.create.mock.calls[0][0].data;
    expect(data.email).toBe('ama@example.com');
    expect(data.role).toBe('sub_admin');
    expect(data.mustChangePassword).toBe(true);
    expect(data.password).not.toBe(temp);
    expect(await bcrypt.compare(temp, data.password)).toBe(true);
    // the password is not in the audit trail
    expect(JSON.stringify(db.auditLog.create.mock.calls)).not.toContain(temp);
    expect(db.approvalRequest.create).not.toHaveBeenCalled();
    expect(res.body.data.profiles).toEqual(['DSP']);
  });

  it('refuses a duplicate email', async () => {
    db.user.findFirst.mockImplementation(({ where }: { where: { id?: string } }) =>
      where.id === ACTOR
        ? { id: ACTOR, role: 'sub_admin', status: 'active', isDeleted: false, verification: { status: true } }
        : { id: 'someone' },
    );
    const res = await request(app)
      .post('/api/v1/access/staff')
      .set('Authorization', signIn(['SYS']))
      .send(body);
    expect(res.status).toBe(409);
    expect(db.user.create).not.toHaveBeenCalled();
  });

  it('a privileged profile from SYS creates the user without it and files an approval request', async () => {
    const res = await request(app)
      .post('/api/v1/access/staff')
      .set('Authorization', signIn(['SYS']))
      .send({ ...body, profiles: ['DSP', 'FAP'] });
    expect(res.status).toBe(201);
    expect(res.body.data.profiles).toEqual(['DSP']);
    expect(res.body.data.pendingProfiles).toEqual(['FAP']);
    expect(res.body.data.approval.id).toBe('req1');
    const created = db.approvalRequest.create.mock.calls[0][0].data;
    expect(created.type).toBe('admin.privileged_profile');
    expect(created.makerId).toBe(ACTOR);
    expect(created.payload.profiles).toEqual(['DSP', 'FAP']);
    // only the non-privileged profile was written now
    expect(db.staffAccess.upsert.mock.calls[0][0].create.profiles).toEqual(['DSP']);
  });

  it('an actor who cannot prepare privileged profiles is refused before anything is created', async () => {
    // SEC-FIX: admin.staff:do alone is not enough; use a custom actor via legacy admin? FND can, so test the service rule.
    const access = accessServices.buildAccess(
      { id: ACTOR, role: 'sub_admin' },
      { profiles: ['SYS'], zoneIds: [], allZones: true, isFounderDeputy: false },
    );
    access.permissions.delete('admin.privileged:prepare');
    const { createStaffServices } = await import('@app/modules/access/access.createStaff');
    await expect(
      createStaffServices.createStaff(
        { ...body, email: 'x@example.com', profiles: ['SYS'] },
        { userId: ACTOR, role: 'sub_admin' },
        access,
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(db.user.create).not.toHaveBeenCalled();
  });

  it('the Founder grants a privileged profile directly', async () => {
    const res = await request(app)
      .post('/api/v1/access/staff')
      .set('Authorization', signIn(['FND'], 'super_admin'))
      .send({ ...body, profiles: ['FAP'] });
    expect(res.status).toBe(201);
    expect(res.body.data.profiles).toEqual(['FAP']);
    expect(db.approvalRequest.create).not.toHaveBeenCalled();
  });

  it('the maker cannot approve their own privileged request', () => {
    const maker = accessServices.buildAccess(
      { id: ACTOR, role: 'sub_admin' },
      { profiles: ['FND'], zoneIds: [], allZones: true, isFounderDeputy: false },
    );
    expect(() =>
      assertCanApprove(
        { type: 'admin.privileged_profile', makerId: ACTOR, amountPesewas: null, entityType: 'user', entityId: NEW_ID, payload: {} } as never,
        { userId: ACTOR, role: 'sub_admin' } as never,
        maker,
        0,
      ),
    ).toThrow();
  });

  it('temporary passwords are random and pass the password rule', () => {
    const a = generateTemporaryPassword();
    const b = generateTemporaryPassword();
    expect(a).not.toBe(b);
    expect(isStrongPassword(a)).toBe(true);
  });
});

describe('login with a temporary password', () => {
  let hash = '';
  beforeAll(async () => {
    hash = await bcrypt.hash('Temp-pass-77', 4);
  });
  const account = (over: Record<string, unknown> = {}) => ({
    id: NEW_ID,
    email: 'ama@example.com',
    password: hash,
    role: 'sub_admin',
    status: 'active',
    isDeleted: false,
    mustChangePassword: true,
    verification: { status: true },
    ...over,
  });
  const login = () =>
    request(app).post('/api/v1/auth/login').send({ email: 'ama@example.com', password: 'Temp-pass-77' });

  it('returns only a change token: no tokens, no cookies, no 2FA step', async () => {
    db.user.findFirst.mockResolvedValue(account());
    const res = await login();
    expect(res.status).toBe(200);
    expect(res.body.data.passwordChangeRequired).toBe(true);
    expect(Object.keys(res.body.data).sort()).toEqual(['changeToken', 'passwordChangeRequired']);
    expect(res.headers['set-cookie']).toBeUndefined();
    // the change token is not an access token
    expect(() => jwt.verify(res.body.data.changeToken, secret())).toThrow();
  });

  it('the change token sets a new password, clears the flag and opens a session', async () => {
    db.user.findFirst.mockResolvedValue(account());
    const { changeToken } = (await login()).body.data;
    db.user.updateMany.mockResolvedValue({ count: 1 });
    db.user.findUnique.mockResolvedValue(account({ mustChangePassword: false }));
    db.user.update.mockResolvedValue({});
    const res = await request(app)
      .post('/api/v1/auth/change-temporary-password')
      .send({ changeToken, newPassword: 'Brand-new-9x', confirmPassword: 'Brand-new-9x' });
    expect(res.status).toBe(200);
    expect(res.body.data.accessToken).toBeTruthy();
    const upd = db.user.updateMany.mock.calls.find(c => c[0].data.mustChangePassword === false)![0];
    expect(upd.where).toMatchObject({ id: NEW_ID, mustChangePassword: true });
    expect(await bcrypt.compare('Brand-new-9x', upd.data.password)).toBe(true);
  });

  it('refuses the temporary password again and a forged or foreign token', async () => {
    db.user.findFirst.mockResolvedValue(account());
    const { changeToken } = (await login()).body.data;
    const same = await request(app)
      .post('/api/v1/auth/change-temporary-password')
      .send({ changeToken, newPassword: 'Temp-pass-77', confirmPassword: 'Temp-pass-77' });
    expect(same.status).toBe(400);
    const forged = jwt.sign({ userId: NEW_ID, purpose: 'pwd_change', sv: 'x' }, secret());
    const bad = await request(app)
      .post('/api/v1/auth/change-temporary-password')
      .send({ changeToken: forged, newPassword: 'Brand-new-9x', confirmPassword: 'Brand-new-9x' });
    expect(bad.status).toBe(401);
  });

  it('a replayed token after the change is refused', async () => {
    db.user.findFirst.mockResolvedValue(account());
    const { changeToken } = (await login()).body.data;
    // another request already won the guarded write
    db.user.updateMany.mockResolvedValue({ count: 0 });
    const res = await request(app)
      .post('/api/v1/auth/change-temporary-password')
      .send({ changeToken, newPassword: 'Brand-new-9x', confirmPassword: 'Brand-new-9x' });
    expect(res.status).toBe(401);
  });
});

describe('reads never carry the password', () => {
  it('GET /access/staff returns no password or temporary password', async () => {
    db.user.findMany.mockResolvedValue([
      { id: NEW_ID, name: 'Ama', email: 'a@b.c', role: 'sub_admin', accountType: null, status: 'active', mustChangePassword: true },
    ]);
    db.staffAccess.findMany.mockResolvedValue([]);
    const res = await request(app)
      .get('/api/v1/access/staff')
      .set('Authorization', signIn(['SYS']));
    expect(res.status).toBe(200);
    const text = JSON.stringify(res.body);
    expect(text).not.toMatch(/temporaryPassword|"password"/);
    expect(res.body.data[0].mustChangePassword).toBe(true);
  });
});
