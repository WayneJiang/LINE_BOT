import { Transform } from "class-transformer";
import {
  IsDefined,
  IsEnum,
  IsNotEmpty,
  IsString,
  MaxLength,
  Matches,
} from "class-validator";
import { CoachType } from "../enums/enum-constant";
import { NAME_MAX, cleanText } from "../utils/sanitize-text";

/** 超過這個 UTF-16 長度就不清洗，原樣交給 @MaxLength 拒絕（避免對超長輸入做昂貴的正規化） */
const SANITIZE_MAX_LENGTH = NAME_MAX * 2;

/** 伺服器端清洗（不截斷）：去除控制字元 / 零寬 / BiDi 字元與前後空白；超長由 MaxLength 拒絕 */
const sanitize = ({ value }: { value: unknown }): unknown =>
  typeof value === "string" && value.length <= SANITIZE_MAX_LENGTH
    ? cleanText(value)
    : value;

export class CoachDto {
  // Coach.name 資料庫欄位沒有長度限制（varchar），所以採用與自由教練相同的 NAME_MAX 上限，
  // 以 code point 計算（u flag），超長時拒絕而不是靜默截斷
  // decorator 由下而上執行：必填 → 型別 → 長度（排列規則見 id-validators.ts）
  @Transform(sanitize)
  // 上限以 code point 計（Matches）；MaxLength 以 UTF-16 長度計，取兩倍作為不改變既有行為的外框
  @Matches(new RegExp(`^[\\s\\S]{1,${NAME_MAX}}$`, "u"), {
    message: "名稱超出允許範圍",
  })
  @MaxLength(SANITIZE_MAX_LENGTH)
  @IsString()
  @IsNotEmpty()
  name: string;

  @IsEnum(CoachType)
  @IsDefined()
  coachType: CoachType;
}
