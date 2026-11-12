// P0-BASE-3: read-only database backup and wallet-balance snapshot.
//
//   npm run db:snapshot            (uses DATABASE_URL from .env)
//   node scripts/db-snapshot.cjs --out <dir>
//
// READ ONLY. This script only calls listCollections, find and listIndexes.
// It never inserts, updates, deletes or creates indexes. Output goes to
// backups/<timestamp>/ (git- and docker-ignored). The files hold personal data
// and password hashes: keep them off shared drives and delete when no longer
// needed.
//
// Output:
//   <collection>.ndjson          one canonical Extended JSON document per line
//                                (restorable with mongoimport into a NON-shared db)
//   <collection>.indexes.json    index definitions
//   wallet-balances.json / .csv  one row per wallet, balance as stored (float)
//                                and in pesewas, with a flag when not exact
//   manifest.json                counts, sha256 per file, wallet totals
/* eslint-disable @typescript-eslint/no-require-imports -- plain Node CommonJS script */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { MongoClient, BSON } = require('mongodb');

const { EJSON } = BSON;

const WALLET_COLLECTION = 'wallets';
const USER_COLLECTION = 'User';

function toPesewas(balance) {
  const value = typeof balance === 'number' ? balance : Number(balance);
  if (!Number.isFinite(value)) return { pesewas: null, exact: false };
  const scaled = value * 100;
  const pesewas = Math.round(scaled);
  return { pesewas, exact: Math.abs(scaled - pesewas) < 1e-6 };
}

function idString(value) {
  if (value === null || value === undefined) return null;
  return typeof value.toHexString === 'function'
    ? value.toHexString()
    : String(value);
}

function isoOrNull(value) {
  return value instanceof Date ? value.toISOString() : value ?? null;
}

// users: Map<userIdString, { role, status }>
function buildWalletRows(wallets, users) {
  return wallets.map(wallet => {
    const userId = idString(wallet.userId);
    const user = users.get(userId);
    const { pesewas, exact } = toPesewas(wallet.balance);
    return {
      walletId: idString(wallet._id),
      userId,
      role: user ? user.role ?? null : null,
      userStatus: user ? user.status ?? null : null,
      userFound: Boolean(user),
      balance: wallet.balance ?? null,
      balancePesewas: pesewas,
      exactInPesewas: exact,
      createdAt: isoOrNull(wallet.createdAt),
      updatedAt: isoOrNull(wallet.updatedAt),
    };
  });
}

function summariseWallets(rows) {
  const summary = {
    walletCount: rows.length,
    totalPesewas: 0,
    negativeCount: 0,
    inexactCount: 0,
    invalidCount: 0,
    orphanCount: 0,
    byRole: {},
  };
  for (const row of rows) {
    if (!row.userFound) summary.orphanCount += 1;
    if (row.balancePesewas === null) {
      summary.invalidCount += 1;
      continue;
    }
    if (!row.exactInPesewas) summary.inexactCount += 1;
    if (row.balancePesewas < 0) summary.negativeCount += 1;
    summary.totalPesewas += row.balancePesewas;
    const role = row.role ?? 'unknown';
    const bucket = (summary.byRole[role] ??= { count: 0, totalPesewas: 0 });
    bucket.count += 1;
    bucket.totalPesewas += row.balancePesewas;
  }
  return summary;
}

const CSV_COLUMNS = [
  'walletId',
  'userId',
  'role',
  'userStatus',
  'userFound',
  'balance',
  'balancePesewas',
  'exactInPesewas',
  'createdAt',
  'updatedAt',
];

function csvCell(value) {
  if (value === null || value === undefined) return '';
  const text = String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function toCsv(rows) {
  const lines = [CSV_COLUMNS.join(',')];
  for (const row of rows) {
    lines.push(CSV_COLUMNS.map(column => csvCell(row[column])).join(','));
  }
  return lines.join('\n') + '\n';
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    fs.createReadStream(file)
      .on('data', chunk => hash.update(chunk))
      .on('error', reject)
      .on('end', () => resolve(hash.digest('hex')));
  });
}

async function writeLine(stream, line) {
  if (!stream.write(line)) {
    await new Promise(resolve => stream.once('drain', resolve));
  }
}

function closeStream(stream) {
  return new Promise((resolve, reject) => {
    stream.on('error', reject);
    stream.end(resolve);
  });
}

