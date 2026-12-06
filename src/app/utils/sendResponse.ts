import { Response } from 'express';
import { signFilePathsDeep } from './signedFiles';
import { getRequestId } from './requestContext';
import { stripUserSecrets } from './safeUser';

type TMeta = {
  limit: number;
  page: number;
  total: number;
  totalPage: number;
  [key: string]: unknown;
  stats?: {
    active: number;
    resolvedToday: number;
    pendingReply: number;
  };
};

export type TResponse<T> = {
  statusCode: number;
  success: boolean;
  message?: string;
  data: T;
  meta?: TMeta;
  /** E2E-27: send an empty `data` as null ("nothing there"), not as `{}`. */
  nullable?: boolean;
};

const sendResponse = <T>(res: Response, data: TResponse<T>) => {
  res.status(data?.statusCode).json({
    success: data.success,
    message: data.message,
    // KYC file paths get short-lived signed links (P0-SEC-5).
    // E2E-41: no password hash, token family, 2FA secret or OTP leaves here.
    data:
      data.nullable && (data.data === null || data.data === undefined)
        ? null
        : signFilePathsDeep(stripUserSecrets(data.data || {})),
    meta: data.meta,
    // MA-9b (CD-102): failed responses carry the request id ("Error ref").
    ...(data.success ? {} : { requestId: getRequestId() }),
  });
};

export default sendResponse;
