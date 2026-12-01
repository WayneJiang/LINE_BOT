import { ForbiddenException } from "@nestjs/common";
import { ROUTE_ARGS_METADATA } from "@nestjs/common/constants";
import type { ExecutionContext } from "@nestjs/common";
import {
  CurrentPrincipal,
  CurrentSessionSub,
} from "./current-principal.decorator";

type Factory = (data: unknown, context: ExecutionContext) => unknown;

/** 取出 createParamDecorator 內部的 factory，直接以假的 ExecutionContext 呼叫 */
function factoryOf(decorator: () => ParameterDecorator): Factory {
  class Holder {
    handler(): void {
      return undefined;
    }
  }
  decorator()(Holder.prototype, "handler", 0);
  const meta: Record<string, { factory: Factory }> = Reflect.getMetadata(
    ROUTE_ARGS_METADATA,
    Holder,
    "handler",
  ) as Record<string, { factory: Factory }>;
  return Object.values(meta)[0].factory;
}

const ctx = (req: object) =>
  ({ switchToHttp: () => ({ getRequest: () => req }) }) as ExecutionContext;

describe("CurrentPrincipal／CurrentSessionSub（fail closed）", () => {
  const principalOf = factoryOf(CurrentPrincipal as never);
  const subOf = factoryOf(CurrentSessionSub as never);

  it("有 principal：原樣回傳", () => {
    const principal = { role: "founder", coachId: 1 };
    expect(principalOf(undefined, ctx({ principal }))).toBe(principal);
  });

  it.each([undefined, null] as unknown[])(
    "req.principal 為 %s：403",
    (principal) => {
      expect(() => principalOf(undefined, ctx({ principal }))).toThrow(
        ForbiddenException,
      );
    },
  );

  it("有 sessionSub：原樣回傳", () => {
    const sub = "U" + "a".repeat(32);
    expect(subOf(undefined, ctx({ sessionSub: sub }))).toBe(sub);
  });

  it.each([undefined, null, "", 5])("sessionSub 為 %p：403", (sessionSub) => {
    expect(() => subOf(undefined, ctx({ sessionSub }))).toThrow(
      ForbiddenException,
    );
  });
});
