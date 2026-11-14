import { NextFunction, Request, Response } from 'express';
import httpStatus from 'http-status';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import AppError from '../../error/AppError';
import { assertTwoFactorSession, getAccess } from '../access/access.middleware';
import { governanceOf, isSettingKey } from './settings.constants';
import { settingsGovernance } from './settings.governance';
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

// Direct publish is for technical keys only. A governed key needs approval.
const assertTechnicalKey = (req: Request, _res: Response, next: NextFunction) => {
  const key = String(req.params.key);
  if (!isSettingKey(key)) return next(new AppError(httpStatus.NOT_FOUND, 'Unknown setting'));
  if (governanceOf(key) !== 'technical') {
    return next(
      new AppError(
        httpStatus.CONFLICT,
        'This setting needs approval: use POST /settings/:key/propose',
        '',
        'APPROVAL_REQUIRED',
      ),
    );
  }
  next();
};

const proposeSetting = catchAsync(async (req: Request, res: Response) => {
  const header = req.headers['idempotency-key'];
  const idempotencyKey =
    (Array.isArray(header) ? header[0] : header) ?? req.body.idempotencyKey;
  if (!idempotencyKey || String(idempotencyKey).length < 8) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'idempotencyKey (body) or Idempotency-Key (header), at least 8 characters, is required',
    );
  }
  const { request, created } = await settingsGovernance.propose(
    String(req.params.key),
    { ...req.body, idempotencyKey: String(idempotencyKey) },
    {
      userId: req.user.userId,
      role: req.user.role,
      ip: req.ip ?? null,
    },
    getAccess(res),
    { assertTwoFactor: () => assertTwoFactorSession(req) },
  );
  sendResponse(res, {
    statusCode: created ? httpStatus.CREATED : httpStatus.OK,
    success: true,
    message: created ? 'Setting change proposed' : 'Proposal already exists',
    data: request,
  });
});

export const settingsControllers = {
  listSettings,
  getHistory,
  publishSetting,
  proposeSetting,
  assertTechnicalKey,
};
