import {
  MenuCommand,
  MENU_POSTBACK_DATA,
  MENU_PREFIX,
  MENU_TEXT_COMMANDS,
  menuCommandOfPostback,
  menuCommandOfText,
} from "./menu-postback";
import { FCR_PREFIX } from "./freelance-postback";

describe("menu-postback", () => {
  it.each([
    ["menu:checkin", "checkin"],
    ["menu:profile", "profile"],
    ["menu:admin", "admin"],
    ["menu:report", "report"],
  ])("postback %s → %s", (data, command) => {
    expect(menuCommandOfPostback(data)).toBe(command);
  });

  it.each([
    ["訓練簽到", "checkin"],
    ["個人資訊", "profile"],
    ["管理頁面", "admin"],
    ["產生報表", "report"],
  ])("文字 %s → %s", (t, command) => {
    expect(menuCommandOfText(t)).toBe(command);
  });

  it("兩張表的指令集合相同且雙向對應", () => {
    expect(Object.keys(MENU_POSTBACK_DATA).sort()).toEqual(
      Object.values(MENU_TEXT_COMMANDS).sort(),
    );
  });

  it.each([
    "menu:",
    "menu:unknown",
    "menu:checkin ",
    " menu:checkin",
    "menu:checkin/1",
    "MENU:checkin",
    "menu:constructor",
    "constructor",
    "__proto__",
    "toString",
    "",
    undefined,
    null,
    123,
    {},
  ])("不合法 postback 回 null：%p", (data) => {
    expect(menuCommandOfPostback(data)).toBeNull();
  });

  it.each(["訓練簽到 ", "constructor", "預約場租", "", undefined, 1])(
    "不合法文字回 null：%p",
    (t) => {
      expect(menuCommandOfText(t)).toBeNull();
    },
  );

  it.each(Object.values(MENU_POSTBACK_DATA))("data %s 格式", (data) => {
    expect(data.startsWith(MENU_PREFIX)).toBe(true);
    expect(data.startsWith(FCR_PREFIX)).toBe(false);
    expect(data.startsWith("/")).toBe(false);
    expect(Buffer.byteLength(data, "utf8")).toBeLessThanOrEqual(300);
    expect(data).toMatch(/^[a-z:]+$/);
  });

  it.each(["__proto__", "toString", "hasOwnProperty"])(
    "原型鍵 %s 兩個解析函式都回 null",
    (key) => {
      expect(menuCommandOfPostback(key)).toBeNull();
      expect(menuCommandOfText(key)).toBeNull();
    },
  );

  it.each([" ", "\n", "\t", "\u3000", "\u200b", "\ufeff"])(
    "前後加上空白類字元 %j 都回 null",
    (ch) => {
      for (const cmd of Object.keys(MENU_POSTBACK_DATA) as MenuCommand[]) {
        const d = MENU_POSTBACK_DATA[cmd];
        expect(menuCommandOfPostback(ch + d)).toBeNull();
        expect(menuCommandOfPostback(d + ch)).toBeNull();
      }
      for (const t of Object.keys(MENU_TEXT_COMMANDS)) {
        expect(menuCommandOfText(ch + t)).toBeNull();
        expect(menuCommandOfText(t + ch)).toBeNull();
      }
    },
  );

  it("往返成立", () => {
    for (const cmd of Object.keys(MENU_POSTBACK_DATA) as MenuCommand[]) {
      expect(menuCommandOfPostback(MENU_POSTBACK_DATA[cmd])).toBe(cmd);
    }
  });
});
