import { QueryFailedError } from "typeorm";
import { dbErrorInfo, isLockBusy, isLockTimeout } from "./db-error";

describe("dbErrorInfo", () => {
  it("只取出 code 與 constraint", () => {
    const err = {
      code: "23505",
      constraint: "UQ_VenueRental_coach_range_active",
      message: "duplicate key value violates ...",
      detail: "Key (x)=(secret) already exists",
      query: "INSERT ...",
      parameters: ["U1234"],
    };
    expect(dbErrorInfo(err)).toEqual({
      code: "23505",
      constraint: "UQ_VenueRental_coach_range_active",
    });
  });

  it("可讀取 driverError 內的欄位", () => {
    expect(
      dbErrorInfo({ driverError: { code: "55P03", constraint: "c_1" } }),
    ).toEqual({ code: "55P03", constraint: "c_1" });
  });

  it("格式不符的值會被忽略", () => {
    expect(
      dbErrorInfo({ code: "23 505; DROP", constraint: "a".repeat(64) }),
    ).toEqual({});
    expect(dbErrorInfo({ code: 23505, constraint: "x\ny" })).toEqual({});
  });

  it("非物件輸入回傳空物件", () => {
    expect(dbErrorInfo(null)).toEqual({});
    expect(dbErrorInfo(undefined)).toEqual({});
    expect(dbErrorInfo("boom")).toEqual({});
  });

  it("isLockTimeout 能辨識 55P03", () => {
    expect(isLockTimeout({ code: "55P03" })).toBe(true);
    expect(isLockTimeout({ driverError: { code: "55P03" } })).toBe(true);
    expect(isLockTimeout({ code: "23505" })).toBe(false);
    expect(isLockTimeout(null)).toBe(false);
  });

  it("driverError 的備援只在頂層欄位缺少或不合格時使用", () => {
    expect(
      dbErrorInfo({ code: "23505", driverError: { code: "55P03" } }),
    ).toEqual({ code: "23505" });
    expect(
      dbErrorInfo({ code: "bad code", driverError: { code: "55P03" } }),
    ).toEqual({ code: "55P03" });
  });

  it("沒有可用欄位時不會有值為 undefined 的 key", () => {
    const info = dbErrorInfo({ code: 1, driverError: {} });
    expect(info).toEqual({});
    expect(Object.keys(info)).toEqual([]);
    expect(Object.keys(dbErrorInfo({ code: "23505" }))).toEqual(["code"]);
  });
});

describe("isLockBusy", () => {
  it("55P03 與 40P01 視為忙碌", () => {
    expect(isLockBusy({ code: "55P03" })).toBe(true);
    expect(isLockBusy({ code: "40P01" })).toBe(true);
    expect(isLockBusy({ driverError: { code: "40P01" } })).toBe(true);
  });
  it("認得 TypeORM QueryFailedError 把 code 放在 driverError.code 的情況", () => {
    const driverError = Object.assign(new Error("deadlock"), { code: "40P01" });
    const err = new QueryFailedError("SELECT 1", [], driverError);
    expect(isLockBusy(err)).toBe(true);
    const timeout = new QueryFailedError(
      "SELECT 1",
      [],
      Object.assign(new Error("t"), { code: "55P03" }),
    );
    expect(isLockBusy(timeout)).toBe(true);
  });
  it("其他錯誤與非物件不是", () => {
    expect(isLockBusy({ code: "23505" })).toBe(false);
    expect(isLockBusy(null)).toBe(false);
    expect(isLockBusy(new Error("x"))).toBe(false);
  });
});
