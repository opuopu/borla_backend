// P0-SEC-7: rename the stored role 'supper_admin' to 'super_admin'.
//
//   node scripts/migrate-super-admin-role.cjs            dry run (counts only)
//   node scripts/migrate-super-admin-role.cjs --apply    writes
//
// Run once per database when deploying the code that uses 'super_admin'
// (the Prisma enum no longer has 'supper_admin', so such users would fail to
// load). Take a snapshot first (npm run db:snapshot). Idempotent: a second run
// finds nothing to change. Uses DATABASE_URL from the environment/.env.
/* eslint-disable @typescript-eslint/no-require-imports -- plain Node CommonJS script */
require('dotenv').config();
const { MongoClient } = require('mongodb');

const OLD = 'supper_admin';
const NEW = 'super_admin';

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is required');
  const apply = process.argv.includes('--apply');
  const client = new MongoClient(url);
  try {
    await client.connect();
    const users = client.db().collection('User');
    const count = await users.countDocuments({ role: OLD });
    console.log(`Users with role '${OLD}': ${count}`);
    if (!apply) {
      console.log('Dry run. Re-run with --apply to rename them.');
      return;
    }
    const result = await users.updateMany({ role: OLD }, { $set: { role: NEW } });
    console.log(`Renamed ${result.modifiedCount} user(s) to '${NEW}'.`);
  } finally {
    await client.close();
  }
}

main().catch(error => {
  // Do not print the error object: a connection error can echo the URL.
  console.error(`Migration failed: ${error && error.name ? error.name : 'error'}`);
  process.exitCode = 1;
});
