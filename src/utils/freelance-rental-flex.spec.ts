import {
  CAROUSEL_MAX_BUBBLES,
  bubble,
  buttonStyle,
  cancelConfirmMessage,
  carousel,
  flexMessage,
  reservationBubble,
  roleOfFcrAction,
} from "./freelance-rental-flex";

import { bulletsOf, headerTitleOf } from "./flex-test-helpers";

const postback = (label: string, data: string) =>
  ({ type: "postback", label, data }) as const;

type FlexBubble = import("@line/bot-sdk").messagingApi.FlexBubble;

describe("freelance-rental-flex", () => {
  it("flexMessage：標題在品牌紅 header，說明行在 body，主要按鈕為品牌紅", () => {
    const message = flexMessage(
      "alt",
      "標題",
      ["一", "二"],
      [postback("按鈕", "fcr:rsv")],
    );
    expect(message).toEqual({
      type: "flex",
      altText: "alt",
      contents: {
        type: "bubble",
        header: {
          type: "box",
          layout: "vertical",
          backgroundColor: "#D32F2F",
          paddingAll: "lg",
          contents: [
            {
              type: "text",
              text: "標題",
              weight: "bold",
              size: "xl",
              color: "#FFFFFF",
              wrap: true,
            },
          ],
        },
        body: {
          type: "box",
          layout: "vertical",
          spacing: "md",
          contents: [
            {
              type: "box",
              layout: "horizontal",
              spacing: "sm",
              contents: [
                {
                  type: "text",
                  text: "•",
                  flex: 0,
                  size: "md",
                  color: "#999999",
                },
                {
                  type: "text",
                  text: "一",
                  flex: 1,
                  wrap: true,
                  size: "md",
                  color: "#333333",
                },
              ],
            },
            {
              type: "box",
              layout: "horizontal",
              spacing: "sm",
              contents: [
                {
                  type: "text",
                  text: "•",
                  flex: 0,
                  size: "md",
                  color: "#999999",
                },
                {
                  type: "text",
                  text: "二",
                  flex: 1,
                  wrap: true,
                  size: "md",
                  color: "#333333",
                },
              ],
            },
          ],
        },
        footer: {
          type: "box",
          layout: "vertical",
          spacing: "sm",
          contents: [
            {
              type: "button",
              height: "md",
              style: "primary",
              color: "#D32F2F",
              action: postback("按鈕", "fcr:rsv"),
            },
          ],
        },
      },
    });
  });

  it("沒有說明行（通知）：不加 header，標題以粗體放在 body", () => {
    const b = bubble(
      "操作已失效，請重新開始",
      [],
      [postback("我的預約", "fcr:my")],
    );
    expect(b.header).toBeUndefined();
    expect(b.footer?.contents).toHaveLength(1);
    expect(b.body?.contents).toEqual([
      {
        type: "text",
        text: "操作已失效，請重新開始",
        weight: "bold",
        size: "md",
        color: "#333333",
        wrap: true,
      },
    ]);
  });

  it.each([
    ["fcr:rsv", "primary", "#D32F2F"],
    ["fcr:ci", "primary", "#D32F2F"],
    ["fcr:ci-ok|r=1", "primary", "#D32F2F"],
    ["fcr:rsv-ok|s=202612011000", "primary", "#D32F2F"],
    ["fcr:cxl|r=1", "link", "#B71C1C"],
    ["fcr:cxl-ok|r=1", "primary", "#B71C1C"],
    ["fcr:my", "secondary", "#EEEEEE"],
    ["fcr:my|a=202612011000|i=3", "secondary", "#EEEEEE"],
    ["fcr:ci-later", "secondary", "#EEEEEE"],
    ["fcr:home", "secondary", "#EEEEEE"],
  ])("buttonStyle(%s) → %s %s", (data, style, color) => {
    expect(buttonStyle(postback("x", data))).toEqual({ style, color });
  });

  it.each([
    ["fcr:cxl-okx", "primary"],
    ["fcr:myx", "primary"],
    ["fcr:cxl|r=1", "dangerLink"],
    ["fcr:cxl-ok|r=1", "danger"],
    ["fcr:home", "secondary"],
    ["fcr:my", "secondary"],
    ["fcr:my|a=1|i=2", "secondary"],
    ["fcr:ci-later", "secondary"],
    ["fcr:ci-later|x=1", "secondary"],
    ["fcr:cxl", "dangerLink"],
    ["fcr:cxl-ok", "danger"],
    ["fcr:cxlx", "primary"],
    ["", "primary"],
    ["|fcr:cxl", "primary"],
  ])("roleOfFcrAction(%s) → %s（完全相等比對）", (data, role) => {
    expect(roleOfFcrAction(postback("x", data))).toBe(role);
  });

  it("roleOfFcrAction：非 postback 為 primary", () => {
    expect(
      roleOfFcrAction({ type: "message", label: "x", text: "fcr:cxl" }),
    ).toBe("primary");
    expect(
      roleOfFcrAction({ type: "uri", label: "x", uri: "https://a.b" }),
    ).toBe("primary");
  });

  it("單行說明（cancelConfirmMessage）也有圓點", () => {
    const m = cancelConfirmMessage(
      "12/01 14:00~15:00",
      "fcr:cxl-ok|r=1",
      "fcr:my",
    );
    const b = (m as unknown as { contents: FlexBubble }).contents;
    expect(headerTitleOf(b)).toBe("確認取消預約");
    expect(bulletsOf(b)).toEqual(["確定要取消 12/01 14:00~15:00 的預約嗎？"]);
  });

  it("buttonStyle：非 postback（例如時間選擇器）為主要按鈕", () => {
    expect(
      buttonStyle({
        type: "datetimepicker",
        label: "選擇時間",
        data: "fcr:rsv-start",
        mode: "datetime",
      }),
    ).toEqual({ style: "primary", color: "#D32F2F" });
  });

  it("沒有按鈕時沒有 footer；altText 最長 400", () => {
    const message = flexMessage("x".repeat(500), "t", [], []);
    expect(
      (message as { contents: { footer?: unknown } }).contents.footer,
    ).toBeUndefined();
    expect((message as { altText: string }).altText).toHaveLength(400);
  });

  it("carousel：bubble 數 1–12，超出 → 錯誤", () => {
    const one = bubble("t", [], []);
    expect(() => carousel("a", [])).toThrow(RangeError);
    expect(() =>
      carousel("a", Array(CAROUSEL_MAX_BUBBLES + 1).fill(one) as never),
    ).toThrow(RangeError);
    expect(() =>
      carousel("a", Array(CAROUSEL_MAX_BUBBLES).fill(one) as never),
    ).not.toThrow();
  });

  it("最大頁（10 筆 + 更多）的 JSON bytes 低於 carousel 上限 50KB", () => {
    const bubbles = Array.from({ length: 10 }, (_, i) =>
      reservationBubble(
        "12/30（週三） 21:30~22:00",
        ["共 0.5 小時", "狀態：可簽到"],
        "fcr:ci",
        `fcr:cxl|r=${2147483000 + i}`,
      ),
    );
    bubbles.push(
      bubble(
        "還有更多預約",
        [],
        [postback("更多", "fcr:my|a=202612302130|i=2147483647")],
      ),
    );
    const message = carousel("我的預約", bubbles);
    expect(bubbles).toHaveLength(11);
    expect(Buffer.byteLength(JSON.stringify(message), "utf8")).toBeLessThan(
      50 * 1024,
    );
  });

  it("reservationBubble：可簽到時「場租簽到」排在「取消預約」之前", () => {
    const withCheckIn = JSON.stringify(
      reservationBubble("t", [], "fcr:ci", "fcr:cxl|r=1"),
    );
    expect(withCheckIn.indexOf("場租簽到")).toBeGreaterThan(-1);
    expect(withCheckIn.indexOf("場租簽到")).toBeLessThan(
      withCheckIn.indexOf("取消預約"),
    );
    expect(
      JSON.stringify(reservationBubble("t", [], null, "fcr:cxl|r=1")),
    ).not.toContain("場租簽到");
  });

  it("altText 一覽：泛用、不含日期時段", () => {
    const confirm = cancelConfirmMessage(
      "12/01 14:00~15:00",
      "fcr:cxl-ok|r=1",
      "fcr:my",
    ) as { altText: string };
    expect(confirm.altText).toBe("確認取消場租預約");
    expect(confirm.altText).not.toMatch(/\d/);
    expect(
      (
        carousel("我的預約", [bubble("t", [], [])]) as never as {
          altText: string;
        }
      ).altText,
    ).toBe("我的預約");
  });
});
