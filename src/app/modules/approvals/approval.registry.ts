import type { ApprovalType } from './approval.types';

export type ApprovalRequestRow = {
  id: string;
  type: string;
  payload: unknown;
  amountPesewas: number | null;
  currency: string;
  entityType: string | null;
  entityId: string | null;
  makerId: string;
  checkerId: string | null;
};

export type ApprovalExecutorContext = {
  request: ApprovalRequestRow;
  /** The approver who triggered the run. */
  actor: { userId: string; role: string };
};

/**
 * Applies an approved request. Runs at most once per request (claim guard),
 * but a crash can lead to a re-run after the stale-claim window, so the
 * executor MUST be idempotent: use `request.id` as its idempotency key (for
 * example as the ledger entry reference). The return value is stored as JSON.
 * Throwing leaves the request APPROVED with `executionError`; it can be
 * retried with POST /approvals/:id/execute.
 */
export type ApprovalExecutor = (ctx: ApprovalExecutorContext) => Promise<unknown>;

const executors = new Map<string, ApprovalExecutor>();

/** Register once at module load: `registerApprovalExecutor('refund.manual', fn)`. */
export const registerApprovalExecutor = (
  type: ApprovalType,
  fn: ApprovalExecutor,
) => {
  if (executors.has(type)) {
    throw new Error(`Approval executor already registered for ${type}`);
  }
  executors.set(type, fn);
};

export const getApprovalExecutor = (type: string) => executors.get(type);

/** Test helper. */
export const clearApprovalExecutors = () => executors.clear();
