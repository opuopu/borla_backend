// BO-4 (BB-06, CD-134): versioned institutional contracts.
//
// - Only a DRAFT version can be edited. Every other version is immutable.
// - Approval is the existing maker-checker in two steps: Finance approves the
//   terms (`institutional.contract_terms`), then the Founder or a deputy
//   approves the contract (`institutional.contract`). Nobody who drafted,
//   edited or submitted the version, or approved its terms, may approve it.
// - Approved terms apply from `appliesFrom` (never before the approval day),
//   so a change is prospective and earlier versions keep their own period.
// - Terms are stored only. No invoice, wallet or ledger entry is written.
import httpStatus from 'http-status';
import AppError from '../../error/AppError';
import prisma from '../../shared/prisma';
import { Access } from '../access/access.service';
import { registerApprovalExecutor } from '../approvals/approval.registry';
import { approvalServices } from '../approvals/approval.service';
import { APPROVAL_STATUS } from '../approvals/approval.types';
import { audit } from '../audit/audit.service';
import { getSetting } from '../settings/settings.service';
import {
  ACCOUNT_STATUS,
  APPROVAL_CONTRACT,
  APPROVAL_TERMS,
  BPS_TOTAL,
  OPEN_VERSION_STATUSES,
  VERSION_STATUS,
} from './institutional.constants';
import { appliesFromOf, renewalOf, termsProblems, todayInGhana, versionInForce } from './institutional.rules';
import { Actor, actorFields, loadAccount, withFreshCode } from './institutional.service';

type VersionRow = NonNullable<Awaited<ReturnType<typeof prisma.institutionContractVersion.findUnique>>>;

export type TermsInput = {
  effectiveFrom: string;
  effectiveTo?: string | null;
  scope: string;
  siteIds?: string[];
  pricingModel: string;
  tariffPesewas: number;
  includedBags?: number | null;
  includedVisits?: number | null;
  overageTariffPesewas?: number | null;
  taxRateBps?: number;
  riderShareBps?: number;
  platformShareBps?: number;
  splitOverrideReason?: string | null;
  minimumBags?: number | null;
  minimumVisits?: number | null;
  minimumAmountPesewas?: number | null;
  creditLimitPesewas?: number | null;
  paymentTermsDays?: number;
  slaProfile?: string;
  slaFirstReplyMinutes?: number | null;
  slaResolutionMinutes?: number | null;
  renewalNoticeDays: number;
  changeNote?: string | null;
};

const TERM_FIELDS = [
  'effectiveFrom',
  'effectiveTo',
  'scope',
  'siteIds',
  'pricingModel',
  'tariffPesewas',
  'includedBags',
  'includedVisits',
  'overageTariffPesewas',
  'taxRateBps',
  'riderShareBps',
  'platformShareBps',
  'splitOverrideReason',
  'minimumBags',
  'minimumVisits',
  'minimumAmountPesewas',
  'creditLimitPesewas',
  'paymentTermsDays',
  'slaProfile',
  'slaFirstReplyMinutes',
  'slaResolutionMinutes',
  'renewalNoticeDays',
  'changeNote',
] as const;

const defaultRiderShare = async () => Number(await getSetting('institutional.defaultRiderShareBps'));

/** Fills the split: one share given = the other is the remainder; none = the default 75/25. */
const resolveSplit = (rider: number | undefined, platform: number | undefined, fallbackRider: number) => {
  if (rider === undefined && platform === undefined) return { riderShareBps: fallbackRider, platformShareBps: BPS_TOTAL - fallbackRider };
  if (rider !== undefined && platform === undefined) return { riderShareBps: rider, platformShareBps: BPS_TOTAL - rider };
  if (rider === undefined && platform !== undefined) return { riderShareBps: BPS_TOTAL - platform, platformShareBps: platform };
  return { riderShareBps: rider as number, platformShareBps: platform as number };
};

const assertTerms = (terms: Parameters<typeof termsProblems>[0], defaultRider: number) => {
  const problems = termsProblems(terms, defaultRider);
  if (problems.length) throw new AppError(httpStatus.BAD_REQUEST, problems.join('; '), '', 'INSTITUTION_TERMS_INVALID');
};

const assertSitesOf = async (siteIds: string[], institutionId: string) => {
  if (!siteIds.length) return;
  const found = await prisma.institutionSite.count({ where: { id: { in: siteIds }, institutionId } });
  if (found !== new Set(siteIds).size) throw new AppError(httpStatus.BAD_REQUEST, 'Every site must belong to this institution');
};

