import {
  ExecutionContext,
  InternalServerErrorException,
  Logger,
  UnauthorizedException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { CronGuard } from "./cron.guard";

const SECRET = "c".repeat(24);

const ctx = (authorization?: string): ExecutionContext =>
  ({
    switchToHttp: () => ({
      getRequest: () => ({
        headers: authorization === undefined ? {} : { authorization },
      }),
    }),
  }) as unknown as ExecutionContext;

const make = (secret: string | null = SECRET) =>
  new CronGuard(new ConfigService({ CRON_SECRET: secret ?? undefined }));

describe("CronGuard", () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it("正確的 Bearer 通過", () => {
    expect(make().canActivate(ctx(`Bearer ${SECRET}`))).toBe(true);
  });

  it.each([
    ["缺少 header", undefined],
    ["錯誤的值", "Bearer wrong-secret-value-0000"],
    ["長度不同", "Bearer x"],
    ["尾端多一個空白", `Bearer ${SECRET} `],
    ["沒有 Bearer 前綴", SECRET],
    ["空字串", ""],
  ])("%s → 401 且不 throw 其他例外", (_n, header) => {
    expect(() => make().canActivate(ctx(header))).toThrow(
      UnauthorizedException,
    );
  });

  it.each([null, "", "short-secret", ` ${SECRET}`, `${SECRET} `])(
    "secret 不合格（%p）→ 500",
    (secret) => {
      expect(() => make(secret).canActivate(ctx(`Bearer ${SECRET}`))).toThrow(
        InternalServerErrorException,
      );
    },
  );

  it("secret 剛好 16 bytes 可用，15 bytes 回 500", () => {
    const ok = "k".repeat(16);
    expect(make(ok).canActivate(ctx(`Bearer ${ok}`))).toBe(true);
    const short = "k".repeat(15);
    expect(() => make(short).canActivate(ctx(`Bearer ${short}`))).toThrow(
      InternalServerErrorException,
    );
  });

  it("以多位元組字元計算 bytes 長度", () => {
    // 6 個中文字 = 18 bytes（>= 16），但只有 6 個字元
    const secret = "密鑰密鑰密鑰";
    expect(make(secret).canActivate(ctx(`Bearer ${secret}`))).toBe(true);
  });

  it.each(["\n", "\t", " "])("secret 前後有空白字元（%j）→ 500", (ws) => {
    expect(() =>
      make(`${SECRET}${ws}`).canActivate(ctx(`Bearer ${SECRET}${ws}`)),
    ).toThrow(InternalServerErrorException);
  });

  it("header 為 Bearer 加 secret 前面多一個空白 → 401", () => {
    expect(() => make().canActivate(ctx(`Bearer  ${SECRET}`))).toThrow(
      UnauthorizedException,
    );
  });
});
