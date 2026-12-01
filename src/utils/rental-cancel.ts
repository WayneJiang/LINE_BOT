import type { DataSource, EntityManager } from "typeorm";
import { VenueRentalStatus } from "../enums/enum-constant";
import { FREELANCE_RENTAL_LOCK_NS, LOCK_TIMEOUT } from "./overlap";
import { CHECKIN_DEADLINE_SQL } from "./rental-status";
import {
  CHECKIN_WINDOW_MINUTES,
  LATE_CREATE_GRACE_MINUTES,
  isAfterCheckInDeadline,
  isNotStarted,
} from "./rental-time";

/**
 * 我的預約（第一頁）：自己的、未取消、Reserved、尚未開始的預約。
 * 參數：$1 教練 id、$2 now、$3 LIMIT（PAGE_SIZE + 1，用來判斷是否還有下一頁）
 */
export const MY_RESERVATIONS_FIRST_SQL = `SELECT id, "startAt", "endAt" FROM "VenueRental"
 WHERE "freelanceCoach" = $1 AND "deletedDate" IS NULL
   AND "status" = 'Reserved' AND "startAt" > $2::timestamp
 ORDER BY "startAt", "id"
 LIMIT $3`;

/** 我的預約（下一頁）：多 $4 上一頁最後一筆的 startAt、$5 id（keyset） */
export const MY_RESERVATIONS_NEXT_SQL = `SELECT id, "startAt", "endAt" FROM "VenueRental"
 WHERE "freelanceCoach" = $1 AND "deletedDate" IS NULL
   AND "status" = 'Reserved' AND "startAt" > $2::timestamp
   AND ("startAt", "id") > ($4::timestamp, $5::int)
 ORDER BY "startAt", "id"
 LIMIT $3`;

/**
 * 「場租簽到」沒有可簽到的 Reserved 時，查詢目前是否已有簽到中的紀錄（唯讀）。
 * 參數：$1 教練 id（一律來自 resolveCaller，不得來自 postback）、$2 now、
 * $3 MAX_RENTAL_MINUTES、$4 CHECKIN_WINDOW_MINUTES。
 * `startAt <= now + 時間窗` 等同「startAt − 時間窗 <= now」；`endAt > now` 表示尚未結束；
 * `startAt >= now − MAX_RENTAL_MINUTES` 與 OVERLAP_SQL 的下界相同，讓索引可用。
 * 時間參數的型別與傳值方式與 checkIn 的既有查詢一致（$n::timestamp、直接傳 Date）。
 */
export const CHECKED_IN_NOW_SQL = `SELECT id, "startAt", "endAt" FROM "VenueRental"
 WHERE "freelanceCoach" = $1 AND "status" = 'CheckedIn' AND "deletedDate" IS NULL
   AND "startAt" >= $2::timestamp - make_interval(mins => $3)
   AND "startAt" <= $2::timestamp + make_interval(mins => $4)
   AND "endAt" > $2::timestamp
 ORDER BY "startAt" DESC, "id" DESC LIMIT 1`;

/**
 * 「場租簽到」查詢：自己的、簽到開放中的 Reserved（start − W <= now <= 簽到截止）。
 * 參數：$1 教練 id（一律來自 resolveCaller）、$2 now。
 * 分鐘數由 rental-time.ts 的常數插值（載入時已斷言為正整數）：
 * `startAt >= now − (W + G)`（截止最多為 start + W + G，更早開始的列不可能符合，並讓索引可用）、
 * `startAt <= now + W`（簽到開始一側）、`簽到截止 >= now`。
 */
export const CHECKIN_ELIGIBLE_SQL = `SELECT id, "startAt", "endAt", "status", "createdDate" FROM "VenueRental"
 WHERE "freelanceCoach" = $1 AND "status" = 'Reserved' AND "deletedDate" IS NULL
   AND "startAt" >= $2::timestamp - make_interval(mins => ${CHECKIN_WINDOW_MINUTES + LATE_CREATE_GRACE_MINUTES})
   AND "startAt" <= $2::timestamp + make_interval(mins => ${CHECKIN_WINDOW_MINUTES})
   AND ${CHECKIN_DEADLINE_SQL} >= $2::timestamp
 ORDER BY "startAt", "id"`;

/** 取消前讀取該筆（含已取消的列），供診斷使用。參數：$1 id、$2 教練 id */
export const CANCEL_SELECT_SQL = `SELECT id, "startAt", "endAt", "status", "deletedDate", "createdDate" FROM "VenueRental"
 WHERE "id" = $1 AND "freelanceCoach" = $2`;

/**
 * 條件式軟刪除（與診斷重複，作為最後防線）。
 * 參數：$1 id、$2 教練 id、$3 lockedNow
 */
