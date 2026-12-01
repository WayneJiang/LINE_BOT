import { Transform, Type } from "class-transformer";
import {
  IsInt,
  IsNotEmpty,
  IsString,
  Matches,
  Max,
  Min,
  ValidateIf,
} from "class-validator";
import { LineLoginDto } from "./line-login.dto";
import { INVITE_TOKEN_PATTERN } from "../utils/invite-token";
import { NAME_MAX, NOTE_FIELD_MAX, cleanText } from "../utils/sanitize-text";

/** 伺服器端清洗（不截斷）；超長的輸入由 Matches 拒絕，不會被靜默截成合法長度 */
const sanitize = ({ value }: { value: unknown }): unknown =>
  typeof value === "string" ? cleanText(value) : value;

/** 有提供欄位（包含 null）時才驗證：null 不得當成「未提供」而通過 */
const whenProvided = (_: unknown, value: unknown): boolean =>
  value !== undefined;

/** 以 code point 計算長度（u flag 讓 . 以 code point 為單位） */
const lengthBetween = (min: number, max: number): RegExp =>
  new RegExp(`^[\\s\\S]{${min},${max}}$`, "u");

export class FreelanceIdParamDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(2147483647)
  id: number;
}

export class CreateFreelanceCoachDto {
  // decorator 由下而上執行：必填 → 型別 → 格式（排列規則見 id-validators.ts）
  @Transform(sanitize)
  @Matches(lengthBetween(1, NAME_MAX), { message: "名稱超出允許範圍" })
  @IsString()
  @IsNotEmpty()
  name: string;

  @ValidateIf(whenProvided)
  @Transform(sanitize)
  @Matches(lengthBetween(0, NOTE_FIELD_MAX), { message: "備註超出允許範圍" })
  @IsString()
  note?: string;
}

export class UpdateFreelanceCoachDto {
  @ValidateIf(whenProvided)
  @Transform(sanitize)
  @Matches(lengthBetween(1, NAME_MAX), { message: "名稱超出允許範圍" })
  @IsString()
  @IsNotEmpty()
  name?: string;

  @ValidateIf(whenProvided)
  @Transform(sanitize)
  @Matches(lengthBetween(0, NOTE_FIELD_MAX), { message: "備註超出允許範圍" })
  @IsString()
  note?: string;
}

export class RentalsQueryDto {
  @ValidateIf(whenProvided)
  @Matches(/^(20\d{2}|2100)-(0[1-9]|1[0-2])$/, {
    message: "月份格式須為 YYYY-MM",
  })
  @IsString()
  month?: string;
}

export class InvitePreviewDto {
  @IsString()
  @Matches(INVITE_TOKEN_PATTERN)
  inviteToken: string;
}

export class BindFreelanceCoachDto extends LineLoginDto {
  @IsString()
  @Matches(INVITE_TOKEN_PATTERN)
  inviteToken: string;
}
