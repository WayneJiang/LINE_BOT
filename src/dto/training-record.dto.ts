import { Type } from "class-transformer";
import {
  IsDefined,
  IsNotEmpty,
  IsOptional,
  IsDate,
  IsInt,
  Max,
  Min,
  ValidateIf,
} from "class-validator";
import { IsDbId, toStrictInt } from "./id-validators";
import { Transform } from "class-transformer";

export const MAX_RECORD_PAGE = 1000;

export class GetTrainingRecordDto {
  @IsDbId()
  trainee: number;

  // 必填；範圍 1–1000
  // decorator 由下而上執行：必填 → 型別 → 範圍（排列規則見 id-validators.ts）
  @Transform(toStrictInt)
  @Max(MAX_RECORD_PAGE)
  @Min(1)
  @IsInt()
  @IsDefined()
  page: number;
}

export class CreateTrainingRecordDto {
  @IsDbId()
  trainee: number;

  @IsDate()
  @IsNotEmpty()
  @Type(() => Date)
  @IsOptional()
  date: Date;

  @IsDbId()
  trainingPlan: number;

  // 團體課程的授課教練掛在開課上，沒帶這個欄位就查不到是誰上的課；允許 null
  @ValidateIf((_, value) => value !== null && value !== undefined)
  @IsDbId()
  openingCourse?: number | null;
}

export class UpdateTrainingRecordDto {
  // 沒帶時維持原計畫（service 不得以 undefined 查詢）
  @IsOptional()
  @IsDbId()
  trainingPlan?: number;

  @IsDate()
  @IsNotEmpty()
  @Type(() => Date)
  @IsOptional()
  date: Date;

  // null 代表要解除開課綁定（改成非團體課程的計畫時）；沒帶代表維持原狀
  @ValidateIf((_, value) => value !== null && value !== undefined)
  @IsDbId()
  openingCourse?: number | null;
}
