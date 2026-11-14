// Demo data for the SHARED DEV database (owner request, 2026-11-14).
//
//   npm run seed:demo                 DRY RUN (default): reads only, prints the plan
//   npm run seed:demo -- --apply      writes the demo data (idempotent: re-run adds nothing)
//   npm run seed:demo -- --clean      DRY RUN of the removal
//   npm run seed:demo -- --clean --apply   removes exactly the demo records
//   npm run seed:demo -- --apply --reset-passwords   sets the demo password again (demo users only)
//
// Env: DEMO_PASSWORD (optional; random strong password otherwise, printed at the end).
//
// Marking: every demo record has a deterministic ObjectId starting with "dede"
// (real ObjectIds start with a timestamp, never "dede"), demo users have
// *@demo.borla.test emails, names "Demo ...", phones 23320000xxxx, free-text
// references "demo-...". Ledger rows are written through the ledger code
// (postJournal, allocateJob, ...), so the books balance. Nothing here calls Hubtel,
// SMS, email, push or S3, and no system setting is changed.
//
// Run with ts-node (transpile only; scripts/ is outside the tsconfig scope):
//   ts-node -T -r tsconfig-paths/register scripts/seed-demo-data.ts
/* eslint-disable @typescript-eslint/no-explicit-any, no-console */
import 'dotenv/config';
import crypto from 'crypto';
import bcrypt from 'bcrypt';
import { MongoClient, ObjectId } from 'mongodb';
import prisma from '../src/app/shared/prisma';
import { ACCOUNT, LEDGER_KIND } from '../src/app/modules/ledger/ledger.constants';
import {
  checkDrift,
  ledgerTransaction,
  postJournal,
  reverseJournal,
  riderAccount,
} from '../src/app/modules/ledger/ledger.service';
import {
  allocateJob,
  completeWithdrawal,
  failWithdrawal,
  holdDisputedAmount,
  holdWithdrawal,
  postMomoReceived,
  postRefundApproved,
  postRefundPaid,
  postTopUp,
} from '../src/app/modules/ledger/ledger.postings';
import { splitJobPrice } from '../src/app/utils/money';
import {
  decryptSecret,
  encryptSecret,
  generateRecoveryCode,
  generateSecret,
  hashRecoveryCode,
  otpauthUri,
} from '../src/app/modules/auth/twofactor.totp';

const APPLY = process.argv.includes('--apply');
const CLEAN = process.argv.includes('--clean');
const RESET_PW = process.argv.includes('--reset-passwords');

// ---------------------------------------------------------------- helpers
const LO = 'dede00000000000000000000';
const HI = 'dedeffffffffffffffffffff';
const DEMO_ID_RE = /^dede[0-9a-f]{20}$/;
const oid = (key: string) => 'dede' + crypto.createHash('sha1').update('borla-demo:' + key).digest('hex').slice(0, 20);
const NOW = Date.now();
const ago = (min: number) => new Date(NOW - min * 60_000);
const ahead = (min: number) => new Date(NOW + min * 60_000);
const pt = (lng: number, lat: number) => ({ type: 'Point', coordinates: [lng, lat] });
const ghs = (p: number) => p / 100;
const log = (...a: unknown[]) => console.log(...a);

const planned: Record<string, { missing: number; existing: number }> = {};
const tally = (model: string, exists: boolean) => {
  planned[model] ??= { missing: 0, existing: 0 };
  planned[model][exists ? 'existing' : 'missing']++;
};

/** Create-if-missing by deterministic id. Never updates an existing row. */
const put = async (model: string, id: string, data: Record<string, any>, idField = 'id') => {
  const delegate = (prisma as any)[model];
  const where = { [idField]: id };
  const exists = !!(await delegate.findUnique({ where, select: { [idField]: true } }));
  tally(model, exists);
  if (exists || !APPLY) return !exists;
  await delegate.create({ data: { [idField]: id, ...data } });
  return true;
};

const COLLECTIONS: [string, string[]][] = [
  ['User', ['_id']],
  ['Documents', ['_id', 'userId']],
  ['Verification', ['_id']],
  ['DeviceHistory', ['_id', 'userId']],
  ['saved_places', ['_id', 'userId']],
  ['notifications', ['_id', 'userId']],
  ['Chat', ['_id']],
  ['Participants', ['_id', 'chatId', 'userId']],
  ['Messages', ['_id', 'chatId']],
  ['Images', ['_id']],
  ['feedbacks', ['_id']],
  ['referral_profiles', ['_id', 'userId']],
  ['reward_point_ledger', ['_id', 'userId']],
  ['reward_catalogue_items', ['_id']],
  ['reward_claims', ['_id', 'userId']],
  ['emergency_support', ['_id', 'userId']],
  ['wallets', ['_id', 'userId']],
  ['transactions', ['_id', 'userId', 'bookingId']],
  ['bookings', ['_id']],
  ['ratings', ['_id', 'bookingId']],
  ['job_events', ['_id', 'bookingId']],
  ['job_quotes', ['_id', 'bookingId']],
  ['job_offers', ['_id', 'bookingId']],
  ['staff_access', ['_id', 'userId']],
  ['two_factor', ['_id', 'userId']],
  ['audit_logs', ['_id']],
  ['approval_requests', ['_id']],
  ['support_cases', ['_id']],
  ['support_case_events', ['_id', 'caseId']],
  ['commission_reservations', ['_id', 'bookingId']],
  ['refunds', ['bookingId']],
  ['payment_allocations', ['bookingId']],
  ['cancellation_charges', ['bookingId']],
  ['disposal_trips', ['_id', 'riderId']],
  ['legacy_balance_reviews', ['riderId']],
  ['safety_toolkit_sections', ['_id']],
  ['sanitation_checklists', ['_id']],
  ['sanitation_checklist_progress', ['_id', 'userId']],
];

const rangeOf = (f: string) => ({ [f]: { $gte: new ObjectId(LO), $lte: new ObjectId(HI) } });
const demoFilter = (fields: string[]) => ({ $or: fields.map(rangeOf) });
const demoJournalFilter = () => ({
  $or: ['riderId', 'customerId', 'bookingId', 'transactionId'].map(rangeOf),
});

async function countDemo(db: any) {
  const out: Record<string, number> = {};
  for (const [name, fields] of COLLECTIONS) {
    out[name] = await db.collection(name).countDocuments(demoFilter(fields));
  }
  out.ledger_journals = await db.collection('ledger_journals').countDocuments(demoJournalFilter());
  const ids = (await db.collection('ledger_journals').find(demoJournalFilter(), { projection: { _id: 1 } }).toArray()).map(
    (j: any) => j._id,
  );
  let entries = 0;
  for (let i = 0; i < ids.length; i += 500) {
    entries += await db.collection('ledger_entries').countDocuments({ journalId: { $in: ids.slice(i, i + 500) } });
  }
  out.ledger_entries = entries;
  out.ledger_accounts = await db.collection('ledger_accounts').countDocuments({ ownerId: { $regex: DEMO_ID_RE } });
  return out;
}

// ------------------------------------------------------------------ clean
async function clean(db: any) {
  log(`${APPLY ? 'APPLY' : 'DRY RUN'}: removing demo records`);
  const before = await countDemo(db);
  log(JSON.stringify(before, null, 1));
  if (!APPLY) return;

  // Ledger first (needs the journals before their referencing rows go).
  const journals = await db.collection('ledger_journals').find(demoJournalFilter(), { projection: { _id: 1 } }).toArray();
  const jIds = journals.map((j: any) => j._id);
  const entries: any[] = [];
  for (let i = 0; i < jIds.length; i += 500) {
    entries.push(...(await db.collection('ledger_entries').find({ journalId: { $in: jIds.slice(i, i + 500) } }).toArray()));
  }
  const touchedAccounts = new Set<string>(entries.map(e => e.accountId));
  for (let i = 0; i < jIds.length; i += 500) {
    await db.collection('ledger_entries').deleteMany({ journalId: { $in: jIds.slice(i, i + 500) } });
    await db.collection('ledger_journals').deleteMany({ _id: { $in: jIds.slice(i, i + 500) } });
  }
  await db.collection('ledger_accounts').deleteMany({ ownerId: { $regex: DEMO_ID_RE } });
  // Shared (platform) accounts: rebuild the cache and running balances from what remains.
  for (const accId of touchedAccounts) {
    const acc = await db.collection('ledger_accounts').findOne({ _id: accId });
    if (!acc) continue;
    const rest = await db.collection('ledger_entries').find({ accountId: accId }).sort({ createdAt: 1, _id: 1 }).toArray();
    let bal = 0;
    for (const e of rest) {
      bal += e.direction === acc.normalSide ? e.amountPesewas : -e.amountPesewas;
      if (e.balanceAfterPesewas !== bal) {
        await db.collection('ledger_entries').updateOne({ _id: e._id }, { $set: { balanceAfterPesewas: bal } });
      }
    }
    if (rest.length === 0) await db.collection('ledger_accounts').deleteOne({ _id: accId });
    else await db.collection('ledger_accounts').updateOne({ _id: accId }, { $set: { balancePesewas: bal, entryCount: rest.length } });
  }
  for (const [name, fields] of COLLECTIONS) {
    const r = await db.collection(name).deleteMany(demoFilter(fields));
    if (r.deletedCount) log(`  ${name}: removed ${r.deletedCount}`);
  }
  const after = await countDemo(db);
  log('Remaining demo records:', JSON.stringify(after));
}

// ------------------------------------------------------------------- seed
type UserDef = Record<string, any>;

async function main() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set');
  const client = new MongoClient(process.env.DATABASE_URL);
  await client.connect();
  const db = client.db();
  try {
    if (CLEAN) return await clean(db);
    await seed(db);
  } finally {
    await client.close();
    await prisma.$disconnect();
  }
}

