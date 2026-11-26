import prisma from '../../shared/prisma';
import { SettingKey } from '../settings/settings.constants';
import { settingsServices } from '../settings/settings.service';

// P2-PRC-2: the price book in force with its version history and the pending
// tariff proposals (pricing-and-rewards.md section 5). Read-only.

export const PRICE_BOOK_KEYS = [
  'pricing.standardBagPrice',
  'pricing.standardBagMaxWeightKg',
  'pricing.maxBagsPerJob',
  'commission.rateBasisPoints',
  'tax.vatBasisPoints',
  'tax.nhilBasisPoints',
  'tax.getFundBasisPoints',
] as const satisfies readonly SettingKey[];

// CD-31: provisional bands, not tariffs. Listed so Finance sees they exist;
// they are never offered until the Founder approves them after the pilot.
export const INACTIVE_BANDS = [
  { band: 'Small', upToLitres: 25, pricePesewas: 1500, active: false },
  { band: 'Medium', upToLitres: 60, pricePesewas: 2500, active: false },
] as const;

export const getWorkbench = async () => {
  const [entries, history, pending] = await Promise.all([
    Promise.all(
      PRICE_BOOK_KEYS.map(async key => {
        const r = await settingsServices.resolveSetting(key);
        const row = r.version
          ? await prisma.systemSetting.findFirst({
              where: { key, zoneKey: 'global', version: r.version },
              select: {
                changedById: true,
                changedByRole: true,
                proposedById: true,
                approvalRequestId: true,
                reason: true,
              },
            })
          : null;
        return {
          key,
          value: r.value,
          source: r.source,
          version: r.version,
          effectiveFrom: r.effectiveFrom,
          publishedById: row?.changedById ?? null,
          publishedByRole: row?.changedByRole ?? null,
          proposedById: row?.proposedById ?? null,
          approvalRequestId: row?.approvalRequestId ?? null,
          reason: row?.reason ?? null,
        };
      }),
    ),
    prisma.systemSetting.findMany({
      where: { key: { in: [...PRICE_BOOK_KEYS] }, zoneKey: 'global' },
      orderBy: [{ createdAt: 'desc' }],
      take: 100,
    }),
    prisma.approvalRequest.findMany({
      where: { type: 'pricing.tariff', status: 'PENDING' },
      orderBy: { createdAt: 'desc' },
      take: 100,
    }),
  ]);
  return {
    priceBook: entries,
    history,
    pendingRequests: pending,
    inactiveBands: INACTIVE_BANDS,
  };
};
