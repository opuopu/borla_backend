import { z } from 'zod';
import prisma from '../../shared/prisma';

// AP-16b (BB-04): coaching notes on a rider. Append-only: there is no edit or
// delete path. The list is returned inside the Rider 360 read.

export const COACHING_KEY = 'riders.onboard:do';
export const COACHING_CATEGORIES = [
  'service_quality', 'punctuality', 'safety', 'compliance', 'app_use', 'other',
] as const;

export const coachingNoteZodSchema = z.object({
  params: z.object({ id: z.string().regex(/^[a-f\d]{24}$/i, 'Invalid id') }),
  body: z
    .object({
      category: z.enum(COACHING_CATEGORIES),
      note: z.string().trim().min(5).max(1000),
      followUpAt: z.string().datetime({ offset: true }).optional(),
    })
    .strict(),
});

export type TCoachingInput = z.infer<typeof coachingNoteZodSchema>['body'];

export const coachingNotes = async (riderId: string) => {
  const rows = await prisma.riderCoachingNote.findMany({
    where: { riderId },
    orderBy: { createdAt: 'desc' },
    take: 50,
  });
  const staff = rows.length
    ? await prisma.user.findMany({
        where: { id: { in: [...new Set(rows.map(r => r.staffId))] } },
        select: { id: true, name: true },
      })
    : [];
  return rows.map(r => ({
    id: r.id,
    category: r.category,
    note: r.note,
    followUpAt: r.followUpAt ?? null,
    createdAt: r.createdAt,
    staffName: staff.find(s => s.id === r.staffId)?.name ?? null,
  }));
};
