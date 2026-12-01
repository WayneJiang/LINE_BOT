import {
  ExecutionContext,
  ForbiddenException,
  InternalServerErrorException,
  Logger,
  UnauthorizedException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { createHmac } from "crypto";
import { Repository } from "typeorm";
import { Coach } from "../entities/coach.entity";
import { CoachType } from "../enums/enum-constant";
import {
  ADMIN_TOKEN_TTL_SECONDS,
  AdminTokenService,
  socialIdHash,
} from "../services/admin-token.service";
import { AdminGuard, AdminRequest } from "./admin.guard";

const SECRET = "s".repeat(40);

const ctx = (req: Partial<AdminRequest>): ExecutionContext =>
  ({
    switchToHttp: () => ({ getRequest: () => req }),
  }) as unknown as ExecutionContext;

const nowSec = () => Math.floor(Date.now() / 1000);

const forge = (payload: Record<string, unknown>, secret = SECRET): string => {
  const b64 = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = createHmac("sha256", secret)
    .update(`v1.${b64}`)
    .digest("base64url");
  return `v1.${b64}.${sig}`;
};

describe("AdminGuard", () => {
  let findOne: jest.Mock;
  let tokens: AdminTokenService;
  let guard: AdminGuard;
  const founder = {
    id: 3,
    socialId: "U-test-founder",
    name: "F",
    coachType: CoachType.Founder,
  };

  const build = (secret: string | null = SECRET) => {
    findOne = jest.fn().mockResolvedValue(founder);
    const repo = { findOne } as unknown as Repository<Coach>;
    tokens = new AdminTokenService(
      new ConfigService({ ADMIN_TOKEN_SECRET: secret ?? undefined }),
      repo,
    );
    guard = new AdminGuard(tokens, repo);
  };
  const validToken = () => tokens.sign(founder).token;
  const withAuth = (authorization?: string) =>
    ({
      headers: authorization === undefined ? {} : { authorization },
    }) as Partial<AdminRequest>;

  beforeEach(() => {
    build();
    jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  describe("401", () => {
    const base = () => ({
      aud: "admin",
      sub: 3,
      sh: socialIdHash("U-test-founder"),
      iat: nowSec(),
      exp: nowSec() + 100,
    });

    it.each([
      ["沒有 header", () => undefined],
      ["使用 Basic", () => "Basic abc"],
      ["長度 513", () => "Bearer " + "a".repeat(513 - 7)],
      ["只有兩段", () => "Bearer v1.abc"],
      ["版本為 v2", () => "Bearer " + validToken().replace(/^v1/, "v2")],
      ["含非法字元", () => "Bearer v1.ab$c.def"],
      ["簽章長度不同", () => "Bearer " + validToken().slice(0, -4)],
      [
        "簽章錯誤",
        () => {
          const t = validToken();
          return "Bearer " + t.slice(0, -2) + (t.endsWith("A") ? "BB" : "AA");
        },
      ],
      [
        "已過期",
        () =>
          "Bearer " +
          forge({ ...base(), iat: nowSec() - 200, exp: nowSec() - 100 }),
      ],
      [
        "iat 在 61 秒之後",
        () =>
          "Bearer " +
          forge({ ...base(), iat: nowSec() + 61, exp: nowSec() + 200 }),
      ],
      ["aud 錯誤", () => "Bearer " + forge({ ...base(), aud: "x" })],
      ...[1e20, 1.5, "1", Number.MAX_SAFE_INTEGER + 2].flatMap((v) => [
        [`sub 為 ${String(v)}`, () => "Bearer " + forge({ ...base(), sub: v })],
        [`iat 為 ${String(v)}`, () => "Bearer " + forge({ ...base(), iat: v })],
        [`exp 為 ${String(v)}`, () => "Bearer " + forge({ ...base(), exp: v })],
      ]),
      ["sub <= 0", () => "Bearer " + forge({ ...base(), sub: 0 })],
      [
        "TTL 異常",
        () =>
          "Bearer " +
          forge({
            ...base(),
            exp: base().iat + ADMIN_TOKEN_TTL_SECONDS + 10,
          }),
      ],
    ] as [string, () => string | undefined][])("%s", async (_n, make) => {
      await expect(
        guard.canActivate(ctx(withAuth(make()))),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });
  });

  describe("403", () => {
    it("Coach 已軟刪除（查不到）", async () => {
      findOne.mockResolvedValueOnce(null);
      const t = validToken();
      await expect(
        guard.canActivate(ctx(withAuth(`Bearer ${t}`))),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it("已改為 Team", async () => {
      const t = validToken();
      findOne.mockResolvedValueOnce({ ...founder, coachType: CoachType.Team });
      await expect(
        guard.canActivate(ctx(withAuth(`Bearer ${t}`))),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it("socialId 已變更", async () => {
      const t = validToken();
      findOne.mockResolvedValueOnce({ ...founder, socialId: "U-other" });
      await expect(
        guard.canActivate(ctx(withAuth(`Bearer ${t}`))),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  it("通過時設定 req.admin", async () => {
    const req = withAuth(`Bearer ${validToken()}`);
    await expect(guard.canActivate(ctx(req))).resolves.toBe(true);
    expect(req.admin).toEqual({ coachId: 3 });
    expect(findOne).toHaveBeenCalledWith({ where: { id: 3 } });
  });

  it.each([null, "short", "x ".repeat(30)])(
    "secret 不合格（%p）→ 500，且不查 DB",
    async (secret) => {
      build(secret);
      await expect(
        guard.canActivate(ctx(withAuth("Bearer v1.a.b"))),
      ).rejects.toBeInstanceOf(InternalServerErrorException);
      expect(findOne).not.toHaveBeenCalled();
    },
  );

  it("log 中沒有 token", async () => {
    const error = jest.spyOn(Logger.prototype, "error");
    const warn = jest.spyOn(Logger.prototype, "warn");
    const token = validToken();
    build(null);
    await guard.canActivate(ctx(withAuth(`Bearer ${token}`))).catch(() => 0);
    for (const call of [...error.mock.calls, ...warn.mock.calls]) {
      expect(JSON.stringify(call)).not.toContain(token);
    }
  });

  describe("補充案例", () => {
    it("Founder 的 socialId 為空字串 → 403", async () => {
      const t = validToken();
      findOne.mockResolvedValueOnce({ ...founder, socialId: "" });
      await expect(
        guard.canActivate(ctx(withAuth(`Bearer ${t}`))),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it.each([
      ["小寫 bearer", () => `bearer ${validToken()}`],
      ["只有 Bearer 加空白", () => "Bearer "],
      ["Bearer 後面有兩個空白", () => `Bearer  ${validToken()}`],
    ])("%s → 401", async (_n, make) => {
      await expect(
        guard.canActivate(ctx(withAuth(make()))),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it("過期的 token → 401", async () => {
      await expect(
        guard.canActivate(ctx(withAuth(`Bearer ${forgeExpired()}`))),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it("authorization 為陣列 → 401", async () => {
      const req = {
        headers: { authorization: [`Bearer ${validToken()}`] },
      } as unknown as Partial<AdminRequest>;
      await expect(guard.canActivate(ctx(req))).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
    });
  });
});

function forgeExpired(): string {
  const iat = Math.floor(Date.now() / 1000) - 200;
  const b64 = Buffer.from(
    JSON.stringify({
      aud: "admin",
      sub: 3,
      sh: socialIdHash("U-test-founder"),
      iat,
      exp: iat + 100,
    }),
  ).toString("base64url");
  const sig = createHmac("sha256", SECRET)
    .update(`v1.${b64}`)
    .digest("base64url");
  return `v1.${b64}.${sig}`;
}
