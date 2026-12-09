/* eslint-disable @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment -- jest mock 的呼叫參數為 any */
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Logger,
  ServiceUnavailableException,
} from "@nestjs/common";
import { chain } from "../../test/test-app";
import { registerSrcAlias } from "../../test/src-alias";
import type { Principal } from "../auth/principal";
import { CoachType, PlanType } from "../enums/enum-constant";
import { AccessPolicyService } from "./access-policy.service";

// plan-quota helper 全部以 jest.fn 取代（預設行為見 beforeEach）；鎖住的列只有純量欄位，沒有任何關聯
jest.mock("../utils/plan-quota", () => {
  const get =
    (name: string) =>
    (...args: unknown[]) =>
      // eslint-disable-next-line @typescript-eslint/no-unsafe-return, @typescript-eslint/no-explicit-any
      (globalThis as any).__quotaMock[name](...args);
  return new Proxy({}, { get: (_t, prop: string) => get(prop) });
});

registerSrcAlias();
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { DataService } = require("./data.service") as {
  DataService: typeof import("./data.service").DataService;
};

const LEAK = "U" + "9".repeat(32);

const founder: Principal = {
  role: "founder",
  coachId: 1,
  coachType: CoachType.Founder,
  name: "F",
};
const coach: Principal = {
  role: "coach",
  coachId: 3,
  coachType: CoachType.Team,
  name: "C",
};
const traineeP: Principal = { role: "trainee", traineeId: 9, name: "T" };

type Repo = Record<string, jest.Mock>;
const repo = (extra: Repo = {}): Repo => ({
  findOne: jest.fn().mockResolvedValue(null),
  findOneBy: jest.fn().mockResolvedValue(null),
  find: jest.fn().mockResolvedValue([]),
  exists: jest.fn().mockResolvedValue(false),
  update: jest.fn().mockResolvedValue({ affected: 1 }),
  softDelete: jest.fn().mockResolvedValue({ affected: 1 }),
  save: jest.fn((v: unknown) => Promise.resolve({ id: 100, ...(v as object) })),
  create: jest.fn((v: unknown) => v),
  ...extra,
});

// 洩漏檢查用：socialId／inviteToken 放在實體的各個層級
const dirtyCoach = (id: number, name: string) => ({
  id,
  name,
  coachType: CoachType.Team,
  socialId: LEAK,
  inviteToken: "hash-" + LEAK,
});

