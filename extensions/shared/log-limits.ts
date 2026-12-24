/**
 * Size and age limits for `~/.pi/logs` (#2091).
 *
 * Pure parsing, used by `file-logger.ts` itself, so this module must never log. An invalid
 * value always means "delete nothing", never the default.
 */

const MB = 1024 * 1024;

/** Accepted suffixes. A bare number is MB (`2048` = 2G). */
const UNITS: Record<string, number> = {
  "": MB,
  b: 1,
  k: 1024,
  kb: 1024,
  kib: 1024,
  m: MB,
  mb: MB,
  mib: MB,
  g: 1024 * MB,
  gb: 1024 * MB,
  gib: 1024 * MB,
  t: 1024 * 1024 * MB,
  tb: 1024 * 1024 * MB,
  tib: 1024 * 1024 * MB,
};

/**
 * Parse a size setting (`2G`, `2GiB`, `2048M`, `1.5G`, bare `2048` = MB, `0` = off).
 * Returns undefined for anything else — callers must then delete nothing: a bad
 * value may only ever clean less, never more.
 */
export function parseSize(raw: string | number | null | undefined): number | undefined {
  const match = /^(\d+(?:\.\d+)?)([a-z]*)$/.exec(String(raw ?? "").trim().toLowerCase());
  if (!match) return undefined;
  const unit = UNITS[match[2]];
  if (unit === undefined) return undefined;
  const value = Number(match[1]);
  return Number.isFinite(value) ? Math.round(value * unit) : undefined;
}

export type LogLimitKey = "logs_retention_days" | "logs_max_size" | "log_max_file_size";

export interface LogLimits {
  /** 0 disables. */
  retentionDays: number;
  /** 0 disables. */
  maxBytes: number;
  /** 0 disables. */
  maxFileBytes: number;
  /** Settings with an unusable value; each is treated as disabled. */
  invalid: LogLimitKey[];
}

function parseDays(raw: unknown): number | undefined {
  const value = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : raw;
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 3650 ? value : undefined;
}

function parseSizeValue(raw: unknown): number | undefined {
  return typeof raw === "string" || typeof raw === "number" ? parseSize(raw) : undefined;
}

/** Build the limits from raw, unvalidated setting values. */
export function parseLogLimits(rawValue: (key: LogLimitKey) => unknown): LogLimits {
  const invalid: LogLimitKey[] = [];
  const read = (key: LogLimitKey, parse: (raw: unknown) => number | undefined): number => {
    const value = parse(rawValue(key));
    if (value === undefined) invalid.push(key);
    return value ?? 0;
  };
  return {
    retentionDays: read("logs_retention_days", parseDays),
    maxBytes: read("logs_max_size", parseSizeValue),
    maxFileBytes: read("log_max_file_size", parseSizeValue),
    invalid,
  };
}
