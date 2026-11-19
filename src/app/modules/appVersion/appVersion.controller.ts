import { Request, Response } from 'express';
import httpStatus from 'http-status';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { appVersionService, AppPlatform } from './appVersion.service';

const getVersion = catchAsync(async (req: Request, res: Response) => {
  const result = await appVersionService.getVersionInfo(
    req.query.platform as AppPlatform,
  );
  // Same answer for everyone: safe to cache for 5 minutes.
  res.set('Cache-Control', 'public, max-age=300');
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'App version',
    data: result,
  });
});

export const appVersionController = { getVersion };
