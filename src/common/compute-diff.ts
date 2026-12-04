// Field-by-field "before → after" diff for the activity log.
//
// Values are normalised before comparing so the log doesn't show noise such
// as "100.00 → 100" (decimal columns come back as strings) or a Date object
// vs the same day as a "YYYY-MM-DD" string.
const ymd = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

export function normalizeDiffValue(v: any): any {
  if (v === undefined || v === null || v === '') return null;
  if (v instanceof Date) return isNaN(v.getTime()) ? null : ymd(v);
  if (typeof v === 'string') {
    const s = v.trim();
    // "2026-12-04T00:00:00.000Z" style → just the day
    if (/^\d{4}-\d{2}-\d{2}T/.test(s)) {
      const d = new Date(s);
      return isNaN(d.getTime()) ? s : s.slice(0, 10);
    }
    if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
    return s;
  }
  return v;
}

function sameValue(a: any, b: any) {
  if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) < 0.0001;
  return String(a) === String(b);
}

export function computeDiff(
  before: Record<string, any>,
  after: Record<string, any>,
  fields: string[],
): Record<string, { from: any; to: any }> {
  const changes: Record<string, { from: any; to: any }> = {};
  for (const field of fields) {
    const oldVal = normalizeDiffValue(before[field]);
    const newVal = normalizeDiffValue(after[field]);
    if (!sameValue(oldVal, newVal)) {
      changes[field] = { from: oldVal, to: newVal };
    }
  }
  return changes;
}