describe("DataService：授權、映射與寫入一致性（T4／T5）", () => {
  let traineeRepo: Repo;
  let coachRepo: Repo;
  let planRepo: Repo;
  let recordRepo: Repo;
  let slotRepo: Repo;
  let courseRepo: Repo;
  let scopeCount: number;
  let traineeQbs: Array<ReturnType<typeof chain>>;
  let recordQbs: Array<ReturnType<typeof chain>>;
  let traineeOne: unknown;
  let traineeMany: unknown[];
  let recordMany: unknown[];
  let recordCount: number;
  let logs: string[];
  let transaction: jest.Mock;
  let managerQuery: jest.Mock;
  let service: InstanceType<typeof DataService>;
  /** 計畫 id → 鎖住的列的 planType（預設 PrivateTraining） */
  let lockedPlanType: Record<number, PlanType>;
  let lockedQuota: Record<number, number>;
  let recordFk: {
    trainingPlan: number | null;
    trainee: number | null;
    openingCourse: number | null;
    deletedDate: Date | null;
  };
  let quotaMock: Record<string, jest.Mock>;

  beforeEach(() => {
    lockedPlanType = {};
    lockedQuota = {};
    recordFk = {
      trainingPlan: 5,
      trainee: 9,
      openingCourse: null,
      deletedDate: null,
    };
    quotaMock = {
      lockPlansForUpdate: jest.fn((_m: unknown, ids: number[]) =>
        Promise.resolve(
          new Map(
            Array.from(new Set(ids))
              .sort((a, b) => a - b)
              .map((id) => [
                id,
                {
                  id,
                  quota: lockedQuota[id] ?? 10,
                  planType: lockedPlanType[id] ?? PlanType.PrivateTraining,
                  start: null,
                  end: null,
                  deletedDate: null,
                },
              ]),
          ),
        ),
      ),
      readRecordFk: jest.fn((_m: unknown, id: number) =>
        Promise.resolve({ id, ...recordFk }),
      ),
      lockRecordForUpdate: jest.fn((_m: unknown, id: number) =>
        Promise.resolve({ id, ...recordFk }),
      ),
      countActiveRecords: jest.fn().mockResolvedValue(0),
      recomputePlanDates: jest.fn().mockResolvedValue(undefined),
    };
    (globalThis as unknown as { __quotaMock: unknown }).__quotaMock = quotaMock;
    scopeCount = 1;
    traineeQbs = [];
    recordQbs = [];
    traineeOne = null;
    traineeMany = [];
    recordMany = [];
    recordCount = 0;
    logs = [];
    jest.spyOn(Logger.prototype, "log").mockImplementation((m: unknown) => {
      logs.push(m as string);
    });
    jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    traineeRepo = repo({
      createQueryBuilder: jest.fn(() => {
        const qb = chain({
          getOne: () => traineeOne,
          getMany: () => traineeMany,
          getCount: () => scopeCount,
        });
        traineeQbs.push(qb);
        return qb;
      }),
    });
    recordRepo = repo({
      createQueryBuilder: jest.fn(() => {
        const qb = chain({
          getMany: () => recordMany,
          getCount: () => recordCount,
        });
        recordQbs.push(qb);
        return qb;
      }),
    });
    coachRepo = repo();
    planRepo = repo();
    slotRepo = repo();
    courseRepo = repo({
      createQueryBuilder: jest.fn(() => chain({ getMany: () => [] })),
    });
    // 交易 manager 的 repository 與注入的是同一組 mock，方便沿用既有的斷言
    const byName: Record<string, Repo> = {
      Trainee: traineeRepo,
      Coach: coachRepo,
      TrainingPlan: planRepo,
      TrainingRecord: recordRepo,
      TrainingTimeSlot: slotRepo,
      OpeningCourse: courseRepo,
    };
    managerQuery = jest.fn().mockResolvedValue([]);
    const manager = {
      getRepository: (entity: { name: string }) => byName[entity.name],
      query: managerQuery,
    };
    transaction = jest.fn((work: (m: unknown) => unknown) => work(manager));
    service = new DataService(
      traineeRepo as never,
      coachRepo as never,
      planRepo as never,
      recordRepo as never,
      slotRepo as never,
      courseRepo as never,
      null,
      repo() as never,
      repo() as never,
      { query: jest.fn(), transaction } as never,
      new AccessPolicyService(traineeRepo as never),
    );
  });
  afterEach(() => jest.restoreAllMocks());

  const callsOf = (qb: ReturnType<typeof chain>, method: string) =>
    qb.calls.filter((c) => c.method === method);

  describe("D14 查詢層過濾後才分頁", () => {
    const visibleFragment = (qb: ReturnType<typeof chain>) =>
      callsOf(qb, "andWhere").find((c) =>
        (c.args[0] as string).includes("visibleCoachId"),
      );

    it("一般教練：WHERE 帶 recordBelongsToCoach（三種軟刪除條件都明寫），且在 getCount 與 skip/take 之前", async () => {
      recordCount = 5;
      await service.getTrainingRecords({ trainee: 9, page: 1 }, coach);
      const qb = recordQbs[0];
      const fragment = visibleFragment(qb);
      expect(fragment).toBeDefined();
      const sql = fragment.args[0] as string;
      expect(sql).toContain('"trainingRecord"."deletedDate" IS NULL');
      expect(sql).toContain('"trainingPlan"."deletedDate" IS NULL');
      expect(sql).toContain('"openingCourse"."deletedDate" IS NULL');
      expect(sql).toContain("GroupFitness");
      expect(fragment.args[1]).toEqual({ visibleCoachId: 3 });

      const order = qb.calls.map((c) => c.method);
      const where = order.indexOf("andWhere");
      expect(where).toBeGreaterThan(-1);
      expect(where).toBeLessThan(order.indexOf("getCount"));
      expect(order.indexOf("getCount")).toBeLessThan(order.indexOf("skip"));
      expect(order.indexOf("skip")).toBeLessThan(order.indexOf("getMany"));
    });

    it("totalPages 只反映可見紀錄：count 為 5 時 totalPages 為 1", async () => {
      recordCount = 5;
      const result = await service.getTrainingRecords(
        { trainee: 9, page: 1 },
        coach,
      );
      expect(result.totalPages).toBe(1);
      recordCount = 61;
      expect(
        (await service.getTrainingRecords({ trainee: 9, page: 1 }, coach))
          .totalPages,
      ).toBe(3);
    });

    it.each([
      ["Founder", founder],
      ["學員本人", traineeP],
    ])("%s：維持現行查詢，不加可見性條件", async (_n, principal) => {
      await service.getTrainingRecords({ trainee: 9, page: 1 }, principal);
      expect(visibleFragment(recordQbs[0])).toBeUndefined();
    });

    it("授權檢查先於查詢：範圍外 403 時不查簽到紀錄", async () => {
      scopeCount = 0;
      await expect(
        service.getTrainingRecords({ trainee: 9, page: 1 }, coach),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(recordRepo.createQueryBuilder).not.toHaveBeenCalled();
    });

    it("學員查別人 → 403，不查 DB", async () => {
      await expect(
        service.getTrainingRecords({ trainee: 10, page: 1 }, traineeP),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(traineeRepo.createQueryBuilder).not.toHaveBeenCalled();
      expect(recordRepo.createQueryBuilder).not.toHaveBeenCalled();
    });

    it("回應映射：保留 editor 與開課的名稱，不含 socialId", async () => {
      recordMany = [
        {
          id: 1,
          createdDate: new Date("2026-12-01T00:00:00Z"),
          trainingPlan: {
            id: 5,
            planType: PlanType.GroupFitness,
            quota: 10,
            note: "不應出現",
            coach: dirtyCoach(3, "C"),
          },
          editor: dirtyCoach(1, "F"),
          openingCourse: {
            id: 7,
            name: "團課",
            dayOfWeek: "Monday",
            start: "10:00",
            end: "11:00",
            note: "不應出現",
            coach: dirtyCoach(3, "C"),
          },
        },
      ];
      recordCount = 1;
      const result = await service.getTrainingRecords(
        { trainee: 9, page: 1 },
        traineeP,
      );
      expect(result.data[0]).toEqual({
        id: 1,
        createdDate: new Date("2026-12-01T00:00:00Z"),
        trainingPlan: {
          id: 5,
          planType: "GroupFitness",
          coach: { id: 3, name: "C" },
        },
        editor: { id: 1, name: "F" },
        openingCourse: {
          id: 7,
          name: "團課",
          dayOfWeek: "Monday",
          start: "10:00",
          end: "11:00",
          coach: { id: 3, name: "C" },
        },
      });
      expect(JSON.stringify(result)).not.toContain(LEAK);
      expect(JSON.stringify(result)).not.toContain("socialId");
      expect(JSON.stringify(result)).not.toContain("inviteToken");
    });
  });

  describe("D4／D8：一般教練的計畫過濾與團課計畫外殼", () => {
    const record = (id: number, over: Record<string, unknown> = {}) => ({
      id,
      createdDate: new Date(),
      openingCourse: null,
      ...over,
    });
    const traineeEntity = () => ({
      id: 9,
      socialId: LEAK,
      name: "學員",
      gender: "Male",
      birthday: "2000-01-01",
      phone: "0912-345-678",
      height: 170,
      weight: 60,
      note: "學員備註",
      trainingPlan: [
        {
          id: 1,
          planType: PlanType.PrivateTraining,
          quota: 10,
          note: "本人私教",
          start: null,
          end: null,
          coach: dirtyCoach(3, "C"),
          editor: dirtyCoach(1, "F"),
          trainingTimeSlot: [
            {
              id: 1,
              dayOfWeek: "Monday",
              start: "10:00",
              end: "11:00",
              extra: "x",
            },
          ],
          trainingRecord: [record(11), record(12)],
        },
        {
          id: 2,
          planType: PlanType.PrivateTraining,
          quota: 10,
          note: "他人私教",
          coach: dirtyCoach(4, "D"),
          editor: dirtyCoach(1, "F"),
          trainingTimeSlot: [],
          trainingRecord: [record(21)],
        },
        {
          id: 3,
          planType: PlanType.GroupFitness,
          quota: 20,
          note: "團課備註",
          coach: null,
          editor: dirtyCoach(1, "F"),
          trainingTimeSlot: [],
          // 本人授課 1 筆、他人授課 2 筆：外殼要保留全部 3 筆的 { id }
          trainingRecord: [
            record(31, { openingCourse: { id: 7, coach: dirtyCoach(3, "C") } }),
            record(32, { openingCourse: { id: 8, coach: dirtyCoach(4, "D") } }),
            record(33, { openingCourse: { id: 8, coach: dirtyCoach(4, "D") } }),
          ],
        },
        {
          id: 4,
          planType: PlanType.GroupFitness,
          quota: 20,
          note: "與本人無關的團課",
          coach: null,
          editor: dirtyCoach(1, "F"),
          trainingTimeSlot: [],
          trainingRecord: [
            record(41, { openingCourse: { id: 8, coach: dirtyCoach(4, "D") } }),
          ],
        },
        {
          id: 5,
          planType: PlanType.GroupFitness,
          quota: 20,
          note: "開課已刪除（join 後為 null）",
          coach: null,
          editor: dirtyCoach(1, "F"),
          trainingTimeSlot: [],
          trainingRecord: [record(51, { openingCourse: null })],
        },
      ],
    });

    it("D4（教練）：自己的私教是完整計畫；他人私教、與本人無關的團課不回傳；本人授課的團課是外殼", async () => {
      traineeOne = traineeEntity();
      const view = await service.getByTraineeId(9, coach);
      expect(view.trainingPlan.map((p) => p.id)).toEqual([1, 3]);

      const own = view.trainingPlan[0] as unknown as Record<string, unknown>;
      expect(own.note).toBe("本人私教");
      expect(own.coach).toEqual({ id: 3, name: "C" });
      expect(own.editor).toEqual({ id: 1, name: "F" });
      expect(own.trainingRecord).toEqual([{ id: 11 }, { id: 12 }]);
      expect(own.trainingTimeSlot).toEqual([
        { id: 1, dayOfWeek: "Monday", start: "10:00", end: "11:00" },
      ]);

      const shell = view.trainingPlan[1] as unknown as Record<string, unknown>;
      expect(shell).toEqual({
        id: 3,
        planType: "GroupFitness",
        quota: 20,
        start: undefined,
        end: undefined,
        note: "",
        coach: null,
        trainingTimeSlot: [],
        // 筆數等於該計畫全部未刪除紀錄數，每筆只有 id
        trainingRecord: [{ id: 31 }, { id: 32 }, { id: 33 }],
      });
      expect(shell).not.toHaveProperty("editor");
    });

    it("D4（教練）：學員個資不遮蔽（決策 Q21），不含 socialId", async () => {
      traineeOne = traineeEntity();
      const view = await service.getByTraineeId(9, coach);
      expect(view).toMatchObject({
        id: 9,
        name: "學員",
        gender: "Male",
        birthday: "2000-01-01",
        phone: "0912-345-678",
        height: 170,
        weight: 60,
        note: "學員備註",
      });
      expect(JSON.stringify(view)).not.toContain("socialId");
      expect(JSON.stringify(view)).not.toContain(LEAK);
    });

    it("D4（教練）：帶 note、lineDisplayName（null 時為 null）與 canEdit（由 canWriteTrainee 決定）", async () => {
      traineeOne = { ...traineeEntity(), lineDisplayName: undefined };
      scopeCount = 1;
      const editable = await service.getByTraineeId(9, coach);
      expect(editable).toMatchObject({
        note: "學員備註",
        lineDisplayName: null,
        canEdit: true,
      });
      scopeCount = 0;
      // 讀取範圍 getCount 與寫入範圍共用同一個 mock：第一次 assertCanRead 需要通過
      const counts = [1, 0];
      traineeRepo.createQueryBuilder.mockImplementation(() => {
        const qb = chain({
          getOne: () => traineeOne,
          getCount: () => counts.shift() ?? 0,
        });
        traineeQbs.push(qb);
        return qb;
      });
      const readOnly = await service.getByTraineeId(9, coach);
      expect(readOnly).toMatchObject({ canEdit: false });
    });

    it("D4（founder）：canEdit 為 true，帶 lineDisplayName", async () => {
      traineeOne = { ...traineeEntity(), lineDisplayName: "小明" };
      const view = await service.getByTraineeId(9, founder);
      expect(view).toMatchObject({
        note: "學員備註",
        lineDisplayName: "小明",
        canEdit: true,
      });
    });

    it("D4（學員本人）：不含 note、lineDisplayName、canEdit", async () => {
      traineeOne = { ...traineeEntity(), lineDisplayName: "小明" };
      const view = await service.getByTraineeId(9, traineeP);
      expect(view).not.toHaveProperty("note");
      expect(view).not.toHaveProperty("lineDisplayName");
      expect(view).not.toHaveProperty("canEdit");
      expect(JSON.stringify(view)).not.toContain("學員備註");
      expect(JSON.stringify(view)).not.toContain("小明");
    });

    it("D8（教練）：有 lineDisplayName、沒有 canEdit", async () => {
      traineeMany = [{ ...traineeEntity(), lineDisplayName: "小明" }];
      const [view] = await service.getTrainees(coach);
      expect(view).toMatchObject({ note: "學員備註", lineDisplayName: "小明" });
      expect(view).not.toHaveProperty("canEdit");
    });

    it("D4 查不到學員時回 null，不呼叫 canWriteTrainee", async () => {
      traineeOne = null;
      const spy = jest.spyOn(AccessPolicyService.prototype, "canWriteTrainee");
      await expect(service.getByTraineeId(9, coach)).resolves.toBeNull();
      expect(spy).not.toHaveBeenCalled();
    });

    it("D4（教練）會多 join 紀錄的開課與開課教練（判斷團課歸屬）", async () => {
      traineeOne = traineeEntity();
      await service.getByTraineeId(9, coach);
      const joins = traineeQbs
        .flatMap((qb) => callsOf(qb, "leftJoinAndSelect"))
        .map((c) => c.args[0] as string);
      expect(joins).toContain("trainingRecord.openingCourse");
      expect(joins).toContain("recordCourse.coach");
    });

    it("D4（學員本人）：全部計畫、保留 editor: { id, name }（決策 Q21），不含 socialId", async () => {
      traineeOne = traineeEntity();
      const view = await service.getByTraineeId(9, traineeP);
      expect(view.trainingPlan).toHaveLength(5);
      expect(
        (view.trainingPlan[0] as unknown as { editor: unknown }).editor,
      ).toEqual({
        id: 1,
        name: "F",
      });
      expect(JSON.stringify(view)).not.toContain("socialId");
      // 學員本人不需要額外 join 開課
      const joins = traineeQbs
        .flatMap((qb) => callsOf(qb, "leftJoinAndSelect"))
        .map((c) => c.args[0] as string);
      expect(joins).not.toContain("trainingRecord.openingCourse");
    });

    it("D4（Founder）：全部計畫", async () => {
      traineeOne = traineeEntity();
      expect(
        (await service.getByTraineeId(9, founder)).trainingPlan,
      ).toHaveLength(5);
    });

    it("D4：找不到學員（Founder）維持回傳 null", async () => {
      traineeOne = null;
      await expect(service.getByTraineeId(9, founder)).resolves.toBeNull();
    });

    it("D8（教練）：以 coachReadScope 過濾學員，並對計畫套用同樣的過濾", async () => {
      traineeMany = [traineeEntity()];
      const result = await service.getTrainees(coach);
      const scope = traineeQbs
        .flatMap((qb) => callsOf(qb, "andWhere"))
        .find((c) => (c.args[0] as string).includes('"scopePlan"'));
      expect(scope).toBeDefined();
      expect(scope.args[1]).toEqual({ scopeCoachId: 3 });
      expect(result[0].trainingPlan.map((p) => p.id)).toEqual([1, 3]);
      expect(JSON.stringify(result)).not.toContain("socialId");
    });

    it.each([
      ["undefined", undefined],
      ["null", null],
      ["trainee", traineeP],
      ["pending", { role: "pending" }],
      ["freelanceCoach", { role: "freelanceCoach" }],
    ])("D8（%s）：403，不查 DB", async (_n, principal) => {
      await expect(
        service.getTrainees(principal as never),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(traineeRepo.createQueryBuilder).not.toHaveBeenCalled();
    });

    it("D8（Founder）：不加範圍條件，回傳全部計畫", async () => {
      traineeMany = [traineeEntity()];
      const result = await service.getTrainees(founder);
      const scope = traineeQbs
        .flatMap((qb) => callsOf(qb, "andWhere"))
        .find((c) => (c.args[0] as string).includes('"scopePlan"'));
      expect(scope).toBeUndefined();
      expect(result[0].trainingPlan).toHaveLength(5);
    });
  });

  describe("coachReadScope／寫入範圍的 SQL 片段", () => {
    it("讀取範圍：兩個 EXISTS；三個資料表的軟刪除條件都明寫", async () => {
      await service.getByTraineeId(9, coach);
      const scope = traineeQbs
        .flatMap((qb) => callsOf(qb, "andWhere"))
        .find((c) => (c.args[0] as string).includes('"scopePlan"'));
      const sql = scope.args[0] as string;
      expect(sql.match(/EXISTS/g)).toHaveLength(2);
      expect(sql).toContain('"scopePlan"."deletedDate" IS NULL');
      expect(sql).toContain('"scopeRecord"."deletedDate" IS NULL');
      expect(sql).toContain('"scopeRecordPlan"."deletedDate" IS NULL');
      expect(sql).toContain('"scopeCourse"."deletedDate" IS NULL');
      expect(sql).toContain("GroupFitness");
    });

    it("寫入範圍只看「有本人計畫」（不含團課紀錄的條件）", async () => {
      await service.updateTrainee(9, { name: "A" } as never, coach);
      const write = traineeQbs
        .flatMap((qb) => callsOf(qb, "andWhere"))
        .map((c) => c.args[0] as string)
        .find((sql) => sql.includes('"scopePlan"'));
      expect(write).toBeDefined();
      expect(write.match(/EXISTS/g)).toHaveLength(1);
      expect(write).not.toContain('"scopeRecord"');
    });
  });

  describe("D3、D9、D7", () => {
    it("D3：只回 { id, name, coachType }；教練只能取自己", async () => {
      coachRepo.findOneBy.mockResolvedValue(dirtyCoach(3, "C"));
      await expect(service.getByCoachId(3, coach)).resolves.toEqual({
        id: 3,
        name: "C",
        coachType: CoachType.Team,
      });
      await expect(service.getByCoachId(4, coach)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      await expect(service.getByCoachId(4, founder)).resolves.toBeDefined();
    });

    it("D9：只有 bound，不含 socialId", async () => {
      coachRepo.find.mockResolvedValue([
        dirtyCoach(1, "A"),
        { ...dirtyCoach(2, "B"), socialId: "" },
      ]);
      const result = await service.getCoaches();
      expect(result).toEqual([
        { id: 1, name: "A", coachType: "Team", bound: true },
        { id: 2, name: "B", coachType: "Team", bound: false },
      ]);
      expect(JSON.stringify(result)).not.toContain("socialId");
      expect(JSON.stringify(result)).not.toContain(LEAK);
    });

    it("D7：團課 SQL 補上開課軟刪除條件；私教 SQL 不變", async () => {
      const query = jest.fn().mockResolvedValue([]);
      planRepo.query = query;
      recordRepo.query = query;
      await service.getCoachYearlySummary(3, coach);
      const sqls = query.mock.calls.map((c) => String(c[0]));
      const group = sqls.find(
        (sql) => sql.includes("GroupFitness'") && sql.includes("OpeningCourse"),
      );
      expect(group).toContain('openingCourse."deletedDate" IS NULL');
      const priv = sqls.find((sql) => sql.includes("PrivateTraining"));
      expect(priv).not.toContain("OpeningCourse");
      expect(query.mock.calls.every((c) => (c[1] as unknown[])[0] === 3)).toBe(
        true,
      );
    });

    it("D7：教練只能取自己，查他人 403 且不查 DB", async () => {
      const query = jest.fn();
      planRepo.query = query;
      recordRepo.query = query;
      await expect(
        service.getCoachYearlySummary(4, coach),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(query).not.toHaveBeenCalled();
    });
  });

  describe("D19", () => {
    it("只回 OpeningCourseRef + note，不含 socialId", async () => {
      courseRepo.createQueryBuilder = jest.fn(() =>
        chain({
          getMany: () => [
            {
              id: 7,
              name: "團課",
              dayOfWeek: "Monday",
              start: "10:00",
              end: "11:00",
              note: "備註",
              createdDate: new Date(),
              coach: dirtyCoach(3, "C"),
            },
          ],
        }),
      );
      const result = await service.getOpeningCourse();
      expect(result).toEqual([
        {
          id: 7,
          name: "團課",
          dayOfWeek: "Monday",
          start: "10:00",
          end: "11:00",
          coach: { id: 3, name: "C" },
          note: "備註",
        },
      ]);
      expect(JSON.stringify(result)).not.toContain("socialId");
    });
  });

  describe("D11 updateTrainee：只寫入 !== undefined 的欄位", () => {
    it("只送 name、gender、phone 時，不會清掉 birthday、height、weight", async () => {
      traineeRepo.findOne.mockResolvedValue({ id: 9 });
      await service.updateTrainee(
        9,
        {
          name: "新名",
          gender: "Female",
          phone: "0911-111-111",
        } as never,
        traineeP,
      );
      expect(traineeRepo.update).toHaveBeenCalledWith(
        { id: 9 },
        { name: "新名", gender: "Female", phone: "0911-111-111" },
      );
      const values = traineeRepo.update.mock.calls[0][1];
      for (const key of ["birthday", "height", "weight"]) {
        expect(values).not.toHaveProperty(key);
      }
    });

    it("學員送 { name, note } → 403，不查學員、不呼叫 update", async () => {
      await expect(
        service.updateTrainee(
          9,
          { name: "新名", note: "x" } as never,
          traineeP,
        ),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(traineeRepo.findOne).not.toHaveBeenCalled();
      expect(traineeRepo.update).not.toHaveBeenCalled();
    });

    it("沒有寫入權限的教練送 note：在 assertCanWriteTrainee 就 403，不檢查備註權限、不查學員", async () => {
      scopeCount = 0;
      const noteSpy = jest.spyOn(
        AccessPolicyService.prototype,
        "canWriteNoteField",
      );
      await expect(
        service.updateTrainee(9, { note: "x" } as never, coach),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(noteSpy).not.toHaveBeenCalled();
      expect(traineeRepo.findOne).not.toHaveBeenCalled();
      expect(traineeRepo.update).not.toHaveBeenCalled();
    });

    it("學員送 { note: null } → 403", async () => {
      await expect(
        service.updateTrainee(9, { note: null } as never, traineeP),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(traineeRepo.update).not.toHaveBeenCalled();
    });

    it("教練送 { note: null } → 不覆寫、不呼叫 update", async () => {
      traineeRepo.findOne.mockResolvedValue({ id: 9 });
      await expect(
        service.updateTrainee(9, { note: null } as never, coach),
      ).resolves.toBe(true);
      expect(traineeRepo.update).not.toHaveBeenCalled();
    });

    it.each([
      ["coach", coach],
      ["founder", founder],
    ])("%s 可以寫入 note（含空字串）", async (_n, principal) => {
      traineeRepo.findOne.mockResolvedValue({ id: 9 });
      await service.updateTrainee(9, { note: "備註" } as never, principal);
      expect(traineeRepo.update).toHaveBeenLastCalledWith(
        { id: 9 },
        { note: "備註" },
      );
      await service.updateTrainee(9, { note: "" } as never, principal);
      expect(traineeRepo.update).toHaveBeenLastCalledWith(
        { id: 9 },
        { note: "" },
      );
    });

    it("body 中的 socialId、id 不會被寫入（allowlist 逐欄賦值）", async () => {
      traineeRepo.findOne.mockResolvedValue({ id: 9 });
      await service.updateTrainee(
        9,
        { name: "A", socialId: LEAK, id: 77, deletedDate: "x" } as never,
        founder,
      );
      const values = traineeRepo.update.mock.calls[0][1];
      expect(values).toEqual({ name: "A" });
    });

    it("沒有任何欄位時不呼叫 update（TypeORM 會因沒有值而拋錯）", async () => {
      traineeRepo.findOne.mockResolvedValue({ id: 9 });
      await expect(
        service.updateTrainee(9, {} as never, founder),
      ).resolves.toBe(true);
      expect(traineeRepo.update).not.toHaveBeenCalled();
    });

    it("教練寫入範圍外（沒有本人計畫）→ 403，不查學員、不更新", async () => {
      scopeCount = 0;
      await expect(
        service.updateTrainee(9, { name: "A" } as never, coach),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(traineeRepo.findOne).not.toHaveBeenCalled();
      expect(traineeRepo.update).not.toHaveBeenCalled();
    });
  });

  describe("D12／D13 計畫", () => {
    const body = {
      planType: PlanType.GroupFitness,
      quota: 10,
      trainee: 9,
      coach: 3,
      editor: 2,
      trainingTimeSlot: [],
    };

    it("D12：團課時 body 帶 coach 也會存成 null；editor 以 principal 為準", async () => {
      traineeRepo.findOneBy.mockResolvedValue({ id: 9 });
      coachRepo.findOneBy.mockResolvedValue({ id: 1 });
      await expect(
        service.createTrainingPlan(body as never, founder),
      ).resolves.toBe(true);
      const created = planRepo.create.mock.calls[0][0];
      expect(created.coach).toBeNull();
      expect(created.editor).toEqual({ id: 1 });
      // 只查了 editor（principal.coachId = 1），沒有為 body 的 coach: 3 查詢
      expect(coachRepo.findOneBy).toHaveBeenCalledTimes(1);
      expect(coachRepo.findOneBy).toHaveBeenCalledWith({ id: 1 });
    });

    it("D13：團課時 coach 一律 null", async () => {
      planRepo.findOne.mockResolvedValue({ id: 5, trainingTimeSlot: [] });
      coachRepo.findOne.mockResolvedValue({ id: 1 });
      await service.updateTrainingPlan(5, body as never, founder);
      expect(planRepo.update.mock.calls[0][1]).toMatchObject({ coach: null });
    });

    it("非團課時 coach 照 body 查詢", async () => {
      traineeRepo.findOneBy.mockResolvedValue({ id: 9 });
      coachRepo.findOneBy.mockImplementation(({ id }: { id: number }) =>
        Promise.resolve({ id }),
      );
      await service.createTrainingPlan(
        { ...body, planType: PlanType.PrivateTraining } as never,
        founder,
      );
      expect(planRepo.create.mock.calls[0][0].coach).toEqual({ id: 3 });
    });

    const writers = (principal: unknown) => [
      () => service.createTrainingPlan(body as never, principal as never),
      () => service.updateTrainingPlan(5, body as never, principal as never),
      () =>
        service.createTrainingRecord(
          { trainee: 9, trainingPlan: 5 } as never,
          principal as never,
        ),
      () => service.updateTrainingRecord(50, {} as never, principal as never),
    ];
    const noDbCalls = () => {
      expect(coachRepo.findOneBy).not.toHaveBeenCalled();
      expect(coachRepo.findOne).not.toHaveBeenCalled();
      expect(traineeRepo.findOneBy).not.toHaveBeenCalled();
      expect(transaction).not.toHaveBeenCalled();
    };

    it.each([
      ["undefined", undefined],
      ["null", null],
      ["coach", { ...coach }],
      ["trainee", traineeP],
      ["pending", { role: "pending" }],
      ["freelanceCoach", { role: "freelanceCoach" }],
    ])(
      "principal 為 %s（不是 founder）：D12／D13／D15／D16 一律 403，不查 DB（editor 不取自 body）",
      async (_n, principal) => {
        for (const call of writers(principal)) {
          await expect(call()).rejects.toBeInstanceOf(ForbiddenException);
        }
        noDbCalls();
      },
    );

    it.each([
      ["undefined", undefined],
      ["NaN", NaN],
      ["0", 0],
      ["負數", -1],
      ["小數", 1.5],
      ["字串", "1"],
      ["Infinity", Infinity],
    ])(
      "founder 的 coachId 為 %s：D12／D13／D15／D16 一律 400，不查 DB",
      async (_n, coachId) => {
        for (const call of writers({ ...founder, coachId })) {
          await expect(call()).rejects.toBeInstanceOf(BadRequestException);
        }
        noDbCalls();
      },
    );
  });

  describe("D15 建立紀錄的關聯一致性（3.3.3）", () => {
    const plan = (over: Record<string, unknown> = {}) => ({
      id: 5,
      planType: PlanType.PrivateTraining,
      trainee: { id: 9 },
      ...over,
    });
    beforeEach(() => {
      traineeRepo.findOneBy.mockResolvedValue({ id: 9 });
      coachRepo.findOneBy.mockResolvedValue({ id: 1 });
      planRepo.findOne.mockResolvedValue(plan());
    });

    it("計畫屬於其他學員 → 400，不寫入", async () => {
      planRepo.findOne.mockResolvedValue(plan({ trainee: { id: 10 } }));
      await expect(
        service.createTrainingRecord(
          { trainee: 9, trainingPlan: 5 } as never,
          founder,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(recordRepo.save).not.toHaveBeenCalled();
    });

    it("非團課計畫指定開課 → 400", async () => {
      await expect(
        service.createTrainingRecord(
          { trainee: 9, trainingPlan: 5, openingCourse: 7 } as never,
          founder,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(recordRepo.save).not.toHaveBeenCalled();
    });

    it("團課計畫指定未刪除的開課 → 成功", async () => {
      planRepo.findOne.mockResolvedValue(
        plan({ planType: PlanType.GroupFitness }),
      );
      courseRepo.findOne.mockResolvedValue({ id: 7 });
      await expect(
        service.createTrainingRecord(
          { trainee: 9, trainingPlan: 5, openingCourse: 7 } as never,
          founder,
        ),
      ).resolves.toBe(true);
      expect(recordRepo.save).toHaveBeenCalled();
    });

    it("團課計畫指定的開課已刪除（查不到）→ false", async () => {
      planRepo.findOne.mockResolvedValue(
        plan({ planType: PlanType.GroupFitness }),
      );
      courseRepo.findOne.mockResolvedValue(null);
      await expect(
        service.createTrainingRecord(
          { trainee: 9, trainingPlan: 5, openingCourse: 7 } as never,
          founder,
        ),
      ).resolves.toBe(false);
    });

    it("非團課且 openingCourse 為 null 或不帶 → 成功；偽造 editor 無效（以 principal 為準）", async () => {
      await expect(
        service.createTrainingRecord(
          {
            trainee: 9,
            trainingPlan: 5,
            openingCourse: null,
            editor: 99,
          } as never,
          founder,
        ),
      ).resolves.toBe(true);
      expect(coachRepo.findOneBy).toHaveBeenCalledWith({ id: 1 });
      expect(coachRepo.findOneBy).not.toHaveBeenCalledWith({ id: 99 });
    });

    it("沒有 principal 時 body.editor 不生效：403，不查 DB", async () => {
      await expect(
        service.createTrainingRecord(
          { trainee: 9, trainingPlan: 5, editor: 2 } as never,
          undefined,
        ),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(coachRepo.findOneBy).not.toHaveBeenCalled();
    });
  });

  describe("D16 更新紀錄的關聯一致性與 undefined 處理（D16 既有 bug）", () => {
    const existing = (over: Record<string, unknown> = {}) => ({
      id: 50,
      trainee: { id: 9 },
      trainingPlan: { id: 5, planType: PlanType.PrivateTraining },
      openingCourse: null,
      ...over,
    });
    beforeEach(() => {
      recordRepo.findOne.mockResolvedValue(existing());
      coachRepo.findOneBy.mockResolvedValue({ id: 1 });
    });

    it("不帶 trainingPlan：維持原計畫，且絕不以 undefined 查詢計畫", async () => {
      await expect(
        service.updateTrainingRecord(
          50,
          { editor: 1, date: undefined } as never,
          founder,
        ),
      ).resolves.toBe(true);
      expect(planRepo.findOne).not.toHaveBeenCalled();
      expect(planRepo.findOneBy).not.toHaveBeenCalled();
      const values = recordRepo.update.mock.calls[0][1];
      expect(values).not.toHaveProperty("trainingPlan");
    });

    it("帶了 trainingPlan，且屬於同一位學員 → 更新", async () => {
      planRepo.findOne.mockResolvedValue({
        id: 6,
        planType: PlanType.PrivateTraining,
        trainee: { id: 9 },
      });
      await expect(
        service.updateTrainingRecord(50, { trainingPlan: 6 } as never, founder),
      ).resolves.toBe(true);
      expect(recordRepo.update.mock.calls[0][1]).toMatchObject({
        trainingPlan: {
          id: 6,
          planType: PlanType.PrivateTraining,
          trainee: { id: 9 },
        },
      });
    });

    it("改掛到其他學員的計畫 → 400，不更新", async () => {
      planRepo.findOne.mockResolvedValue({
        id: 6,
        planType: PlanType.PrivateTraining,
        trainee: { id: 10 },
      });
      await expect(
        service.updateTrainingRecord(50, { trainingPlan: 6 } as never, founder),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(recordRepo.update).not.toHaveBeenCalled();
    });

    it("非團課計畫指定開課 → 400", async () => {
      courseRepo.findOne.mockResolvedValue({ id: 7 });
      await expect(
        service.updateTrainingRecord(
          50,
          { openingCourse: 7 } as never,
          founder,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it("團課計畫指定未刪除的開課 → 成功", async () => {
      lockedPlanType[5] = PlanType.GroupFitness;
      courseRepo.findOne.mockResolvedValue({ id: 7 });
      await expect(
        service.updateTrainingRecord(
          50,
          { openingCourse: 7 } as never,
          founder,
        ),
      ).resolves.toBe(true);
      expect(recordRepo.update.mock.calls[0][1]).toMatchObject({
        openingCourse: { id: 7 },
      });
    });

    it("原紀錄有開課、改掛到非團課計畫又沒有帶 openingCourse → 清為 null（不回 400）；明確帶 null 也成功", async () => {
      lockedPlanType[5] = PlanType.GroupFitness;
      recordFk.openingCourse = 7;
      planRepo.findOne.mockResolvedValue({
        id: 6,
        planType: PlanType.PrivateTraining,
        trainee: { id: 9 },
      });
      await expect(
        service.updateTrainingRecord(50, { trainingPlan: 6 } as never, founder),
      ).resolves.toBe(true);
      expect(recordRepo.update.mock.calls[0][1]).toHaveProperty(
        "openingCourse",
        null,
      );
      await expect(
        service.updateTrainingRecord(
          50,
          { trainingPlan: 6, openingCourse: null } as never,
          founder,
        ),
      ).resolves.toBe(true);
    });

    it("非團課計畫上殘留的開課，在沒有改計畫時不阻擋一般編輯", async () => {
      recordFk.openingCourse = 7;
      await expect(
        service.updateTrainingRecord(50, { editor: 1 } as never, founder),
      ).resolves.toBe(true);
      expect(recordRepo.update.mock.calls[0][1]).toHaveProperty(
        "openingCourse",
        null,
      );
    });

    it("偽造 editor 無效：一律以 principal.coachId 為準", async () => {
      await service.updateTrainingRecord(50, { editor: 99 } as never, founder);
      expect(coachRepo.findOneBy).toHaveBeenCalledWith({ id: 1 });
      expect(coachRepo.findOneBy).not.toHaveBeenCalledWith({ id: 99 });
    });

    it("紀錄不存在 → false", async () => {
      quotaMock.readRecordFk.mockResolvedValue(null);
      await expect(
        service.updateTrainingRecord(50, {} as never, founder),
      ).resolves.toBe(false);
    });
  });

  describe("第二輪審查修正", () => {
    const planWith = (over: Record<string, unknown> = {}) => ({
      id: 1,
      planType: PlanType.GroupFitness,
      quota: 1,
      note: "n",
      coach: dirtyCoach(3, "C"),
      editor: null,
      trainingTimeSlot: [],
      trainingRecord: [],
      ...over,
    });

    it("planForCoach：團課計畫的 coach 欄位是本人也不給完整計畫（只靠開課教練）", async () => {
      traineeOne = {
        id: 9,
        name: "學員",
        trainingPlan: [planWith({ id: 1 }), planWith({ id: 2 })],
      };
      const view = await service.getByTraineeId(9, coach);
      expect(view.trainingPlan).toEqual([]);
    });

    it("planForCoach：本人授課的團課紀錄 → 外殼（不含 note、coach、editor）", async () => {
      traineeOne = {
        id: 9,
        name: "學員",
        trainingPlan: [
          planWith({
            trainingRecord: [
              {
                id: 31,
                openingCourse: { id: 7, coach: dirtyCoach(3, "C") },
              },
            ],
          }),
        ],
      };
      const view = await service.getByTraineeId(9, coach);
      expect(view.trainingPlan).toHaveLength(1);
      expect(view.trainingPlan[0]).toMatchObject({ note: "", coach: null });
      expect(view.trainingPlan[0]).not.toHaveProperty("editor");
    });

    it("principal 沒有 coachId 的教練：D4 視為不符（不會因 undefined === undefined 放行）", async () => {
      traineeOne = {
        id: 9,
        name: "學員",
        trainingPlan: [
          planWith({
            planType: PlanType.PrivateTraining,
            coach: { id: undefined, name: "?" },
          }),
        ],
      };
      // 存取檢查本身就會拒絕沒有 coachId 的教練
      await expect(
        service.getByTraineeId(9, { role: "coach" } as Principal),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it("D8／D14：一般教練沒有數字 coachId → 403，不查 DB", async () => {
      const broken = { role: "coach" } as Principal;
      await expect(service.getTrainees(broken)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      await expect(
        service.getTrainingRecords({ trainee: 9, page: 1 } as never, broken),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it("toRecordView：只有團課紀錄才輸出 openingCourse", async () => {
      const course = { id: 7, name: "課", coach: dirtyCoach(3, "C") };
      const mk = (planType: PlanType) => ({
        id: 1,
        createdDate: new Date(),
        trainingPlan: { id: 5, planType, coach: dirtyCoach(3, "C") },
        editor: null,
        openingCourse: course,
      });
      recordMany = [mk(PlanType.PrivateTraining), mk(PlanType.GroupFitness)];
      recordCount = 2;
      const result = await service.getTrainingRecords(
        { trainee: 9, page: 1 } as never,
        founder,
      );
      expect(result.data[0].openingCourse).toBeNull();
      expect(result.data[1].openingCourse).toMatchObject({ id: 7 });
    });

    it("寫入範圍的 SQL 排除 GroupFitness 計畫", async () => {
      await service.updateTrainee(9, { name: "A" } as never, coach);
      const write = traineeQbs
        .flatMap((qb) => callsOf(qb, "andWhere"))
        .map((c) => c.args[0] as string)
        .find((sql) => sql.includes('"scopePlan"'));
      expect(write).toContain(`"scopePlan"."planType" <> 'GroupFitness'`);
    });

    it("D11：null 與 undefined 一樣不覆寫", async () => {
      traineeRepo.findOne.mockResolvedValue({ id: 9 });
      await service.updateTrainee(
        9,
        { name: null, phone: "0912-345-678", note: null } as never,
        founder,
      );
      expect(traineeRepo.update).toHaveBeenCalledWith(
        { id: 9 },
        { phone: "0912-345-678" },
      );
    });

    it("D11：全部都是 null → 不呼叫 update", async () => {
      traineeRepo.findOne.mockResolvedValue({ id: 9 });
      await expect(
        service.updateTrainee(9, { name: null } as never, founder),
      ).resolves.toBe(true);
      expect(traineeRepo.update).not.toHaveBeenCalled();
    });

    describe("D16 交易、鎖與關聯檢查", () => {
      beforeEach(() => {
        coachRepo.findOneBy.mockResolvedValue({ id: 1 });
      });

      it("整段在 dataSource.transaction 內：lock_timeout → 先讀 FK → 鎖計畫 → 鎖紀錄（FOR UPDATE），不再用 relation join 讀紀錄", async () => {
        await service.updateTrainingRecord(50, {} as never, founder);
        expect(transaction).toHaveBeenCalledTimes(1);
        expect(managerQuery.mock.calls[0]).toEqual([
          "SELECT set_config('lock_timeout', $1, true)",
          ["3s"],
        ]);
        const order = (m: jest.Mock) => m.mock.invocationCallOrder[0];
        expect(order(quotaMock.readRecordFk)).toBeLessThan(
          order(quotaMock.lockPlansForUpdate),
        );
        expect(order(quotaMock.lockPlansForUpdate)).toBeLessThan(
          order(quotaMock.lockRecordForUpdate),
        );
        expect(recordRepo.findOne).not.toHaveBeenCalled();
      });

      it("沒帶 date：不寫入 createdDate；帶 date 才寫入", async () => {
        await service.updateTrainingRecord(50, {} as never, founder);
        expect(recordRepo.update.mock.calls[0][1]).not.toHaveProperty(
          "createdDate",
        );
        const date = new Date("2026-01-01T00:00:00Z");
        await service.updateTrainingRecord(50, { date } as never, founder);
        expect(recordRepo.update.mock.calls[1][1]).toMatchObject({
          createdDate: date,
        });
      });

      it.each([
        ["新計畫沒有學員", { id: 6 }, { id: 9 }],
        ["紀錄沒有學員", { id: 6, trainee: { id: 9 } }, null],
        ["兩側都沒有學員（undefined === undefined）", { id: 6 }, null],
      ])("%s → 400，不更新", async (_n, nextPlan, recordTrainee) => {
        recordFk.trainee = recordTrainee;
        planRepo.findOne.mockResolvedValue({
          planType: PlanType.PrivateTraining,
          ...nextPlan,
        });
        await expect(
          service.updateTrainingRecord(
            50,
            { trainingPlan: 6 } as never,
            founder,
          ),
        ).rejects.toBeInstanceOf(BadRequestException);
        expect(recordRepo.update).not.toHaveBeenCalled();
      });

      it("鎖不到（紀錄不存在）→ false，不查其他資料", async () => {
        quotaMock.readRecordFk.mockResolvedValue(null);
        await expect(
          service.updateTrainingRecord(50, {} as never, founder),
        ).resolves.toBe(false);
        expect(coachRepo.findOneBy).not.toHaveBeenCalled();
      });
    });
  });

  describe("第三輪審查修正（D13 鎖與團課殘留、D15／D16 共享鎖、軟刪除冪等）", () => {
    const lockTimeout = { driverError: { code: "55P03" } };
    const planBody = {
      planType: PlanType.PrivateTraining,
      quota: 10,
      trainee: 9,
      coach: 3,
      editor: 2,
      trainingTimeSlot: [],
    };
    const existingPlan = (over: Record<string, unknown> = {}) => ({
      id: 5,
      planType: PlanType.PrivateTraining,
      trainee: { id: 9 },
      trainingTimeSlot: [],
      ...over,
    });

    describe("D13", () => {
      beforeEach(() => {
        planRepo.findOne.mockResolvedValue(existingPlan());
        coachRepo.findOne.mockResolvedValue({ id: 1 });
      });

      it("整段在 transaction 內，先設定 lock_timeout，再以 lockPlansForUpdate 鎖計畫列；關聯另外重新查詢（不加鎖）", async () => {
        await expect(
          service.updateTrainingPlan(5, planBody as never, founder),
        ).resolves.toBe(true);
        expect(transaction).toHaveBeenCalledTimes(1);
        expect(managerQuery.mock.calls[0][0]).toContain("lock_timeout");
        expect(quotaMock.lockPlansForUpdate.mock.calls[0][1]).toEqual([5]);
        const requery = planRepo.findOne.mock.calls[0][0];
        expect(requery.relations).toEqual(["trainingTimeSlot", "trainee"]);
        expect(requery.lock).toBeUndefined();
      });

      it("計畫不存在（鎖不到）→ false，不更新", async () => {
        quotaMock.lockPlansForUpdate.mockResolvedValue(new Map());
        await expect(
          service.updateTrainingPlan(5, planBody as never, founder),
        ).resolves.toBe(false);
        expect(planRepo.update).not.toHaveBeenCalled();
      });

      it("trainee 相同（正常編輯）→ 不查紀錄、成功", async () => {
        await expect(
          service.updateTrainingPlan(5, planBody as never, founder),
        ).resolves.toBe(true);
        expect(recordRepo.exists).not.toHaveBeenCalled();
      });

      it("trainee 不同且計畫底下有紀錄（含軟刪除）→ 400，不更新", async () => {
        recordRepo.exists.mockResolvedValue(true);
        await expect(
          service.updateTrainingPlan(
            5,
            { ...planBody, trainee: 10 } as never,
            founder,
          ),
        ).rejects.toBeInstanceOf(BadRequestException);
        expect(recordRepo.exists.mock.calls[0][0]).toMatchObject({
          where: { trainingPlan: { id: 5 } },
          withDeleted: true,
        });
        expect(planRepo.update).not.toHaveBeenCalled();
      });

      it("trainee 不同但計畫底下沒有任何紀錄 → 不擋", async () => {
        recordRepo.exists.mockResolvedValue(false);
        await expect(
          service.updateTrainingPlan(
            5,
            { ...planBody, trainee: 10 } as never,
            founder,
          ),
        ).resolves.toBe(true);
      });

      it("團課改成其他類型：同一交易內把該計畫下紀錄的 openingCourse 清為 null", async () => {
        planRepo.findOne.mockResolvedValue(
          existingPlan({ planType: PlanType.GroupFitness }),
        );
        await service.updateTrainingPlan(5, planBody as never, founder);
        expect(recordRepo.update).toHaveBeenCalledWith(
          { trainingPlan: { id: 5 } },
          { openingCourse: null },
        );
      });

      it("團課維持團課、或非團課之間互改：不動紀錄", async () => {
        planRepo.findOne.mockResolvedValue(
          existingPlan({ planType: PlanType.GroupFitness }),
        );
        await service.updateTrainingPlan(
          5,
          { ...planBody, planType: PlanType.GroupFitness } as never,
          founder,
        );
        planRepo.findOne.mockResolvedValue(existingPlan());
        await service.updateTrainingPlan(5, planBody as never, founder);
        expect(recordRepo.update).not.toHaveBeenCalled();
      });

      it("拿不到鎖 → 503", async () => {
        transaction.mockRejectedValue(lockTimeout);
        await expect(
          service.updateTrainingPlan(5, planBody as never, founder),
        ).rejects.toBeInstanceOf(ServiceUnavailableException);
      });

      it("其他 DB 錯誤仍回 false", async () => {
        transaction.mockRejectedValue(new Error("boom"));
        await expect(
          service.updateTrainingPlan(5, planBody as never, founder),
        ).resolves.toBe(false);
      });
    });

    describe("D14 catch 重新拋出 HttpException", () => {
      it("查詢過程拋出 HttpException（503）不被吞成空結果", async () => {
        recordRepo.createQueryBuilder.mockImplementation(() => {
          throw new ServiceUnavailableException("busy");
        });
        await expect(
          service.getTrainingRecords({ trainee: 9 } as never, founder),
        ).rejects.toBeInstanceOf(ServiceUnavailableException);
      });

      it("一般 DB 錯誤仍回空結果", async () => {
        recordRepo.createQueryBuilder.mockImplementation(() => {
          throw new Error("boom");
        });
        await expect(
          service.getTrainingRecords({ trainee: 9 } as never, founder),
        ).resolves.toEqual({ data: [], totalPages: 0, currentPage: 1 });
      });
    });

    describe("D15 交易與共享鎖", () => {
      const plan = (over: Record<string, unknown> = {}) => ({
        id: 5,
        planType: PlanType.GroupFitness,
        trainee: { id: 9 },
        ...over,
      });
      beforeEach(() => {
        traineeRepo.findOneBy.mockResolvedValue({ id: 9 });
        coachRepo.findOneBy.mockResolvedValue({ id: 1 });
        planRepo.findOne.mockResolvedValue(plan());
        courseRepo.findOne.mockResolvedValue({ id: 7 });
      });

      it("在 transaction 內；計畫以 lockPlansForUpdate（寫入鎖、不帶 relations）鎖住、關聯另外查，開課以 pessimistic_read 讀取", async () => {
        lockedPlanType[5] = PlanType.GroupFitness;
        await expect(
          service.createTrainingRecord(
            { trainee: 9, trainingPlan: 5, openingCourse: 7 } as never,
            founder,
          ),
        ).resolves.toBe(true);
        expect(transaction).toHaveBeenCalledTimes(1);
        expect(managerQuery.mock.calls[0][0]).toContain("lock_timeout");
        expect(quotaMock.lockPlansForUpdate.mock.calls[0][1]).toEqual([5]);
        expect(planRepo.findOne.mock.calls[0][0].relations).toEqual({
          trainee: true,
        });
        expect(planRepo.findOne.mock.calls[0][0].lock).toBeUndefined();
        const courseCall = courseRepo.findOne.mock.calls[0][0];
        expect(courseCall.lock).toEqual({ mode: "pessimistic_read" });
        expect(courseCall.relations).toBeUndefined();
      });

      it("計畫不存在（鎖不到）→ false，不寫入", async () => {
        quotaMock.lockPlansForUpdate.mockResolvedValue(new Map());
        await expect(
          service.createTrainingRecord(
            { trainee: 9, trainingPlan: 5 } as never,
            founder,
          ),
        ).resolves.toBe(false);
        expect(recordRepo.save).not.toHaveBeenCalled();
      });

      it("拿不到鎖 → 503；HttpException（400）原樣拋出", async () => {
        transaction.mockRejectedValueOnce(lockTimeout);
        await expect(
          service.createTrainingRecord(
            { trainee: 9, trainingPlan: 5 } as never,
            founder,
          ),
        ).rejects.toBeInstanceOf(ServiceUnavailableException);
        planRepo.findOne.mockResolvedValue(plan({ trainee: { id: 10 } }));
        await expect(
          service.createTrainingRecord(
            { trainee: 9, trainingPlan: 5 } as never,
            founder,
          ),
        ).rejects.toBeInstanceOf(BadRequestException);
      });

      it("其他 DB 錯誤仍回 false", async () => {
        transaction.mockRejectedValueOnce(new Error("boom"));
        await expect(
          service.createTrainingRecord(
            { trainee: 9, trainingPlan: 5 } as never,
            founder,
          ),
        ).resolves.toBe(false);
      });
    });

    describe("D16 共享鎖與 503", () => {
      beforeEach(() => {
        lockedPlanType[5] = PlanType.GroupFitness;
        lockedPlanType[6] = PlanType.GroupFitness;
        coachRepo.findOneBy.mockResolvedValue({ id: 1 });
        planRepo.findOne.mockResolvedValue({
          id: 6,
          planType: PlanType.GroupFitness,
          trainee: { id: 9 },
        });
        courseRepo.findOne.mockResolvedValue({ id: 7 });
      });

      it("新舊計畫以 lockPlansForUpdate 一起鎖（id 由小到大），開課以 pessimistic_read 讀取", async () => {
        await expect(
          service.updateTrainingRecord(
            50,
            { trainingPlan: 6, openingCourse: 7 } as never,
            founder,
          ),
        ).resolves.toBe(true);
        expect(quotaMock.lockPlansForUpdate.mock.calls[0][1]).toEqual([5, 6]);
        const planRequery = planRepo.findOne.mock.calls[0][0];
        expect(planRequery.lock).toBeUndefined();
        expect(planRequery.relations).toEqual({ trainee: true });
        const courseLock = courseRepo.findOne.mock.calls[0][0];
        expect(courseLock.lock).toEqual({ mode: "pessimistic_read" });
        expect(courseLock.relations).toBeUndefined();
      });

      it("新計畫不存在 → false；開課不存在 → false", async () => {
        quotaMock.lockPlansForUpdate.mockResolvedValueOnce(new Map());
        await expect(
          service.updateTrainingRecord(
            50,
            { trainingPlan: 6 } as never,
            founder,
          ),
        ).resolves.toBe(false);
        courseRepo.findOne.mockResolvedValue(null);
        await expect(
          service.updateTrainingRecord(
            50,
            { openingCourse: 7 } as never,
            founder,
          ),
        ).resolves.toBe(false);
      });

      it("拿不到鎖 → 503", async () => {
        transaction.mockRejectedValueOnce(lockTimeout);
        await expect(
          service.updateTrainingRecord(50, {} as never, founder),
        ).rejects.toBeInstanceOf(ServiceUnavailableException);
      });
    });

    describe("D17／D22 軟刪除冪等", () => {
      it("softDelete 只針對未刪除的資料（deletedDate IS NULL）", async () => {
        await service.deleteTrainingRecord(50, founder);
        await service.deleteOpeningCourse(7, founder);
        for (const [mock, id] of [
          [recordRepo.softDelete, 50],
          [courseRepo.softDelete, 7],
        ] as const) {
          const criteria = mock.mock.calls[0][0];
          expect(criteria.id).toBe(id);
          expect(criteria).toHaveProperty("deletedDate");
          expect(criteria.deletedDate._type).toBe("isNull");
        }
      });

      it("重複刪除（affected 為 0）→ 仍回 true，不記稽核", async () => {
        recordRepo.softDelete.mockResolvedValue({ affected: 0 });
        courseRepo.softDelete.mockResolvedValue({ affected: 0 });
        await expect(service.deleteTrainingRecord(50, founder)).resolves.toBe(
          true,
        );
        await expect(service.deleteOpeningCourse(7, founder)).resolves.toBe(
          true,
        );
        expect(logs).toHaveLength(0);
      });
    });
  });

  describe("稽核 log（D17、D22）", () => {
    it("D17 只記錄 { action, coachId, resourceId }", async () => {
      await service.deleteTrainingRecord(50, founder);
      expect(logs).toHaveLength(1);
      expect(logs[0]).toBe(
        `audit ${JSON.stringify({ action: "trainingRecord.delete", coachId: 1, resourceId: 50 })}`,
      );
    });

    it("D22 只記錄 { action, coachId, resourceId }", async () => {
      await service.deleteOpeningCourse(7, founder);
      expect(logs[0]).toBe(
        `audit ${JSON.stringify({ action: "openingCourse.delete", coachId: 1, resourceId: 7 })}`,
      );
    });

    it("稽核 log 不含 legacy 欄位", async () => {
      await service.deleteOpeningCourse(7, founder);
      expect(logs[0]).not.toContain("legacy");
    });

    it("沒有實際刪除（affected 為 0）時不記稽核", async () => {
      recordRepo.softDelete.mockResolvedValue({ affected: 0 });
      courseRepo.softDelete.mockResolvedValue({ affected: 0 });
      await expect(service.deleteTrainingRecord(50, founder)).resolves.toBe(
        true,
      );
      await expect(service.deleteOpeningCourse(7, founder)).resolves.toBe(true);
      expect(logs).toHaveLength(0);
    });
  });

  describe("日誌不輸出原始錯誤物件", () => {
    it("DB 失敗時只記錄 code／constraint，不含 parameters 與 message", async () => {
      const error = Object.assign(new Error("boom secret-detail"), {
        parameters: [LEAK],
        driverError: { code: "23505", constraint: "unique_trainee" },
      });
      traineeRepo.findOne.mockRejectedValue(error);
      const errorLog = jest.spyOn(Logger.prototype, "error");
      const consoleError = jest.spyOn(console, "error");
      await service.updateTrainee(9, { name: "A" } as never, founder);
      const logged = JSON.stringify(errorLog.mock.calls);
      expect(logged).toContain("23505");
      expect(logged).not.toContain(LEAK);
      expect(logged).not.toContain("secret-detail");
      expect(consoleError).not.toHaveBeenCalled();
    });
  });
});

describe("DataService.registerTrainee（POST /trainee/me）", () => {
  const SUB = "U" + "a".repeat(32);
  const body = {
    name: "學員",
    gender: "Male",
    phone: "0912-345-678",
  };
  let coachExists: jest.Mock;
  let freelanceExists: jest.Mock;
  let traineeExists: jest.Mock;
  let save: jest.Mock;
  let queries: Array<{ sql: string; params?: unknown[] }>;
  let transaction: jest.Mock;
  let service: InstanceType<typeof DataService>;

  beforeEach(() => {
    jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    coachExists = jest.fn().mockResolvedValue(false);
    freelanceExists = jest.fn().mockResolvedValue(false);
    traineeExists = jest.fn().mockResolvedValue(false);
    save = jest.fn((v: object) => Promise.resolve({ id: 42, ...v }));
    queries = [];
    const manager = {
      query: jest.fn((sql: string, params?: unknown[]) => {
        queries.push({ sql, params });
        return Promise.resolve([]);
      }),
      getRepository: jest.fn((entity: { name: string }) => {
        if (entity.name === "Coach") return { exists: coachExists };
        if (entity.name === "FreelanceCoach")
          return { exists: freelanceExists };
        return { exists: traineeExists, create: (v: unknown) => v, save };
      }),
    };
    transaction = jest.fn((work: (m: unknown) => unknown) => work(manager));
    service = new DataService(
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      { transaction } as never,
      null,
    );
  });
  afterEach(() => jest.restoreAllMocks());

  const pending: Principal = { role: "pending" };

  it("成功：socialId 只取自 token、不寫入 note 與 lineDisplayName、回傳 { me }", async () => {
    const result = await service.registerTrainee(pending, SUB, body as never);
    expect(result).toEqual({
      me: { role: "trainee", traineeId: 42, name: "學員" },
    });
    expect(save.mock.calls[0][0]).toMatchObject({
      socialId: SUB,
      name: "學員",
    });
    expect(JSON.stringify(result)).not.toContain(SUB);
  });

  it("繞過 DTO 帶 note、lineDisplayName 時，create 收到的物件仍不含兩者", async () => {
    await service.registerTrainee(pending, SUB, {
      ...body,
      note: "不應出現",
      lineDisplayName: "不應出現",
    } as never);
    const created = save.mock.calls[0][0] as object;
    expect(created).not.toHaveProperty("note");
    expect(created).not.toHaveProperty("lineDisplayName");
  });

  it("加鎖：先 lock_timeout 再 advisory lock，全部經由交易 manager", async () => {
    await service.registerTrainee(pending, SUB, body as never);
    expect(queries[0].sql).toContain("set_config");
    expect(queries[1].sql).toContain("pg_advisory_xact_lock");
    expect(queries[1].params?.[1]).toBe(SUB);
  });

  it("沒有 principal → 403（fail-closed），不進交易", async () => {
    await expect(
      service.registerTrainee(undefined as never, SUB, body as never),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(transaction).not.toHaveBeenCalled();
  });

  it("Coach 以 withDeleted 檢查：已停用的教練不能轉成學員 → 409", async () => {
    coachExists.mockResolvedValue(true);
    await expect(
      service.registerTrainee(pending, SUB, body as never),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(coachExists.mock.calls[0][0]).toMatchObject({ withDeleted: true });
    expect(save).not.toHaveBeenCalled();
  });

  it("FreelanceCoach 只檢查未刪除", async () => {
    freelanceExists.mockResolvedValue(true);
    await expect(
      service.registerTrainee(pending, SUB, body as never),
    ).rejects.toBeInstanceOf(ConflictException);
    const arg = freelanceExists.mock.calls[0][0] as {
      where: { deletedDate: { type: string } };
      withDeleted?: boolean;
    };
    expect(arg.where.deletedDate.type).toBe("isNull");
    expect(arg.withDeleted).toBeUndefined();
  });

  it("已有 Trainee（含軟刪除）→ 409，不是 201 + false", async () => {
    traineeExists.mockResolvedValue(true);
    await expect(
      service.registerTrainee(pending, SUB, body as never),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(traineeExists.mock.calls[0][0]).toMatchObject({ withDeleted: true });
    expect(save).not.toHaveBeenCalled();
  });

  it.each<[string, Principal]>([
    ["trainee", { role: "trainee", traineeId: 1 }],
    ["coach", { role: "coach", coachId: 1 }],
    ["founder", { role: "founder", coachId: 1 }],
    ["freelanceCoach", { role: "freelanceCoach" }],
  ])("%s 呼叫 → 409，不進交易", async (_n, principal) => {
    await expect(
      service.registerTrainee(principal, SUB, body as never),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(transaction).not.toHaveBeenCalled();
  });

  it("unique_trainee 的唯一約束錯誤轉為 409", async () => {
    save.mockRejectedValue({
      driverError: { code: "23505", constraint: "unique_trainee" },
    });
    await expect(
      service.registerTrainee(pending, SUB, body as never),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it("拿不到鎖 → 503", async () => {
    transaction.mockRejectedValue({ driverError: { code: "55P03" } });
    await expect(
      service.registerTrainee(pending, SUB, body as never),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it("socialId 不是 LINE 格式 → 400", async () => {
    await expect(
      service.registerTrainee(pending, "U-test", body as never),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(transaction).not.toHaveBeenCalled();
  });
});
