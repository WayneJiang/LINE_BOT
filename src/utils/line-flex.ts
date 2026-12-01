import type { messagingApi } from "@line/bot-sdk";

type Message = messagingApi.Message;
type Action = messagingApi.Action;
type FlexBubble = messagingApi.FlexBubble;
type FlexBox = messagingApi.FlexBox;
type FlexButton = messagingApi.FlexButton;
type FlexComponent = messagingApi.FlexComponent;
type FlexContainer = messagingApi.FlexContainer;

/** 品牌色（與管理網站相同） */
export const FLEX_COLORS = {
  brand: "#D32F2F",
  danger: "#B71C1C",
  secondaryBg: "#EEEEEE",
  headerText: "#FFFFFF",
  text: "#333333",
  /** 條列圓點 */
  bullet: "#999999",
  /** 次要說明 */
  muted: "#888888",
} as const;

/** carousel 最多 12 個 bubble（LINE 限制） */
export const CAROUSEL_MAX_BUBBLES = 12;
/** altText 最長 400 字（LINE 限制） */
export const ALT_TEXT_MAX = 400;

/** 單一 bubble 最大 30KB、整個 carousel 最大 50KB（LINE 限制，以 UTF-8 位元組計） */
export const FLEX_BUBBLE_MAX_BYTES = 30 * 1024;
export const FLEX_CAROUSEL_MAX_BYTES = 50 * 1024;

/** Flex 內容序列化後的 UTF-8 位元組數 */
export function flexBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

/** 按鈕的視覺角色（與業務語意無關） */
export type ButtonRole = "primary" | "secondary" | "dangerLink" | "danger";

export interface FlexButtonSpec {
  action: Action;
  role: ButtonRole;
}

export type FlexLine =
  | string
  | { text: string; tone?: "default" | "muted" | "danger" };

/** 依視覺角色決定按鈕樣式 */
export function roleStyle(
  role: ButtonRole,
): Pick<FlexButton, "style" | "color"> {
  switch (role) {
    case "dangerLink":
      return { style: "link", color: FLEX_COLORS.danger };
    case "danger":
      return { style: "primary", color: FLEX_COLORS.danger };
    case "secondary":
      return { style: "secondary", color: FLEX_COLORS.secondaryBg };
    case "primary":
      return { style: "primary", color: FLEX_COLORS.brand };
    default: {
      const _exhaustive: never = role;
      return _exhaustive;
    }
  }
}

/**
 * 依 code point 逐一累加，UTF-16 長度不超過 max；不會切半 surrogate pair。
 */
export function truncateUtf16(text: string, max: number): string {
  let out = "";
  for (const ch of text) {
    if (out.length + ch.length > max) break;
    out += ch;
  }
  return out;
}

/**
 * altText：trim 後為空時改用 fallback（fallback 也為空則丟錯）；
 * 截斷至 UTF-16 長度 400 以內（LINE 以 UTF-16 計），不切半 emoji。
 */
export function toAltText(text: string, fallback?: string): string {
  let s = (text ?? "").trim();
  if (s === "") s = (fallback ?? "").trim();
  if (s === "") throw new Error("altText must not be empty");
  return truncateUtf16(s, ALT_TEXT_MAX);
}

type Tone = "default" | "muted" | "danger";

function lineParts(line: FlexLine): { text: string; tone: Tone } {
  return typeof line === "string"
    ? { text: line, tone: "default" }
    : { text: line.text, tone: line.tone ?? "default" };
}

function toneColor(tone: Tone): string {
  switch (tone) {
    case "muted":
      return FLEX_COLORS.muted;
    case "danger":
      return FLEX_COLORS.danger;
    default:
      return FLEX_COLORS.text;
  }
}

/** 單一條列行：灰色「•」＋內容（換行時與圓點後方對齊） */
export function bulletLine(line: FlexLine): FlexBox {
  const { text, tone } = lineParts(line);
  return {
    type: "box",
    layout: "horizontal",
    spacing: "sm",
    contents: [
      {
        type: "text",
        text: "•",
        flex: 0,
        size: "md",
        color: FLEX_COLORS.bullet,
      },
      {
        type: "text",
        text,
        flex: 1,
        wrap: true,
        size: "md",
        color: toneColor(tone),
      },
    ],
  };
}

function assertTitle(title: string): void {
  if ((title ?? "").trim() === "") {
    throw new Error("flex title must not be empty");
  }
}

function footerOf(buttons: FlexButtonSpec[]): FlexBubble["footer"] {
  if (buttons.length === 0) return undefined;
  return {
    type: "box",
    layout: "vertical",
    spacing: "sm",
    contents: buttons.map(({ action, role }) => ({
      type: "button" as const,
      height: "md" as const,
      ...roleStyle(role),
      action,
    })),
  };
}

/** 通知樣式：不加 header，標題以粗體放在 body */
export function noticeBubble(
  title: string,
  buttons: FlexButtonSpec[],
): FlexBubble {
  assertTitle(title);
  const titleText: FlexComponent = {
    type: "text",
    text: title,
    weight: "bold",
    size: "md",
    color: FLEX_COLORS.text,
    wrap: true,
  };
  return {
    type: "bubble",
    body: {
      type: "box",
      layout: "vertical",
      spacing: "md",
      contents: [titleText],
    },
    footer: footerOf(buttons),
  };
}

/**
 * 卡片樣式：標題在品牌紅 header，說明行（一律條列）在 body。
 * 空白說明行會被過濾；過濾後沒有任何說明行時，降級為 noticeBubble（無 header）。
 */
export function cardBubble(
  title: string,
  lines: FlexLine[],
  buttons: FlexButtonSpec[],
): FlexBubble {
  assertTitle(title);
  const kept = lines.filter((l) => lineParts(l).text.trim() !== "");
  if (kept.length === 0) return noticeBubble(title, buttons);
  return {
    type: "bubble",
    header: {
      type: "box",
      layout: "vertical",
      backgroundColor: FLEX_COLORS.brand,
      paddingAll: "lg",
      contents: [
        {
          type: "text",
          text: title,
          weight: "bold",
          size: "xl",
          color: FLEX_COLORS.headerText,
          wrap: true,
        },
      ],
    },
    body: {
      type: "box",
      layout: "vertical",
      spacing: "md",
      contents: kept.map(bulletLine),
    },
    footer: footerOf(buttons),
  };
}

/** 單一 Flex 訊息；contents 可為任何 FlexContainer（bubble 或 carousel） */
export function flexMessage(altText: string, contents: FlexContainer): Message {
  return { type: "flex", altText: toAltText(altText), contents };
}

/**
 * carousel 的 Flex 訊息。0 張或超過 12 張一律丟 RangeError（最後一道防線；
 * 超過 12 張的分則由呼叫端處理，例如 trainingPlanMessages）。
 */
export function carouselMessage(
  altText: string,
  bubbles: FlexBubble[],
): Message {
  if (bubbles.length === 0 || bubbles.length > CAROUSEL_MAX_BUBBLES) {
    throw new RangeError("carousel bubble count out of range");
  }
  return {
    type: "flex",
    altText: toAltText(altText),
    contents: { type: "carousel", contents: bubbles },
  };
}
