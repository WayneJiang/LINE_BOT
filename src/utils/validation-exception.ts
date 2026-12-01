import { BadRequestException, ValidationError } from "@nestjs/common";

/**
 * 驗證失敗的回應轉換（方案 C）：
 * 統一轉成中文訊息，回應格式維持 { statusCode: 400, message: string[], error: "Bad Request" }。
 *
 * 安全原則：訊息只由「固定文字」「FIELD_LABELS 的欄位名稱」「DTO 手寫的中文訊息」組成；
 * 絕不輸出輸入值、屬性名稱原字串、constraint 參數或 regex。
 *
 * 搭配 stopAtFirstError：每個欄位只回報第一個失敗的檢查，
 * 所以 DTO 的 decorator 排列要讓「必填」最先檢查，規則見 src/dto/id-validators.ts 檔頭。
 */

export const GENERIC_MESSAGE = "請求參數無效";
export const FORBIDDEN_FIELD_MESSAGE = "包含不允許的欄位";

const FALLBACK_LABEL = "欄位";
const MAX_DEPTH = 3;
export const MAX_MESSAGES = 10;
/** 檢查系統 DTO 時最多走訪的節點數，避免惡意的巨大錯誤樹 */
const MAX_WALK_NODES = 1000;

/** 屬性名稱 → 顯示名稱。只用 Map 查詢，constructor、__proto__ 這類名稱查不到，一律顯示「欄位」 */
export const FIELD_LABELS: Map<string, string> = new Map([
  ["name", "名稱"],
  ["coachType", "教練類型"],
  ["height", "身高"],
  ["weight", "體重"],
  ["gender", "性別"],
  ["birthday", "生日"],
  ["phone", "電話"],
  ["note", "備註"],
  ["planType", "計畫類型"],
  ["quota", "堂數"],
  ["trainingTimeSlot", "訓練時段"],
  ["trainee", "學員"],
  ["coach", "教練"],
  ["dayOfWeek", "星期"],
  ["start", "開始時間"],
  ["end", "結束時間"],
  ["date", "日期"],
  ["trainingPlan", "訓練計畫"],
  ["openingCourse", "開課"],
  ["page", "頁碼"],
  ["month", "月份"],
  ["after", "分頁游標"],
  ["coachId", "教練"],
  ["startAt", "開始時間"],
  ["endAt", "結束時間"],
  ["confirmStarted", "已開始確認"],
]);

const HAN = /[㐀-鿿]/;
/** class-validator 預設的英文片語（訊息含這些就不當成手寫的中文訊息） */
const ENGLISH_DEFAULT = /\b(must|should|shall|is|are|has|have|be|not)\b/i;
const INDEX = /^\d+$/;

const REQUIRED = new Set(["isNotEmpty", "isDefined"]);
const OUT_OF_RANGE = new Set([
  "min",
  "max",
  "maxLength",
  "minLength",
  "arrayMaxSize",
]);

const labelOf = (property: string): string =>
  FIELD_LABELS.get(property) ?? FALLBACK_LABEL;

/** 路徑中的一段：陣列索引顯示為「第 N 筆」，其餘為欄位名稱 */
const partOf = (property: string): string =>
  INDEX.test(property) ? `第 ${Number(property) + 1} 筆` : labelOf(property);

function messageOf(
  property: string,
  constraintName: string,
  raw: unknown,
): string {
  // 1. 優先攔截：一律固定文字，不讀原始訊息，也不讀屬性名稱
  if (
    constraintName === "whitelistValidation" ||
    constraintName === "nestedValidation"
  ) {
    return FORBIDDEN_FIELD_MESSAGE;
  }
  if (constraintName === "unknownValue") return GENERIC_MESSAGE;

  const label = partOf(property);
  // 2. DTO 手寫（或原本就是）的中文訊息：欄位必須是已知的，且不含預設的英文片語
  if (
    FIELD_LABELS.has(property) &&
    typeof raw === "string" &&
    HAN.test(raw) &&
    !ENGLISH_DEFAULT.test(raw)
  ) {
    return raw;
  }
  // 3. 模板：對照表沒有的 constraint 也一律當作格式錯誤
  if (REQUIRED.has(constraintName)) return `${label}為必填`;
  if (OUT_OF_RANGE.has(constraintName)) return `${label}超出允許範圍`;
  return `${label}格式不正確`;
}

function collect(
  errors: ValidationError[],
  depth: number,
  path: string[],
  out: string[],
): void {
  if (depth > MAX_DEPTH) return;
  for (const error of errors) {
    const property = typeof error?.property === "string" ? error.property : "";
    const constraints = error?.constraints;
    if (constraints && typeof constraints === "object") {
      const prefix = path.length > 0 ? `${path.join("")}：` : "";
      for (const name of Object.keys(constraints)) {
        out.push(`${prefix}${messageOf(property, name, constraints[name])}`);
      }
    }
    if (Array.isArray(error?.children) && error.children.length > 0) {
      collect(error.children, depth + 1, [...path, partOf(property)], out);
    }
  }
}

/** 錯誤樹中任何一層（包含巢狀）的驗證對象是系統 DTO */
function hasSystemTarget(
  errors: ValidationError[],
  isSystemDto: (ctor: unknown) => boolean,
): boolean {
  let visited = 0;
  const walk = (list: ValidationError[]): boolean => {
    for (const error of list) {
      if (++visited > MAX_WALK_NODES) return true; // 過大的錯誤樹：fail closed
      const target = error?.target as { constructor?: unknown } | undefined;
      if (target && isSystemDto(target.constructor)) return true;
      if (Array.isArray(error?.children) && walk(error.children)) return true;
    }
    return false;
  };
  return walk(errors);
}

/** 將 class-validator 的錯誤轉成安全的中文訊息（去重、最多 MAX_MESSAGES 則；沒有任何訊息時回通用訊息） */
export function buildValidationMessages(
  errors: ValidationError[],
  isSystemDto: (ctor: unknown) => boolean,
): string[] {
  if (!Array.isArray(errors) || errors.length === 0) return [GENERIC_MESSAGE];
  if (hasSystemTarget(errors, isSystemDto)) return [GENERIC_MESSAGE];
  const all: string[] = [];
  collect(errors, 1, [], all);
  const unique = [...new Set(all)].slice(0, MAX_MESSAGES);
  return unique.length > 0 ? unique : [GENERIC_MESSAGE];
}

export function badRequestOf(messages: string[]): BadRequestException {
  return new BadRequestException({
    statusCode: 400,
    message: messages,
    error: "Bad Request",
  });
}

/** 系統 DTO（登入、邀請、ID 等）的驗證失敗：一律不透露任何細節 */
export const genericBadRequest = (): BadRequestException =>
  badRequestOf([GENERIC_MESSAGE]);

/** 建立 ValidationPipe 的 exceptionFactory */
export function validationExceptionFactory(
  isSystemDto: (ctor: unknown) => boolean,
): (errors: ValidationError[]) => BadRequestException {
  return (errors) => badRequestOf(buildValidationMessages(errors, isSystemDto));
}
