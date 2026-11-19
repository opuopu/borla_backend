import { z } from 'zod';

const getVersion = z.object({
  query: z.object({
    platform: z.enum(['android', 'ios']),
  }),
});

export const appVersionValidation = { getVersion };
