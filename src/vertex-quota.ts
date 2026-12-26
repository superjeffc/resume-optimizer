export const DEFAULT_VERTEX_DAILY_JOB_CAP = 25;
// Contains ":" so it can never match JOB_ID_REGEX (/^[a-zA-Z0-9_-]{8,128}$/) on /api/status/:jobId
export const VERTEX_QUOTA_DO_NAME = "system:vertex-daily-quota";
const VERTEX_QUOTA_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;

export interface VertexDailyQuotaStatus {
  dayKey: string;
  used: number;
  limit: number;
  remaining: number;
  resetsAt: string;
  retryAfterSeconds: number;
}

export interface VertexDailyQuotaResult extends VertexDailyQuotaStatus {
  allowed: boolean;
}

export interface SqlCursorLike<T> {
  toArray(): T[];
}

export interface SqlStorageLike {
  exec<T extends Record<string, SqlStorageValue> = Record<string, SqlStorageValue>>(
    query: string,
    ...bindings: unknown[]
  ): SqlCursorLike<T>;
}

export function parseVertexDailyCap(
  raw: unknown,
  fallback = DEFAULT_VERTEX_DAILY_JOB_CAP
): number {
  if (raw === undefined || raw === null) return fallback;
  const trimmed = String(raw).trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) return fallback;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0) return fallback;
  return parsed;
}

export function formatUtcDayKey(nowMs = Date.now()): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

export function getNextUtcMidnightMs(nowMs = Date.now()): number {
  const d = new Date(nowMs);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 0, 0, 0);
}

export function buildQuotaTiming(nowMs = Date.now()): {
  dayKey: string;
  resetsAt: string;
  retryAfterSeconds: number;
} {
  const dayKey = formatUtcDayKey(nowMs);
  const nextMidnightMs = getNextUtcMidnightMs(nowMs);
  return {
    dayKey,
    resetsAt: new Date(nextMidnightMs).toISOString(),
    retryAfterSeconds: Math.max(1, Math.ceil((nextMidnightMs - nowMs) / 1000)),
  };
}

function readDayUsed(sql: SqlStorageLike, dayKey: string): number {
  const rows = sql
    .exec<{ used: number }>("SELECT used FROM vertex_daily_quota WHERE day_key = ?", dayKey)
    .toArray();
  if (rows.length === 0) return 0;
  const val = Number(rows[0].used);
  return Number.isFinite(val) && val > 0 ? Math.floor(val) : 0;
}

export function readVertexDailyQuotaStatus(
  sql: SqlStorageLike,
  limit: number,
  nowMs = Date.now()
): VertexDailyQuotaStatus {
  const normalizedLimit = Math.max(0, Math.floor(limit));
  const { dayKey, resetsAt, retryAfterSeconds } = buildQuotaTiming(nowMs);
  const used = readDayUsed(sql, dayKey);
  return {
    dayKey,
    used,
    limit: normalizedLimit,
    remaining: Math.max(0, normalizedLimit - used),
    resetsAt,
    retryAfterSeconds,
  };
}

export function consumeVertexDailyQuota(
  sql: SqlStorageLike,
  limit: number,
  nowMs = Date.now()
): VertexDailyQuotaResult {
  const normalizedLimit = Math.max(0, Math.floor(limit));
  const { dayKey, resetsAt, retryAfterSeconds } = buildQuotaTiming(nowMs);
  const currentUsed = readDayUsed(sql, dayKey);

  if (normalizedLimit <= 0 || currentUsed >= normalizedLimit) {
    return {
      allowed: false,
      dayKey,
      used: currentUsed,
      limit: normalizedLimit,
      remaining: 0,
      resetsAt,
      retryAfterSeconds,
    };
  }

  const nextUsed = currentUsed + 1;
  sql.exec(
    `INSERT INTO vertex_daily_quota (day_key, used, updated_at)
     VALUES (?, 1, ?)
     ON CONFLICT(day_key) DO UPDATE SET used = used + 1, updated_at = excluded.updated_at`,
    dayKey,
    nowMs
  );

  // Opportunistically prune stale rows older than 14 days
  const cutoffMs = nowMs - VERTEX_QUOTA_RETENTION_MS;
  sql.exec("DELETE FROM vertex_daily_quota WHERE updated_at < ?", cutoffMs);

  return {
    allowed: true,
    dayKey,
    used: nextUsed,
    limit: normalizedLimit,
    remaining: Math.max(0, normalizedLimit - nextUsed),
    resetsAt,
    retryAfterSeconds,
  };
}

export function refundVertexDailyQuota(
  sql: SqlStorageLike,
  dayKey: string,
  nowMs = Date.now()
): void {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dayKey)) return;
  sql.exec(
    `UPDATE vertex_daily_quota
     SET used = CASE WHEN used > 0 THEN used - 1 ELSE 0 END,
         updated_at = ?
     WHERE day_key = ?`,
    nowMs,
    dayKey
  );
}
