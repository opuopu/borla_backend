// P1-FND-2: give existing bookings a Job ID and a synthetic job_event history.
//
//   node scripts/backfill-job-numbers.cjs            dry run (counts only)
//   node scripts/backfill-job-numbers.cjs --apply    writes
//
// For every booking without `jobNumber` (oldest first) it:
//   - allocates BB-YYMMDD-NNNN from the booking's createdAt day, using the same
//     atomic `job_counters` document the server uses (so numbers never clash
//     with new bookings created meanwhile);
//   - writes one `job.created` event and, if the booking moved on, one
//     `job.status_changed` event to its current status, both with
//     source "backfill" and the booking's own timestamps;
//   - sets `eventSeq` to the number of events written.
// A booking that already has events (changed after the new code was deployed)
// only gets the number, on the booking and on its existing events.
// Run it BEFORE `prisma db push` (the unique index on bookings.jobNumber
// rejects more than one booking without a number). Take a snapshot first
// (npm run db:snapshot). Idempotent: bookings that already have a jobNumber are
// skipped. Each booking is updated in one transaction (needs a replica set,
// as Atlas has). Uses DATABASE_URL from the environment/.env.
/* eslint-disable @typescript-eslint/no-require-imports -- plain Node CommonJS script */
require('dotenv').config();
const { randomUUID } = require('node:crypto');
const { MongoClient } = require('mongodb');

const jobDay = date => date.toISOString().slice(2, 10).replace(/-/g, '');
const format = (day, seq) => `BB-${day}-${String(seq).padStart(4, '0')}`;

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is required');
  const apply = process.argv.includes('--apply');
  const client = new MongoClient(url);
  try {
    await client.connect();
    const db = client.db();
    const bookings = db.collection('bookings');
    const events = db.collection('job_events');
    const counters = db.collection('job_counters');
    const missing = { $or: [{ jobNumber: { $exists: false } }, { jobNumber: null }] };
    const count = await bookings.countDocuments(missing);
    console.log(`Bookings without a Job ID: ${count}`);
    if (!apply) {
      console.log('Dry run. Re-run with --apply to backfill them.');
      return;
    }
    const correlationId = randomUUID();
    let done = 0;
    const cursor = bookings
      .find(missing, { projection: { _id: 1, status: 1, userId: 1, createdAt: 1, updatedAt: 1, eventSeq: 1 } })
      .sort({ createdAt: 1 });
    for await (const b of cursor) {
      const createdAt = b.createdAt instanceof Date ? b.createdAt : new Date();
      const day = jobDay(createdAt);
      const counter = await counters.findOneAndUpdate(
        { _id: day },
        { $inc: { seq: 1 } },
        { upsert: true, returnDocument: 'after' },
      );
      // mongodb driver v6 returns the document; v5 returns { value }.
      const seq = (counter && (counter.seq ?? (counter.value && counter.value.seq))) || null;
      if (!seq) throw new Error('counter failed');
      const jobNumber = format(day, seq);
      if (b.eventSeq) {
        // Changed after the new code was deployed: it already has real events.
        // Only add the number (to the booking and those events).
        const session = client.startSession();
        try {
          await session.withTransaction(async () => {
            const set = await bookings.updateOne(
              { _id: b._id, ...missing },
              { $set: { jobNumber } },
              { session },
            );
            if (set.modifiedCount !== 1) return;
            await events.updateMany(
              { bookingId: b._id },
              { $set: { jobNumber } },
              { session },
            );
            done += 1;
          });
        } finally {
          await session.endSession();
        }
        continue;
      }
      const rows = [
        {
          bookingId: b._id,
          jobNumber,
          seq: 1,
          type: 'job.created',
          fromStatus: null,
          toStatus: 'pending',
          actorType: 'customer',
          actorId: b.userId || null,
          source: 'backfill',
          correlationId,
          reason: null,
          createdAt,
        },
      ];
      if (b.status && b.status !== 'pending') {
        rows.push({
          ...rows[0],
          seq: 2,
          type: 'job.status_changed',
          fromStatus: 'pending',
          toStatus: b.status,
          actorType: 'system',
          actorId: null,
          reason: 'Backfilled current status; intermediate steps are in the booking timestamps',
          createdAt: b.updatedAt instanceof Date ? b.updatedAt : createdAt,
        });
      }
      // Only set the number if still missing (a concurrent run or a new code
      // path may have set it); events are written only when we set it.
      // Number and history together: a crash or a lost race leaves neither.
      const session = client.startSession();
      try {
        await session.withTransaction(async () => {
          const set = await bookings.updateOne(
            { _id: b._id, ...missing, eventSeq: { $exists: false } },
            { $set: { jobNumber, eventSeq: rows.length } },
            { session },
          );
          if (set.modifiedCount !== 1) return; // changed meanwhile; skip
          await events.insertMany(rows, { session });
          done += 1;
        });
      } finally {
        await session.endSession();
      }
    }
    console.log(`Backfilled ${done} booking(s).`);
  } finally {
    await client.close();
  }
}

main().catch(error => {
  // Do not print the error object: a connection error can echo the URL.
  console.error(`Backfill failed: ${error && error.name ? error.name : 'error'}`);
  process.exitCode = 1;
});
