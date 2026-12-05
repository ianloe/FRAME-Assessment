import { stringify as stringifyCsv } from 'csv-stringify/sync';

const FORMULA_TRIGGER_RE = /^[\s\u0000-\u001f]*[=+\-@\t\r]/;

function sanitizeCsvCell(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  if (FORMULA_TRIGGER_RE.test(value)) {
    return `'${value}`;
  }
  return value;
}

export function stringifySafeCsv(rows: Array<Record<string, unknown>>): string {
  const sanitized = rows.map((row) => {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(row)) {
      out[k] = sanitizeCsvCell(v);
    }
    return out;
  });
  return stringifyCsv(sanitized, { header: true });
}
