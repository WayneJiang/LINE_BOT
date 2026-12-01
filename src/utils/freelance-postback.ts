import {
  formatCompact,
  isYearInRange,
  parseCompact,
  SLOT_MINUTES,
  formatTaipei,
} from "./rental-time";

/** 自由教練場租的 postback 前綴；既有的 postback 以 "/" 分隔，不會以此開頭 */
export const FCR_PREFIX = "fcr:";

/** 文字指令 → 等同的 postback（在進入 handleTextMessage 之前攔截） */
export const FREELANCE_TEXT_COMMANDS: Readonly<Record<string, string>> = {
  預約場租: "fcr:rsv",
  場租簽到: "fcr:ci",
  場租: "fcr:home",
  我的場租: "fcr:my",
};

/** 文字訊息若是自由教練場租的指令，回傳等同的 postback data，否則回傳 null */
export function freelanceCommandOf(text: unknown): string | null {
  if (
    typeof text !== "string" ||
    !Object.prototype.hasOwnProperty.call(FREELANCE_TEXT_COMMANDS, text)
  ) {
    return null;
  }
  return FREELANCE_TEXT_COMMANDS[text];
}

export type FcrAction =
  | { type: "home" }
  | { type: "rsv" }
  | { type: "rsv-start" }
  /** warned：使用者按下的確認卡片已顯示過「此時段已開始，預約後無法取消」（w=1） */
  | { type: "rsv-ok"; s: Date; warned: boolean }
  | { type: "my"; after?: { a: Date; i: number } }
  | { type: "cxl"; r: number }
  | { type: "cxl-ok"; r: number }
  | { type: "ci" }
  | { type: "ci-ok"; r: number }
  | { type: "ci-later" };

/**
 * 以單一 regex 完整比對（具名群組）：s / a 為 12 位數字；r / i 為 [1-9]\d{0,9} 且 <= 2147483647；
 * w 只接受字面值 1。
 */
const PATTERN =
  /^fcr:(?:(?<simple>home|rsv|rsv-start|ci|ci-later|my)|(?<slot>rsv-ok)\|s=(?<s>\d{12})(?:\|w=(?<w>1))?|(?<ref>ci-ok|cxl|cxl-ok)\|r=(?<r>[1-9]\d{0,9})|my\|a=(?<a>\d{12})\|i=(?<i>[1-9]\d{0,9}))$/;

const INT4_MAX = 2147483647;

export type ParsedPostback = FcrAction | { type: "invalid" } | null;

/**
 * 解析 postback data。
 * - 不是 `fcr:` 開頭（例如 `/debut/1/0`）→ null，交給既有流程
 * - 是 `fcr:` 開頭但格式不符 → `{ type: "invalid" }`
 */
export function parseFcrPostback(data: unknown): ParsedPostback {
  if (typeof data !== "string" || !data.startsWith(FCR_PREFIX)) return null;
  const invalid = { type: "invalid" } as const;
  const m = PATTERN.exec(data);
  if (!m) return invalid;
  const g = m.groups;

  if (g.simple) return { type: g.simple } as FcrAction;
  if (g.slot) {
    const s = parseCompact(g.s);
    return s ? { type: "rsv-ok", s, warned: g.w === "1" } : invalid;
  }
  if (g.ref) {
    const r = Number(g.r);
    return r <= INT4_MAX ? ({ type: g.ref, r } as FcrAction) : invalid;
  }
  // 我的預約的下一頁游標：依序檢查日期、年份範圍、對齊半點
  const a = parseCompact(g.a);
  const i = Number(g.i);
  if (!a || !isYearInRange(a) || i > INT4_MAX) return invalid;
  if (Number(formatTaipei(a, "mm")) % SLOT_MINUTES !== 0) return invalid;
  return { type: "my", after: { a, i } };
}

/** 組出 postback data；上限 300 字元，實際最長約 45 字元 */
export const buildFcr = {
  home: (): string => "fcr:home",
  rsv: (): string => "fcr:rsv",
  rsvStart: (): string => "fcr:rsv-start",
  /** warned 為 true 時附 `|w=1`（確認卡片已顯示過「已開始，無法取消」警告） */
  rsvOk: (s: Date, opts?: { warned?: boolean }): string =>
    `fcr:rsv-ok|s=${formatCompact(s)}${opts?.warned ? "|w=1" : ""}`,
  ci: (): string => "fcr:ci",
  ciLater: (): string => "fcr:ci-later",
  my: (cursor?: { a: Date; i: number }): string =>
    cursor ? `fcr:my|a=${formatCompact(cursor.a)}|i=${cursor.i}` : "fcr:my",
  cxl: (r: number): string => `fcr:cxl|r=${r}`,
  cxlOk: (r: number): string => `fcr:cxl-ok|r=${r}`,
  ciOk: (r: number): string => `fcr:ci-ok|r=${r}`,
};
