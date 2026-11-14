// P2-FIN-1: safe in-memory CSV parsing for the provider and bank statements.
// No dependency: a small RFC 4180 reader (quotes, doubled quotes, CRLF, BOM)
// with hard limits so an upload cannot exhaust memory or CPU. Amounts are
// parsed from their decimal text to integer pesewas (no float arithmetic).
import { ghsToPesewas } from '../../utils/money';

export const CSV_MAX_BYTES = 5 * 1024 * 1024;
export const CSV_MAX_LINES = 20_000; // data lines, header not counted
const MAX_FIELD_LENGTH = 200;
const MAX_ERRORS = 20;
const INT32_MAX = 2_147_483_647;

export const PROVIDER_COLUMNS = ['date', 'clientReference', 'transactionId', 'type', 'amount', 'charges'] as const;
export const BANK_COLUMNS = ['date', 'reference', 'amount'] as const;
export const STATEMENT_TYPES = ['collection', 'payout', 'refund'] as const;
export type StatementType = (typeof STATEMENT_TYPES)[number];

export class CsvError extends Error {
  constructor(
    message: string,
    public details: string[] = [],
  ) {
    super(message);
  }
}

/** Splits the text into rows of fields. Throws CsvError on malformed quoting or limits. */
export const parseCsvRows = (input: string): string[][] => {
  let text = input;
  if (text.length > CSV_MAX_BYTES) throw new CsvError('The file is larger than 5 MB');
  if (text.includes('\u0000')) throw new CsvError('The file is not a text CSV');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let fieldWasQuoted = false;
  const pushField = () => {
    if (field.length > MAX_FIELD_LENGTH) throw new CsvError('A field is longer than 200 characters');
    row.push(field);
    field = '';
    fieldWasQuoted = false;
  };
  const pushRow = () => {
    pushField();
    // A blank line (one empty unquoted field) is skipped.
    if (!(row.length === 1 && row[0].trim() === '')) {
      rows.push(row);
      if (rows.length > CSV_MAX_LINES + 1) throw new CsvError(`The file has more than ${CSV_MAX_LINES} lines`);
    }
    row = [];
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else {
        field += c;
        if (field.length > MAX_FIELD_LENGTH) throw new CsvError('A field is longer than 200 characters');
      }
    } else if (c === '"' && field === '' && !fieldWasQuoted) {
      quoted = true;
      fieldWasQuoted = true;
    } else if (c === ',') pushField();
    else if (c === '\n') pushRow();
    else if (c === '\r') {
      if (text[i + 1] === '\n') i++;
      pushRow();
    } else {
      if (fieldWasQuoted) throw new CsvError('Text after a closing quote');
      field += c;
    }
  }
  if (quoted) throw new CsvError('A quoted field is not closed');
  if (field !== '' || row.length) pushRow();
  return rows;
};

const REF = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;
const DAY = /^(\d{4})-(\d{2})-(\d{2})(?:[T ].*)?$/;

