import prisma from '../../shared/prisma';
import { JobSplit, assertPesewas, splitJobPrice } from '../../utils/money';
import { settingsServices } from '../settings/settings.service';

// P2-PRC-2: read-only comparison of the tariff in force and a proposal over the
// completed jobs of a window. Integer pesewas; every split uses splitJobPrice
// (the same rounding as real jobs). It never reprices a job (CD-51).

export const SIMULATION_DEFAULT_DAYS = 30;
export const SIMULATION_MAX_DAYS = 180;
// Upper bound on jobs read in one simulation; beyond it the result is flagged.
export const SIMULATION_MAX_JOBS = 50_000;

export type SimulationMethod = 'cash' | 'momo';
export type SimulationRow = {
  method: SimulationMethod;
  bagCount: number;
  /** Recorded final price, used when no bag price is simulated. */
  grossPesewas: number;
};
export type TariffRules = {
  standardBagPricePesewas: number;
  commissionBps: number;
  taxBps: number;
};
export type TariffProposal = {
  standardBagPricePesewas?: number;
  commissionBps?: number;
  taxBps?: number;
};

export type SimulationTotals = {
  jobs: number;
  bags: number;
  grossPesewas: number;
  taxPesewas: number;
  commissionPesewas: number;
  riderSharePesewas: number;
};

const zeroTotals = (): SimulationTotals => ({
  jobs: 0,
  bags: 0,
  grossPesewas: 0,
  taxPesewas: 0,
  commissionPesewas: 0,
  riderSharePesewas: 0,
});

const add = (t: SimulationTotals, bags: number, s: JobSplit) => {
  t.jobs += 1;
  t.bags += bags;
  t.grossPesewas += s.grossPesewas;
  t.taxPesewas += s.taxPesewas;
  t.commissionPesewas += s.commissionPesewas;
  t.riderSharePesewas += s.riderSharePesewas;
};

const diff = (p: SimulationTotals, c: SimulationTotals) => ({
  grossPesewas: p.grossPesewas - c.grossPesewas,
  taxPesewas: p.taxPesewas - c.taxPesewas,
  commissionPesewas: p.commissionPesewas - c.commissionPesewas,
  riderSharePesewas: p.riderSharePesewas - c.riderSharePesewas,
});

/**
 * Pure comparison. When a bag price is proposed, both sides price every job as
 * bags x bag price (current and proposed), so the difference isolates the
 * proposal; otherwise both use the recorded price. Commission and tax rates
 * default to the current ones.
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
    taxBps: proposal.taxBps ?? current.taxBps,
  };
  const repriced = proposal.standardBagPricePesewas !== undefined;
  const methods: SimulationMethod[] = ['cash', 'momo'];
  const cur = { cash: zeroTotals(), momo: zeroTotals(), total: zeroTotals() };
  const pro = { cash: zeroTotals(), momo: zeroTotals(), total: zeroTotals() };

  for (const r of rows) {
    const bags = Math.max(1, r.bagCount);
    const curGross = repriced
      ? bags * current.standardBagPricePesewas
      : assertPesewas(r.grossPesewas);
    const proGross = repriced
      ? bags * proposed.standardBagPricePesewas
      : assertPesewas(r.grossPesewas);
    const cs = splitJobPrice(curGross, current.commissionBps, current.taxBps);
    const ps = splitJobPrice(proGross, proposed.commissionBps, proposed.taxBps);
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
  const [price, commission, tax] = await Promise.all([
    settingsServices.resolveSetting('pricing.standardBagPrice'),
    settingsServices.resolveSetting('commission.rateBasisPoints'),
    settingsServices.resolveSetting('tax.rateBasisPoints'),
  ]);
  return {
    standardBagPricePesewas: price.value as number,
    commissionBps: commission.value as number,
    taxBps: tax.value as number,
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
      paymentMethod: true,
    },
    orderBy: { completedAt: 'desc' },
    take: SIMULATION_MAX_JOBS + 1,
  });
  const truncated = bookings.length > SIMULATION_MAX_JOBS;
  const rows: SimulationRow[] = [];
  let skippedWithoutPrice = 0;
  for (const b of bookings.slice(0, SIMULATION_MAX_JOBS)) {
    if (!Number.isSafeInteger(b.pricePesewas) || (b.pricePesewas as number) < 0) {
      skippedWithoutPrice += 1;
      continue;
    }
    rows.push({
      method: b.paymentMethod === 'cash' ? 'cash' : 'momo',
      bagCount: b.bagCount ?? b.binQuantity ?? 1,
      grossPesewas: b.pricePesewas as number,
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
