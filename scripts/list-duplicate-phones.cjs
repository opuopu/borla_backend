// E2E-13: lists accounts that hold the same phone number in different
// spellings (0..., 233..., +233...). READ-ONLY: it changes nothing.
//
//   node scripts/list-duplicate-phones.cjs            masked output
//   node scripts/list-duplicate-phones.cjs --full     full numbers (Finance/IAM only)
//
// The rule is the same as src/app/utils/phone.ts (`canonicalPhone`).
require('dotenv').config({ quiet: true });
const { MongoClient } = require('mongodb');

const canonicalPhone = phone => {
  const raw = String(phone ?? '').trim();
  if (!raw) return '';
  let digits = raw.replace(/\D/g, '');
  if (!digits) return raw;
  let rest = digits.startsWith('00') ? digits.slice(2) : digits;
  if (rest.startsWith('233') && rest.length === 12) return `+${rest}`;
  if (!raw.startsWith('+')) {
    if (rest.startsWith('0') && rest.length === 10) return `+233${rest.slice(1)}`;
    if (rest.length === 9 && !rest.startsWith('0')) return `+233${rest}`;
  }
  if (raw.startsWith('+')) return `+${digits}`;
  if (digits.startsWith('00') && digits.length > 2) return `+${digits.slice(2)}`;
  return digits;
};

const mask = value => {
  const s = String(value);
  return s.length <= 4 ? '****' : `${'*'.repeat(s.length - 3)}${s.slice(-3)}`;
};

async function main() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required');
  const full = process.argv.includes('--full');
  const client = new MongoClient(process.env.DATABASE_URL);
  try {
    await client.connect();
    const rows = await client
      .db()
      .collection('User')
      .find({ phoneNumber: { $type: 'string' } })
      .project({ phoneNumber: 1, role: 1, isDeleted: 1, createdAt: 1 })
      .toArray();
    const groups = new Map();
    let notCanonical = 0;
    for (const row of rows) {
      const key = canonicalPhone(row.phoneNumber);
      if (!key) continue;
      if (key !== row.phoneNumber) notCanonical += 1;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
    }
    const duplicates = [...groups.entries()].filter(([, list]) => list.length > 1);
    let pairs = 0;
    for (const [key, list] of duplicates) {
      pairs += (list.length * (list.length - 1)) / 2;
      console.log(`\n${full ? key : mask(key)}  (${list.length} accounts)`);
      for (const u of list) {
        console.log(
          `  ${u._id}  role=${u.role ?? '-'}  deleted=${u.isDeleted ? 'yes' : 'no'}  stored=${
            full ? u.phoneNumber : mask(u.phoneNumber)
          }  created=${u.createdAt ? new Date(u.createdAt).toISOString().slice(0, 10) : '-'}`,
        );
      }
    }
    console.log(
      `\nAccounts with a phone: ${rows.length}. Numbers on more than one account: ${duplicates.length} (pairs: ${pairs}). Stored in a non-canonical spelling: ${notCanonical}.`,
    );
  } finally {
    await client.close();
  }
}

main().catch(error => {
  console.error('Listing failed:', error && error.name ? error.name : 'error');
  process.exitCode = 1;
});
