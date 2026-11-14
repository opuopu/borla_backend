// P2-RPT-1: CSV writer. Cells are escaped (quotes, commas, line breaks) and
// text cells that start with = + - @ (or tab / CR) are prefixed with a quote
// so a spreadsheet cannot run them as a formula. Numbers are written as plain
// integers (a negative amount is a number, not text, so it is not prefixed).

export const csvCell = (value: string | number | null | undefined): string => {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return Number.isFinite(value) ? String(Math.trunc(value)) : '';
  let s = value;
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export type CsvTable = {
  columns: { key: string; label: string }[];
  rows: Record<string, string | number>[];
  totals: Record<string, number>;
};

export const toCsv = (t: CsvTable): string => {
  const line = (cells: (string | number | null)[]) => cells.map(csvCell).join(',');
  const out = [line(['date', ...t.columns.map(col => col.label)])];
  for (const r of t.rows) out.push(line([r.date, ...t.columns.map(col => r[col.key] ?? 0)]));
  out.push(line(['TOTAL', ...t.columns.map(col => t.totals[col.key] ?? 0)]));
  return out.join('\r\n') + '\r\n';
};
