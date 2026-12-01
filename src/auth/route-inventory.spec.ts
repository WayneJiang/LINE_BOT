import { RequestMethod } from "@nestjs/common";
import { readdirSync } from "fs";
import { join as join2 } from "path";
import {
  GUARDS_METADATA,
  METHOD_METADATA,
  PATH_METADATA,
} from "@nestjs/common/constants";
import { registerSrcAlias } from "../../test/src-alias";
import { AdminGuard } from "../guards/admin.guard";
import { CronGuard } from "../guards/cron.guard";
import {
  AUTH_POLICY_KEY,
  AuthPolicy,
  AuthPolicyMetadata,
} from "./auth-policy.decorator";
import { PUBLIC_ROUTES } from "./public-routes";

registerSrcAlias();
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { AppModule } = require("../app.module") as {
  AppModule: typeof import("../app.module").AppModule;
};

type Handler = (...args: unknown[]) => unknown;
interface Route {
  key: string;
  controller: string;
  handler: Handler;
  policy: AuthPolicyMetadata | undefined;
}

const METHOD_NAMES: Record<number, string> = {
  [RequestMethod.GET]: "GET",
  [RequestMethod.POST]: "POST",
  [RequestMethod.PUT]: "PUT",
  [RequestMethod.DELETE]: "DELETE",
  [RequestMethod.PATCH]: "PATCH",
  [RequestMethod.ALL]: "ALL",
  [RequestMethod.OPTIONS]: "OPTIONS",
  [RequestMethod.HEAD]: "HEAD",
};

const join = (...parts: string[]): string =>
  "/" +
  parts
    .flatMap((p) => p.split("/"))
    .filter(Boolean)
    .join("/");

/** 由 AppModule 註冊的 controller 取得全部路由，新增 controller 時會自動納入 */
function collectRoutes(): Route[] {
  const controllers = Reflect.getMetadata("controllers", AppModule) as Array<
    new (...args: never[]) => object
  >;
  const routes: Route[] = [];
  for (const controller of controllers) {
    const base = Reflect.getMetadata(PATH_METADATA, controller) as string;
    const proto = controller.prototype as Record<string, unknown>;
    for (const name of Object.getOwnPropertyNames(proto)) {
      const handler = proto[name];
      if (typeof handler !== "function") continue;
      const method = Reflect.getMetadata(METHOD_METADATA, handler) as
        | number
        | undefined;
      if (method === undefined) continue;
      const path = Reflect.getMetadata(PATH_METADATA, handler) as string;
      routes.push({
        key: `${METHOD_NAMES[method]} ${join(base ?? "", path ?? "")}`,
        controller: controller.name,
        handler: handler as Handler,
        policy: Reflect.getMetadata(AUTH_POLICY_KEY, handler) as
          | AuthPolicyMetadata
          | undefined,
      });
    }
  }
  return routes;
}

const ALL_ROLES = ["pending", "trainee", "freelanceCoach", "coach", "founder"];
const CF = ["coach", "founder"];
const TCF = ["trainee", "coach", "founder"];

/**
 * 路由快照（第 3 階段正式版）：新增、刪除或改變任何路由的授權標記都必須同步更新這張表。
 * D2（GET /view/:socialId）與 D10（POST /trainee/info/:socialId）已刪除。
 */
const EXPECTED: Record<string, string> = {
  "GET /": "public",
  "GET /coach/info/:id": `user:${CF.join(",")}`,
  "GET /trainee/info/:id": `user:${TCF.join(",")}`,
  "POST /coach": "admin",
  "PATCH /coach/:id": "admin",
  "GET /coach/:id/yearlySummary": `user:${CF.join(",")}`,
  "GET /trainees": `user:${CF.join(",")}`,
  "GET /coaches": `user:${CF.join(",")}`,
  "PATCH /trainee/info/:id": `user:${TCF.join(",")}`,
  "POST /trainingPlan": "user:founder",
  "PATCH /trainingPlan/:id": "user:founder",
  "GET /trainingRecord": `user:${TCF.join(",")}`,
  "POST /trainingRecord": "user:founder",
  "PATCH /trainingRecord/:id": "user:founder",
  "DELETE /trainingRecord/:id": "user:founder",
  "POST /openingCourse": "user:founder",
  "GET /openingCourses": `user:${CF.join(",")}`,
  "PATCH /openingCourse/:id": "user:founder",
  "DELETE /openingCourse/:id": "user:founder",
  "GET /monthlySummary/privateTraining": "admin",
  "GET /monthlySummary/groupFitness": "admin",
  "GET /regenerateReport": "admin",
  "GET /cron/monthlySummary": "cron",
  "GET /me": `user:${ALL_ROLES.join(",")}`,
  "POST /trainee/me": `user:${ALL_ROLES.join(",")}`,
  "POST /auth/line-login": "public",
  "GET /reports": "admin",
  "POST /webhook": "lineWebhook",
  "GET /coaches/invites": "admin",
  "POST /coach/invite/preview": "public",
  "POST /coach/bind": "public",
  "POST /coach/:id/invite": "admin",
  "GET /freelanceCoaches": "admin",
  "POST /freelanceCoach": "admin",
  "POST /freelanceCoach/invite/preview": "public",
  "POST /freelanceCoach/bind": "public",
  "PATCH /freelanceCoach/:id": "admin",
  "DELETE /freelanceCoach/:id": "admin",
  "POST /freelanceCoach/:id/invite": "admin",
  "POST /freelanceCoach/:id/richMenu": "admin",
  "GET /freelanceCoach/:id/rentals": "admin",
  "GET /freelanceRentals": "admin",
  "POST /freelanceRental": "admin",
  "DELETE /freelanceRental/:id": "admin",
};