const validDay = (v: string) => {
  const m = DAY.exec(v);
  if (!m) return null;
  const iso = `${m[1]}-${m[2]}-${m[3]}`;
  const d = new Date(`${iso}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === iso ? iso : null;
};

const parseAmount = (v: string, allowNegative: boolean): number | null => {
  const t = v.trim();
  if (!/^-?\d+(\.\d{1,2})?$/.test(t)) return null;
  const n = ghsToPesewas(t);
  if (n < 0 && !allowNegative) return null;
  // The database stores 32-bit integers (about GHS 21.4 million).
  return Math.abs(n) <= INT32_MAX ? n : null;
};

const header = (rows: string[][], columns: readonly string[], required: readonly string[]) => {
  if (!rows.length) throw new CsvError('The file is empty');
  const names = rows[0].map(h => h.trim().toLowerCase());
  const index = new Map<string, number>();
  for (const c of columns) {
    const i = names.indexOf(c.toLowerCase());
    if (i >= 0) index.set(c, i);
  }
  const missing = required.filter(c => !index.has(c));
  if (missing.length) throw new CsvError(`Missing column(s): ${missing.join(', ')}`);
  return index;
};

export type ProviderRow = {
  lineNo: number;
  date: string;
  reference: string;
  transactionId: string | null;
  type: StatementType;
  amountPesewas: number;
  chargesPesewas: number | null;
};

export type BankRow = { lineNo: number; date: string; reference: string; amountPesewas: number };

const finish = <T>(rows: T[], errors: string[], total: number): { rows: T[]; totalPesewas: number } => {
  if (errors.length) throw new CsvError('The file has invalid lines; nothing was saved', errors);
  return { rows, totalPesewas: total };
};

/** Provider statement: date, clientReference, transactionId, type, amount, charges. */
export const parseProviderStatement = (text: string, opts: { date?: string } = {}) => {
  const raw = parseCsvRows(text);
  const idx = header(raw, PROVIDER_COLUMNS, ['date', 'clientReference', 'type', 'amount']);
  const out: ProviderRow[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();
  let total = 0;
  const cell = (r: string[], c: string) => (idx.has(c) ? (r[idx.get(c)!] ?? '').trim() : '');
  for (let i = 1; i < raw.length; i++) {
    const r = raw[i];
    const bad = (m: string) => {
      if (errors.length < MAX_ERRORS) errors.push(`line ${i + 1}: ${m}`);
    };
    const date = validDay(cell(r, 'date'));
    const reference = cell(r, 'clientReference');
    const transactionId = cell(r, 'transactionId');
    const type = cell(r, 'type').toLowerCase();
    const amount = parseAmount(cell(r, 'amount'), false);
    const chargesText = cell(r, 'charges');
    const charges = chargesText === '' ? null : parseAmount(chargesText, false);
    const typeOk = (STATEMENT_TYPES as readonly string[]).includes(type);
    if (!date) bad('date must be YYYY-MM-DD');
    else if (opts.date && date !== opts.date) bad(`date ${date} is not the run day ${opts.date}`);
    if (!REF.test(reference)) bad('clientReference is missing or has unsupported characters');
    if (transactionId && !REF.test(transactionId)) bad('transactionId has unsupported characters');
    if (!typeOk) bad('type must be collection, payout or refund');
    if (amount === null) bad('amount must be a decimal with at most 2 places, not negative');
    if (chargesText !== '' && charges === null) bad('charges must be a decimal with at most 2 places, not negative');
    const key = `${type}:${reference}`;
    if (seen.has(key)) bad(`duplicate ${type} for ${reference}`);
    seen.add(key);
    if (date && amount !== null && REF.test(reference) && typeOk) {
      out.push({
        lineNo: i + 1,
        date,
        reference,
        transactionId: transactionId || null,
        type: type as StatementType,
        amountPesewas: amount,
        chargesPesewas: charges,
      });
      total += amount;
    }
  }
  return finish(out, errors, total);
};

/** Bank statement: date, reference, amount (a settlement debit may be negative). */
export const parseBankStatement = (text: string, opts: { from?: string; to?: string } = {}) => {
  const raw = parseCsvRows(text);
  const idx = header(raw, BANK_COLUMNS, BANK_COLUMNS);
  const out: BankRow[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();
  let total = 0;
  for (let i = 1; i < raw.length; i++) {
    const r = raw[i];
    const bad = (m: string) => {
      if (errors.length < MAX_ERRORS) errors.push(`line ${i + 1}: ${m}`);
    };
    const date = validDay((r[idx.get('date')!] ?? '').trim());
    const reference = (r[idx.get('reference')!] ?? '').trim();
    const amount = parseAmount(r[idx.get('amount')!] ?? '', true);
    if (!date) bad('date must be YYYY-MM-DD');
    else if ((opts.from && date < opts.from) || (opts.to && date > opts.to)) {
      bad(`date ${date} is outside ${opts.from} to ${opts.to}`);
    }
    if (!REF.test(reference)) bad('reference is missing or has unsupported characters');
    if (amount === null) bad('amount must be a decimal with at most 2 places');
    if (seen.has(reference)) bad(`duplicate reference ${reference}`);
    seen.add(reference);
    if (date && amount !== null && REF.test(reference)) {
      out.push({ lineNo: i + 1, date, reference, amountPesewas: amount });
      total += amount;
    }
  }
  return finish(out, errors, total);
};
