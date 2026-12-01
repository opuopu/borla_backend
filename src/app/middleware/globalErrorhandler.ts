/* eslint-disable @typescript-eslint/no-unused-vars */
import { ErrorRequestHandler } from 'express';
import { ZodError } from 'zod';
import config from '../config';
import { TErrorSources } from '../interface/error';
import handleZodError from '../error/ZodError';
import handleDuplicateError from '../error/DuplicateError';
import AppError from '../error/AppError';
import { MulterError } from 'multer';
import handelMulterError from '../error/MulterError';
import { Prisma } from '@prisma/client';
import {
  PrismaClientKnownRequestError,
  PrismaClientValidationError,
} from '../../generated/prisma/runtime/library';
import handlePrismaValidationError from '@app/error/PrismaValidationError';
import handlePrismaKnownError from '@app/error/PrismaKnownError';
import { captureServerError } from '@app/utils/crashReporting';
import { getRequestId } from '@app/utils/requestContext';
import { describeError } from '@app/utils/safeLog';
import { plainErrorPage } from '@app/modules/payments/payment.pages';
import {
  isWeakPasswordError,
  WEAK_PASSWORD_CODE,
  WEAK_PASSWORD_MESSAGE,
} from '@app/utils/passwordPolicy';

const isBodyParserError = (
  err: unknown,
): err is Error & { type: string; status: number } => {
  const e = err as { type?: unknown; status?: unknown };
  return (
    err instanceof Error &&
    typeof e.type === 'string' &&
    typeof e.status === 'number' &&
    e.status >= 400 &&
    e.status < 500
  );
};

const globalErrorHandler: ErrorRequestHandler = (err, req, res, next) => {
  //setting default values
  let statusCode = 500;
  let message = 'Something went wrong!';
  let errorSources: TErrorSources = [
    {
      path: '',
      message: 'Something went wrong',
    },
  ];

  if (err instanceof ZodError) {
    const simplifiedError = handleZodError(err);
    statusCode = simplifiedError?.statusCode;
    message = simplifiedError?.message;
    errorSources = simplifiedError?.errorSources;
  } else if (
    err instanceof PrismaClientKnownRequestError &&
    err.code === 'P2002'
  ) {
    const simplifiedError = handleDuplicateError(err);
    statusCode = simplifiedError.statusCode;
    message = simplifiedError.message;
    errorSources = simplifiedError.errorSources;
  } else if (err instanceof PrismaClientValidationError) {
    const simplifiedError = handlePrismaValidationError(err);
    statusCode = simplifiedError.statusCode;
    message = simplifiedError.message;
    errorSources = simplifiedError.errorSources;
  } else if (err instanceof PrismaClientKnownRequestError) {
    // Duplicate
    if (err.code === 'P2002') {
      const simplifiedError = handleDuplicateError(err);
      statusCode = simplifiedError.statusCode;
      message = simplifiedError.message;
      errorSources = simplifiedError.errorSources;
    }
    // Other validation / constraint errors
    else {
      const simplifiedError = handlePrismaKnownError(err);
      statusCode = simplifiedError.statusCode;
      message = simplifiedError.message;
      errorSources = simplifiedError.errorSources;
    }
  } else if (err instanceof AppError) {
    statusCode = err?.statusCode;
    message = err.message;
    errorSources = [
      {
        path: '',
        message: err?.message,
      },
    ];
  } else if (err instanceof MulterError) {
    const simplifiedError = handelMulterError(err);
    statusCode = simplifiedError?.statusCode;
    message = simplifiedError?.message;
    errorSources = simplifiedError?.errorSources;
  } else if (isBodyParserError(err)) {
    // body-parser errors (entity.too.large -> 413, entity.parse.failed -> 400)
    statusCode = err.status;
    message =
      statusCode === 413 ? 'Request body is too large' : 'Invalid request body';
    errorSources = [{ path: '', message }];
  } else if (err instanceof Error) {
    message = err.message;
    errorSources = [
      {
        path: '',
        message: err?.message,
      },
    ];
  }

  // MA-9b (CD-102): one id ties the response, the log line and the crash report.
  const requestId = getRequestId();

  // MA-4c: report only server faults (5xx); 4xx are caller errors.
  if (statusCode >= 500) {
    captureServerError(err, requestId);
    // Path without the query (it may carry tokens); error without PII (safeLog).
    console.error('[error]', {
      requestId,
      status: statusCode,
      method: req.method,
      path: req.originalUrl?.split('?')[0],
      error: describeError(err),
    });
    // SEC-FIX-6 (CWE-209): never show internal error text to clients in production;
    // the log line above keeps it, and the requestId links the two.
    if (config.NODE_ENV === 'production') {
      message = 'Something went wrong!';
      errorSources = [{ path: '', message }];
    }
  }

  //ultimate return
  if (errorSources?.length !== 0) {
    errorSources = errorSources.map(source => {
      try {
        return {
          ...source,
          message: source?.message,
        };
      } catch (error) {
        return {
          ...source,
          message: source?.message,
        };
      }
    });
    // message = req.t(message);
  }

  // Clean response based on environment
  const response: any = {
    success: false,
    message: message,
    errorSources: errorSources,
    requestId,
  };

  if (err instanceof AppError && err.code) response.code = err.code;
  // K33: a password that breaks the rule is reported with a stable code.
  if (err instanceof ZodError && isWeakPasswordError(err)) {
    response.code = WEAK_PASSWORD_CODE;
    if (err.issues.length === 1) response.message = WEAK_PASSWORD_MESSAGE;
  }
  if (err instanceof AppError && err.reasons) response.reasons = err.reasons;

  // E2E-7: a stack trace is never sent to a client, in any environment (a
  // development server is reachable from phones and tunnels). In development
  // it goes to the server log instead.
  if (config.NODE_ENV === 'development' && statusCode >= 500 && err?.stack) {
    console.error(err.stack);
  }

  // E2E-7: a browser page (payment return pages, anything outside the API)
  // gets a plain page without error details.
  if (
    !req.originalUrl?.startsWith('/api/') &&
    req.method === 'GET' &&
    req.accepts(['html', 'json']) === 'html'
  ) {
    res.status(statusCode).type('html').send(plainErrorPage(requestId));
    return;
  }

  try {
    res.status(statusCode).json(response);
  } catch (error: any) {
    res.status(statusCode).json({
      success: false,
      message: message,
      errorSources,
      requestId,
    });
  }
};

export default globalErrorHandler;
