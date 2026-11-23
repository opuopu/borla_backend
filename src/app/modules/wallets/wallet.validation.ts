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

// SEC-FIX-7 (provisional): no settings key for a bonus ceiling exists yet, so
// one send is capped at GHS 1,000 until the owner sets a rule.
export const BONUS_MAX_PESEWAS = 100_000;

const bonusSend = z.object({
  body: z
    .object({
      riderId: z.string().regex(/^[0-9a-fA-F]{24}$/, 'riderId must be an id'),
      amountPesewas: z
        .number({ error: 'amountPesewas must be a number' })
        .int('amountPesewas must be a whole number of pesewas')
        .positive('amountPesewas must be positive')
        .max(BONUS_MAX_PESEWAS, `amountPesewas must be at most ${BONUS_MAX_PESEWAS}`),
      reason: z.string().trim().min(1).max(200),
    })
    .strict(),
});

/** Bonus send needs an Idempotency-Key header (8-100 chars); read it from res.locals.idempotencyKey. */
const bonusIdempotencyKey = (req: Request, res: Response, next: NextFunction) => {
  const header = req.headers['idempotency-key'];
  const parsed = z
    .string()
    .trim()
    .min(8)
    .max(100)
    .safeParse(Array.isArray(header) ? header[0] : header);
  if (!parsed.success) {
    return next(
      new AppError(
        httpStatus.BAD_REQUEST,
        'Idempotency-Key header is required (8 to 100 characters)',
        '',
        'IDEMPOTENCY_KEY_REQUIRED',
      ),
    );
  }
  res.locals.idempotencyKey = parsed.data;
  next();
};

export const walletValidations = { topUp, withdrawChannel, bonusSend, bonusIdempotencyKey };
