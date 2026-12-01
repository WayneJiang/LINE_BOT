import {
  CHECKIN_WINDOW_MINUTES,
  CLOSE_TIME,
  MAX_ADVANCE_DAYS,
  OPEN_TIME,
  RENTAL_MINUTES,
  RentalErrorCode,
  formatClock,
  formatTaipei,
  lastStartOf,
  latestReservableStart,
} from "./rental-time";

/** 無法辨識的錯誤代碼、或操作已失效時的通用文案 */
export const MSG_STALE = "操作已失效，請重新開始";

/** 固定時長的文字（由 RENTAL_MINUTES 推導，單位為小時） */
export const RENTAL_DURATION_TEXT = `${RENTAL_MINUTES / 60} 小時`;

/**
 * 時間驗證錯誤代碼 → 使用者看得到的文案（LINE 與管理 API 共用）。
 */
export function rentalErrorMessage(code: RentalErrorCode, now: Date): string {
  switch (code) {
    case "INVALID_FORMAT":
      return "時間格式不正確，請重新選擇";
    case "YEAR_OUT_OF_RANGE":
      return "年份超出可預約的範圍，請重新選擇";
    case "NOT_ALIGNED":
      return "時間必須是整點或半點，請重新選擇";
    case "OUTSIDE_HOURS":
      return `開始時間須在 ${OPEN_TIME}–${formatClock(lastStartOf(now))}（每筆 ${RENTAL_DURATION_TEXT}，結束不晚於 ${CLOSE_TIME}），請重新選擇`;
    case "START_IN_PAST":
      return `此時段已超過可預約的時間（開始後 ${CHECKIN_WINDOW_MINUTES} 分鐘內仍可預約），請重新選擇`;
    case "TOO_FAR":
      return `最遠只能預約 ${MAX_ADVANCE_DAYS} 天後（至 ${formatTaipei(latestReservableStart(now), "MM/DD")}），請重新選擇`;
    case "DURATION_FIXED":
      return `每筆預約固定 ${RENTAL_DURATION_TEXT}，請重新整理頁面後再試`;
    default:
      return MSG_STALE;
  }
}
