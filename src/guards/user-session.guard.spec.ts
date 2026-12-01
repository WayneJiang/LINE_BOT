import {
  ExecutionContext,
  ForbiddenException,
  InternalServerErrorException,
  Logger,
  UnauthorizedException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Reflector } from "@nestjs/core";
import { AuthPolicy } from "../auth/auth-policy.decorator";
import { LINE_WEBHOOK_VERIFIED } from "../auth/line-webhook-verified";
import type { Principal, PrincipalRequest } from "../auth/principal";
import { CoachType } from "../enums/enum-constant";
import type { PrincipalService } from "../services/principal.service";
import { UserSessionService } from "../services/user-session.service";
import { UserSessionGuard } from "./user-session.guard";

const SECRET = "u".repeat(40);
const USER = "U" + "a".repeat(32);

class Sample {
  unmarked() {
    return 1;
  }
  @AuthPolicy.public()
  open() {
    return 1;
  }
  @AuthPolicy.lineWebhook()
  hook() {
    return 1;
  }
  @AuthPolicy.admin()
  admin() {
    return 1;
  }
  @AuthPolicy.cron()
  cron() {
    return 1;
  }
  @AuthPolicy.user("trainee", "coach")
  strict() {
    return 1;
  }
}

// 只在 class 層級標記：guard 只認 handler 層級，必須回 403
@AuthPolicy.public()
class ClassLevelOnly {
  handler() {
    return 1;
  }
}

