import { z } from 'zod';

const sessionToken = z
  .string()
  .regex(/^[A-Za-z0-9_-]{8,64}$/, 'Invalid session token')
  .optional();

const coord = (min: number, max: number) =>
  z.coerce.number().min(min).max(max).optional();

const autocomplete = z.object({
  query: z.object({
    q: z.string().trim().min(2).max(120),
    lat: coord(-90, 90),
    lng: coord(-180, 180),
    sessionToken,
  }),
});

const details = z.object({
  params: z.object({
    placeId: z.string().regex(/^[A-Za-z0-9_-]{1,300}$/, 'Invalid place id'),
  }),
  query: z.object({ sessionToken }),
});

export const placesValidation = { autocomplete, details };
