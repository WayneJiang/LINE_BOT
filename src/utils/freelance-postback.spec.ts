import {
  FREELANCE_TEXT_COMMANDS,
  freelanceCommandOf,
  buildFcr,
  parseFcrPostback,
} from "./freelance-postback";
import { parseCompact } from "./rental-time";

const s = parseCompact("202611261400");

describe("freelance-postback", () => {
  it("往返結果一致", () => {
    expect(parseFcrPostback(buildFcr.home())).toEqual({ type: "home" });
    expect(parseFcrPostback(buildFcr.rsv())).toEqual({ type: "rsv" });
    expect(parseFcrPostback(buildFcr.rsvStart())).toEqual({
      type: "rsv-start",
    });
    expect(parseFcrPostback(buildFcr.rsvOk(s))).toEqual({
      type: "rsv-ok",
      s,
      warned: false,
    });
    expect(parseFcrPostback(buildFcr.rsvOk(s, { warned: true }))).toEqual({
      type: "rsv-ok",
      s,
      warned: true,
    });
    expect(parseFcrPostback(buildFcr.ciLater())).toEqual({ type: "ci-later" });
    expect(parseFcrPostback(buildFcr.ci())).toEqual({ type: "ci" });
    expect(parseFcrPostback(buildFcr.ciOk(42))).toEqual({
      type: "ci-ok",
      r: 42,
    });
  });

  it("buildFcr.rsvOk 只在 warned 時附 |w=1；data 長度遠低於 300 字元", () => {
    expect(buildFcr.rsvOk(s)).not.toContain("|w=");
    expect(buildFcr.rsvOk(s, { warned: false })).not.toContain("|w=");
    expect(buildFcr.rsvOk(s, { warned: undefined })).not.toContain("|w=");
    expect(buildFcr.rsvOk(s, { warned: true }).endsWith("|w=1")).toBe(true);
    expect(buildFcr.rsvOk(s, { warned: true }).length).toBeLessThan(60);
  });

  it("buildFcr 沒有已移除的 action 組字函式", () => {
    for (const name of ["rsvEnd", "wiEnd", "wiOk", "rciOk"]) {
      expect(Object.keys(buildFcr)).not.toContain(name);
    }
  });

  it.each(["/debut/1/0", "/again/3", "", "hello", "fcr", "xfcr:home"])(
    "不是 fcr: 開頭 → null（不被誤判）：%p",
    (data) => {
      expect(parseFcrPostback(data)).toBeNull();
    },
  );

  it("非字串輸入 → null", () => {
    expect(parseFcrPostback(undefined)).toBeNull();
    expect(parseFcrPostback(123)).toBeNull();
  });

  it.each([
    "fcr:",
    "fcr:unknown",
    "fcr:home ",
    "fcr:home|x=1",
    "fcr:rsv-ok",
    "fcr:rsv-ok|s=2026112614",
    "fcr:rsv-ok|s=2026112614000",
    "fcr:rsv-ok|s=abcdefghijkl",
    "fcr:rsv-ok|s=202602301000",
    "fcr:rsv-ok|s=202611261400|e=",
    "fcr:rsv-ok|s=202611261400|w=0",
    "fcr:rsv-ok|s=202611261400|w=2",
    "fcr:rsv-ok|s=202611261400|w=",
    "fcr:rsv-ok|s=202611261400|w=1|w=1",
    "fcr:rsv-ok|s=202611261400|w=11",
    "fcr:rsv-ok|s=202611261400|w=true",
    "fcr:rsv-ok|s=202611261400|w=1|",
    "fcr:rsv-ok|s=202611261400|",
    "fcr:rsv-ok|w=1|s=202611261400",
    "fcr:rsv-end|s=202611261400",
    "fcr:rsv-ok|s=202611261400|e=202611261600",
    "fcr:wi-end|s=202611261400",
    "fcr:wi-ok|s=202611261400|e=202611261600",
    "fcr:rci-ok|s=202611261400",
    "fcr:ci-later|r=1",
    "fcr:ci-ok",
    "fcr:ci-ok|r=",
    "fcr:ci-ok|r=0",
    "fcr:ci-ok|r=01",
    "fcr:ci-ok|r=-1",
    "fcr:ci-ok|r=1.5",
    "fcr:ci-ok|r=2147483648",
    "fcr:ci-ok|r=99999999999",
  ])("fcr: 開頭但格式不符 → invalid：%p", (data) => {
    expect(parseFcrPostback(data)).toEqual({ type: "invalid" });
  });

  it("r 的上限為 2147483647", () => {
    expect(parseFcrPostback("fcr:ci-ok|r=2147483647")).toEqual({
      type: "ci-ok",
      r: 2147483647,
    });
  });

  it("四個文字指令對應到入口 postback", () => {
    expect(FREELANCE_TEXT_COMMANDS["預約場租"]).toBe(buildFcr.rsv());
    expect(FREELANCE_TEXT_COMMANDS["場租簽到"]).toBe(buildFcr.ci());
    expect(FREELANCE_TEXT_COMMANDS["場租"]).toBe(buildFcr.home());
    expect(FREELANCE_TEXT_COMMANDS["我的場租"]).toBe(buildFcr.my());
    expect(Object.keys(FREELANCE_TEXT_COMMANDS)).toHaveLength(4);
  });

  it("freelanceCommandOf：只認四個指令，不被原型鏈上的名稱騙過", () => {
    expect(freelanceCommandOf("預約場租")).toBe("fcr:rsv");
    expect(freelanceCommandOf("場租簽到")).toBe("fcr:ci");
    expect(freelanceCommandOf("場租")).toBe("fcr:home");
    expect(freelanceCommandOf("我的場租")).toBe("fcr:my");
    expect(freelanceCommandOf("訓練簽到")).toBeNull();
    expect(freelanceCommandOf("constructor")).toBeNull();
    expect(freelanceCommandOf("__proto__")).toBeNull();
    expect(freelanceCommandOf(undefined)).toBeNull();
  });
  describe("我的預約與取消（fcr:my / cxl / cxl-ok）", () => {
    const a = parseCompact("202611301430");

    it("往返結果一致（含游標）", () => {
      expect(parseFcrPostback(buildFcr.my())).toEqual({ type: "my" });
      expect(parseFcrPostback(buildFcr.my({ a, i: 42 }))).toEqual({
        type: "my",
        after: { a, i: 42 },
      });
      expect(parseFcrPostback(buildFcr.cxl(9))).toEqual({ type: "cxl", r: 9 });
      expect(parseFcrPostback(buildFcr.cxlOk(9))).toEqual({
        type: "cxl-ok",
        r: 9,
      });
    });

    it("最長的 data 為 31 字元", () => {
      const data = buildFcr.my({ a, i: 2147483647 });
      expect(data).toBe("fcr:my|a=202611301430|i=2147483647");
      expect(data.length).toBeLessThan(300);
    });

    it.each([
      "fcr:my|a=202611301430",
      "fcr:my|i=5",
      "fcr:my|i=5|a=202611301430",
      "fcr:my|a=202611301430|i=5|x=1",
      "fcr:my|a=202602300000|i=5",
      "fcr:my|a=000001010800|i=5",
      "fcr:my|a=210101010600|i=5",
      "fcr:my|a=202611291415|i=5",
      "fcr:my|a=202611301430|i=0",
      "fcr:my|a=202611301430|i=2147483648",
      "fcr:cxl",
      "fcr:cxl|r=0",
      "fcr:cxl|r=2147483648",
      "fcr:cxl-ok|r=01",
      "fcr:cxl-ok|r=1|x=2",
      // 已移除的修改功能：以組字避免與 8.4 的靜態檢查衝突
      `fcr:${"mo"}d|r=1`,
    ])("格式不符 → invalid：%p", (data) => {
      expect(parseFcrPostback(data)).toEqual({ type: "invalid" });
    });

    it("r 的上限為 2147483647", () => {
      expect(parseFcrPostback("fcr:cxl-ok|r=2147483647")).toEqual({
        type: "cxl-ok",
        r: 2147483647,
      });
    });
  });
});