const loadContract = async (id: string, access: Access) => {
  const contract = await prisma.institutionContract.findUnique({ where: { id } });
  if (!contract) throw new AppError(httpStatus.NOT_FOUND, 'Contract not found');
  const account = await loadAccount(contract.institutionId, access); // zone scope
  return { contract, account };
};

/**
 * A rejected or cancelled approval request runs no executor, so a pending
 * version is brought in line with its request when it is read or acted on:
 * rejected = the version becomes REJECTED (immutable); cancelled by the maker
 * = back to DRAFT. Both writes are guarded on the pending status.
 */
export const syncPendingVersion = async (v: VersionRow): Promise<VersionRow> => {
  const approvalId =
    v.status === VERSION_STATUS.PENDING_TERMS ? v.termsApprovalId : v.status === VERSION_STATUS.PENDING_CONTRACT ? v.contractApprovalId : null;
  if (!approvalId) return v;
  const request = await prisma.approvalRequest.findUnique({ where: { id: approvalId } });
  if (!request) return v;
  if (request.status === APPROVAL_STATUS.REJECTED) {
    await prisma.institutionContractVersion.updateMany({
      where: { id: v.id, status: v.status },
      data: { status: VERSION_STATUS.REJECTED, rejectedReason: request.decisionReason ?? null },
    });
  } else if (request.status === APPROVAL_STATUS.CANCELLED) {
    await prisma.institutionContractVersion.updateMany({
      where: { id: v.id, status: v.status },
      data: {
        status: VERSION_STATUS.DRAFT,
        submittedById: null,
        submittedAt: null,
        termsApprovalId: null,
        termsApprovedById: null,
        termsApprovedAt: null,
        contractApprovalId: null,
      },
    });
  } else {
    return v;
  }
  return (await prisma.institutionContractVersion.findUnique({ where: { id: v.id } })) ?? v;
};

const versionsOf = async (contractId: string) => {
  const rows = await prisma.institutionContractVersion.findMany({ where: { contractId }, orderBy: { version: 'desc' } });
  return Promise.all(rows.map(syncPendingVersion));
};

const createContract = async (
  institutionId: string,
  input: TermsInput & { title: string },
  actor: Actor,
  access: Access,
) => {
  const account = await loadAccount(institutionId, access);
  const allowed: string[] = [ACCOUNT_STATUS.SURVEYED, ACCOUNT_STATUS.CONTRACT_DRAFT, ACCOUNT_STATUS.APPROVED, ACCOUNT_STATUS.ACTIVE, ACCOUNT_STATUS.EXPIRED];
  if (!allowed.includes(account.status)) {
    throw new AppError(
      httpStatus.CONFLICT,
      account.status === ACCOUNT_STATUS.PROSPECT ? 'Survey the account before drafting a contract' : `A ${account.status} account cannot get a new contract`,
      '',
      'INSTITUTION_STATUS_BLOCKS_CONTRACT',
    );
  }
  const defaultRider = await defaultRiderShare();
  const split = resolveSplit(input.riderShareBps, input.platformShareBps, defaultRider);
  const terms = {
    effectiveFrom: input.effectiveFrom,
    effectiveTo: input.effectiveTo ?? null,
    scope: input.scope,
    siteIds: input.siteIds ?? [],
    pricingModel: input.pricingModel,
    tariffPesewas: input.tariffPesewas,
    includedBags: input.includedBags ?? null,
    includedVisits: input.includedVisits ?? null,
    overageTariffPesewas: input.overageTariffPesewas ?? null,
    taxRateBps: input.taxRateBps ?? 0,
    ...split,
    splitOverrideReason: input.splitOverrideReason ?? null,
    minimumBags: input.minimumBags ?? null,
    minimumVisits: input.minimumVisits ?? null,
    minimumAmountPesewas: input.minimumAmountPesewas ?? null,
    creditLimitPesewas: input.creditLimitPesewas ?? null,
    paymentTermsDays: input.paymentTermsDays ?? Number(await getSetting('institutional.defaultPaymentTermsDays')),
    slaProfile: input.slaProfile ?? 'institutional',
    slaFirstReplyMinutes: input.slaFirstReplyMinutes ?? null,
    slaResolutionMinutes: input.slaResolutionMinutes ?? null,
    renewalNoticeDays: input.renewalNoticeDays,
    changeNote: input.changeNote ?? null,
  };
  assertTerms(terms, defaultRider);
  await assertSitesOf(terms.siteIds, institutionId);

  const contract = await withFreshCode('CON', reference =>
    prisma.institutionContract.create({ data: { reference, institutionId, title: input.title, createdById: actor.userId } }),
  );
  const version = await prisma.institutionContractVersion.create({
    data: { ...terms, contractId: contract.id, institutionId, version: 1, status: VERSION_STATUS.DRAFT, currency: 'GHS', draftedById: actor.userId, lastEditedById: actor.userId },
  });
  // The first draft moves a surveyed account on (guarded; audited).
  const moved = await prisma.institutionAccount.updateMany({
    where: { id: institutionId, status: { in: [ACCOUNT_STATUS.SURVEYED, ACCOUNT_STATUS.EXPIRED] } },
    data: { status: ACCOUNT_STATUS.CONTRACT_DRAFT, statusChangedAt: new Date() },
  });
  await audit.record({
    ...actorFields(actor, access),
    action: 'institutional.contract_created',
    entityType: 'institution_contract',
    entityId: contract.id,
    after: { reference: contract.reference, institutionId, versionId: version.id, pricingModel: version.pricingModel, tariffPesewas: version.tariffPesewas },
  });
  if (moved.count > 0) {
    await audit.record({
      ...actorFields(actor, access),
      action: 'institutional.account_status_changed',
      entityType: 'institution_account',
      entityId: institutionId,
      before: { status: account.status },
      after: { status: ACCOUNT_STATUS.CONTRACT_DRAFT },
      reason: `contract ${contract.reference} drafted`,
    });
  }
  return { ...contract, versions: [version] };
};

