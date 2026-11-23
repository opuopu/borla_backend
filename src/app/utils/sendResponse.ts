import { Response } from 'express';
import { signFilePathsDeep } from './signedFiles';
import { getRequestId } from './requestContext';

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
};

const sendResponse = <T>(res: Response, data: TResponse<T>) => {
  res.status(data?.statusCode).json({
    success: data.success,
    message: data.message,
    // KYC file paths get short-lived signed links (P0-SEC-5).
    data: signFilePathsDeep(data.data || {}),
    meta: data.meta,
    // MA-9b (CD-102): failed responses carry the request id ("Error ref").
    ...(data.success ? {} : { requestId: getRequestId() }),
  });
};

export default sendResponse;
