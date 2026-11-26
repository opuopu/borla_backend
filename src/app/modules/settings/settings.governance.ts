import httpStatus from 'http-status';
import AppError from '../../error/AppError';
import prisma from '../../shared/prisma';
import { Access, accessHelpers } from '../access/access.service';
import { TWO_FACTOR_PERMISSIONS } from '../access/access.constants';
import { registerApprovalExecutor } from '../approvals/approval.registry';
import { approvalServices } from '../approvals/approval.service';
import { APPROVAL_STATUS } from '../approvals/approval.types';
import { runSimulation } from '../pricing/pricing.simulation';
import {
  GOVERNANCE_CLASSES,
  GovernedClass,
  SETTINGS,
  SettingKey,
  governanceOf,
} from './settings.constants';
import { settingsServices } from './settings.service';

// P2-PRC-2 (CD-11, CD-61): governed settings change only through an approval
// request of the class's type. The executor publishes the version once.

type Actor = { userId: string; role: string; ip?: string | null };

export type ProposeInput = {
  value: number | string | boolean;
  reason: string;
  zoneId?: string;
  effectiveFrom?: string;
  idempotencyKey: string;
  simulation?: { days?: number };
};

// Simulation is computed by the server (never taken from the request), and
// only for the keys that change the tariff.
const simulationProposal = (key: SettingKey, value: unknown) => {
  if (key === 'pricing.standardBagPrice') return { standardBagPricePesewas: value as number };
  if (key === 'commission.rateBasisPoints') return { commissionBps: value as number };
  if (key === 'tax.vatBasisPoints') return { vatBps: value as number };
  if (key === 'tax.nhilBasisPoints') return { nhilBps: value as number };
  if (key === 'tax.getFundBasisPoints') return { getFundBps: value as number };
  return null;
};

const propose = async (
  rawKey: string,
  input: ProposeInput,
  actor: Actor,
  access: Access,
  options: { assertTwoFactor?: () => Promise<void> } = {},
) => {
  const { key, zoneId, value, effectiveFrom } = await settingsServices.validatePublish(rawKey, input);
  const cls = governanceOf(key);
  if (cls === 'technical') {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'Technical settings are published directly, not proposed',
    );
  }
  const def = GOVERNANCE_CLASSES[cls];
  if (!access.permissions.has(def.makerPermission)) {
    throw new AppError(httpStatus.FORBIDDEN, 'You cannot prepare this kind of setting');
  }
  // The route lets a user in on any class; the 2FA rule of this key's own
  // maker permission is applied here (CD-65).
  if (TWO_FACTOR_PERMISSIONS.has(def.makerPermission) && options.assertTwoFactor) {
    await options.assertTwoFactor();
  }
  // Zone-scoped staff (for example a Dispatch Officer) propose for their own
  // zones only; a global value needs all-zone access.
  if (cls === 'dispatch') {
    if (zoneId) accessHelpers.assertZoneAccess(access, zoneId);
    else if (access.zoneIds !== null) {
      throw new AppError(httpStatus.FORBIDDEN, 'A global value needs all-zone access');
    }
  }

  let simulation: unknown = null;
  if (input.simulation) {
    const proposal = simulationProposal(key, value);
    if (!proposal || zoneId) {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        'A simulation is only available for the global tariff, commission and tax values',
      );
    }
    simulation = await runSimulation(proposal, input.simulation.days);
  }

  const currentVersion = await settingsServices.latestVersion(key, zoneId);
  const current = await settingsServices.resolveSetting(key, zoneId, effectiveFrom);

  const { request, created } = await approvalServices.createRequest(
    {
      type: def.approvalType,
      payload: {
        key,
        zoneId: zoneId ?? null,
        currentValue: current.value,
        currentVersion,
        proposedValue: value,
        effectiveFrom: effectiveFrom.toISOString(),
        simulation,
      },
      entityType: 'system_setting',
      entityId: key,
      reason: input.reason,
      idempotencyKey: input.idempotencyKey,
    },
    actor,
    access,
  );
  if (!created) {
    const old = request.payload as { key?: string; zoneId?: string | null; proposedValue?: unknown };
    if (
      old.key !== key ||
      (old.zoneId ?? null) !== (zoneId ?? null) ||
      old.proposedValue !== value
    ) {
      throw new AppError(
        httpStatus.CONFLICT,
        'Idempotency key already used for a different proposal',
      );
    }
  }
  return { request, created };
};

