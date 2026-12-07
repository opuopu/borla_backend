import httpStatus from 'http-status';
import AppError from '../../error/AppError';
import prisma from '../../shared/prisma';
import { Access, accessHelpers, accessServices } from '../access/access.service';
import { audit } from '../audit/audit.service';
import { getSetting } from '../settings/settings.service';
import { getApprovalExecutor, registerApprovalExecutor } from './approval.registry';
import {
  APPROVAL_STATUS,
  APPROVAL_TYPES,
  ApprovalType,
  ApprovalTypeDef,
  EXECUTION_CLAIM_STALE_MS,
  isApprovalType,
} from './approval.types';

type Actor = { userId: string; role: string; ip?: string | null };

const typeDef = (type: string): ApprovalTypeDef => {
  if (!isApprovalType(type)) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Unknown approval type');
  }
  return APPROVAL_TYPES[type];
};

type RequestLike = {
  type: string;
  makerId: string;
  amountPesewas: number | null;
  payload: unknown;
};

/** CD-59: the original decider cannot decide (approve or reject) the appeal. */
const assertNotOriginalDecider = (request: RequestLike, access: Access) => {
  const def = typeDef(request.type);
  const payload = (request.payload ?? {}) as Record<string, unknown>;
  if (def.appeal && payload.originalDeciderId === access.userId) {
    throw new AppError(
      httpStatus.FORBIDDEN,
      'The original decider cannot decide the appeal; an independent manager must',
    );
  }
};

/**
 * Dispatch settings (P2-PRC-2): a checker (approving, rejecting or retrying)
 * needs the same zone reach as the maker; a global value needs all-zone access.
 */
export const assertZoneReach = (request: RequestLike, access: Access) => {
  if (request.type !== 'settings.dispatch') return;
  const payload = (request.payload ?? {}) as Record<string, unknown>;
  const zoneId = (payload.zoneId as string | null | undefined) ?? null;
  if (zoneId) accessHelpers.assertZoneAccess(access, zoneId);
  else if (access.zoneIds !== null) {
    throw new AppError(httpStatus.FORBIDDEN, 'A global value needs all-zone access');
  }
};

/**
 * Decides whether `access` may approve `request` (pure, no database).
 * Rules: no self-approval; checker permission for the type; above the
 * threshold (CD-60) or for write-offs (CD-55) the checker is the Founder or a
 * designated deputy; an appeal cannot be decided by the original decider
 * (CD-59). Returns whether the Founder/deputy was required.
 */
export const assertCanApprove = (
  request: RequestLike,
  access: Access,
  thresholdPesewas: number,
  /** On retry: the requirement fixed at approval time (a later threshold change must not move it). */
  storedFounderRequired?: boolean,
): { founderRequired: boolean } => {
  const def = typeDef(request.type);
  if (request.makerId === access.userId) {
    throw new AppError(httpStatus.FORBIDDEN, 'You cannot approve your own request');
  }
  assertNotOriginalDecider(request, access);
  assertZoneReach(request, access);
  // SEC-FIX-4: nobody approves the reset of their own 2FA.
  if (
    request.type === 'admin.2fa_reset' &&
    (request.payload as { userId?: unknown } | null)?.userId === access.userId
  ) {
    throw new AppError(httpStatus.FORBIDDEN, 'You cannot approve the reset of your own 2FA');
  }
  // BO-4: nobody approves an institutional contract version they drafted,
  // edited or submitted, and the two steps need two different approvers.
  const excluded = (request.payload as { excludedCheckerIds?: unknown } | null)?.excludedCheckerIds;
  if (
    request.type.startsWith('institutional.') &&
    Array.isArray(excluded) &&
    excluded.includes(access.userId)
  ) {
    throw new AppError(
      httpStatus.FORBIDDEN,
      'You prepared or already approved this contract version; another approver must decide it',
    );
  }
  const founderRequired =
    storedFounderRequired ??
    (def.founderAlways ||
      (def.thresholdApplies && (request.amountPesewas ?? 0) > thresholdPesewas));
  const holdsChecker = access.permissions.has(def.checkerPermission);
  if (founderRequired) {
    if (!access.isFounder && !access.isFounderDeputy) {
      throw new AppError(
        httpStatus.FORBIDDEN,
        'This amount needs the Founder or a designated deputy',
      );
    }
    // The Founder covers every threshold type; a deputy needs the checker permission.
    const founderCovers = access.isFounder && (def.thresholdApplies || holdsChecker);
    if (!holdsChecker && !founderCovers) {
      throw new AppError(httpStatus.FORBIDDEN, 'You cannot approve this type');
    }
  } else if (!holdsChecker) {
    throw new AppError(httpStatus.FORBIDDEN, 'You cannot approve this type');
  }
  return { founderRequired };
};

