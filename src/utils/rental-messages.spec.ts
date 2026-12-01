import {
  CHECKIN_WINDOW_MINUTES,
  CLOSE_TIME,
  MAX_ADVANCE_DAYS,
  OPEN_TIME,
  RENTAL_MINUTES,
  RentalErrorCode,
  formatClock,
  lastStartOf,
  parsePickerDatetime,
} from "./rental-time";
import {
  MSG_STALE,
  RENTAL_DURATION_TEXT,
  rentalErrorMessage,
} from "./rental-messages";

const now = parsePickerDatetime("2026-11-30T10:00");

describe("rentalErrorMessage", () => {
  it("RENTAL_DURATION_TEXT 由 RENTAL_MINUTES 推導", () => {
    expect(RENTAL_DURATION_TEXT).toBe(`${RENTAL_MINUTES / 60} 小時`);
  });

  it("每個錯誤代碼的文案（數字以常數組出）", () => {
    expect(rentalErrorMessage("INVALID_FORMAT", now)).toBe(
      "時間格式不正確，請重新選擇",
    );
    expect(rentalErrorMessage("YEAR_OUT_OF_RANGE", now)).toBe(
      "年份超出可預約的範圍，請重新選擇",
    );
    expect(rentalErrorMessage("NOT_ALIGNED", now)).toBe(
      "時間必須是整點或半點，請重新選擇",
    );
    expect(rentalErrorMessage("OUTSIDE_HOURS", now)).toBe(
      `開始時間須在 ${OPEN_TIME}–${formatClock(lastStartOf(now))}（每筆 ${RENTAL_DURATION_TEXT}，結束不晚於 ${CLOSE_TIME}），請重新選擇`,
    );
    expect(rentalErrorMessage("START_IN_PAST", now)).toBe(
      `此時段已超過可預約的時間（開始後 ${CHECKIN_WINDOW_MINUTES} 分鐘內仍可預約），請重新選擇`,
    );
    expect(rentalErrorMessage("DURATION_FIXED", now)).toBe(
      `每筆預約固定 ${RENTAL_DURATION_TEXT}，請重新整理頁面後再試`,
    );
  });

  it("START_IN_PAST 文案不含「場租簽到」", () => {
    expect(rentalErrorMessage("START_IN_PAST", now)).not.toContain("場租簽到");
  });

  it("TOO_FAR：插值天數與最晚日期（台北 11/30 → 12/30）", () => {
    expect(rentalErrorMessage("TOO_FAR", now)).toBe(
      `最遠只能預約 ${MAX_ADVANCE_DAYS} 天後（至 12/30），請重新選擇`,
    );
    expect(
      rentalErrorMessage("TOO_FAR", parsePickerDatetime("2026-12-15T09:00")),
    ).toContain("至 01/14");
  });

  it("未知代碼 → 操作已失效", () => {
    expect(rentalErrorMessage("nope" as RentalErrorCode, now)).toBe(MSG_STALE);
  });
});