type ProposalPayload = {
  key: string;
  zoneId: string | null;
  currentVersion: number;
  proposedValue: number | string | boolean;
  effectiveFrom: string;
};

const executeProposal = async ({
  request,
  actor,
}: {
  request: {
    id: string;
    type: string;
    makerId: string;
    checkerId?: string | null;
    checkerRole?: string | null;
    payload: unknown;
  };
  actor: { userId: string; role: string };
}) => {
  const p = request.payload as ProposalPayload;
  const key = p.key as SettingKey;
  // The key's class must match the request type, so a tariff request cannot
  // carry a money or technical key.
  const cls = Object.prototype.hasOwnProperty.call(SETTINGS, key) ? governanceOf(key) : 'technical';
  if (cls === 'technical' || GOVERNANCE_CLASSES[cls].approvalType !== request.type) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Invalid setting in the request');
  }
  const zoneId = p.zoneId || undefined;

  // Idempotent on the request id: a re-run after a crash returns the row the
  // first run wrote.
  const done = await prisma.systemSetting.findFirst({
    where: { key, zoneKey: zoneId ?? 'global', approvalRequestId: request.id },
    select: { version: true, effectiveFrom: true },
  });
  if (done) return { key, zoneId: zoneId ?? null, version: done.version, effectiveFrom: done.effectiveFrom };

  // The proposal may have waited: a date that is now past means "as soon as
  // approved" (settings are never back-dated).
  const when = new Date(p.effectiveFrom);
  try {
    const row = await settingsServices.publishSetting(
      key,
      {
        value: p.proposedValue,
        zoneId,
        effectiveFrom: when.getTime() > Date.now() ? when.toISOString() : undefined,
        reason: `Approved request ${request.id} (proposed by ${request.makerId})`,
      },
      // The publisher is the approver of record, also when another holder of
      // the checker permission retries the run.
      { userId: request.checkerId ?? actor.userId, role: request.checkerRole ?? actor.role },
      {
        expectedVersion: p.currentVersion,
        approvalRequestId: request.id,
        proposedById: request.makerId,
      },
    );
    return { key, zoneId: zoneId ?? null, version: row.version, effectiveFrom: row.effectiveFrom };
  } catch (e) {
    if ((e as { code?: string })?.code === 'SETTING_VERSION_MOVED') {
      // A parallel run (stale claim) may have published it: then this is done.
      const again = await prisma.systemSetting.findFirst({
        where: { key, zoneKey: zoneId ?? 'global', approvalRequestId: request.id },
        select: { version: true, effectiveFrom: true },
      });
      if (again) {
        return { key, zoneId: zoneId ?? null, version: again.version, effectiveFrom: again.effectiveFrom };
      }
      // Cannot succeed on retry: close the request so it is re-proposed.
      await prisma.approvalRequest.updateMany({
        where: { id: request.id, status: APPROVAL_STATUS.APPROVED },
        data: {
          status: APPROVAL_STATUS.CANCELLED,
          executionClaimedAt: null,
          executionError: 'Setting changed after the proposal; propose it again',
        },
      });
    }
    throw e;
  }
};

(Object.keys(GOVERNANCE_CLASSES) as GovernedClass[]).forEach(cls =>
  registerApprovalExecutor(GOVERNANCE_CLASSES[cls].approvalType, executeProposal),
);

export const settingsGovernance = { propose, executeProposal };
