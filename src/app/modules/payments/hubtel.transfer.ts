// P1-MON-HUB2 (CD-117): Collection -> Disbursement transfer between Borla's
// own Hubtel accounts. Source: developers.hubtel.com, Balance Query &
// Transfers (read 2026-12-01).
//
// - Started only by an approved `provider.transfer` request (maker-checker,
//   no self-approval) or, when `payout.autoTopUp` is on (default off,
//   PROVISIONAL), by the payout sweep up to the daily cap.
// - The ClientReference is a hash of the approval id (or of the hour for an
//   automatic one) and is the id of the `provider_transfers` row, written
//   BEFORE the call: one approval can never send twice, and a timeout or a
//   duplicate answer is never followed by a new reference.
// - Completed only by Hubtel's transfer status check; the callback is not
//   trusted, it only triggers that check.
// - No ledger posting: the ledger has one account for the money Hubtel holds
//   (`PROVIDER_COLLECTION`), and this moves money inside it. Audit rows only.
import axios from 'axios';
import crypto from 'crypto';
import httpStatus from 'http-status';
import config from '../../config';
import AppError from '../../error/AppError';
import prisma from '../../shared/prisma';
import { hubtelDescription, hubtelReference, hubtelUrl, pick } from '../../utils/hubtel';
import { ghsToPesewas, pesewasToGhs } from '../../utils/money';
import { describeError, summariseProviderPayload } from '../../utils/safeLog';
import type { ApprovalExecutor } from '../approvals/approval.registry';
import { audit } from '../audit/audit.service';
import { collectionConfigured, disbursementConfigured, fetchCollectionBalance, hubtelSetting, isCount } from './hubtel.balance';
import { alertPayoutException } from './hubtel.sendMoney';

export const HUBTEL_TRANSFER_TIMEOUT_MS = 30_000;
const UNCONFIRMED_ALERT_MS = 30 * 60_000;
export const TRANSFER_STATUS = { pending: 'pending', success: 'success', failed: 'failed' } as const;

const authHeader = () =>
  `Basic ${Buffer.from(`${config.HUBTEL_API_ID}:${config.HUBTEL_API_KEY}`).toString('base64')}`;

export const transferConfigured = () => collectionConfigured() && disbursementConfigured();

/** One fixed reference per key (approval id, or hour of an automatic top-up). */
export const transferReference = (key: string) =>
  hubtelReference(
    'TRF',
    crypto.createHash('sha256').update(`provider-transfer:${key}`).digest('hex').slice(0, 32),
    'payout',
  );
export const isTransferReference = (ref: unknown): ref is string =>
  typeof ref === 'string' && /^TRF[0-9a-f]{32}$/.test(ref);

export type TransferOutcome = 'accepted' | 'duplicate' | 'rejected' | 'unknown';

export const classifyTransferResponse = (status: number | undefined, body: unknown): TransferOutcome => {
  const code = String(pick(body, 'ResponseCode') ?? '').trim();
  let text = '';
  try {
    text = typeof body === 'string' ? body : JSON.stringify(body ?? '');
  } catch {
    text = '';
  }
  if (code === '4000' && /already exists/i.test(text)) return 'duplicate';
  if (code === '4000') return 'rejected';
  if (status === undefined) return 'unknown';
  if (status >= 200 && status < 300) return code === '0000' || code === '0001' ? 'accepted' : 'unknown';
  if (status >= 500 || status === 408 || status === 409 || status === 429) return 'unknown';
  if (status >= 400) return 'rejected';
  return 'unknown';
};

