// P1-MON-2: append-only double-entry ledger in integer pesewas.
//
// - postJournal() writes one balanced journal (debits = credits) and its
//   entries, and moves the cached account balances, inside the caller's DB
//   transaction. The journal id is the idempotency key: a second post with the
//   same id changes nothing and returns { created: false }.
// - Balances that must not go negative are guarded with a conditional update
//   (no read-modify-write), so two concurrent debits cannot overdraw.
// - Nothing is ever updated or deleted. reverseJournal() posts the mirror
//   journal "<id>:rev"; a correction is reversal + replacement (CD-15).
import httpStatus from 'http-status';
import AppError from '../../error/AppError';
import prisma from '../../shared/prisma';
import { assertPesewas, DEFAULT_CURRENCY } from '../../utils/money';
import {
  ACCOUNT,
  AccountDef,
  LEDGER_KIND,
  LedgerKind,
  NON_NEGATIVE_CODES,
  OwnerType,
  PLATFORM_OWNER_ID,
  Side,
} from './ledger.constants';

export type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

export class LedgerInsufficientFunds extends AppError {
  constructor(
    public accountId: string,
    public requiredPesewas: number,
  ) {
    super(httpStatus.CONFLICT, 'Insufficient balance for this operation');
  }
}

export interface AccountRef {
  def: AccountDef;
  ownerId?: string; // rider/customer id; ignored for platform accounts
}

export interface Leg {
  account: AccountRef;
  side: Side;
  amountPesewas: number;
}

export interface JournalInput {
  id: string;
  kind: LedgerKind;
  legs: Leg[];
  reasonCode?: string;
  memo?: string;
  bookingId?: string | null;
  transactionId?: string | null;
  riderId?: string | null;
  customerId?: string | null;
  actor: { type: 'system' | 'staff' | 'rider' | 'customer' | 'webhook'; id?: string | null };
  correlationId?: string | null;
  reversesId?: string;
  data?: Record<string, unknown>;
  currency?: string;
}

export const accountId = (ref: AccountRef, currency = DEFAULT_CURRENCY) => {
  const ownerId = ref.def.owner === 'platform' ? PLATFORM_OWNER_ID : ref.ownerId;
  if (!ownerId) throw new Error(`Account ${ref.def.code} needs an owner id`);
  return `${ref.def.owner}:${ownerId}:${ref.def.code}:${currency}`;
};

export const riderAccount = (def: AccountDef, riderId: string): AccountRef => ({ def, ownerId: riderId });
export const customerAccount = (def: AccountDef, customerId: string): AccountRef => ({
  def,
  ownerId: customerId,
});
export const platformAccount = (def: AccountDef): AccountRef => ({ def });

// E2E-54: one write per leg. The account is created with the leg's amount, or
// its balance is raised, and the same call returns the balance after it.
const postToAccount = (tx: Tx, ref: AccountRef, currency: string, delta: number) => {
  const id = accountId(ref, currency);
  return tx.ledgerAccount.upsert({
    where: { id },
    create: {
      id,
      ownerType: ref.def.owner,
      ownerId: ref.def.owner === 'platform' ? PLATFORM_OWNER_ID : ref.ownerId!,
      code: ref.def.code,
      currency,
      normalSide: ref.def.normalSide,
      balancePesewas: delta,
      entryCount: 1,
    },
    update: { balancePesewas: { increment: delta }, entryCount: { increment: 1 } },
    select: { id: true, balancePesewas: true },
  });
};

/**
 * Posts a balanced journal inside `tx`. Returns created=false (and posts
 * nothing) when a journal with this id already exists.
 */
