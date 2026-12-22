// AP-16b: coaching note permission and validation; shift open/close idempotency.
import request from 'supertest';
import jwt from 'jsonwebtoken';

jest.mock('@app/shared/prisma', () => {
  const db: any = {
    user: { findFirst: jest.fn(), findMany: jest.fn(async () => []), findUnique: jest.fn() },
    staffAccess: { findUnique: jest.fn() },
    systemSetting: { findMany: jest.fn(async () => []), findFirst: jest.fn(async () => null) },
    riderCoachingNote: { create: jest.fn() },
    riderShift: { findUnique: jest.fn(), create: jest.fn(), updateMany: jest.fn() },
  };
  db.$transaction = jest.fn(async (fn: any) => fn(db));
  return { __esModule: true, default: db };
});
jest.mock('@app/modules/audit/audit.service', () => ({ audit: { record: jest.fn() } }));

import prisma from '@app/shared/prisma';
import { audit } from '@app/modules/audit/audit.service';
import { closeRiderShift, openRiderShift, resumeRiderShift } from '@app/modules/riders/rider.shift';
import app from '../src/app';

const db = prisma as any;
const ACTOR = '64b7f0c2a1b2c3d4e5f60718';
const RIDER = '64b7f0c2a1b2c3d4e5f60719';

function signIn(profile: string) {
  db.user.findFirst.mockImplementation(({ where }: any) => {
    if (where.id === ACTOR) {
      return { id: ACTOR, role: 'sub_admin', status: 'active', isDeleted: false, verification: { status: true } };
    }
    return where.id === RIDER ? { id: RIDER, zoneId: null } : null;
  });
  db.staffAccess.findUnique.mockResolvedValue({
    profiles: [profile], zoneIds: [], allZones: true, isFounderDeputy: false,
  });
  return `Bearer ${jwt.sign({ userId: ACTOR, role: 'sub_admin' }, process.env.JWT_ACCESS_SECRET!)}`;
}

const url = `/api/v1/riders/${RIDER}/coaching-notes`;
const body = { category: 'safety', note: 'Talked about helmet use.' };

beforeEach(() => {
  jest.clearAllMocks();
  db.riderCoachingNote.create.mockImplementation(async ({ data }: any) => ({ id: 'n1', ...data }));
});

describe('coaching notes', () => {
  it('403 without riders.onboard:do', async () => {
    const res = await request(app).post(url).set('Authorization', signIn('CSA')).send(body);
    expect(res.status).toBe(403);
    expect(db.riderCoachingNote.create).not.toHaveBeenCalled();
  });

  it('rejects a short or long note, an unknown category and extra fields', async () => {
    const auth = signIn('OPM');
    for (const bad of [
      { ...body, note: 'abc  ' },
      { ...body, note: 'x'.repeat(1001) },
      { ...body, category: 'other_thing' },
      { ...body, staffId: RIDER },
    ]) {
      const res = await request(app).post(url).set('Authorization', auth).send(bad);
      expect(res.status).toBe(400);
    }
    expect(db.riderCoachingNote.create).not.toHaveBeenCalled();
  });

  it('adds a note by the signed-in staff and audits without the note text', async () => {
    const res = await request(app).post(url).set('Authorization', signIn('OPM')).send(body);
    expect(res.status).toBe(201);
    expect(db.riderCoachingNote.create.mock.calls[0][0].data).toMatchObject({ riderId: RIDER, staffId: ACTOR });
    const row = (audit.record as jest.Mock).mock.calls[0][0];
    expect(row.action).toBe('rider.coaching_note_added');
    expect(JSON.stringify(row)).not.toContain('helmet');
  });
});

describe('rider shifts', () => {
  const rows: any[] = [];
  beforeEach(() => {
    rows.length = 0;
    db.riderShift.findUnique.mockImplementation(async ({ where }: any) =>
      rows.find(r => r.openKey === where.openKey) ?? null);
    db.riderShift.create.mockImplementation(async ({ data }: any) => rows.push({ id: `s${rows.length + 1}`, ...data }));
    db.riderShift.updateMany.mockImplementation(async ({ where, data }: any) => {
      const row = rows.find(r => r.id === where.id && r.openKey === where.openKey);
      if (row) Object.assign(row, data);
      return { count: row ? 1 : 0 };
    });
  });

  it('keeps at most one open shift and closes it once', async () => {
    await openRiderShift(RIDER);
    await openRiderShift(RIDER);
    expect(rows).toHaveLength(1);
    await closeRiderShift(RIDER, 'offline', new Date('2026-12-22T10:00:00Z'));
    await closeRiderShift(RIDER, 'disconnected', new Date('2026-12-22T11:00:00Z'));
    expect(rows[0]).toMatchObject({ endReason: 'offline', openKey: 'ended:s1' });
    await openRiderShift(RIDER);
    expect(rows).toHaveLength(2);
  });

  it('resumes only for an available or paused rider', async () => {
    db.user.findUnique.mockResolvedValue({ riderAvailability: 'offline' });
    await resumeRiderShift(RIDER);
    expect(rows).toHaveLength(0);
    db.user.findUnique.mockResolvedValue({ riderAvailability: 'paused' });
    await resumeRiderShift(RIDER);
    expect(rows).toHaveLength(1);
  });

  it('never throws', async () => {
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});
    db.riderShift.findUnique.mockRejectedValue(new Error('db down'));
    await expect(openRiderShift(RIDER)).resolves.toBeUndefined();
    await expect(closeRiderShift(RIDER, 'offline')).resolves.toBeUndefined();
    log.mockRestore();
  });
});
