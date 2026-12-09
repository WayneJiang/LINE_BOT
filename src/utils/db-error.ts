/** 只允許安全的代碼格式（SQLSTATE / constraint 名稱），避免把原始訊息寫進 log */
const SAFE_DB_TOKEN = /^[A-Za-z0-9_]{1,63}$/;

/** lock_timeout 逾時的 SQLSTATE */
export const PG_LOCK_NOT_AVAILABLE = "55P03";

export interface DbErrorInfo {
  code?: string;
  constraint?: string;
}

const pickSafe = (value: unknown): string | undefined =>
  typeof value === "string" && SAFE_DB_TOKEN.test(value) ? value : undefined;

/**
 * 只取出 DB 錯誤的 code / constraint，其餘（message、parameters、query、detail）一律丟棄。
 * 格式不符的值會被忽略。
 */
export function dbErrorInfo(err: unknown): DbErrorInfo {
  if (typeof err !== "object" || err === null) return {};
  const e = err as {
    code?: unknown;
    constraint?: unknown;
    driverError?: { code?: unknown; constraint?: unknown };
  };
  const info: DbErrorInfo = {};
  const code = pickSafe(e.code) ?? pickSafe(e.driverError?.code);
  const constraint =
    pickSafe(e.constraint) ?? pickSafe(e.driverError?.constraint);
  if (code) info.code = code;
  if (constraint) info.constraint = constraint;
  return info;
}

/** 是否為 lock_timeout 逾時（55P03） */
export function isLockTimeout(err: unknown): boolean {
  return dbErrorInfo(err).code === PG_LOCK_NOT_AVAILABLE;
}

/** deadlock 的 SQLSTATE */
export const PG_DEADLOCK_DETECTED = "40P01";

/** 拿不到鎖：lock_timeout 逾時（55P03）或 deadlock（40P01） */
export function isLockBusy(err: unknown): boolean {
  const code = dbErrorInfo(err).code;
  return code === PG_LOCK_NOT_AVAILABLE || code === PG_DEADLOCK_DETECTED;
}
