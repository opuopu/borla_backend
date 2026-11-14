import { Request, Response, Router } from 'express';
import httpStatus from 'http-status';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { getAccess, requirePermission } from '../access/access.middleware';
import { person360Services } from './person360.service';
import { VIEW_KEYS } from './person360.masking';

const ctxOf = (req: Request, res: Response) => ({
  access: getAccess(res),
  ip: req.ip ?? null,
});

const customerRouter = Router();
customerRouter.get(
  '/:id/360',
  requirePermission(...VIEW_KEYS),
  catchAsync(async (req, res) => {
    const data = await person360Services.getCustomer360(String(req.params.id), ctxOf(req, res));
    sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Customer 360', data });
  }),
);

const riderRouter = Router();
riderRouter.get(
  '/:id/360',
  requirePermission(...VIEW_KEYS),
  catchAsync(async (req, res) => {
    const data = await person360Services.getRider360(String(req.params.id), ctxOf(req, res));
    sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Rider 360', data });
  }),
);

export const customer360Routes = customerRouter;
export const rider360Routes = riderRouter;
