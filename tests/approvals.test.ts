// P1-FND-3: maker-checker guards: no self-approval, Founder threshold (CD-60),
// appeal decider (CD-59), execute at most once.

jest.mock('@app/shared/prisma', () => ({
  __esModule: true,
  default: {
    approvalRequest: {
      findUnique: jest.fn(),
      updateMany: jest.fn(),
      create: jest.fn(),
    },
    auditLog: { create: jest.fn() },
  },
}));
jest.mock('@app/modules/settings/settings.service', () => ({
  getSetting: jest.fn().mockResolvedValue(50000),
}));

import prisma from '@app/shared/prisma';
import { accessServices } from '@app/modules/access/access.service';
import {
  approvalServices,
  assertCanApprove,
} from '@app/modules/approvals/approval.service';
import {
  clearApprovalExecutors,
  registerApprovalExecutor,
} from '@app/modules/approvals/approval.registry';

const db = prisma as unknown as {
  approvalRequest: Record<'findUnique' | 'updateMany' | 'create', jest.Mock>;
  auditLog: { create: jest.Mock };
};

const MAKER = '64b7f0c2a1b2c3d4e5f60001';
const CHECKER = '64b7f0c2a1b2c3d4e5f60002';
const staff = (id: string, profiles: string[], deputy = false) =>
  accessServices.buildAccess(
    { id, role: 'sub_admin' },
    { profiles, zoneIds: [], allZones: true, isFounderDeputy: deputy },
  );

const refund = (amountPesewas: number, makerId = MAKER) => ({
  type: 'refund.manual',
  makerId,
  amountPesewas,
  payload: {},
});

describe('assertCanApprove', () => {
  it('blocks self-approval even for a Finance Approver', () => {
    expect(() => assertCanApprove(refund(1000), staff(MAKER, ['FAP']), 50000)).toThrow(
      /own request/,
    );
  });

  it('lets a Finance Approver approve at or below GHS 500', () => {
    expect(assertCanApprove(refund(50000), staff(CHECKER, ['FAP']), 50000)).toEqual({
      founderRequired: false,
    });
  });

  it('needs the Founder or a deputy above the threshold', () => {
    expect(() => assertCanApprove(refund(50001), staff(CHECKER, ['FAP']), 50000)).toThrow(
      /Founder/,
    );
    expect(
      assertCanApprove(refund(50001), staff(CHECKER, ['FAP'], true), 50000),
    ).toEqual({ founderRequired: true });
    expect(assertCanApprove(refund(50001), staff(CHECKER, ['FND']), 50000)).toEqual({
      founderRequired: true,
    });
  });

  it('does not let the Founder approve a small refund (approve only above threshold)', () => {
    expect(() => assertCanApprove(refund(1000), staff(CHECKER, ['FND']), 50000)).toThrow(
      /cannot approve/,
    );
  });

  it('refuses a checker without the type permission', () => {
    expect(() => assertCanApprove(refund(1000), staff(CHECKER, ['CSA']), 50000)).toThrow(
      /cannot approve/,
    );
  });

  it('keeps the original decider away from the appeal', () => {
    const appeal = {
      type: 'risk.appeal',
      makerId: MAKER,
      amountPesewas: null,
      payload: { originalDeciderId: CHECKER },
    };
    expect(() => assertCanApprove(appeal, staff(CHECKER, ['OPM']), 50000)).toThrow(
      /independent manager/,
    );
    const other = '64b7f0c2a1b2c3d4e5f60003';
    expect(assertCanApprove(appeal, staff(other, ['OPM']), 50000)).toEqual({
      founderRequired: false,
    });
  });
});

describe('decide and execute once', () => {
  const pending = {
    id: '64b7f0c2a1b2c3d4e5f6000a',
    type: 'refund.manual',
    makerId: MAKER,
    amountPesewas: 1000,
    payload: {},
    status: 'PENDING',
  };
  const executor = jest.fn();

  beforeEach(() => {
    clearApprovalExecutors();
    executor.mockReset().mockResolvedValue({ ok: true });
    registerApprovalExecutor('refund.manual', executor);
  });

  const actor = { userId: CHECKER, role: 'sub_admin' };

  it('runs the executor once: a second claim finds nothing to run', async () => {
    db.approvalRequest.findUnique
      .mockResolvedValueOnce(pending) // decide: load
      .mockResolvedValueOnce({ ...pending, status: 'APPROVED' }) // execute: load
      .mockResolvedValue({ ...pending, status: 'EXECUTED' });
    db.approvalRequest.updateMany
      .mockResolvedValueOnce({ count: 1 }) // decision PENDING -> APPROVED
      .mockResolvedValueOnce({ count: 1 }) // execution claim
      .mockResolvedValueOnce({ count: 1 }); // mark EXECUTED
    await approvalServices.decide(pending.id, 'approve', undefined, actor, staff(CHECKER, ['FAP']));
    expect(executor).toHaveBeenCalledTimes(1);

    // Concurrent or repeated call: status APPROVED but the claim is taken.
    db.approvalRequest.findUnique.mockResolvedValue({ ...pending, status: 'APPROVED' });
    db.approvalRequest.updateMany.mockResolvedValue({ count: 0 });
    await approvalServices.executeRequest(pending.id, actor, staff(CHECKER, ['FAP']));
    expect(executor).toHaveBeenCalledTimes(1);
  });

  it('fails the second of two simultaneous decisions', async () => {
    db.approvalRequest.findUnique.mockResolvedValue(pending);
    db.approvalRequest.updateMany.mockResolvedValue({ count: 0 });
    await expect(
      approvalServices.decide(pending.id, 'approve', undefined, actor, staff(CHECKER, ['FAP'])),
    ).rejects.toThrow(/same time/);
    expect(executor).not.toHaveBeenCalled();
  });

  it('keeps the request APPROVED and retryable when the executor throws', async () => {
    executor.mockRejectedValue(new Error('ledger down'));
    db.approvalRequest.findUnique.mockResolvedValue({ ...pending, status: 'APPROVED' });
    db.approvalRequest.updateMany.mockResolvedValue({ count: 1 });
    await approvalServices.executeRequest(pending.id, actor, staff(CHECKER, ['FAP']));
    const release = db.approvalRequest.updateMany.mock.calls.at(-1)![0];
    expect(release.data).toMatchObject({ executionClaimedAt: null, executionError: 'ledger down' });
    expect(release.data.status).toBeUndefined();
  });
});