export const postJournal = async (tx: Tx, input: JournalInput) => {
  const currency = input.currency ?? DEFAULT_CURRENCY;
  const legs = input.legs.filter(l => l.amountPesewas !== 0);
  if (!legs.length) return { created: false, journalId: input.id, empty: true };

  let debit = 0;
  let credit = 0;
  for (const leg of legs) {
    assertPesewas(leg.amountPesewas, `ledger leg ${leg.account.def.code}`);
    if (leg.side === 'DEBIT') debit += leg.amountPesewas;
    else credit += leg.amountPesewas;
  }
  if (debit !== credit) {
    throw new Error(`Unbalanced journal ${input.id}: debit ${debit} != credit ${credit}`);
  }

  const existing = await tx.ledgerJournal.findUnique({
    where: { id: input.id },
    select: { id: true },
  });
  if (existing) return { created: false, journalId: input.id, empty: false };

  // Journal first: a concurrent duplicate fails here on the unique _id and the
  // retry wrapper then sees the existing journal.
  await tx.ledgerJournal.create({
    data: {
      id: input.id,
      kind: input.kind,
      reasonCode: input.reasonCode,
      memo: input.memo,
      currency,
      totalPesewas: debit,
      bookingId: input.bookingId ?? undefined,
      transactionId: input.transactionId ?? undefined,
      riderId: input.riderId ?? undefined,
      customerId: input.customerId ?? undefined,
      actorType: input.actor.type,
      actorId: input.actor.id ?? undefined,
      correlationId: input.correlationId ?? undefined,
      reversesId: input.reversesId,
      data: (input.data ?? undefined) as never,
    },
  });

  const entries = [];
  for (const leg of legs) {
    const delta = leg.side === leg.account.def.normalSide ? leg.amountPesewas : -leg.amountPesewas;
    let id: string;
    let after: { balancePesewas: number };
    if (delta < 0 && NON_NEGATIVE_CODES.has(leg.account.def.code)) {
      // Guarded: the balance must cover the amount. An account that does not
      // exist yet has no balance, so it fails the same way.
      id = accountId(leg.account, currency);
      const { count } = await tx.ledgerAccount.updateMany({
        where: { id, balancePesewas: { gte: -delta } },
        data: { balancePesewas: { increment: delta }, entryCount: { increment: 1 } },
      });
      if (count !== 1) throw new LedgerInsufficientFunds(id, -delta);
      after = await tx.ledgerAccount.findUniqueOrThrow({
        where: { id },
        select: { balancePesewas: true },
      });
    } else {
      const row = await postToAccount(tx, leg.account, currency, delta);
      id = row.id;
      after = row;
    }
    entries.push({
      journalId: input.id,
      accountId: id,
      direction: leg.side,
      amountPesewas: leg.amountPesewas,
      balanceAfterPesewas: after.balancePesewas,
      currency,
      bookingId: input.bookingId ?? undefined,
    });
  }
  await tx.ledgerEntry.createMany({ data: entries });
  return { created: true, journalId: input.id, empty: false };
};

/** Posts the mirror of a journal once ("<id>:rev"). */
export const reverseJournal = async (
  tx: Tx,
  journalId: string,
  opts: { reason: string; actor: JournalInput['actor']; kind?: LedgerKind },
) => {
  const original = await tx.ledgerJournal.findUnique({ where: { id: journalId } });
  if (!original) throw new AppError(httpStatus.NOT_FOUND, 'Ledger journal not found');
  if (original.reversesId) {
    throw new AppError(httpStatus.CONFLICT, 'A reversal cannot be reversed; post a replacement');
  }
  const entries = await tx.ledgerEntry.findMany({ where: { journalId } });
  const accounts = await tx.ledgerAccount.findMany({
    where: { id: { in: entries.map(e => e.accountId) } },
  });
  const byId = new Map(accounts.map(a => [a.id, a]));
  const legs: Leg[] = entries.map(e => {
    const acc = byId.get(e.accountId)!;
    const def = Object.values(ACCOUNT).find(d => d.code === acc.code)!;
    return {
      account: { def, ownerId: acc.ownerId },
      side: e.direction === 'DEBIT' ? 'CREDIT' : 'DEBIT',
      amountPesewas: e.amountPesewas,
    };
  });
  return postJournal(tx, {
    id: `${journalId}:rev`,
    kind: opts.kind ?? LEDGER_KIND.reversal,
    legs,
    reasonCode: 'REVERSAL',
    memo: opts.reason,
    bookingId: original.bookingId,
    transactionId: original.transactionId,
    riderId: original.riderId,
    customerId: original.customerId,
    actor: opts.actor,
    reversesId: journalId,
    currency: original.currency,
  });
};

const MAX_ATTEMPTS = 6;

/**
 * Runs `fn` in a DB transaction, retrying on write conflicts (P2034) and on a
 * concurrent duplicate journal id (P2002); the retry re-reads and ends
 * idempotently.
 */
export const ledgerTransaction = async <T>(fn: (tx: Tx) => Promise<T>): Promise<T> => {
  for (let attempt = 1; ; attempt++) {
    try {
      return await prisma.$transaction(fn, { maxWait: 10_000, timeout: 20_000 });
    } catch (error) {
      const code = (error as { code?: string })?.code;
      if ((code === 'P2034' || code === 'P2002') && attempt < MAX_ATTEMPTS) {
        await new Promise(r => setTimeout(r, 20 * attempt + Math.floor(Math.random() * 30)));
        continue;
      }
      if (code === 'P2034') {
        throw new AppError(httpStatus.CONFLICT, 'Busy; please try again');
      }
      throw error;
    }
  }
};

// ---- reads ---------------------------------------------------------------

export const getBalances = async (ownerType: OwnerType, ownerId: string, db: Tx | typeof prisma = prisma) => {
  const rows = await db.ledgerAccount.findMany({
    where: { ownerType, ownerId },
    select: { code: true, balancePesewas: true, currency: true },
  });
  const out: Record<string, number> = {};
  for (const r of rows) out[r.code] = r.balancePesewas;
  return out;
};

