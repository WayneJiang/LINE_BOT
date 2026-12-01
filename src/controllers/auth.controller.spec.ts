import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  InternalServerErrorException,
  UnauthorizedException,
} from "@nestjs/common";
import { HEADERS_METADATA, HTTP_CODE_METADATA } from "@nestjs/common/constants";
import { AUTH_POLICY_KEY } from "../auth/auth-policy.decorator";
import type { Principal } from "../auth/principal";
import { CoachType } from "../enums/enum-constant";
import { LineLoginDto } from "../dto/line-login.dto";
import type { AdminTokenService } from "../services/admin-token.service";
import type { LineLoginService } from "../services/line-login.service";
import type { PrincipalService } from "../services/principal.service";
import { TraineeLineNameService } from "../services/trainee-line-name.service";
import type { UserSessionService } from "../services/user-session.service";
import { AuthController } from "./auth.controller";

const USER = "U" + "a".repeat(32);
const SESSION = { token: "v1.p.s", expiresAt: "2026-12-03T04:00:00.000Z" };
const ADMIN = {
  token: "v1.x.y",
  expiresAt: "2026-12-03T04:00:00.000Z",
  coachId: 2,
  name: "T",
};

const FOUNDER: Principal = {
  role: "founder",
  coachId: 2,
  coachType: CoachType.Founder,
  name: "T",
};

