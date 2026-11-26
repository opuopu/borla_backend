import prisma from '../../shared/prisma';
import { JobSplit, assertPesewas, splitJobOnTop } from '../../utils/money';
import { settingsServices } from '../settings/settings.service';

// P2-PRC-2: read-only comparison of the tariff in force and a proposal over the
// completed jobs of a window. Integer pesewas; every split uses splitJobOnTop
// (the same rounding as real jobs, tax on top, P1-TAX-1 / CD-115). It never
// reprices a job.

export const SIMULATION_DEFAULT_DAYS = 30;
export const SIMULATION_MAX_DAYS = 180;
// Upper bound on jobs read in one simulation; beyond it the result is flagged.
export const SIMULATION_MAX_JOBS = 50_000;

export type SimulationMethod = 'cash' | 'momo';
export type SimulationRow = {
  method: SimulationMethod;
  bagCount: number;
  /**
   * Recorded pre-tax price (subtotal), used when no bag price is simulated.
   * Legacy jobs (tax-inclusive at 0%) use their stored price.
   */
  subtotalPesewas: number;
};
export type TariffRules = {
  standardBagPricePesewas: number;
  commissionBps: number;
  vatBps: number;
  nhilBps: number;
  getFundBps: number;
};
export type TariffProposal = Partial<TariffRules>;

export type SimulationTotals = {
  jobs: number;
  bags: number;
  subtotalPesewas: number;
  vatPesewas: number;
  nhilPesewas: number;
  getFundPesewas: number;
  taxPesewas: number;
  /** subtotal + tax: what customers owe before any MoMo fee. */
  grossPesewas: number;
  commissionPesewas: number;
  riderSharePesewas: number;
};

const MONEY_FIELDS = [
  'subtotalPesewas',
  'vatPesewas',
  'nhilPesewas',
  'getFundPesewas',
  'taxPesewas',
  'grossPesewas',
  'commissionPesewas',
  'riderSharePesewas',
] as const;
type MoneyField = (typeof MONEY_FIELDS)[number];

const zeroTotals = (): SimulationTotals => ({
  jobs: 0,
  bags: 0,
  subtotalPesewas: 0,
  vatPesewas: 0,
  nhilPesewas: 0,
  getFundPesewas: 0,
  taxPesewas: 0,
  grossPesewas: 0,
  commissionPesewas: 0,
  riderSharePesewas: 0,
});

const add = (t: SimulationTotals, bags: number, s: JobSplit) => {
  t.jobs += 1;
  t.bags += bags;
  for (const f of MONEY_FIELDS) t[f] += s[f];
};

const diff = (p: SimulationTotals, c: SimulationTotals) =>
  Object.fromEntries(MONEY_FIELDS.map(f => [f, p[f] - c[f]])) as Record<MoneyField, number>;

const taxRatesOf = (r: TariffRules) => ({
  vatBps: r.vatBps,
  nhilBps: r.nhilBps,
  getFundBps: r.getFundBps,
});

/**
 * Pure comparison. When a bag price is proposed, both sides price every job as
 * bags x bag price (current and proposed), so the difference isolates the
 * proposal; otherwise both use the recorded pre-tax price. Commission and tax
 * rates default to the current ones.
 */
