// BO-2: request shapes of /growth/segments and /growth/campaigns.
import { z } from 'zod';
import { CAMPAIGN_CHANNELS, CAMPAIGN_STATUSES, CAMPAIGN_TYPES, REVIEW_STEPS } from './campaign.rules';
import { SEGMENT_ENTITIES, SEGMENT_OPS } from './segment.rules';

const objectId = z.string().regex(/^[a-f\d]{24}$/i, 'Invalid id');
const idParams = z.object({ id: objectId });
const pageQuery = {
  page: z.string().regex(/^\d{1,6}$/).optional(),
  limit: z.string().regex(/^\d{1,3}$/).optional(),
};

// Field names and value types are checked against the entity in the service (ruleProblems).
const rule = z
  .object({
    match: z.enum(['all', 'any']),
    conditions: z
      .array(
        z
          .object({
            field: z.string().trim().min(1).max(60),
            op: z.enum(SEGMENT_OPS),
            value: z.union([z.number(), z.boolean(), z.tuple([z.number(), z.number()])]).optional(),
          })
          .strict(),
      )
      .min(1)
      .max(12),
  })
  .strict();

const name = z.string().trim().min(3).max(80);
const description = z.string().trim().max(300).nullable().optional();
const zoneId = objectId.nullable().optional();
const isoDate = z.string().datetime({ offset: true }).nullable().optional();

const segmentList = z.object({
  query: z.object({ entityType: z.enum(SEGMENT_ENTITIES).optional(), status: z.enum(['active', 'archived']).optional() }),
});
const segmentOverview = z.object({ query: z.object({ zoneId: objectId.optional() }) });
const segmentCreate = z.object({
  body: z
    .object({
      name,
      description,
      entityType: z.enum(SEGMENT_ENTITIES),
      rule,
      zoneId,
      templateKey: z.string().trim().max(60).nullable().optional(),
    })
    .strict(),
});
const segmentUpdate = z.object({
  params: idParams,
  body: z
    .object({ name: name.optional(), description, rule: rule.optional(), zoneId })
    .strict()
    .refine(b => Object.keys(b).length > 0, 'Nothing to update'),
});
const segmentPreview = z.object({
  body: z.object({ entityType: z.enum(SEGMENT_ENTITIES), rule, zoneId }).strict(),
});
const byId = z.object({ params: idParams });
const paged = z.object({ params: idParams, query: z.object(pageQuery) });

const channels = z.array(z.enum(CAMPAIGN_CHANNELS)).min(1).max(CAMPAIGN_CHANNELS.length);
const title = z.string().trim().min(3).max(80);
const body = z.string().trim().min(5).max(480);

const campaignList = z.object({
  query: z.object({ status: z.enum(CAMPAIGN_STATUSES as [string, ...string[]]).optional(), ...pageQuery }),
});
const campaignCreate = z.object({
  body: z
    .object({
      name,
      type: z.enum(CAMPAIGN_TYPES),
      channels,
      title,
      body,
      segmentId: objectId,
      startAt: isoDate,
      endAt: isoDate,
    })
    .strict(),
});
const campaignUpdate = z.object({
  params: idParams,
  body: z
    .object({
      name: name.optional(),
      type: z.enum(CAMPAIGN_TYPES).optional(),
      channels: channels.optional(),
      title: title.optional(),
      body: body.optional(),
      segmentId: objectId.optional(),
      startAt: isoDate,
      endAt: isoDate,
    })
    .strict()
    .refine(b => Object.keys(b).length > 0, 'Nothing to update'),
});
const campaignReview = z.object({
  params: idParams,
  body: z
    .object({
      step: z.enum(REVIEW_STEPS.map(s => s.key) as [string, ...string[]]),
      decision: z.enum(['approve', 'reject']),
      note: z.string().trim().max(500).nullable().optional(),
    })
    .strict(),
});
const reason = z.string().trim().min(5).max(500);
const campaignRequestActivation = z.object({ params: idParams, body: z.object({ reason }).strict() });
const campaignAction = z.object({
  params: idParams,
  body: z.object({ reason: reason.nullable().optional() }).strict().optional(),
});

export const growthValidations = {
  segmentList,
  segmentOverview,
  segmentCreate,
  segmentUpdate,
  segmentPreview,
  byId,
  paged,
  campaignList,
  campaignCreate,
  campaignUpdate,
  campaignReview,
  campaignRequestActivation,
  campaignAction,
};
