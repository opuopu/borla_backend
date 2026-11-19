import { z } from 'zod';

const registerDevice = z.object({
  body: z.object({
    platform: z.enum(['android', 'ios']),
    token: z.string().trim().min(10).max(4096),
    appVersion: z.string().trim().max(40).optional(),
  }),
});

const unregisterDevice = z.object({
  body: z.object({
    token: z.string().trim().min(1).max(4096),
  }),
});

export const deviceValidation = { registerDevice, unregisterDevice };
