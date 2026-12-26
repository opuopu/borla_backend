// Sets new random passwords on the two demo accounts given to the app stores.
//
//   node scripts/set-review-passwords.cjs           DRY RUN: shows what would change
//   node scripts/set-review-passwords.cjs --apply   sets the passwords
//
// The passwords are written to private/review-accounts.txt (ignored by git)
// and are never printed. Only the two demo accounts below are touched.
require('dotenv').config({ quiet: true });
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const bcrypt = require('bcrypt');
const { MongoClient, ObjectId } = require('mongodb');

const APPLY = process.argv.includes('--apply');
const ACCOUNTS = [
  { label: 'Customer demo account', email: 'demo.customer03@demo.borla.test', role: 'user' },
  { label: 'Rider demo account', email: 'demo.rider01@demo.borla.test', role: 'rider' },
];
const CHARS = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ23456789';
const newPassword = () =>
  'Bb7' + Array.from({ length: 13 }, () => CHARS[crypto.randomInt(CHARS.length)]).join('');

(async () => {
  const client = new MongoClient(process.env.DATABASE_URL, { serverSelectionTimeoutMS: 15000 });
  await client.connect();
  try {
    const users = client.db().collection('User');
    const found = [];
    for (const a of ACCOUNTS) {
      const u = await users.findOne(
        { email: a.email, role: a.role, isDeleted: { $ne: true } },
        { projection: { _id: 1, name: 1, status: 1 } },
      );
      // Demo records always have an id that starts with "dede".
      if (!u || !u._id.toHexString().startsWith('dede')) throw new Error(`Demo account missing: ${a.email}`);
      const v = await client.db().collection('Verification').findOne({ _id: new ObjectId(u._id) });
      console.log(`${a.label}: ${a.email} (${u.name}), status ${u.status}, verified ${v?.status === true}`);
      found.push({ ...a, id: u._id, password: newPassword() });
    }
    if (!APPLY) return console.log('Dry run: nothing changed. Add --apply to set the passwords.');

    // Saved first, so a password is never set without being recorded.
    const file = path.resolve(__dirname, '..', 'private', 'review-accounts.txt');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      found.map(a => `${a.label}\nEmail: ${a.email}\nPassword: ${a.password}\n`).join('\n'),
      { mode: 0o600 },
    );
    const rounds = Number(process.env.BCRYPT_SALT_ROUNDS) || 10;
    for (const a of found) {
      await users.updateOne(
        { _id: a.id },
        { $set: { password: await bcrypt.hash(a.password, rounds), refreshFamilies: [], updatedAt: new Date() } },
      );
    }
    console.log(`Passwords set. Open this file to see them: ${file}`);
  } finally {
    await client.close();
  }
})().catch(e => {
  console.error('Failed:', e.message.replace(/mongodb(\+srv)?:\/\/\S+/g, '<hidden>'));
  process.exit(1);
});
