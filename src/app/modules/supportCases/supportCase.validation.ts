import { z } from 'zod';
import {
  CASE_CATEGORIES,
  CASE_CHANNELS,
  CASE_PRIORITIES,
  CASE_STATUSES,
  WAITING_ON,
} from './supportCase.constants';
import { SLA_STATES } from './supportCase.sla';
import { TASK_STATUSES, TASK_TYPES, TEAMS } from './supportCase.tasks';
import { DEPARTMENTS, DEPARTMENT_SLA_STATES } from './supportCase.department';
import { OLA_OUTCOMES, OLA_PRIORITIES, OLA_TIERS, OLA_WAITING, TASK_CATEGORY_KEYS } from './supportCase.ola';

const objectId = z.string().regex(/^[a-f\d]{24}$/i, 'Invalid id');
const idParam = z.object({ id: objectId });

const openCaseZodSchema = z.object({
  body: z
    .object({
      chatId: objectId,
      category: z.enum(CASE_CATEGORIES),
      subject: z.string().trim().min(3).max(200),
      bookingId: objectId.optional(),
    })
    .strict(),
});

const listPaging = {
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
};

const myCasesZodSchema = z.object({ query: z.object(listPaging).passthrough() });
const idZodSchema = z.object({ params: idParam });

const listCasesZodSchema = z.object({
  query: z
    .object({
      status: z.enum(CASE_STATUSES).optional(),
      priority: z.enum(CASE_PRIORITIES).optional(),
      category: z.enum(CASE_CATEGORIES).optional(),
      assigneeId: z.union([objectId, z.literal('me'), z.literal('none')]).optional(),
      requesterId: objectId.optional(),
      chatId: objectId.optional(),
      slaState: z.enum(SLA_STATES).optional(),
      channel: z.enum(CASE_CHANNELS).optional(),
      // P2-SUP-14: follow-up lists (late, due soon) and repeat contacts only.
      followUpState: z.enum(['late', 'due_soon']).optional(),
      // AP-15f (CD-124): department handoff filters.
      department: z.enum(DEPARTMENTS).optional(),
      departmentSla: z.enum(DEPARTMENT_SLA_STATES).optional(),
      repeat: z.enum(['true', 'false']).optional(),
      ...listPaging,
    })
    .passthrough(),
});

const assignZodSchema = z.object({
  params: idParam,
  body: z
    .object({
      assigneeId: objectId.nullable(),
      // Required by the service when the case already has an owner (documented reassignment).
      reason: z.string().trim().min(3).max(500).optional(),
    })
    .strict(),
});

// P2-SUP-6
const agentParam = z.object({ userId: objectId });
const agentZodSchema = z.object({
  params: agentParam,
  body: z
    .object({
      available: z.boolean().optional(),
      skills: z.array(z.enum(CASE_CATEGORIES)).max(CASE_CATEGORIES.length).optional(),
      zoneIds: z.array(objectId).max(50).optional(),
    })
    .strict()
    .refine(b => Object.keys(b).length > 0, 'Nothing to change'),
});

const statusZodSchema = z.object({
  params: idParam,
  body: z
    .object({
      status: z.enum(CASE_STATUSES),
      note: z.string().trim().min(1).max(2000).optional(),
      // P2-SUP-10 (CD-94): required with `awaiting`, refused otherwise.
      waitingOn: z.enum(WAITING_ON).optional(),
    })
    .strict()
    .refine(b => (b.status === 'awaiting') === !!b.waitingOn, {
      message: 'waitingOn (customer, rider or provider) is required with awaiting and only with awaiting',
      path: ['waitingOn'],
    }),
});

const priorityZodSchema = z.object({
  params: idParam,
  body: z.object({ priority: z.enum(CASE_PRIORITIES) }).strict(),
});

const noteZodSchema = z.object({
  params: idParam,
  body: z.object({ text: z.string().trim().min(1).max(2000) }).strict(),
});

const score = z.number().int().min(1).max(5);
const csatZodSchema = z.object({
  params: idParam,
  body: z.object({ score, comment: z.string().trim().min(1).max(1000).optional() }).strict(),
});
const qaSampleZodSchema = z.object({
  query: z.object({ count: z.coerce.number().int().min(1).max(50).default(10) }).passthrough(),
});
const qaZodSchema = z.object({
  params: idParam,
  body: z.object({ score, note: z.string().trim().min(1).max(2000).optional() }).strict(),
});

const tplText = {
  title: z.string().trim().min(2).max(120),
  body: z.string().trim().min(1).max(2000),
};
const templateListZodSchema = z.object({
  query: z
    .object({
      category: z.enum(CASE_CATEGORIES).optional(),
      includeInactive: z.enum(['true', 'false']).optional(),
    })
    .passthrough(),
});
const templateCreateZodSchema = z.object({
  body: z.object({ ...tplText, category: z.enum(CASE_CATEGORIES).optional() }).strict(),
});
const templateUpdateZodSchema = z.object({
  params: idParam,
  body: z
    .object({
      title: tplText.title.optional(),
      body: tplText.body.optional(),
      category: z.enum(CASE_CATEGORIES).nullable().optional(),
      active: z.boolean().optional(),
    })
    .strict()
    .refine(b => Object.keys(b).length > 0, 'Nothing to update'),
});
const templateRenderZodSchema = z.object({
  params: idParam,
  body: z.object({ caseId: objectId }).strict(),
});

