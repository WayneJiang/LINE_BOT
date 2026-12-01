import { httpErrorInfo, isReplyTokenRejected } from "./http-error";

describe("httpErrorInfo（白名單）", () => {
  it("只取 status", () => {
    const err = {
      status: 429,
      statusText: "Too Many Requests",
      body: "secret-body",
      headers: { a: "b" },
      message: "msg",
    };
    expect(httpErrorInfo(err)).toEqual({ status: 429 });
  });

  it("沒有 status 時取 statusCode", () => {
    expect(httpErrorInfo({ statusCode: 503 })).toEqual({ status: 503 });
  });

  it("status 有效時優先於 statusCode；status 無效時 fallback 到 statusCode", () => {
    expect(httpErrorInfo({ status: 429, statusCode: 500 })).toEqual({
      status: 429,
    });
    expect(httpErrorInfo({ status: 0, statusCode: 503 })).toEqual({
      status: 503,
    });
    expect(httpErrorInfo({ status: "x", statusCode: 404 })).toEqual({
      status: 404,
    });
    expect(httpErrorInfo({ status: 99, statusCode: 600 })).toEqual({});
  });

  it.each([100, 599])("邊界值 %p 有效", (status) => {
    expect(httpErrorInfo({ status })).toEqual({ status });
    expect(httpErrorInfo({ statusCode: status })).toEqual({ status });
  });

  it.each([0, -1, Infinity, -Infinity, 99, 600])(
    "邊界外的值 %p → 空物件",
    (status) => {
      expect(httpErrorInfo({ status })).toEqual({});
      expect(httpErrorInfo({ statusCode: status })).toEqual({});
    },
  );

  it.each([99, 600, 400.5, "400", NaN, null, undefined])(
    "status 不是 100–599 的整數（%p）→ 空物件",
    (status) => {
      expect(httpErrorInfo({ status })).toEqual({});
    },
  );

  it.each([null, undefined, "x", 42])("非物件（%p）→ 空物件", (v) => {
    expect(httpErrorInfo(v)).toEqual({});
  });
});

describe("isReplyTokenRejected", () => {
  const err = (status: unknown, body: unknown) => ({ status, body });

  it("400 且 message 為 Invalid reply token → true", () => {
    expect(
      isReplyTokenRejected(err(400, '{"message":"Invalid reply token"}')),
    ).toBe(true);
  });

  it("不分大小寫", () => {
    expect(
      isReplyTokenRejected(err(400, '{"message":"invalid REPLY token."}')),
    ).toBe(true);
  });

  it.each([
    ["status 500", err(500, '{"message":"Invalid reply token"}')],
    ["400 但 message 不同", err(400, '{"message":"Bad request"}')],
    ["body 不是 JSON", err(400, "not json")],
    ["body 不是字串", err(400, { message: "Invalid reply token" })],
    ["body 為 null 的 JSON", err(400, "null")],
    ["message 不是字串", err(400, '{"message":1}')],
    ["沒有 body", { status: 400 }],
  ])("%s → false", (_name, value) => {
    expect(isReplyTokenRejected(value)).toBe(false);
  });

  it.each([null, undefined, "x"])("非物件（%p）→ false", (v) => {
    expect(isReplyTokenRejected(v)).toBe(false);
  });
});
