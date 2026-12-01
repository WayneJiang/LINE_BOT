import type { messagingApi } from "@line/bot-sdk";
import {
  CAROUSEL_MAX_BUBBLES,
  FLEX_COLORS,
  cardBubble,
  carouselMessage,
  flexMessage as baseFlexMessage,
  noticeBubble,
  roleStyle,
  type ButtonRole,
} from "./line-flex";

type Message = messagingApi.Message;
type Action = messagingApi.Action;
type FlexBubble = messagingApi.FlexBubble;
type FlexButton = messagingApi.FlexButton;

export { CAROUSEL_MAX_BUBBLES, FLEX_COLORS };

/** 次要動作（返回、先不要、我的預約、更多、主選單）：灰底 */
const SECONDARY_KEYS = new Set(["fcr:my", "fcr:ci-later", "fcr:home"]);

/** 依 postback 種類（完全相等比對）決定視覺角色 */
export function roleOfFcrAction(action: Action): ButtonRole {
  const key = action.type === "postback" ? action.data.split("|")[0] : "";
  if (key === "fcr:cxl") return "dangerLink";
  if (key === "fcr:cxl-ok") return "danger";
  if (SECONDARY_KEYS.has(key)) return "secondary";
  return "primary";
}

/** 依 postback 種類決定按鈕樣式：主要（品牌紅）、次要（灰底）、取消（紅字 / 深紅） */
export function buttonStyle(
  action: Action,
): Pick<FlexButton, "style" | "color"> {
  return roleStyle(roleOfFcrAction(action));
}

/**
 * 單一 bubble。
 * - 有說明行：標題放在品牌紅的 header，說明行（條列）放在 body。
 * - 沒有說明行（通知類訊息）：不加 header，標題直接作為 body 的粗體文字。
 */
export function bubble(
  title: string,
  lines: string[],
  buttons: Action[],
): FlexBubble {
  const specs = buttons.map((action) => ({
    action,
    role: roleOfFcrAction(action),
  }));
  return lines.length > 0
    ? cardBubble(title, lines, specs)
    : noticeBubble(title, specs);
}

/** 單一 bubble 的 Flex 訊息 */
export function flexMessage(
  altText: string,
  title: string,
  lines: string[],
  buttons: Action[],
): Message {
  return baseFlexMessage(altText, bubble(title, lines, buttons));
}

/** carousel 的 Flex 訊息；超過 12 個 bubble 時丟出錯誤（呼叫端的分頁大小必須符合） */
export function carousel(altText: string, bubbles: FlexBubble[]): Message {
  return carouselMessage(altText, bubbles);
}

/** 我的預約中的單筆預約 bubble；按鈕依序為（可簽到時的）場租簽到、取消預約 */
export function reservationBubble(
  title: string,
  lines: string[],
  checkInData: string | null,
  cancelData: string,
): FlexBubble {
  const buttons: Action[] = [];
  if (checkInData) {
    buttons.push({ type: "postback", label: "場租簽到", data: checkInData });
  }
  buttons.push({ type: "postback", label: "取消預約", data: cancelData });
  return bubble(title, lines, buttons);
}

/** 取消確認：確認取消 + 返回我的預約 */
export function cancelConfirmMessage(
  rangeText: string,
  confirmData: string,
  backData: string,
): Message {
  return flexMessage(
    "確認取消場租預約",
    "確認取消預約",
    [`確定要取消 ${rangeText} 的預約嗎？`],
    [
      { type: "postback", label: "確認取消", data: confirmData },
      { type: "postback", label: "返回我的預約", data: backData },
    ],
  );
}