export const CANCEL_SQL = `UPDATE "VenueRental"
   SET "deletedDate" = $3::timestamp, "updatedDate" = $3::timestamp
 WHERE "id" = $1 AND "freelanceCoach" = $2
   AND "status" = 'Reserved' AND "deletedDate" IS NULL
   AND $3::timestamp < "startAt"
RETURNING "id", "startAt", "endAt"`;

/**
 * UPDATE ... RETURNING 的列。TypeORM（pg）的 manager.query 回傳 [rows, affectedCount]；
 * 也容許直接回傳列陣列。
 */
export function returningRows<T>(result: unknown): T[] {
  if (!Array.isArray(result)) return [];
  if (result.length === 2 && Array.isArray(result[0])) {
    return result[0] as T[];
  }
  return result as T[];
}

export type CancelDiagnosis =
  | "OK"
  | "NOT_FOUND"
  | "ALREADY_CANCELLED"
  | "CHECKED_IN"
  | "STARTED"
  | "NO_SHOW";

export interface CancelCandidate {
  startAt: Date;
  /** 簽到截止的推導來源（STARTED / NO_SHOW 分界）；必填鍵，沒有時傳 null */
  createdDate: Date | null;
  status: VenueRentalStatus;
  deletedDate?: Date | null;
}

/**
 * 診斷一筆預約能否取消（LINE 與 A12 共用）。順序：
 * 查無 → 已取消 → 已簽到 → 尚未開始 OK → 已開始（含簽到開放中）STARTED → 已超過簽到截止 NO_SHOW。
 * 可否取消只看 now < startAt；STARTED / NO_SHOW 的分界與 deriveRentalStatus 一致：
 * now == 簽到截止 仍是 STARTED，+ 1ms 起為 NO_SHOW。
 */
export function diagnoseCancellable(
  row: CancelCandidate | null | undefined,
  now: Date,
): CancelDiagnosis {
  if (!row) return "NOT_FOUND";
  if (row.deletedDate) return "ALREADY_CANCELLED";
  if (row.status === VenueRentalStatus.CheckedIn) return "CHECKED_IN";
  const start = new Date(row.startAt);
  if (isNotStarted(start, now)) return "OK";
  const createdDate =
    row.createdDate == null ? null : new Date(row.createdDate);
  return isAfterCheckInDeadline(start, createdDate, now)
    ? "NO_SHOW"
    : "STARTED";
}

export type TryLockResult<T> = { kind: "busy" } | { kind: "ok"; value: T };

/**
 * 與 runWithCoachLock 使用同一把教練鎖，但以 try-lock 取得：拿不到立即回傳 busy，
 * 避免連點時每個請求各佔一條 DB 連線等鎖。取得鎖後，row lock 的等待仍受 lock_timeout 限制。
 */
export async function runWithCoachTryLock<T>(
  dataSource: DataSource,
  coachId: number,
  work: (manager: EntityManager) => Promise<T>,
): Promise<TryLockResult<T>> {
  return dataSource.transaction(async (manager): Promise<TryLockResult<T>> => {
    await manager.query(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`);
    const rows = await manager.query<{ locked: boolean }[]>(
      "SELECT pg_try_advisory_xact_lock($1, $2) AS locked",
      [FREELANCE_RENTAL_LOCK_NS, coachId],
    );
    if (!rows?.[0]?.locked) return { kind: "busy" };
    return { kind: "ok", value: await work(manager) };
  });
}

export interface AuditEntry {
  action: "create" | "cancel" | "checkin";
  actor: "coach" | "admin";
  /** 操作的管理員（Founder）教練 id；教練自己操作時為 null */
  adminCoachId: number | null;
  coachId: number;
  rentalId: number | null;
  start: Date;
  end: Date;
  /** 以下三個欄位只用於 action = "create"（建立時是否已開始、建立時間、簽到截止） */
  started?: boolean;
  createdAt?: Date;
  checkInDeadline?: Date;
}

/**
 * 結構化稽核 log 的一行。只含整數 id、布林與 UTC ISO 時間；
 * 不含 socialId、userId、replyToken、名字或錯誤物件。
 */
export function formatAuditLog(entry: AuditEntry): string {
  const range = `${new Date(entry.start).toISOString()}~${new Date(entry.end).toISOString()}`;
  let line =
    `freelance-rental:audit action=${entry.action} actor=${entry.actor}` +
    ` adminCoachId=${entry.adminCoachId ?? "-"} coachId=${entry.coachId}` +
    ` rentalId=${entry.rentalId ?? "-"} range=${range}`;
  if (entry.action === "create") {
    if (entry.started !== undefined) line += ` started=${entry.started}`;
    if (entry.createdAt !== undefined) {
      line += ` createdAt=${new Date(entry.createdAt).toISOString()}`;
    }
    if (entry.checkInDeadline !== undefined) {
      line += ` checkInDeadline=${new Date(entry.checkInDeadline).toISOString()}`;
    }
  }
  return line;
}