const postTransfer = async (clientReference: string, amountPesewas: number, description: string) => {
  const url = hubtelUrl('trnf', `api/inter-transfers/${config.HUBTEL_POS_ID}`);
  const payload = {
    Description: description,
    Amount: pesewasToGhs(amountPesewas), // Hubtel takes GHS, 2 decimals
    ClientReference: clientReference,
    DestinationAccountNumber: String(config.HUBTEL_PREPAID_ID),
    PrimaryCallbackUrl: `${config.server_url}/api/v1/payments/transfer-callback`,
  };
  try {
    const response = await axios.post(url, payload, {
      headers: { 'Content-Type': 'application/json', Authorization: authHeader() },
      timeout: HUBTEL_TRANSFER_TIMEOUT_MS,
    });
    console.log('Transfer response:', summariseProviderPayload(response?.data));
    return {
      outcome: classifyTransferResponse(response?.status ?? 200, response?.data),
      code: String(pick(response?.data, 'ResponseCode') ?? response?.status ?? ''),
    };
  } catch (error) {
    console.error('Transfer error:', describeError(error));
    const res = (error as { response?: { status?: number; data?: unknown } })?.response;
    return {
      outcome: classifyTransferResponse(res?.status, res?.data),
      code: String(pick(res?.data, 'ResponseCode') ?? res?.status ?? 'network'),
    };
  }
};

export type TransferStatus = {
  /** `success`, `failed`, or '' when Hubtel gave no usable record of OUR reference. */
  status: string;
  amountPesewas?: number | null;
  hubtelId?: string;
  failureReason?: string;
};

/**
 * Transfer status check (`data.status` = success | failed). An answer that
 * names another reference or has no data comes back with an empty status.
 * HTTP 404 = no usable record (empty status); other errors throw.
 */
export const fetchTransferStatus = async (clientReference: string): Promise<TransferStatus> => {
  const url = hubtelUrl(
    'trnf',
    `api/inter-transfers/status/${config.HUBTEL_POS_ID}?clientReference=${encodeURIComponent(clientReference)}`,
  );
  let body: unknown;
  try {
    body = (await axios.get(url, { headers: { Authorization: authHeader() }, timeout: HUBTEL_TRANSFER_TIMEOUT_MS }))?.data;
  } catch (error) {
    if ((error as { response?: { status?: number } })?.response?.status === 404) return { status: '' };
    throw error;
  }
  console.log('Transfer status:', summariseProviderPayload(body));
  const raw = pick(body, 'Data');
  const data = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : undefined;
  if (!data) return { status: '' };
  if (pick(data, 'ClientReference') !== clientReference) {
    console.error('ALERT HUBTEL_TRANSFER_STATUS_REFERENCE_MISMATCH', { clientReference });
    return { status: '' };
  }
  const amountRaw = pick(data, 'TransferAmount', 'Amount');
  let amountPesewas: number | null | undefined;
  if (amountRaw === undefined) amountPesewas = undefined;
  else {
    try {
      amountPesewas = ghsToPesewas(amountRaw as number | string);
    } catch {
      amountPesewas = null;
    }
  }
  const id = pick(data, 'Id');
  const reason = pick(data, 'FailureReason');
  return {
    status: String(pick(data, 'Status') ?? '').trim().toLowerCase(),
    amountPesewas,
    hubtelId: typeof id === 'string' || typeof id === 'number' ? String(id) : undefined,
    failureReason: typeof reason === 'string' ? reason.slice(0, 300) : undefined,
  };
};

type StartInput = {
  /** Idempotency key: `approval:<id>` or `auto:<hour>`. */
  key: string;
  amountPesewas: number;
  source: 'manual' | 'auto';
  approvalRequestId?: string | null;
  makerId?: string | null;
  checkerId?: string | null;
  actorRole?: string | null;
};

/**
 * Sends one transfer for `key`, at most once. A second call with the same key
 * never posts again: it re-reads the status of the first one.
 */
