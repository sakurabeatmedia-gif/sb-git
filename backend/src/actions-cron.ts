/**
 * SB Git — cron expressions for `on: schedule` (Tim SB Git Parity, A-4).
 *
 * Pure helpers, no I/O: validation + minute matching of the 5-field
 * POSIX cron GitHub Actions accepts (`minute hour day-of-month month
 * day-of-week`, UTC). Supported per field: `*`, `*\/n`, `a-b`, `a-b/n`,
 * `a,b,c`, single numbers, and month / day-of-week names (`JAN`–`DEC`,
 * `SUN`–`SAT`). GitHub runs scheduled workflows in UTC; the scheduler
 * calls cronMatches() once per UTC minute slot.
 *
 * Semantics follow Vixie cron for the day fields: when both day-of-month
 * and day-of-week are restricted, a run fires when EITHER matches; when
 * only one is restricted, that one must match.
 */
const MONTH_NAMES: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};
const DOW_NAMES: Record<string, number> = {
  sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6,
};

const FIELD_RANGES: Array<{ min: number; max: number; names?: Record<string, number>; label: string }> = [
  { min: 0, max: 59, label: "minute" },
  { min: 0, max: 23, label: "hour" },
  { min: 1, max: 31, label: "day of month" },
  { min: 1, max: 12, names: MONTH_NAMES, label: "month" },
  { min: 0, max: 7, names: DOW_NAMES, label: "day of week" },
];

function parseAtom(raw: string, range: { min: number; max: number; names?: Record<string, number> }): number | null {
  const t = raw.trim().toLowerCase();
  if (range.names && t in range.names) return range.names[t];
  if (!/^\d+$/.test(t)) return null;
  const n = Number(t);
  if (n < range.min || n > range.max) return null;
  return n;
}

/** Parse one field into a matcher, or an error message. */
function parseField(
  raw: string,
  range: { min: number; max: number; names?: Record<string, number>; label: string },
): { matches: (n: number) => boolean; restricted: boolean } | string {
  const field = raw.trim();
  if (!field) return `${range.label} field is empty`;
  if (field === "*") return { matches: () => true, restricted: false };
  const values = new Set<number>();
  for (const partRaw of field.split(",")) {
    const part = partRaw.trim();
    if (!part) return `${range.label} field "${raw}": empty list item`;
    const slash = part.indexOf("/");
    let base = part;
    let step = 1;
    if (slash >= 0) {
      base = part.slice(0, slash);
      const stepRaw = part.slice(slash + 1);
      if (!/^\d+$/.test(stepRaw)) return `${range.label} field "${raw}": invalid step "${stepRaw}"`;
      step = Number(stepRaw);
      if (step < 1) return `${range.label} field "${raw}": step must be >= 1`;
    }
    if (base === "*") {
      for (let n = range.min; n <= range.max; n += step) values.add(n);
      continue;
    }
    const dash = base.indexOf("-");
    if (dash >= 0) {
      const lo = parseAtom(base.slice(0, dash), range);
      const hi = parseAtom(base.slice(dash + 1), range);
      if (lo === null || hi === null) return `${range.label} field "${raw}": invalid range "${base}"`;
      if (lo > hi) return `${range.label} field "${raw}": range start ${lo} is after end ${hi}`;
      for (let n = lo; n <= hi; n += step) values.add(n);
      continue;
    }
    const single = parseAtom(base, range);
    if (single === null) return `${range.label} field "${raw}": "${base}" is not a valid ${range.label} value (${range.min}-${range.max})`;
    values.add(single);
  }
  if (!values.size) return `${range.label} field "${raw}": no values`;
  return { matches: (n: number) => values.has(n), restricted: true };
}

export interface ParsedCron {
  fields: Array<{ matches: (n: number) => boolean; restricted: boolean }>;
}

/** Parse + validate. Returns the parsed cron, or an error string. */
export function parseCron(expr: string): ParsedCron | string {
  const trimmed = (expr || "").trim();
  if (!trimmed) return "cron expression is empty";
  const parts = trimmed.split(/\s+/);
  if (parts.length !== 5) {
    return `cron "${expr}" must have exactly 5 fields (minute hour day-of-month month day-of-week), got ${parts.length}`;
  }
  const fields: ParsedCron["fields"] = [];
  for (let i = 0; i < 5; i++) {
    const parsed = parseField(parts[i], FIELD_RANGES[i]);
    if (typeof parsed === "string") return `cron "${expr}": ${parsed}`;
    fields.push(parsed);
  }
  return { fields };
}

/**
 * Validate a cron expression. Returns null when valid, otherwise a
 * human-readable reason (used as the rejection message: the scheduler
 * logs it and the workflow list surfaces it as `schedule_errors`).
 */
export function validateCron(expr: string): string | null {
  const parsed = parseCron(expr);
  return typeof parsed === "string" ? parsed : null;
}

/** Does this cron fire at `date` (UTC)? Assumes a valid expression. */
export function cronMatches(expr: string, date: Date): boolean {
  const parsed = parseCron(expr);
  if (typeof parsed === "string") return false;
  const [minute, hour, dom, month, dow] = parsed.fields;
  if (!minute.matches(date.getUTCMinutes())) return false;
  if (!hour.matches(date.getUTCHours())) return false;
  if (!month.matches(date.getUTCMonth() + 1)) return false;
  const domMatch = dom.matches(date.getUTCDate());
  // Day of week: 0 and 7 are both Sunday; getUTCDay() is 0-6.
  const dowMatch = dow.matches(date.getUTCDay()) || dow.matches(date.getUTCDay() === 0 ? 7 : -1);
  if (dom.restricted && dow.restricted) {
    if (!domMatch && !dowMatch) return false;
  } else if (dom.restricted) {
    if (!domMatch) return false;
  } else if (dow.restricted) {
    if (!dowMatch) return false;
  }
  return true;
}

/** Minute-precision UTC slot key, e.g. `2026-12-03T03:10Z`. */
export function scheduleSlot(date: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${date.getUTCFullYear()}-${p(date.getUTCMonth() + 1)}-${p(date.getUTCDate())}T${p(date.getUTCHours())}:${p(date.getUTCMinutes())}Z`;
}
