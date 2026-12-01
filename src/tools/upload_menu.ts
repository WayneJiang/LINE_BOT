/**
 * RichMenu 維護腳本：維持「改註解、選段執行」的形式。
 *
 * 注意：本腳本讀 repo 根目錄的 `.env`，執行前務必確認 `.env` 指向的是要操作的 channel（測試或正式）。
 * 預設只列出 alias（唯讀）；其他操作需取消註解並填入下方佔位常數，
 * 用完請改回註解與佔位字串，實際的 userId／richMenuId 不要 commit。
 * 正式操作以 README 的 curl 為主要文件，本腳本是輔助。
 */
import { join } from "node:path";
import { messagingApi } from "@line/bot-sdk";
import * as dotenv from "dotenv";
import { readMessagingAccessTokenFromEnv } from "../config/line-messaging.config";
// eslint-disable-next-line @typescript-eslint/no-unused-vars
import { readFileSync } from "node:fs";
/* eslint-disable @typescript-eslint/no-unused-vars -- 選單定義供「建立選單」段落取消註解後使用 */
import {
  adminRichMenu,
  freelanceRichMenu,
  traineeRichMenu,
} from "./rich-menu-definitions";
/* eslint-enable @typescript-eslint/no-unused-vars */

// 載入環境變數，指定 .env 檔案的路徑
dotenv.config({ path: join(__dirname, "../../.env") });

const clientConfig = {
  channelAccessToken: readMessagingAccessTokenFromEnv(process.env),
};

const client = new messagingApi.MessagingApiClient(clientConfig);

// eslint-disable-next-line @typescript-eslint/no-unused-vars
const blobClient = new messagingApi.MessagingApiBlobClient(clientConfig);

/** 要 link／unlink 選單的 LINE userId（U 開頭 33 字元）；執行前填入，用完改回佔位字串，不要 commit 實際值 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
const TARGET_USER_ID = "<LINE userId>";
/** 要刪除、link 或設為預設的 richMenuId；執行前填入，用完改回佔位字串 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
const TARGET_RICH_MENU_ID = "<richMenuId>";
/** 要刪除或建立的 alias id */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
const TARGET_ALIAS_ID = "<richMenuAliasId>";
/** 選單圖片路徑（2500x843，jpg 或 png，不超過 1 MB） */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
const IMAGE_PATH = "/Users/wayne/Github/LINE_BOT/menu-freelance.jpg";

const task = async () => {
  // 列出目前所有選單、預設選單與 alias（唯讀，預設唯一會執行的動作）
  const { richmenus } = await client.getRichMenuList();
  const { aliases } = await client.getRichMenuAliasList();
  // 沒有設定預設選單時 LINE 回 404，視為「無」
  const defaultRichMenuId = await client
    .getDefaultRichMenuId()
    .then((res) => res.richMenuId)
    .catch(() => "(none)");

  console.log(`rich menus: ${richmenus.length}, default: ${defaultRichMenuId}`);
  for (const menu of richmenus) {
    const tags = [
      menu.richMenuId === defaultRichMenuId ? "DEFAULT" : "",
      ...aliases
        .filter((alias) => alias.richMenuId === menu.richMenuId)
        .map((alias) => `alias=${alias.richMenuAliasId}`),
    ].filter(Boolean);
    console.log(
      `\n- ${menu.richMenuId} name=${menu.name} chatBarText=${menu.chatBarText} ${tags.join(" ")}`,
    );
    // 每個按鈕的位置與 action（可看出是 message 還是 postback、有沒有 displayText）
    // menu.areas.forEach((area, i) => {
    //   console.log(
    //     `    [${i}] ${JSON.stringify(area.bounds)} ${JSON.stringify(area.action)}`,
    //   );
    // });

    // await client.deleteRichMenu(menu.richMenuId);
  }

  // 刪除 alias：刪除後以該 alias 切換選單的按鈕會失效。
  // await client.deleteRichMenuAlias(TARGET_ALIAS_ID);

  // 刪除選單：已 link 該選單的使用者會退回預設選單；
  // 若刪的是預設選單，沒有個別 link 的使用者將沒有選單。
  // await client.deleteRichMenu(TARGET_RICH_MENU_ID);

  // 建立選單並上傳圖片：選擇要用的定義（traineeRichMenu／adminRichMenu／freelanceRichMenu）。
  // 新的 richMenuId 請記錄到 .tmp/（已 gitignore），不要貼到外部。
  // const buffer = readFileSync(IMAGE_PATH);
  // const richMenuId = (await client.createRichMenu(adminRichMenu)).richMenuId;
  // await blobClient.setRichMenuImage(
  //   richMenuId,
  //   new Blob([buffer], { type: "image/png" }),
  // );
  // console.log(richMenuId);

  // 建立 alias
  // await client.createRichMenuAlias({
  //   richMenuId: TARGET_RICH_MENU_ID,
  //   richMenuAliasId: TARGET_ALIAS_ID,
  // });

  // 設為預設選單：會影響所有沒有個別 link 的使用者（只用於學員選單）。
  // await client.setDefaultRichMenu(TARGET_RICH_MENU_ID);

  // 對個別使用者 link：會覆蓋該使用者原本的個別選單。
  // 管理者選單只 link 給有效 Founder；自由教練請改用 A6（POST /freelanceCoach/:id/richMenu）。
  // await client.linkRichMenuIdToUser(TARGET_USER_ID, TARGET_RICH_MENU_ID);

  // 對個別使用者 unlink：該使用者退回預設選單。
  // await client.unlinkRichMenuIdFromUser(TARGET_USER_ID);

  console.log("success");
};

void task();