export const startProviderTransfer = async (p: StartInput) => {
  if (!Number.isSafeInteger(p.amountPesewas) || p.amountPesewas <= 0) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Transfer amount must be positive integer pesewas');
  }
  if (!transferConfigured()) {
    throw new AppError(httpStatus.CONFLICT, 'Hubtel collection and disbursement accounts are not configured', '', 'HUBTEL_NOT_CONFIGURED');
  }
  const id = transferReference(p.key);
  const again = async () => {
    await confirmProviderTransfers(id);
    const row = await prisma.providerTransfer.findUnique({ where: { id } });
    return { clientReference: id, status: row?.status ?? TRANSFER_STATUS.pending, amountPesewas: row?.amountPesewas ?? p.amountPesewas, repeated: true };
  };
  if (await prisma.providerTransfer.findUnique({ where: { id } })) return again();
  try {
    await prisma.providerTransfer.create({
      data: {
        id,
        amountPesewas: p.amountPesewas,
        status: TRANSFER_STATUS.pending,
        source: p.source,
        approvalRequestId: p.approvalRequestId ?? undefined,
        makerId: p.makerId ?? undefined,
        checkerId: p.checkerId ?? undefined,
        sentAt: new Date(),
      },
    });
  } catch (error) {
    if ((error as { code?: string })?.code === 'P2002') return again();
    throw error;
  }
  const auditRow = (action: string, after: Record<string, unknown>) =>
    audit
      .record({
        actorId: p.checkerId ?? null,
        actorRole: p.actorRole ?? (p.source === 'auto' ? 'system' : null),
        action,
        entityType: 'provider_transfer',
        entityId: id,
        after: { amountPesewas: p.amountPesewas, source: p.source, approvalId: p.approvalRequestId ?? null, makerId: p.makerId ?? null, ...after },
      })
      .catch(error => console.error('Transfer audit write failed:', describeError(error)));
  await auditRow('provider.transfer.requested', {});
  const sent = await postTransfer(id, p.amountPesewas, hubtelDescription('Borla Borla collection to disbursement'));
  if (sent.outcome === 'rejected') {
    // A clear refusal: nothing moved. A new transfer needs a new approval.
    const failed = await prisma.providerTransfer.updateMany({
      where: { id, status: TRANSFER_STATUS.pending },
      data: { status: TRANSFER_STATUS.failed, failureReason: `Hubtel refused the transfer (${sent.code})`, completedAt: new Date() },
    });
    if (failed.count === 1) await auditRow('provider.transfer.failed', { code: sent.code });
    return { clientReference: id, status: TRANSFER_STATUS.failed, amountPesewas: p.amountPesewas, repeated: false };
  }
  // accepted / duplicate / unknown: pending until the status check decides.
  return { clientReference: id, status: TRANSFER_STATUS.pending, amountPesewas: p.amountPesewas, repeated: false };
};

