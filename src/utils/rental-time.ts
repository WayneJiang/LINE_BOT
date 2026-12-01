import dayjs from "dayjs";
import utc from "dayjs/plugin/utc";
import timezone from "dayjs/plugin/timezone";

dayjs.extend(utc);
dayjs.extend(timezone);

/**
 * 自由教練場租的時間規則（純函式）。
 * 台北時間只在這個邊界以 dayjs tz 換算；DB 內一律存 UTC。
 * 不得依賴 Node 的本地時區。
 */
export const BUSINESS_TZ = "Asia/Taipei";
/** 最早開始時間（含） */
export const OPEN_TIME = "06:00";
/** 最晚結束時間（含） */
export const CLOSE_TIME = "22:00";
export const SLOT_MINUTES = 30;
export const CHECKIN_WINDOW_MINUTES = 15;
/**
 * 簽到寬限（分鐘）：在簽到時間窗內、開始後才建立的預約，簽到截止延長為「建立後 G 分鐘」
 * （上限 start + CHECKIN_WINDOW_MINUTES + G）。見 checkInDeadline。
 */
export const LATE_CREATE_GRACE_MINUTES = 5;
/**
 * 新建立的預約固定時長（分鐘）；結束時間一律由 rentalEnd 推導，不由使用者選擇。
 * 須為 SLOT_MINUTES 的倍數（CHK_VenueRental_half_hour）；
 * 為 60 的倍數時 RENTAL_DURATION_TEXT（rental-messages.ts）才是整數小時。
 */
export const RENTAL_MINUTES = 60;
/**
 * 既有資料的上限（分鐘）：須與 CHK_VenueRental_max_duration 一致，
 * 也是 OVERLAP_SQL（overlap.ts）與 CHECKED_IN_NOW_SQL 的下界。
 * 新建立的預約一律為 RENTAL_MINUTES。
 */
export const MAX_RENTAL_MINUTES = 720;
/** 防呆用的年份範圍，不是最遠可預約範圍 */
export const YEAR_MIN = 2025;
export const YEAR_MAX = 2100;
/** A7 月份查詢的年份範圍 */
export const MONTH_YEAR_MIN = 2000;
export const MONTH_YEAR_MAX = 2100;

/**
 * 寬限常數的不變量：G 為整數、0 < G <= W，且 W + G < SLOT_MINUTES
 * （最晚截止 start + W + G 早於下一個對齊時段的開始）。不成立即丟出錯誤。
 */
export function assertGraceInvariant(w: number, g: number, slot: number): void {
  if (
    !Number.isInteger(w) ||
    w <= 0 ||
    !Number.isInteger(slot) ||
    slot <= 0 ||
    !Number.isInteger(g) ||
    g <= 0 ||
    g > w ||
    w + g >= slot
  ) {
    throw new Error(
      "invalid check-in grace constants: require integer 0 < G <= W and W + G < SLOT_MINUTES",
    );
  }
}
assertGraceInvariant(
  CHECKIN_WINDOW_MINUTES,
  LATE_CREATE_GRACE_MINUTES,
  SLOT_MINUTES,
);

const MINUTE_MS = 60 * 1000;
const SLOT_MS = SLOT_MINUTES * MINUTE_MS;
const RENTAL_MS = RENTAL_MINUTES * MINUTE_MS;
const WINDOW_MS = CHECKIN_WINDOW_MINUTES * MINUTE_MS;
const GRACE_MS = LATE_CREATE_GRACE_MINUTES * MINUTE_MS;
const DAY_MS = 24 * 60 * MINUTE_MS;

const PICKER_FORMAT = "YYYY-MM-DDTHH:mm";
const PICKER_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;
const COMPACT_FORMAT = "YYYYMMDDHHmm";
const COMPACT_PATTERN = /^\d{12}$/;

export type RentalErrorCode =
  | "INVALID_FORMAT"
  | "YEAR_OUT_OF_RANGE"
  | "NOT_ALIGNED"
  | "OUTSIDE_HOURS"
  /** 開始時間已超過簽到時間窗（now > start + CHECKIN_WINDOW_MINUTES），不再可預約 */
  | "START_IN_PAST"
  | "TOO_FAR"
  /** 只有管理 API（A11）使用：傳入的 endAt 不等於 start + RENTAL_MINUTES */
  | "DURATION_FIXED";