async function seed(db: any) {
  log(`${APPLY ? 'APPLY' : 'DRY RUN'}: demo data seed`);
  const before = await countDemo(db);

  // ---- prerequisites: zones and stations (read only)
  const zones = await prisma.zone.findMany({ where: { isDeleted: false } });
  const zone = (n: string) => zones.find(z => z.name.toLowerCase() === n.toLowerCase());
  const adenta = zone('Adenta');
  const spintex = zone('Spintex');
  if (!adenta || !spintex) {
    throw new Error('Zones Adenta and Spintex are missing: run scripts/seed-zones.cjs --apply first');
  }
  const stations = await prisma.station.findMany({ where: { isDeleted: false } });
  const st = (frag: string) => stations.find(s => s.name.toLowerCase().includes(frag));
  const stPantang = st('pantang');
  const stSpintex = st('spintex') ?? st('zoompak transfer station &');
  const stAchimota = st('achimota');
  if (!stPantang || !stSpintex || !stAchimota) {
    throw new Error('Transfer stations missing: run scripts/seed-stations.cjs --apply first');
  }

  // ---- password
  const envPw = process.env.DEMO_PASSWORD;
  const password =
    envPw ||
    (() => {
      const pick = (s: string) => s[crypto.randomInt(s.length)];
      const all = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ23456789';
      let p = pick('ABCDEFGHJKMNPQRSTUVWXYZ') + pick('abcdefghjkmnpqrstuvwxyz') + pick('23456789') + pick('#@%+=');
      while (p.length < 18) p += pick(all);
      return p.split('').sort(() => crypto.randomInt(3) - 1).join('');
    })();
  const rounds = Number(process.env.BCRYPT_SALT_ROUNDS) || 10;
  const passwordHash = await bcrypt.hash(password, rounds);

  // =============================================================== STAFF
  const STAFF: { code: string; name: string; role: 'admin' | 'sub_admin'; accountType?: string; zones: 'all' | string[] }[] = [
    { code: 'FND', name: 'Demo Founder', role: 'admin', zones: 'all' },
    { code: 'SYS', name: 'Demo System Admin', role: 'sub_admin', zones: 'all' },
    { code: 'OPM', name: 'Demo Operations Manager', role: 'sub_admin', zones: [adenta.id, spintex.id] },
    { code: 'DSP', name: 'Demo Dispatch Officer', role: 'sub_admin', zones: [adenta.id] },
    { code: 'FAN', name: 'Demo Finance Analyst', role: 'sub_admin', zones: 'all' },
    { code: 'FAP', name: 'Demo Finance Approver', role: 'sub_admin', zones: 'all' },
    { code: 'CSA', name: 'Demo Support Agent', role: 'sub_admin', accountType: 'support_team', zones: 'all' },
    { code: 'CXS', name: 'Demo CX Supervisor', role: 'sub_admin', zones: 'all' },
    { code: 'FRA', name: 'Demo Fraud Analyst', role: 'sub_admin', zones: 'all' },
    { code: 'CMP', name: 'Demo Compliance Officer', role: 'sub_admin', zones: 'all' },
    { code: 'RFM', name: 'Demo Fleet Manager', role: 'sub_admin', zones: [spintex.id] },
    { code: 'IAM', name: 'Demo Institutional Manager', role: 'sub_admin', zones: 'all' },
    { code: 'GRM', name: 'Demo Growth Manager', role: 'sub_admin', accountType: 'sales_lead', zones: 'all' },
    { code: 'EXE', name: 'Demo Executive', role: 'sub_admin', zones: 'all' },
    { code: 'AUD', name: 'Demo Auditor', role: 'sub_admin', zones: 'all' },
  ];
  const staffId = (c: string) => oid(`staff:${c}`);
  const staffEmail = (c: string) => `demo.${c.toLowerCase()}@demo.borla.test`;
  const userBase = (extra: UserDef): UserDef => ({
    password: passwordHash,
    status: 'active',
    onlineStatus: 'offline',
    expireAt: null, // never let the unverified-user TTL remove demo users
    isDeleted: false,
    ghanaCardId: [],
    ghanaCardIdS3: [],
    tricycleLicense: [],
    sanitationPermit: [],
    ...extra,
  });
  let phoneSeq = 300;
  for (const s of STAFF) {
    await put(
      'user',
      staffId(s.code),
      userBase({
        name: s.name,
        email: staffEmail(s.code),
        role: s.role,
        accountType: s.accountType,
        phoneNumber: `23320000${String(++phoneSeq).padStart(4, '0')}`,
        riderVerified: true,
      }),
    );
  }
  for (const s of STAFF) {
    await put('staffAccess', oid(`staffaccess:${s.code}`), {
      userId: staffId(s.code),
      profiles: [s.code],
      zoneIds: s.zones === 'all' ? [] : s.zones,
      allZones: s.zones === 'all',
      isFounderDeputy: false,
      updatedById: staffId('FND'),
    });
  }

  // 2FA for FND, FAN, FAP (enabled directly; secrets encrypted with the server key).
  const twoFactorOut: { code: string; email: string; secret: string; uri: string; recovery?: string[] }[] = [];
  for (const code of ['FND', 'FAN', 'FAP']) {
    const userId = staffId(code);
    const existing = await prisma.twoFactor.findUnique({ where: { userId } });
    tally('twoFactor', !!existing);
    if (existing?.secretEnc) {
      const secret = decryptSecret(existing.secretEnc);
      twoFactorOut.push({ code, email: staffEmail(code), secret, uri: otpauthUri(secret, staffEmail(code)) });
    } else if (APPLY) {
      const secret = generateSecret();
      const recovery = Array.from({ length: 10 }, generateRecoveryCode);
      await prisma.twoFactor.create({
        data: {
          id: oid(`2fa:${code}`),
          userId,
          secretEnc: encryptSecret(secret),
          enabled: true,
          enabledAt: new Date(),
          recoveryCodes: recovery.map(hashRecoveryCode),
          recoveryVersion: 1,
        },
      });
      twoFactorOut.push({ code, email: staffEmail(code), secret, uri: otpauthUri(secret, staffEmail(code)), recovery });
    }
  }

  if (RESET_PW && APPLY) {
    const r = await prisma.user.updateMany({
      where: { email: { endsWith: '@demo.borla.test' } },
      data: { password: passwordHash },
    });
    log(`Password reset for ${r.count} demo users`);
  }

  // ============================================================= CUSTOMERS
  const C: { k: string; name: string; role?: string; area: [number, number]; address: string }[] = [
    { k: 'C1', name: 'Demo Akosua Frimpong', area: [-0.1692, 5.7041], address: 'Adenta Housing Down, Adenta, Accra' },
    { k: 'C2', name: 'Demo Kwabena Ofori', area: [-0.1731, 5.7102], address: 'Ritz Junction, Adenta, Accra' },
    { k: 'C3', name: 'Demo Adwoa Badu', area: [-0.1805, 5.6961], address: 'Frafraha Lamptey Street, Adenta' },
    { k: 'C4', name: 'Demo Kojo Nkrumah', area: [-0.1655, 5.7155], address: 'Adenta Barrier, Accra' },
    { k: 'C5', name: 'Demo Efua Mensah', area: [-0.1301, 5.6112], address: 'Spintex Road, Baatsona, Accra' },
    { k: 'C6', name: 'Demo Yaw Darko', area: [-0.1189, 5.6135], address: 'Sakumono Estates, Spintex Road' },
    { k: 'C7', name: 'Demo Ama Agyeman', area: [-0.1452, 5.6141], address: 'Coca-Cola Roundabout, Spintex Road' },
    { k: 'C8', name: 'Demo Kofi Asare', area: [-0.1083, 5.6089], address: 'Community 18, Spintex' },
    { k: 'C9', name: 'Demo Akua Sarpong', area: [-0.1912, 5.7003], address: 'Pantang Hospital Road, Adenta' },
    { k: 'C10', name: 'Demo Accra Mall Facilities', role: 'institute', area: [-0.1384, 5.6128], address: 'Tetteh Quarshie Link, Spintex' },
  ];
  const cid = (k: string) => oid(`customer:${k}`);
  C.forEach((c, i) => c.k);
  for (let i = 0; i < C.length; i++) {
    const c = C[i];
    await put(
      'user',
      cid(c.k),
      userBase({
        name: c.name,
        email: `demo.customer${String(i + 1).padStart(2, '0')}@demo.borla.test`,
        phoneNumber: `23320000${String(101 + i).padStart(4, '0')}`,
        role: c.role ?? 'user',
        riderVerified: false,
        rewardPoints: [120, 40, 0, 260, 15, 0, 75, 30, 0, 500][i],
        location: pt(c.area[0], c.area[1]),
        locationName: c.address,
        referredById: c.k === 'C5' ? cid('C1') : undefined,
      }),
    );
    await put('verification', cid(c.k), { otp: 0, status: true, attempts: 0 }, 'userId');
    await put('savedPlace', oid(`place:${c.k}`), {
      userId: cid(c.k),
      placeType: 'home',
      placeTitle: 'Home',
      placeName: `Demo home of ${c.name.slice(5)}`,
      address: c.address,
      location: pt(c.area[0], c.area[1]),
    });
  }
  for (const [i, k] of ['C1', 'C2', 'C3', 'C4'].entries()) {
    await put('referralProfile', oid(`ref:${k}`), { code: `DEMO-REF-${i + 1}`, userId: cid(k) });
  }

  // =============================================================== RIDERS
  type RiderDef = {
    k: string; name: string; zone?: any; vehicle: string; verified: boolean; online: boolean; avail?: string;
    loc: [number, number]; locName: string; channel?: string; capacity: number; payload?: number; maxBags?: number;
    full?: boolean; kyc: 'verified' | 'pending' | 'rejected';
  };
  const R: RiderDef[] = [
    { k: 'R1', name: 'Demo Kwame Mensah', zone: adenta, vehicle: 'tricycle', verified: true, online: true, avail: 'available', loc: [-0.1702, 5.7061], locName: 'Adenta Housing Down', channel: 'mtn-gh', capacity: 120, payload: 300, maxBags: 8, kyc: 'verified' },
    { k: 'R2', name: 'Demo Abena Owusu', zone: spintex, vehicle: 'motorbike', verified: true, online: true, avail: 'available', loc: [-0.1308, 5.6123], locName: 'Baatsona, Spintex', channel: 'mtn-gh', capacity: 50, payload: 60, maxBags: 3, kyc: 'verified' },
    { k: 'R3', name: 'Demo Yaw Boateng', zone: adenta, vehicle: 'pickup', verified: true, online: true, avail: 'available', loc: [-0.1897, 5.7042], locName: 'Pantang, Adenta', channel: 'vodafone-gh', capacity: 500, payload: 800, maxBags: 30, full: true, kyc: 'verified' },
    { k: 'R4', name: 'Demo Kofi Annan', zone: spintex, vehicle: 'tricycle', verified: true, online: true, avail: 'available', loc: [-0.1175, 5.6141], locName: 'Sakumono, Spintex', channel: 'mtn-gh', capacity: 120, payload: 300, maxBags: 8, kyc: 'verified' },
    { k: 'R5', name: 'Demo Ama Serwaa', zone: spintex, vehicle: 'tricycle', verified: true, online: false, avail: 'offline', loc: [-0.1402, 5.6105], locName: 'Spintex Road', channel: 'tigo-gh', capacity: 120, kyc: 'verified' },
    { k: 'R6', name: 'Demo Efua Asante', zone: adenta, vehicle: 'motorbike', verified: true, online: true, avail: 'paused', loc: [-0.1642, 5.7119], locName: 'Adenta Barrier', channel: 'mtn-gh', capacity: 50, payload: 60, maxBags: 3, kyc: 'verified' },
    { k: 'R7', name: 'Demo Nii Lamptey', vehicle: 'tricycle', verified: false, online: false, loc: [-0.1511, 5.6188], locName: 'Tema Motorway Roundabout', capacity: 100, kyc: 'pending' },
    { k: 'R8', name: 'Demo Kojo Tetteh', vehicle: 'van', verified: false, online: false, loc: [-0.1222, 5.6259], locName: 'Community 18', capacity: 800, kyc: 'rejected' },
    { k: 'R9', name: 'Demo Yaa Asantewaa', zone: spintex, vehicle: 'tricycle', verified: true, online: false, avail: 'offline', loc: [-0.1351, 5.6147], locName: 'Spintex Road', channel: 'mtn-gh', capacity: 120, kyc: 'verified' },
    { k: 'R10', name: 'Demo Kwesi Pratt', zone: adenta, vehicle: 'motorbike', verified: true, online: false, avail: 'offline', loc: [-0.1599, 5.7003], locName: 'Adenta', capacity: 50, kyc: 'verified' },
  ];
  const rid = (k: string) => oid(`rider:${k}`);
  const riderZone = (k: string) => R.find(r => r.k === k)?.zone;
  for (let i = 0; i < R.length; i++) {
    const r = R[i];
    const kycFiles = (n: string) => [`https://demo.borla.test/kyc/${r.k.toLowerCase()}-${n}.jpg`];
    await put(
      'user',
      rid(r.k),
      userBase({
        name: r.name,
        email: `demo.rider${String(i + 1).padStart(2, '0')}@demo.borla.test`,
        phoneNumber: `23320000${String(201 + i).padStart(4, '0')}`,
        role: 'rider',
        riderVerified: r.verified,
        onlineStatus: r.online ? 'online' : 'offline',
        riderAvailability: r.avail,
        riderStateChangedAt: ago(30 + i),
        zoneId: r.zone?.id,
        vehicleType: r.vehicle,
        vehicleRatedPayloadKg: r.payload,
        vehicleMaxBags: r.maxBags,
        vehicleFullAt: r.full ? ago(20) : undefined,
        wasteCapacity: r.capacity,
        payoutChannel: r.channel,
        dateOfBirth: new Date(Date.UTC(1988 + (i % 8), i % 12, 3 + i)),
        ghanaCardId: [`GHA-72000000${i}-${i}`],
        ghanaCardIdS3: kycFiles('ghanacard'),
        tricycleLicense: kycFiles('license'),
        sanitationPermit: kycFiles('permit'),
        location: pt(r.loc[0], r.loc[1]),
        locationName: r.locName,
        createdAt: ago(60 * 24 * (20 + i)),
      }),
    );
    await put('verification', rid(r.k), { otp: 0, status: true, attempts: 0 }, 'userId');
    await put('wallet', oid(`wallet:${r.k}`), { userId: rid(r.k), balance: 0 });
    for (const [t, doc] of [['idCard', 'ghanacard'], ['tricycleLicense', 'license'], ['sanitationPermit', 'permit']] as const) {
      await put('documents', oid(`doc:${r.k}:${t}`), {
        userId: rid(r.k),
        document: `https://demo.borla.test/kyc/${r.k.toLowerCase()}-${doc}.jpg`,
        type: t,
        status: r.kyc,
        createdAt: ago(60 * 24 * (20 + i)),
      });
    }
  }
  // Legacy (pre-ledger) wallets for two riders: float balance + Finance review rows only.
  const legacy = [
    { k: 'R9', pesewas: 12550, status: 'pending_review', history: { topUpsPesewas: 20000, rideEarningsPesewas: 15000, bonusesPesewas: 0, commissionPesewas: 6450, withdrawalsPesewas: 16000, pendingPesewas: 0, pendingCount: 0, transactionCount: 14 } },
    { k: 'R10', pesewas: -1500, status: 'submitted', history: { topUpsPesewas: 5000, rideEarningsPesewas: 8000, bonusesPesewas: 0, commissionPesewas: 14500, withdrawalsPesewas: 0, pendingPesewas: 0, pendingCount: 0, transactionCount: 9 } },
  ];
  for (const l of legacy) {
    const walletId = oid(`wallet:${l.k}`);
    if (APPLY) await prisma.wallet.updateMany({ where: { id: walletId, balance: 0 }, data: { balance: ghs(l.pesewas) } });
  }

  // ======================================================== BOOKINGS / QUOTES
  const PRICE = 4000; // GHS 40 per standard bag (pricing.standardBagPrice default)
  type Stage =
    | 'searching' | 'offered' | 'accepted' | 'arrived' | 'paycollected' | 'heading' | 'inprogress' | 'awaiting'
    | 'completed' | 'cancelled' | 'expired' | 'paused';
  type B = {
    k: string; seq: number; cust: string; rider?: string; stage: Stage; method: 'cash' | 'hubtel'; bags: number; age: number;
    zone: any; kg?: number; cat?: string; trip?: string; revised?: boolean; pendingRevised?: boolean;
    receivable?: boolean; cancelFee?: 'due' | 'waived'; refund?: 'pending' | 'processing' | 'auto'; rating?: [number, string];
    momoPending?: boolean; moved?: boolean;
  };
  const dayOf = (age: number) => {
    const d = ago(age);
    return `${String(d.getUTCFullYear()).slice(2)}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
  };
  const BK: B[] = [
    { k: 'B01', seq: 9001, cust: 'C1', stage: 'searching', method: 'cash', bags: 1, age: 12, zone: adenta },
    { k: 'B02', seq: 9002, cust: 'C5', stage: 'offered', method: 'cash', bags: 2, age: 6, zone: spintex },
    { k: 'B03', seq: 9003, cust: 'C4', rider: 'R1', stage: 'accepted', method: 'cash', bags: 1, age: 35, zone: adenta, moved: true },
    { k: 'B04', seq: 9004, cust: 'C6', rider: 'R6', stage: 'accepted', method: 'hubtel', bags: 1, age: 28, zone: adenta },
    { k: 'B05', seq: 9005, cust: 'C7', rider: 'R2', stage: 'arrived', method: 'cash', bags: 1, age: 50, zone: spintex, pendingRevised: true },
    { k: 'B06', seq: 9006, cust: 'C8', rider: 'R2', stage: 'paycollected', method: 'cash', bags: 1, age: 70, zone: spintex },
    { k: 'B07', seq: 9007, cust: 'C9', rider: 'R3', stage: 'heading', method: 'hubtel', bags: 1, age: 160, zone: adenta, trip: 'T2' },
    { k: 'B08', seq: 9008, cust: 'C1', rider: 'R6', stage: 'inprogress', method: 'hubtel', bags: 2, age: 90, zone: adenta },
    { k: 'B09', seq: 9009, cust: 'C4', rider: 'R1', stage: 'completed', method: 'cash', bags: 1, age: 1500, zone: adenta, trip: 'T1', rating: [5, 'Quick and polite.'] },
    { k: 'B10', seq: 9010, cust: 'C1', rider: 'R1', stage: 'completed', method: 'hubtel', bags: 1, age: 2900, zone: adenta, trip: 'T1', rating: [4, 'Good service.'] },
    { k: 'B11', seq: 9011, cust: 'C5', rider: 'R2', stage: 'completed', method: 'hubtel', bags: 1, age: 2950, zone: spintex, trip: 'T6', rating: [5, 'Arrived on time.'] },
    { k: 'B12', seq: 9012, cust: 'C7', rider: 'R5', stage: 'completed', method: 'cash', bags: 1, age: 4300, zone: spintex, trip: 'T8', rating: [3, 'A bit late.'] },
    { k: 'B13', seq: 9013, cust: 'C8', rider: 'R5', stage: 'completed', method: 'cash', bags: 1, age: 5800, zone: spintex, trip: 'T8', rating: [4, 'Fine.'] },
    { k: 'B14', seq: 9014, cust: 'C5', rider: 'R4', stage: 'completed', method: 'hubtel', bags: 2, age: 4400, zone: spintex, trip: 'T7', revised: true, kg: 24, rating: [5, 'Fair revised price, thanks.'] },
    { k: 'B15', seq: 9015, cust: 'C10', rider: 'R6', stage: 'completed', method: 'hubtel', bags: 3, age: 7200, zone: adenta, trip: 'T9', rating: [5, 'Great for our office.'] },
    { k: 'B16', seq: 9016, cust: 'C6', rider: 'R2', stage: 'heading', method: 'hubtel', bags: 1, age: 200, zone: spintex, trip: 'T3' },
    { k: 'B17', seq: 9017, cust: 'C9', rider: 'R4', stage: 'heading', method: 'hubtel', bags: 2, age: 240, zone: spintex, trip: 'T4' },
    { k: 'B18', seq: 9018, cust: 'C2', rider: 'R3', stage: 'cancelled', method: 'cash', bags: 1, age: 400, zone: adenta, cancelFee: 'due', moved: true },
    { k: 'B19', seq: 9019, cust: 'C4', stage: 'cancelled', method: 'hubtel', bags: 1, age: 600, zone: adenta, refund: 'pending' },
    { k: 'B20', seq: 9020, cust: 'C6', stage: 'expired', method: 'cash', bags: 1, age: 300, zone: spintex },
    { k: 'B21', seq: 9021, cust: 'C8', stage: 'paused', method: 'cash', bags: 1, age: 150, zone: adenta },
    { k: 'B22', seq: 9022, cust: 'C3', rider: 'R3', stage: 'completed', method: 'hubtel', bags: 1, age: 3200, zone: adenta, receivable: true, rating: [4, 'OK.'] },
    { k: 'B23', seq: 9023, cust: 'C7', rider: 'R6', stage: 'cancelled', method: 'hubtel', bags: 1, age: 1800, zone: adenta, refund: 'processing' },
    { k: 'B24', seq: 9024, cust: 'C3', rider: 'R1', stage: 'cancelled', method: 'cash', bags: 1, age: 2100, zone: adenta, cancelFee: 'waived', moved: true },
    { k: 'B25', seq: 9025, cust: 'C8', stage: 'expired', method: 'hubtel', bags: 1, age: 1900, zone: spintex, refund: 'auto' },
    { k: 'B26', seq: 9026, cust: 'C2', rider: 'R6', stage: 'awaiting', method: 'hubtel', bags: 1, age: 110, zone: adenta, momoPending: true },
  ];
  const bid = (k: string) => oid(`booking:${k}`);
  const jobNo = (b: B) => `BB-${dayOf(b.age)}-${b.seq}`;
  const bkOf = (k: string) => BK.find(b => b.k === k)!;
  const custOf = (k: string) => C.find(c => c.k === k)!;
  const POST_PAY: Stage[] = ['paycollected', 'heading', 'inprogress', 'completed'];
  const ASSIGNED: Stage[] = ['accepted', 'arrived', 'paycollected', 'heading', 'inprogress', 'awaiting', 'completed'];
  const price = (b: B) => b.bags * PRICE;
  const finalBags = (b: B) => (b.revised ? 2 : b.bags);
  const finalPrice = (b: B) => finalBags(b) * PRICE;
  const quoteId = (b: B, kind: string) => oid(`quote:${b.k}:${kind}`);

  const STATUS_OF: Record<Stage, string> = {
    searching: 'pending', offered: 'pending', accepted: 'accepted', arrived: 'arrived_pickup', paycollected: 'payment_collected',
    heading: 'heading_to_station', inprogress: 'in_progress', awaiting: 'awaiting_payment', completed: 'completed',
    cancelled: 'cancelled', expired: 'pending', paused: 'pending',
  };
  const tripOf = (b: B) => (b.trip ? oid(`trip:${b.trip}`) : undefined);
  const TRIPS: Record<string, { rider: string; station: any; status: 'verified' | 'flagged'; bookings: string[]; checks: string[]; severity?: string; reason?: string; dwell: number; photoAge?: number; disputed?: number }> = {
    T1: { rider: 'R1', station: stPantang, status: 'verified', bookings: ['B09', 'B10'], checks: [], dwell: 420 },
    T2: { rider: 'R3', station: stPantang, status: 'flagged', bookings: ['B07'], checks: ['SHORT_DWELL'], severity: 'minor', dwell: 25, disputed: 1500 },
    T3: { rider: 'R2', station: stSpintex, status: 'flagged', bookings: ['B16'], checks: ['LATE_UPLOAD_CAPTURED_ON_TIME'], severity: 'minor', dwell: 380, disputed: 3000 },
    T4: { rider: 'R4', station: stSpintex, status: 'flagged', bookings: ['B17'], checks: ['LATE_EVIDENCE'], severity: 'serious', reason: 'Photo timestamp is hours before arrival; possible reused evidence', dwell: 300, disputed: 3000 },
    T6: { rider: 'R2', station: stSpintex, status: 'verified', bookings: ['B11'], checks: [], dwell: 350 },
    T7: { rider: 'R4', station: stSpintex, status: 'verified', bookings: ['B14'], checks: [], dwell: 500 },
    T8: { rider: 'R5', station: stAchimota, status: 'verified', bookings: ['B12', 'B13'], checks: [], dwell: 610 },
    T9: { rider: 'R6', station: stPantang, status: 'verified', bookings: ['B15'], checks: [], dwell: 390 },
  };
  const txnId = (b: B) => oid(`txn:pay:${b.k}`);

  for (const b of BK) {
    const cust = custOf(b.cust);
    const jitter = (n: number) => ((b.seq * 37 + n * 11) % 40) / 10000;
    const pickup = pt(cust.area[0] + jitter(1), cust.area[1] + jitter(2));
    const reqAt = ago(b.age);
    const at = (m: number) => new Date(reqAt.getTime() + m * 60_000);
    const assigned = ASSIGNED.includes(b.stage);
    const paidMomoUpfront = b.method === 'hubtel' && !b.momoPending && b.stage !== 'paused';
    const isPaid = (b.method === 'hubtel' && !b.momoPending && !b.receivable) || (b.method === 'cash' && POST_PAY.includes(b.stage));
    const stationFor = b.trip ? TRIPS[b.trip].station : undefined;
    const riderZ = b.rider ? riderZone(b.rider) : undefined;
    const fp = b.stage === 'cancelled' ? price(b) : finalPrice(b);
    const searchLive = b.stage === 'searching' || b.stage === 'offered';
    const eventsN = 0;
    void eventsN;
    await put('booking', bid(b.k), {
      jobNumber: jobNo(b),
      bagCount: finalBags(b),
      quoteId: quoteId(b, b.revised ? 'revised' : 'initial'),
      pendingQuoteId: b.pendingRevised ? quoteId(b, 'revised') : undefined,
      pendingQuoteUntil: b.pendingRevised ? ahead(180) : undefined,
      userId: cid(b.cust),
      riderId: b.rider && assigned ? rid(b.rider) : b.rider && b.stage === 'cancelled' ? rid(b.rider) : undefined,
      status: STATUS_OF[b.stage],
      cancellationReason:
        b.stage === 'cancelled'
          ? b.cancelFee
            ? 'Customer cancelled after the rider arrived'
            : b.refund === 'processing'
              ? 'Rider could not reach the pickup point'
              : 'Customer changed plans'
          : undefined,
      wasteCategory: ['general', 'plastic', 'organic', 'paper'][b.seq % 4],
      wasteImages: [`https://demo.borla.test/waste/${b.k.toLowerCase()}.jpg`],
      binSize: 'Standard bag (up to 13 kg)',
      binQuantity: finalBags(b),
      wasteSize: b.kg ?? b.bags * 11,
      pickupLocation: pickup,
      pickupAddress: cust.address,
      dropoffLocation: stationFor ? stationFor.location : undefined,
      dropoffAddress: stationFor ? stationFor.name : undefined,
      stationId: stationFor?.id,
      disposalTripId: tripOf(b),
      vehicleType: b.rider ? R.find(r => r.k === b.rider)?.vehicle : undefined,
      estimatedDistance: assigned ? 2 + (b.seq % 5) : undefined,
      estimatedTime: assigned ? `${10 + (b.seq % 4) * 5}-${20 + (b.seq % 4) * 5} m` : undefined,
      paymentMethod: b.method,
      price: ghs(fp),
      pricePesewas: fp,
      currency: 'GHS',
      paymentReceivable: b.receivable ? true : undefined,
      isPaid,
      paidAt: isPaid ? (b.method === 'hubtel' ? at(1) : at(24)) : undefined,
      isPaidByCustomer: b.method === 'cash' ? POST_PAY.includes(b.stage) : isPaid,
      isPaidByCustomerAt: isPaid ? (b.method === 'hubtel' ? at(1) : at(24)) : undefined,
      isRefunded: b.refund === 'auto',
      refundedAt: b.refund === 'auto' ? at(240) : undefined,
      arrivedAtPickup: ['arrived', 'paycollected', 'heading', 'inprogress', 'awaiting', 'completed'].includes(b.stage) || b.cancelFee ? at(18) : undefined,
      garbageCollectedAt: ['paycollected', 'heading', 'inprogress', 'awaiting', 'completed'].includes(b.stage) ? at(22) : undefined,
      paymentCollectedAt: POST_PAY.includes(b.stage) ? at(24) : undefined,
      headingToStationAt: ['heading', 'completed'].includes(b.stage) && b.trip ? at(30) : undefined,
      riderSearchStatus:
        b.stage === 'paused' ? 'paused_review' : b.stage === 'expired' ? 'expired' : b.stage === 'cancelled' ? 'cancelled' : assigned ? 'accepted' : 'active',
      riderSearchCycle: 1,
      riderSearchStartedAt: reqAt,
      // Safe timers: no cron picks these jobs up while the owner tests (far-future or null).
      riderSearchExpiresAt: searchLive ? ahead(60 * 24 * 3) : b.stage === 'expired' ? at(120) : b.stage === 'paused' ? ahead(60 * 24 * 3) : undefined,
      nextRiderSearchAt: undefined,
      notifiedRiderIds: searchLive ? [rid('R2'), rid('R4')] : [],
      riderEtaAt: ['accepted', 'arrived'].includes(b.stage) ? ahead(60 * 4) : undefined,
      originalEtaAt: ['accepted', 'arrived'].includes(b.stage) ? ahead(60 * 4) : undefined,
      expiredUnassignedAt: b.stage === 'expired' ? at(120) : undefined,
      riderAcceptLocation: b.moved && b.rider ? pt(R.find(r => r.k === b.rider)!.loc[0], R.find(r => r.k === b.rider)!.loc[1]) : undefined,
      riderFirstMovedAt: b.moved ? at(8) : undefined,
      riderMovedDistanceM: b.moved ? 1250 + b.seq : undefined,
      reassignmentPausedAt: b.stage === 'paused' ? ago(70) : undefined,
      reassignmentPauseReason: b.stage === 'paused' ? '3 different riders dropped this job' : undefined,
      resumeCount: b.stage === 'paused' ? 1 : 0,
      pauseHistory:
        b.stage === 'paused'
          ? [
              { pausedAt: ago(130).toISOString(), reason: '3 different riders dropped this job', droppedRiderIds: [rid('R1'), rid('R3'), rid('R6')], resumedAt: ago(100).toISOString(), resumedById: staffId('DSP'), note: 'Retry after rider coverage improved', newExpiresAt: ahead(60 * 24 * 3).toISOString() },
              { pausedAt: ago(70).toISOString(), reason: '3 different riders dropped this job', droppedRiderIds: [rid('R1'), rid('R3'), rid('R6')] },
            ]
          : [],
      requestedAt: reqAt,
      acceptedAt: assigned ? at(4) : undefined,
      completedAt: b.stage === 'completed' ? at(70) : undefined,
      cancelledAt: b.stage === 'cancelled' ? at(b.cancelFee ? 30 : 12) : undefined,
      createdAt: reqAt,
    });
    void riderZ;
    void paidMomoUpfront;
    void fp;
  }
  // Rating rows
  for (const b of BK.filter(x => x.rating)) {
    await put('rating', oid(`rating:${b.k}`), { bookingId: bid(b.k), rating: b.rating![0], feedback: b.rating![1], createdAt: ago(b.age - 80) });
  }

  // Quotes
  for (const b of BK) {
    const decidedAt = new Date(ago(b.age).getTime() + 60_000);
    const common = { bookingId: bid(b.k), unitPricePesewas: PRICE, currency: 'GHS', commissionBps: 2500, taxBps: 0, proposedById: cid(b.cust), proposedByRole: 'customer', createdAt: ago(b.age) };
    await put('jobQuote', quoteId(b, 'initial'), {
      ...common, kind: 'initial', bagCount: b.bags, totalPesewas: price(b),
      status: b.revised ? 'superseded' : 'accepted', decidedById: cid(b.cust), decidedAt,
    });
    if (b.revised || b.pendingRevised) {
      const revBags = b.revised ? 2 : 2;
      await put('jobQuote', quoteId(b, 'revised'), {
        ...common, kind: 'revised', bagCount: revBags, totalPesewas: revBags * PRICE,
        proposedById: rid(b.rider!), proposedByRole: 'rider', createdAt: ago(b.age - 20),
        status: b.revised ? 'accepted' : 'proposed',
        decidedById: b.revised ? cid(b.cust) : undefined, decidedAt: b.revised ? ago(b.age - 25) : undefined,
        reason: 'Waste weighs about 24 kg (above 13 kg per bag): two standard bags',
        photos: [`https://demo.borla.test/quotes/${b.k.toLowerCase()}.jpg`],
      });
    }
  }

  // Job events (append-only, sequence per booking)
  type Ev = [string, number, string, string | null, string | null, string?, any?];
  const eventsFor = (b: B): Ev[] => {
    const cust = 'customer';
    const ev: Ev[] = [['job.created', 0, cust, null, 'pending', undefined, { bagCount: b.bags, totalPesewas: price(b), method: b.method }]];
    if (b.method === 'hubtel' && !b.momoPending && b.stage !== 'paused') ev.push(['job.paid_online', 1, cust, null, null]);
    if (b.stage === 'offered' || b.stage === 'searching') ev.push(['job.offer_created', 1, 'system', null, null, undefined, { riderId: b.stage === 'offered' ? rid('R2') : undefined }]);
    if (b.stage === 'paused') {
      for (const r of ['R1', 'R3', 'R6']) {
        ev.push(['job.offer_created', 2, 'system', null, null, undefined, { riderId: rid(r) }]);
        ev.push(['job.rider_released', 12, 'rider', 'accepted', 'pending', 'Rider released the job', { riderId: rid(r) }]);
      }
      ev.push(['job.reassignment_paused', 40, 'system', 'pending', 'pending', '3 different riders dropped this job']);
      ev.push(['job.reassignment_resumed', 70, 'staff', 'pending', 'pending', 'Retry after rider coverage improved']);
      ev.push(['job.reassignment_paused', 90, 'system', 'pending', 'pending', '3 different riders dropped this job']);
    }
    if (b.stage === 'expired') {
      ev.push(['job.offer_expired', 20, 'system', null, null]);
      ev.push(['job.search_expired', 120, 'system', 'pending', 'pending']);
      ev.push(['job.expired_unassigned', 120, 'system', 'pending', 'pending', 'Matching window over; no rider accepted']);
      if (b.refund === 'auto') ev.push(['job.refund_requested', 121, 'system', null, null, 'Automatic refund: paid job ended unassigned']);
    }
    if (ASSIGNED.includes(b.stage) || (b.stage === 'cancelled' && b.rider)) {
      ev.push(['job.offer_created', 2, 'system', null, null, undefined, { riderId: rid(b.rider!) }]);
      ev.push(['job.accepted', 4, 'rider', 'pending', 'accepted']);
      ev.push(['job.eta_set', 4, 'system', null, null]);
    }
    if (b.pendingRevised) ev.push(['job.quote_revised', 30, 'rider', null, null, 'Waste above 13 kg per bag']);
    if (b.revised) {
      ev.push(['job.quote_revised', 20, 'rider', null, null, 'Waste weighs about 24 kg']);
      ev.push(['job.quote_accepted', 25, cust, null, null]);
    }
    if (['arrived', 'paycollected', 'heading', 'inprogress', 'awaiting', 'completed'].includes(b.stage) || b.cancelFee) ev.push(['job.arrived_pickup', 18, 'rider', 'accepted', 'arrived_pickup']);
    if (['paycollected', 'heading', 'inprogress', 'awaiting', 'completed'].includes(b.stage)) ev.push(['job.collected', 22, 'rider', 'arrived_pickup', 'payment_collected']);
    if (b.method === 'cash' && POST_PAY.includes(b.stage)) ev.push(['job.cash_declared', 23, 'rider', null, null]);
    if (POST_PAY.includes(b.stage)) {
      ev.push(['job.payment_confirmed', 24, 'system', null, null]);
      ev.push(['job.payment_allocated', 24, 'system', null, null, undefined, { method: b.receivable ? 'receivable' : b.method === 'cash' ? 'cash' : 'momo' }]);
    }
    if (b.receivable) ev.push(['job.customer_receivable_opened', 36, 'system', null, null, 'MoMo failed after pickup; 10 minute retry window over']);
    if (b.stage === 'awaiting') ev.push(['job.status_changed', 60, 'rider', 'in_progress', 'awaiting_payment']);
    if (b.trip) {
      ev.push(['job.heading_to_station', 30, 'rider', 'payment_collected', 'heading_to_station']);
      ev.push(['job.disposal_started', 35, 'rider', null, null]);
      const t = TRIPS[b.trip];
      if (t.status === 'verified') ev.push(['job.disposal_verified', 60, 'system', null, null]);
      else ev.push(['job.disposal_flagged', 60, t.severity === 'serious' ? 'staff' : 'system', null, null, `Flagged for review: ${t.checks.join(', ')}`]);
      if (t.status === 'verified') ev.push(['job.payout_eligible', 61, 'system', null, null]);
    }
    if (b.stage === 'completed') ev.push(['job.completed', 70, 'rider', 'heading_to_station', 'completed']);
    if (b.stage === 'cancelled') ev.push(['job.cancelled', b.cancelFee ? 30 : 12, b.refund === 'processing' ? 'staff' : cust, null, 'cancelled', b.refund === 'processing' ? 'Rider could not reach the pickup point' : 'Customer cancelled']);
    if (b.refund === 'pending' || b.refund === 'processing') ev.push(['job.refund_requested', b.refund === 'pending' ? 14 : 20, 'staff', null, null, 'Refund requested']);
    return ev;
  };
  for (const b of BK) {
    const evs = eventsFor(b);
    const base = ago(b.age).getTime();
    for (let i = 0; i < evs.length; i++) {
      const [type, off, actor, from, to, reason, data] = evs[i];
      await put('jobEvent', oid(`event:${b.k}:${i + 1}`), {
        bookingId: bid(b.k),
        jobNumber: jobNo(b),
        seq: i + 1,
        type,
        fromStatus: from,
        toStatus: to,
        actorType: actor,
        actorId: actor === 'customer' ? cid(b.cust) : actor === 'rider' && b.rider ? rid(b.rider) : actor === 'staff' ? staffId('DSP') : undefined,
        source: actor === 'system' ? 'system' : 'api',
        correlationId: `demo-${jobNo(b)}-${i + 1}`,
        reason,
        data,
        createdAt: new Date(base + off * 60_000 + i * 1000),
      });
    }
    if (APPLY) await prisma.booking.updateMany({ where: { id: bid(b.k), eventSeq: null }, data: { eventSeq: evs.length } });
  }

  // Offers (dispatch screens)
  const offer = (k: string, riderK: string, status: string, n: number, extra: Record<string, any> = {}) =>
    put('jobOffer', oid(`offer:${k}:${riderK}:${n}`), {
      bookingId: bid(k), jobNumber: jobNo(bkOf(k)), riderId: rid(riderK), zoneId: bkOf(k).zone.id, searchCycle: 1, wave: n, rank: n,
      status, distanceKm: 1.2 + n, loadBags: bkOf(k).bags, timeoutSeconds: 30, offeredAt: ago(bkOf(k).age - n), expiresAt: ahead(60 * 24 * 3),
      eligibility: { considered: [rid('R2'), rid('R4')], excluded: [{ riderId: rid('R3'), reason: 'VEHICLE_FULL' }, { riderId: rid('R5'), reason: 'OFFLINE' }] },
      ...extra,
    });
  await offer('B02', 'R4', 'expired', 1, { respondedAt: ago(5), expiresAt: ago(5), reason: 'No answer in 30 s' });
  await offer('B02', 'R2', 'pending', 2);
  await offer('B01', 'R1', 'declined', 1, { respondedAt: ago(10), expiresAt: ago(10), reason: 'Too far' });
  for (const [k, r] of [['B03', 'R1'], ['B04', 'R6'], ['B05', 'R2'], ['B06', 'R2']] as const) await offer(k, r, 'accepted', 1, { respondedAt: ago(bkOf(k).age - 4), expiresAt: ago(bkOf(k).age - 4) });
  for (const [i, r] of (['R1', 'R3', 'R6'] as const).entries()) {
    await offer('B21', r, 'released', i + 1, { respondedAt: ago(130 - i * 10), expiresAt: ago(130 - i * 10), reason: 'Rider dropped the job' });
  }

  // ============================================================ DISPOSAL TRIPS
  for (const [tk, t] of Object.entries(TRIPS)) {
    const bs = t.bookings.map(bkOf);
    const arrival = [t.station.location.coordinates[0] + 0.0003, t.station.location.coordinates[1] - 0.0002];
    const startedAt = ago(bs[0].age - 30);
    const arrivedAt = new Date(startedAt.getTime() + 25 * 60_000);
    const photoAt = new Date(arrivedAt.getTime() + t.dwell * 1000);
    const late = t.checks.some(c => c.startsWith('LATE'));
    const verified = t.status === 'verified';
    await put('disposalTrip', oid(`trip:${tk}`), {
      riderId: rid(t.rider), stationId: t.station.id, zoneId: t.station.zoneId, status: t.status,
      bookingIds: bs.map(b => bid(b.k)), jobNumbers: bs.map(jobNo), bagCount: bs.reduce((n, b) => n + finalBags(b), 0),
      startedAt, startLocation: pt(R.find(r => r.k === t.rider)!.loc[0], R.find(r => r.k === t.rider)!.loc[1]),
      arrivedAt, arrivalLocation: pt(arrival[0], arrival[1]), arrivalDistanceM: 41.5, geofenceRadiusM: 100,
      photoUrl: `https://demo.borla.test/disposal/${tk.toLowerCase()}-photo.jpg`, photoAt, photoUploadedAt: photoAt,
      photoCapturedAt: late && t.checks[0] === 'LATE_EVIDENCE' ? new Date(arrivedAt.getTime() - 3 * 3600_000) : photoAt,
      photoLocation: pt(arrival[0], arrival[1]), deviceClockOffsetS: 2,
      receiptUrl: verified ? `https://demo.borla.test/disposal/${tk.toLowerCase()}-receipt.jpg` : undefined, receiptAt: verified ? photoAt : undefined,
      validation: { checkedAt: photoAt.toISOString(), distanceAtPhotoM: 38.2, dwellSeconds: t.dwell, deviceClockOffsetS: 2, photoCapturedAt: photoAt.toISOString(), receiptProvided: verified, failed: t.checks },
      flagSeverity: t.severity, flagReason: verified ? undefined : t.reason ?? `Flagged for review by automatic checks: ${t.checks.join(', ')}`,
      flaggedById: t.severity === 'serious' ? staffId('RFM') : undefined, flaggedAt: verified ? undefined : photoAt,
      disputedAmountPesewas: t.disputed, reviewDueAt: verified ? undefined : ahead(t.severity === 'serious' ? 240 : 15),
      verifiedAt: verified ? photoAt : undefined, verifiedBy: verified ? 'system' : undefined,
      resumedAt: verified ? new Date(photoAt.getTime() + 5 * 60_000) : undefined,
      createdAt: startedAt,
    });
  }

  // ======================================================= MONEY: TRANSACTIONS
  const momoTxn = async (b: B, status: string) => {
    const pesewas = b.stage === 'cancelled' ? price(b) : finalPrice(b);
    const split = splitJobPrice(pesewas, 2500, 0);
    await put('transaction', txnId(b), {
      userId: cid(b.cust), riderId: b.rider ? rid(b.rider) : undefined, bookingId: bid(b.k),
      amount: ghs(pesewas), amountPesewas: pesewas, commission: ghs(split.commissionPesewas), commissionPesewas: split.commissionPesewas,
      comissionPercentage: 25, riderEarnings: ghs(split.riderSharePesewas), riderSharePesewas: split.riderSharePesewas, currency: 'GHS',
      type: 'RIDE_PAYMENT', status,
      clientReference: `demo-cr-${b.k}`, reference: `demo-ref-${b.k}`,
      hubtelId: status === 'success' ? `demo-hubtel-${1000 + b.seq}` : undefined,
      checkoutId: `demo-checkout-${b.k}`, salesInvoiceId: status === 'success' ? `demo-inv-${b.seq}` : undefined,
      description: `Demo MoMo payment ${jobNo(b)}`, createdAt: ago(b.age - 1),
    });
  };
  const cashTxn = async (b: B) => {
    const split = splitJobPrice(finalPrice(b), 2500, 0);
    await put('transaction', oid(`txn:cash:${b.k}`), {
      userId: cid(b.cust), riderId: rid(b.rider!), bookingId: bid(b.k), amount: ghs(finalPrice(b)), amountPesewas: finalPrice(b),
      commission: ghs(split.commissionPesewas), commissionPesewas: split.commissionPesewas, comissionPercentage: 25,
      riderEarnings: ghs(split.riderSharePesewas), riderSharePesewas: split.riderSharePesewas, currency: 'GHS',
      type: 'RIDE_PAYMENT', status: 'success', clientReference: `demo-cr-cash-${b.k}`, reference: `demo-ref-cash-${b.k}`,
      description: `Demo rider-collected cash ${jobNo(b)}`, createdAt: ago(b.age - 24),
    });
  };
  for (const b of BK) {
    if (b.method === 'hubtel') {
      if (b.momoPending) await momoTxn(b, 'pending');
      else if (b.stage !== 'paused' && !b.receivable) await momoTxn(b, 'success');
      else if (b.receivable) await momoTxn(b, 'failed');
    } else if (b.method === 'cash' && POST_PAY.includes(b.stage)) await cashTxn(b);
  }
  const topups: [string, string, number, string][] = [
    ['R1', 'a', 15000, 'success'], ['R2', 'a', 8000, 'success'], ['R3', 'a', 5000, 'success'], ['R4', 'a', 800, 'success'],
    ['R6', 'a', 20000, 'success'], ['R4', 'b', 2000, 'pending'], ['R1', 'mistake', 1000, 'success'],
  ];
  const topupId = (r: string, n: string) => oid(`txn:topup:${r}:${n}`);
  for (const [r, n, amt, status] of topups) {
    await put('transaction', topupId(r, n), {
      userId: rid(r), riderId: rid(r), walletId: oid(`wallet:${r}`), amount: ghs(amt), amountPesewas: amt, currency: 'GHS', type: 'TOPUP', status,
      clientReference: `demo-cr-topup-${r}-${n}`, reference: `demo-ref-topup-${r}-${n}`,
      hubtelId: status === 'success' ? `demo-hubtel-top-${r}-${n}` : undefined, checkoutId: `demo-checkout-top-${r}-${n}`,
      description: n === 'mistake' ? 'Demo top-up entered by mistake (reversed by correction)' : 'Demo operating wallet top-up (MoMo)', createdAt: ago(60 * 24 * 12),
    });
  }
  const wds: { r: string; n: string; amt: number; status: string; fee: number }[] = [
    { r: 'R1', n: 'paid', amt: 2000, status: 'success', fee: 50 },
    { r: 'R4', n: 'pending', amt: 1000, status: 'pending', fee: 0 },
    { r: 'R2', n: 'failed', amt: 1000, status: 'failed', fee: 0 },
  ];
  const wdId = (w: { r: string; n: string }) => oid(`txn:wd:${w.r}:${w.n}`);
  for (const w of wds) {
    await put('transaction', wdId(w), {
      userId: rid(w.r), riderId: rid(w.r), walletId: oid(`wallet:${w.r}`), amount: ghs(w.amt), amountPesewas: w.amt, currency: 'GHS', type: 'WITHDRAWAL',
      status: w.status, clientReference: `demo-cr-wd-${w.r}-${w.n}`, reference: `demo-ref-wd-${w.r}-${w.n}`,
      hubtelId: w.status === 'success' ? `demo-hubtel-wd-${w.r}` : undefined, checkoutId: undefined,
      description: `Demo withdrawal ${w.n} (MoMo payout)`, createdAt: ago(60 * 24 * (w.n === 'pending' ? 0 : 2)),
    });
  }

  // ===================================================== COMMISSION RESERVATIONS
  const reservations: { b: string; r: string }[] = [{ b: 'B03', r: 'R1' }, { b: 'B05', r: 'R2' }, { b: 'B06', r: 'R2' }];
  const resId = (b: string) => oid(`reservation:${b}`);

  // ============================================================ LEDGER POSTINGS
  if (APPLY) {
    const sys = { type: 'system' as const };
    // 1. Rider top-ups (operating wallet).
    for (const [r, n, amt, status] of topups) {
      if (status !== 'success') continue;
      await ledgerTransaction(tx => postTopUp(tx, { riderId: rid(r), transactionId: topupId(r, n), amountPesewas: amt }));
    }
    // 2. Customer payments held (MoMo, paid upfront), commission reservations, job allocations.
    const order = [...BK].sort((a, b) => b.age - a.age);
    for (const b of order) {
      const booking = {
        id: bid(b.k), userId: cid(b.cust), riderId: b.rider ? rid(b.rider) : null, jobNumber: jobNo(b),
        pricePesewas: b.stage === 'cancelled' ? price(b) : finalPrice(b), quoteId: quoteId(b, b.revised ? 'revised' : 'initial'),
      };
      const paidUpfront = b.method === 'hubtel' && !b.momoPending && !b.receivable && b.stage !== 'paused';
      const allocate = POST_PAY.includes(b.stage);
      if (paidUpfront && !allocate) {
        await ledgerTransaction(tx =>
          postMomoReceived(tx, { bookingId: booking.id, customerId: booking.userId, transactionId: txnId(b), amountPesewas: booking.pricePesewas, actor: sys }),
        );
      }
      const res = reservations.find(x => x.b === b.k);
      if (res) {
        const split = splitJobPrice(booking.pricePesewas, 2500, 0);
        await ledgerTransaction(async tx => {
          const exists = await tx.commissionReservation.findUnique({ where: { id: resId(b.k) } });
          if (exists) return;
          const available = await tx.ledgerAccount.findUnique({ where: { id: `rider:${rid(res.r)}:OPERATING_AVAILABLE:GHS` } });
          const reserved = Math.max(0, Math.min(available?.balancePesewas ?? 0, split.commissionPesewas));
          await tx.commissionReservation.create({
            data: { id: resId(b.k), bookingId: booking.id, riderId: rid(res.r), requiredPesewas: split.commissionPesewas, reservedPesewas: reserved, status: 'active', createdAt: ago(b.age - 4) },
          });
          await postJournal(tx, {
            id: `reserve:${resId(b.k)}`, kind: LEDGER_KIND.reservation, bookingId: booking.id, riderId: rid(res.r),
            actor: { type: 'rider', id: rid(res.r) },
            legs: [
              { account: riderAccount(ACCOUNT.operatingAvailable, rid(res.r)), side: 'DEBIT', amountPesewas: reserved },
              { account: riderAccount(ACCOUNT.operatingReserved, rid(res.r)), side: 'CREDIT', amountPesewas: reserved },
            ],
          });
        });
      }
      if (allocate || b.receivable) {
        const method = b.receivable ? 'receivable' : b.method === 'cash' ? 'cash' : 'momo';
        await ledgerTransaction(tx =>
          allocateJob(tx, { booking, method, transactionId: method === 'momo' ? txnId(b) : null, actor: sys }),
        );
      }
    }
    // 3. Disposal flags hold only the disputed amount.
    for (const [, t] of Object.entries(TRIPS)) {
      if (t.status !== 'flagged') continue;
      for (const k of t.bookings) {
        await ledgerTransaction(tx => holdDisputedAmount(tx, bid(k), `Disposal flag: ${t.checks.join(', ')}`, { type: 'system' }, t.disputed ?? null));
      }
    }
    // 4. Withdrawals: paid, pending, failed (reversed).
    for (const w of wds) {
      const ref = { riderId: rid(w.r), transactionId: wdId(w), amountPesewas: w.amt };
      await ledgerTransaction(tx => holdWithdrawal(tx, ref));
      if (w.status === 'success') await ledgerTransaction(tx => completeWithdrawal(tx, { ...ref, feePesewas: w.fee }));
      if (w.status === 'failed') await ledgerTransaction(tx => failWithdrawal(tx, ref));
    }
  }

  // ========================================================= REFUNDS / APPROVALS
  const apprId = (k: string) => oid(`approval:${k}`);
  const approval = (k: string, d: Record<string, any>) =>
    put('approvalRequest', apprId(k), {
      currency: 'GHS', idempotencyKey: `demo-${k}`, status: 'PENDING', founderRequired: false, createdAt: ago(60 * 5), ...d,
    });

  // B19: manual refund waiting for approval.
  await put('refund', `refund:${bid('B19')}:manual:1`, {
    bookingId: bid('B19'), jobNumber: jobNo(bkOf('B19')), customerId: cid('C4'), transactionId: txnId(bkOf('B19')), kind: 'manual',
    amountPesewas: 4000, status: 'pending_approval', reason: 'Customer cancelled after paying; job never assigned', requestedById: staffId('FAN'),
    approvalRequestId: apprId('refund-b19'), createdAt: ago(300),
  });
  await approval('refund-b19', {
    type: 'refund.manual', payload: { refundId: `refund:${bid('B19')}:manual:1`, bookingId: bid('B19') }, amountPesewas: 4000, entityType: 'refund',
    entityId: `refund:${bid('B19')}:manual:1`, makerId: staffId('FAN'), makerRole: 'sub_admin', makerReason: 'Customer cancelled after paying; job never assigned', createdAt: ago(300),
  });
  // B23: approved and executed; refund processing (provider calls are off, Finance marks it paid by hand).
  await put('refund', `refund:${bid('B23')}:manual:1`, {
    bookingId: bid('B23'), jobNumber: jobNo(bkOf('B23')), customerId: cid('C7'), transactionId: txnId(bkOf('B23')), kind: 'manual',
    amountPesewas: 4000, status: 'processing', reason: 'Rider could not reach the pickup point', requestedById: staffId('FAN'), decidedById: staffId('FAP'),
    approvalRequestId: apprId('refund-b23'), createdAt: ago(1500),
  });
  await approval('refund-b23', {
    type: 'refund.manual', payload: { refundId: `refund:${bid('B23')}:manual:1`, bookingId: bid('B23') }, amountPesewas: 4000, entityType: 'refund',
    entityId: `refund:${bid('B23')}:manual:1`, makerId: staffId('FAN'), makerRole: 'sub_admin', makerReason: 'Rider could not reach the pickup point',
    status: 'EXECUTED', checkerId: staffId('FAP'), checkerRole: 'sub_admin', decisionReason: 'Verified with the rider', decidedAt: ago(1400), executedAt: ago(1400),
    executionClaimedAt: ago(1400), executionResult: { refundId: `refund:${bid('B23')}:manual:1`, status: 'processing' }, createdAt: ago(1500),
  });
  // B25: automatic refund of a paid job that ended unassigned (CD-40), paid.
  await put('refund', `refund:${bid('B25')}:auto_unassigned:1`, {
    bookingId: bid('B25'), jobNumber: jobNo(bkOf('B25')), customerId: cid('C8'), transactionId: txnId(bkOf('B25')), kind: 'auto_unassigned',
    amountPesewas: 4000, status: 'succeeded', reason: 'Paid job ended unassigned: automatic full refund', requestedById: 'system', decidedById: 'system',
    providerReference: 'demo-refund-ref-0001', createdAt: ago(1780), completedAt: ago(1770),
  });
  if (APPLY) {
    const staffActor = { type: 'staff' as const, id: staffId('FAP') };
    await ledgerTransaction(tx =>
      postRefundApproved(tx, { refundId: `refund:${bid('B23')}:manual:1`, bookingId: bid('B23'), customerId: cid('C7'), amountPesewas: 4000, actor: staffActor }),
    );
    const auto = { refundId: `refund:${bid('B25')}:auto_unassigned:1`, bookingId: bid('B25'), customerId: cid('C8'), amountPesewas: 4000, actor: { type: 'system' as const } };
    await ledgerTransaction(tx => postRefundApproved(tx, auto));
    await ledgerTransaction(tx => postRefundPaid(tx, auto));
  }

  // Cancellation charges: one due, one waived.
  await put('cancellationCharge', `cfee:${bid('B18')}`, {
    bookingId: bid('B18'), jobNumber: jobNo(bkOf('B18')), customerId: cid('C2'), riderId: rid('R3'), amountPesewas: 1000, status: 'due', acknowledgedAt: ago(401), createdAt: ago(370),
  });
  await put('cancellationCharge', `cfee:${bid('B24')}`, {
    bookingId: bid('B24'), jobNumber: jobNo(bkOf('B24')), customerId: cid('C3'), riderId: rid('R1'), amountPesewas: 1000, status: 'waived', acknowledgedAt: ago(2101),
    settledAt: ago(2000), settledById: staffId('CSA'), waiveReason: 'Rider confirmed the customer was not reachable by mistake', createdAt: ago(2070),
  });

  // Approvals in other states.
  await approval('writeoff-b12', {
    type: 'payout.writeoff', payload: { bookingId: bid('B12'), debtor: 'rider' }, amountPesewas: 1000, entityType: 'booking', entityId: bid('B12'),
    makerId: staffId('FAN'), makerRole: 'sub_admin', makerReason: 'Rider inactive 30 days; commission on this job unrecoverable', founderRequired: true, createdAt: ago(200),
  });
  await approval('setting-wallet-min', {
    type: 'settings.money',
    payload: { key: 'wallet.minimumOperatingBalance', zoneId: null, currentValue: 2000, currentVersion: 0, proposedValue: 2500, effectiveFrom: ahead(60 * 24).toISOString(), simulation: null },
    entityType: 'system_setting', entityId: 'wallet.minimumOperatingBalance', makerId: staffId('FAN'), makerRole: 'sub_admin', makerReason: 'Demo proposal: raise the rider wallet minimum to GHS 25 (not applied)', createdAt: ago(90),
  });
  await approval('override-b05', {
    type: 'pricing.override', payload: { bookingId: bid('B05'), proposedPricePesewas: 3000 }, amountPesewas: 3000, entityType: 'booking', entityId: bid('B05'),
    makerId: staffId('FAN'), makerRole: 'sub_admin', makerReason: 'Customer asked for a discount', status: 'REJECTED', checkerId: staffId('FAP'), checkerRole: 'sub_admin',
    decisionReason: 'No discount without a documented reason', decidedAt: ago(40), createdAt: ago(80),
  });
  await approval('legacy-r10', {
    type: 'ledger.legacy_opening',
    payload: { action: 'open', reviewId: `legacy:${oid('wallet:R10')}`, riderId: rid('R10'), walletId: oid('wallet:R10'), override: false, earningsPesewas: 0, depositsPesewas: 0, heldPesewas: 0, commissionOwedPesewas: 1500 },
    amountPesewas: 1500, entityType: 'legacy_balance_review', entityId: `legacy:${oid('wallet:R10')}`, makerId: staffId('FAN'), makerRole: 'sub_admin',
    makerReason: 'Legacy negative balance is commission owed', createdAt: ago(120),
  });
  // Ledger correction: approved and executed (reverses the mistaken top-up, through reverseJournal).
  const mistake = topupId('R1', 'mistake');
  await approval('correction-mistake', {
    type: 'ledger.correction', payload: { journalId: `topup:${mistake}` }, amountPesewas: 1000, entityType: 'ledger_journal', entityId: `topup:${mistake}`,
    makerId: staffId('FAN'), makerRole: 'sub_admin', makerReason: 'Top-up entered twice by mistake', status: 'EXECUTED', checkerId: staffId('FAP'), checkerRole: 'sub_admin',
    decisionReason: 'Confirmed duplicate', decidedAt: ago(600), executionClaimedAt: ago(600), executedAt: ago(600),
    executionResult: { journalId: `topup:${mistake}:rev` }, createdAt: ago(700),
  });
  if (APPLY) {
    await ledgerTransaction(tx =>
      reverseJournal(tx, `topup:${mistake}`, { reason: `Approval ${apprId('correction-mistake')}`, actor: { type: 'staff', id: staffId('FAP') } }),
    );
  }
  // Legacy balance review rows (rows only; nothing is posted).
  for (const l of legacy) {
    const wid = oid(`wallet:${l.k}`);
    const submitted = l.status === 'submitted';
    await put('legacyBalanceReview', `legacy:${wid}`, {
      walletId: wid, riderId: rid(l.k), ownerRole: 'rider', currency: 'GHS', legacyBalancePesewas: l.pesewas, conversionExact: true, history: l.history,
      unexplainedPesewas: l.pesewas - (l.history.topUpsPesewas + l.history.rideEarningsPesewas + l.history.bonusesPesewas - l.history.commissionPesewas - l.history.withdrawalsPesewas),
      status: l.status, classification: submitted ? { earningsPesewas: 0, depositsPesewas: 0, heldPesewas: 0, commissionOwedPesewas: 1500 } : undefined,
      note: submitted ? 'Legacy negative balance is commission owed' : undefined, preparedById: submitted ? staffId('FAN') : undefined,
      preparedAt: submitted ? ago(120) : undefined, approvalRequestId: submitted ? apprId('legacy-r10') : undefined,
      heldOutstandingPesewas: 0, releaseRequestIds: [], createdAt: ago(60 * 24 * 5),
    });
  }

  // ================================================================== SUPPORT
  const supporters: { k: string; user: string; staff: string; msgs: [string, string][] }[] = [
    { k: 'S1', user: cid('C4'), staff: 'CSA', msgs: [['u', 'My job BB was cancelled but money left my MoMo wallet.'], ['s', 'Sorry about that. I raised a refund request for Finance.'], ['u', 'Thank you.']] },
    { k: 'S2', user: cid('C2'), staff: 'CSA', msgs: [['u', 'I was charged a cancellation fee but the rider never came close.'], ['s', 'We are checking the rider GPS evidence.']] },
    { k: 'S3', user: cid('C3'), staff: 'CSA', msgs: [['u', 'My payment failed on the way, is the job cancelled?'], ['s', 'The job was completed; the amount is now a receivable. Please pay from the app.']] },
    { k: 'S4', user: rid('R3'), staff: 'CXS', msgs: [['u', 'The customer was not at the pickup point.'], ['s', 'Thanks, we have noted this on the job.']] },
    { k: 'S5', user: rid('R4'), staff: 'CSA', msgs: [['u', 'Why was part of my earnings put on hold?'], ['s', 'A disposal evidence flag is under review; only the disputed amount is held.']] },
    { k: 'S6', user: cid('C9'), staff: 'CSA', msgs: [['u', 'Can I change the pickup time?'], ['s', 'Yes, I moved it to tomorrow morning.']] },
    { k: 'S7', user: cid('C6'), staff: 'CXS', msgs: [['u', 'No rider accepted my pickup for hours.'], ['s', 'Sorry. The job expired unassigned; you can request it again.']] },
    { k: 'S8', user: cid('C1'), staff: 'CSA', msgs: [['u', 'How do I earn reward points?'], ['s', 'Complete pickups and refer friends; see Rewards in the app.']] },
  ];
  for (const [i, s] of supporters.entries()) {
    const chatId = oid(`chat:${s.k}`);
    await put('chat', chatId, { status: 'active', createdAt: ago(60 * 30 - i * 100) });
    await put('participants', oid(`part:${s.k}:u`), { chatId, userId: s.user });
    await put('participants', oid(`part:${s.k}:s`), { chatId, userId: staffId(s.staff) });
    for (const [j, [who, text]] of s.msgs.entries()) {
      await put('messages', oid(`msg:${s.k}:${j}`), {
        chatId, senderId: who === 'u' ? s.user : staffId(s.staff), receiverId: who === 'u' ? staffId(s.staff) : s.user, text, seen: who === 's' || i % 2 === 0,
        createdAt: ago(60 * 30 - i * 100 - (s.msgs.length - j) * 3),
      });
    }
  }
  const cases: { k: string; chat: string; req: string; role: string; cat: string; pri: string; status: string; subject: string; assignee?: string; booking?: string; zone?: any; notes: string[] }[] = [
    { k: 'SC1', chat: 'S1', req: cid('C4'), role: 'user', cat: 'payment', pri: 'high', status: 'assigned', subject: 'Charged for a cancelled job', assignee: 'CSA', booking: 'B19', zone: adenta, notes: ['Refund request raised for Finance approval.'] },
    { k: 'SC2', chat: 'S2', req: cid('C2'), role: 'user', cat: 'booking', pri: 'normal', status: 'investigating', subject: 'Disputed cancellation fee', assignee: 'CSA', booking: 'B18', zone: adenta, notes: ['Rider GPS shows 1.2 km movement before cancellation.', 'Waiting for the rider statement.'] },
    { k: 'SC3', chat: 'S3', req: cid('C3'), role: 'user', cat: 'payment', pri: 'normal', status: 'awaiting', subject: 'MoMo failed after pickup', assignee: 'CSA', booking: 'B22', zone: adenta, notes: ['Customer asked to retry payment.'] },
    { k: 'SC4', chat: 'S4', req: rid('R3'), role: 'rider', cat: 'rider_conduct', pri: 'low', status: 'new', subject: 'Customer not at pickup', booking: 'B18', zone: adenta, notes: [] },
    { k: 'SC5', chat: 'S5', req: rid('R4'), role: 'rider', cat: 'payment', pri: 'urgent', status: 'triaged', subject: 'Earnings on hold after disposal flag', booking: 'B17', zone: spintex, notes: ['Disposal evidence review is due in 4 hours.'] },
    { k: 'SC6', chat: 'S6', req: cid('C9'), role: 'user', cat: 'booking', pri: 'low', status: 'resolved', subject: 'Reschedule pickup', assignee: 'CSA', zone: adenta, notes: ['Pickup moved to tomorrow morning.', 'Customer confirmed.'] },
    { k: 'SC7', chat: 'S7', req: cid('C6'), role: 'user', cat: 'booking', pri: 'high', status: 'closed', subject: 'No rider accepted for hours', assignee: 'CXS', booking: 'B20', zone: spintex, notes: ['Job expired unassigned; customer advised to request again.'] },
  ];
  for (const [i, c] of cases.entries()) {
    const caseId = oid(`case:${c.k}`);
    const created = ago(60 * 20 - i * 120);
    await put('supportCase', caseId, {
      caseNumber: `SC-DEMO-${String(i + 1).padStart(4, '0')}`, chatId: oid(`chat:${c.chat}`), requesterId: c.req, requesterRole: c.role, zoneId: c.zone?.id,
      bookingId: c.booking ? bid(c.booking) : undefined, jobNumber: c.booking ? jobNo(bkOf(c.booking)) : undefined, channel: 'in_app', category: c.cat, priority: c.pri,
      status: c.status, subject: c.subject, assigneeId: c.assignee ? staffId(c.assignee) : undefined,
      firstResponseAt: c.status === 'new' ? undefined : new Date(created.getTime() + 8 * 60_000),
      resolvedAt: ['resolved', 'closed'].includes(c.status) ? new Date(created.getTime() + 3600_000) : undefined,
      closedAt: c.status === 'closed' ? new Date(created.getTime() + 7200_000) : undefined, createdAt: created,
    });
    await put('supportCaseEvent', oid(`caseev:${c.k}:0`), { caseId, kind: 'created', actorId: c.req, actorRole: c.role, text: c.subject, createdAt: created });
    if (c.assignee) await put('supportCaseEvent', oid(`caseev:${c.k}:a`), { caseId, kind: 'assigned', actorId: staffId('CXS'), actorRole: 'sub_admin', data: { assigneeId: staffId(c.assignee) }, createdAt: new Date(created.getTime() + 5 * 60_000) });
    for (const [n, note] of c.notes.entries()) {
      await put('supportCaseEvent', oid(`caseev:${c.k}:n${n}`), { caseId, kind: 'note', actorId: staffId(c.assignee ?? 'CSA'), actorRole: 'sub_admin', text: note, createdAt: new Date(created.getTime() + (20 + n * 15) * 60_000) });
    }
    if (c.status !== 'new') await put('supportCaseEvent', oid(`caseev:${c.k}:s`), { caseId, kind: 'status', actorId: staffId(c.assignee ?? 'CSA'), actorRole: 'sub_admin', data: { to: c.status }, createdAt: new Date(created.getTime() + 60 * 60_000) });
  }

  // Emergency reports, feedback, notifications
  const emergencies = [
    { k: 'E1', user: rid('R2'), desc: 'Rider stopped by a dispute at a pickup point', status: 'pending', loc: [-0.1308, 5.6123], who: 'Demo Abena Owusu' },
    { k: 'E2', user: cid('C1'), desc: 'Overflowing waste blocking the drain near my house', status: 'resolved', loc: [-0.1692, 5.7041], who: 'Demo Akosua Frimpong' },
    { k: 'E3', user: rid('R6'), desc: 'Motorbike breakdown with a load on board', status: 'pending', loc: [-0.1642, 5.7119], who: 'Demo Efua Asante' },
  ];
  for (const e of emergencies) {
    await put('emergencySupport', oid(`emerg:${e.k}`), {
      userId: e.user, location: pt(e.loc[0], e.loc[1]), locationAddress: 'Accra, Ghana (demo)', images: [`https://demo.borla.test/emergency/${e.k.toLowerCase()}.jpg`],
      contactName: e.who, contactPhoneNumber: '233200000999', description: e.desc, status: e.status,
      resolvedAt: e.status === 'resolved' ? ago(300) : undefined, resolvedById: e.status === 'resolved' ? staffId('CSA') : undefined, createdAt: ago(600),
    });
  }
  for (const [i, b] of BK.filter(x => x.rating).entries()) {
    await put('feedback', oid(`feedback:${b.k}`), { giverId: cid(b.cust), receiverId: rid(b.rider!), rating: b.rating![0], text: b.rating![1], createdAt: ago(b.age - 90 + i) });
  }
  const notes: [string, string, string, string][] = [
    [staffId('FND'), 'approval_pending', 'Approval waiting', 'A write-off request needs your decision.'],
    [staffId('FAP'), 'refund_pending', 'Refund waiting', 'A manual refund of GHS 40.00 needs approval.'],
    [staffId('DSP'), 'dispatch_alert', 'Job paused', 'A job was paused after 3 riders dropped it.'],
    [staffId('RFM'), 'disposal_flag', 'Disposal flag', 'A serious disposal flag needs review.'],
    [staffId('CSA'), 'support_case', 'New support case', 'A rider opened a case about held earnings.'],
    [cid('C1'), 'booking_update', 'Pickup completed', 'Your pickup was completed. Thank you!'],
    [cid('C4'), 'refund', 'Refund requested', 'Your refund is waiting for approval.'],
    [rid('R1'), 'wallet', 'Wallet top-up', 'GHS 150.00 was added to your operating wallet.'],
    [rid('R4'), 'wallet_low', 'Low operating wallet', 'Your operating wallet is below the minimum.'],
    [rid('R7'), 'verification', 'Verification pending', 'We are reviewing your documents.'],
  ];
  for (const [i, [u, type, title, message]] of notes.entries()) {
    await put('notification', oid(`notif:${i}`), { userId: u, type, title, message, isRead: i % 3 === 0, data: { demo: true }, createdAt: ago(30 + i * 20) });
  }

  // ============================================ REWARDS, CHECKLISTS, SAFETY, AUDIT
  const items = [
    { k: 'I1', name: 'Demo Reusable shopping bag', cost: 100, stock: 50, roles: ['user', 'institute'] },
    { k: 'I2', name: 'Demo Rider safety gloves', cost: 150, stock: 30, roles: ['rider'] },
    { k: 'I3', name: 'Demo Airtime GHS 10', cost: 300, stock: 20, roles: ['user', 'rider'] },
  ];
  for (const it of items) {
    await put('rewardCatalogueItem', oid(`reward:${it.k}`), { name: it.name, description: 'Demo catalogue item', esgDimension: 'Environment', eligibleRoles: it.roles, pointsCost: it.cost, stockQuantity: it.stock, claimedQuantity: it.k === 'I1' ? 1 : 0, isActive: true });
  }
  await put('rewardClaim', oid('claim:1'), { userId: cid('C4'), itemId: oid('reward:I1'), pointsCost: 100, status: 'pending', requestedAt: ago(200) });
  await put('rewardClaim', oid('claim:2'), { userId: cid('C10'), itemId: oid('reward:I3'), pointsCost: 300, status: 'approved', reviewedById: staffId('GRM'), reviewNote: 'Approved', reviewedAt: ago(100), requestedAt: ago(400) });
  await put('rewardClaim', oid('claim:3'), { userId: rid('R1'), itemId: oid('reward:I2'), pointsCost: 150, status: 'rejected', reviewedById: staffId('GRM'), reviewNote: 'Not enough points', reviewedAt: ago(50), requestedAt: ago(300) });
  const points: [string, string, number, string][] = [
    [cid('C1'), 'first_successful_pickup', 100, 'B10'], [cid('C4'), 'first_successful_pickup', 100, 'B09'], [cid('C5'), 'first_successful_pickup', 100, 'B11'],
    [cid('C10'), 'ten_successful_pickups', 500, 'B15'],
  ];
  for (const [i, [u, action, pts, b]] of points.entries()) {
    await put('rewardPointLedger', oid(`points:${i}`), { userId: u, action, points: pts, eventKey: `demo-points-${i}-${b}`, bookingId: bid(b), metadata: { demo: true } });
  }
  const sections = [
    { k: 'K1', title: 'Demo Safety: lifting heavy bags', items: ['Bend your knees', 'Wear gloves', 'Do not carry more than 13 kg per bag'] },
    { k: 'K2', title: 'Demo Safety: road and vehicle checks', items: ['Check tyres', 'Tie the load', 'Wear a helmet'] },
  ];
  for (const s of sections) await put('safetyToolkitSection', oid(`safety:${s.k}`), { title: s.title, items: s.items });
  const lists = [
    { k: 'L1', name: 'Demo Clean the bin area', description: 'Rinse and dry the bin area weekly', icon: 'trash' },
    { k: 'L2', name: 'Demo Separate recyclables', description: 'Keep plastics and paper apart', icon: 'recycle' },
    { k: 'L3', name: 'Demo Sanitise handles', description: 'Wipe bin handles after each pickup', icon: 'spray' },
  ];
  for (const l of lists) await put('sanitationChecklist', oid(`check:${l.k}`), { name: l.name, description: l.description, icon: l.icon });
  for (const [u, l, done] of [[cid('C1'), 'L1', true], [cid('C1'), 'L2', false], [cid('C4'), 'L1', true]] as const) {
    await put('sanitationChecklistProgress', oid(`checkprog:${u}:${l}`), { userId: u, checklistId: oid(`check:${l}`), isCompleted: done, completedAt: done ? ago(100) : undefined, photos: [] });
  }
  const audits: [string, string, string, string, string][] = [
    ['FAN', 'approval.created', 'approval_request', apprId('refund-b19'), 'Manual refund requested'],
    ['FAP', 'approval.approved', 'approval_request', apprId('refund-b23'), 'Verified with the rider'],
    ['FAP', 'ledger.reversed', 'ledger_journal', `topup:${mistake}`, 'Top-up entered twice by mistake'],
    ['FAN', 'approval.created', 'approval_request', apprId('writeoff-b12'), 'Rider inactive 30 days'],
    ['DSP', 'dispatch.job_resumed', 'booking', bid('B21'), 'Retry after rider coverage improved'],
    ['RFM', 'disposal.flagged', 'disposal_trip', oid('trip:T4'), 'Possible reused evidence'],
    ['CSA', 'support_case.assigned', 'support_case', oid('case:SC1'), 'Assigned to myself'],
    ['FND', 'access.staff_assigned', 'user', staffId('OPM'), 'Demo staff access seeded'],
  ];
  for (const [i, [who, action, entityType, entityId, reason]] of audits.entries()) {
    await put('auditLog', oid(`audit:${i}`), {
      actorId: staffId(who), actorRole: who === 'FND' ? 'admin' : 'sub_admin', actorProfiles: [who], action, entityType,
      entityId: DEMO_ID_RE.test(entityId) ? entityId : entityId, reason, correlationId: `demo-audit-${i}`, createdAt: ago(60 * (i + 1)),
    });
  }

  // =================================================================== REPORT
  if (!APPLY) {
    log('Plan (would create / already present):');
    for (const [m, v] of Object.entries(planned)) log(`  ${m.padEnd(26)} create ${String(v.missing).padStart(4)}   present ${v.existing}`);
    log('Ledger postings (top-ups, holds, allocations, withdrawals, refunds, correction) run only with --apply.');
    return;
  }
  const after = await countDemo(db);
  log('\nDemo records now present (created this run in brackets):');
  for (const k of Object.keys(after)) log(`  ${k.padEnd(28)} ${String(after[k]).padStart(5)}  (+${after[k] - (before[k] ?? 0)})`);
  const drift = await checkDrift();
  log(`\nLedger drift check: accounts=${drift.checkedAccounts} balanced=${drift.balanced} debits=${drift.debits} credits=${drift.credits} drift=${drift.drift.length}`);
  if (drift.drift.length) log(JSON.stringify(drift.drift, null, 1));

  log('\nDemo staff logins (email, profile):');
  for (const s of STAFF) log(`  ${staffEmail(s.code).padEnd(34)} ${s.code}  ${s.name}`);
  log('Demo customers: demo.customer01..10@demo.borla.test; riders: demo.rider01..10@demo.borla.test');
  if (envPw || before.User === 0) log(`\nDemo password: ${password}`);
  else log('\nDemo password: unchanged from the first run (run with --reset-passwords, optionally DEMO_PASSWORD=..., to set it again).');
  log('\n2FA (authenticator app, SHA-1, 6 digits, 30 s):');
  for (const t of twoFactorOut) {
    log(`  ${t.code} ${t.email}\n    secret: ${t.secret}\n    uri:    ${t.uri}${t.recovery ? `\n    recovery codes: ${t.recovery.join(' ')}` : ''}`);
  }
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