/** Completes pending transfers from Hubtel's status check (sweep, callback). */
export const confirmProviderTransfers = async (clientReference?: string) => {
  if (!transferConfigured()) return { completed: 0, failed: 0 };
  const now = new Date();
  const open = await prisma.providerTransfer.findMany({
    where: { status: TRANSFER_STATUS.pending, ...(clientReference ? { id: clientReference } : {}) },
    orderBy: { lastCheckedAt: 'asc' },
    take: 10,
  });
  const result = { completed: 0, failed: 0 };
  for (const t of open) {
    await prisma.providerTransfer.updateMany({ where: { id: t.id }, data: { lastCheckedAt: now } });
    let checked: TransferStatus;
    try {
      checked = await fetchTransferStatus(t.id);
    } catch (error) {
      console.error('Transfer status check failed:', describeError(error));
      continue;
    }
    const final = checked.status === 'success' || checked.status === 'failed';
    if (checked.status === 'success' && checked.amountPesewas !== undefined && checked.amountPesewas !== t.amountPesewas) {
      await alertPayoutException('HUBTEL_TRANSFER_AMOUNT_MISMATCH', `transfer-amount:${t.id}`, {
        title: 'Hubtel transfer amount does not match',
        message: 'Hubtel reports a transfer whose amount is not the approved amount. It was not completed here; check the Hubtel statement.',
        data: { clientReference: t.id, expectedPesewas: t.amountPesewas, providerPesewas: checked.amountPesewas ?? null },
      });
      continue;
    }
    if (!final) {
      if (now.getTime() - new Date(t.sentAt ?? t.createdAt ?? now).getTime() > UNCONFIRMED_ALERT_MS) {
        await alertPayoutException('HUBTEL_TRANSFER_UNCONFIRMED', `transfer-unconfirmed:${t.id}`, {
          title: 'A Hubtel transfer has no final status',
          message: 'A Collection to Disbursement transfer has no final Hubtel status. It is never sent again; check the Hubtel statement.',
          data: { clientReference: t.id, amountPesewas: t.amountPesewas },
        });
      }
      continue;
    }
    const moved = await prisma.providerTransfer.updateMany({
      where: { id: t.id, status: TRANSFER_STATUS.pending },
      data: {
        status: checked.status,
        completedAt: new Date(),
        ...(checked.hubtelId ? { hubtelId: checked.hubtelId } : {}),
        ...(checked.status === 'failed' ? { failureReason: checked.failureReason ?? 'Hubtel reported the transfer failed' } : {}),
      },
    });
    if (moved.count !== 1) continue;
    if (checked.status === 'success') result.completed++;
    else result.failed++;
    await audit
      .record({
        actorId: null,
        actorRole: 'system',
        action: checked.status === 'success' ? 'provider.transfer.completed' : 'provider.transfer.failed',
        entityType: 'provider_transfer',
        entityId: t.id,
        after: { amountPesewas: t.amountPesewas, source: t.source, approvalId: t.approvalRequestId ?? null },
      })
      .catch(error => console.error('Transfer audit write failed:', describeError(error)));
  }

  // Review fix: a transfer marked failed is re-read for `payout.failedRecheckDays`
  // days, like a failed payout: Hubtel can carry it out after a failure report.
  // Only a confirmed success with the approved amount changes it (failed ->
  // success, audit row, Founder alert; no ledger posting, as for any transfer).
  const days = await hubtelSetting('payout.failedRecheckDays', isCount, 3);
  const lateFailed =
    days > 0
      ? await prisma.providerTransfer.findMany({
          where: {
            status: TRANSFER_STATUS.failed,
            completedAt: { gte: new Date(now.getTime() - days * 86_400_000) },
            ...(clientReference ? { id: clientReference } : {}),
          },
          orderBy: { lastCheckedAt: 'asc' },
          take: 5,
        })
      : [];
  for (const t of lateFailed) {
    await prisma.providerTransfer.updateMany({ where: { id: t.id }, data: { lastCheckedAt: now } });
    let checked: TransferStatus;
    try {
      checked = await fetchTransferStatus(t.id);
    } catch (error) {
      console.error('Failed transfer re-check failed:', describeError(error));
      continue;
    }
    if (checked.status !== 'success') continue;
    if (checked.amountPesewas !== undefined && checked.amountPesewas !== t.amountPesewas) {
      await alertPayoutException('HUBTEL_TRANSFER_AMOUNT_MISMATCH', `transfer-amount:${t.id}`, {
        title: 'Hubtel transfer amount does not match',
        message: 'Hubtel reports a transfer whose amount is not the approved amount. It was not completed here; check the Hubtel statement.',
        data: { clientReference: t.id, expectedPesewas: t.amountPesewas, providerPesewas: checked.amountPesewas ?? null },
      });
      continue;
    }
    const moved = await prisma.providerTransfer.updateMany({
      where: { id: t.id, status: TRANSFER_STATUS.failed },
      data: {
        status: TRANSFER_STATUS.success,
        completedAt: new Date(),
        ...(checked.hubtelId ? { hubtelId: checked.hubtelId } : {}),
      },
    });
    if (moved.count !== 1) continue;
    result.completed++;
    await audit
      .record({
        actorId: null,
        actorRole: 'system',
        action: 'provider.transfer.completed',
        entityType: 'provider_transfer',
        entityId: t.id,
        after: { amountPesewas: t.amountPesewas, source: t.source, approvalId: t.approvalRequestId ?? null, afterFailed: true },
      })
      .catch(error => console.error('Transfer audit write failed:', describeError(error)));
    await alertPayoutException('HUBTEL_TRANSFER_SUCCESS_AFTER_FAILED', `transfer-late:${t.id}`, {
      title: 'A failed Hubtel transfer went through',
      message:
        'A Collection to Disbursement transfer that was marked failed is now shown as successful by Hubtel. Check that no second transfer was started for the same need.',
      data: { clientReference: t.id, amountPesewas: t.amountPesewas },
    });
  }
  return result;
};

/**
 * Executor of an approved `provider.transfer` request. Idempotent on the
 * request id (the reference is a hash of it). amountPesewas = the transfer.
 */