const getContract = async (id: string, access: Access) => {
  const { contract, account } = await loadContract(id, access);
  const versions = await versionsOf(id);
  const today = todayInGhana();
  const inForce = versionInForce(versions, today);
  return {
    ...contract,
    institution: { id: account.id, code: account.code, legalName: account.legalName, sector: account.sector, status: account.status },
    versionInForceId: inForce?.id ?? null,
    renewal: renewalOf(versions, today),
    versions,
  };
};

const listContracts = async (
  q: { institutionId?: string; status?: string; page?: number; limit?: number },
  access: Access,
) => {
  const page = q.page && q.page > 0 ? q.page : 1;
  const limit = Math.min(q.limit && q.limit > 0 ? q.limit : 20, 100);
  const accounts = await prisma.institutionAccount.findMany({
    where: {
      ...(access.zoneIds === null ? {} : { zoneId: { in: access.zoneIds } }),
      ...(q.institutionId ? { id: q.institutionId } : {}),
    },
    select: { id: true, code: true, legalName: true, sector: true, status: true },
  });
  const accountOf = new Map(accounts.map(a => [a.id, a]));
  const where = { institutionId: { in: accounts.map(a => a.id) } };
  const [total, contracts] = await Promise.all([
    prisma.institutionContract.count({ where }),
    prisma.institutionContract.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (page - 1) * limit, take: limit }),
  ]);
  const rows = await prisma.institutionContractVersion.findMany({
    where: { contractId: { in: contracts.map(c => c.id) } },
    orderBy: { version: 'desc' },
  });
  const versions = await Promise.all(rows.map(syncPendingVersion));
  const today = todayInGhana();
  const data = contracts
    .map(c => {
      const own = versions.filter(v => v.contractId === c.id);
      const latest = own[0] ?? null;
      const inForce = versionInForce(own, today);
      return {
        ...c,
        institution: accountOf.get(c.institutionId) ?? null,
        latestVersion: latest
          ? { id: latest.id, version: latest.version, status: latest.status, pricingModel: latest.pricingModel, tariffPesewas: latest.tariffPesewas, effectiveFrom: latest.effectiveFrom, effectiveTo: latest.effectiveTo }
          : null,
        versionInForce: inForce ? { id: inForce.id, version: inForce.version, appliesFrom: inForce.appliesFrom, effectiveTo: inForce.effectiveTo } : null,
        renewal: renewalOf(own, today),
      };
    })
    .filter(c => !q.status || c.latestVersion?.status === q.status);
  return { data, meta: { page, limit, total, totalPage: Math.max(Math.ceil(total / limit), 1) } };
};

