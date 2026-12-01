import { ValidationError } from "@nestjs/common";
import {
  FIELD_LABELS,
  GENERIC_MESSAGE,
  MAX_MESSAGES,
  buildValidationMessages,
  validationExceptionFactory,
} from "./validation-exception";

class SystemDto {}
class BusinessDto {}
const isSystem = (ctor: unknown) => ctor === SystemDto;

const err = (
  property: string,
  constraints?: Record<string, string>,
  children?: ValidationError[],
  target: object = new BusinessDto(),
): ValidationError => ({ property, constraints, children, target });

const build = (errors: ValidationError[]) =>
  buildValidationMessages(errors, isSystem);

describe("buildValidationMessages", () => {
  it("errors 為空陣列 → 通用訊息", () => {
    expect(build([])).toEqual([GENERIC_MESSAGE]);
  });

  it("沒有任何可用訊息（例如只有空的 children）→ 通用訊息", () => {
    expect(build([err("name", undefined, [])])).toEqual([GENERIC_MESSAGE]);
  });

  it("constraint 對應的模板：必填／超出範圍／格式", () => {
    expect(
      build([
        err("name", { isNotEmpty: "name should not be empty" }),
        err("height", { max: "height must not be greater than 250" }),
        err("phone", { isString: "phone must be a string" }),
        err("gender", { isDefined: "gender should not be null or undefined" }),
        err("note", { maxLength: "note must be shorter than 100" }),
        err("quota", { arrayMaxSize: "x" }),
      ]),
    ).toEqual([
      "名稱為必填",
      "身高超出允許範圍",
      "電話格式不正確",
      "性別為必填",
      "備註超出允許範圍",
      "堂數超出允許範圍",
    ]);
  });

  it("對照表沒有的 constraint 一律當作格式錯誤", () => {
    expect(build([err("name", { someBrandNewRule: "x" })])).toEqual([
      "名稱格式不正確",
    ]);
  });

  it("輸出不含英文預設片語、輸入值或 regex", () => {
    const out = build([
      err("phone", {
        matches: "phone must match /^\\d{4}$/ regular expression",
      }),
      err("height", { min: "height must not be less than 100" }),
      err("planType", {
        isEnum: "planType must be one of the following values: a, b",
      }),
    ]).join("\n");
    for (const phrase of [
      "must be",
      "should not be empty",
      "must match",
      "must not be greater than",
      "must not be less than",
      "must be shorter than",
      "must be one of",
      "should not exist",
      "regular expression",
      "^",
    ]) {
      expect(out).not.toContain(phrase);
    }
  });

  describe("固定文字", () => {
    it.each(["whitelistValidation", "nestedValidation"])(
      "%s → 包含不允許的欄位（不讀屬性名稱與原始訊息）",
      (name) => {
        const out = build([
          err("惡意欄位", { [name]: "property 惡意欄位 should not exist" }),
        ]);
        expect(out).toEqual(["包含不允許的欄位"]);
      },
    );

    it("unknownValue → 請求參數無效", () => {
      expect(
        build([err("note", { unknownValue: "an unknown value was passed" })]),
      ).toEqual(["請求參數無效"]);
    });
  });

  describe("中文訊息保留規則", () => {
    it("已知欄位原有的中文訊息會保留", () => {
      expect(
        build([err("note", { matches: "備註不可包含控制字元或隱形字元" })]),
      ).toEqual(["備註不可包含控制字元或隱形字元"]);
    });

    it("未知的中文屬性名稱不會出現在訊息中", () => {
      const out = build([
        err("惡意欄位", { isString: "惡意欄位格式錯誤" }),
        err("惡意欄位2", { matches: "惡意欄位2 must match xx" }),
        err("惡意欄位3", undefined, [err("name", { isNotEmpty: "x" })]),
      ]);
      expect(out.join("\n")).not.toContain("惡意欄位");
      expect(out).toContain("欄位格式不正確");
      expect(out).toContain("欄位：名稱為必填");
    });

    it("訊息含中文但同時含英文預設片語 → 不保留，改用模板", () => {
      expect(
        build([err("note", { matches: "備註 must be valid 內容" })]),
      ).toEqual(["備註格式不正確"]);
    });

    it.each(["constructor", "toString", "__proto__", "hasOwnProperty"])(
      "屬性名稱 %s 一律顯示為「欄位」",
      (property) => {
        expect(FIELD_LABELS.get(property)).toBeUndefined();
        expect(build([err(property, { isString: "x" })])).toEqual([
          "欄位格式不正確",
        ]);
      },
    );
  });

  describe("巢狀與陣列", () => {
    it("陣列索引轉成「第 N 筆」（index 0 → 第 1 筆）", () => {
      const out = build([
        err("trainingTimeSlot", undefined, [
          err("0", undefined, [err("start", { isNotEmpty: "x" })]),
          err("2", undefined, [err("end", { maxLength: "x" })]),
        ]),
      ]);
      expect(out).toEqual([
        "訓練時段第 1 筆：開始時間為必填",
        "訓練時段第 3 筆：結束時間超出允許範圍",
      ]);
    });

    it("超過 3 層的巢狀錯誤會被截斷", () => {
      const out = build([
        err("trainingTimeSlot", undefined, [
          err("0", undefined, [
            err("start", { isString: "x" }, [err("deeper", { isString: "x" })]),
          ]),
        ]),
      ]);
      expect(out).toEqual(["訓練時段第 1 筆：開始時間格式不正確"]);
    });

    it("全部都在第 4 層以下 → 通用訊息", () => {
      const out = build([
        err("a", undefined, [
          err("b", undefined, [
            err("c", undefined, [err("d", { isString: "x" })]),
          ]),
        ]),
      ]);
      expect(out).toEqual([GENERIC_MESSAGE]);
    });
  });

  it("最多回傳 10 則，且重複的訊息會去重", () => {
    const many = Array.from({ length: 30 }, (_, i) =>
      err(`p${i}`, { isString: "x" }),
    );
    // 未知屬性全部變成「欄位格式不正確」→ 去重後只剩 1 則
    expect(build(many)).toEqual(["欄位格式不正確"]);

    const keys = [...FIELD_LABELS.keys()];
    const distinct = keys.map((k) => err(k, { isString: "x" }));
    const out = build(distinct);
    expect(new Set(out).size).toBe(out.length);
    expect(out.length).toBeLessThanOrEqual(MAX_MESSAGES);
  });

  describe("系統 DTO", () => {
    it("任何一層（含巢狀）的 target 是系統 DTO → 通用訊息", () => {
      expect(
        build([err("code", { isString: "x" }, undefined, new SystemDto())]),
      ).toEqual([GENERIC_MESSAGE]);
      expect(
        build([
          err("outer", undefined, [
            err("code", { isString: "x" }, undefined, new SystemDto()),
          ]),
        ]),
      ).toEqual([GENERIC_MESSAGE]);
    });

    it("巨大的錯誤樹 fail closed", () => {
      const wide = Array.from({ length: 1500 }, () =>
        err("name", { isNotEmpty: "x" }),
      );
      expect(build(wide)).toEqual([GENERIC_MESSAGE]);
    });
  });
});

describe("validationExceptionFactory", () => {
  it("回應格式維持 { statusCode: 400, message: string[], error }", () => {
    const e = validationExceptionFactory(isSystem)([
      err("name", { isNotEmpty: "x" }),
    ]);
    expect(e.getStatus()).toBe(400);
    expect(e.getResponse()).toEqual({
      statusCode: 400,
      message: ["名稱為必填"],
      error: "Bad Request",
    });
  });
});
