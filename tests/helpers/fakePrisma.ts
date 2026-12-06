// Small in-memory Prisma fake for the money tests (ledger, settlement,
// payment confirmation, withdrawals). It supports just what that code uses:
// equality / not / in / notIn / gt / gte / lt / lte / startsWith filters,
// `{ increment }` updates, create/createMany/upsert, count and `_sum`
// aggregates. `$transaction(fn)` runs fn on the same client and rolls every
// table back if fn throws (so a refused hold leaves nothing behind).
//
// `createFakePrisma({ strictNull: true })` copies how Prisma treats optional
// fields on MongoDB: `{ f: null }` matches a stored null only, never a field
// that was not written; `{ f: { isSet: false } }` matches only the missing
// field; and `{ increment }` on a missing or null number stays null. Without
// the option null and missing are the same (the older, lenient behaviour).
 
type Row = Record<string, any>;

const MODELS = [
  'user',
  'wallet',
  'transaction',
  'booking',
  'jobEvent',
  'jobQuote',
  'ledgerJournal',
  'ledgerAccount',
  'ledgerEntry',
  'paymentAllocation',
  'commissionReservation',
  'refund',
  'supportCase',
  'auditLog',
  'providerTransfer',
  'approvalRequest',
  // E2E-FIX-S7: disposal trip start and the settings cache.
  'disposalTrip',
  'station',
  'systemSetting',
] as const;

const DEFAULTS: Record<string, Row> = {
  booking: { eventSeq: 0 },
  paymentAllocation: { disputed: false, heldPesewas: 0 },
};

let counter = 0;
const newId = () => (++counter).toString(16).padStart(24, '0');

const isOp = (v: unknown): v is Row =>
  !!v && typeof v === 'object' && !(v instanceof Date) && !Array.isArray(v);

const cmp = (a: any, b: any) => (a instanceof Date || b instanceof Date ? +a - +b : a - b);

let strictNull = false;

const matches = (row: Row, where: Row = {}): boolean =>
  Object.entries(where).every(([k, v]) => {
    if (k === 'AND') return (v as Row[]).every(w => matches(row, w));
    if (k === 'OR') return (v as Row[]).some(w => matches(row, w));
    // Compound unique key of approval requests.
    if (k === 'makerId_idempotencyKey') return matches(row, v as Row);
    const x = row[k];
    if (!isOp(v)) return strictNull ? x === v : (x ?? null) === (v ?? null);
    return Object.entries(v).every(([op, val]) => {
      switch (op) {
        case 'isSet':
          return (x !== undefined) === val;
        case 'not':
          return (x ?? null) !== (val ?? null);
        case 'in':
          return (val as any[]).includes(x);
        case 'notIn':
          return !(val as any[]).includes(x);
        case 'gt':
          return x != null && cmp(x, val) > 0;
        case 'gte':
          return x != null && cmp(x, val) >= 0;
        case 'lt':
          return x != null && cmp(x, val) < 0;
        case 'lte':
          return x != null && cmp(x, val) <= 0;
        case 'startsWith':
          return typeof x === 'string' && x.startsWith(val as string);
        default:
          return true;
      }
    });
  });

const applyData = (row: Row, data: Row) => {
  for (const [k, v] of Object.entries(data)) {
    if (isOp(v) && 'increment' in v) row[k] = strictNull && row[k] == null ? null : (row[k] ?? 0) + v.increment;
    else if (isOp(v) && 'decrement' in v) row[k] = (row[k] ?? 0) - v.decrement;
    else if (v !== undefined) row[k] = v;
  }
};