const loadVersion = async (contractId: string, versionId: string) => {
  const row = await prisma.institutionContractVersion.findFirst({ where: { id: versionId, contractId } });
  if (!row) throw new AppError(httpStatus.NOT_FOUND, 'Contract version not found');
  return syncPendingVersion(row);
};

const IMMUTABLE_MESSAGE = 'Only a draft version can be changed. Create a new version to change approved or submitted terms';

/** Edit a DRAFT version. Any other status is immutable (409 CONTRACT_VERSION_IMMUTABLE). */
const updateDraftVersion = async (
  contractId: string,
  versionId: string,
  input: Partial<TermsInput>,
  actor: Actor,
  access: Access,
) => {
  const { contract } = await loadContract(contractId, access);
  const before = await loadVersion(contractId, versionId);
  if (before.status !== VERSION_STATUS.DRAFT) {
    throw new AppError(httpStatus.CONFLICT, IMMUTABLE_MESSAGE, '', 'CONTRACT_VERSION_IMMUTABLE');
  }
  const defaultRider = await defaultRiderShare();
  const patch: Record<string, unknown> = {};
  for (const f of TERM_FIELDS) if (input[f] !== undefined) patch[f] = input[f];
  if (input.riderShareBps !== undefined || input.platformShareBps !== undefined) {
    Object.assign(patch, resolveSplit(input.riderShareBps, input.platformShareBps, defaultRider));
  }
  const merged = { ...before, ...patch } as VersionRow;
  assertTerms(merged, defaultRider);
  if (input.siteIds) await assertSitesOf(input.siteIds, contract.institutionId);

  // Guarded on DRAFT: a version submitted at the same time is not changed.
  const res = await prisma.institutionContractVersion.updateMany({
    where: { id: versionId, status: VERSION_STATUS.DRAFT },
    data: { ...patch, lastEditedById: actor.userId },
  });
  if (res.count === 0) throw new AppError(httpStatus.CONFLICT, IMMUTABLE_MESSAGE, '', 'CONTRACT_VERSION_IMMUTABLE');
  await audit.record({
    ...actorFields(actor, access),
    action: 'institutional.contract_version_edited',
    entityType: 'institution_contract_version',
    entityId: versionId,
    before: Object.fromEntries(Object.keys(patch).map(k => [k, (before as Record<string, unknown>)[k]])),
    after: patch,
  });
  return loadVersion(contractId, versionId);
};

/** A new DRAFT copied from the latest version. One open version per contract. */
const createNewVersion = async (contractId: string, changeNote: string, actor: Actor, access: Access) => {
  await loadContract(contractId, access);
  const versions = await versionsOf(contractId);
  const latest = versions[0];
  if (!latest) throw new AppError(httpStatus.CONFLICT, 'The contract has no version to copy');
  if (versions.some(v => (OPEN_VERSION_STATUSES as string[]).includes(v.status))) {
    throw new AppError(httpStatus.CONFLICT, 'This contract already has a draft or a version awaiting approval', '', 'CONTRACT_VERSION_OPEN');
  }
  const copy: Record<string, unknown> = {};
  for (const f of TERM_FIELDS) copy[f] = latest[f];
  try {
    const version = await prisma.institutionContractVersion.create({
      data: {
        ...(copy as Pick<VersionRow, (typeof TERM_FIELDS)[number]>),
        changeNote,
        contractId,
        institutionId: latest.institutionId,
        version: latest.version + 1,
        status: VERSION_STATUS.DRAFT,
        currency: latest.currency,
        draftedById: actor.userId,
        lastEditedById: actor.userId,
      },
    });
    await audit.record({
      ...actorFields(actor, access),
      action: 'institutional.contract_version_created',
      entityType: 'institution_contract_version',
      entityId: version.id,
      after: { contractId, version: version.version, copiedFrom: latest.version },
      reason: changeNote,
    });
    return version;
  } catch (e) {
    // @@unique([contractId, version]): two people started a version at once.
    if ((e as { code?: string })?.code === 'P2002') {
      throw new AppError(httpStatus.CONFLICT, 'Another version was started at the same time', '', 'CONTRACT_VERSION_OPEN');
    }
    throw e;
  }
};

/** Everyone who touched the version: none of them may approve it. */
const preparersOf = (v: VersionRow, submitterId: string) => Array.from(new Set([v.draftedById, v.lastEditedById, submitterId]));