const loadThreshold = () => getSetting('approvals.founderThresholdPesewas');

const actorFields = (actor: Actor, access: Access) => ({
  actorId: actor.userId,
  actorRole: actor.role,
  actorProfiles: access.profiles,
  ip: actor.ip,
});

const isUniqueViolation = (e: unknown) => (e as { code?: string })?.code === 'P2002';

export type CreateApprovalInput = {
  type: string;
  payload: Record<string, unknown>;
  amountPesewas?: number;
  entityType?: string;
  entityId?: string;
  reason: string;
  idempotencyKey: string;
};

const createRequest = async (input: CreateApprovalInput, actor: Actor, access: Access) => {
  const def = typeDef(input.type);
  if (!access.permissions.has(def.makerPermission)) {
    throw new AppError(httpStatus.FORBIDDEN, 'You cannot prepare this type');
  }
  if (input.type === 'admin.privileged_profile') {
    const p = input.payload as { userId?: unknown; profiles?: unknown };
    if (typeof p.userId !== 'string' || !Array.isArray(p.profiles)) {
      throw new AppError(httpStatus.BAD_REQUEST, 'payload needs userId and profiles[]');
    }
  }
  if (def.amountRequired && !(Number.isInteger(input.amountPesewas) && input.amountPesewas! > 0)) {
    throw new AppError(httpStatus.BAD_REQUEST, 'amountPesewas (integer, > 0) is required');
  }

  const existing = await prisma.approvalRequest.findUnique({
    where: { makerId_idempotencyKey: { makerId: actor.userId, idempotencyKey: input.idempotencyKey } },
  });
  if (existing) {
    if (existing.type !== input.type) {
      throw new AppError(httpStatus.CONFLICT, 'Idempotency key already used for another request');
    }
    return { request: existing, created: false };
  }

  try {
    const request = await prisma.approvalRequest.create({
      data: {
        type: input.type,
        payload: input.payload as never,
        amountPesewas: input.amountPesewas ?? null,
        currency: 'GHS',
        entityType: input.entityType ?? null,
        entityId: input.entityId ?? null,
        makerId: actor.userId,
        makerRole: actor.role,
        makerReason: input.reason,
        idempotencyKey: input.idempotencyKey,
        status: APPROVAL_STATUS.PENDING,
      },
    });
    await audit.record({
      ...actorFields(actor, access),
      action: 'approval.created',
      entityType: 'approval_request',
      entityId: request.id,
      after: { type: request.type, amountPesewas: request.amountPesewas, entityType: request.entityType, entityId: request.entityId },
      reason: input.reason,
    });
    return { request, created: true };
  } catch (e) {
    if (isUniqueViolation(e)) {
      const again = await prisma.approvalRequest.findUnique({
        where: { makerId_idempotencyKey: { makerId: actor.userId, idempotencyKey: input.idempotencyKey } },
      });
      if (again) return { request: again, created: false };
    }
    throw e;
  }
};

const findOrThrow = async (id: string) => {
  const request = await prisma.approvalRequest.findUnique({ where: { id } });
  if (!request) throw new AppError(httpStatus.NOT_FOUND, 'Approval request not found');
  return request;
};

const visibleTypes = (access: Access): string[] =>
  (Object.keys(APPROVAL_TYPES) as ApprovalType[]).filter(k => {
    const d = APPROVAL_TYPES[k];
    const resource = d.checkerPermission.split(':')[0];
    return (
      access.permissions.has(d.makerPermission) ||
      access.permissions.has(d.checkerPermission) ||
      access.permissions.has(`${resource}:view`)
    );
  });

