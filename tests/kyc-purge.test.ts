// STORE-2b: identity documents of deleted riders are removed after the
// retention date, never before, and never from a non-production server.
jest.mock('@app/shared/prisma', () => ({
  __esModule: true,
  default: {
    user: { findMany: jest.fn(), update: jest.fn() },
    documents: { deleteMany: jest.fn() },
  },
}));
jest.mock('@app/config', () => ({ __esModule: true, default: { NODE_ENV: 'production', aws: {} } }));
jest.mock('@app/utils/fileStore', () => ({ s3Active: jest.fn() }));
jest.mock('@app/utils/s3', () => ({
  deleteFromS3: jest.fn(),
  getS3KeyFromUrl: (u: string) => u.split('.com/')[1] ?? '',
}));

import fs from 'fs';
import path from 'path';
import prisma from '@app/shared/prisma';
import config from '@app/config';
import { s3Active } from '@app/utils/fileStore';
import { deleteFromS3 } from '@app/utils/s3';
import { purgeExpiredKyc } from '@app/modules/users/kycPurge';

const db = prisma as any;
const NOW = new Date('2027-04-01T03:00:00Z');
const S3 = 'https://b.s3.eu.amazonaws.com/images/user/ghana-cards/1-card.jpg';
const LOCAL = 'public/uploads/ghana-cards/card.jpg';
const rider = (over: Record<string, unknown> = {}) => ({
  id: 'u1',
  isDeleted: true,
  kycRetentionUntil: new Date('2027-03-31T00:00:00Z'),
  ghanaCardId: [LOCAL],
  ghanaCardIdS3: [S3],
  tricycleLicense: ['public/uploads/licence.jpg'],
  sanitationPermit: [],
  documents: [{ document: LOCAL }],
  ...over,
});
let rm: jest.SpyInstance;

beforeEach(() => {
  jest.resetAllMocks();
  (config as any).NODE_ENV = 'production';
  (s3Active as jest.Mock).mockReturnValue(true);
  rm = jest.spyOn(fs.promises, 'rm').mockResolvedValue(undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
const given = (...users: unknown[]) =>
  db.user.findMany.mockResolvedValueOnce(users).mockResolvedValue([]);
const expectKept = () => {
  expect(db.documents.deleteMany).not.toHaveBeenCalled();
  expect(db.user.update).not.toHaveBeenCalled();
};

it('removes the files, then the references, once the date has passed', async () => {
  given(rider());
  await expect(purgeExpiredKyc(NOW)).resolves.toEqual({ purged: 1, failed: 0 });
  expect(db.user.findMany.mock.calls[0][0].where).toMatchObject({
    isDeleted: true,
    role: 'rider',
    kycRetentionUntil: { lte: NOW },
  });
  expect(deleteFromS3).toHaveBeenCalledWith('images/user/ghana-cards/1-card.jpg');
  expect(rm.mock.calls.map(c => c[0])).toEqual([
    path.resolve(LOCAL),
    path.resolve('public/uploads/licence.jpg'),
  ]);
  expect(db.documents.deleteMany).toHaveBeenCalledWith({ where: { userId: 'u1' } });
  expect(db.user.update.mock.calls[0][0].data).toEqual({
    ghanaCardId: [],
    ghanaCardIdS3: [],
    tricycleLicense: [],
    sanitationPermit: [],
    kycRetentionUntil: null,
  });
});

it.each([
  ['no date', { kycRetentionUntil: null }],
  ['a future date', { kycRetentionUntil: new Date('2027-04-02T00:00:00Z') }],
  ['an active account', { isDeleted: false }],
])('keeps everything with %s', async (_n, over) => {
  given(rider(over));
  await expect(purgeExpiredKyc(NOW)).resolves.toEqual({ purged: 0, failed: 0 });
  expect(deleteFromS3).not.toHaveBeenCalled();
  expect(rm).not.toHaveBeenCalled();
  expectKept();
});

it('keeps the references when a file cannot be removed, and goes on', async () => {
  (deleteFromS3 as jest.Mock).mockRejectedValueOnce(new Error('s3 down'));
  given(rider(), rider({ id: 'u2' }));
  await expect(purgeExpiredKyc(NOW)).resolves.toEqual({ purged: 1, failed: 1 });
  expect(db.user.update).toHaveBeenCalledTimes(1);
  expect(db.user.update.mock.calls[0][0].where).toEqual({ id: 'u2' });
});

it('never deletes outside the uploads folder', async () => {
  given(rider({ ghanaCardId: ['public/uploads/../../.env'], ghanaCardIdS3: [], tricycleLicense: [], documents: [] }));
  await expect(purgeExpiredKyc(NOW)).resolves.toEqual({ purged: 0, failed: 1 });
  expect(rm).not.toHaveBeenCalled();
  expectKept();
});

it('does nothing outside production', async () => {
  (config as any).NODE_ENV = 'development';
  await expect(purgeExpiredKyc(NOW)).resolves.toEqual({ purged: 0, failed: 0 });
  expect(db.user.findMany).not.toHaveBeenCalled();
});
