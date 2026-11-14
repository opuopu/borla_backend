import { z } from 'zod';
import {
  ALERT_STATUSES,
  BANDS,
  DECISION_OUTCOMES,
  EVIDENCE_TYPES,
  RISK_KINDS,
  SUBJECT_TYPES,
} from './risk.constants';
import { APPEAL_OUTCOMES, MEASURE_KINDS, REASON_CODE_LIST } from './risk.measures.rules';

const objectId = z.string().regex(/^[a-f\d]{24}$/i, 'Invalid id');
const idParam = z.object({ id: objectId });

const listZodSchema = z.object({
  query: z
    .object({
      kind: z.enum(RISK_KINDS).optional(),
      band: z.enum(BANDS).optional(),
      status: z.enum(ALERT_STATUSES).optional(),
      subjectType: z.enum(SUBJECT_TYPES).optional(),
      subjectId: objectId.optional(),
      assigneeId: z.union([objectId, z.literal('me'), z.literal('none')]).optional(),
      page: z.coerce.number().int().min(1).optional(),
      limit: z.coerce.number().int().min(1).max(100).optional(),
    })
    .passthrough(),
});

const idZodSchema = z.object({ params: idParam });

const assignZodSchema = z.object({
  params: idParam,
  body: z.object({ assigneeId: objectId.nullable() }).strict(),
});

const statusZodSchema = z.object({
  params: idParam,
  body: z
    .object({
      status: z.enum(ALERT_STATUSES),
      note: z.string().trim().min(1).max(2000).optional(),
    })
    .strict(),
});

const noteZodSchema = z.object({
  params: idParam,
  body: z.object({ text: z.string().trim().min(1).max(2000) }).strict(),
});

const evidenceZodSchema = z.object({
  params: idParam,
  body: z
    .object({
      type: z.enum(EVIDENCE_TYPES),
      id: z.string().trim().min(1).max(200),
      note: z.string().trim().min(1).max(1000).optional(),
    })
    .strict(),
});

const decisionZodSchema = z.object({
  params: idParam,
  body: z
    .object({
      outcome: z.enum(DECISION_OUTCOMES),
      note: z.string().trim().min(3).max(2000),
    })
    .strict(),
});

// ---- P2-RSK-2 ----
const measureEvidence = z
  .array(
    z
      .object({
        type: z.enum(EVIDENCE_TYPES),
        id: z.string().trim().min(1).max(200),
        note: z.string().trim().min(1).max(1000).optional(),
      })
      .strict(),
  )
  .min(1)
  .max(20);

const restrictionZodSchema = z.object({
  body: z
    .object({
      subjectId: objectId,
      reasonCode: z.enum(REASON_CODE_LIST),
      reason: z.string().trim().min(3).max(2000).optional(),
      evidence: measureEvidence,
      alertId: objectId.optional(),
    })
    .strict(),
});

const freezeZodSchema = z.object({
  body: z
    .object({
      subjectId: objectId,
      reasonCode: z.enum(REASON_CODE_LIST),
      reason: z.string().trim().min(3).max(2000),
      evidence: measureEvidence,
      alertId: objectId.optional(),
    })
    .strict(),
});

const noteBodyZodSchema = z.object({
  params: idParam,
  body: z.object({ note: z.string().trim().min(3).max(2000) }).strict(),
});

const measureListZodSchema = z.object({
  query: z
    .object({
      kind: z.enum(MEASURE_KINDS).optional(),
      status: z.enum(['active', 'expired', 'lifted', 'superseded']).optional(),
      subjectType: z.enum(['rider', 'customer']).optional(),
      subjectId: objectId.optional(),
      page: z.coerce.number().int().min(1).optional(),
      limit: z.coerce.number().int().min(1).max(100).optional(),
    })
    .passthrough(),
});

const appealListZodSchema = z.object({
  query: z
    .object({
      status: z.enum(['open', 'decided', 'closed']).optional(),
      overdue: z.enum(['true', 'false']).optional(),
      measureId: objectId.optional(),
      subjectId: objectId.optional(),
      page: z.coerce.number().int().min(1).optional(),
      limit: z.coerce.number().int().min(1).max(100).optional(),
    })
    .passthrough(),
});

const myAppealZodSchema = z.object({
  body: z
    .object({
      statement: z.string().trim().min(10).max(4000),
      attachments: z
        .array(
          z
            .object({
              url: z.string().trim().url().max(1000),
              name: z.string().trim().min(1).max(200).optional(),
            })
            .strict(),
        )
        .max(5)
        .optional(),
    })
    .strict(),
});

const appealDecisionZodSchema = z.object({
  params: idParam,
  body: z
    .object({
      outcome: z.enum(APPEAL_OUTCOMES),
      note: z.string().trim().min(3).max(2000),
    })
    .strict(),
});

export const riskValidations = {
  restrictionZodSchema,
  freezeZodSchema,
  noteBodyZodSchema,
  measureListZodSchema,
  appealListZodSchema,
  myAppealZodSchema,
  appealDecisionZodSchema,
  listZodSchema,
  idZodSchema,
  assignZodSchema,
  statusZodSchema,
  noteZodSchema,
  evidenceZodSchema,
  decisionZodSchema,
};
