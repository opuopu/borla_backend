// P2-FIN-1 / CD-28: pure matching of the three sources of one day (no
// database, no clock). Amounts are integer pesewas.
//
// Keys are "<kind>:<clientReference>" (a refund shares the payment's reference,
// so the kind is part of the key). A provider line matches a ledger line by
// key or, failing that, by Hubtel transaction id. A match that differs by more
// than the tolerance is an exception, never a silent adjustment.

export type LineKind = 'collection' | 'payout' | 'refund';

export type LedgerLine = {
  kind: LineKind;
  ref: string;
  hubtelId?: string | null;
  /** Provider gross: what the customer paid, what the rider got, or the refund. */
  amountPesewas: number;
  /** Hubtel charges booked to PROVIDER_FEES_EXPENSE. */
  feePesewas: number;
  journalIds: string[];
};

export type ProviderLine = {
  kind: LineKind;
  ref: string;
  hubtelId?: string | null;
  amountPesewas: number;
  /** null when the source does not carry charges (stored transactions). */
  feePesewas: number | null;
  source: 'stored' | 'statement';
};

export const EXCEPTION_KIND = {
  ledgerNotProvider: 'LEDGER_NOT_PROVIDER',
  providerNotLedger: 'PROVIDER_NOT_LEDGER',
  amountMismatch: 'AMOUNT_MISMATCH',
  feeMismatch: 'FEE_MISMATCH',
  bankDifference: 'BANK_DIFFERENCE',
  jobWithoutAllocation: 'JOB_WITHOUT_ALLOCATION',
  allocationWithoutJob: 'ALLOCATION_WITHOUT_JOB',
  ledgerDrift: 'LEDGER_DRIFT',
  latePosting: 'LATE_POSTING',
} as const;
export type ExceptionKind = (typeof EXCEPTION_KIND)[keyof typeof EXCEPTION_KIND];

export type DetectedException = {
  kind: ExceptionKind;
  reference: string;
  ledgerPesewas: number | null;
  providerPesewas: number | null;
  bankPesewas: number | null;
  diffPesewas: number;
  details: Record<string, unknown>;
};

export const lineKey = (kind: LineKind, ref: string) => `${kind}:${ref}`;

/** Net movement of the provider account (collections minus charges, minus payouts and fees, minus refunds). */
export const netOf = (lines: { kind: LineKind; amountPesewas: number; feePesewas: number | null }[]) =>
  lines.reduce((s, l) => {
    const fee = l.feePesewas ?? 0;
    if (l.kind === 'collection') return s + l.amountPesewas - fee;
    if (l.kind === 'payout') return s - l.amountPesewas - fee;
    return s - l.amountPesewas;
  }, 0);

const exceeds = (diff: number, tolerance: number) => Math.abs(diff) > tolerance;

