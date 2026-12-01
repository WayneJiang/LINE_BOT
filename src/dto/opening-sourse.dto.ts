import {
  IsString,
  IsNotEmpty,
  IsEnum,
  IsOptional,
  MaxLength,
} from "class-validator";
import { DayOfWeek } from "src/enums/enum-constant";
import { IsDbId } from "./id-validators";

export class OpeningCourseDto {
  // decorator 由下而上執行：必填 → 型別 → 長度（排列規則見 id-validators.ts）
  @MaxLength(100)
  @IsString()
  @IsNotEmpty()
  name: string;

  @IsEnum(DayOfWeek)
  @IsNotEmpty()
  dayOfWeek: DayOfWeek;

  @MaxLength(20)
  @IsString()
  @IsNotEmpty()
  start: string;

  @MaxLength(20)
  @IsString()
  @IsNotEmpty()
  end: string;

  @MaxLength(500)
  @IsString()
  @IsOptional()
  note: string;

  @IsDbId()
  coach: number;
}
