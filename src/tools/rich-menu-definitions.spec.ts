import type { messagingApi } from "@line/bot-sdk";
import {
  adminRichMenu,
  freelanceRichMenu,
  traineeRichMenu,
} from "./rich-menu-definitions";
import { menuCommandOfPostback } from "../utils/menu-postback";
import { parseFcrPostback } from "../utils/freelance-postback";

const menus: [string, messagingApi.RichMenuRequest, string[]][] = [
  ["學員", traineeRichMenu, ["menu:checkin", "menu:profile"]],
  ["管理者", adminRichMenu, ["menu:admin", "menu:report"]],
  ["自由教練", freelanceRichMenu, ["fcr:rsv", "fcr:ci"]],
];

describe.each(menus)("%s選單定義", (_name, menu, datas) => {
  const actions = menu.areas.map((a) => a.action as Record<string, unknown>);

  it("每個 area 都是 postback，沒有 displayText／text，且 closeRichMenu", () => {
    expect(actions).toHaveLength(2);
    for (const a of actions) {
      expect(a.type).toBe("postback");
      expect(a).not.toHaveProperty("displayText");
      expect(a).not.toHaveProperty("text");
      expect(a.inputOption).toBe("closeRichMenu");
    }
  });

  it("data 依序符合", () => {
    expect(actions.map((a) => a.data)).toEqual(datas);
  });

  it("data 能被對應的解析器接受", () => {
    for (const data of datas) {
      if (data.startsWith("menu:")) {
        expect(menuCommandOfPostback(data)).not.toBeNull();
      } else {
        const parsed = parseFcrPostback(data);
        expect(parsed).not.toBeNull();
        expect(parsed).not.toEqual({ type: "invalid" });
      }
    }
  });

  it("bounds 不重疊且在範圍內", () => {
    const [l, r] = menu.areas.map((a) => a.bounds);
    expect(menu.size).toEqual({ width: 2500, height: 843 });
    expect(r.x).toBe(1250);
    expect(l.x + l.width).toBeLessThanOrEqual(r.x);
    for (const b of [l, r]) {
      expect(b.x + b.width).toBeLessThanOrEqual(2500);
      expect(b.y + b.height).toBeLessThanOrEqual(843);
    }
  });
});

describe("三個選單之間", () => {
  const all = menus.map(([, m]) => m);
  const labels: Record<string, string[]> = {
    "menu-trainee": ["訓練簽到", "個人資訊"],
    "menu-admin": ["管理頁面", "產生報表"],
    "menu-freelance": ["預約場租", "場租簽到"],
  };

  it("bounds 為正值且左右剛好蓋滿 2500x843", () => {
    for (const m of all) {
      const [l, r] = m.areas.map((a) => a.bounds);
      for (const b of [l, r]) {
        expect(b.x).toBeGreaterThanOrEqual(0);
        expect(b.y).toBeGreaterThanOrEqual(0);
        expect(b.width).toBeGreaterThan(0);
        expect(b.height).toBeGreaterThan(0);
        expect(b.y).toBe(0);
        expect(b.height).toBe(843);
      }
      expect(l.x).toBe(0);
      expect(l.x + l.width).toBe(r.x);
      expect(r.x + r.width).toBe(2500);
    }
  });

  it("label 符合預期", () => {
    for (const m of all) {
      const actual = m.areas.map((a) => (a.action as { label?: string }).label);
      expect(actual).toEqual(labels[m.name]);
    }
  });

  it("6 個 data 與 name 彼此不重複", () => {
    const datas = all.flatMap((m) =>
      m.areas.map((a) => (a.action as { data: string }).data),
    );
    expect(datas).toHaveLength(6);
    expect(new Set(datas).size).toBe(6);
    expect(new Set(all.map((m) => m.name)).size).toBe(3);
  });

  it("chatBarText 非空且長度 <= 14", () => {
    for (const m of all) {
      expect(m.chatBarText.length).toBeGreaterThan(0);
      expect(m.chatBarText.length).toBeLessThanOrEqual(14);
    }
  });
});
