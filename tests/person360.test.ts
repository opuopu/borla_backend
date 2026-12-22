// P2-CX-1: Customer 360 / Rider 360 masking per permission set, money hidden
// without ledger.view, permission gating of the route, audit written.
jest.mock('@app/shared/prisma', () => {
  const m = () => ({
    findFirst: jest.fn(), findMany: jest.fn(async () => []), count: jest.fn(async () => 0),
    groupBy: jest.fn(async () => []),
    aggregate: jest.fn(async () => ({ _sum: {}, _avg: {}, _count: { _all: 0 } })),
  });
  const db: any = {
    user: m(), booking: m(), jobQuote: m(), transaction: m(), refund: m(),
    cancellationCharge: m(), paymentAllocation: m(), supportCase: m(), riskAlert: m(),
    riskMeasure: m(), deviceHistory: m(), jobEvent: m(), jobOffer: m(), documents: m(),
    disposalTrip: m(), rating: m(), staffAccess: { findUnique: jest.fn() },
    riderShift: m(), riderCoachingNote: m(),
    consentRecord: m(), contactPreference: { findUnique: jest.fn(async () => null) },
  };
  return { __esModule: true, default: db };
});
jest.mock('@app/modules/audit/audit.service', () => ({ audit: { record: jest.fn() } }));
jest.mock('@app/modules/ledger/ledger.service', () => ({
  getBalances: jest.fn(async () => ({ CUSTOMER_FUNDS_HELD: 500, CUSTOMER_RECEIVABLE: 200 })),
  riderWalletSummary: jest.fn(async () => ({ operatingAvailablePesewas: 9000 })),
}));
jest.mock('@app/modules/dispatch/dispatch.service', () => ({
  getRiderState: jest.fn(async () => ({
    state: 'available', canReceiveJobs: true, reasons: [], online: true, vehicleType: 'tricycle',
    vehicleRatings: {}, effectiveBags: 4, bindingLimit: 'policy', vehicleFull: false,
  })),
}));

import prisma from '@app/shared/prisma';
import { audit } from '@app/modules/audit/audit.service';
import { person360Services } from '@app/modules/person360/person360.service';
import { VIEW_KEYS, canSeeContact, canSeeMoney } from '@app/modules/person360/person360.masking';
import { maskEmail } from '@app/utils/safeLog';
import { hasAnyPermission } from '@app/modules/access/access.service';

const db = prisma as any;
const acc = (perms: string[], zoneIds: string[] | null = null): any => ({
  userId: 'staff1', role: 'sub_admin', profiles: ['CXA'], permissions: new Set(perms), zoneIds,
});
const customer = {
  id: 'c1', name: 'Ama', email: 'ama.mensah@example.com', phoneNumber: '0241234567',
  status: 'active', role: 'user', zoneId: null, rewardPoints: 0, riskStatus: null,
  createdAt: new Date(), zone: null,
};

beforeEach(() => {
  db.user.findFirst.mockResolvedValue(customer);
  db.booking.findMany.mockResolvedValue([
    { id: 'b1', jobNumber: 'BB-1', status: 'completed', pricePesewas: 4000, requestedAt: new Date() },
  ]);
  db.paymentAllocation.aggregate.mockResolvedValue({ _sum: { receivableOutstandingPesewas: 1500 }, _count: { _all: 1 } });
});

describe('masking helpers', () => {
  it('masks emails', () => {
    expect(maskEmail('ama.mensah@example.com')).toBe('a***@example.com');
    expect(maskEmail('bad')).toBe('***');
  });
  it('contact in full only for support do / riders.view / risk.alerts', () => {
    expect(canSeeContact(acc(['support.cases:do']))).toBe(true);
    expect(canSeeContact(acc(['riders.view:view']))).toBe(true);
    expect(canSeeContact(acc(['risk.alerts:view']))).toBe(true);
    expect(canSeeContact(acc(['support.cases:view', 'jobs.view:view']))).toBe(false);
  });
  it('money needs ledger.view', () => {
    expect(canSeeMoney(acc(['ledger.view:view']))).toBe(true);
    expect(canSeeMoney(acc(['support.cases:do']))).toBe(false);
  });
  it('route gate is any-of the four view permissions', () => {
    expect(hasAnyPermission(acc(['risk.alerts:view']), VIEW_KEYS)).toBe(true);
    expect(hasAnyPermission(acc(['ledger.view:view']), VIEW_KEYS)).toBe(false);
  });
});

describe('customer 360', () => {
  it('shows full email, masked phone (P2-SUP-8) and hides money for support.cases:do without ledger.view', async () => {
    const r: any = await person360Services.getCustomer360('c1', { access: acc(['support.cases:do']) });
    expect(r.profile.email).toBe('ama.mensah@example.com');
    expect(r.profile.emailMasked).toBe(false);
    expect(r.profile.phone).toBe('******4567');
    expect(r.profile.phoneMasked).toBe(true);
    expect(r.moneyVisible).toBe(false);
    expect(r.payments.balances).toBeNull();
    expect(r.payments.receivable.outstandingPesewas).toBeNull();
    expect(r.jobs.recent[0].pricePesewas).toBeNull();
  });

  it('masks contact for a view-only role and shows money with ledger.view', async () => {
    const r: any = await person360Services.getCustomer360('c1', {
      access: acc(['jobs.view:view', 'ledger.view:view']),
    });
    expect(r.profile.email).toBe('a***@example.com');
    expect(r.profile.phone).toBe('******4567');
    expect(r.moneyVisible).toBe(true);
    expect(r.payments.balances).toEqual({ fundsHeldPesewas: 500, receivablePesewas: 200 });
    expect(r.payments.receivable.outstandingPesewas).toBe(1500);
    expect(r.jobs.recent[0].pricePesewas).toBe(4000);
  });

  it('writes an audit row without personal data', async () => {
    await person360Services.getCustomer360('c1', { access: acc(['support.cases:do']), ip: '1.2.3.4' });
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'customer360.view', entityId: 'c1', actorId: 'staff1' }),
    );
    expect(JSON.stringify((audit.record as jest.Mock).mock.calls[0][0])).not.toContain('ama.mensah');
  });

  it('refuses a zone-scoped staff member outside their zones', async () => {
    await expect(
      person360Services.getCustomer360('c1', { access: acc(['support.cases:do'], ['z1']) }),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('404 for an unknown customer', async () => {
    db.user.findFirst.mockResolvedValue(null);
    await expect(
      person360Services.getCustomer360('x', { access: acc(['support.cases:do']) }),
    ).rejects.toMatchObject({ statusCode: 404 });
  });
});

describe('rider 360', () => {
  it('omits wallet and money for a rider-view role, audits rider360.view', async () => {
    db.user.findFirst.mockResolvedValue({ ...customer, id: 'r1', riderVerified: true });
    const r: any = await person360Services.getRider360('r1', { access: acc(['riders.view:view']) });
    expect(r.wallet).toBeNull();
    expect(r.earnings.riderSharePesewas).toBeNull();
    expect(r.profile.email).toBe('ama.mensah@example.com');
    expect(r.vehicle.effectiveBags).toBe(4);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'rider360.view' }));
  });

  it('returns the wallet with ledger.view', async () => {
    db.user.findFirst.mockResolvedValue({ ...customer, id: 'r1', riderVerified: true });
    const r: any = await person360Services.getRider360('r1', {
      access: acc(['riders.view:view', 'ledger.view:view']),
    });
    expect(r.wallet.operatingAvailablePesewas).toBe(9000);
  });
});