async function dumpCollection(db, name, outDir) {
  const file = path.join(outDir, `${name}.ndjson`);
  const stream = fs.createWriteStream(file, { encoding: 'utf8' });
  let count = 0;
  try {
    for await (const doc of db.collection(name).find({})) {
      await writeLine(stream, EJSON.stringify(doc, { relaxed: false }) + '\n');
      count += 1;
    }
  } finally {
    await closeStream(stream);
  }
  const indexes = await db.collection(name).listIndexes().toArray();
  const indexFile = path.join(outDir, `${name}.indexes.json`);
  fs.writeFileSync(indexFile, EJSON.stringify(indexes, null, 2, { relaxed: false }));
  return { count, file, indexFile, indexCount: indexes.length };
}

// db: a mongodb Db (or a read-only fake in tests).
async function runSnapshot({ db, outDir, now = new Date(), log = () => {} }) {
  fs.mkdirSync(outDir, { recursive: true });

  const collections = (
    await db.listCollections({}, { nameOnly: true }).toArray()
  )
    .map(info => info.name)
    .filter(name => !name.startsWith('system.'))
    .sort();

  const manifest = {
    task: 'P0-BASE-3',
    takenAt: now.toISOString(),
    database: db.databaseName ?? null,
    readOnly: true,
    collections: {},
    files: {},
  };

  for (const name of collections) {
    const result = await dumpCollection(db, name, outDir);
    manifest.collections[name] = {
      documents: result.count,
      indexes: result.indexCount,
    };
    log(`${name}: ${result.count} documents`);
  }

  const wallets = [];
  for await (const wallet of db.collection(WALLET_COLLECTION).find({})) {
    wallets.push(wallet);
  }
  const userIds = wallets.map(w => w.userId).filter(Boolean);
  const users = new Map();
  if (userIds.length) {
    const cursor = db
      .collection(USER_COLLECTION)
      .find({ _id: { $in: userIds } }, { projection: { role: 1, status: 1 } });
    for await (const user of cursor) {
      users.set(idString(user._id), { role: user.role, status: user.status });
    }
  }

  const rows = buildWalletRows(wallets, users);
  const summary = summariseWallets(rows);
  fs.writeFileSync(
    path.join(outDir, 'wallet-balances.json'),
    JSON.stringify({ takenAt: manifest.takenAt, summary, wallets: rows }, null, 2),
  );
  fs.writeFileSync(path.join(outDir, 'wallet-balances.csv'), toCsv(rows));
  manifest.wallets = summary;

  for (const file of fs.readdirSync(outDir).sort()) {
    if (file === 'manifest.json') continue;
    manifest.files[file] = await sha256File(path.join(outDir, file));
  }
  fs.writeFileSync(
    path.join(outDir, 'manifest.json'),
    JSON.stringify(manifest, null, 2),
  );
  return manifest;
}

function parseOutDir(argv, now) {
  const index = argv.indexOf('--out');
  if (index !== -1 && argv[index + 1]) return path.resolve(argv[index + 1]);
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  return path.resolve(__dirname, '..', 'backups', stamp);
}

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is required');
  const now = new Date();
  const outDir = parseOutDir(process.argv.slice(2), now);
  // secondaryPreferred keeps the read load off the primary where possible.
  const client = new MongoClient(url, { readPreference: 'secondaryPreferred' });
  try {
    await client.connect();
    const manifest = await runSnapshot({
      db: client.db(),
      outDir,
      now,
      log: line => console.log(line),
    });
    const w = manifest.wallets;
    console.log(
      `Wallets: ${w.walletCount}, total ${(w.totalPesewas / 100).toFixed(2)} GHS, ` +
        `negative ${w.negativeCount}, not exact in pesewas ${w.inexactCount}, ` +
        `orphan ${w.orphanCount}`,
    );
    console.log(`Snapshot written to ${outDir}`);
  } finally {
    await client.close();
  }
}

if (require.main === module) {
  main().catch(error => {
    // Do not print the error object: a connection error can echo the URL.
    console.error(`Snapshot failed: ${error && error.name ? error.name : 'error'}`);
    process.exitCode = 1;
  });
}

module.exports = {
  toPesewas,
  buildWalletRows,
  summariseWallets,
  toCsv,
  runSnapshot,
};
