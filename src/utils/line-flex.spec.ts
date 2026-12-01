import {
  ALT_TEXT_MAX,
  FLEX_COLORS,
  bulletLine,
  cardBubble,
  carouselMessage,
  flexMessage,
  noticeBubble,
  roleStyle,
  toAltText,
  truncateUtf16,
} from "./line-flex";
import {
  assertValidFlex,
  bulletsOf,
  headerTitleOf,
  textsOf,
} from "./flex-test-helpers";

const pb = (label: string, data: string) =>
  ({ type: "postback", label, data }) as const;

describe("line-flex", () => {
  it.each([
    ["primary", { style: "primary", color: "#D32F2F" }],
    ["secondary", { style: "secondary", color: "#EEEEEE" }],
    ["dangerLink", { style: "link", color: "#B71C1C" }],
    ["danger", { style: "primary", color: "#B71C1C" }],
  ] as const)("roleStyle(%s)", (role, expected) => {
    expect(roleStyle(role)).toEqual(expected);
  });

  describe("bulletLine", () => {
    it("圓點 flex 0、內容 flex 1 並 wrap", () => {
      const box = bulletLine("內容");
      expect(box.layout).toBe("horizontal");
      expect(box.contents).toEqual([
        {
          type: "text",
          text: "•",
          flex: 0,
          size: "md",
          color: FLEX_COLORS.bullet,
        },
        {
          type: "text",
          text: "內容",
          flex: 1,
          wrap: true,
          size: "md",
          color: FLEX_COLORS.text,
        },
      ]);
    });

    it.each([
      ["default", FLEX_COLORS.text],
      ["muted", FLEX_COLORS.muted],
      ["danger", FLEX_COLORS.danger],
    ] as const)("tone %s 只改內容顏色，圓點固定灰色", (tone, color) => {
      const [dot, body] = bulletLine({ text: "x", tone }).contents as Array<{
        color: string;
      }>;
      expect(dot.color).toBe(FLEX_COLORS.bullet);
      expect(body.color).toBe(color);
    });
  });

  describe("cardBubble", () => {
    it("單行說明也產生條列", () => {
      const b = cardBubble("標題", ["唯一一行"], []);
      expect(headerTitleOf(b)).toBe("標題");
      expect(bulletsOf(b)).toEqual(["唯一一行"]);
      expect(b.footer).toBeUndefined();
    });

    it("空白行被過濾", () => {
      const b = cardBubble("標題", ["a", "  ", "", "b"], []);
      expect(bulletsOf(b)).toEqual(["a", "b"]);
    });

    it("全部濾空時降級為通知樣式（無 header）", () => {
      const b = cardBubble(
        "標題",
        ["", " "],
        [{ action: pb("按鈕", "x"), role: "primary" }],
      );
      expect(b.header).toBeUndefined();
      expect(textsOf(b.body)).toEqual(["標題"]);
      expect(b.footer?.contents).toHaveLength(1);
    });

    it("標題空白丟錯", () => {
      expect(() => cardBubble("  ", ["a"], [])).toThrow();
    });

    it("header 標題 wrap，按鈕依角色上色且順序不變", () => {
      const b = cardBubble(
        "t",
        ["a"],
        [
          { action: pb("一", "1"), role: "danger" },
          { action: pb("二", "2"), role: "secondary" },
        ],
      );
      const title = (b.header?.contents[0] ?? {}) as { wrap?: boolean };
      expect(title.wrap).toBe(true);
      expect(b.footer?.contents).toEqual([
        {
          type: "button",
          height: "md",
          style: "primary",
          color: "#B71C1C",
          action: pb("一", "1"),
        },
        {
          type: "button",
          height: "md",
          style: "secondary",
          color: "#EEEEEE",
          action: pb("二", "2"),
        },
      ]);
    });
  });

  describe("noticeBubble", () => {
    it("無 header，標題粗體且 wrap", () => {
      const b = noticeBubble("通知", []);
      expect(b.header).toBeUndefined();
      expect(b.footer).toBeUndefined();
      expect(b.body?.contents).toEqual([
        {
          type: "text",
          text: "通知",
          weight: "bold",
          size: "md",
          color: "#333333",
          wrap: true,
        },
      ]);
    });

    it("標題空白丟錯", () => {
      expect(() => noticeBubble("", [])).toThrow();
    });
  });

  describe("toAltText（UTF-16 長度 400）", () => {
    it("400 個 ASCII 原樣保留，401 個截為 400", () => {
      expect(toAltText("a".repeat(400))).toHaveLength(400);
      expect(toAltText("a".repeat(401))).toBe("a".repeat(400));
    });

    it("emoji 在邊界：不切半 surrogate pair，UTF-16 長度不超過 400", () => {
      const s = "a".repeat(399) + "😀";
      const out = toAltText(s);
      expect(out).toBe("a".repeat(399));
      expect(out.length).toBeLessThanOrEqual(ALT_TEXT_MAX);
      const all = toAltText("😀".repeat(300));
      expect(all).toBe("😀".repeat(200));
      expect(all.length).toBe(400);
    });

    it("先 trim 再截斷", () => {
      expect(toAltText("   " + "b".repeat(450) + "  ")).toBe("b".repeat(400));
    });

    it("空白時用 fallback；fallback 超長也截斷；沒有 fallback 丟錯", () => {
      expect(toAltText("  ", "後備")).toBe("後備");
      expect(toAltText("", "c".repeat(500))).toBe("c".repeat(400));
      expect(() => toAltText("  ")).toThrow();
      expect(() => toAltText("", " ")).toThrow();
    });
  });

  describe("truncateUtf16", () => {
    it("不切半 surrogate pair", () => {
      expect(truncateUtf16("a😀b", 2)).toBe("a");
      expect(truncateUtf16("a😀b", 3)).toBe("a😀");
    });
  });

  describe("carouselMessage", () => {
    const one = noticeBubble("t", []);

    it("0 張丟錯", () => {
      expect(() => carouselMessage("a", [])).toThrow(RangeError);
    });

    it("1 張成功", () => {
      const m = carouselMessage("a", [one]) as unknown as {
        contents: { contents: unknown[] };
      };
      expect(m.contents.contents).toHaveLength(1);
    });

    it("12 張可，13 張丟錯", () => {
      expect(() => carouselMessage("a", Array(12).fill(one))).not.toThrow();
      expect(() => carouselMessage("a", Array(13).fill(one))).toThrow(
        RangeError,
      );
    });
  });

  it("flexMessage：altText 經 toAltText", () => {
    const m = flexMessage("x".repeat(500), noticeBubble("t", []));
    expect((m as { altText: string }).altText).toHaveLength(400);
    assertValidFlex(m);
  });

  describe("assertValidFlex", () => {
    it("拒絕白名單外的色碼與空 text", () => {
      const bad = flexMessage("a", {
        type: "bubble",
        body: {
          type: "box",
          layout: "vertical",
          contents: [{ type: "text", text: "x", color: "#123456" }],
        },
      });
      expect(() => assertValidFlex(bad)).toThrow(/whitelist/);
      const empty = flexMessage("a", {
        type: "bubble",
        body: {
          type: "box",
          layout: "vertical",
          contents: [{ type: "text", text: " " }],
        },
      });
      expect(() => assertValidFlex(empty)).toThrow(/empty/);
    });
  });
});
