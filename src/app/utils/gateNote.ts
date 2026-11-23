import { z } from 'zod';

// MA-8b2 (CD-105): optional "Directions for the rider" on a booking or a
// saved place. Trimmed, at most 300 characters; blank means "no note" (null).
// Private: only the customer and the assigned rider see it on a booking.
export const GATE_NOTE_MAX = 300;

export const gateNoteField = z
  .preprocess(
    value => {
      if (typeof value !== 'string') return value;
      const trimmed = value.trim();
      return trimmed === '' ? null : trimmed;
    },
    z
      .string()
      .max(GATE_NOTE_MAX, `Directions can be at most ${GATE_NOTE_MAX} characters`)
      .nullable(),
  )
  .optional();
