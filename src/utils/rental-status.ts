import { VenueRentalStatus } from "../enums/enum-constant";
import {
  CHECKIN_WINDOW_MINUTES,
  LATE_CREATE_GRACE_MINUTES,
  isAfterCheckInDeadline,
  isBeforeCheckInWindow,
} from "./rental-time";

export type RentalDisplayStatus =
  | "CheckedIn"
  | "NoShow"
  | "CheckInOpen"
  | "Reserved";

/** checkInDeadlineSql 接受的 alias（封閉聯集；日後新增須同時修改型別與 ALLOWED_ALIASES） */
export type DeadlineAlias = "r" | '"venueRental"';
const ALLOWED_ALIASES = new Set<string>(["r", '"venueRental"']);

const assertPositiveInteger = (value: number): number => {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error("check-in minutes must be a positive integer");
  }
  return value;
};

/**
 * 簽到截止的 SQL 片段（與 rental-time.ts 的 checkInDeadline 同語意；SQL 端唯一的計算）：
 * GREATEST(start + W, LEAST(createdDate, start + W) + G)。
 * COALESCE 讓 createdDate 為 NULL 時與 JS 的「沒有建立時間 → 不延長」一致
 * （PostgreSQL 的 GREATEST / LEAST 會忽略 NULL）。
 * 分鐘數由模組常數插值（載入時斷言為正整數），不接受任何請求輸入；
 * alias 以封閉聯集型別加執行期白名單限制。
 */
export function checkInDeadlineSql(alias?: DeadlineAlias): string {
  if (alias !== undefined && !ALLOWED_ALIASES.has(alias)) {
    throw new Error("unsupported alias for checkInDeadlineSql");
  }
  const prefix = alias ? `${alias}.` : "";
  const startAt = `${prefix}"startAt"`;
  const createdDate = `${prefix}"createdDate"`;
  const w = assertPositiveInteger(CHECKIN_WINDOW_MINUTES);
  const g = assertPositiveInteger(LATE_CREATE_GRACE_MINUTES);
  return `GREATEST(${startAt} + make_interval(mins => ${w}), LEAST(COALESCE(${createdDate}, ${startAt}), ${startAt} + make_interval(mins => ${w})) + make_interval(mins => ${g}))`;
}

/** 不帶 alias 的簽到截止 SQL 片段 */
export const CHECKIN_DEADLINE_SQL = checkInDeadlineSql();

/**
 * 「未到」：status = 'Reserved' 且 now > 簽到截止（查詢時推導，不寫入 DB）。
 * 判斷條件須與 deriveRentalStatus 一致。`:now` 由呼叫端以參數傳入。
 */
export const NO_SHOW_SQL = `"venueRental"."status" = 'Reserved' AND ${checkInDeadlineSql('"venueRental"')} < :now`;

/**
 * 推導場租的顯示狀態。
 * - CheckedIn → CheckedIn
 * - Reserved：超過簽到截止 → NoShow；簽到開放 → CheckInOpen；尚未到 → Reserved
 * createdDate 為必填鍵（讓編譯器找出所有呼叫端）；沒有建立時間時傳 null（不延長）。
 */
export function deriveRentalStatus(
  rental: {
    status: VenueRentalStatus;
    startAt: Date;
    createdDate: Date | null;
  },
  now: Date,
): RentalDisplayStatus {
  if (rental.status === VenueRentalStatus.CheckedIn) {
    return "CheckedIn";
  }
  if (isAfterCheckInDeadline(rental.startAt, rental.createdDate, now)) {
    return "NoShow";
  }
  if (isBeforeCheckInWindow(rental.startAt, now)) return "Reserved";
  return "CheckInOpen";
}
