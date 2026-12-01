/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access -- supertest 的 res.body 為 any */
import { Logger } from "@nestjs/common";
import request from "supertest";
import { createTestApp, SUBS, TestApp } from "../../test/test-app";

type Role =
  | "anon"
  | "pending"
  | "trainee"
  | "freelanceCoach"
  | "coach"
  | "founder";
type Expect = "ok" | 401 | 403;

interface Cell {
  name: string;
  method: "get" | "post" | "patch" | "delete";
  path: string;
  body?: Record<string, unknown>;
  /** 匿名（沒有 Bearer）一律 401 */
  expected: Record<Role, Expect>;
}

const TRAINEE_BODY = { name: "學員", gender: "Male", phone: "0912-345-678" };
const PLAN_BODY = {
  planType: "PrivateTraining",
  quota: 10,
  trainee: 9,
  coach: 3,
  trainingTimeSlot: [{ dayOfWeek: "Monday", start: "10:00", end: "11:00" }],
};
const COURSE_BODY = {
  name: "團課",
  dayOfWeek: "Monday",
  start: "10:00",
  end: "11:00",
  coach: 3,
};

const row = (
  anon: Expect,
  pending: Expect,
  trainee: Expect,
  freelanceCoach: Expect,
  coach: Expect,
  founder: Expect,
): Record<Role, Expect> => ({
  anon,
  pending,
  trainee,
  freelanceCoach,
  coach,
  founder,
});

/**
 * 3.2 授權矩陣的正式期望值（O = ok；X = 沒有 token 回 401、角色不符回 403）。
 * S／Sc 的所有權細節（本人／範圍內）另有獨立案例。
 * 注意：trainee 對 D4／D11／D14 的 ok 是指「本人」（路徑 id 9 即 trainee 的 id）。
 */
const CELLS: Cell[] = [
  {
    name: "D3 coach/info（本人）",
    method: "get",
    path: "/coach/info/3",
    expected: row(401, 403, 403, 403, "ok", "ok"),
  },
  {
    name: "D4 trainee/info（本人／範圍內）",
    method: "get",
    path: "/trainee/info/9",
    expected: row(401, 403, "ok", 403, "ok", "ok"),
  },
  {
    name: "D7 yearlySummary（本人）",
    method: "get",
    path: "/coach/3/yearlySummary",
    expected: row(401, 403, 403, 403, "ok", "ok"),
  },
  {
    name: "D8 trainees",
    method: "get",
    path: "/trainees",
    expected: row(401, 403, 403, 403, "ok", "ok"),
  },
  {
    name: "D9 coaches",
    method: "get",
    path: "/coaches",
    expected: row(401, 403, 403, 403, "ok", "ok"),
  },
  {
    name: "D11 更新學員（本人／範圍內）",
    method: "patch",
    path: "/trainee/info/9",
    body: TRAINEE_BODY,
    expected: row(401, 403, "ok", 403, "ok", "ok"),
  },
  {
    name: "D12 建立計畫",
    method: "post",
    path: "/trainingPlan",
    body: PLAN_BODY,
    expected: row(401, 403, 403, 403, 403, "ok"),
  },
  {
    name: "D13 更新計畫",
    method: "patch",
    path: "/trainingPlan/5",
    body: PLAN_BODY,
    expected: row(401, 403, 403, 403, 403, "ok"),
  },
  {
    name: "D14 簽到紀錄（本人／範圍內）",
    method: "get",
    path: "/trainingRecord?trainee=9&page=1",
    expected: row(401, 403, "ok", 403, "ok", "ok"),
  },
  {
    name: "D15 建立紀錄",
    method: "post",
    path: "/trainingRecord",
    body: { trainee: 9, trainingPlan: 5 },
    expected: row(401, 403, 403, 403, 403, "ok"),
  },
  {
    name: "D16 更新紀錄",
    method: "patch",
    path: "/trainingRecord/5",
    body: { trainingPlan: 5 },
    expected: row(401, 403, 403, 403, 403, "ok"),
  },
  {
    name: "D17 刪除紀錄",
    method: "delete",
    path: "/trainingRecord/5",
    expected: row(401, 403, 403, 403, 403, "ok"),
  },
  {
    name: "D18 建立開課",
    method: "post",
    path: "/openingCourse",
    body: COURSE_BODY,
    expected: row(401, 403, 403, 403, 403, "ok"),
  },
  {
    name: "D19 openingCourses",
    method: "get",
    path: "/openingCourses",
    expected: row(401, 403, 403, 403, "ok", "ok"),
  },
  {
    name: "D20 更新開課",
    method: "patch",
    path: "/openingCourse/5",
    body: COURSE_BODY,
    expected: row(401, 403, 403, 403, 403, "ok"),
  },
  {
    name: "D22 刪除開課",
    method: "delete",
    path: "/openingCourse/5",
    expected: row(401, 403, 403, 403, 403, "ok"),
  },
  {
    name: "GET /me",
    method: "get",
    path: "/me",
    expected: row(401, "ok", "ok", "ok", "ok", "ok"),
  },
];

