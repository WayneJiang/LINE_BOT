import { IsString, IsNotEmpty, IsEnum, MaxLength } from "class-validator";
import { DayOfWeek } from "src/enums/enum-constant";

export class TrainingTimeSlotDto {
  @IsEnum(DayOfWeek)
  @IsNotEmpty()
  dayOfWeek: DayOfWeek;

  // decorator 由下而上執行：必填 → 型別 → 長度（排列規則見 id-validators.ts）
  @MaxLength(20)
  @IsString()
  @IsNotEmpty()
  start: string;

  @MaxLength(20)
  @IsString()
  @IsNotEmpty()
  end: string;
}
