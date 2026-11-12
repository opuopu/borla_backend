import { Request, Response } from 'express';
import httpStatus from 'http-status';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { settingsServices } from './settings.service';

const zoneIdOf = (req: Request) =>
  typeof req.query.zoneId === 'string' ? req.query.zoneId : undefined;

const listSettings = catchAsync(async (req: Request, res: Response) => {
  const result = await settingsServices.listSettings(zoneIdOf(req));
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Settings retrieved successfully',
    data: result,
  });
});

const getHistory = catchAsync(async (req: Request, res: Response) => {
  const result = await settingsServices.getHistory(
    String(req.params.key),
    zoneIdOf(req),
  );
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Setting history retrieved successfully',
    data: result,
  });
});

const publishSetting = catchAsync(async (req: Request, res: Response) => {
  const result = await settingsServices.publishSetting(
    String(req.params.key),
    req.body,
    { userId: req.user.userId, role: req.user.role },
  );
  sendResponse(res, {
    statusCode: httpStatus.CREATED,
    success: true,
    message: 'Setting published',
    data: result,
  });
});

export const settingsControllers = { listSettings, getHistory, publishSetting };