/** Submit a DRAFT for approval: opens the Finance (terms) request. */
const submitVersion = async (contractId: string, versionId: string, reason: string, actor: Actor, access: Access) => {
  const { contract } = await loadContract(contractId, access);
  const version = await loadVersion(contractId, versionId);
  if (version.status !== VERSION_STATUS.DRAFT) {
    throw new AppError(httpStatus.CONFLICT, 'Only a draft version can be submitted', '', 'CONTRACT_VERSION_IMMUTABLE');
  }
  assertTerms(version, await defaultRiderShare());
  // A change to approved terms is prospective: it cannot start in the past.
  const today = todayInGhana();
  if (version.version > 1 && version.effectiveFrom < today) {
    throw new AppError(httpStatus.BAD_REQUEST, 'A new version cannot start before today; changes apply from a future date', '', 'CONTRACT_VERSION_NOT_PROSPECTIVE');
  }

  const submittedAt = new Date();
  const claimed = await prisma.institutionContractVersion.updateMany({
    where: { id: versionId, status: VERSION_STATUS.DRAFT },
    data: { status: VERSION_STATUS.PENDING_TERMS, submittedById: actor.userId, submittedAt },
  });
  if (claimed.count === 0) throw new AppError(httpStatus.CONFLICT, 'The version was submitted at the same time');
  try {
    const { request } = await approvalServices.createRequest(
      {
        type: APPROVAL_TERMS,
        payload: {
          contractId,
          versionId,
          version: version.version,
          institutionId: contract.institutionId,
          reference: contract.reference,
          excludedCheckerIds: preparersOf(version, actor.userId),
        },
        entityType: 'institution_contract_version',
        entityId: versionId,
        reason,
        idempotencyKey: `inst-terms:${versionId}:${submittedAt.getTime()}`,
      },
      actor,
      access,
    );
    await prisma.institutionContractVersion.updateMany({
      where: { id: versionId, status: VERSION_STATUS.PENDING_TERMS },
      data: { termsApprovalId: request.id },
    });
  } catch (e) {
    // No request, no pending version.
    await prisma.institutionContractVersion.updateMany({
      where: { id: versionId, status: VERSION_STATUS.PENDING_TERMS, submittedAt },
      data: { status: VERSION_STATUS.DRAFT, submittedById: null, submittedAt: null },
    });
    throw e;
  }
  return loadVersion(contractId, versionId);
};

type TermsPayload = {
  contractId: string;
  versionId: string;
  version: number;
  institutionId: string;
  reference?: string;
  excludedCheckerIds: string[];
};

/**
 * Finance approved the terms: stamp the version and open the contract request
 * for the Founder or a deputy. Idempotent on the request id: the second
 * request has a fixed idempotency key and every write is status-guarded.
 */
export const executeTermsApproval = async (ctx: {
  request: { id: string; payload: unknown; makerId: string; makerRole?: string; makerReason?: string };
  actor: { userId: string; role: string };
}) => {
  const { request, actor } = ctx;
  const p = request.payload as TermsPayload;
  const version = await prisma.institutionContractVersion.findUnique({ where: { id: p.versionId } });
  if (!version) throw new Error('Contract version not found');
  if (version.termsApprovalId !== request.id) throw new Error('This request is not the open terms request of the version');
  if (version.status !== VERSION_STATUS.PENDING_TERMS && version.status !== VERSION_STATUS.PENDING_CONTRACT && version.status !== VERSION_STATUS.APPROVED) {
    throw new Error(`The version is ${version.status}; its terms cannot be approved`);
  }

  const key = `inst-contract:${version.id}:${request.id}`;
  const unique = { makerId_idempotencyKey: { makerId: request.makerId, idempotencyKey: key } };
  let second = await prisma.approvalRequest.findUnique({ where: unique });
  if (!second) {
    try {
      second = await prisma.approvalRequest.create({
        data: {
          type: APPROVAL_CONTRACT,
          payload: { ...p, termsApprovalId: request.id, excludedCheckerIds: Array.from(new Set([...(p.excludedCheckerIds ?? []), actor.userId])) } as never,
          amountPesewas: null,
          currency: 'GHS',
          entityType: 'institution_contract_version',
          entityId: version.id,
          makerId: request.makerId,
          makerRole: request.makerRole ?? 'sub_admin',
          makerReason: request.makerReason ?? 'Contract approval after Finance approved the terms',
          idempotencyKey: key,
          status: APPROVAL_STATUS.PENDING,
        },
      });
      await audit.record({
        actorId: actor.userId,
        actorRole: actor.role,
        action: 'approval.created',
        entityType: 'approval_request',
        entityId: second.id,
        after: { type: APPROVAL_CONTRACT, entityType: 'institution_contract_version', entityId: version.id, openedBy: request.id },
      });
    } catch (e) {
      if ((e as { code?: string })?.code !== 'P2002') throw e;
      second = await prisma.approvalRequest.findUnique({ where: unique });
      if (!second) throw e;
    }
  }
  const moved = await prisma.institutionContractVersion.updateMany({
    where: { id: version.id, status: VERSION_STATUS.PENDING_TERMS, termsApprovalId: request.id },
    data: { status: VERSION_STATUS.PENDING_CONTRACT, termsApprovedById: actor.userId, termsApprovedAt: new Date(), contractApprovalId: second.id },
  });
  if (moved.count > 0) {
    await audit.record({
      actorId: actor.userId,
      actorRole: actor.role,
      action: 'institutional.contract_terms_approved',
      entityType: 'institution_contract_version',
      entityId: version.id,
      before: { status: VERSION_STATUS.PENDING_TERMS },
      after: { status: VERSION_STATUS.PENDING_CONTRACT, contractApprovalId: second.id },
    });
  }
  return { versionId: version.id, contractApprovalId: second.id };
};

