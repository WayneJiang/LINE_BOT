import { applyDecorators } from "@nestjs/common";
import {
  Allow,
  Equals,
  IsDefined,
  IsEnum,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from "class-validator";
import { Gender } from "../enums/enum-constant";
import { Transform, Type } from "class-transformer";
import {
  cleanMultilineText,
  cleanName,
  cleanText,
} from "../utils/sanitize-text";

/** 學員姓名上限（Trainee.name 資料庫欄位沒有長度限制） */
export const TRAINEE_NAME_MAX = 100;

/** 只清理字串；undefined、null、非字串原樣交給驗證器（避免 cleanText(非字串) 回傳 "" 造成誤判） */
const cleanIfString = (clean: (value: string) => string) =>
  Transform(({ value }: { value: unknown }) =>
    typeof value === "string" ? clean(value) : value,
  );

/**
 * 欄位只要出現（含 null）就驗證失敗；@Allow 確保 whitelist 不會先移除。
 * 全域 ValidationPipe 沒有 forbidNonWhitelisted，要拒絕的欄位必須在 DTO 宣告。
 */
const IsAbsent = (message: string) =>
  applyDecorators(
    Allow(),
    ValidateIf((_object, value) => value !== undefined),
    Equals(undefined, { message }),
  );

/**
 * 學員可寫入的欄位（allowlist）：name、gender、birthday、height、weight、phone。
 * 註冊與 D11 共用；不含 note、lineDisplayName（見子類別）、socialId、id、deletedDate 或任何關聯；
 * ValidationPipe 的 whitelist 會移除其他欄位。
 */
export class TraineeDto {
  // decorator 由下而上執行：必填 → 型別 → 格式／範圍（排列規則見 id-validators.ts）
  @MaxLength(TRAINEE_NAME_MAX)
  @IsString()
  @IsNotEmpty()
  @cleanIfString(cleanName)
  name: string;

  @Max(250.0, { message: "身高須介於 100 到 250 公分" })
  @Min(100.0, { message: "身高須介於 100 到 250 公分" })
  @IsNumber({}, { message: "身高須為數字" })
  @IsOptional()
  @Type(() => Number)
  height: number;

  @Max(300.0, { message: "體重須介於 30 到 300 公斤" })
  @Min(30.0, { message: "體重須介於 30 到 300 公斤" })
  @IsNumber({}, { message: "體重須為數字" })
  @IsOptional()
  @Type(() => Number)
  weight: number;

  @IsEnum(Gender)
  @IsDefined()
  gender: Gender;

  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: "生日格式須為 YYYY-MM-DD" })
  @IsString()
  @IsOptional()
  birthday: string;

  @Matches(/^\d{4}-\d{3}-\d{3}$/, { message: "電話格式須為 0912-345-678" })
  @IsString()
  @IsNotEmpty()
  @cleanIfString(cleanText)
  phone: string;
}

/**
 * POST /trainee/me（取代 D10）：socialId 只取自 token。
 * 註冊不接受 note 與 lineDisplayName（LINE 名稱由下次 AU1 登入由後端寫入）：帶了就 400。
 */
export class RegisterTraineeDto extends TraineeDto {
  @IsAbsent("註冊資料不可包含備註")
  note?: unknown;

  @IsAbsent("LINE 顯示名稱由系統自動取得")
  lineDisplayName?: unknown;
}

/**
 * D11：真正的部分更新——所有欄位都可以不帶（沿用 TraineeDto 的格式檢查，有帶才驗證）。
 * 值為 null 時 @IsOptional 會略過驗證，service 也不會寫入 null（null 與 undefined 一樣不覆寫）。
 */
export class UpdateTraineeDto extends TraineeDto {
  @IsOptional()
  name: string;

  @IsOptional()
  gender: Gender;

  @IsOptional()
  phone: string;

  /** 只有 coach／founder 能寫入（service 以 403 拒絕學員）；保留換行、可清空 */
  @MaxLength(100)
  @IsString()
  @IsOptional()
  @cleanIfString(cleanMultilineText)
  note?: string;

  @IsAbsent("LINE 顯示名稱由系統自動取得")
  lineDisplayName?: unknown;
}
