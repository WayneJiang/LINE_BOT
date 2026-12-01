import type { messagingApi } from "@line/bot-sdk";
import { assertValidFlex, walkFlex } from "./flex-test-helpers";

type Msg = messagingApi.Message;

const bubble = (extra: Record<string, unknown> = {}) => ({
  type: "bubble",
  body: {
    type: "box",
    layout: "vertical",
    contents: [{ type: "text", text: "x" }],
  },
  ...extra,
});
const flex = (contents: unknown, altText = "alt"): Msg =>
  ({ type: "flex", altText, contents }) as unknown as Msg;
const btn = (action: Record<string, unknown>) => ({
  type: "box",
  layout: "vertical",
  contents: [{ type: "button", action }],
});

describe("assertValidFlex 反向測試", () => {
  it("合法訊息通過", () => {
    expect(() => assertValidFlex(flex(bubble()))).not.toThrow();
  });

  it("type 不是 flex", () => {
    expect(() =>
      assertValidFlex({ type: "text", text: "x" } as unknown as Msg),
    ).toThrow(/not a flex/);
  });

  it.each([
    ["空", ""],
    ["空白", "   "],
    ["過長", "a".repeat(401)],
  ])("altText %s", (_n, alt) => {
    expect(() => assertValidFlex(flex(bubble(), alt))).toThrow();
  });

  it("altText 以 UTF-16 長度計：200 個 emoji 通過、201 個失敗", () => {
    expect(() =>
      assertValidFlex(flex(bubble(), "😀".repeat(200))),
    ).not.toThrow();
    expect(() => assertValidFlex(flex(bubble(), "😀".repeat(201)))).toThrow();
  });

  it("carousel 0 張、13 張失敗", () => {
    const car = (n: number) =>
      flex({ type: "carousel", contents: Array(n).fill(bubble()) });
    expect(() => assertValidFlex(car(0))).toThrow();
    expect(() => assertValidFlex(car(13))).toThrow();
  });

  it("bubble 大於 30KB、carousel 大於 50KB 失敗", () => {
    const big = (n: number) =>
      bubble({
        body: {
          type: "box",
          layout: "vertical",
          contents: [{ type: "text", text: "x".repeat(n) }],
        },
      });
    expect(() => assertValidFlex(flex(big(31 * 1024)))).toThrow(/30KB/);
    // 每張 < 30KB，但總和 > 50KB
    expect(() =>
      assertValidFlex(
        flex({ type: "carousel", contents: Array(3).fill(big(20 * 1024)) }),
      ),
    ).toThrow(/50KB/);
  });

  it("backgroundColor／color 不在白名單失敗", () => {
    expect(() =>
      assertValidFlex(
        flex(
          bubble({
            header: {
              type: "box",
              layout: "vertical",
              backgroundColor: "#123456",
              contents: [{ type: "text", text: "h" }],
            },
          }),
        ),
      ),
    ).toThrow(/whitelist/);
  });

  it("hero 也會被遍歷", () => {
    const seen: string[] = [];
    walkFlex(
      bubble({
        hero: {
          type: "box",
          layout: "vertical",
          contents: [{ type: "text", text: "H" }],
        },
      }),
      (n) => {
        if (n.type === "text") seen.push(n.text as string);
      },
    );
    expect(seen).toEqual(["H", "x"]);
    expect(() =>
      assertValidFlex(
        flex(
          bubble({
            hero: {
              type: "box",
              layout: "vertical",
              contents: [{ type: "text", text: " " }],
            },
          }),
        ),
      ),
    ).toThrow(/empty text/);
  });

  it("按鈕 label 缺少／空白／超過 40 失敗（UTF-16 計）、postback data 超過 300 bytes 失敗", () => {
    const withAction = (a: Record<string, unknown>) =>
      flex(bubble({ footer: btn(a) }));
    expect(() =>
      assertValidFlex(withAction({ type: "uri", uri: "https://x.test" })),
    ).toThrow(/label missing/);
    expect(() =>
      assertValidFlex(
        withAction({ type: "uri", label: " ", uri: "https://x.test" }),
      ),
    ).toThrow(/label missing/);
    expect(() =>
      assertValidFlex(
        withAction({
          type: "uri",
          label: "a".repeat(41),
          uri: "https://x.test",
        }),
      ),
    ).toThrow(/label > 40/);
    expect(() =>
      assertValidFlex(
        withAction({
          type: "uri",
          label: "a".repeat(40),
          uri: "https://x.test",
        }),
      ),
    ).not.toThrow();
    expect(() =>
      assertValidFlex(
        withAction({ type: "postback", label: "ok", data: "漢".repeat(101) }),
      ),
    ).toThrow(/300 bytes/);
    expect(() =>
      assertValidFlex(
        withAction({ type: "postback", label: "ok", data: "漢".repeat(100) }),
      ),
    ).not.toThrow();
  });
});
