// P1-MON-1 / P1-MON-2: one-time money migration.
//
//   node scripts/migrate-money.cjs            DRY RUN (default): reads only, prints the plan
//   node scripts/migrate-money.cjs --apply    writes (needs explicit approval: shared DB)
//
// Run `npm run db:snapshot` first and keep the backup.
//
// 1. Backfill integer pesewas next to the legacy floats:
//      bookings.pricePesewas, currency       from bookings.price
//      transactions.amountPesewas, currency  from transactions.amount
//    Only rows where the pesewas field is missing; floats are rounded to the
//    nearest pesewa once; inexact values are listed for Finance.
// 2. Legacy wallet balances (CD-76, P1-MON-7): NO ledger journal is posted.
//    Every legacy wallet with a non-zero balance (negative = commission debt)
//    gets one row in legacy_balance_reviews ("legacy:<walletId>") with history
//    totals from its transactions as evidence. Finance classifies it (earnings,
//    deposits, held, commission owed) in the admin panel and a checker approves
//    it; only then the server posts the opening journal.
// Idempotent: deterministic ids; re-running skips what exists.
require('dotenv').config();
const { MongoClient } = require('mongodb');

const APPLY = process.argv.includes('--apply');
const CURRENCY = 'GHS';

function toPesewas(value) {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return { pesewas: null, exact: false };
  const scaled = n * 100;
  const pesewas = Math.round(scaled);
  return { pesewas, exact: Math.abs(scaled - pesewas) < 1e-6 };
}

async function backfill(db, collection, floatField, intField, report) {
  const cursor = db
    .collection(collection)
    .find({ [floatField]: { $type: 'number' }, [intField]: { $exists: false } }, { projection: { [floatField]: 1 } });
  let count = 0;
  for await (const doc of cursor) {
    const { pesewas, exact } = toPesewas(doc[floatField]);
    if (pesewas === null) continue;
    if (!exact) report.inexact.push({ collection, id: String(doc._id), value: doc[floatField], pesewas });
    count++;
    if (APPLY) {
      await db
        .collection(collection)
        .updateOne({ _id: doc._id, [intField]: { $exists: false } }, { $set: { [intField]: pesewas, currency: CURRENCY } });
    }
  }
  report.backfilled[collection] = count;
}

// CD-76: totals from the legacy transactions of one wallet owner (evidence for
// Finance; the server suggests a split from them).
async function legacyHistory(db, ownerId) {
  const h = {
    topUpsPesewas: 0, rideEarningsPesewas: 0, bonusesPesewas: 0, commissionPesewas: 0,
    withdrawalsPesewas: 0, pendingPesewas: 0, pendingCount: 0, transactionCount: 0,
  };
  const cursor = db.collection('transactions').find(
    { $or: [{ userId: ownerId }, { riderId: ownerId }] },
    { projection: { userId: 1, riderId: 1, type: 1, status: 1, amount: 1, amountPesewas: 1, riderEarnings: 1, riderSharePesewas: 1 } },
  );
  for await (const t of cursor) {
    h.transactionCount++;
    const amount = Number.isInteger(t.amountPesewas) ? t.amountPesewas : toPesewas(t.amount).pesewas || 0;
    const mine = t.userId && String(t.userId) === String(ownerId);
    if (t.status === 'pending') {
      h.pendingCount++;
      h.pendingPesewas += amount;
      continue;
    }
    if (t.status !== 'success') continue;
    if (t.type === 'RIDE_PAYMENT' && t.riderId && String(t.riderId) === String(ownerId)) {
      const share = Number.isInteger(t.riderSharePesewas) ? t.riderSharePesewas : toPesewas(t.riderEarnings).pesewas || 0;
      h.rideEarningsPesewas += share;
    } else if (mine && t.type === 'TOPUP') h.topUpsPesewas += amount;
    else if (mine && t.type === 'BONUS') h.bonusesPesewas += amount;
    else if (mine && t.type === 'COMMISSION') h.commissionPesewas += amount;
    else if (mine && t.type === 'WITHDRAWAL') h.withdrawalsPesewas += amount;
  }
  return h;
}

// CD-76 (P1-MON-7): no journal is posted here. Each legacy wallet with a
// non-zero balance gets one Finance review row; the opening journal is posted
// only after Finance classifies the balance and a checker approves it.
async function legacyReviews(db, report) {
  const wallets = await db.collection('wallets').find({}).toArray();
  for (const w of wallets) {
    const { pesewas, exact } = toPesewas(w.balance);
    const riderId = String(w.userId);
    if (pesewas === null || pesewas === 0) continue;
    if (!exact) report.inexact.push({ collection: 'wallets', id: String(w._id), value: w.balance, pesewas });
    const reviewId = `legacy:${w._id}`;
    if (await db.collection('legacy_balance_reviews').findOne({ _id: reviewId }, { projection: { _id: 1 } })) {
      report.reviewsSkipped++;
      continue;
    }
    const owner = await db.collection('users').findOne({ _id: w.userId }, { projection: { role: 1 } });
    const history = await legacyHistory(db, w.userId);
    const derived = history.topUpsPesewas + history.rideEarningsPesewas + history.bonusesPesewas
      - history.commissionPesewas - history.withdrawalsPesewas;
    // An opening journal from an earlier run of the old step 2 (credited
    // straight to withdrawable): Finance must reverse it before posting.
    const oldJournal = await db.collection('ledger_journals').findOne({ _id: `opening:${w._id}` }, { projection: { _id: 1 } });
    const row = {
      walletId: w._id,
      riderId: w.userId,
      ownerRole: owner ? owner.role : null,
      currency: CURRENCY,
      legacyBalancePesewas: pesewas,
      conversionExact: exact,
      history,
      unexplainedPesewas: pesewas - derived,
      legacyJournalId: oldJournal ? oldJournal._id : null,
      status: 'pending_review',
      heldOutstandingPesewas: 0,
      releaseRequestIds: [],
    };
    report.reviews.push({ reviewId, riderId, ownerRole: row.ownerRole, pesewas, unexplainedPesewas: row.unexplainedPesewas, legacyJournalId: row.legacyJournalId });
    if (pesewas < 0) report.negative.push({ walletId: String(w._id), riderId, pesewas });
    if (!APPLY) continue;
    const now = new Date();
    await db.collection('legacy_balance_reviews').updateOne(
      { _id: reviewId },
      { $setOnInsert: { ...row, createdAt: now, updatedAt: now } },
      { upsert: true },
    );
  }
}

async function main() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set');
  const client = new MongoClient(process.env.DATABASE_URL);
  await client.connect();
  const db = client.db();
  const report = { mode: APPLY ? 'APPLY' : 'DRY RUN', backfilled: {}, inexact: [], negative: [], reviews: [], reviewsSkipped: 0 };
  try {
    await backfill(db, 'bookings', 'price', 'pricePesewas', report);
    await backfill(db, 'transactions', 'amount', 'amountPesewas', report);
    await legacyReviews(db, report);
  } finally {
    await client.close();
  }
  report.reviewTotalPesewas = report.reviews.reduce((s, o) => s + o.pesewas, 0);
  console.log(JSON.stringify(report, null, 2));
  if (!APPLY) console.log('\nDry run only. Re-run with --apply after approval and a fresh db:snapshot.');
}

main().catch(err => {
  console.error('Migration failed:', err && err.message);
  process.exit(1);
});
