import { Request, Response } from 'express';
import httpStatus from 'http-status';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { getAccess } from '../access/access.middleware';
import { reportServices } from './reports.service';

const sendCsv = (res: Response, file: { filename: string; csv: string }) => {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${file.filename}"`);
  res.status(httpStatus.OK).send(file.csv);
};

const catalogue = catchAsync(async (_req: Request, res: Response) => {
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Report catalogue retrieved successfully',
    data: reportServices.catalogue(),
  });
});

const read = catchAsync(async (req: Request, res: Response) => {
  const data = await reportServices.read(getAccess(res), String(req.params.key), req.query as never);
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Report retrieved successfully', data });
});

const exportCsv = catchAsync(async (req: Request, res: Response) => {
  const file = await reportServices.exportCsv(
    { access: getAccess(res), ip: req.ip },
    String(req.params.key),
    req.query as never,
  );
  sendCsv(res, file);
});

const listSnapshots = catchAsync(async (req: Request, res: Response) => {
  const data = await reportServices.listSnapshots(getAccess(res), req.query as never);
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Snapshots retrieved successfully', data });
});

const downloadSnapshot = catchAsync(async (req: Request, res: Response) => {
  const file = await reportServices.downloadSnapshot({ access: getAccess(res), ip: req.ip }, String(req.params.id));
  sendCsv(res, file);
});

export const reportControllers = { catalogue, read, exportCsv, listSnapshots, downloadSnapshot };
