import {
  ArrayMaxSize,
  IsDefined,
  IsEnum,
  IsNotEmpty,
  IsInt,
  IsNumber,
  Max,
  Min,
  IsArray,
  IsObject,
  ValidateBy,
  ValidateNested,
  ValidateIf,
  IsString,
  MaxLength,
  Matches,
} from "class-validator";
import { PlanType } from "src/enums/enum-constant";
import { Transform, Type, plainToInstance } from "class-transformer";
import { TrainingTimeSlotDto } from "./training-time-slot.dto";
import { IsDbId } from "./id-validators";

/** 時段上限；轉換時多保留 1 筆，讓 ArrayMaxSize(50) 能判定超過 */
export const MAX_TIME_SLOTS = 50;

/** 需要時段的計畫類型（前端也要求至少 1 筆） */
const needsTimeSlots = (planType: unknown): boolean =>
  planType === PlanType.PrivateTraining ||
  planType === PlanType.SemiPrivate ||
  planType === PlanType.GroupFitness;

/**
 * 轉成 TrainingTimeSlotDto：只取前 MAX_TIME_SLOTS + 1 筆（不處理超大的陣列）；
 * 純物件才轉換，陣列、null、原始型別一律轉成 null，不再遞迴（交給 IsObject 擋下）。
 */
const toTimeSlots = ({ value }: { value: unknown }): unknown => {
  if (!Array.isArray(value)) return value;
  return value.slice(0, MAX_TIME_SLOTS + 1).map((item: unknown) => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      return null;
    }
    const proto = Object.getPrototypeOf(item) as unknown;
    if (proto !== Object.prototype && proto !== null) return null;
    return plainToInstance(TrainingTimeSlotDto, item);
  });
};

/** 需要時段的計畫類型，時段不可為空陣列（其他計畫類型允許 []） */
const RequireTimeSlots = () =>
  ValidateBy({
    name: "requireTimeSlots",
    validator: {
      validate: (value: unknown, args) =>
        !needsTimeSlots((args?.object as { planType?: unknown }).planType) ||
        (Array.isArray(value) && value.length > 0),
      defaultMessage: () => "訓練時段為必填",
    },
  });

export class TrainingPlanDto {
  @IsEnum(PlanType)
  @IsNotEmpty()
  planType: PlanType;

  // decorator 由下而上執行：必填 → 型別 → 範圍（排列規則見 id-validators.ts）
  @Max(1000, { message: "額度不可超過 1000" })
  @Min(1, { message: "額度至少為 1" })
  @IsInt({ message: "額度必須是整數" })
  @IsNumber({}, { message: "額度必須是數字" })
  @IsDefined({ message: "額度為必填" })
  @Type(() => Number)
  quota: number;

  // 需要時段的 planType 一定驗證（必填）；其他 planType（例如 FlexPrivate）只要有帶，
  // 一樣驗證陣列、上限與每一筆時段：service 只要有帶 trainingTimeSlot 就會儲存
  @ValidateIf(
    (body: TrainingPlanDto, value: unknown) =>
      needsTimeSlots(body.planType) || value !== undefined,
  )
  @Transform(toTimeSlots, { toClassOnly: true })
  @ValidateNested({ each: true })
  @IsObject({ each: true })
  @ArrayMaxSize(MAX_TIME_SLOTS, { message: "訓練時段最多 50 筆" })
  @RequireTimeSlots()
  @IsArray()
  @IsNotEmpty()
  trainingTimeSlot?: TrainingTimeSlotDto[];

  @IsDbId()
  trainee: number;

  // 團體課程的授課教練掛在開課上，計畫層級不指定教練
  @ValidateIf((body: TrainingPlanDto) => body.planType != PlanType.GroupFitness)
  @IsDbId()
  coach?: number;

  // 備註：正規化只在這裡做（NFC、統一換行、trim）；超長字串跳過正規化，直接由 MaxLength 拒絕
  @Transform(({ value }: { value: unknown }) =>
    typeof value === "string" && value.length <= 1000
      ? value.normalize("NFC").replace(/\r\n?/g, "\n").trim()
      : value,
  )
  @ValidateIf((_, value) => value !== undefined)
  @Matches(
    /^(?:[\t\n\u{200D}]|[^\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\u{2028}\u{2029}])*$/u,
    {
      message: "備註不可包含控制字元或隱形字元",
    },
  )
  @MaxLength(100)
  @IsString()
  note?: string;
}
