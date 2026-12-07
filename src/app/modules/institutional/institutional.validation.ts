import { z } from 'zod';
import {
  ACCOUNT_STATUSES,
  FREQUENCIES,
  PRICING_MODELS,
  SECTORS,
  SLA_PROFILES,
  VEHICLES,
  WASTE_CATEGORIES,
} from './institutional.constants';

const objectId = z.string().regex(/^[a-f\d]{24}$/i, 'Invalid id');
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:mm (24 h)');
const text = (max: number) => z.string().trim().min(1).max(max);
const optionalText = (max: number) => z.string().trim().max(max).nullish();
// Integer pesewas; Int is 32-bit in the database.
const pesewas = z.number().int().min(0).max(2_000_000_000);
const idParams = z.object({ id: objectId });

const contact = z
  .object({
    // Present when an existing contact is kept or edited.
    id: z.string().max(60).optional(),
    name: text(120),
    role: optionalText(80),
    // Omitted for an existing contact = keep the stored number (staff only see it masked).
    phone: z.string().trim().min(6).max(20).nullish(),
    email: z.string().trim().email().max(160).nullish(),
    authorisedRequester: z.boolean().optional(),
  })
  .strict();

const accountBody = {
  legalName: text(200),
  billingName: text(200),
  sector: z.enum(SECTORS),
  zoneId: objectId.nullish(),
  billingAddress: optionalText(300),
  notes: optionalText(2000),
  contacts: z.array(contact).max(20),
};

const createAccount = z.object({ body: z.object(accountBody).strict() });
const updateAccount = z.object({
  params: idParams,
  body: z.object(accountBody).partial().strict(),
});
const transition = z.object({
  params: idParams,
  body: z.object({ to: z.enum(ACCOUNT_STATUSES as [string, ...string[]]), reason: optionalText(500) }).strict(),
});
const addDocument = z.object({
  params: idParams,
  body: z
    .object({
      name: text(160),
      url: z.string().trim().url().max(600),
      kind: z.enum(['survey', 'contract', 'permit', 'other']).optional(),
    })
    .strict(),
});
const revealPhone = z.object({
  params: z.object({ id: objectId, contactId: z.string().min(1).max(60) }),
  body: z.object({ reason: z.string().trim().min(5).max(300) }).strict(),
});

const sectorFields = z
  .object({
    block: optionalText(80),
    unit: optionalText(80),
    termCalendar: optionalText(1000),
    loadingBay: optionalText(300),
    eventCalendar: optionalText(1000),
    costCentre: optionalText(80),
    purchaseOrder: optionalText(80),
  })
  .strict();

const siteBody = {
  name: text(160),
  costCentreCode: optionalText(60),
  address: optionalText(300),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  zoneId: objectId.nullish(),
  accessNotes: optionalText(1000),
  wasteCategories: z.array(z.enum(WASTE_CATEGORIES)).max(WASTE_CATEGORIES.length),
  sectorFields: sectorFields.nullish(),
  active: z.boolean().optional(),
};
const createSite = z.object({ params: idParams, body: z.object(siteBody).strict() });
const updateSite = z.object({ params: idParams, body: z.object(siteBody).partial().strict() });

const termsBody = {
  effectiveFrom: day,
  effectiveTo: day.nullish(),
  scope: text(4000),
  siteIds: z.array(objectId).max(200).optional(),
  pricingModel: z.enum(PRICING_MODELS),
  tariffPesewas: pesewas.min(1),
  includedBags: z.number().int().min(1).max(100_000).nullish(),
  includedVisits: z.number().int().min(1).max(1_000).nullish(),
  overageTariffPesewas: pesewas.nullish(),
  taxRateBps: z.number().int().min(0).max(10_000).optional(),
  riderShareBps: z.number().int().min(0).max(10_000).optional(),
  platformShareBps: z.number().int().min(0).max(10_000).optional(),
  splitOverrideReason: optionalText(500),
  minimumBags: z.number().int().min(0).max(1_000_000).nullish(),
  minimumVisits: z.number().int().min(0).max(10_000).nullish(),
  minimumAmountPesewas: pesewas.nullish(),
  creditLimitPesewas: pesewas.nullish(),
  paymentTermsDays: z.number().int().min(0).max(180).optional(),
  slaProfile: z.enum(SLA_PROFILES).optional(),
  slaFirstReplyMinutes: z.number().int().min(1).max(10_080).nullish(),
  slaResolutionMinutes: z.number().int().min(1).max(100_000).nullish(),
  renewalNoticeDays: z.number().int().min(0).max(365),
  changeNote: optionalText(1000),
};

const createContract = z.object({
  params: idParams,
  body: z.object({ title: text(200), ...termsBody }).strict(),
});
const updateVersion = z.object({
  params: z.object({ id: objectId, versionId: objectId }),
  body: z.object(termsBody).partial().strict(),
});
const newVersion = z.object({
  params: idParams,
  body: z.object({ changeNote: text(1000) }).strict(),
});
const submitVersion = z.object({
  params: z.object({ id: objectId, versionId: objectId }),
  body: z.object({ reason: z.string().trim().min(5).max(500) }).strict(),
});

const exception = z
  .object({
    date: day,
    action: z.enum(['skip', 'move']),
    moveTo: day.nullish(),
    reason: optionalText(200),
  })
  .strict();

const scheduleBody = {
  siteId: objectId,
  contractId: objectId.nullish(),
  name: text(160),
  frequency: z.enum(FREQUENCIES),
  weekdays: z.array(z.number().int().min(0).max(6)).max(7).optional(),
  dayOfMonth: z.number().int().min(1).max(28).nullish(),
  startDate: day,
  endDate: day.nullish(),
  windowStart: time,
  windowEnd: time,
  expectedBags: z.number().int().min(1).max(10_000),
  vehicleRequirement: z.enum(VEHICLES as [string, ...string[]]),
  exceptions: z.array(exception).max(200).optional(),
  notes: optionalText(1000),
  active: z.boolean().optional(),
};
const createSchedule = z.object({ params: idParams, body: z.object(scheduleBody).strict() });
const updateSchedule = z.object({
  params: idParams,
  body: z.object(scheduleBody).omit({ siteId: true }).partial().strict(),
});

const range = z.object({
  query: z.object({
    from: day,
    to: day,
    institutionId: objectId.optional(),
    zoneId: objectId.optional(),
  }),
});
const scheduleRange = z.object({ params: idParams, query: z.object({ from: day, to: day }) });

export const institutionalValidations = {
  idOnly: z.object({ params: idParams }),
  createAccount,
  updateAccount,
  transition,
  addDocument,
  removeDocument: z.object({ params: z.object({ id: objectId, documentId: z.string().min(1).max(60) }) }),
  revealPhone,
  createSite,
  updateSite,
  createContract,
  updateVersion,
  newVersion,
  submitVersion,
  createSchedule,
  updateSchedule,
  range,
  scheduleRange,
};