export const executeProviderTransfer: ApprovalExecutor = async ({ request, actor }) => {
  // Also enforced by the approval service; kept here because this moves money.
  if (request.makerId === actor.userId) {
    throw new AppError(httpStatus.FORBIDDEN, 'The maker cannot approve the transfer');
  }
  const amountPesewas = request.amountPesewas;
  if (typeof amountPesewas !== 'number' || !Number.isSafeInteger(amountPesewas) || amountPesewas <= 0) {
    throw new AppError(httpStatus.BAD_REQUEST, 'amountPesewas missing');
  }
  const id = transferReference(`approval:${request.id}`);
  if (!(await prisma.providerTransfer.findUnique({ where: { id } })) && transferConfigured()) {
    // First run only: do not send what the Collection account cannot cover.
    // An unreadable balance does not stop the transfer (Hubtel decides).
    let balance: number | null = null;
    try {
      balance = await fetchCollectionBalance();
    } catch (error) {
      console.error('Collection balance could not be read before the transfer:', describeError(error));
    }
    if (balance !== null && balance < amountPesewas) {
      throw new AppError(
        httpStatus.CONFLICT,
        'The Hubtel Collection balance does not cover this transfer; nothing was sent',
        '',
        'COLLECTION_BALANCE_LOW',
      );
    }
  }
  return startProviderTransfer({
    key: `approval:${request.id}`,
    amountPesewas,
    source: 'manual',
    approvalRequestId: request.id,
    makerId: request.makerId,
    checkerId: actor.userId,
    actorRole: actor.role,
  });
};

/**
 * PROVISIONAL (`payout.autoTopUp`, default off): when queued payouts do not
 * fit the Disbursement balance, move the shortfall from Collection, at most
 * one automatic transfer per hour and `payout.autoTopUp.dailyCapPesewas` per
 * day. Recorded and audited like a manual transfer (source `auto`).
 */
export const maybeAutoTopUp = async (shortfallPesewas: number, now: Date = new Date()) => {
  if (shortfallPesewas <= 0 || !transferConfigured()) return { started: false, reason: 'not_needed' };
  if ((await hubtelSetting('payout.autoTopUp', (v): v is boolean => typeof v === 'boolean', false)) !== true) {
    return { started: false, reason: 'off' };
  }
  const cap = await hubtelSetting('payout.autoTopUp.dailyCapPesewas', isCount, 0);
  if (cap <= 0) return { started: false, reason: 'no_cap' };
  if (await prisma.providerTransfer.findFirst({ where: { status: TRANSFER_STATUS.pending } })) {
    return { started: false, reason: 'transfer_pending' };
  }
  const dayStart = new Date(`${now.toISOString().slice(0, 10)}T00:00:00.000Z`);
  const today = await prisma.providerTransfer.findMany({
    where: { source: 'auto', status: { in: [TRANSFER_STATUS.pending, TRANSFER_STATUS.success] }, createdAt: { gte: dayStart } },
    select: { amountPesewas: true },
  });
  const used = today.reduce((sum, t) => sum + t.amountPesewas, 0);
  const amountPesewas = Math.min(shortfallPesewas, cap - used);
  if (amountPesewas < 100) return { started: false, reason: 'cap_reached' };
  let collection: number;
  try {
    collection = await fetchCollectionBalance();
  } catch (error) {
    console.error('Auto top-up skipped, collection balance unreadable:', describeError(error));
    return { started: false, reason: 'balance_unreadable' };
  }
  if (collection < amountPesewas) return { started: false, reason: 'collection_low' };
  const started = await startProviderTransfer({ key: `auto:${now.toISOString().slice(0, 13)}`, amountPesewas, source: 'auto' });
  // Only a transfer started now is announced (a repeat only re-read the first).
  if (started.repeated) return { started: false, reason: 'started', clientReference: started.clientReference, amountPesewas };
  await alertPayoutException('HUBTEL_AUTO_TOP_UP', `auto-top-up:${started.clientReference}`, {
    title: 'Automatic Hubtel top-up started',
    message: 'Queued payouts did not fit the Disbursement balance, so a Collection to Disbursement transfer was started automatically.',
    data: { clientReference: started.clientReference, amountPesewas },
  });
  return { started: true, reason: 'started', clientReference: started.clientReference, amountPesewas };
};

export const listProviderTransfers = (limit = 50) =>
  prisma.providerTransfer.findMany({ orderBy: { createdAt: 'desc' }, take: Math.min(Math.max(limit, 1), 200) });
