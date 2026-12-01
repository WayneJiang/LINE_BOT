/** 僅供 spec import 的 Flex 測試工具 */
import type { messagingApi } from "@line/bot-sdk";
import {
  ALT_TEXT_MAX,
  CAROUSEL_MAX_BUBBLES,
  FLEX_BUBBLE_MAX_BYTES,
  FLEX_CAROUSEL_MAX_BYTES,
  FLEX_COLORS,
  flexBytes,
} from "./line-flex";

type Json = Record<string, unknown>;

/** 遞迴遍歷 Flex 元件樹（含 bubble 的 header/body/footer 與 carousel） */
export function walkFlex(node: unknown, visit: (n: Json) => void): void {
  if (Array.isArray(node)) {
    node.forEach((n) => walkFlex(n, visit));
    return;
  }
  if (node && typeof node === "object") {
    const n = node as Json;
    visit(n);
    for (const key of ["header", "hero", "body", "footer", "contents"]) {
      if (n[key]) walkFlex(n[key], visit);
    }
  }
}

export function textsOf(container: unknown): string[] {
  const out: string[] = [];
  walkFlex(container, (n) => {
    if (n.type === "text") out.push(n.text as string);
  });
  return out;
}

export function headerTitleOf(
  bubble: messagingApi.FlexBubble,
): string | undefined {
  if (!bubble.header) return undefined;
  const texts = textsOf(bubble.header);
  return texts[0];
}

/** 取 body 條列行內容；驗證每行都是「灰色圓點(flex 0)＋內容(flex 1, wrap)」 */
export function bulletsOf(bubble: messagingApi.FlexBubble): string[] {
  const rows = (bubble.body?.contents ?? []) as Json[];
  return rows.map((row) => {
    const parts = row.contents as Json[];
    if (
      row.type !== "box" ||
      row.layout !== "horizontal" ||
      parts?.length !== 2 ||
      parts[0].text !== "•" ||
      parts[0].flex !== 0 ||
      parts[0].color !== FLEX_COLORS.bullet ||
      parts[1].flex !== 1 ||
      parts[1].wrap !== true
    ) {
      throw new Error(`not a bullet row: ${JSON.stringify(row)}`);
    }
    return parts[1].text as string;
  });
}

/** 驗證 Flex 訊息符合 LINE 限制與色碼白名單 */
export function assertValidFlex(message: messagingApi.Message): void {
  const m = message as unknown as {
    type: string;
    altText: string;
    contents: Json;
  };
  if (m.type !== "flex") throw new Error("not a flex message");
  const altLen = (m.altText ?? "").length;
  if ((m.altText ?? "").trim() === "") throw new Error("altText is blank");
  if (altLen < 1 || altLen > ALT_TEXT_MAX) {
    throw new Error(`altText length ${altLen} out of range`);
  }
  const c = m.contents;
  if (c.type === "carousel") {
    const n = (c.contents as unknown[]).length;
    if (n < 1 || n > CAROUSEL_MAX_BUBBLES) {
      throw new Error(`carousel size ${n} out of range`);
    }
    if (flexBytes(c) > FLEX_CAROUSEL_MAX_BYTES)
      throw new Error("carousel exceeds 50KB");
    for (const b of c.contents as unknown[]) {
      if (flexBytes(b) > FLEX_BUBBLE_MAX_BYTES)
        throw new Error("bubble exceeds 30KB");
    }
  } else if (flexBytes(c) > FLEX_BUBBLE_MAX_BYTES) {
    throw new Error("bubble exceeds 30KB");
  }
  const allowed = new Set<string>(Object.values(FLEX_COLORS));
  walkFlex(c, (n) => {
    if (n.type === "text") {
      if (typeof n.text !== "string" || n.text.trim() === "") {
        throw new Error("empty text node");
      }
    }
    for (const k of ["color", "backgroundColor"]) {
      if (n[k] !== undefined && !allowed.has(n[k] as string)) {
        throw new Error(`color ${JSON.stringify(n[k])} not in whitelist`);
      }
    }
    if (n.type === "button") {
      const a = n.action as Json;
      if (typeof a.label !== "string" || a.label.trim() === "") {
        throw new Error("button label missing");
      }
      if (a.label.length > 40) {
        throw new Error("button label > 40");
      }
      if (
        typeof a.data === "string" &&
        Buffer.byteLength(a.data, "utf8") > 300
      ) {
        throw new Error("postback data > 300 bytes");
      }
    }
  });
}