describe("UserSessionGuard（T3）", () => {
  let resolve: jest.Mock;
  let sessions: UserSessionService;
  let guard: UserSessionGuard;
  let errorLog: jest.SpyInstance;

  const ctx = (
    target: object,
    name: string,
    headers: Record<string, string> = {},
  ): { context: ExecutionContext; req: PrincipalRequest } => {
    const req = { headers } as unknown as PrincipalRequest;
    const handler = (target as Record<string, unknown>)[name] as () => unknown;
    const context = {
      getHandler: () => handler,
      getClass: () => target.constructor,
      switchToHttp: () => ({ getRequest: () => req }),
    } as unknown as ExecutionContext;
    return { context, req };
  };
  const sample = new Sample();
  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
  const token = () => sessions.sign(USER).token;
  const principalOk = (principal: Principal) =>
    resolve.mockResolvedValue({ kind: "ok", principal });

  beforeEach(() => {
    errorLog = jest
      .spyOn(Logger.prototype, "error")
      .mockImplementation(() => undefined);
    resolve = jest.fn();
    sessions = new UserSessionService(
      new ConfigService({ USER_SESSION_SECRET: SECRET }),
    );
    guard = new UserSessionGuard(new Reflector(), sessions, {
      resolve,
    } as unknown as PrincipalService);
  });
  afterEach(() => jest.restoreAllMocks());

  describe("預設拒絕", () => {
    it("沒有標記 → 403", async () => {
      const { context } = ctx(sample, "unmarked");
      await expect(guard.canActivate(context)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });

    it("只在 controller（class）層級標記 → 403", async () => {
      const { context } = ctx(new ClassLevelOnly(), "handler");
      await expect(guard.canActivate(context)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });

    it("未知的標記種類 → 403", async () => {
      const reflector = {
        get: jest.fn().mockReturnValue({ kind: "mystery" }),
      } as unknown as Reflector;
      const odd = new UserSessionGuard(reflector, sessions, {} as never);
      const { context } = ctx(sample, "open");
      await expect(odd.canActivate(context)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });
  });

  describe("public / lineWebhook / admin / cron 交給後續處理", () => {
    it.each(["open", "admin", "cron"])("%s 直接通過", async (name) => {
      const { context } = ctx(sample, name);
      await expect(guard.canActivate(context)).resolves.toBe(true);
      expect(resolve).not.toHaveBeenCalled();
    });

    it("lineWebhook 沒有簽章驗證旗標 → 403（middleware 沒掛上時不 fail-open）", async () => {
      const { context } = ctx(sample, "hook");
      await expect(guard.canActivate(context)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });

    it("lineWebhook 旗標不是 Symbol 設定（例如偽造的字串欄位）→ 403", async () => {
      const { context, req } = ctx(sample, "hook");
      (req as unknown as Record<string, unknown>)["lineWebhookVerified"] = true;
      await expect(guard.canActivate(context)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });

    it("lineWebhook 有簽章驗證旗標 → 通過", async () => {
      const { context, req } = ctx(sample, "hook");
      (req as unknown as Record<symbol, unknown>)[LINE_WEBHOOK_VERIFIED] = true;
      await expect(guard.canActivate(context)).resolves.toBe(true);
      expect(resolve).not.toHaveBeenCalled();
    });
  });

  describe("user", () => {
    it("沒有 Authorization → 401", async () => {
      const { context } = ctx(sample, "strict");
      await expect(guard.canActivate(context)).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
    });

    it.each([
      ["非 Bearer", { authorization: "Basic abc" }],
      ["空的 Bearer", { authorization: "Bearer " }],
      ["亂寫的 token", { authorization: "Bearer not-a-token" }],
    ])("%s → 401", async (_n, headers) => {
      const { context } = ctx(sample, "strict", headers);
      await expect(guard.canActivate(context)).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
    });

    it("secret 不合格 → 500（優先於 401），log 不含 token", async () => {
      const bad = new UserSessionService(new ConfigService({}));
      const g = new UserSessionGuard(new Reflector(), bad, {
        resolve,
      } as never);
      const { context } = ctx(sample, "strict", bearer("v1.a.b"));
      await expect(g.canActivate(context)).rejects.toBeInstanceOf(
        InternalServerErrorException,
      );
      expect(JSON.stringify(errorLog.mock.calls)).not.toContain("v1.a.b");
    });

    it("角色符合 → 通過並設定 req.principal 與 sessionSub", async () => {
      const principal: Principal = { role: "trainee", traineeId: 9 };
      principalOk(principal);
      const { context, req } = ctx(sample, "strict", bearer(token()));
      await expect(guard.canActivate(context)).resolves.toBe(true);
      expect(req.principal).toEqual(principal);
      expect(req.sessionSub).toBe(USER);
      expect(resolve).toHaveBeenCalledWith(USER);
    });

    it("角色不符 → 403，且不設定 principal", async () => {
      principalOk({
        role: "founder",
        coachId: 1,
        coachType: CoachType.Founder,
      });
      const { context, req } = ctx(sample, "strict", bearer(token()));
      await expect(guard.canActivate(context)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(req.principal).toBeUndefined();
    });

    it.each([
      ["多筆命中", { kind: "conflict" }],
      ["已停用", { kind: "disabled" }],
      ["資料異常", { kind: "invalid" }],
    ])("簽發之後才出現：%s → 401（前端會清除 session）", async (_n, result) => {
      resolve.mockResolvedValue(result);
      const { context } = ctx(sample, "strict", bearer(token()));
      await expect(guard.canActivate(context)).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
    });

    it("過期的 token → 401", async () => {
      const old = sessions.sign(USER, new Date(Date.now() - 5 * 3600 * 1000));
      const { context } = ctx(sample, "strict", bearer(old.token));
      await expect(guard.canActivate(context)).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
    });
  });

  describe("第 3 階段：沒有 optionalUser 與 legacy 路徑", () => {
    it("AuthPolicy 沒有 optionalUser", () => {
      expect(
        (AuthPolicy as Record<string, unknown>).optionalUser,
      ).toBeUndefined();
    });

    it("1. 沒有 token → 401，不解析身分，principal 與 sessionSub 都不會被設定", async () => {
      const { context, req } = ctx(sample, "strict");
      await expect(guard.canActivate(context)).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
      expect(req.principal).toBeUndefined();
      expect(req.sessionSub).toBeUndefined();
      expect(resolve).not.toHaveBeenCalled();
    });

    it("1b. 沒有 token 時不會記 legacy-request log", async () => {
      const log = jest
        .spyOn(Logger.prototype, "log")
        .mockImplementation(() => undefined);
      const { context, req } = ctx(sample, "strict");
      Object.assign(req, { method: "GET", route: { path: "/trainees" } });
      await expect(guard.canActivate(context)).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
      expect(log).not.toHaveBeenCalled();
    });

    it("1c. 標記未知種類（例如已刪除的 optionalUser）一律 403", async () => {
      const { SetMetadata } =
        jest.requireActual<typeof import("@nestjs/common")>("@nestjs/common");
      class Unknown {
        @SetMetadata("authPolicy", { kind: "optionalUser", roles: ["coach"] })
        handler() {
          return 1;
        }
      }
      const { context } = ctx(new Unknown(), "handler");
      await expect(guard.canActivate(context)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });

    it("2. 有合法 token 且角色符合 → 完整檢查並設定 principal", async () => {
      const principal: Principal = {
        role: "coach",
        coachId: 3,
        coachType: CoachType.Team,
      };
      principalOk(principal);
      const { context, req } = ctx(sample, "strict", bearer(token()));
      await expect(guard.canActivate(context)).resolves.toBe(true);
      expect(req.principal).toEqual(principal);
    });

    it("3. 有合法 token 但角色不符 → 403", async () => {
      principalOk({ role: "freelanceCoach" });
      const { context } = ctx(sample, "strict", bearer(token()));
      await expect(guard.canActivate(context)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });

    it("3b. pending 也是 403", async () => {
      principalOk({ role: "pending" });
      const { context } = ctx(sample, "strict", bearer(token()));
      await expect(guard.canActivate(context)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });

    it("4. 有不合法 token → 401", async () => {
      const { context, req } = ctx(sample, "strict", bearer("garbage"));
      await expect(guard.canActivate(context)).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
      expect(req.principal).toBeUndefined();
    });

    it("4b. Authorization 存在但不是 Bearer → 401", async () => {
      const { context } = ctx(sample, "strict", {
        authorization: "Basic abc",
      });
      await expect(guard.canActivate(context)).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
    });

    it("4c. 有 Bearer 但 secret 不合格 → 500", async () => {
      const noSecret = new UserSessionService(new ConfigService({}));
      const g = new UserSessionGuard(new Reflector(), noSecret, {
        resolve,
      } as never);
      const { context } = ctx(sample, "strict", bearer("v1.a.b"));
      await expect(g.canActivate(context)).rejects.toBeInstanceOf(
        InternalServerErrorException,
      );
    });
  });

  describe("AuthPolicy decorator", () => {
    it("user() 沒有角色時在載入階段就報錯", () => {
      expect(() => AuthPolicy.user()).toThrow();
    });
  });
});
