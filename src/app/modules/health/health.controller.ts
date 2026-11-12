import { Request, Response } from 'express';
import httpStatus from 'http-status';
import catchAsync from '@app/utils/catchAsync';
import sendResponse from '@app/utils/sendResponse';
import { healthService } from './health.service';

const getHealth = catchAsync(async (_req: Request, res: Response) => {
  const health = await healthService.getHealth();
  const ok = health.status === 'ok';
  sendResponse(res, {
    statusCode: ok ? httpStatus.OK : httpStatus.SERVICE_UNAVAILABLE,
    success: ok,
    message: ok ? 'Service is healthy' : 'Service is degraded',
    data: health,
  });
});

export const healthController = { getHealth };