export const balanceOf = async (ref: AccountRef, db: Tx | typeof prisma = prisma) => {
  const row = await db.ledgerAccount.findUnique({
    where: { id: accountId(ref) },
    select: { balancePesewas: true },
  });
  return row?.balancePesewas ?? 0;
};

/** The three rider balances shown separately (payments-and-wallet.md, 6). */
export const riderWalletSummary = async (riderId: string) =>
  summariseRiderBalances(await getBalances('rider', riderId));

/** Balances by account code -> the named rider wallet figures (shared with the rider list). */
export const summariseRiderBalances = (b: Record<string, number>) => {
  const v = (def: AccountDef) => b[def.code] ?? 0;
  return {
    currency: DEFAULT_CURRENCY,
    operatingAvailablePesewas: v(ACCOUNT.operatingAvailable),
    operatingReservedPesewas: v(ACCOUNT.operatingReserved),
    withdrawablePesewas: v(ACCOUNT.withdrawable),
    earningsHeldPesewas: v(ACCOUNT.earningsHeld),
    commissionOwedPesewas: v(ACCOUNT.commissionReceivable),
    payoutInTransitPesewas: v(ACCOUNT.payoutInTransit),
  };
};

/** MA-2y: `<owner>:<ownerId>:<CODE>:<currency>` -> CODE (null if malformed). */
export const accountCodeOf = (id: string): string | null => {
  const parts = id.split(':');
  return parts.length === 4 && parts[2] ? parts[2] : null;
};

export const listEntries = async (opts: {
  accountId?: string;
  ownerType?: OwnerType;
  ownerId?: string;
  bookingId?: string;
  page: number;
  limit: number;
}) => {
  let accountIds: string[] | undefined;
  // E2E-43: never fall back to the whole ledger on half an owner filter.
  if (opts.ownerId && !opts.ownerType) {
    throw new AppError(httpStatus.BAD_REQUEST, 'ownerType is required with ownerId');
  }
  if (opts.accountId) accountIds = [opts.accountId];
  else if (opts.ownerType && opts.ownerId) {
    const accs = await prisma.ledgerAccount.findMany({
      where: { ownerType: opts.ownerType, ownerId: opts.ownerId },
      select: { id: true },
    });
    accountIds = accs.map(a => a.id);
  }
  const where = {
    ...(accountIds ? { accountId: { in: accountIds } } : {}),
    ...(opts.bookingId ? { bookingId: opts.bookingId } : {}),
  };
  const [items, total] = await Promise.all([
    prisma.ledgerEntry.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: (opts.page - 1) * opts.limit,
      take: opts.limit,
    }),
    prisma.ledgerEntry.count({ where }),
  ]);
  const journalIds = [...new Set(items.map(i => i.journalId))];
  const journals = await prisma.ledgerJournal.findMany({
    where: { id: { in: journalIds } },
    select: { id: true, kind: true, memo: true, reasonCode: true, reversesId: true, actorType: true },
  });
  const jById = new Map(journals.map(j => [j.id, j]));
  return {
    items: items.map(i => ({
      ...i,
      accountCode: accountCodeOf(i.accountId),
      journal: jById.get(i.journalId) ?? null,
    })),
    meta: { page: opts.page, limit: opts.limit, total, totalPage: Math.ceil(total / opts.limit) },
  };
};

/**
 * Nightly check: each cached balance must equal the sum of its entries, and
 * the ledger as a whole must balance. Returns the accounts that drift.
 */
export const checkDrift = async () => {
  const sums = await prisma.ledgerEntry.groupBy({
    by: ['accountId', 'direction'],
    _sum: { amountPesewas: true },
  });
  const accounts = await prisma.ledgerAccount.findMany({
    select: { id: true, normalSide: true, balancePesewas: true },
  });
  const computed = new Map<string, number>();
  let debits = 0;
  let credits = 0;
  for (const s of sums) {
    const acc = accounts.find(a => a.id === s.accountId);
    const amt = s._sum.amountPesewas ?? 0;
    if (s.direction === 'DEBIT') debits += amt;
    else credits += amt;
    if (!acc) continue;
    const signed = s.direction === acc.normalSide ? amt : -amt;
    computed.set(s.accountId, (computed.get(s.accountId) ?? 0) + signed);
  }
  const drift = accounts
    .filter(a => (computed.get(a.id) ?? 0) !== a.balancePesewas)
    .map(a => ({ accountId: a.id, cachedPesewas: a.balancePesewas, entriesPesewas: computed.get(a.id) ?? 0 }));
  return { checkedAccounts: accounts.length, balanced: debits === credits, debits, credits, drift };
};

export const ledgerServices = {
  postJournal,
  reverseJournal,
  ledgerTransaction,
  getBalances,
  balanceOf,
  riderWalletSummary,
  listEntries,
  checkDrift,
};
