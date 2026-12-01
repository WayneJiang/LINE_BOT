import { applyDecorators } from "@nestjs/common";
import { Transform } from "class-transformer";
import { IsDefined, IsInt, Max, Min } from "class-validator";

/**
 * DTO 驗證 decorator 的排列規則（搭配全域 ValidationPipe 的 stopAtFirstError）：
 *
 * class-validator 依「由下而上」的順序執行同一個欄位的 decorator（離屬性最近的最先執行，
 * 已用實驗確認）；開啟 stopAtFirstError 後，每個欄位只回報第一個失敗的檢查。因此：
 *   1. 必填檢查（@IsNotEmpty / @IsDefined）放在最下面（最靠近屬性），空值時才會回報「必填」；
 *   2. 其次是型別檢查（@IsString / @IsInt / @IsNumber / @IsEnum…）；
 *   3. 格式與範圍檢查（@Matches / @Min / @Max / @MaxLength / @ArrayMaxSize…）放在最上面；
 *   4. @Transform / @Type / @ValidateIf / @IsOptional 不參與排序，可放在任何位置。
 * 使用者可見的訊息由 src/utils/validation-exception.ts 統一轉成中文；
 * 格式類欄位另外在 decorator 的 message 手寫（訊息不得內插輸入值、驗證對象或屬性名稱）。
 */
export const MAX_DB_INT = 2147483647;
/** 路徑與 query 的整數：不可有前導 0、正負號、小數點、指數或空字串，最多 10 位 */
const STRICT_ID_STRING = /^[1-9][0-9]{0,9}$/;

/**
 * 只把「嚴格的正整數字串」轉成數字；其他字串維持原樣，讓 @IsInt() 拒絕。
 * 這樣 `+""`（變成 0）、"1e2"、"1.5"、"-1"、"0" 都不會悄悄通過。
 * 非字串（JSON 數字、null、物件）原樣交給後續驗證。
 */
export const toStrictInt = ({ value }: { value: unknown }): unknown =>
  typeof value === "string" && STRICT_ID_STRING.test(value)
    ? Number(value)
    : value;

/** 1 <= 值 <= 2147483647 的整數（ID 與外鍵） */
export const IsDbId = () =>
  applyDecorators(
    Transform(toStrictInt),
    // applyDecorators 依序套用，先套用的先執行：必填 → 型別 → 範圍
    IsDefined(),
    IsInt(),
    Min(1),
    Max(MAX_DB_INT),
  );