/** 驗證結果；失敗時帶有錯誤代碼（專案未開啟 strictNullChecks，所以不使用 discriminated union） */
export interface RentalValidation {
  ok: boolean;
  code?: RentalErrorCode;
}

const OK: RentalValidation = { ok: true };
const fail = (code: RentalErrorCode): RentalValidation => ({ ok: false, code });

const isValidDate = (value: unknown): value is Date =>
  value instanceof Date && !Number.isNaN(value.getTime());

const local = (date: Date) => dayjs(date).tz(BUSINESS_TZ);

/* ---------------------------------------------------------------- *
 * 格式轉換（台北牆上時間 <-> UTC Date）
 * ---------------------------------------------------------------- */

/** 台北牆上時間字串（YYYY-MM-DDTHH:mm）→ UTC Date；格式或日期不合法回傳 null */
export function parsePickerDatetime(value: unknown): Date | null {
  if (typeof value !== "string" || !PICKER_PATTERN.test(value)) return null;
  const parsed = dayjs.tz(value, BUSINESS_TZ);
  if (!parsed.isValid() || parsed.format(PICKER_FORMAT) !== value) return null;
  return parsed.toDate();
}

/** UTC Date → 台北牆上時間字串（YYYY-MM-DDTHH:mm），供 datetimepicker 使用 */
export function formatPickerDatetime(date: Date): string {
  return local(date).format(PICKER_FORMAT);
}

/** postback 用的緊湊格式（YYYYMMDDHHmm，台北牆上時間）→ UTC Date；不合法回傳 null */
export function parseCompact(value: unknown): Date | null {
  if (typeof value !== "string" || !COMPACT_PATTERN.test(value)) return null;
  const parsed = dayjs.tz(
    `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}T${value.slice(8, 10)}:${value.slice(10, 12)}`,
    BUSINESS_TZ,
  );
  if (!parsed.isValid() || parsed.format(COMPACT_FORMAT) !== value) return null;
  return parsed.toDate();
}

/** UTC Date → postback 用的緊湊格式（台北牆上時間） */
export function formatCompact(date: Date): string {
  return local(date).format(COMPACT_FORMAT);
}

/** 以台北時間格式化（顯示用） */
export function formatTaipei(date: Date, pattern: string): string {
  return local(date).format(pattern);
}

/** 台北時間 HH:mm */
export function formatClock(date: Date): string {
  return formatTaipei(date, "HH:mm");
}

/** 年份是否在防呆範圍內（以台北時間的年份為準） */
export function isYearInRange(date: Date): boolean {
  const year = local(date).year();
  return year >= YEAR_MIN && year <= YEAR_MAX;
}

/** 起訖之間的整數分鐘 */
export function minutesBetween(start: Date, end: Date): number {
  return Math.round((end.getTime() - start.getTime()) / MINUTE_MS);
}

/** 台北時間 `YYYY-MM` 的月份區間（UTC Date，半開區間 [from, to)）；格式錯誤回傳 null */
export function monthRange(month: string): { from: Date; to: Date } | null {
  if (typeof month !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    return null;
  }
  // 年份限制 2000–2100：避免 0000-01 之類的值讓 PostgreSQL 回 22008（變成 500）
  const year = Number(month.slice(0, 4));
  if (year < MONTH_YEAR_MIN || year > MONTH_YEAR_MAX) return null;
  const from = dayjs.tz(`${month}-01T00:00`, BUSINESS_TZ);
  if (!from.isValid()) return null;
  return { from: from.toDate(), to: from.add(1, "month").toDate() };
}

/** 台北時間現在所屬的月份（YYYY-MM） */
export function currentMonth(now: Date): string {
  return local(now).format("YYYY-MM");
}

/** 台北時間現在所屬日期之後一整天的終點（隔天 00:00，UTC Date） */
export function endOfTaipeiDay(now: Date): Date {
  const day = local(now).format("YYYY-MM-DD");
  return dayjs.tz(`${day}T00:00`, BUSINESS_TZ).add(1, "day").toDate();
}

