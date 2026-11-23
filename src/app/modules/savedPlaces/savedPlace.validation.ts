import { z } from 'zod';
import { gateNoteField } from '../../utils/gateNote';

// MA-8b2 (CD-106): 'other' is the type of a place saved from the pin screen.
const PLACE_TYPES = ['home', 'office', 'shop', 'hotel', 'other'] as const;
const PLACE_TYPE_MESSAGE = 'Place type must be one of: home, office, shop, hotel, other';

const createSavedPlaceZodSchema = z.object({
  body: z.object({
    placeType: z.enum(PLACE_TYPES, { message: PLACE_TYPE_MESSAGE }),
    placeTitle: z
      .string({
        message: 'Place title is required',
      })
      .min(1, 'Place title cannot be empty')
      .max(100, 'Place title is too long'),
    placeName: z
      .string({
        message: 'Place name is required',
      })
      .min(1, 'Place name cannot be empty')
      .max(200, 'Place name is too long'),
    address: z
      .string({
        message: 'Address is required',
      })
      .min(1, 'Address cannot be empty')
      .max(500, 'Address is too long'),
    latitude: z
      .union([z.number(), z.string()])
      .transform(val => {
        const num = typeof val === 'string' ? parseFloat(val) : val;
        if (isNaN(num)) {
          throw new Error('Invalid latitude value');
        }
        return num;
      })
      .refine(val => val >= -90 && val <= 90, {
        message: 'Latitude must be between -90 and 90',
      }),
    longitude: z
      .union([z.number(), z.string()])
      .transform(val => {
        const num = typeof val === 'string' ? parseFloat(val) : val;
        if (isNaN(num)) {
          throw new Error('Invalid longitude value');
        }
        return num;
      })
      .refine(val => val >= -180 && val <= 180, {
        message: 'Longitude must be between -180 and 180',
      }),
    gateNote: gateNoteField,
  }),
});

const updateSavedPlaceZodSchema = z.object({
  body: z.object({
    placeType: z
      .enum(PLACE_TYPES, { message: PLACE_TYPE_MESSAGE })
      .optional(),
    placeTitle: z
      .string()
      .min(1, 'Place title cannot be empty')
      .max(100, 'Place title is too long')
      .optional(),
    placeName: z
      .string()
      .min(1, 'Place name cannot be empty')
      .max(200, 'Place name is too long')
      .optional(),
    address: z
      .string()
      .min(1, 'Address cannot be empty')
      .max(500, 'Address is too long')
      .optional(),
    latitude: z
      .union([z.number(), z.string()])
      .transform(val => {
        const num = typeof val === 'string' ? parseFloat(val) : val;
        if (isNaN(num)) {
          throw new Error('Invalid latitude value');
        }
        return num;
      })
      .refine(val => val >= -90 && val <= 90, {
        message: 'Latitude must be between -90 and 90',
      })
      .optional(),
    longitude: z
      .union([z.number(), z.string()])
      .transform(val => {
        const num = typeof val === 'string' ? parseFloat(val) : val;
        if (isNaN(num)) {
          throw new Error('Invalid longitude value');
        }
        return num;
      })
      .refine(val => val >= -180 && val <= 180, {
        message: 'Longitude must be between -180 and 180',
      })
      .optional(),
    // null (or blank) clears the note; omitted leaves it as it is.
    gateNote: gateNoteField,
  }),
});

export const savedPlaceValidation = {
  createSavedPlaceZodSchema,
  updateSavedPlaceZodSchema,
};
