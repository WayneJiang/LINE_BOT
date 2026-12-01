import type { messagingApi } from "@line/bot-sdk";
import { MENU_POSTBACK_DATA } from "../utils/menu-postback";
import { buildFcr } from "../utils/freelance-postback";

/**
 * 三個 RichMenu 的定義（無副作用：不建立 LINE client、不讀 .env），
 * 供 upload_menu.ts 與測試共用。
 *
 * postback action 不設 displayText 與 text（否則聊天室會出現文字）；
 * 每個 area 都設 inputOption: "closeRichMenu"，點擊後收起選單。
 */
function twoAreaMenu(
  name: string,
  left: { label: string; data: string },
  right: { label: string; data: string },
): messagingApi.RichMenuRequest {
  const area = (
    x: number,
    item: { label: string; data: string },
  ): messagingApi.RichMenuArea => ({
    bounds: { x, y: 0, width: 1250, height: 843 },
    action: {
      type: "postback",
      label: item.label,
      data: item.data,
      inputOption: "closeRichMenu",
    },
  });
  return {
    size: { width: 2500, height: 843 },
    selected: true,
    name,
    chatBarText: "選單",
    areas: [area(0, left), area(1250, right)],
  };
}

/** 學員選單（設為預設選單） */
export const traineeRichMenu = twoAreaMenu(
  "menu-trainee",
  { label: "訓練簽到", data: MENU_POSTBACK_DATA.checkin },
  { label: "個人資訊", data: MENU_POSTBACK_DATA.profile },
);

/** 管理者選單（只 link 給有效 Founder） */
export const adminRichMenu = twoAreaMenu(
  "menu-admin",
  { label: "管理頁面", data: MENU_POSTBACK_DATA.admin },
  { label: "產生報表", data: MENU_POSTBACK_DATA.report },
);

/** 自由教練選單（綁定時由後端依 LINE_FREELANCE_RICH_MENU_ID 套用） */
export const freelanceRichMenu = twoAreaMenu(
  "menu-freelance",
  { label: "預約場租", data: buildFcr.rsv() },
  { label: "場租簽到", data: buildFcr.ci() },
);
