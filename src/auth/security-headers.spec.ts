/* eslint-disable @typescript-eslint/no-unsafe-member-access -- supertest 的 res.body 為 any */
import {
  ConflictException,
  Logger,
  UnauthorizedException,
} from "@nestjs/common";
import request from "supertest";
import type { Response } from "supertest";
import { createTestApp, SECRETS, SUBS, TestApp } from "../../test/test-app";
import { AdminTokenService } from "../services/admin-token.service";

const http = (t: TestApp) =>
  request(t.app.getHttpServer() as import("http").Server);

const expectSecurityHeaders = (res: Response) => {
  expect(res.headers["cache-control"]).toBe("no-store, private");
  expect(res.headers["x-content-type-options"]).toBe("nosniff");
  expect(res.headers["referrer-policy"]).toBe("no-referrer");
};

describe("快取與安全標頭（全域 middleware，T6）", () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    await t.close();
  });
  beforeEach(() => {
    jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, "log").mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it("Guard 拒絕的 401 與 403 也帶標頭", async () => {
    const unauthorized = await http(t).get("/me");
    expect(unauthorized.status).toBe(401);
    expectSecurityHeaders(unauthorized);

    const forbidden = await http(t)
      .get("/coaches")
      .set("Authorization", `Bearer ${t.token("trainee")}`);
    expect(forbidden.status).toBe(403);
    expectSecurityHeaders(forbidden);
  });

  it("成功的回應、驗證失敗的 400、不存在的路由 404 都帶標頭", async () => {
    const founder = `Bearer ${t.token("founder")}`;
    const ok = await http(t).get("/coaches").set("Authorization", founder);
    expect(ok.status).toBe(200);
    expectSecurityHeaders(ok);
    const bad = await http(t)
      .get("/trainee/info/abc")
      .set("Authorization", founder);
    expect(bad.status).toBe(400);
    expectSecurityHeaders(bad);
    const missing = await http(t).get("/no-such-route");
    expect(missing.status).toBe(404);
    expectSecurityHeaders(missing);
  });

  it("AU1 成功與失敗的回應都帶標頭", async () => {
    t.world.lineLoginExchange.mockResolvedValue({
      userId: SUBS.trainee,
      displayName: "T",
    });
    const dto = {
      code: "abc",
      redirectUri: "https://example.test/line-callback",
      nonce: "A".repeat(43),
    };
    const ok = await http(t).post("/auth/line-login").send(dto);
    expect(ok.status).toBe(200);
    expectSecurityHeaders(ok);

    t.world.lineLoginExchange.mockRejectedValue(new UnauthorizedException());
    const fail = await http(t).post("/auth/line-login").send(dto);
    expect(fail.status).toBe(401);
    expectSecurityHeaders(fail);
  });

  describe("使用 @Res() 的端點（D21、D23、D24、D25）", () => {
    const adminToken = () =>
      t.app
        .get(AdminTokenService)
        .sign({ id: 1, socialId: SUBS.founder, name: "F" }).token;

    beforeEach(() => {
      // AdminGuard 需要 DB 中仍是有效 Founder 且 socialId 未被改動
      t.world.repos.Coach.findOne.mockResolvedValue({
        id: 1,
        coachType: "Founder",
        socialId: SUBS.founder,
        name: "F",
      });
    });

    it.each([
      ["D21", "/monthlySummary/privateTraining", "admin"],
      ["D25", "/monthlySummary/groupFitness", "admin"],
      ["D24", "/regenerateReport", "admin"],
      ["D23", "/cron/monthlySummary", "cron"],
    ])(
      "%s %s 的回應（含內部錯誤的 500）帶標頭，沒有被覆寫",
      async (_n, path, kind) => {
        const bearer = kind === "admin" ? adminToken() : SECRETS.CRON_SECRET;
        const res = await http(t)
          .get(path)
          .set("Authorization", `Bearer ${bearer}`);
        expect([200, 500]).toContain(res.status);
        expectSecurityHeaders(res);
      },
    );

    it("AdminGuard 拒絕的 401 也帶標頭", async () => {
      const res = await http(t).get("/regenerateReport");
      expect(res.status).toBe(401);
      expectSecurityHeaders(res);
    });

    it("CronGuard 拒絕的 401 也帶標頭", async () => {
      const res = await http(t).get("/cron/monthlySummary");
      expect(res.status).toBe(401);
      expectSecurityHeaders(res);
    });
  });
});

