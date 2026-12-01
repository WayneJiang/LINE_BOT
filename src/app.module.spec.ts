/* eslint-disable @typescript-eslint/no-unsafe-member-access -- jest mock 的呼叫參數為 any */
import { Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { registerSrcAlias } from "../test/src-alias";

registerSrcAlias();
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { AppModule } = require("./app.module") as {
  AppModule: typeof import("./app.module").AppModule;
};

const GOOD_CRON = "c".repeat(16);

describe("AppModule.onModuleInit 的啟動 warning", () => {
  let warn: jest.SpyInstance;
  let query: jest.Mock;
  let secretProblem: jest.Mock;
  let userSecretProblem: jest.Mock;

  const make = (env: Record<string, string | undefined>) =>
    new AppModule(
      new ConfigService(env),
      { query } as never,
      { secretProblem } as never,
      { secretProblem: userSecretProblem } as never,
    );
  const warnings = (): string[] => warn.mock.calls.map((c) => String(c[0]));

  // import app.module 時 ConfigModule 會把 .env.local 載入 process.env，
  // 而 ConfigService 找不到值時會退回 process.env，所以測試期間先移除
  let savedCron: string | undefined;
  beforeEach(() => {
    savedCron = process.env.CRON_SECRET;
    delete process.env.CRON_SECRET;
  });
  afterEach(() => {
    if (savedCron !== undefined) process.env.CRON_SECRET = savedCron;
  });

  beforeEach(() => {
    warn = jest
      .spyOn(Logger.prototype, "warn")
      .mockImplementation(() => undefined);
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    query = jest.fn((sql: string) =>
      Promise.resolve(sql === "SHOW TimeZone" ? [{ TimeZone: "Etc/UTC" }] : []),
    );
    secretProblem = jest.fn().mockReturnValue(null);
    userSecretProblem = jest.fn().mockReturnValue(null);
  });
  afterEach(() => jest.restoreAllMocks());

  it("設定都正常時，不出現 CRON / 時區 / ADMIN 相關 warning", async () => {
    await make({ CRON_SECRET: GOOD_CRON }).onModuleInit();
    const joined = warnings().join("\n");
    expect(joined).not.toContain("CRON_SECRET");
    expect(joined).not.toContain("timezone");
    expect(joined).not.toContain("ADMIN_TOKEN_SECRET");
  });

  it("CRON_SECRET 缺少 → 只警告類別，不含值", async () => {
    await make({}).onModuleInit();
    expect(warnings()).toContain("WARNING: CRON_SECRET missing");
  });

  it.each([
    ["短於 16 bytes", "c".repeat(15)],
    ["前後有空白", GOOD_CRON + " "],
  ])("CRON_SECRET %s → invalid，且不輸出值", async (_n, value) => {
    await make({ CRON_SECRET: value }).onModuleInit();
    expect(warnings()).toContain("WARNING: CRON_SECRET invalid");
    expect(warnings().join("\n")).not.toContain(value.trim());
  });

  it("剛好 16 bytes 不警告", async () => {
    await make({ CRON_SECRET: GOOD_CRON }).onModuleInit();
    expect(warnings().join("\n")).not.toContain("CRON_SECRET");
  });

  it("ADMIN_TOKEN_SECRET 有問題時只輸出類別", async () => {
    secretProblem.mockReturnValue("too short");
    await make({ CRON_SECRET: GOOD_CRON }).onModuleInit();
    expect(warnings()).toContain("WARNING: ADMIN_TOKEN_SECRET too short");
  });

  it("USER_SESSION_SECRET 有問題時只輸出類別", async () => {
    userSecretProblem.mockReturnValue("duplicate");
    await make({ CRON_SECRET: GOOD_CRON }).onModuleInit();
    expect(warnings()).toContain("WARNING: user-session secret: duplicate");
  });

  it("USER_SESSION_SECRET 正常時不警告", async () => {
    await make({ CRON_SECRET: GOOD_CRON }).onModuleInit();
    expect(warnings().join("\n")).not.toContain("user-session secret");
  });

  it.each([
    ["缺少", {}, "missing"],
    ["不是 https", { WEB_APP_URL: "http://web.test" }, "invalid"],
    ["含 path", { WEB_APP_URL: "https://web.test/app" }, "invalid"],
    ["含結尾斜線", { WEB_APP_URL: "https://web.test/" }, "invalid"],
  ])("WEB_APP_URL %s → 警告類別並退回預設網址", async (_n, env, problem) => {
    const saved = process.env.WEB_APP_URL;
    delete process.env.WEB_APP_URL;
    try {
      await make({ CRON_SECRET: GOOD_CRON, ...env }).onModuleInit();
      expect(warnings()).toContain(
        `WARNING: WEB_APP_URL ${problem}, using default`,
      );
    } finally {
      if (saved !== undefined) process.env.WEB_APP_URL = saved;
    }
  });

  it("WEB_APP_URL 合格時不警告", async () => {
    await make({
      CRON_SECRET: GOOD_CRON,
      WEB_APP_URL: "https://web.test",
    }).onModuleInit();
    expect(warnings().join("\n")).not.toContain("WEB_APP_URL");
  });

  it("DB 時區不是 UTC → warning", async () => {
    query.mockImplementation((sql: string) =>
      Promise.resolve(
        sql === "SHOW TimeZone" ? [{ TimeZone: "Asia/Taipei" }] : [],
      ),
    );
    await make({ CRON_SECRET: GOOD_CRON }).onModuleInit();
    expect(warnings()).toContain("WARNING: DB session timezone is not UTC");
  });

  it.each(["UTC", "GMT", "Etc/UTC", "Etc/GMT"])(
    "DB 時區 %s 視為 UTC，不警告",
    async (tz) => {
      query.mockImplementation((sql: string) =>
        Promise.resolve(sql === "SHOW TimeZone" ? [{ TimeZone: tz }] : []),
      );
      await make({ CRON_SECRET: GOOD_CRON }).onModuleInit();
      expect(warnings().join("\n")).not.toContain("DB session timezone");
    },
  );

  it("SHOW TimeZone 失敗 → 只警告無法檢查", async () => {
    query.mockImplementation((sql: string) =>
      sql === "SHOW TimeZone"
        ? Promise.reject(new Error("secret-detail"))
        : Promise.resolve([]),
    );
    await make({ CRON_SECRET: GOOD_CRON }).onModuleInit();
    expect(warnings()).toContain(
      "WARNING: could not check DB session timezone",
    );
    expect(warnings().join("\n")).not.toContain("secret-detail");
  });

  it("Intl 時區不是 UTC（即使 offset 為 0）→ Node 時區 warning", async () => {
    jest.spyOn(Intl, "DateTimeFormat").mockReturnValue({
      resolvedOptions: () => ({ timeZone: "Europe/London" }),
    } as unknown as Intl.DateTimeFormat);
    await make({ CRON_SECRET: GOOD_CRON }).onModuleInit();
    expect(warnings().join("\n")).toContain("Node timezone is not UTC");
  });

  it("Date offset 不為 0 → Node 時區 warning", async () => {
    jest.spyOn(Date.prototype, "getTimezoneOffset").mockReturnValue(-480);
    await make({ CRON_SECRET: GOOD_CRON }).onModuleInit();
    expect(warnings().join("\n")).toContain("Node timezone is not UTC");
  });
});