// P2-SUP-3
const emailOutZodSchema = z.object({
  params: idParam,
  body: z.object({ body: z.string().trim().min(1).max(10_000), templateId: objectId.optional() }).strict(),
});
const callZodSchema = z.object({
  body: z
    .object({
      phone: z.string().trim().min(5).max(30),
      direction: z.enum(['in', 'out']),
      durationSeconds: z.number().int().min(0).max(86_400),
      summary: z.string().trim().min(1).max(2000),
      caseId: objectId.optional(),
    })
    .strict(),
});
// Provider-agnostic inbound mail; size limits keep a hostile sender cheap to refuse.
const inboundEmailZodSchema = z.object({
  body: z
    .object({
      from: z.string().trim().min(3).max(320),
      subject: z.string().trim().max(300).default(''),
      text: z.string().max(20_000).default(''),
      messageId: z.string().trim().min(1).max(300),
      inReplyTo: z.string().trim().max(300).optional(),
      // Provider's Authentication-Results value; needed to link the sender to an account.
      authenticationResults: z.string().trim().max(2000).optional(),
    })
    .strict(),
});
const inboxZodSchema = z.object({
  query: z
    .object({
      channel: z.enum(CASE_CHANNELS).optional(),
      status: z.enum(CASE_STATUSES).optional(),
      slaState: z.enum(SLA_STATES).optional(),
      assigneeId: z.union([objectId, z.literal('me'), z.literal('none')]).optional(),
      ...listPaging,
    })
    .passthrough(),
});

// AP-15f (CD-124)
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const handoffCreateZodSchema = z.object({
  params: idParam,
  body: z
    .object({
      department: z.enum(DEPARTMENTS),
      note: z.string().trim().min(3).max(2000).optional(),
      // BO-1: client task category (its deadline overrides the matrix) and the officer.
      taskCategory: z.enum(TASK_CATEGORY_KEYS as [string, ...string[]]).optional(),
      assigneeId: objectId.optional(),
    })
    .strict(),
});
const handoffParams = z.object({ handoffId: objectId });
const handoffIdZodSchema = z.object({ params: handoffParams });
// BO-1 (CD-129)
const handoffResolveZodSchema = z.object({
  params: handoffParams,
  body: z.object({ outcome: z.enum(OLA_OUTCOMES), notes: z.string().trim().min(3).max(2000) }).strict(),
});
const handoffWaitZodSchema = z.object({
  params: handoffParams,
  body: z.object({ waitingOn: z.enum(OLA_WAITING), note: z.string().trim().min(1).max(1000).optional() }).strict(),
});
const handoffReassignZodSchema = z.object({
  params: handoffParams,
  body: z.object({ assigneeId: objectId, note: z.string().trim().min(1).max(1000).optional() }).strict(),
});
const minutes = z.number().int().min(1).max(43_200);
const olaTargetZodSchema = z.object({
  body: z
    .object({
      scope: z.enum(['matrix', 'task']),
      department: z.enum(DEPARTMENTS).optional(),
      priority: z.enum(OLA_PRIORITIES).optional(),
      taskCategory: z.enum(TASK_CATEGORY_KEYS as [string, ...string[]]).optional(),
      tier: z.enum(OLA_TIERS).default('standard'),
      acceptMinutes: minutes.optional(),
      resolveMinutes: minutes.optional(),
      reset: z.boolean().optional(),
      reason: z.string().trim().min(3).max(500),
    })
    .strict(),
});
const handoffQueueZodSchema = z.object({
  query: z
    .object({
      department: z.enum(DEPARTMENTS).optional(),
      departmentSla: z.enum(DEPARTMENT_SLA_STATES).optional(),
      ...listPaging,
    })
    .passthrough(),
});
const departmentReportZodSchema = z.object({
  query: z.object({ from: day.optional(), to: day.optional(), department: z.enum(DEPARTMENTS).optional() }).passthrough(),
});

// P2-SUP-5
const taskIdParam = z.object({ taskId: objectId });
const taskCreateZodSchema = z.object({
  params: idParam,
  body: z
    .object({
      type: z.enum(TASK_TYPES),
      note: z.string().trim().min(3).max(2000),
      taskCategory: z.enum(TASK_CATEGORY_KEYS as [string, ...string[]]).optional(), // BO-1
    })
    .strict(),
});
const taskIdZodSchema = z.object({ params: taskIdParam });
const taskCompleteZodSchema = z.object({
  params: taskIdParam,
  body: z.object({ resultNote: z.string().trim().min(3).max(2000), outcome: z.enum(OLA_OUTCOMES).optional() }).strict(),
});
const taskCancelZodSchema = z.object({
  params: taskIdParam,
  body: z.object({ reason: z.string().trim().min(1).max(1000).optional() }).strict(),
});
const taskQueueZodSchema = z.object({
  query: z
    .object({
      team: z.enum(TEAMS).optional(),
      status: z.enum(TASK_STATUSES).optional(),
      ...listPaging,
    })
    .passthrough(),
});