describe("AuthController（AU1）", () => {
  const dto: LineLoginDto = {
    code: "abc",
    redirectUri: "https://example.test/line-callback",
    nonce: "A".repeat(43),
  };
  let exchange: jest.Mock;
  let issueForSocialId: jest.Mock;
  let readSecret: jest.Mock;
  let sign: jest.Mock;
  let resolve: jest.Mock;
  let refresh: jest.Mock;
  let controller: AuthController;

  const resolveTo = (principal: Principal) =>
    resolve.mockResolvedValue({ kind: "ok", principal });

  beforeEach(() => {
    exchange = jest
      .fn()
      .mockResolvedValue({ userId: USER, displayName: "Line 名稱" });
    issueForSocialId = jest.fn().mockResolvedValue(ADMIN);
    readSecret = jest.fn().mockReturnValue("s".repeat(40));
    sign = jest.fn().mockReturnValue(SESSION);
    resolve = jest.fn();
    refresh = jest.fn().mockResolvedValue(undefined);
    resolveTo(FOUNDER);
    controller = new AuthController(
      { exchange } as unknown as LineLoginService,
      { issueForSocialId } as unknown as AdminTokenService,
      { readSecret, sign } as unknown as UserSessionService,
      { resolve } as unknown as PrincipalService,
      { refresh } as unknown as TraineeLineNameService,
    );
  });

  const handler = () =>
    Object.getOwnPropertyDescriptor(AuthController.prototype, "lineLogin")
      ?.value as object;

  it("標記為 public；快取標頭由全域 middleware 設定，不再有 @Header", () => {
    expect(Reflect.getMetadata(AUTH_POLICY_KEY, handler())).toEqual({
      kind: "public",
    });
    expect(Reflect.getMetadata(HEADERS_METADATA, handler())).toBeUndefined();
  });

  it("lineLogin 以 @HttpCode(200) 回應", () => {
    expect(Reflect.getMetadata(HTTP_CODE_METADATA, handler())).toBe(200);
  });

  describe("處理順序", () => {
    it("secret 不合格 → 500，且不呼叫 LINE、不解析身分", async () => {
      readSecret.mockReturnValue(null);
      await expect(controller.lineLogin(dto)).rejects.toBeInstanceOf(
        InternalServerErrorException,
      );
      expect(exchange).not.toHaveBeenCalled();
      expect(resolve).not.toHaveBeenCalled();
      expect(issueForSocialId).not.toHaveBeenCalled();
    });

    it("exchange 失敗時不解析身分、不簽發", async () => {
      exchange.mockRejectedValueOnce(new UnauthorizedException());
      await expect(controller.lineLogin(dto)).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
      expect(resolve).not.toHaveBeenCalled();
      expect(sign).not.toHaveBeenCalled();
      expect(issueForSocialId).not.toHaveBeenCalled();
    });

    it("把 dto 原樣交給 exchange", async () => {
      await controller.lineLogin(dto);
      expect(exchange).toHaveBeenCalledWith(dto);
      expect(resolve).toHaveBeenCalledWith(USER);
      expect(sign).toHaveBeenCalledWith(USER);
    });

    it.each([
      new BadRequestException(),
      new UnauthorizedException(),
      new BadGatewayException(),
    ])("exchange 的例外會原樣往外拋 %p", async (err) => {
      exchange.mockRejectedValueOnce(err);
      await expect(controller.lineLogin(dto)).rejects.toBe(err);
    });
  });

  describe("多筆命中與已停用：不簽發任何 token", () => {
    it("多筆命中 → 409，session 與 admin 都不簽發", async () => {
      resolve.mockResolvedValue({ kind: "conflict" });
      await expect(controller.lineLogin(dto)).rejects.toBeInstanceOf(
        ConflictException,
      );
      expect(sign).not.toHaveBeenCalled();
      expect(issueForSocialId).not.toHaveBeenCalled();
    });

    it("已停用 → 403，session 與 admin 都不簽發", async () => {
      resolve.mockResolvedValue({ kind: "disabled" });
      await expect(controller.lineLogin(dto)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(sign).not.toHaveBeenCalled();
      expect(issueForSocialId).not.toHaveBeenCalled();
    });

    it("解析結果不是 ok → 401", async () => {
      resolve.mockResolvedValue({ kind: "invalid" });
      await expect(controller.lineLogin(dto)).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
      expect(sign).not.toHaveBeenCalled();
    });
  });

  describe("回應", () => {
    it("Founder 的回應含 session、me、admin，不含 userId（第 3 階段，Q11）", async () => {
      await expect(controller.lineLogin(dto)).resolves.toEqual({
        session: SESSION,
        me: {
          role: "founder",
          coachId: 2,
          coachType: CoachType.Founder,
          name: "T",
        },
        admin: ADMIN,
      });
      expect(issueForSocialId).toHaveBeenCalledWith(USER);
    });

    it.each<[string, Principal]>([
      [
        "coach",
        { role: "coach", coachId: 3, coachType: CoachType.Team, name: "C" },
      ],
      ["trainee", { role: "trainee", traineeId: 9, name: "S" }],
      ["pending", { role: "pending" }],
    ])("%s 沒有 admin，也不會呼叫 issueForSocialId", async (_n, principal) => {
      resolveTo(principal);
      const res = await controller.lineLogin(dto);
      expect(res).not.toHaveProperty("admin");
      expect(res).not.toHaveProperty("freelanceCoach");
      expect(res).not.toHaveProperty("userId");
      expect(res.session).toEqual(SESSION);
      expect(res.me.role).toBe(principal.role);
      expect(issueForSocialId).not.toHaveBeenCalled();
    });

    it("Founder 但 admin token 簽不出來：沒有 admin 欄位，其餘照舊", async () => {
      issueForSocialId.mockResolvedValue(null);
      const res = await controller.lineLogin(dto);
      expect(res).not.toHaveProperty("admin");
      expect(res.session).toEqual(SESSION);
    });

    it("自由教練：只靠 me.role 辨識，沒有 freelanceCoach／userId 欄位，也沒有 admin", async () => {
      resolveTo({ role: "freelanceCoach", name: "F" });
      const res = await controller.lineLogin(dto);
      expect(res).not.toHaveProperty("freelanceCoach");
      expect(res).not.toHaveProperty("userId");
      expect(res.me).toEqual({ role: "freelanceCoach", name: "F" });
      expect(res).not.toHaveProperty("admin");
    });

    it("回應不含 socialId 欄位", async () => {
      const res = await controller.lineLogin(dto);
      expect(JSON.stringify(res)).not.toContain("socialId");
    });

    it.each<[string, Principal, string[]]>([
      [
        "founder",
        {
          role: "founder",
          coachId: 1,
          coachType: CoachType.Founder,
          name: "T",
        },
        ["admin", "me", "session"],
      ],
      [
        "coach",
        { role: "coach", coachId: 3, coachType: CoachType.Team, name: "C" },
        ["me", "session"],
      ],
      [
        "trainee",
        { role: "trainee", traineeId: 9, name: "S" },
        ["me", "session"],
      ],
      ["pending", { role: "pending" }, ["me", "session"]],
      [
        "freelanceCoach",
        { role: "freelanceCoach", name: "F" },
        ["me", "session"],
      ],
    ])(
      "%s：回應 key 集合固定（只有 founder 多 admin），profile 的額外欄位與 userId 都不出現",
      async (_n, principal, keys) => {
        exchange.mockResolvedValue({
          userId: USER,
          displayName: "Line 名稱",
          pictureUrl: "https://example.test/pic.png",
          statusMessage: "狀態訊息",
        });
        resolveTo(principal);
        const res = await controller.lineLogin(dto);
        expect(Object.keys(res).sort()).toEqual(keys);
        const json = JSON.stringify(res);
        expect(json).not.toContain(USER);
        expect(json).not.toContain("pictureUrl");
        expect(json).not.toContain("statusMessage");
        expect(json).not.toContain("example.test");
        expect(json).not.toContain("userId");
        expect(json).not.toContain("socialId");
      },
    );

    it("回應遞迴檢查：不含 LINE userId 的值，欄位只有 session、me、admin", async () => {
      const res = await controller.lineLogin(dto);
      expect(JSON.stringify(res)).not.toContain(USER);
      expect(Object.keys(res).sort()).toEqual(
        ["admin", "me", "session"].sort(),
      );
    });
  });

  describe("回應不含 displayName（Q21）與學員 LINE 名稱寫入（Q18）", () => {
    it.each<[string, Principal]>([
      ["founder", FOUNDER],
      [
        "coach",
        { role: "coach", coachId: 3, coachType: CoachType.Team, name: "C" },
      ],
      ["trainee", { role: "trainee", traineeId: 9, name: "S" }],
      ["pending", { role: "pending" }],
      ["freelanceCoach", { role: "freelanceCoach", name: "F" }],
    ])(
      "%s：回應沒有 displayName，也不含 LINE 名稱字串",
      async (_n, principal) => {
        resolveTo(principal);
        const res = await controller.lineLogin(dto);
        expect(res).not.toHaveProperty("displayName");
        expect(JSON.stringify(res)).not.toContain("Line 名稱");
      },
    );

    it("sign 之後呼叫 refresh 一次，參數是 principal、userId、profile.displayName", async () => {
      const principal: Principal = { role: "trainee", traineeId: 9, name: "S" };
      resolveTo(principal);
      await controller.lineLogin(dto);
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(refresh).toHaveBeenCalledWith(principal, USER, "Line 名稱");
      expect(sign.mock.invocationCallOrder[0]).toBeLessThan(
        refresh.mock.invocationCallOrder[0],
      );
    });

    it("sign 失敗時不呼叫 refresh", async () => {
      sign.mockImplementationOnce(() => {
        throw new InternalServerErrorException();
      });
      await expect(controller.lineLogin(dto)).rejects.toBeInstanceOf(
        InternalServerErrorException,
      );
      expect(refresh).not.toHaveBeenCalled();
    });

    it("身分解析失敗（conflict）時不呼叫 refresh", async () => {
      resolve.mockResolvedValue({ kind: "conflict" });
      await expect(controller.lineLogin(dto)).rejects.toBeInstanceOf(
        ConflictException,
      );
      expect(refresh).not.toHaveBeenCalled();
    });

    it("真實的 TraineeLineNameService 內部寫入失敗時，仍回傳 session 與 me", async () => {
      const principal: Principal = { role: "trainee", traineeId: 9, name: "S" };
      resolveTo(principal);
      const transaction = jest
        .fn()
        .mockRejectedValue(Object.assign(new Error("db"), { code: "42703" }));
      const real = new TraineeLineNameService({ transaction } as never);
      const ctrl = new AuthController(
        { exchange } as unknown as LineLoginService,
        { issueForSocialId } as unknown as AdminTokenService,
        { readSecret, sign } as unknown as UserSessionService,
        { resolve } as unknown as PrincipalService,
        real,
      );
      const res = await ctrl.lineLogin(dto);
      expect(transaction).toHaveBeenCalledTimes(1);
      expect(res.session).toEqual(SESSION);
      expect(res.me.role).toBe("trainee");
    });

    it("exchange 失敗時不呼叫 refresh", async () => {
      exchange.mockRejectedValueOnce(new UnauthorizedException());
      await expect(controller.lineLogin(dto)).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
      expect(refresh).not.toHaveBeenCalled();
    });

    it("帳號被停用（角色被拒）時不呼叫 refresh", async () => {
      resolve.mockResolvedValue({ kind: "disabled" });
      await expect(controller.lineLogin(dto)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(refresh).not.toHaveBeenCalled();
    });

    it.each<[string, Principal]>([
      ["founder", FOUNDER],
      [
        "coach",
        { role: "coach", coachId: 3, coachType: CoachType.Team, name: "C" },
      ],
      ["pending", { role: "pending" }],
      ["freelanceCoach", { role: "freelanceCoach", name: "F" }],
    ])("%s 登入時真實的 refresh 不寫 DB", async (_n, principal) => {
      resolveTo(principal);
      const transaction = jest.fn();
      const ctrl = new AuthController(
        { exchange } as unknown as LineLoginService,
        { issueForSocialId } as unknown as AdminTokenService,
        { readSecret, sign } as unknown as UserSessionService,
        { resolve } as unknown as PrincipalService,
        new TraineeLineNameService({ transaction } as never),
      );
      const res = await ctrl.lineLogin(dto);
      expect(res.session).toEqual(SESSION);
      expect(transaction).not.toHaveBeenCalled();
    });

    it.each([
      ["空字串", ""],
      ["只有不可見字元", " \u200B\u3164 "],
      ["undefined", undefined],
    ])("學員的 displayName 為%s 時登入仍成功，且不寫 DB", async (_n, name) => {
      resolveTo({ role: "trainee", traineeId: 9, name: "S" });
      exchange.mockResolvedValue({ userId: USER, displayName: name });
      const transaction = jest.fn();
      const ctrl = new AuthController(
        { exchange } as unknown as LineLoginService,
        { issueForSocialId } as unknown as AdminTokenService,
        { readSecret, sign } as unknown as UserSessionService,
        { resolve } as unknown as PrincipalService,
        new TraineeLineNameService({ transaction } as never),
      );
      const res = await ctrl.lineLogin(dto);
      expect(res.me.role).toBe("trainee");
      expect(transaction).not.toHaveBeenCalled();
    });
  });
});
