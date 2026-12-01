import {
  ArgumentsHost,
  ForbiddenException,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import { AllExceptionsFilter } from "./all-exceptions.filter";

/** body-parser / http-errors 丟出的錯誤特徵 */
const httpError = (status: number, type = "entity.parse.failed") =>
  Object.assign(new Error("raw message with secret"), {
    status,
    statusCode: status,
    expose: true,
    type,
  });

interface FakeRes {
  headersSent: boolean;
  writableEnded: boolean;
  status: jest.Mock;
  json: jest.Mock;
  end: jest.Mock;
}

function setup(
  over: { res?: Partial<FakeRes>; req?: Record<string, unknown> } = {},
) {
  const res: FakeRes = {
    headersSent: false,
    writableEnded: false,
    status: jest.fn(),
    json: jest.fn(),
    end: jest.fn(),
    ...over.res,
  };
  res.status.mockReturnValue(res);
  const req = {
    method: "GET",
    url: "/trainees?socialId=Uleak",
    route: { path: "/trainees/:id" },
    ...over.req,
  };
  const host = {
    switchToHttp: () => ({ getResponse: () => res, getRequest: () => req }),
  } as unknown as ArgumentsHost;
  return { res, host };
}

describe("AllExceptionsFilter", () => {
  let errorLog: jest.SpyInstance;
  const filter = new AllExceptionsFilter();
  beforeEach(() => {
    errorLog = jest
      .spyOn(Logger.prototype, "error")
      .mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());
  const logLine = (): string => (errorLog.mock.calls as string[][])[0][0];

  it("HttpException 維持原本的狀態與內容", () => {
    const { res, host } = setup();
    filter.catch(new NotFoundException("nope"), host);
    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 404, message: "nope" }),
    );
    const { res: res2, host: host2 } = setup();
    filter.catch(new ForbiddenException("x"), host2);
    expect(res2.status).toHaveBeenCalledWith(403);
  });

  it.each([
    [400, "entity.parse.failed", "Bad Request"],
    [413, "entity.too.large", "Payload Too Large"],
    [415, "encoding.unsupported", "Unsupported Media Type"],
  ])(
    "Express／body-parser 的 http-error %s → 原狀態碼、固定訊息",
    (status, type, message) => {
      const { res, host } = setup();
      filter.catch(httpError(status, type), host);
      expect(res.status).toHaveBeenCalledWith(status);
      expect(res.json).toHaveBeenCalledWith({ statusCode: status, message });
      expect(errorLog).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      "@line/bot-sdk HTTPFetchError（有 status，沒有 expose／type）",
      Object.assign(new Error("upstream"), {
        name: "HTTPFetchError",
        status: 400,
        statusText: "Bad Request",
      }),
    ],
    [
      "@vercel/blob 類（有 status，沒有 expose）",
      Object.assign(new Error("blob"), { name: "BlobError", status: 403 }),
    ],
    [
      "expose 為 true 但沒有 type",
      { status: 400, statusCode: 400, expose: true },
    ],
    [
      "type 存在但 expose 不是 true",
      { status: 400, statusCode: 400, expose: false, type: "x" },
    ],
    [
      "status 與 statusCode 不一致",
      { status: 400, statusCode: 500, expose: true, type: "x" },
    ],
    ["5xx 的 http-error", httpError(503, "x")],
    ["只有 statusCode（沒有 status）", { statusCode: 404 }],
  ])("%s → 500 並記錄類別 log", (_n, error) => {
    const { res, host } = setup();
    filter.catch(error, host);
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({
      statusCode: 500,
      message: "Internal server error",
    });
    expect(errorLog).toHaveBeenCalledTimes(1);
  });

  it("log 含 method 與路由樣板，不含 req.url、查詢字串與 message", () => {
    const { host } = setup();
    filter.catch(
      Object.assign(new Error("secret-detail"), { name: "QueryFailedError" }),
      host,
    );
    const line = logLine();
    expect(line).toContain("QueryFailedError");
    expect(line).toContain('"method":"GET"');
    expect(line).toContain('"route":"/trainees/:id"');
    expect(line).not.toContain("socialId");
    expect(line).not.toContain("Uleak");
    expect(line).not.toContain("secret-detail");
  });

  it("沒有路由（例如 middleware 階段的例外）或路由樣板可疑時，不輸出 route", () => {
    const { host } = setup({ req: { route: undefined } });
    filter.catch(new Error("x"), host);
    expect(logLine()).not.toContain('"route"');
    errorLog.mockClear();
    const { host: host2 } = setup({
      req: { route: { path: "/a b\nforged log line" } },
    });
    filter.catch(new Error("x"), host2);
    expect(logLine()).not.toContain("forged");
  });

  it("name 不安全時記為 UnknownError", () => {
    const { host } = setup();
    filter.catch(Object.assign(new Error("x"), { name: "bad\nname" }), host);
    expect(logLine()).toContain("UnknownError");
  });

  describe("回應已經開始（headersSent）", () => {
    it("尚未結束 → 呼叫 response.end()，不再寫入 status／json", () => {
      const { res, host } = setup({ res: { headersSent: true } });
      filter.catch(new Error("x"), host);
      expect(res.end).toHaveBeenCalledTimes(1);
      expect(res.status).not.toHaveBeenCalled();
      expect(res.json).not.toHaveBeenCalled();
    });

    it("非 HttpException 且非用戶端錯誤 → 仍寫脫敏 unhandled log（附 headersSent: true），再結束連線", () => {
      const { res, host } = setup({ res: { headersSent: true } });
      filter.catch(
        Object.assign(new Error("secret-detail"), { name: "QueryFailedError" }),
        host,
      );
      expect(errorLog).toHaveBeenCalledTimes(1);
      const line = logLine();
      expect(line).toContain("unhandled");
      expect(line).toContain("QueryFailedError");
      expect(line).toContain('"headersSent":true');
      expect(line).not.toContain("secret-detail");
      expect(line).not.toContain("Uleak");
      expect(res.end).toHaveBeenCalledTimes(1);
    });

    it("HttpException 或用戶端錯誤 → 不寫 log，只結束連線", () => {
      const a = setup({ res: { headersSent: true } });
      filter.catch(new NotFoundException("nope"), a.host);
      const b = setup({ res: { headersSent: true } });
      filter.catch(httpError(400), b.host);
      expect(errorLog).not.toHaveBeenCalled();
      expect(a.res.end).toHaveBeenCalledTimes(1);
      expect(b.res.end).toHaveBeenCalledTimes(1);
    });

    it("已經結束 → 什麼都不做", () => {
      const { res, host } = setup({
        res: { headersSent: true, writableEnded: true },
      });
      filter.catch(new Error("x"), host);
      expect(res.end).not.toHaveBeenCalled();
      expect(res.status).not.toHaveBeenCalled();
    });
  });
});