/**
 * The Founder or a deputy approved the contract: the version becomes APPROVED
 * with `appliesFrom` fixed once, and a CONTRACT_DRAFT account becomes
 * APPROVED. Idempotent: an already approved version returns as it is.
 */
export const executeContractApproval = async (ctx: {
  request: { id: string; payload: unknown };
  actor: { userId: string; role: string };
}) => {
  const { request, actor } = ctx;
  const p = request.payload as TermsPayload;
  const version = await prisma.institutionContractVersion.findUnique({ where: { id: p.versionId } });
  if (!version) throw new Error('Contract version not found');
  if (version.contractApprovalId !== request.id) throw new Error('This request is not the open contract request of the version');
  if (version.status === VERSION_STATUS.APPROVED) return { versionId: version.id, appliesFrom: version.appliesFrom };
  if (version.status !== VERSION_STATUS.PENDING_CONTRACT) throw new Error(`The version is ${version.status}; it cannot be approved`);

  const appliesFrom = appliesFromOf(version.effectiveFrom, todayInGhana());
  const moved = await prisma.institutionContractVersion.updateMany({
    where: { id: version.id, status: VERSION_STATUS.PENDING_CONTRACT, contractApprovalId: request.id },
    data: { status: VERSION_STATUS.APPROVED, approvedById: actor.userId, approvedAt: new Date(), appliesFrom },
  });
  if (moved.count > 0) {
    await audit.record({
      actorId: actor.userId,
      actorRole: actor.role,
      action: 'institutional.contract_approved',
      entityType: 'institution_contract_version',
      entityId: version.id,
      before: { status: VERSION_STATUS.PENDING_CONTRACT },
      after: { status: VERSION_STATUS.APPROVED, version: version.version, appliesFrom },
    });
  }
  const account = await prisma.institutionAccount.updateMany({
    where: { id: version.institutionId, status: ACCOUNT_STATUS.CONTRACT_DRAFT },
    data: { status: ACCOUNT_STATUS.APPROVED, statusChangedAt: new Date() },
  });
  if (account.count > 0) {
    await audit.record({
      actorId: actor.userId,
      actorRole: actor.role,
      action: 'institutional.account_status_changed',
      entityType: 'institution_account',
      entityId: version.institutionId,
      before: { status: ACCOUNT_STATUS.CONTRACT_DRAFT },
      after: { status: ACCOUNT_STATUS.APPROVED },
      reason: `contract version ${version.id} approved`,
    });
  }
  const after = await prisma.institutionContractVersion.findUnique({ where: { id: version.id }, select: { appliesFrom: true } });
  return { versionId: version.id, appliesFrom: after?.appliesFrom ?? appliesFrom };
};

registerApprovalExecutor(APPROVAL_TERMS, ctx => executeTermsApproval(ctx as never));
registerApprovalExecutor(APPROVAL_CONTRACT, ctx => executeContractApproval(ctx as never));

export const institutionalContractServices = {
  createContract,
  getContract,
  listContracts,
  updateDraftVersion,
  createNewVersion,
  submitVersion,
};
