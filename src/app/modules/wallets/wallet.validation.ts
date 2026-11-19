import { NextFunction, Request, Response } from 'express';
import httpStatus from 'http-status';
import { z } from 'zod';
import AppError from '../../error/AppError';
import { ghsToPesewas } from '../../utils/money';
import { PAYOUT_CHANNELS } from './wallet.constants';

const toPesewasOrNull = (raw: number | string) => {
  try {
    return ghsToPesewas(raw);
  } catch {
    return null;
  }
};

// MA-2y: amount in GHS (number or decimal string, at most 2 decimals) is
// converted once to integer pesewas; the service enforces the minimum.
const topUp = z.object({
  body: z
    .object({
      amount: z.union([z.number(), z.string()]),
    })
    .passthrough()
    .transform((body, ctx) => {
      const amountPesewas = toPesewasOrNull(body.amount);
      if (amountPesewas === null || amountPesewas <= 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['amount'],
          message: 'Amount must be a positive number with at most 2 decimals',
        });
        return z.NEVER;
      }
      return { amountPesewas };
    }),
});

const channelSchema = z.enum(PAYOUT_CHANNELS);

/**
 * Withdraw: the channel must be one of PAYOUT_CHANNELS. Answers 400 with
 * `code: INVALID_CHANNEL` (a plain zod error carries no code).
 */
const withdrawChannel = (req: Request, _res: Response, next: NextFunction) => {
  const parsed = channelSchema.safeParse((req.body ?? {}).channel);
  if (!parsed.success) {
    return next(
      new AppError(
        httpStatus.BAD_REQUEST,
        `channel must be one of: ${PAYOUT_CHANNELS.join(', ')}`,
        '',
        'INVALID_CHANNEL',
      ),
    );
  }
  next();
};

export const walletValidations = { topUp, withdrawChannel };
