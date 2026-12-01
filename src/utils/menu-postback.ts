/** 學員／管理者 RichMenu 的 postback 前綴；與 "fcr:" 及以 "/" 開頭的舊格式互斥 */
export const MENU_PREFIX = "menu:";

export type MenuCommand = "checkin" | "profile" | "admin" | "report";

/** postback data（建立 RichMenu 時使用的唯一來源） */
export const MENU_POSTBACK_DATA: Readonly<Record<MenuCommand, string>> =
  Object.freeze({
    checkin: "menu:checkin",
    profile: "menu:profile",
    admin: "menu:admin",
    report: "menu:report",
  });

/** 文字指令 → 指令（相容舊選單、手動輸入、訊息內 message action） */
export const MENU_TEXT_COMMANDS: Readonly<Record<string, MenuCommand>> =
  Object.freeze({
    訓練簽到: "checkin",
    個人資訊: "profile",
    管理頁面: "admin",
    產生報表: "report",
  });

const POSTBACK_TO_COMMAND: Readonly<Record<string, MenuCommand>> =
  Object.freeze(
    Object.fromEntries(
      (Object.keys(MENU_POSTBACK_DATA) as MenuCommand[]).map((command) => [
        MENU_POSTBACK_DATA[command],
        command,
      ]),
    ) as Record<string, MenuCommand>,
  );

function lookup(
  table: Readonly<Record<string, MenuCommand>>,
  key: unknown,
): MenuCommand | null {
  if (
    typeof key !== "string" ||
    !Object.prototype.hasOwnProperty.call(table, key)
  ) {
    return null;
  }
  return table[key];
}

/** 完全比對；非字串或不在白名單回 null */
export function menuCommandOfPostback(data: unknown): MenuCommand | null {
  return lookup(POSTBACK_TO_COMMAND, data);
}

/** 完全比對；非字串或不在白名單回 null */
export function menuCommandOfText(text: unknown): MenuCommand | null {
  return lookup(MENU_TEXT_COMMANDS, text);
}
