import { ConfigService } from "@nestjs/config";
import { DEFAULT_WEB_APP_URL, readWebAppUrl } from "./web-app-url.config";

const read = (value: string | undefined) =>
  readWebAppUrl(
    new ConfigService(
      value === undefined ? {} : { WEB_APP_URL: value },
    ) as never,
  );

describe("readWebAppUrl（T15）", () => {
  const saved = process.env.WEB_APP_URL;
  beforeEach(() => {
    delete process.env.WEB_APP_URL;
  });
  afterEach(() => {
    if (saved !== undefined) process.env.WEB_APP_URL = saved;
  });

  it("合格的 https 純 origin 原樣回傳，沒有 problem", () => {
    expect(read("https://web.example.test")).toEqual({
      url: "https://web.example.test",
    });
    expect(read("https://web.example.test:8443")).toEqual({
      url: "https://web.example.test:8443",
    });
  });

  it("缺少 → 退回預設網址並回報 missing", () => {
    expect(read(undefined)).toEqual({
      url: DEFAULT_WEB_APP_URL,
      problem: "missing",
    });
    expect(read("")).toEqual({ url: DEFAULT_WEB_APP_URL, problem: "missing" });
  });

  it.each([
    ["http", "http://web.example.test"],
    ["含結尾斜線", "https://web.example.test/"],
    ["含 path", "https://web.example.test/app"],
    ["含 query", "https://web.example.test?x=1"],
    ["含 hash", "https://web.example.test#x"],
    ["含帳密", "https://user:pw@web.example.test"],
    ["前後有空白", " https://web.example.test"],
    ["不是網址", "not a url"],
    ["javascript:", "javascript:alert(1)"],
  ])("%s → fail closed，退回預設網址並回報 invalid", (_n, value) => {
    expect(read(value)).toEqual({
      url: DEFAULT_WEB_APP_URL,
      problem: "invalid",
    });
  });

  it("預設網址本身是 https 的純 origin", () => {
    expect(new URL(DEFAULT_WEB_APP_URL).origin).toBe(DEFAULT_WEB_APP_URL);
    expect(DEFAULT_WEB_APP_URL.startsWith("https://")).toBe(true);
  });
});