/* ---------------------------------------------------------------- *
 * 營業時間
 * ---------------------------------------------------------------- */

/** `date` 所在台北日期的營業開始時間（06:00） */
export function openOf(date: Date): Date {
  const day = local(date).format("YYYY-MM-DD");
  return dayjs.tz(`${day}T${OPEN_TIME}`, BUSINESS_TZ).toDate();
}

/** `date` 所在台北日期的營業結束時間（22:00） */
export function closeOf(date: Date): Date {
  const day = local(date).format("YYYY-MM-DD");
  return dayjs.tz(`${day}T${CLOSE_TIME}`, BUSINESS_TZ).toDate();
}

/** `date` 所在台北日期最晚的開始時間（CLOSE_TIME − RENTAL_MINUTES） */
export function lastStartOf(date: Date): Date {
  return new Date(closeOf(date).getTime() - RENTAL_MS);
}

/** 預約的結束時間：start + RENTAL_MINUTES（唯一來源，使用者不選擇結束時間） */
export function rentalEnd(start: Date): Date {
  return new Date(start.getTime() + RENTAL_MS);
}

/**
 * 不早於 `now` 的下一個 :00 / :30。
 * 台北為 UTC+08:00（整點偏移、無日光節約時間），所以可以直接以 epoch 對齊。
 */
export function nextSlot(now: Date): Date {
  return new Date(Math.ceil(now.getTime() / SLOT_MS) * SLOT_MS);
}

/** 最遠可預約：今天（台北日期）+ N 天的當日營業時間內（前端 FreelanceRentalCreateForm 須與此一致） */
export const MAX_ADVANCE_DAYS = 30;

/** 最晚可預約的開始時間：台北日期（今天 + MAX_ADVANCE_DAYS）的 lastStartOf */
export function latestReservableStart(now: Date): Date {
  const day = local(now).format("YYYY-MM-DD");
  const target = dayjs
    .tz(`${day}T00:00`, BUSINESS_TZ)
    .add(MAX_ADVANCE_DAYS, "day")
    .toDate();
  return lastStartOf(target);
}

/** 預約是否尚未開始：now < start（毫秒比較）；取消截止用 */
export function isNotStarted(start: Date, now: Date): boolean {
  return now.getTime() < start.getTime();
}

/** 把 slot 夾限在營業時間內：早於開始 → 當日開始；晚於最晚開始 → 隔天開始 */
function clampToBusinessHours(slot: Date): Date {
  const open = openOf(slot);
  if (slot.getTime() < open.getTime()) return open;
  if (slot.getTime() > lastStartOf(slot).getTime()) {
    return new Date(open.getTime() + DAY_MS);
  }
  return slot;
}

/** 開始時間 picker 的 initial：嚴格晚於 now（尚未開始）的第一個可預約時段 */
export function nextReservableStart(now: Date): Date {
  return clampToBusinessHours(nextSlot(new Date(now.getTime() + 1)));
}

/**
 * 開始時間 picker 的 min：最早可預約的開始時間。
 * 不早於 now − CHECKIN_WINDOW_MINUTES 的第一個 :00 / :30（含端點），
 * 因此可能是「當下已開始、仍在簽到時間窗內」的那一個時段。
 * 結果一定通過 validateReservation。
 */
export function earliestReservableStart(now: Date): Date {
  return clampToBusinessHours(nextSlot(new Date(now.getTime() - WINDOW_MS)));
}

/* ---------------------------------------------------------------- *
 * 簽到時間窗
 * ---------------------------------------------------------------- */

/**
 * startAt − W ≤ now ≤ startAt + W（毫秒比較，兩端都包含）；不受營業時間限制。
 * 只供 hasReservableCurrentSlot（預約期限一側）使用；
 * 簽到是否開放請用 isCheckInOpen。
 */
export function isInCheckInWindow(start: Date, now: Date): boolean {
  const diff = now.getTime() - start.getTime();
  return diff >= -WINDOW_MS && diff <= WINDOW_MS;
}