const listRequests = async (
  q: { status?: string; type?: string; mine?: boolean; entityType?: string; entityId?: string; page?: number; limit?: number },
  access: Access,
) => {
  const page = q.page && q.page > 0 ? q.page : 1;
  const limit = Math.min(q.limit && q.limit > 0 ? q.limit : 20, 100);
  const visible = visibleTypes(access);
  const where = {
    type: q.type ? { in: visible.filter(t => t === q.type) } : { in: visible },
    ...(q.status ? { status: q.status } : {}),
    ...(q.mine ? { makerId: access.userId } : {}),
    ...(q.entityType ? { entityType: q.entityType } : {}),
    ...(q.entityId ? { entityId: q.entityId } : {}),
  };
  const [total, data] = await Promise.all([
    prisma.approvalRequest.count({ where }),
    prisma.approvalRequest.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * limit,
      take: limit,
    }),
  ]);
  return { data, meta: { page, limit, total, totalPage: Math.max(Math.ceil(total / limit), 1) } };
};

const getRequest = async (id: string, access: Access) => {
  const request = await findOrThrow(id);
  if (!visibleTypes(access).includes(request.type)) {
    throw new AppError(httpStatus.FORBIDDEN, 'You cannot see this request');
  }
  return request;
};

/** Approve (then execute) or reject a PENDING request. */
const decide = async (
  id: string,
  decision: 'approve' | 'reject',
  reason: string | undefined,
  actor: Actor,
  access: Access,
) => {
  const request = await findOrThrow(id);
  const def = typeDef(request.type);
  if (request.status !== APPROVAL_STATUS.PENDING) {
    throw new AppError(httpStatus.CONFLICT, `Request is already ${request.status}`);
  }

  let founderRequired = false;
  if (decision === 'approve') {
    founderRequired = assertCanApprove(request, access, await loadThreshold()).founderRequired;
  } else {
    if (request.makerId === access.userId) {
      throw new AppError(httpStatus.FORBIDDEN, 'Use cancel for your own request');
    }
    if (!access.permissions.has(def.checkerPermission)) {
      throw new AppError(httpStatus.FORBIDDEN, 'You cannot decide this type');
    }
    assertNotOriginalDecider(request, access);
    assertZoneReach(request, access);
    if (!reason) throw new AppError(httpStatus.BAD_REQUEST, 'A reason is required to reject');
  }

  // Conditional update: only one decision can win.
  const claimed = await prisma.approvalRequest.updateMany({
    where: { id, status: APPROVAL_STATUS.PENDING },
    data: {
      status: decision === 'approve' ? APPROVAL_STATUS.APPROVED : APPROVAL_STATUS.REJECTED,
      checkerId: actor.userId,
      checkerRole: actor.role,
      decisionReason: reason ?? null,
      decidedAt: new Date(),
      founderRequired,
    },
  });
  if (claimed.count === 0) {
    throw new AppError(httpStatus.CONFLICT, 'Request was decided at the same time');
  }
  await audit.record({
    ...actorFields(actor, access),
    action: decision === 'approve' ? 'approval.approved' : 'approval.rejected',
    entityType: 'approval_request',
    entityId: id,
    before: { status: APPROVAL_STATUS.PENDING },
    after: { status: decision === 'approve' ? 'APPROVED' : 'REJECTED', type: request.type, makerId: request.makerId, amountPesewas: request.amountPesewas, founderRequired },
    reason,
  });

  return decision === 'approve' ? executeRequest(id, actor, access) : findOrThrow(id);
};

const cancelRequest = async (id: string, reason: string | undefined, actor: Actor, access: Access) => {
  const request = await findOrThrow(id);
  if (request.makerId !== actor.userId) {
    throw new AppError(httpStatus.FORBIDDEN, 'Only the maker can cancel');
  }
  const res = await prisma.approvalRequest.updateMany({
    where: { id, status: APPROVAL_STATUS.PENDING },
    data: { status: APPROVAL_STATUS.CANCELLED, decisionReason: reason ?? null, decidedAt: new Date() },
  });
  if (res.count === 0) {
    throw new AppError(httpStatus.CONFLICT, 'Only a pending request can be cancelled');
  }
  await audit.record({
    ...actorFields(actor, access),
    action: 'approval.cancelled',
    entityType: 'approval_request',
    entityId: id,
    before: { status: APPROVAL_STATUS.PENDING },
    after: { status: APPROVAL_STATUS.CANCELLED },
    reason,
  });
  return findOrThrow(id);
};

