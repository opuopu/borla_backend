import fs from 'fs';
import os from 'os';
import path from 'path';
import { BSON, ObjectId } from 'mongodb';

const snapshot = require('../scripts/db-snapshot.cjs');

type Doc = Record<string, unknown>;

// A fake Db exposing ONLY read methods. Any write (insertOne, updateOne,
// deleteMany, createIndex, drop, ...) would throw "is not a function".
function readOnlyDb(data: Record<string, Doc[]>) {
  const calls: string[] = [];
  const asyncCursor = (docs: Doc[]) => ({
    async *[Symbol.asyncIterator]() {
      for (const doc of docs) yield doc;
    },
  });
  const match = (doc: Doc, filter: Doc) => {
    const idFilter = filter._id as { $in?: ObjectId[] } | undefined;
    if (!idFilter?.$in) return true;
    return idFilter.$in.some(id => id.equals(doc._id as ObjectId));
  };
  const db = {
    databaseName: 'fake_db',
    listCollections: () => {
      calls.push('listCollections');
      return {
        toArray: async () =>
          Object.keys(data).map(name => ({ name, type: 'collection' })),
      };
    },
    collection: (name: string) =>
      Object.freeze({
        find: (filter: Doc = {}) => {
          calls.push(`find:${name}`);
          return asyncCursor((data[name] ?? []).filter(d => match(d, filter)));
        },
        listIndexes: () => {
          calls.push(`listIndexes:${name}`);
          return { toArray: async () => [{ v: 2, key: { _id: 1 }, name: '_id_' }] };
        },
      }),
  };
  return { db, calls };
}

describe('toPesewas', () => {
  it('converts float GHS to integer pesewas and flags inexact values', () => {
    expect(snapshot.toPesewas(12.5)).toEqual({ pesewas: 1250, exact: true });
    expect(snapshot.toPesewas(0.1 + 0.2)).toEqual({ pesewas: 30, exact: true });
    expect(snapshot.toPesewas(-4)).toEqual({ pesewas: -400, exact: true });
    expect(snapshot.toPesewas(1.005)).toEqual({ pesewas: 100, exact: false });
    expect(snapshot.toPesewas(10.123)).toEqual({ pesewas: 1012, exact: false });
    expect(snapshot.toPesewas(undefined)).toEqual({ pesewas: null, exact: false });
    expect(snapshot.toPesewas(NaN)).toEqual({ pesewas: null, exact: false });
  });
});

describe('toCsv', () => {
  it('escapes commas and quotes', () => {
    const csv = snapshot.toCsv([{ walletId: 'a,b', role: 'say "hi"' }]);
    expect(csv.split('\n')[1]).toBe('"a,b",,"say ""hi""",,,,,,,');
  });
});

describe('runSnapshot (read-only)', () => {
  let outDir: string;

  beforeEach(() => {
    outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'borla-snapshot-'));
  });

  afterEach(() => {
    fs.rmSync(outDir, { recursive: true, force: true });
  });

  it('dumps every collection and writes per-wallet balances with totals', async () => {
    const rider = new ObjectId();
    const customer = new ObjectId();
    const ghost = new ObjectId();
    const created = new Date('2026-01-02T03:04:05.000Z');
    const data: Record<string, Doc[]> = {
      User: [
        { _id: rider, role: 'rider', status: 'active', password: 'hash' },
        { _id: customer, role: 'user', status: 'active', password: 'hash' },
      ],
      wallets: [
        { _id: new ObjectId(), userId: rider, balance: 320.5, createdAt: created },
        { _id: new ObjectId(), userId: customer, balance: -15, createdAt: created },
        { _id: new ObjectId(), userId: ghost, balance: 1.005, createdAt: created },
      ],
      'system.views': [{ _id: 'x' }],
    };
    const { db, calls } = readOnlyDb(data);

    const manifest = await snapshot.runSnapshot({
      db,
      outDir,
      now: new Date('2026-11-12T10:00:00.000Z'),
    });

    // Only read operations were used.
    expect(calls.every(c => /^(listCollections|find:|listIndexes:)/.test(c))).toBe(true);

    expect(manifest.readOnly).toBe(true);
    expect(manifest.database).toBe('fake_db');
    expect(Object.keys(manifest.collections)).toEqual(['User', 'wallets']);
    expect(manifest.collections.wallets.documents).toBe(3);

    // Full dump keeps BSON types (ObjectId, Date) via canonical EJSON.
    const lines = fs
      .readFileSync(path.join(outDir, 'wallets.ndjson'), 'utf8')
      .trim()
      .split('\n');
    expect(lines).toHaveLength(3);
    const restored = BSON.EJSON.parse(lines[0], { relaxed: false }) as Doc;
    expect(restored.userId).toBeInstanceOf(ObjectId);
    expect(restored.createdAt).toBeInstanceOf(Date);
    expect(fs.existsSync(path.join(outDir, 'system.views.ndjson'))).toBe(false);

    const balances = JSON.parse(
      fs.readFileSync(path.join(outDir, 'wallet-balances.json'), 'utf8'),
    );
    expect(balances.wallets).toHaveLength(3);
    const riderRow = balances.wallets.find(
      (w: Doc) => w.userId === rider.toHexString(),
    );
    expect(riderRow).toMatchObject({
      role: 'rider',
      balance: 320.5,
      balancePesewas: 32050,
      exactInPesewas: true,
      createdAt: created.toISOString(),
    });
    // No password hash or other user fields in the balance file.
    expect(JSON.stringify(balances)).not.toContain('hash');

    expect(balances.summary).toMatchObject({
      walletCount: 3,
      totalPesewas: 32050 - 1500 + 100,
      negativeCount: 1,
      inexactCount: 1,
      orphanCount: 1,
      byRole: {
        rider: { count: 1, totalPesewas: 32050 },
        user: { count: 1, totalPesewas: -1500 },
        unknown: { count: 1, totalPesewas: 100 },
      },
    });

    const csv = fs.readFileSync(path.join(outDir, 'wallet-balances.csv'), 'utf8');
    expect(csv.trim().split('\n')).toHaveLength(4);

    // Manifest checksums cover every other file.
    expect(Object.keys(manifest.files).sort()).toEqual(
      [
        'User.indexes.json',
        'User.ndjson',
        'wallet-balances.csv',
        'wallet-balances.json',
        'wallets.indexes.json',
        'wallets.ndjson',
      ].sort(),
    );
    expect(manifest.files['wallets.ndjson']).toMatch(/^[0-9a-f]{64}$/);
  });
});