/** now 是否早於簽到時間窗的開始 */
export function isBeforeCheckInWindow(start: Date, now: Date): boolean {
  return now.getTime() < start.getTime() - WINDOW_MS;
}

/**
 * now 是否晚於 startAt + CHECKIN_WINDOW_MINUTES。
 * 只用於「預約可建立期限」（validateReservation）；
 * 不得用於簽到截止與未到判斷，請用 isAfterCheckInDeadline。
 */
export function isAfterCheckInWindow(start: Date, now: Date): boolean {
  return now.getTime() > start.getTime() + WINDOW_MS;
}

/**
 * 簽到截止 = max(start + W, min(createdAt, start + W) + G)。
 * createdAt 為 null 或 Invalid Date → start + W（不延長）。
 * createdAt + G <= start + W 時等同原規則；只有開始後 (W − G) 分鐘之後才建立的預約會被延長，
 * 上限為 start + W + G。簽到截止的唯一 JS 計算（SQL 端見 rental-status.ts 的 checkInDeadlineSql）。
 */
export function checkInDeadline(start: Date, createdAt: Date | null): Date {
  const base = start.getTime() + WINDOW_MS;
  if (!isValidDate(createdAt)) return new Date(base);
  const extended = Math.min(createdAt.getTime(), base) + GRACE_MS;
  return new Date(Math.max(base, extended));
}

/** now 是否晚於簽到截止（未到、late、取消標籤共用） */
export function isAfterCheckInDeadline(
  start: Date,
  createdAt: Date | null,
  now: Date,
): boolean {
  return now.getTime() > checkInDeadline(start, createdAt).getTime();
}

/** 簽到是否開放：start − W <= now <= 簽到截止（兩端都含） */
export function isCheckInOpen(
  start: Date,
  createdAt: Date | null,
  now: Date,
): boolean {
  return (
    !isBeforeCheckInWindow(start, now) &&
    !isAfterCheckInDeadline(start, createdAt, now)
  );
}

/* ---------------------------------------------------------------- *
 * 驗證
 * ---------------------------------------------------------------- */

const isAligned = (date: Date): boolean => {
  const d = local(date);
  return (
    d.minute() % SLOT_MINUTES === 0 && d.second() === 0 && d.millisecond() === 0
  );
};

/** 開始時間本身的檢查：格式 → 年份 → 對齊 → 營業時間（OPEN_TIME–lastStartOf） */
function checkStart(start: Date): RentalValidation {
  if (!isValidDate(start)) return fail("INVALID_FORMAT");
  if (!isYearInRange(start)) return fail("YEAR_OUT_OF_RANGE");
  if (!isAligned(start)) return fail("NOT_ALIGNED");
  if (
    start.getTime() < openOf(start).getTime() ||
    start.getTime() > lastStartOf(start).getTime()
  ) {
    return fail("OUTSIDE_HOURS");
  }
  return OK;
}

/**
 * 預約開始時間的驗證（LINE 與管理 API A11 唯一的開始時間判斷）。
 * 順序：INVALID_FORMAT → YEAR_OUT_OF_RANGE → NOT_ALIGNED → OUTSIDE_HOURS
 * → START_IN_PAST → TOO_FAR
 *
 * 允許「當下已開始、仍在簽到時間窗內」的時段（now <= start + CHECKIN_WINDOW_MINUTES，含端點）；
 * 這種預約建立後無法取消。LINE 端另需 `w=1` 知情確認（不在本函式內）。
 */
export function validateReservation(start: Date, now: Date): RentalValidation {
  const result = checkStart(start);
  if (!result.ok) return result;
  if (isAfterCheckInWindow(start, now)) return fail("START_IN_PAST");
  if (start.getTime() > latestReservableStart(now).getTime()) {
    return fail("TOO_FAR");
  }
  return OK;
}

/**
 * 現在能否預約一個簽到已開放的時段（「場租簽到」空結果與 late 文案使用）：
 * earliestReservableStart(now) 的簽到時間窗包含 now。
 */
export function hasReservableCurrentSlot(now: Date): boolean {
  return isInCheckInWindow(earliestReservableStart(now), now);
}
