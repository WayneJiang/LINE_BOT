import {
  NOTE_PREFIX,
  cleanText,
  buildBindNote,
  buildLineDisplayName,
  cleanMultilineText,
  cleanName,
  codePointLength,
  sanitizeText,
} from "./sanitize-text";

describe("sanitizeText", () => {
  it("移除控制字元、換行、BiDi 與零寬字元", () => {
    expect(sanitizeText("A\u0000B\nC\rD\tE", 50)).toBe("ABCDE");
    expect(sanitizeText("A‮B​C﻿D⁦E", 50)).toBe("ABCDE");
    expect(sanitizeText("A B C", 50)).toBe("ABC");
  });

  it("trim，並去除頭尾的 ZWJ，但保留字中的 ZWJ", () => {
    expect(sanitizeText("  ‍小明‍  ", 50)).toBe("小明");
    const family = "\u{1F468}‍\u{1F469}‍\u{1F467}";
    expect(sanitizeText(family, 50)).toBe(family);
  });

  it("以 code point 計算長度並截斷，不會截壞 emoji", () => {
    const emoji = "\u{1F600}".repeat(60);
    const out = sanitizeText(emoji, 50);
    expect(codePointLength(out)).toBe(50);
    expect(out).toBe("\u{1F600}".repeat(50));
  });

  it("非字串回傳空字串", () => {
    expect(sanitizeText(undefined as unknown as string, 5)).toBe("");
  });

  it("max + 1 可用來偵測超長", () => {
    expect(codePointLength(sanitizeText("a".repeat(100), 51))).toBe(51);
  });
});

describe("buildBindNote", () => {
  it("前綴與前端逐字相同（10 個 code point）", () => {
    expect(NOTE_PREFIX).toBe("Line 顯示名稱：");
    expect(codePointLength(NOTE_PREFIX)).toBe(10);
    expect(buildBindNote("小明")).toBe("Line 顯示名稱：小明");
  });

  it("長度 <= 200", () => {
    const note = buildBindNote("字".repeat(500));
    expect(codePointLength(note)).toBe(200);
  });

  it("移除尾端的 ZWJ 與 variation selector", () => {
    const name = "a".repeat(189);
    const note = buildBindNote(`${name}‍️‍`);
    expect(note.endsWith("a")).toBe(true);
    expect(buildBindNote("小明️")).toBe(`${NOTE_PREFIX}小明`);
  });

  it("截斷點落在 ZWJ 序列中間時不留下尾端 ZWJ", () => {
    const base = "a".repeat(189);
    const note = buildBindNote(`${base}\u{1F468}‍\u{1F469}`);
    expect(note.endsWith("‍")).toBe(false);
    expect(codePointLength(note)).toBeLessThanOrEqual(200);
  });

  it("emoji 不被截壞", () => {
    const note = buildBindNote("\u{1F600}".repeat(300));
    expect(note).toBe(`${NOTE_PREFIX}${"\u{1F600}".repeat(190)}`);
  });

  it.each([undefined, null, 123, "", "   ", "​‍", "\n\t"])(
    "空值或非字串回傳 null：%p",
    (value) => {
      expect(buildBindNote(value)).toBeNull();
    },
  );

  it("不會 throw", () => {
    expect(() => buildBindNote({} as unknown)).not.toThrow();
    expect(() => buildBindNote("\uD800")).not.toThrow();
  });
});

