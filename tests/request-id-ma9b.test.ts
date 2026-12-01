// MA-9b (CD-102): every error response carries requestId and X-Request-Id.
import request from 'supertest';
import express, { type Application } from 'express';
import httpStatus from 'http-status';

jest.mock('@app/shared/prisma', () => ({
  __esModule: true,
  default: { user: { findUnique: jest.fn().mockResolvedValue(null) } },
}));

import AppError from '../src/app/error/AppError';
import globalErrorHandler from '../src/app/middleware/globalErrorhandler';
import sendResponse from '../src/app/utils/sendResponse';
import { correlationMiddleware } from '../src/app/utils/requestContext';

const app: Application = require('../src/app').default;

describe('request id on error responses (MA-9b)', () => {
  it('404 body requestId matches the X-Request-Id header', async () => {
    const res = await request(app).get('/api/v1/no-such-route');
    expect(res.status).toBe(404);
    expect(res.headers['x-request-id']).toMatch(/^[A-Za-z0-9._:-]{8,64}$/);
    expect(res.body.requestId).toBe(res.headers['x-request-id']);
    expect(res.headers['x-correlation-id']).toBe(res.headers['x-request-id']);
  });

  it('each request gets a different id', async () => {
    const a = await request(app).get('/api/v1/no-such-route');
    const b = await request(app).get('/api/v1/no-such-route');
    expect(a.body.requestId).not.toBe(b.body.requestId);
  });

  it('a 401 from auth carries the request id', async () => {
    const res = await request(app).get('/api/v1/users/me');
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.body.success).toBe(false);
    expect(res.body.requestId).toBe(res.headers['x-request-id']);
  });

  it('a body parser error carries the request id', async () => {
    const res = await request(app)
      .post('/api/v1/auth/refresh-token')
      .set('Content-Type', 'application/json')
      .send('{bad json');
    expect(res.status).toBe(400);
    expect(res.body.requestId).toBe(res.headers['x-request-id']);
  });

  describe('handler-level paths', () => {
    const mini = express();
    mini.use(correlationMiddleware);
    mini.get('/app-error', () => {
      throw new AppError(httpStatus.CONFLICT, 'Taken');
    });
    mini.get('/crash', () => {
      throw new Error('boom');
    });
    mini.get('/soft-fail', (_req, res) =>
      sendResponse(res, {
        statusCode: 400,
        success: false,
        message: 'No',
        data: null,
      }),
    );
    mini.get('/ok', (_req, res) =>
      sendResponse(res, {
        statusCode: 200,
        success: true,
        message: 'Yes',
        data: { a: 1 },
      }),
    );
    mini.use(globalErrorHandler);

    it('AppError response carries the id', async () => {
      const res = await request(mini).get('/app-error').set('Accept', 'application/json');
      expect(res.status).toBe(409);
      expect(res.body.requestId).toBe(res.headers['x-request-id']);
    });

    it('a 500 is logged with the same id', async () => {
      const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
      const res = await request(mini).get('/crash?token=secret').set('Accept', 'application/json');
      expect(res.status).toBe(500);
      expect(res.body.requestId).toBe(res.headers['x-request-id']);
      const logged = spy.mock.calls.find(c => c[0] === '[error]')?.[1];
      expect(logged).toMatchObject({
        requestId: res.body.requestId,
        status: 500,
        path: '/crash',
      });
      spy.mockRestore();
    });

    it('sendResponse adds the id only on failure', async () => {
      const fail = await request(mini).get('/soft-fail');
      expect(fail.body.requestId).toBe(fail.headers['x-request-id']);
      const ok = await request(mini).get('/ok');
      expect(ok.body).not.toHaveProperty('requestId');
    });
  });
});
