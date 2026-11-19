import { z } from 'zod';

const getNotificationsZodSchema = z.object({
  query: z.object({
    page: z.string().optional(),
    limit: z.string().optional(),
    isRead: z.enum(['true', 'false']).optional(),
  }),
});

const notificationIdZodSchema = z.object({
  params: z.object({
    id: z.string().regex(/^[a-f\d]{24}$/i, 'Invalid notification id'),
  }),
});

export const notificationValidation = {
  getNotificationsZodSchema,
  notificationIdZodSchema,
};
