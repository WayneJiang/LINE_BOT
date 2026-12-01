import {
  IsBoolean,
  IsDefined,
  IsInt,
  IsString,
  Matches,
  Max,
  Min,
  ValidateIf,
} from "class-validator";

/** 有提供欄位（包含 null）時才驗證：null 不得當成「未提供」而通過 */
const whenProvided = (_: unknown, value: unknown): boolean =>
  value !== undefined;

/** 台北牆上時間（與 datetimepicker 相同格式）；實際日期是否存在由 parsePickerDatetime 檢查 */
const PICKER_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;

/** A10 的月份（2025–2100，與預約的年份範圍一致）與游標（13 位數 UTC 毫秒 epoch + "_" + id；2025–2100 的 epoch 都是 13 位數，範圍由 service 檢查） */
export class FreelanceRentalsQueryDto {
  // decorator 由下而上執行：必填 → 型別 → 格式（排列規則見 id-validators.ts）
  @ValidateIf(whenProvided)
  @Matches(/^(202[5-9]|20[3-9]\d|2100)-(0[1-9]|1[0-2])$/, {
    message: "月份格式須為 YYYY-MM",
  })
  @IsString()
  month?: string;

  @ValidateIf(whenProvided)
  @Matches(/^\d{13}_[1-9]\d{0,9}$/)
  @IsString()
  after?: string;
}

/**
 * A11 的 body。JSON body 的數字不使用 class-transformer 的型別轉換：
 * 避免 true / [1] 被轉成 1；whitelist 會移除未宣告的欄位（例如夾帶的 status）。
 */
export class CreateFreelanceRentalDto {
  @Max(2147483647)
  @Min(1)
  @IsInt()
  @IsDefined()
  coachId: number;

  @Matches(PICKER_DATETIME)
  @IsString()
  @IsDefined()
  startAt: string;

  /** 選填且不建議傳：結束時間固定為 startAt + RENTAL_MINUTES，由後端推導；有傳時必須相符 */
  @ValidateIf(whenProvided)
  @Matches(PICKER_DATETIME)
  @IsString()
  endAt?: string;

  /** 已看過「此時段已開始，建立後無法取消」的確認；不放寬任何時間規則 */
  @ValidateIf(whenProvided)
  @IsBoolean()
  confirmStarted?: boolean;
}
