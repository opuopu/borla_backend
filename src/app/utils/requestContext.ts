import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { NextFunction, Request, Response } from 'express';

// P1-FND-2: correlation id for every request, cron run or webhook, so each
// job_event can be traced back to what caused it (R-23).

export type EventSource = 'api' | 'cron' | 'webhook' | 'system' | 'backfill';

type RequestContext = { correlationId: string; source: EventSource };

const storage = new AsyncLocalStorage<RequestContext>();

export const CORRELATION_HEADER = 'x-correlation-id';
// MA-9b (CD-102): the same id is the request id ("Error ref" in the app).
export const REQUEST_ID_HEADER = 'x-request-id';

// A client-supplied id is reused only if it looks like an id (no free text in
// logs or the event table).
const VALID_ID = /^[A-Za-z0-9._:-]{8,64}$/;

export const newCorrelationId = () => randomUUID();

export const getRequestContext = (): RequestContext | undefined =>
  storage.getStore();

/** MA-9b: id of the current request (undefined outside a request or cron run). */
export const getRequestId = (): string | undefined =>
  storage.getStore()?.correlationId;

/** Runs fn with its own correlation id (cron runs, background work). */
export const runWithContext = <T>(
  source: EventSource,
  fn: () => T,
  correlationId: string = newCorrelationId(),
): T => storage.run({ correlationId, source }, fn);

/** Express middleware: takes X-Correlation-Id if valid, else a new id; echoes it (also as X-Request-Id). */
export const correlationMiddleware = (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  const header = req.headers[CORRELATION_HEADER];
  const incoming = Array.isArray(header) ? header[0] : header;
  const correlationId =
    incoming && VALID_ID.test(incoming) ? incoming : newCorrelationId();
  res.setHeader(CORRELATION_HEADER, correlationId);
  res.setHeader(REQUEST_ID_HEADER, correlationId);
  storage.run({ correlationId, source: 'api' }, () => next());
};
