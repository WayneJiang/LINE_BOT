/** 與前端 line-auth-flow.ts 寫入學員備註的前綴逐字相同（10 個 code point） */
export const NOTE_PREFIX = "Line 顯示名稱：";
/** 綁定備註的顯示名稱上限（前綴 10 + 190 = 200） */
export const BIND_NAME_MAX = 190;

const ZWJ = "\u{200D}";
// 控制字元、格式字元（含 BiDi 控制字元與零寬字元），以及 U+2028 / U+2029。
// U+200D（ZWJ）例外：保留在字中（emoji 序列需要），但去除頭尾的。
const STRIP = /[\p{Cc}\u{2028}\u{2029}]|(?!\u{200D})\p{Cf}/gu;
const WHITESPACE = /^\s$/u;

/** 以 code point 計算長度 */
export const codePointLength = (value: string): number =>
  Array.from(value).length;

/**
 * 以線性掃描去除頭尾的 U+200D 與空白（不使用會在長串 ZWJ 上變成二次方的 regex）。
 */
function trimJoiners(chars: string[]): string[] {
  const isEdge = (c: string): boolean => c === ZWJ || WHITESPACE.test(c);
  let start = 0;
  let end = chars.length;
  while (start < end && isEdge(chars[start])) start++;
  while (end > start && isEdge(chars[end - 1])) end--;
  return chars.slice(start, end);
}

/**
 * 伺服器端清洗（不截斷）：移除控制字元 / 格式字元（保留字中的 U+200D）、換行，
 * trim，並去除頭尾的 U+200D。DTO 使用這個版本，長度由驗證器檢查、超長時拒絕。
 */
export function cleanText(value: string): string {
  if (typeof value !== "string") return "";
  return trimJoiners(Array.from(value.replace(STRIP, ""))).join("");
}

// 與 STRIP 相同，但保留 \n
const STRIP_KEEP_NEWLINE =
  /(?!\n)\p{Cc}|[\u{2028}\u{2029}]|(?!\u{200D})\p{Cf}/gu;

/**
 * 與 cleanText 相同，但保留換行（\n；\r\n 與單獨的 \r 先轉成 \n）。用於教練備註。
 */
export function cleanMultilineText(value: string): string {
  if (typeof value !== "string") return "";
  const normalized = value.replace(/\r\n?/g, "\n");
  return trimJoiners(
    Array.from(normalized.replace(STRIP_KEEP_NEWLINE, "")),
  ).join("");
}

/**
 * 清洗並截斷到 `max` 個 code point（不會截壞 emoji 的代理對）。
 * 只用於 buildBindNote（來自 LINE 的顯示名稱，超長時截斷而不是失敗）。
 */
export function sanitizeText(value: string, max: number): string {
  const chars = Array.from(cleanText(value)).slice(0, Math.max(0, max));
  return trimJoiners(chars).join("");
}

/** 去除尾端的 U+200D、U+FE00–U+FE0F 與空白（線性掃描；三種字元交錯出現也會全部去除） */
function stripTrailingJoiners(value: string): string {
  const chars = Array.from(value);
  let end = chars.length;
  while (end > 0) {
    const c = chars[end - 1];
    const isVariation = c >= "\u{FE00}" && c <= "\u{FE0F}";
    if (c !== ZWJ && !isVariation && !WHITESPACE.test(c)) break;
    end--;
  }
  return chars.slice(0, end).join("");
}

/**
 * 綁定時寫入 note 的內容：`Line 顯示名稱：<名稱>`（總長 <= 200）。
 * 清洗 → 截斷到 190 個 code point → 去除尾端的 U+200D、U+FE00–U+FE0F → 空值回傳 null。
 * 不會拋出例外。
 */
export function buildBindNote(displayName: unknown): string | null {
  try {
    if (typeof displayName !== "string") return null;
    const cleaned = sanitizeText(displayName, BIND_NAME_MAX);
    const name = stripTrailingJoiners(cleaned);
    return name ? `${NOTE_PREFIX}${name}` : null;
  } catch {
    return null;
  }
}

// 看起來是空白、卻不會被 \s 或 \p{Cf} 命中的填充字元（Hangul filler、Braille blank 等）
const FILLERS = /[\u{3164}\u{2800}\u{115F}\u{1160}\u{FFA0}]/gu;
/** LINE 顯示名稱的長度上限（code point） */
export const LINE_DISPLAY_NAME_MAX = 64;

const isVariationSelector = (c: string): boolean =>
  c >= "\u{FE00}" && c <= "\u{FE0F}";

/**
 * 去除尾端的 U+200D 與空白；異體選擇符（U+FE00–U+FE0F）只有在「孤立殘留」時才去除
 * （前面沒有字元、或前面是 ZWJ／空白／另一個異體選擇符），
 * 避免 ❤️（U+2764 U+FE0F）退化成沒有 emoji 樣式的 ❤。
 */
function stripTrailingJunk(value: string): string {
  const chars = Array.from(value);
  let end = chars.length;
  while (end > 0) {
    const c = chars[end - 1];
    if (c === ZWJ || WHITESPACE.test(c)) {
      end--;
      continue;
    }
    if (isVariationSelector(c)) {
      const prev = end >= 2 ? chars[end - 2] : undefined;
      if (
        prev === undefined ||
        prev === ZWJ ||
        WHITESPACE.test(prev) ||
        isVariationSelector(prev)
      ) {
        end--;
        continue;
      }
    }
    break;
  }
  return chars.slice(0, end).join("");
}

/**
 * 移除五個填充字元（姓名與 LINE 名稱共用）後重新去除頭尾的 U+200D 與空白。
 */
function removeFillers(value: string): string {
  return trimJoiners(Array.from(value.replace(FILLERS, ""))).join("");
}

/**
 * 學員姓名的清洗：cleanText，再移除填充字元（只含填充字元的姓名清理後為空 → 驗證器回 400）。
 */
export function cleanName(value: string): string {
  if (typeof value !== "string") return "";
  return removeFillers(cleanText(value));
}

/**
 * 學員的 LINE 顯示名稱（寫入 Trainee.lineDisplayName）：
 * 非字串 → null；清洗並先移除填充字元，再截斷到 64 個 code point；
 * 去除頭尾空白與 U+200D、尾端孤立的異體選擇符；空字串 → null。不會拋出例外。
 * 前端 normalizeServerLineName 採相同規則。
 */
export function buildLineDisplayName(displayName: unknown): string | null {
  try {
    if (typeof displayName !== "string") return null;
    const cleaned = Array.from(cleanName(displayName)).slice(
      0,
      LINE_DISPLAY_NAME_MAX,
    );
    const name = stripTrailingJunk(trimJoiners(cleaned).join(""));
    return name === "" ? null : name;
  } catch {
    return null;
  }
}

/** 供 DTO 使用的 code point 長度上限 */
export const NAME_MAX = 50;
export const NOTE_FIELD_MAX = 200;