describe("cleanText（DTO 用，不截斷）", () => {
  it("不截斷：超長輸入保留完整長度，交給長度驗證器拒絕", () => {
    expect(codePointLength(cleanText("a".repeat(500)))).toBe(500);
    expect(cleanText(`${"a".repeat(50)} b`)).toBe(`${"a".repeat(50)} b`);
  });

  it("同樣移除控制字元、去除頭尾的 ZWJ 與空白，保留字中的 ZWJ", () => {
    expect(cleanText("  \u200D小\u202E明\n\u200D ")).toBe("小明");
    const family = "\u{1F468}\u200D\u{1F469}";
    expect(cleanText(family)).toBe(family);
  });

  it("非字串回傳空字串", () => {
    expect(cleanText(null as unknown as string)).toBe("");
  });

  it("長串 ZWJ（10 萬個）在線性時間內完成", () => {
    const joiners = "\u200D".repeat(100_000);
    const started = Date.now();
    expect(cleanText(joiners)).toBe("");
    expect(cleanText(`${joiners}a${joiners}`)).toBe("a");
    expect(sanitizeText(`a${joiners}b`, 10)).toBe("a");
    expect(buildBindNote(`a${joiners}`)).toBe(`${NOTE_PREFIX}a`);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("buildBindNote 仍然截斷（來自 LINE 的顯示名稱）", () => {
    const note = buildBindNote("字".repeat(500));
    expect(codePointLength(note)).toBe(200);
  });

  it("尾端 ZWJ、空白、variation selector 交錯出現時全部去除", () => {
    expect(buildBindNote("abc\u200D \uFE0F")).toBe(`${NOTE_PREFIX}abc`);
    expect(buildBindNote("abc \u200D\uFE0F \u200D")).toBe(`${NOTE_PREFIX}abc`);
    const note = buildBindNote("abc\u200D \uFE0F");
    expect(note.endsWith("\u200D")).toBe(false);
  });
});

describe("cleanMultilineText", () => {
  it("保留換行、\\r\\n 與 \\r 轉成 \\n，移除其他控制字元與 BiDi", () => {
    expect(cleanMultilineText("a\r\nb\rc\nd")).toBe("a\nb\nc\nd");
    expect(cleanMultilineText("a\u0000b\u202Ec\u200Bd\te")).toBe("abcde");
  });

  it("頭尾空白與 ZWJ 去除，字中 ZWJ 保留；非字串回傳空字串", () => {
    expect(cleanMultilineText("  \u200D第一行\n第二行 ")).toBe(
      "第一行\n第二行",
    );
    const family = "\u{1F468}\u200D\u{1F469}";
    expect(cleanMultilineText(family)).toBe(family);
    expect(cleanMultilineText(123 as never)).toBe("");
  });
});

describe("buildLineDisplayName", () => {
  it.each([undefined, null, 123, {}, []])("非字串 %j → null", (value) => {
    expect(buildLineDisplayName(value)).toBeNull();
  });

  it("只含不可見或填充字元 → null", () => {
    expect(buildLineDisplayName("")).toBeNull();
    expect(buildLineDisplayName(" \u200B\u202E ")).toBeNull();
    expect(buildLineDisplayName("\u3164")).toBeNull();
    expect(buildLineDisplayName("\u2800\u115F\u1160\uFFA0")).toBeNull();
  });

  it("字中的填充字元被移除；頭尾空白去除", () => {
    expect(buildLineDisplayName("A\u3164B")).toBe("AB");
    expect(buildLineDisplayName("  小明\u200B ")).toBe("小明");
  });

  it("字中 U+200D 保留、頭尾去除", () => {
    expect(buildLineDisplayName("\u200D小\u200D明\u200D")).toBe("小\u200D明");
  });

  it("超過 64 個 code point 截到 64；尾端 emoji 不切斷", () => {
    const name = "a".repeat(65);
    expect(buildLineDisplayName(name)).toBe("a".repeat(64));
    const emoji = "a".repeat(63) + "\u{1F600}\u{1F600}";
    const result = buildLineDisplayName(emoji) as string;
    expect(codePointLength(result)).toBe(64);
    expect(result.endsWith("\u{1F600}")).toBe(true);
  });

  it("尾端的 ZWJ、異體選擇符與空白被去除", () => {
    expect(buildLineDisplayName("小明\u200D\uFE0F ")).toBe("小明");
  });
});

describe("cleanName、buildLineDisplayName 的填充字元與異體選擇符", () => {
  it("cleanName：移除五個填充字元；只含填充字元 → 空字串", () => {
    expect(cleanName("\u3164")).toBe("");
    expect(cleanName("\u2800\u115F\u1160\uFFA0 ")).toBe("");
    expect(cleanName("小\u3164明")).toBe("小明");
    expect(cleanName(123 as never)).toBe("");
  });

  it("cleanName：U+00AD（軟連字號）等格式字元被移除，字中 ZWJ 保留", () => {
    expect(cleanName("小\u00AD明")).toBe("小明");
    const family = "\u{1F468}\u200D\u{1F469}";
    expect(cleanName(family)).toBe(family);
  });

  it("buildLineDisplayName：先移除填充字元再截斷（前面的填充字元不佔 64 個名額）", () => {
    const name = "\u3164".repeat(70) + "a".repeat(64);
    expect(buildLineDisplayName(name)).toBe("a".repeat(64));
  });

  it("buildLineDisplayName：❤️（U+2764 U+FE0F）不會退化成 ❤", () => {
    expect(buildLineDisplayName("小明\u2764\uFE0F")).toBe("小明\u2764\uFE0F");
  });

  it("buildLineDisplayName：孤立的尾端 U+FE0F 才被去除", () => {
    expect(buildLineDisplayName("小明\u200D\uFE0F")).toBe("小明");
    expect(buildLineDisplayName("小明 \uFE0F")).toBe("小明");
    expect(buildLineDisplayName("\uFE0F")).toBeNull();
    expect(buildLineDisplayName("\uFE0F\uFE0F")).toBeNull();
  });
});

describe("buildLineDisplayName：截斷點落在組合字元", () => {
  it("截斷點剛好落在 ZWJ 之後：不留下尾端的 ZWJ", () => {
    const name = "a".repeat(62) + "\u{1F468}\u200D\u{1F469}";
    const result = buildLineDisplayName(name) as string;
    expect(result).toBe("a".repeat(62) + "\u{1F468}");
    expect(result.endsWith("\u200D")).toBe(false);
  });

  it("截斷點落在 ❤️ 中間：只留下 ❤，沒有殘留的選擇符；放得下時保留 ❤️", () => {
    expect(buildLineDisplayName("a".repeat(63) + "\u2764\uFE0F")).toBe(
      "a".repeat(63) + "\u2764",
    );
    expect(buildLineDisplayName("a".repeat(62) + "\u2764\uFE0F")).toBe(
      "a".repeat(62) + "\u2764\uFE0F",
    );
  });
});