export const createFakePrisma = (options: { strictNull?: boolean } = {}) => {
  strictNull = !!options.strictNull;
  const tables: Record<string, Row[]> = {};
  for (const m of MODELS) tables[m] = [];
  const client: any = {};

  const notFound = (m: string) => Object.assign(new Error(`${m} not found`), { code: 'P2025' });

  for (const m of MODELS) {
    const rows = tables[m];
    const withRelations = (r: Row, args: Row = {}) => {
      if (m === 'transaction' && args.include?.booking) {
        const b = tables.booking.find(x => x.id === r.bookingId) ?? null;
        return { ...r, booking: b ? { ...b } : null };
      }
      return { ...r };
    };
    const insert = (data: Row) => {
      if (data.id !== undefined && rows.some(r => r.id === data.id)) {
        throw Object.assign(new Error(`Unique constraint failed on ${m}.id`), { code: 'P2002' });
      }
      if (data.reference && rows.some(r => r.reference === data.reference)) {
        throw Object.assign(new Error(`Unique constraint failed on ${m}.reference`), { code: 'P2002' });
      }
      const row: Row = { ...(strictNull ? {} : (DEFAULTS[m] ?? {})), id: data.id ?? newId(), createdAt: new Date() };
      applyData(row, data);
      rows.push(row);
      return row;
    };
    client[m] = {
      findUnique: async (args: Row) => {
        const r = rows.find(x => matches(x, args.where));
        return r ? withRelations(r, args) : null;
      },
      findUniqueOrThrow: async (args: Row) => {
        const r = rows.find(x => matches(x, args.where));
        if (!r) throw notFound(m);
        return withRelations(r, args);
      },
      findFirst: async (args: Row = {}) => {
        const hit = rows.filter(x => matches(x, args.where));
        const [key, dir] = Object.entries((args.orderBy ?? {}) as Row)[0] ?? [];
        if (key) hit.sort((a, b) => (dir === 'desc' ? cmp(b[key], a[key]) : cmp(a[key], b[key])));
        const r = hit[0];
        return r ? withRelations(r, args) : null;
      },
      findMany: async (args: Row = {}) => {
        let out = rows.filter(x => matches(x, args.where));
        if (args.take) out = out.slice(0, args.take);
        return out.map(r => withRelations(r, args));
      },
      count: async (args: Row = {}) => rows.filter(x => matches(x, args.where)).length,
      aggregate: async (args: Row = {}) => {
        const hit = rows.filter(x => matches(x, args.where));
        const _sum: Row = {};
        for (const k of Object.keys(args._sum ?? {})) _sum[k] = hit.reduce((s, r) => s + (r[k] ?? 0), 0);
        return { _sum };
      },
      groupBy: async (args: Row = {}) => {
        const hit = rows.filter(x => matches(x, args.where));
        const groups = new Map<string, Row[]>();
        for (const r of hit) {
          const key = JSON.stringify((args.by as string[]).map(k => r[k]));
          groups.set(key, [...(groups.get(key) ?? []), r]);
        }
        return [...groups.values()].map(g => {
          const out: Row = {};
          for (const k of args.by as string[]) out[k] = g[0][k];
          out._sum = {};
          for (const k of Object.keys(args._sum ?? {})) out._sum[k] = g.reduce((s, r) => s + (r[k] ?? 0), 0);
          return out;
        });
      },
      create: async (args: Row) => ({ ...insert(args.data) }),
      createMany: async (args: Row) => {
        for (const d of args.data) insert(d);
        return { count: args.data.length };
      },
      update: async (args: Row) => {
        const r = rows.find(x => matches(x, args.where));
        if (!r) throw notFound(m);
        applyData(r, args.data);
        return { ...r };
      },
      updateMany: async (args: Row) => {
        const hit = rows.filter(x => matches(x, args.where));
        for (const r of hit) applyData(r, args.data);
        return { count: hit.length };
      },
      upsert: async (args: Row) => {
        const r = rows.find(x => matches(x, args.where));
        if (r) {
          applyData(r, args.update ?? {});
          return { ...r };
        }
        const created = insert({ ...args.create, id: args.create?.id ?? args.where.id });
        return { ...created };
      },
    };
  }

  client.$transaction = async (fn: (tx: any) => Promise<any>) => {
    const snapshot: Record<string, Row[]> = {};
    for (const m of MODELS) snapshot[m] = tables[m].map(r => ({ ...r }));
    try {
      return await fn(client);
    } catch (error) {
      for (const m of MODELS) tables[m].splice(0, tables[m].length, ...snapshot[m]);
      throw error;
    }
  };

  /** Direct access for seeding and assertions. */
  client.__tables = tables;
  client.__balance = (id: string): number =>
    tables.ledgerAccount.find(a => a.id === id)?.balancePesewas ?? 0;
  return client;
};

/** Account ids as built by ledger.service accountId(). */
export const acc = {
  rider: (id: string, code: string) => `rider:${id}:${code}:GHS`,
  customer: (id: string, code: string) => `customer:${id}:${code}:GHS`,
  platform: (code: string) => `platform:borla:${code}:GHS`,
};