export const simulateTariff = (
  rows: SimulationRow[],
  current: TariffRules,
  proposal: TariffProposal,
) => {
  const proposed: TariffRules = {
    standardBagPricePesewas:
      proposal.standardBagPricePesewas ?? current.standardBagPricePesewas,
    commissionBps: proposal.commissionBps ?? current.commissionBps,
    vatBps: proposal.vatBps ?? current.vatBps,
    nhilBps: proposal.nhilBps ?? current.nhilBps,
    getFundBps: proposal.getFundBps ?? current.getFundBps,
  };
  const repriced = proposal.standardBagPricePesewas !== undefined;
  const methods: SimulationMethod[] = ['cash', 'momo'];
  const cur = { cash: zeroTotals(), momo: zeroTotals(), total: zeroTotals() };
  const pro = { cash: zeroTotals(), momo: zeroTotals(), total: zeroTotals() };

  for (const r of rows) {
    const bags = Math.max(1, r.bagCount);
    const curSubtotal = repriced
      ? bags * current.standardBagPricePesewas
      : assertPesewas(r.subtotalPesewas);
    const proSubtotal = repriced
      ? bags * proposed.standardBagPricePesewas
      : assertPesewas(r.subtotalPesewas);
    const cs = splitJobOnTop(curSubtotal, current.commissionBps, taxRatesOf(current));
    const ps = splitJobOnTop(proSubtotal, proposed.commissionBps, taxRatesOf(proposed));
    add(cur[r.method], bags, cs);
    add(cur.total, bags, cs);
    add(pro[r.method], bags, ps);
    add(pro.total, bags, ps);
  }

  const byMethod = Object.fromEntries(
    methods.map(m => [
      m,
      { current: cur[m], proposed: pro[m], difference: diff(pro[m], cur[m]) },
    ]),
  );
  return {
    currentRules: current,
    proposedRules: proposed,
    byMethod,
    total: {
      current: cur.total,
      proposed: pro.total,
      difference: diff(pro.total, cur.total),
    },
  };
};

export const currentTariffRules = async (): Promise<TariffRules> => {
  const [price, commission, vat, nhil, getFund] = await Promise.all([
    settingsServices.resolveSetting('pricing.standardBagPrice'),
    settingsServices.resolveSetting('commission.rateBasisPoints'),
    settingsServices.resolveSetting('tax.vatBasisPoints'),
    settingsServices.resolveSetting('tax.nhilBasisPoints'),
    settingsServices.resolveSetting('tax.getFundBasisPoints'),
  ]);
  return {
    standardBagPricePesewas: price.value as number,
    commissionBps: commission.value as number,
    vatBps: vat.value as number,
    nhilBps: nhil.value as number,
    getFundBps: getFund.value as number,
  };
};

const loadRows = async (days: number) => {
  const since = new Date(Date.now() - days * 24 * 3_600_000);
  const bookings = await prisma.booking.findMany({
    where: { status: 'completed', completedAt: { gte: since } },
    select: {
      bagCount: true,
      binQuantity: true,
      pricePesewas: true,
      subtotalPesewas: true,
      paymentMethod: true,
    },
    orderBy: { completedAt: 'desc' },
    take: SIMULATION_MAX_JOBS + 1,
  });
  const truncated = bookings.length > SIMULATION_MAX_JOBS;
  const rows: SimulationRow[] = [];
  let skippedWithoutPrice = 0;
  for (const b of bookings.slice(0, SIMULATION_MAX_JOBS)) {
    // P1-TAX-1: the pre-tax subtotal; a legacy job (0% inclusive) = its price.
    const subtotal = typeof b.subtotalPesewas === 'number' ? b.subtotalPesewas : b.pricePesewas;
    if (!Number.isSafeInteger(subtotal) || (subtotal as number) < 0) {
      skippedWithoutPrice += 1;
      continue;
    }
    rows.push({
      method: b.paymentMethod === 'cash' ? 'cash' : 'momo',
      bagCount: b.bagCount ?? b.binQuantity ?? 1,
      subtotalPesewas: subtotal as number,
    });
  }
  return { rows, truncated, skippedWithoutPrice, since };
};

/** Read-only simulation over the completed jobs of the last `days`. */
export const runSimulation = async (
  proposal: TariffProposal,
  days: number = SIMULATION_DEFAULT_DAYS,
) => {
  const [current, data] = await Promise.all([currentTariffRules(), loadRows(days)]);
  return {
    windowDays: days,
    since: data.since,
    truncated: data.truncated,
    skippedWithoutPrice: data.skippedWithoutPrice,
    ...simulateTariff(data.rows, current, proposal),
  };
};