/**
 * Runs the registered executor for an APPROVED request at most once: the
 * claim is a conditional update on executionClaimedAt, so concurrent calls
 * (or a retry after success) do nothing. A failed run releases the claim and
 * records executionError; the request stays APPROVED and can be retried.
 */
const executeRequest = async (id: string, actor: Actor, access: Access) => {
  const request = await findOrThrow(id);
  if (request.status === APPROVAL_STATUS.EXECUTED) return request;
  if (request.status !== APPROVAL_STATUS.APPROVED) {
    throw new AppError(httpStatus.CONFLICT, 'Only an approved request can be executed');
  }
  const executor = getApprovalExecutor(request.type);
  if (!executor) {
    await prisma.approvalRequest.updateMany({
      where: { id, status: APPROVAL_STATUS.APPROVED },
      data: { executionError: 'No executor registered for this type' },
    });
    return findOrThrow(id);
  }

  const stale = new Date(Date.now() - EXECUTION_CLAIM_STALE_MS);
  const claim = await prisma.approvalRequest.updateMany({
    where: {
      id,
      status: APPROVAL_STATUS.APPROVED,
      OR: [{ executionClaimedAt: null }, { executionClaimedAt: { isSet: false } }, { executionClaimedAt: { lt: stale } }],
    },
    data: { executionClaimedAt: new Date() },
  });
  if (claim.count === 0) return findOrThrow(id); // running elsewhere or already done

  try {
    const result = await executor({
      request: request as never,
      actor: { userId: actor.userId, role: actor.role },
    });
    await prisma.approvalRequest.updateMany({
      where: { id, status: APPROVAL_STATUS.APPROVED },
      data: {
        status: APPROVAL_STATUS.EXECUTED,
        executedAt: new Date(),
        executionResult: (result ?? null) as never,
        executionError: null,
      },
    });
    await audit.record({
      ...actorFields(actor, access),
      action: 'approval.executed',
      entityType: 'approval_request',
      entityId: id,
      after: { status: 'EXECUTED', type: request.type },
    });
  } catch (e) {
    const message = (e instanceof Error ? e.message : 'Execution failed').slice(0, 500);
    await prisma.approvalRequest.updateMany({
      where: { id, status: APPROVAL_STATUS.APPROVED },
      data: { executionClaimedAt: null, executionError: message },
    });
    await audit.record({
      ...actorFields(actor, access),
      action: 'approval.execution_failed',
      entityType: 'approval_request',
      entityId: id,
      after: { type: request.type, error: message },
    });
  }
  return findOrThrow(id);
};

const retryExecution = async (id: string, actor: Actor, access: Access) => {
  const request = await findOrThrow(id);
  if (!access.permissions.has(typeDef(request.type).checkerPermission)) {
    throw new AppError(httpStatus.FORBIDDEN, 'You cannot execute this type');
  }
  // Same eligibility as an approver: not the maker, Founder-required amounts,
  // zone reach, appeal decider.
  assertCanApprove(request, access, await loadThreshold(), request.founderRequired);
  return executeRequest(id, actor, access);
};

const listTypes = (access: Access) =>
  (Object.keys(APPROVAL_TYPES) as ApprovalType[]).map(key => ({
    key,
    ...APPROVAL_TYPES[key],
    canPrepare: access.permissions.has(APPROVAL_TYPES[key].makerPermission),
    canApprove: access.permissions.has(APPROVAL_TYPES[key].checkerPermission),
  }));

export const approvalServices = {
  createRequest,
  listRequests,
  getRequest,
  decide,
  cancelRequest,
  executeRequest,
  retryExecution,
  listTypes,
};

// Built-in executor: granting/removing a privileged profile (CD-61, matrix
// "Grant FND, FAP or SYS profiles"). Idempotent: it sets the profile list.
registerApprovalExecutor('admin.privileged_profile', async ({ request, actor }) => {
  const p = request.payload as {
    userId: string;
    profiles: string[];
    zoneIds?: string[];
    allZones?: boolean;
  };
  await accessServices.assignProfiles(
    p.userId,
    { profiles: p.profiles, zoneIds: p.zoneIds, allZones: p.allZones, reason: `approval ${request.id}` },
    actor,
    null,
    true,
  );
  return { userId: p.userId, profiles: p.profiles };
});
