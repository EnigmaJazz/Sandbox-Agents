/**
 * Peak-hours rule for DeepSeek models (owner standing rule, 2026-11-25). Pure decisions, tested in
 * broker/tests/v2-peak-hours-guard.test.ts; the V2 entry is ../01-peak-hours-guard.ts.
 *
 * Peak: 01:00-04:00 and 06:00-10:00 UTC, Monday-Friday, except listed Chinese public holidays.
 * In peak, a session whose effective model is a DeepSeek model is refused before inference, unless the owner
 * has set an exception that has not yet expired. Other providers and models are never refused.
 *
 * Owner file (optional), $XDG_CONFIG_HOME/opencode/peak-hours.json:
 *   {"holidays": ["YYYY-MM-DD", ...], "exceptionUntil": "2026-11-25T10:00:00Z" | null}
 * A missing file means no holidays and no exception. A malformed file is ignored the same way: the rule
 * stays in force, so a typo can only make the guard stricter, never switch it off.
 */
export const PEAK_WINDOWS_UTC: ReadonlyArray<readonly [number, number]> = [[1, 4], [6, 10]];

export interface PeakConfig {
  holidays: ReadonlySet<string>;
  exceptionUntil: Date | null;
}

export interface PeakStatus {
  peak: boolean;
  reason: string;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

export function parsePeakConfig(raw: string | null): PeakConfig {
  const empty: PeakConfig = { holidays: new Set(), exceptionUntil: null };
  if (raw === null) return empty;
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return empty;
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) return empty;
  const record = data as Record<string, unknown>;
  const holidays = Array.isArray(record.holidays)
    ? record.holidays.filter((d): d is string => typeof d === "string" && DATE.test(d))
    : [];
  let exceptionUntil: Date | null = null;
  if (typeof record.exceptionUntil === "string" && /(Z|[+-]\d{2}:\d{2})$/.test(record.exceptionUntil)) {
    const t = new Date(record.exceptionUntil);
    if (!Number.isNaN(t.getTime())) exceptionUntil = t;
  }
  return { holidays: new Set(holidays), exceptionUntil };
}

export function peakStatus(now: Date, config: PeakConfig): PeakStatus {
  if (config.exceptionUntil && now < config.exceptionUntil) {
    return { peak: false, reason: `owner exception until ${config.exceptionUntil.toISOString()}` };
  }
  const day = now.getUTCDay();
  if (day === 0 || day === 6) return { peak: false, reason: "weekend" };
  if (config.holidays.has(now.toISOString().slice(0, 10))) return { peak: false, reason: "public holiday" };
  const hour = now.getUTCHours();
  for (const [start, end] of PEAK_WINDOWS_UTC) {
    if (hour >= start && hour < end) return { peak: true, reason: `peak until ${String(end).padStart(2, "0")}:00 UTC` };
  }
  return { peak: false, reason: "off-peak" };
}

/** True when the effective model is a DeepSeek model, by provider or model id. */
export function isDeepSeek(model: unknown): boolean {
  if (typeof model !== "object" || model === null) return false;
  const m = model as Record<string, unknown>;
  return [m.providerID, m.id, m.modelID].some((v) => typeof v === "string" && /deepseek/i.test(v));
}

export function peakRefusal(now: Date, config: PeakConfig, model: unknown): string | null {
  if (!isDeepSeek(model)) return null;
  const status = peakStatus(now, config);
  if (!status.peak) return null;
  return `peak_hours_refused: DeepSeek is paused during peak hours (${status.reason}). ` +
    "Owner standing rule; wait for the window to end or set an exception in peak-hours.json.";
}
