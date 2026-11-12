// P0-SEC-4 (K14, K29): CORS allow-list, body limit, auth rate limit, helmet.
import request from 'supertest';
import type { Application } from 'express';

jest.mock('@app/shared/prisma', () => ({
  __esModule: true,
  default: { user: { findUnique: jest.fn().mockResolvedValue(null) } },
}));

// config is read at import time, so set the allow-list before loading the app.
process.env.CORS_ORIGINS = 'https://admin.example.com';
process.env.AUTH_RATE_LIMIT_PER_15_MIN = '3';
const app: Application = require('../src/app').default;

describe('CORS allow-list', () => {
  it('allows a listed origin', async () => {
    const res = await request(app)
      .get('/api/v1/health')
      .set('Origin', 'https://admin.example.com');
    expect(res.headers['access-control-allow-origin']).toBe(
      'https://admin.example.com',
    );
  });

  it('does not allow an unlisted origin', async () => {
    const res = await request(app)
      .get('/api/v1/health')
      .set('Origin', 'https://evil.example.com');
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('body limit and headers', () => {
  it('rejects a JSON body over 1 MB with 413', async () => {
    const res = await request(app)
      .post('/api/v1/auth/refresh-token')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ blob: 'x'.repeat(1.5 * 1024 * 1024) }));
    expect(res.status).toBe(413);
  });

  it('sets helmet headers and hides x-powered-by', async () => {
    const res = await request(app).get('/api/v1/health');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });
});

describe('auth rate limit', () => {
  it('returns 429 after the configured number of OTP attempts', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 4; i += 1) {
      const res = await request(app)
        .post('/api/v1/otp/resend-otp')
        .send({ email: 'nobody@example.com' });
      statuses.push(res.status);
    }
    expect(statuses.slice(0, 3)).not.toContain(429);
    expect(statuses[3]).toBe(429);
  });
});