describe("全域 exception filter（T13）", () => {
  let t: TestApp;
  let errorLog: jest.SpyInstance;
  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    await t.close();
  });
  beforeEach(() => {
    errorLog = jest
      .spyOn(Logger.prototype, "error")
      .mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => {
    t.world.traineeError = undefined;
    jest.restoreAllMocks();
  });

  it("非 HttpException：回固定的 500，log 只含類別資訊，不含 parameters、查詢字串、message", async () => {
    const leaked = "U" + "9".repeat(32);
    t.world.traineeError = Object.assign(
      new Error("duplicate key value violates unique constraint secret-detail"),
      {
        name: "QueryFailedError",
        parameters: [leaked],
        query: "INSERT INTO Trainee VALUES ($1)",
        driverError: { code: "23505", constraint: "unique_trainee" },
      },
    );
    const res = await http(t)
      .get("/trainee/info/9")
      .set("Authorization", `Bearer ${t.token("founder")}`);
    expect(res.status).toBe(500);
    expect(res.body).toEqual({
      statusCode: 500,
      message: "Internal server error",
    });
    expectSecurityHeaders(res);

    const logged = JSON.stringify(errorLog.mock.calls);
    expect(logged).toContain("QueryFailedError");
    expect(logged).toContain("23505");
    expect(logged).toContain("unique_trainee");
    for (const secret of [leaked, "INSERT", "secret-detail", "duplicate key"]) {
      expect(logged).not.toContain(secret);
    }
  });

  it("HttpException 維持 Nest 預設的回應格式", async () => {
    const res = await http(t).get("/me");
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ message: "Unauthorized", statusCode: 401 });

    const bad = await http(t)
      .get("/trainee/info/abc")
      .set("Authorization", `Bearer ${t.token("founder")}`);
    expect(bad.status).toBe(400);
    expect(bad.body.statusCode).toBe(400);
    expect(Array.isArray(bad.body.message)).toBe(true);
  });

  it("自訂訊息的 HttpException 保留訊息（例如 409）", async () => {
    t.world.lineLoginExchange.mockResolvedValue({
      userId: SUBS.trainee,
      displayName: "T",
    });
    t.world.rows.set(SUBS.trainee, [
      { table: "trainee", id: 1, coachType: null, name: "a", deleted: false },
      { table: "coach", id: 1, coachType: "Team", name: "b", deleted: false },
    ]);
    const res = await http(t)
      .post("/auth/line-login")
      .send({
        code: "abc",
        redirectUri: "https://example.test/line-callback",
        nonce: "A".repeat(43),
      });
    expect(res.status).toBe(409);
    expect(res.body.message).toBe("帳號資料需要管理員確認，請聯繫管理員");
    expect(res.body).not.toHaveProperty("session");
    expect(ConflictException).toBeDefined();
  });

  it("body-parser 的 4xx（壞掉的 JSON）維持 400，不變成 500", async () => {
    const res = await http(t)
      .post("/auth/line-login")
      .set("Content-Type", "application/json")
      .send("{bad json");
    expect(res.status).toBe(400);
    expect(res.body.statusCode).toBe(400);
    expect(JSON.stringify(res.body)).not.toContain("bad json");
    expectSecurityHeaders(res);
  });

  it("body-parser 的 413（body 過大）維持 413 與固定訊息，且帶安全標頭", async () => {
    const res = await http(t)
      .post("/auth/line-login")
      .set("Content-Type", "application/json")
      .send(JSON.stringify({ code: "a".repeat(300 * 1024) }));
    expect(res.status).toBe(413);
    expect(res.body).toEqual({
      statusCode: 413,
      message: "Payload Too Large",
    });
    expectSecurityHeaders(res);
  });

  it("上游 SDK 風格的例外（帶 4xx status、沒有 expose／type）→ 500，不被當成用戶端錯誤", async () => {
    t.world.traineeError = Object.assign(new Error("upstream"), {
      name: "HTTPFetchError",
      status: 400,
    });
    const res = await http(t)
      .get("/trainee/info/9")
      .set("Authorization", `Bearer ${t.token("founder")}`);
    expect(res.status).toBe(500);
    expect(res.body).toEqual({
      statusCode: 500,
      message: "Internal server error",
    });
    expectSecurityHeaders(res);
    const logged = JSON.stringify(errorLog.mock.calls);
    expect(logged).toContain("HTTPFetchError");
    expect(logged).toContain("/trainee/info/:id");
  });
});

describe("AU1 與 secret", () => {
  it("USER_SESSION_SECRET 與其他 secret 相同 → 500（fail closed），且不呼叫 LINE", async () => {
    const t = await createTestApp({
      config: { USER_SESSION_SECRET: SECRETS.ADMIN_TOKEN_SECRET },
    });
    jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    try {
      const res = await http(t)
        .post("/auth/line-login")
        .send({
          code: "abc",
          redirectUri: "https://example.test/line-callback",
          nonce: "A".repeat(43),
        });
      expect(res.status).toBe(500);
      expectSecurityHeaders(res);
      expect(t.world.lineLoginExchange).not.toHaveBeenCalled();

      const guarded = await http(t)
        .get("/me")
        .set("Authorization", "Bearer v1.a.b");
      expect(guarded.status).toBe(500);
      // 沒有 Bearer 也一樣 fail closed（不再有無 token 的路徑）
      expect((await http(t).get("/coaches")).status).toBe(500);
    } finally {
      await t.close();
      jest.restoreAllMocks();
    }
  });

  it("code 格式錯誤 → 400，且不呼叫 LINE", async () => {
    const t = await createTestApp();
    try {
      const res = await http(t)
        .post("/auth/line-login")
        .send({
          code: "bad code!",
          redirectUri: "https://example.test/line-callback",
          nonce: "A".repeat(43),
        });
      expect(res.status).toBe(400);
      expect(t.world.lineLoginExchange).not.toHaveBeenCalled();
    } finally {
      await t.close();
    }
  });
});