const send = (t: TestApp, cell: Cell, role: Role) => {
  const req = request(t.app.getHttpServer() as import("http").Server)[
    cell.method
  ](cell.path);
  if (role !== "anon") req.set("Authorization", `Bearer ${t.token(role)}`);
  return cell.body ? req.send(cell.body) : req;
};

describe("授權矩陣（第 3 階段正式期望值）", () => {
  let t: TestApp;
  beforeAll(async () => {
    jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    t = await createTestApp();
  });
  afterAll(async () => {
    await t.close();
    jest.restoreAllMocks();
  });

  const roles: Role[] = [
    "anon",
    "pending",
    "trainee",
    "freelanceCoach",
    "coach",
    "founder",
  ];
  const table = CELLS.flatMap((cell) =>
    roles.map((role) => [cell.name, role, cell.expected[role], cell] as const),
  );

  it.each(table)("%s × %s → %s", async (_name, role, expected, cell) => {
    t.world.scopeCount = 1;
    const res = await send(t, cell, role);
    if (expected === "ok") {
      expect(res.status).toBeLessThan(300);
    } else {
      expect(res.status).toBe(expected);
    }
  });

  it("不合法的 Bearer 一律 401", async () => {
    for (const cell of CELLS) {
      const req = request(t.app.getHttpServer() as import("http").Server)[
        cell.method
      ](cell.path);
      req.set("Authorization", "Bearer garbage");
      const res = await (cell.body ? req.send(cell.body) : req);
      expect(res.status).toBe(401);
    }
  });

  it("沒有 Authorization 標頭：所有資料端點一律 401（不再有無 token 的過渡路徑）", async () => {
    for (const cell of CELLS) {
      const req = request(t.app.getHttpServer() as import("http").Server)[
        cell.method
      ](cell.path);
      const res = await (cell.body ? req.send(cell.body) : req);
      expect(res.status).toBe(401);
    }
  });

  it("非 Bearer 格式的 Authorization 標頭：401", async () => {
    const res = await request(t.app.getHttpServer() as import("http").Server)
      .get("/coaches")
      .set("Authorization", "Basic abc");
    expect(res.status).toBe(401);
  });

  it("D2、D10 已刪除：路由不存在（404），不會再以 socialId 查身分或建立學員", async () => {
    const id = "U" + "5".repeat(32);
    const http = () => request(t.app.getHttpServer() as import("http").Server);
    expect((await http().get(`/view/${id}`)).status).toBe(404);
    expect(
      (await http().post(`/trainee/info/${id}`).send(TRAINEE_BODY)).status,
    ).toBe(404);
    expect(
      (
        await http()
          .post(`/trainee/info/${id}`)
          .set("Authorization", `Bearer ${t.token("pending")}`)
          .send(TRAINEE_BODY)
      ).status,
    ).toBe(404);
  });

  it.each(["founder", "coach"] as const)(
    "D9（%s）回應每筆的 key 集合正好是 bound、coachType、id、name，遞迴檢查不含 socialId 的欄位與值",
    async (role) => {
      const secret = "U" + "4".repeat(32);
      t.world.repos.Coach.find.mockResolvedValueOnce([
        {
          id: 3,
          name: "C",
          coachType: "Team",
          socialId: secret,
          inviteToken: "tok",
          extra: "x",
        },
        { id: 4, name: "D", coachType: "Team", socialId: "" },
        { id: 5, name: "E", coachType: "Team", socialId: null },
      ]);
      const res = await request(t.app.getHttpServer() as import("http").Server)
        .get("/coaches")
        .set("Authorization", `Bearer ${t.token(role)}`);
      expect(res.status).toBe(200);
      for (const item of res.body as object[]) {
        expect(Object.keys(item).sort()).toEqual([
          "bound",
          "coachType",
          "id",
          "name",
        ]);
      }
      expect(res.body).toEqual([
        { id: 3, name: "C", coachType: "Team", bound: true },
        { id: 4, name: "D", coachType: "Team", bound: false },
        { id: 5, name: "E", coachType: "Team", bound: false },
      ]);
      const json = JSON.stringify(res.body);
      expect(json).not.toContain("socialId");
      expect(json).not.toContain(secret);
      expect(json).not.toContain("inviteToken");
    },
  );

  it("簽發之後帳號才變成多筆命中或被停用：401", async () => {
    const sub = "U" + "7".repeat(32);
    t.world.rows.set(sub, [...ROWS(["coach"]), ...ROWS(["trainee"])]);
    const res = await request(t.app.getHttpServer() as import("http").Server)
      .get("/coaches")
      .set("Authorization", `Bearer ${t.tokenFor(sub)}`);
    expect(res.status).toBe(401);

    t.world.rows.set(sub, [
      { table: "coach", id: 3, coachType: "Team", name: "x", deleted: true },
    ]);
    const res2 = await request(t.app.getHttpServer() as import("http").Server)
      .get("/coaches")
      .set("Authorization", `Bearer ${t.tokenFor(sub)}`);
    expect(res2.status).toBe(401);
  });

  describe("S：只限本人", () => {
    const bearer = (role: keyof typeof SUBS) => `Bearer ${t.token(role)}`;
    const http = () => request(t.app.getHttpServer() as import("http").Server);

    it("學員讀取、修改、查簽到紀錄：他人的 id 一律 403", async () => {
      expect(
        (
          await http()
            .get("/trainee/info/10")
            .set("Authorization", bearer("trainee"))
        ).status,
      ).toBe(403);
      expect(
        (
          await http()
            .patch("/trainee/info/10")
            .set("Authorization", bearer("trainee"))
            .send(TRAINEE_BODY)
        ).status,
      ).toBe(403);
      expect(
        (
          await http()
            .get("/trainingRecord?trainee=10&page=1")
            .set("Authorization", bearer("trainee"))
        ).status,
      ).toBe(403);
    });

    it("學員查簽到紀錄缺少或非法參數：400（授權檢查之後）", async () => {
      const get = (q: string) =>
        http()
          .get(`/trainingRecord${q}`)
          .set("Authorization", bearer("trainee"));
      expect((await get("")).status).toBe(400);
      expect((await get("?trainee=9")).status).toBe(400);
      expect((await get("?page=1")).status).toBe(400);
      expect((await get("?trainee=9&page=0")).status).toBe(400);
      expect((await get("?trainee=9&page=1001")).status).toBe(400);
      expect((await get("?trainee=9&page=1")).status).toBeLessThan(300);
      expect((await get("?trainee=9&page=1000")).status).toBeLessThan(300);
    });

    it("學員 D4 回應不含 note、lineDisplayName、canEdit", async () => {
      t.world.traineeOne = {
        id: 9,
        name: "學員",
        note: "教練備註",
        lineDisplayName: "小明",
        trainingPlan: [],
      };
      const res = await http()
        .get("/trainee/info/9")
        .set("Authorization", bearer("trainee"));
      expect(res.status).toBe(200);
      const body = res.body as Record<string, unknown>;
      for (const key of ["note", "lineDisplayName", "canEdit"]) {
        expect(body).not.toHaveProperty(key);
      }
      expect(JSON.stringify(body)).not.toContain("教練備註");
      expect(JSON.stringify(body)).not.toContain("小明");
    });

    it("學員 D11 帶 note → 403；帶 lineDisplayName → 400；註冊帶 note → 400", async () => {
      const patch = (payload: object) =>
        http()
          .patch("/trainee/info/9")
          .set("Authorization", bearer("trainee"))
          .send(payload);
      expect((await patch({ ...TRAINEE_BODY, note: "x" })).status).toBe(403);
      expect((await patch({ note: null })).status).toBe(403);
      expect(
        (await patch({ ...TRAINEE_BODY, lineDisplayName: "名稱" })).status,
      ).toBe(400);
      expect(t.world.repos.Trainee.update).not.toHaveBeenCalled();
      const register = await http()
        .post("/trainee/me")
        .set("Authorization", bearer("pending"))
        .send({ ...TRAINEE_BODY, note: "x" });
      expect(register.status).toBe(400);
    });

    it('D11：coach／founder 帶 lineDisplayName → 400；學員帶 { note: "" } → 403 且不更新', async () => {
      const patch = (role: keyof typeof SUBS, payload: object) =>
        http()
          .patch("/trainee/info/9")
          .set("Authorization", bearer(role))
          .send(payload);
      t.world.repos.Trainee.update.mockClear();
      for (const role of ["coach", "founder"] as const) {
        expect((await patch(role, { lineDisplayName: "名稱" })).status).toBe(
          400,
        );
        expect((await patch(role, { lineDisplayName: "" })).status).toBe(400);
      }
      expect((await patch("trainee", { note: "" })).status).toBe(403);
      expect(t.world.repos.Trainee.update).not.toHaveBeenCalled();
    });

    it("pending 註冊帶 lineDisplayName → 400", async () => {
      const res = await http()
        .post("/trainee/me")
        .set("Authorization", bearer("pending"))
        .send({ ...TRAINEE_BODY, lineDisplayName: "名稱" });
      expect(res.status).toBe(400);
    });

    it("D4／D8：coach、founder 的回應有 note、lineDisplayName；D4 有 canEdit，D8 沒有", async () => {
      const entity = {
        id: 9,
        name: "學員",
        note: "教練備註",
        lineDisplayName: "小明",
        trainingPlan: [],
      };
      t.world.traineeOne = entity;
      t.world.traineeMany = [entity];
      t.world.scopeCount = 1;
      for (const role of ["coach", "founder"] as const) {
        const d4 = await http()
          .get("/trainee/info/9")
          .set("Authorization", bearer(role));
        expect(d4.status).toBe(200);
        expect(d4.body).toMatchObject({
          note: "教練備註",
          lineDisplayName: "小明",
          canEdit: true,
        });
        const d8 = await http()
          .get("/trainees")
          .set("Authorization", bearer(role));
        expect(d8.status).toBe(200);
        const [row] = d8.body as Array<Record<string, unknown>>;
        expect(row).toMatchObject({
          note: "教練備註",
          lineDisplayName: "小明",
        });
        expect(row).not.toHaveProperty("canEdit");
      }
    });

    it("教練只能取自己的 D3、D7；Founder 不受限", async () => {
      for (const path of ["/coach/info/4", "/coach/4/yearlySummary"]) {
        expect(
          (await http().get(path).set("Authorization", bearer("coach"))).status,
        ).toBe(403);
        expect(
          (await http().get(path).set("Authorization", bearer("founder")))
            .status,
        ).toBeLessThan(300);
      }
    });
  });

  describe("Sc：教練讀寫範圍", () => {
    const http = () => request(t.app.getHttpServer() as import("http").Server);
    const coach = () => `Bearer ${t.token("coach")}`;

    it("範圍外的學員：D4、D14 讀取都是 403；範圍內 200", async () => {
      t.world.scopeCount = 0;
      expect(
        (await http().get("/trainee/info/9").set("Authorization", coach()))
          .status,
      ).toBe(403);
      expect(
        (
          await http()
            .get("/trainingRecord?trainee=9&page=1")
            .set("Authorization", coach())
        ).status,
      ).toBe(403);
      t.world.scopeCount = 1;
      expect(
        (await http().get("/trainee/info/9").set("Authorization", coach()))
          .status,
      ).toBe(200);
      expect(
        (
          await http()
            .get("/trainingRecord?trainee=9&page=1")
            .set("Authorization", coach())
        ).status,
      ).toBe(200);
    });

    it("只因團課進入範圍的教練寫入 D11：403（寫入範圍只看「有本人計畫」）", async () => {
      // 讀取範圍成立（scopeCount=1 會讓 QB 回 1），但寫入檢查使用的是另一個條件片段：
      // 這裡讓所有 QB 回 0 來模擬「沒有本人計畫」
      t.world.scopeCount = 0;
      const res = await http()
        .patch("/trainee/info/9")
        .set("Authorization", coach())
        .send(TRAINEE_BODY);
      expect(res.status).toBe(403);
      t.world.scopeCount = 1;
      const ok = await http()
        .patch("/trainee/info/9")
        .set("Authorization", coach())
        .send(TRAINEE_BODY);
      expect(ok.status).toBe(200);
    });

    it("沒有權限與資源不存在回相同的 403 與固定訊息", async () => {
      t.world.scopeCount = 0;
      const a = await http()
        .get("/trainee/info/9")
        .set("Authorization", coach());
      const b = await http()
        .get("/trainee/info/2147483647")
        .set("Authorization", coach());
      expect(a.status).toBe(403);
      expect(b.status).toBe(403);
      expect(a.body).toEqual(b.body);
      expect(a.body.message).toBe("無權限存取此資料");
      t.world.scopeCount = 1;
    });
  });

  describe("輸入驗證（ID、body）", () => {
    const http = () => request(t.app.getHttpServer() as import("http").Server);
    const founder = () => `Bearer ${t.token("founder")}`;

    it.each([
      "0",
      "-1",
      "1.5",
      "1e2",
      "abc",
      "2147483648",
      "01",
      "%20",
      "99999999999999999999",
    ])(":id 為 %p → 400（不會變成 DB 錯誤或 500）", async (id) => {
      for (const path of [
        `/trainee/info/${id}`,
        `/coach/info/${id}`,
        `/coach/${id}/yearlySummary`,
      ]) {
        const res = await http().get(path).set("Authorization", founder());
        expect(res.status).toBe(400);
      }
      expect(
        (
          await http()
            .delete(`/trainingRecord/${id}`)
            .set("Authorization", founder())
        ).status,
      ).toBe(400);
    });

    it("最大合法值 2147483647 可通過", async () => {
      const res = await http()
        .get("/trainee/info/2147483647")
        .set("Authorization", founder());
      expect(res.status).toBe(200);
    });

    it.each([
      ["小數", 1.5],
      ["0", 0],
      ["負數", -3],
      ["超出上限", 2147483648],
      ["字串", "abc"],
    ])("body 中的關聯 ID 為 %s → 400", async (_n, bad) => {
      for (const [path, body, method] of [
        ["/trainingPlan", { ...PLAN_BODY, trainee: bad }, "post"],
        ["/trainingPlan", { ...PLAN_BODY, coach: bad }, "post"],
        ["/trainingRecord", { trainee: bad, trainingPlan: 5 }, "post"],
        ["/trainingRecord", { trainee: 9, trainingPlan: bad }, "post"],
        [
          "/trainingRecord",
          { trainee: 9, trainingPlan: 5, openingCourse: bad },
          "post",
        ],
        ["/trainingRecord/5", { trainingPlan: bad }, "patch"],
        ["/openingCourse", { ...COURSE_BODY, coach: bad }, "post"],
      ] as const) {
        const res = await http()
          [method](path)
          .set("Authorization", founder())
          .send(body);
        expect(res.status).toBe(400);
      }
    });

    it("openingCourse 可以是 null；editor 不在 body（由 principal 決定）", async () => {
      const res = await http()
        .post("/trainingRecord")
        .set("Authorization", founder())
        .send({ trainee: 9, trainingPlan: 5, openingCourse: null });
      expect(res.status).toBeLessThan(300);
    });

    it("字串超過長度上限 → 400", async () => {
      const long = "x".repeat(1000);
      const cases = [
        ["post", "/openingCourse", { ...COURSE_BODY, name: long }],
        ["post", "/openingCourse", { ...COURSE_BODY, note: long }],
        ["post", "/openingCourse", { ...COURSE_BODY, start: long }],
        ["post", "/openingCourse", { ...COURSE_BODY, end: long }],
        ["patch", "/trainee/info/9", { ...TRAINEE_BODY, name: long }],
        ["patch", "/trainee/info/9", { ...TRAINEE_BODY, note: long }],
        ["post", "/trainingPlan", { ...PLAN_BODY, note: long }],
        [
          "post",
          "/trainingPlan",
          {
            ...PLAN_BODY,
            trainingTimeSlot: [
              { dayOfWeek: "Monday", start: long, end: "11:00" },
            ],
          },
        ],
        [
          "post",
          "/trainingPlan",
          {
            ...PLAN_BODY,
            trainingTimeSlot: [
              { dayOfWeek: "Monday", start: "10:00", end: long },
            ],
          },
        ],
      ] as const;
      for (const [method, path, body] of cases) {
        const res = await http()
          [method](path)
          .set("Authorization", founder())
          .send(body);
        expect(res.status).toBe(400);
      }
    });

    it("D11 的 body 帶 socialId／id：不生效（被 whitelist 移除，不會 400）", async () => {
      const res = await http()
        .patch("/trainee/info/9")
        .set("Authorization", founder())
        .send({
          ...TRAINEE_BODY,
          socialId: "U" + "9".repeat(32),
          id: 77,
          deletedDate: "x",
        });
      expect(res.status).toBe(200);
      const repo = t.world.repos.Trainee;
      // 找不到學員時不會更新；這裡只確認沒有任何 update 帶到 socialId／id
      for (const call of repo.update.mock.calls) {
        expect(JSON.stringify(call)).not.toContain("socialId");
        expect(JSON.stringify(call)).not.toContain("77");
      }
    });
  });

  describe("D8 與 D14／D4 使用同一個 coachReadScope 片段", () => {
    it("教練 D8 的過濾條件與 assertCanReadTrainee 的條件為同一段 SQL", async () => {
      const http = () =>
        request(t.app.getHttpServer() as import("http").Server);
      t.world.traineeQbs.length = 0;
      await http()
        .get("/trainees")
        .set("Authorization", `Bearer ${t.token("coach")}`);
      await http()
        .get("/trainingRecord?trainee=9&page=1")
        .set("Authorization", `Bearer ${t.token("coach")}`);
      const scopes = t.world.traineeQbs.flatMap((qb) =>
        qb.calls
          .filter((c) => c.method === "andWhere")
          .map((c) => c.args[0] as string)
          .filter((sql) => sql.includes('"scopePlan"')),
      );
      expect(scopes.length).toBeGreaterThanOrEqual(2);
      expect(new Set(scopes).size).toBe(1);
    });
  });
});

function ROWS(roles: Array<"coach" | "trainee">) {
  return roles.map((r) =>
    r === "coach"
      ? {
          table: "coach" as const,
          id: 3,
          coachType: "Team",
          name: "x",
          deleted: false,
        }
      : {
          table: "trainee" as const,
          id: 9,
          coachType: null,
          name: "y",
          deleted: false,
        },
  );
}