// P2-SUP-7: Emergency & Safety queue
const boolQuery = z.enum(['true', 'false']).transform(v => v === 'true');
const safetyQueueZodSchema = z.object({
  query: z
    .object({
      state: z.enum(['open', 'closed', 'all']).optional(),
      serious: boolQuery.optional(),
      awaitingReview: boolQuery.optional(),
      ...listPaging,
    })
    .passthrough(),
});
const safetyReviewZodSchema = z.object({
  params: idParam,
  body: z.object({ note: z.string().trim().min(3).max(2000) }).strict(),
});
const safetySeriousZodSchema = z.object({
  params: idParam,
  body: z
    .object({ serious: z.boolean(), note: z.string().trim().min(3).max(2000) })
    .strict(),
});

// P2-SUP-8 (CD-84, CD-85)
const note = z.string().trim().min(1).max(1000).optional();
const linkJobZodSchema = z.object({
  params: idParam,
  body: z
    .object({ bookingId: objectId.optional(), jobNumber: z.string().trim().min(3).max(40).optional(), note })
    .strict()
    .refine(b => !!b.bookingId !== !!b.jobNumber, { message: 'Give bookingId or jobNumber' }),
});
const unlinkJobZodSchema = z.object({
  params: z.object({ id: objectId, bookingId: objectId }),
  body: z.object({ note }).strict().optional(),
});
const linkCaseZodSchema = z.object({
  params: idParam,
  body: z.object({ caseId: objectId, note }).strict(),
});
const unlinkCaseZodSchema = z.object({
  params: z.object({ id: objectId, otherId: objectId }),
  body: z.object({ note }).strict().optional(),
});
// P2-SUP-14 (CD-90): an agent promises a follow-up; `dueAt` (optional) is an earlier custom time.
const followUpZodSchema = z.object({
  params: idParam,
  body: z
    .object({
      dueAt: z.string().datetime({ offset: true }).optional(),
      note: z.string().trim().min(1).max(500).optional(),
    })
    .strict(),
});
const followUpCancelZodSchema = z.object({
  params: idParam,
  body: z.object({ note: z.string().trim().min(1).max(500).optional() }).strict().optional(),
});
const reopenReviewAckZodSchema = z.object({
  params: idParam,
  body: z.object({ note: z.string().trim().min(1).max(500).optional() }).strict().optional(),
});
const revealPhoneZodSchema = z.object({
  params: idParam,
  body: z.object({ reason: z.string().trim().min(5).max(500), userId: objectId.optional() }).strict(),
});

// P2-SUP-11 (CD-90): duplicate suggestions, merge proposal and merge.
const mergeBody = z
  .object({
    primaryCaseId: objectId,
    secondaryCaseId: objectId,
    reason: z.string().trim().min(5).max(500),
  })
  .strict();
const mergeZodSchema = z.object({ body: mergeBody });
const duplicateDismissZodSchema = z.object({ params: z.object({ id: objectId, dupId: objectId }) });
const caseNumberZodSchema = z.object({
  params: z.object({ caseNumber: z.string().trim().regex(/^SC-[A-Z0-9-]{6,40}$/i, 'Invalid case number') }),
});

export const supportCaseValidations = {
  mergeZodSchema,
  duplicateDismissZodSchema,
  caseNumberZodSchema,
  linkJobZodSchema,
  unlinkJobZodSchema,
  linkCaseZodSchema,
  unlinkCaseZodSchema,
  revealPhoneZodSchema,
  followUpZodSchema,
  followUpCancelZodSchema,
  reopenReviewAckZodSchema,
  safetyQueueZodSchema,
  safetyReviewZodSchema,
  safetySeriousZodSchema,
  taskCreateZodSchema,
  taskIdZodSchema,
  taskCompleteZodSchema,
  taskCancelZodSchema,
  taskQueueZodSchema,
  handoffCreateZodSchema,
  handoffIdZodSchema,
  handoffResolveZodSchema,
  handoffWaitZodSchema,
  handoffReassignZodSchema,
  olaTargetZodSchema,
  handoffQueueZodSchema,
  departmentReportZodSchema,
  emailOutZodSchema,
  callZodSchema,
  inboundEmailZodSchema,
  inboxZodSchema,
  csatZodSchema,
  qaSampleZodSchema,
  qaZodSchema,
  templateListZodSchema,
  templateCreateZodSchema,
  templateUpdateZodSchema,
  templateRenderZodSchema,
  openCaseZodSchema,
  myCasesZodSchema,
  idZodSchema,
  listCasesZodSchema,
  assignZodSchema,
  agentZodSchema,
  statusZodSchema,
  priorityZodSchema,
  noteZodSchema,
};
