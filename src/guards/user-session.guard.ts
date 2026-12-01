import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  Logger,
  UnauthorizedException,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import {
  AUTH_POLICY_KEY,
  AuthPolicyMetadata,
} from "../auth/auth-policy.decorator";
import {
  LINE_WEBHOOK_VERIFIED,
  LineWebhookRequest,
} from "../auth/line-webhook-verified";
import type { Request } from "express";
import type { PrincipalRequest } from "../auth/principal";
import { PrincipalService } from "../services/principal.service";
import { UserSessionService } from "../services/user-session.service";

const BEARER_PREFIX = "Bearer ";

/**
 * 全域 guard（APP_GUARD）：預設拒絕。
 * - 沒有標記（或只在 controller 層標記）：403
 * - public / admin / cron：交給後續處理（admin / cron 的 guard 綁在標記內）
 * - lineWebhook：必須帶有 LineSignatureMiddleware 設定的旗標，否則 403
 * - user：驗 token（401；secret 不合格 500）→ 解析 principal → 角色不符 403 → 設定 req.principal
 * log 中不得出現 token、socialId。
 */
@Injectable()
export class UserSessionGuard implements CanActivate {
  private readonly logger = new Logger(UserSessionGuard.name);

  constructor(
    private readonly reflector: Reflector,
    private readonly sessions: UserSessionService,
    private readonly principals: PrincipalService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    // 只讀 handler 層級的 metadata（不使用 getAllAndOverride，避免 controller 層標記生效）
    const policy = this.reflector.get<AuthPolicyMetadata | undefined>(
      AUTH_POLICY_KEY,
      context.getHandler(),
    );
    if (!policy) throw new ForbiddenException();

    switch (policy.kind) {
      case "lineWebhook": {
        // 必須先經過 LineSignatureMiddleware；沒有旗標（middleware 沒掛上）一律拒絕
        const req = context
          .switchToHttp()
          .getRequest<Request & LineWebhookRequest>();
        if (req?.[LINE_WEBHOOK_VERIFIED] !== true) {
          throw new ForbiddenException();
        }
        return true;
      }
      case "public":
      case "admin":
      case "cron":
        return true;
      case "user":
        return this.authenticate(context, policy);
      default:
        // 未知的標記種類一律拒絕
        throw new ForbiddenException();
    }
  }

  private async authenticate(
    context: ExecutionContext,
    policy: AuthPolicyMetadata,
  ): Promise<boolean> {
    const req = context.switchToHttp().getRequest<PrincipalRequest>();
    const header = req.headers?.authorization;
    const hasHeader = typeof header === "string" && header.length > 0;

    if (!this.sessions.readSecret()) {
      this.logger.error("user-session-guard: secret invalid");
      throw new InternalServerErrorException();
    }
    if (!hasHeader || !header.startsWith(BEARER_PREFIX)) {
      throw new UnauthorizedException();
    }
    const payload = this.sessions.verify(header.slice(BEARER_PREFIX.length));
    if (!payload) throw new UnauthorizedException();

    const resolution = await this.principals.resolve(payload.sub);
    // 簽發之後才出現多筆命中、被停用或資料異常：一律 401，前端會清除 session
    if (resolution.kind !== "ok" || !resolution.principal) {
      throw new UnauthorizedException();
    }
    const principal = resolution.principal;
    const roles = policy.roles ?? [];
    if (!roles.includes(principal.role)) throw new ForbiddenException();

    req.principal = principal;
    req.sessionSub = payload.sub;
    return true;
  }
}
