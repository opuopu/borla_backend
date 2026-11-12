// Hubtel request helpers (developers.hubtel.com, read 2026-11-12).

/** Hubtel rejects descriptions with special characters (code 2001). */
export const hubtelDescription = (text: string) =>
  text.replace(/[^A-Za-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100) || 'Borla Borla';

/** MSISDN in the 233XXXXXXXXX form Hubtel expects ("+233..", "0..", "233.."). */
export const hubtelMsisdn = (phone: string | null | undefined) => {
  const digits = String(phone ?? '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.startsWith('233')) return digits;
  if (digits.startsWith('0')) return `233${digits.slice(1)}`;
  return digits.length === 9 ? `233${digits}` : digits;
};

/** Case-insensitive field read (Hubtel mixes `Data`/`data`, `TransactionId`/`transactionId`). */
export const pick = (obj: unknown, ...keys: string[]): unknown => {
  if (!obj || typeof obj !== 'object') return undefined;
  const rec = obj as Record<string, unknown>;
  for (const k of keys) {
    const hit = Object.keys(rec).find(x => x.toLowerCase() === k.toLowerCase());
    if (hit !== undefined && rec[hit] !== undefined && rec[hit] !== null) return rec[hit];
  }
  return undefined;
};
