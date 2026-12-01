import {
  ExecutionContext,
  ForbiddenException,
  createParamDecorator,
} from "@nestjs/common";
import type { Principal, PrincipalRequest } from "./principal";

/**
 * 取出 UserSessionGuard 設定的 req.principal（user 標記的 handler 一定有值）。
 * 防禦縱深（fail closed）：缺少 principal 時一律 403，不依賴編譯器（未開 strictNullChecks）。
 */
export const CurrentPrincipal = createParamDecorator(
  (_data: unknown, context: ExecutionContext): Principal => {
    const principal = context
      .switchToHttp()
      .getRequest<PrincipalRequest>().principal;
    if (principal === undefined || principal === null) {
      throw new ForbiddenException();
    }
    return principal;
  },
);

/** token 的 sub（LINE userId）；只用於以 token 身分寫入的流程，不得放進回應或 log */
export const CurrentSessionSub = createParamDecorator(
  (_data: unknown, context: ExecutionContext): string => {
    const sub = context
      .switchToHttp()
      .getRequest<PrincipalRequest>().sessionSub;
    if (typeof sub !== "string" || sub.length === 0) {
      throw new ForbiddenException();
    }
    return sub;
  },
);
