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
// 2. Opening balances: every legacy wallet balance > 0 becomes one opening
//    journal "opening:<walletId>" (DEBIT OPENING_BALANCE_EQUITY, CREDIT the
//    rider's WITHDRAWABLE_EARNINGS), the cached account balance moves with it.
//    PROVISIONAL: legacy balances mixed MoMo earnings and top-ups; Finance must
//    reconcile each opening balance before payouts (payments-and-wallet.md).
//    Negative balances are listed, not migrated.
// Idempotent: deterministic journal ids; re-running skips what exists.
/* eslint-disable @typescript-eslint/no-require-imports -- plain Node CommonJS script */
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

async function openingBalances(client, db, report) {
  const wallets = await db.collection('wallets').find({}).toArray();
  for (const w of wallets) {
    const { pesewas, exact } = toPesewas(w.balance);
    const riderId = String(w.userId);
    if (pesewas === null || pesewas === 0) continue;
    if (!exact) report.inexact.push({ collection: 'wallets', id: String(w._id), value: w.balance, pesewas });
    if (pesewas < 0) {
      report.negative.push({ walletId: String(w._id), riderId, pesewas });
      continue;
    }
    const journalId = `opening:${w._id}`;
    if (await db.collection('ledger_journals').findOne({ _id: journalId })) {
      report.openingSkipped++;
      continue;
    }
    report.opening.push({ walletId: String(w._id), riderId, pesewas });
    if (!APPLY) continue;
    const session = client.startSession();
    try {
      await session.withTransaction(async () => {
        const now = new Date();
        const legs = [
          { id: `platform:borla:OPENING_BALANCE_EQUITY:${CURRENCY}`, ownerType: 'platform', ownerId: 'borla', code: 'OPENING_BALANCE_EQUITY', normalSide: 'CREDIT', direction: 'DEBIT' },
          { id: `rider:${riderId}:WITHDRAWABLE_EARNINGS:${CURRENCY}`, ownerType: 'rider', ownerId: riderId, code: 'WITHDRAWABLE_EARNINGS', normalSide: 'CREDIT', direction: 'CREDIT' },
        ];
        await db.collection('ledger_journals').insertOne(
          {
            _id: journalId,
            kind: 'opening_balance',
            reasonCode: 'LEGACY_WALLET',
            memo: 'Opening balance from the legacy float wallet; Finance to reconcile',
            currency: CURRENCY,
            totalPesewas: pesewas,
            riderId: w.userId,
            actorType: 'system',
            createdAt: now,
          },
          { session },
        );
        const entries = [];
        for (const leg of legs) {
          const delta = leg.direction === leg.normalSide ? pesewas : -pesewas;
          const res = await db.collection('ledger_accounts').findOneAndUpdate(
            { _id: leg.id },
            {
              $setOnInsert: { ownerType: leg.ownerType, ownerId: leg.ownerId, code: leg.code, currency: CURRENCY, normalSide: leg.normalSide, createdAt: now },
              $inc: { balancePesewas: delta, entryCount: 1 },
              $set: { updatedAt: now },
            },
            { upsert: true, returnDocument: 'after', session },
          );
          const after = res && (res.value !== undefined ? res.value : res);
          entries.push({
            journalId,
            accountId: leg.id,
            direction: leg.direction,
            amountPesewas: pesewas,
            balanceAfterPesewas: after.balancePesewas,
            currency: CURRENCY,
            createdAt: now,
          });
        }
        await db.collection('ledger_entries').insertMany(entries, { session });
      });
    } finally {
      await session.endSession();
    }
  }
}

async function main() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set');
  const client = new MongoClient(process.env.DATABASE_URL);
  await client.connect();
  const db = client.db();
  const report = { mode: APPLY ? 'APPLY' : 'DRY RUN', backfilled: {}, inexact: [], negative: [], opening: [], openingSkipped: 0 };
  try {
    await backfill(db, 'bookings', 'price', 'pricePesewas', report);
    await backfill(db, 'transactions', 'amount', 'amountPesewas', report);
    await openingBalances(client, db, report);
  } finally {
    await client.close();
  }
  report.openingTotalPesewas = report.opening.reduce((s, o) => s + o.pesewas, 0);
  console.log(JSON.stringify(report, null, 2));
  if (!APPLY) console.log('\nDry run only. Re-run with --apply after approval and a fresh db:snapshot.');
}

main().catch(err => {
  console.error('Migration failed:', err && err.message);
  process.exit(1);
});