export const matchSources = (input: {
  ledger: LedgerLine[];
  stored: ProviderLine[];
  statement: ProviderLine[];
  /** Sum of the uploaded bank statement, or null when none was uploaded. */
  bankTotalPesewas: number | null;
  tolerancePesewas: number;
  date: string;
}) => {
  const tol = input.tolerancePesewas;
  const ledger = new Map<string, LedgerLine>();
  for (const l of input.ledger) {
    const key = lineKey(l.kind, l.ref);
    const prev = ledger.get(key);
    // Several journals for one reference add up (e.g. a late payout success).
    ledger.set(
      key,
      prev
        ? {
            ...prev,
            amountPesewas: prev.amountPesewas + l.amountPesewas,
            feePesewas: prev.feePesewas + l.feePesewas,
            journalIds: [...prev.journalIds, ...l.journalIds],
            hubtelId: prev.hubtelId ?? l.hubtelId,
          }
        : { ...l },
    );
  }
  const byHubtel = new Map<string, string>();
  for (const [key, l] of ledger) if (l.hubtelId) byHubtel.set(lineKey(l.kind, l.hubtelId), key);

  type Slot = { stored?: ProviderLine; statement?: ProviderLine };
  const slots = new Map<string, Slot>();
  const providerOnly: ProviderLine[] = [];
  const place = (p: ProviderLine) => {
    let key = lineKey(p.kind, p.ref);
    if (!ledger.has(key) && p.hubtelId) key = byHubtel.get(lineKey(p.kind, p.hubtelId)) ?? key;
    if (!ledger.has(key)) {
      providerOnly.push(p);
      return;
    }
    const slot = slots.get(key) ?? {};
    slot[p.source] = p;
    slots.set(key, slot);
  };
  input.stored.forEach(place);
  input.statement.forEach(place);

  const exceptions: DetectedException[] = [];
  let matched = 0;
  for (const [key, l] of ledger) {
    const slot = slots.get(key);
    if (!slot) {
      exceptions.push({
        kind: EXCEPTION_KIND.ledgerNotProvider,
        reference: key,
        ledgerPesewas: l.amountPesewas,
        providerPesewas: null,
        bankPesewas: null,
        diffPesewas: l.amountPesewas,
        details: { journalIds: l.journalIds.slice(0, 10) },
      });
      continue;
    }
    const compare: ProviderLine[] = [];
    if (slot.statement) compare.push(slot.statement);
    if (slot.stored) compare.push(slot.stored);
    const bad = compare.filter(p => exceeds(p.amountPesewas - l.amountPesewas, tol));
    let ok = true;
    if (bad.length) {
      ok = false;
      const first = bad[0];
      exceptions.push({
        kind: EXCEPTION_KIND.amountMismatch,
        reference: key,
        ledgerPesewas: l.amountPesewas,
        providerPesewas: first.amountPesewas,
        bankPesewas: null,
        diffPesewas: first.amountPesewas - l.amountPesewas,
        details: {
          journalIds: l.journalIds.slice(0, 10),
          storedPesewas: slot.stored?.amountPesewas ?? null,
          statementPesewas: slot.statement?.amountPesewas ?? null,
        },
      });
    }
    const st = slot.statement;
    if (st && st.feePesewas !== null && exceeds(st.feePesewas - l.feePesewas, tol)) {
      ok = false;
      exceptions.push({
        kind: EXCEPTION_KIND.feeMismatch,
        reference: key,
        ledgerPesewas: l.feePesewas,
        providerPesewas: st.feePesewas,
        bankPesewas: null,
        diffPesewas: st.feePesewas - l.feePesewas,
        details: { journalIds: l.journalIds.slice(0, 10) },
      });
    }
    if (ok) matched++;
  }
  for (const p of providerOnly) {
    exceptions.push({
      kind: EXCEPTION_KIND.providerNotLedger,
      reference: lineKey(p.kind, p.ref),
      ledgerPesewas: null,
      providerPesewas: p.amountPesewas,
      bankPesewas: null,
      diffPesewas: p.amountPesewas,
      details: { source: p.source, hubtelId: p.hubtelId ?? null },
    });
  }

  const ledgerLines = [...ledger.values()];
  const ledgerNet = netOf(ledgerLines);
  // Provider net: statement figures where uploaded, otherwise the stored ones.
  const effective: ProviderLine[] = [];
  for (const slot of slots.values()) effective.push((slot.statement ?? slot.stored)!);
  const providerNet = netOf([...effective, ...providerOnly]);
  if (input.bankTotalPesewas !== null) {
    const diff = input.bankTotalPesewas - ledgerNet;
    if (exceeds(diff, tol)) {
      exceptions.push({
        kind: EXCEPTION_KIND.bankDifference,
        reference: `bank:${input.date}`,
        ledgerPesewas: ledgerNet,
        providerPesewas: providerNet,
        bankPesewas: input.bankTotalPesewas,
        diffPesewas: diff,
        details: { comparedWith: 'ledger net movement of PROVIDER_COLLECTION' },
      });
    }
  }
  return {
    exceptions,
    matched,
    ledgerNetPesewas: ledgerNet,
    providerNetPesewas: providerNet,
    ledgerLineCount: ledgerLines.length,
    providerLineCount: effective.length + providerOnly.length,
  };
};
