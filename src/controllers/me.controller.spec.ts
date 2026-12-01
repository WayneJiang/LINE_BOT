/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return -- supertest 的 res.body 與 jest mock 為 any */
import { Logger } from "@nestjs/common";
import request from "supertest";
import { createTestApp, SUBS, TestApp } from "../../test/test-app";

const http = (t: TestApp) =>
  request(t.app.getHttpServer() as import("http").Server);
const body = {
  name: "學員",
  gender: "Male",
  phone: "0912-345-678",
  birthday: "2000-01-01",
  height: 170,
  weight: 60,
};

describe("GET /me、POST /trainee/me（T4）", () => {
  let t: TestApp;
  let saved: Array<Record<string, unknown>>;
  let exists: { coach: jest.Mock; freelance: jest.Mock; trainee: jest.Mock };

  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    await t.close();
  });
  beforeEach(() => {
    jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    saved = [];
    t.world.dataSource.transaction.mockReset();
    exists = {
      coach: jest.fn().mockResolvedValue(false),
      freelance: jest.fn().mockResolvedValue(false),
      trainee: jest.fn().mockResolvedValue(false),
    };
    const manager = {
      query: jest.fn().mockResolvedValue([]),
      getRepository: jest.fn((entity: { name: string }) => {
        if (entity.name === "Coach") return { exists: exists.coach };
        if (entity.name === "FreelanceCoach")
          return { exists: exists.freelance };
        return {
          exists: exists.trainee,
          findOne: jest.fn().mockResolvedValue(null),
          create: (v: Record<string, unknown>) => v,
          save: (v: Record<string, unknown>) => {
            saved.push(v);
            return Promise.resolve({ id: 42, ...v });
          },
        };
      }),
    };
    t.world.dataSource.transaction.mockImplementation(
      (work: (m: unknown) => unknown) => work(manager),
    );
  });
  afterEach(() => jest.restoreAllMocks());

  describe("GET /me", () => {
    it("沒有 token → 401", async () => {
      expect((await http(t).get("/me")).status).toBe(401);
    });

    it.each([
      ["pending", { role: "pending" }],
      ["trainee", { role: "trainee", traineeId: 9, name: "學員" }],
      ["freelanceCoach", { role: "freelanceCoach", name: "自由" }],
      ["coach", { role: "coach", coachId: 3, coachType: "Team", name: "教練" }],
      [
        "founder",
        { role: "founder", coachId: 1, coachType: "Founder", name: "創辦人" },
      ],
    ] as const)("%s 取得自己的身分，不含 socialId", async (role, me) => {
      const res = await http(t)
        .get("/me")
        .set("Authorization", `Bearer ${t.token(role)}`);
      expect(res.status).toBe(200);
      expect(res.body).toEqual(me);
      expect(JSON.stringify(res.body)).not.toContain(SUBS[role]);
      expect(JSON.stringify(res.body)).not.toContain("socialId");
    });

    it("被停用或多筆命中的帳號 → 401", async () => {
      const sub = "U" + "8".repeat(32);
      t.world.rows.set(sub, [
        { table: "trainee", id: 1, coachType: null, name: "x", deleted: true },
      ]);
      expect(
        (
          await http(t)
            .get("/me")
            .set("Authorization", `Bearer ${t.tokenFor(sub)}`)
        ).status,
      ).toBe(401);
    });
  });

  describe("POST /trainee/me", () => {
    const post = (role: keyof typeof SUBS, payload: object = body) =>
      http(t)
        .post("/trainee/me")
        .set("Authorization", `Bearer ${t.token(role)}`)
        .send(payload);

    it("沒有 token → 401（匿名不能註冊）", async () => {
      expect((await http(t).post("/trainee/me").send(body)).status).toBe(401);
    });

    it("pending 註冊成功：201、不寫入 note 與 lineDisplayName、回應含 me 且不含 socialId", async () => {
      const res = await post("pending");
      expect(res.status).toBe(201);
      expect(res.body).toEqual({
        me: { role: "trainee", traineeId: 42, name: "學員" },
      });
      expect(saved[0]).toMatchObject({
        socialId: SUBS.pending,
        name: "學員",
      });
      expect(saved[0]).not.toHaveProperty("note");
      expect(saved[0]).not.toHaveProperty("lineDisplayName");
      expect(JSON.stringify(res.body)).not.toContain(SUBS.pending);
    });

    it.each([
      ["note 字串", { note: "Line 名稱" }],
      ["note 空字串", { note: "" }],
      ["note null", { note: null }],
      ["lineDisplayName", { lineDisplayName: "名稱" }],
    ])("註冊帶 %s → 400，沒有建立學員", async (_n, extra) => {
      const res = await post("pending", { ...body, ...extra });
      expect(res.status).toBe(400);
      expect(saved).toHaveLength(0);
    });

    it("body 帶 socialId／id 不生效：socialId 一律取自 token", async () => {
      const attacker = "U" + "9".repeat(32);
      const res = await post("pending", {
        ...body,
        socialId: attacker,
        id: 7,
        deletedDate: "x",
      });
      expect(res.status).toBe(201);
      expect(saved[0].socialId).toBe(SUBS.pending);
      expect(saved[0]).not.toHaveProperty("id");
      expect(saved[0]).not.toHaveProperty("deletedDate");
    });

    it.each(["trainee", "freelanceCoach", "coach", "founder"] as const)(
      "%s 呼叫 → 409",
      async (role) => {
        const res = await post(role);
        expect(res.status).toBe(409);
        expect(saved).toHaveLength(0);
      },
    );

    it("已有 Trainee（含軟刪除）→ 409（不是 201 + false）", async () => {
      exists.trainee.mockResolvedValue(true);
      const res = await post("pending");
      expect(res.status).toBe(409);
    });

    it("已停用的教練（principal 仍是 pending 的情況）→ 409", async () => {
      exists.coach.mockResolvedValue(true);
      expect((await post("pending")).status).toBe(409);
      expect(exists.coach.mock.calls[0][0]).toMatchObject({
        withDeleted: true,
      });
    });

    it("輸入驗證：字串過長、缺欄位 → 400", async () => {
      expect(
        (await post("pending", { ...body, name: "x".repeat(101) })).status,
      ).toBe(400);
      expect((await post("pending", { gender: "Male" })).status).toBe(400);
    });
  });

  describe("D10 已刪除（第 3 階段）", () => {
    it("POST /trainee/info/:socialId：不存在（404），不取鎖也不寫入", async () => {
      for (const id of [SUBS.pending, "U-test", "abc"]) {
        const res = await http(t).post(`/trainee/info/${id}`).send(body);
        expect(res.status).toBe(404);
      }
      expect(t.world.dataSource.transaction).not.toHaveBeenCalled();
      expect(saved).toHaveLength(0);
    });
  });
});