const describePolicy = (policy: AuthPolicyMetadata | undefined): string =>
  !policy
    ? "UNMARKED"
    : policy.roles
      ? `${policy.kind}:${policy.roles.join(",")}`
      : policy.kind;

describe("路由盤點（預設拒絕）", () => {
  const routes = collectRoutes();

  it("盤點得到所有 controller 的路由", () => {
    expect(routes.length).toBeGreaterThan(40);
  });

  it("src/controllers 下所有 controller 類別都已註冊在 AppModule（未註冊的必須明列，避免之後被悄悄接上而沒有盤點）", () => {
    const registered = new Set(
      (
        Reflect.getMetadata("controllers", AppModule) as Array<{ name: string }>
      ).map((c) => c.name),
    );
    // 目前沒有註冊、也不對外服務的 controller；若要接上，必須先移出這份清單並補上盤點快照
    const UNREGISTERED = new Set(["ServerController"]);
    const dir = join2(__dirname, "..", "controllers");
    const found: string[] = [];
    for (const file of readdirSync(dir)) {
      if (!file.endsWith(".controller.ts")) continue;
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const mod = require(join2(dir, file)) as Record<string, unknown>;
      for (const exported of Object.values(mod)) {
        if (
          typeof exported === "function" &&
          Reflect.getMetadata(PATH_METADATA, exported) !== undefined
        ) {
          found.push(exported.name);
        }
      }
    }
    expect(found.length).toBeGreaterThanOrEqual(registered.size);
    for (const name of found) {
      expect(registered.has(name) || UNREGISTERED.has(name)).toBe(true);
    }
    for (const name of UNREGISTERED) {
      expect(registered.has(name)).toBe(false);
    }
  });

  it("每個 handler 都有 handler 層級的授權標記", () => {
    const unmarked = routes.filter((r) => !r.policy).map((r) => r.key);
    expect(unmarked).toEqual([]);
  });

  it("路由與授權標記必須完全等於快照", () => {
    const actual = Object.fromEntries(
      routes.map((r) => [r.key, describePolicy(r.policy)]),
    );
    expect(actual).toEqual(EXPECTED);
  });

  it("沒有重複的路由", () => {
    const keys = routes.map((r) => r.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("public 路由的集合必須完全等於 PUBLIC_ROUTES", () => {
    const publicRoutes = routes
      .filter((r) => r.policy?.kind === "public")
      .map((r) => r.key)
      .sort();
    expect(publicRoutes).toEqual([...PUBLIC_ROUTES].sort());
  });

  it("webhook 只有 POST /webhook 一條", () => {
    expect(
      routes.filter((r) => r.policy?.kind === "lineWebhook").map((r) => r.key),
    ).toEqual(["POST /webhook"]);
  });

  it("admin 一定綁定 AdminGuard；cron 一定綁定 CronGuard；其他不得自行綁定 guard", () => {
    for (const route of routes) {
      const guards =
        (Reflect.getMetadata(GUARDS_METADATA, route.handler) as unknown[]) ??
        [];
      if (route.policy?.kind === "admin") {
        expect(guards).toEqual([AdminGuard]);
      } else if (route.policy?.kind === "cron") {
        expect(guards).toEqual([CronGuard]);
      } else {
        expect(guards).toEqual([]);
      }
    }
  });

  it("controller 層級沒有任何授權標記或 guard（只認 handler 層級）", () => {
    const controllers = Reflect.getMetadata("controllers", AppModule) as Array<
      new () => object
    >;
    for (const controller of controllers) {
      expect(Reflect.getMetadata(AUTH_POLICY_KEY, controller)).toBeUndefined();
      expect(Reflect.getMetadata(GUARDS_METADATA, controller)).toBeUndefined();
    }
  });

  it("user 一定列出至少一個角色；資料端點的角色不含 pending、freelanceCoach（只有 /me 與 /trainee/me 例外）", () => {
    const meRoutes = ["GET /me", "POST /trainee/me"];
    for (const route of routes) {
      if (route.policy?.kind === "user") {
        expect(route.policy.roles?.length).toBeGreaterThan(0);
        if (!meRoutes.includes(route.key)) {
          expect(route.policy.roles).not.toContain("pending");
          expect(route.policy.roles).not.toContain("freelanceCoach");
        }
      }
    }
  });

  it("第 3 階段：不存在任何 optionalUser 標記，AuthPolicy 也沒有 optionalUser", () => {
    expect(
      routes.some((r) => (r.policy?.kind as string) === "optionalUser"),
    ).toBe(false);
    expect(
      (AuthPolicy as Record<string, unknown>).optionalUser,
    ).toBeUndefined();
  });

  it("第 3 階段：D2、D10 與過渡白名單已刪除", () => {
    const keys = routes.map((r) => r.key);
    expect(keys).not.toContain("GET /view/:socialId");
    expect(keys).not.toContain("POST /trainee/info/:socialId");
    expect(PUBLIC_ROUTES).not.toContain("GET /view/:socialId");
    expect(PUBLIC_ROUTES).not.toContain("POST /trainee/info/:socialId");
  });
});
