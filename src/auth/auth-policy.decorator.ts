import { SetMetadata, UseGuards, applyDecorators } from "@nestjs/common";
import { AdminGuard } from "../guards/admin.guard";
import { CronGuard } from "../guards/cron.guard";
import type { PrincipalRole } from "./principal";

export const AUTH_POLICY_KEY = "authPolicy";

export type AuthPolicyKind =
  | "public"
  | "lineWebhook"
  | "admin"
  | "cron"
  | "user";

export interface AuthPolicyMetadata {
  kind: AuthPolicyKind;
  /** 只有 user 有意義 */
  roles?: PrincipalRole[];
}

const mark = (metadata: AuthPolicyMetadata) =>
  SetMetadata(AUTH_POLICY_KEY, metadata);

const rolesOf = (roles: PrincipalRole[]) => {
  // 沒有列出任何角色就等於沒有人能通過：在載入時直接報錯，不要靜默放行或全拒
  if (roles.length === 0) {
    throw new Error("AuthPolicy.user() requires at least one role");
  }
  return [...roles];
};

/**
 * 每個 handler 都必須標記（預設拒絕）。只認 handler 層級的標記，
 * UserSessionGuard 不讀 controller 層級的 metadata。
 */
export const AuthPolicy = {
  /** 公開端點；必須完全等於 PUBLIC_ROUTES */
  public: () => mark({ kind: "public" }),
  /** LINE webhook；簽章由 LineSignatureMiddleware 檢查 */
  lineWebhook: () => mark({ kind: "lineWebhook" }),
  /** 管理員：標記與 AdminGuard 綁在一起，不可能只標記而漏掉 guard */
  admin: () => applyDecorators(mark({ kind: "admin" }), UseGuards(AdminGuard)),
  /** Vercel Cron：標記與 CronGuard 綁在一起 */
  cron: () => applyDecorators(mark({ kind: "cron" }), UseGuards(CronGuard)),
  /** 需要 user session 且角色必須在清單內 */
  user: (...roles: PrincipalRole[]) =>
    mark({ kind: "user", roles: rolesOf(roles) }),
};
