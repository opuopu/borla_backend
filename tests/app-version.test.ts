// MA-4a: public app version gate data.
jest.mock('@app/shared/prisma', () => ({
  __esModule: true,
  default: { systemSetting: { findMany: jest.fn() } },
}));

import express from 'express';
import request from 'supertest';
import prisma from '@app/shared/prisma';
import globalErrorHandler from '@app/middleware/globalErrorhandler';
import { appVersionRoutes } from '@app/modules/appVersion/appVersion.route';
import { clearSettingsCache } from '@app/modules/settings/settings.service';
import { SETTINGS } from '@app/modules/settings/settings.constants';

const db = prisma as any;
const app = express();
app.use(express.json());
app.use('/app', appVersionRoutes);
app.use(globalErrorHandler);

const row = (key: string, value: unknown) => ({
  key,
  zoneKey: 'global',
  version: 1,
  value,
  effectiveFrom: new Date(Date.now() - 60_000),
});

beforeEach(() => {
  clearSettingsCache();
  db.systemSetting.findMany.mockReset();
  db.systemSetting.findMany.mockImplementation(async ({ where }: any) =>
    where.key.in.includes('app.minimumVersion.android')
      ? [row('app.minimumVersion.android', '1.2.0')]
      : [],
  );
});

describe('GET /app/version', () => {
  it('returns published and default values for android, cacheable, no auth', async () => {
    const res = await request(app).get('/app/version?platform=android');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('public, max-age=300');
    expect(res.body.data).toEqual({
      platform: 'android',
      minimumVersion: '1.2.0',
      latestVersion: '1.0.0',
      storeUrl:
        'https://play.google.com/store/apps/details?id=com.twentythreeitconsult.borlaborla',
    });
  });

  it('returns the ios store url from its setting (empty by default)', async () => {
    const res = await request(app).get('/app/version?platform=ios');
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ platform: 'ios', storeUrl: '' });
  });

  it('rejects a missing or unknown platform', async () => {
    expect((await request(app).get('/app/version')).status).toBe(400);
    expect((await request(app).get('/app/version?platform=web')).status).toBe(400);
  });
});

describe('app version settings', () => {
  it('accept x.y.z only', () => {
    const s = SETTINGS['app.minimumVersion.android'].schema;
    expect(s.safeParse('1.2.3').success).toBe(true);
    expect(s.safeParse('1.2').success).toBe(false);
    expect(s.safeParse('v1.2.3').success).toBe(false);
    expect(SETTINGS['app.storeUrl.ios'].schema.safeParse('http://x.y').success).toBe(false);
    expect(SETTINGS['app.storeUrl.ios'].schema.safeParse('').success).toBe(true);
  });
});
