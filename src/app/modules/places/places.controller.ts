import { Request, Response } from 'express';
import httpStatus from 'http-status';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { placesService } from './places.service';
import { placesValidation } from './places.validation';

const autocomplete = catchAsync(async (req: Request, res: Response) => {
  const { query } = placesValidation.autocomplete.parse({ query: req.query });
  const data = await placesService.autocomplete(query);
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Places fetched',
    data,
  });
});

const details = catchAsync(async (req: Request, res: Response) => {
  const { params, query } = placesValidation.details.parse({
    params: req.params,
    query: req.query,
  });
  const data = await placesService.details(params.placeId, query.sessionToken);
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: 'Place fetched',
    data,
  });
});

export const placesController = { autocomplete, details };
