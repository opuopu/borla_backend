import request from 'supertest';

// Replace the Prisma client so the smoke test never opens a DB connection.
jest.mock('@app/shared/prisma', () => ({
  __esModule: true,
  default: { $runCommandRaw: jest.fn() },
}));

import prisma from '@app/shared/prisma';
import app from '../src/app';

const ping = prisma.$runCommandRaw as unknown as jest.Mock;

describe('GET /api/v1/health', () => {
  it('returns 200 and status ok when the database answers the ping', async () => {
    ping.mockResolvedValueOnce({ ok: 1 });

    const res = await request(app).get('/api/v1/health');

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.status).toBe('ok');
    expect(res.body.data.checks).toEqual({ database: 'up', redis: 'not_configured' });
    expect(typeof res.body.data.uptimeSeconds).toBe('number');
    expect(ping).toHaveBeenCalledWith({ ping: 1 });
  });

  it('returns 503 without error details when the database is down', async () => {
    ping.mockRejectedValueOnce(new Error('secret connection string leaked?'));

    const res = await request(app).get('/api/v1/health');

    expect(res.status).toBe(503);
    expect(res.body.success).toBe(false);
    expect(res.body.data.status).toBe('degraded');
    expect(res.body.data.checks).toEqual({ database: 'down', redis: 'not_configured' });
    expect(JSON.stringify(res.body)).not.toContain('secret');
  });
});

describe('GET /', () => {
  it('keeps the legacy root health response', async () => {
    const res = await request(app).get('/');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });
});
