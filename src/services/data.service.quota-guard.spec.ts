/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-explicit-any, @typescript-eslint/no-this-alias -- jest mock 與假 DB 的參數為 any */
import {
  BadRequestException,
  ConflictException,
  Logger,
  ServiceUnavailableException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { registerSrcAlias } from "../../test/src-alias";
import type { Principal } from "../auth/principal";
import { CoachType, PlanType } from "../enums/enum-constant";
import { Deferred, FakeDb, flush } from "../utils/fake-quota-db";

const replyMessage = jest.fn();
jest.mock("@line/bot-sdk", () => ({
  ...jest.requireActual("@line/bot-sdk"),
  messagingApi: {
    MessagingApiClient: jest.fn().mockImplementation(() => ({
      replyMessage: (...a: unknown[]) => replyMessage(...a),
      showLoadingAnimation: jest.fn().mockResolvedValue({}),
      getProfile: jest.fn(),
      pushMessage: jest.fn(),
    })),
  },
}));

// plan-quota helper 全部改用 in-memory 假 DB（見 fake-quota-db.ts）
jest.mock("../utils/plan-quota", () => {
  const get =
    (name: string) =>
    (...args: unknown[]) =>
      (globalThis as any).__fakeDb.fakeModule()[name](...args);
  return new Proxy({}, { get: (_t, prop: string) => get(prop) });
});

registerSrcAlias();
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { DataService } = require("./data.service") as {
  DataService: typeof import("./data.service").DataService;
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { LineService } = require("./line.service") as {
  LineService: typeof import("./line.service").LineService;
};

const founder: Principal = {
  role: "founder",
  coachId: 1,
  coachType: CoachType.Founder,
  name: "F",
};

const T0 = Date.parse("2026-12-07T01:00:00Z");
const at = (n: number) => new Date(T0 + n * 60_000);
const busy = (code: string) => Object.assign(new Error("x"), { code });

describe("DataService 額度防護（管理端紀錄與額度路徑）", () => {
  let db: FakeDb;
  let service: InstanceType<typeof DataService>;
  let logs: string[];

  const planBody = (quota: number, over: Record<string, unknown> = {}) => ({
    planType: PlanType.PrivateTraining,
    quota,
    trainee: 1,
    coach: 3,
    trainingTimeSlot: [],
    ...over,
  });
  const create = (planId: number, n: number) =>
    service.createTrainingRecord(
      { trainee: 1, trainingPlan: planId, date: at(n) } as never,
      founder,
    );
  const seed = (planId: number, count: number, start = 0) => {
    for (let i = 0; i < count; i++) {
      db.addRecord({ trainingPlan: planId, createdDate: at(start + i) });
    }
    db.plans.get(planId).start = count > 0 ? at(start) : null;
  };

  beforeEach(() => {
    db = new FakeDb();
    (globalThis as any).__fakeDb = db;
    db.trainees.add(1);
    db.addPlan({ id: 5, quota: 3 });
    db.addPlan({ id: 9, quota: 3 });
    db.addPlan({ id: 4, quota: 3 });
    logs = [];
    jest.spyOn(Logger.prototype, "log").mockImplementation((m: unknown) => {
      logs.push(m as string);
    });
    jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    const nop = {} as never;
    service = new DataService(
      nop,
      nop,
      nop,
      nop,
      nop,
      nop,
      null as never,
      nop,
      nop,
      { query: jest.fn(), transaction: db.transaction } as never,
      nop,
    );
  });
  afterEach(() => jest.restoreAllMocks());

  describe("D13 updateTrainingPlan", () => {
    it("額度調低到有效簽到數以下 → 400，沒有寫入", async () => {
      seed(5, 3);
      await expect(
        service.updateTrainingPlan(5, planBody(2) as never, founder),
      ).rejects.toThrow(new BadRequestException("額度不可少於已簽到的 3 堂"));
      expect(db.plans.get(5).quota).toBe(3);
      expect(db.recomputeLog).toEqual([]);
    });

    it("額度改成等於 used → 成功並重算", async () => {
      seed(5, 2);
      await expect(
        service.updateTrainingPlan(5, planBody(2) as never, founder),
      ).resolves.toBe(true);
      expect(db.plans.get(5).quota).toBe(2);
      expect(db.recomputeLog).toEqual([5]);
      expect(db.plans.get(5).end).toEqual(at(1));
    });

    it("調高額度 → 成功，end 變成 null", async () => {
      seed(5, 3);
      db.plans.get(5).end = at(2);
      await expect(
        service.updateTrainingPlan(5, planBody(4) as never, founder),
      ).resolves.toBe(true);
      expect(db.plans.get(5).end).toBeNull();
      expect(db.plans.get(5).start).toEqual(at(0));
    });

    it("額度不變（已超額的計畫只改 note）→ 不計數、不重算", async () => {
      seed(5, 4);
      db.plans.get(5).quota = 3;
      let counts = 0;
      db.hooks.afterCount = () => {
        counts++;
      };
      await expect(
        service.updateTrainingPlan(
          5,
          planBody(3, { note: "備註" }) as never,
          founder,
        ),
      ).resolves.toBe(true);
      expect(counts).toBe(0);
      expect(db.recomputeLog).toEqual([]);
      expect(db.plans.get(5).note).toBe("備註");
    });

    it("已超額的計畫調高額度但仍小於已使用堂數 → 400", async () => {
      db.plans.get(5).quota = 1;
      seed(5, 3);
      await expect(
        service.updateTrainingPlan(5, planBody(2) as never, founder),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        service.updateTrainingPlan(5, planBody(3) as never, founder),
      ).resolves.toBe(true);
    });

    it("軟刪除的紀錄不計入", async () => {
      seed(5, 3);
      db.records[0].deletedDate = new Date();
      await expect(
        service.updateTrainingPlan(5, planBody(2) as never, founder),
      ).resolves.toBe(true);
    });

    it("呼叫順序：lock_timeout → 鎖計畫 → count → 重算", async () => {
      seed(5, 1);
      const events: string[] = [];
      db.hooks.afterLock = (key) => {
        events.push(`lock:${key}`);
      };
      db.hooks.afterCount = () => {
        events.push("count");
      };
      await service.updateTrainingPlan(5, planBody(2) as never, founder);
      expect(db.queryLog[0]).toContain("set_config");
      expect(events).toEqual(["lock:plan:5", "count"]);
      expect(db.recomputeLog).toEqual([5]);
    });

    it.each(["55P03", "40P01"])("%s → 503", async (code) => {
      db.hooks.afterLock = () => {
        throw busy(code);
      };
      await expect(
        service.updateTrainingPlan(5, planBody(2) as never, founder),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);
    });

    it("計畫已軟刪除 → false", async () => {
      db.plans.get(5).deletedDate = new Date();
      await expect(
        service.updateTrainingPlan(5, planBody(2) as never, founder),
      ).resolves.toBe(false);
    });
  });

  describe("D15 createTrainingRecord", () => {
    it("鎖計畫（寫入鎖）→ 成功後重算 start／end", async () => {
      await expect(create(5, 0)).resolves.toBe(true);
      expect(db.lockLog).toEqual(["tx1:plan:5"]);
      expect(db.queryLog[0]).toContain("set_config");
      expect(db.plans.get(5).start).toEqual(at(0));
      expect(db.recomputeLog).toEqual([5]);
    });

    it("額度已滿 → 400，不 save", async () => {
      seed(5, 3);
      await expect(create(5, 10)).rejects.toThrow(
        new BadRequestException("此訓練計畫的額度已用完，請先提高額度"),
      );
      expect(db.saveCount).toBe(0);
    });

    it("補登的 createdDate 較早 → start 被重算為最早那筆", async () => {
      seed(5, 1, 10);
      await create(5, 0);
      expect(db.plans.get(5).start).toEqual(at(0));
    });

    it("剩 1 堂時同時兩筆 → 一筆成功、一筆 400", async () => {
      seed(5, 2);
      const gate = new Deferred();
      let gated = false;
      db.hooks.afterCount = async () => {
        if (!gated) {
          gated = true;
          await gate.promise;
        }
      };
      const a = create(5, 10);
      await flush();
      const b = create(5, 11);
      await flush();
      expect(db.waiters.get("plan:5")).toBe(1);
      gate.resolve();
      const results = await Promise.allSettled([a, b]);
      expect(results.map((r) => r.status).sort()).toEqual([
        "fulfilled",
        "rejected",
      ]);
      expect(db.saveCount).toBe(1);
      expect(db.activeRecords(5)).toHaveLength(3);
    });

    it("反向驗證：不加鎖時兩筆都會成功（超額），證明測試抓得到問題", async () => {
      db.lockingEnabled = false;
      seed(5, 2);
      const gate = new Deferred();
      let gated = false;
      db.hooks.afterCount = async () => {
        if (!gated) {
          gated = true;
          await gate.promise;
        }
      };
      const a = create(5, 10);
      await flush();
      const b = create(5, 11);
      await flush();
      gate.resolve();
      await Promise.all([a, b]);
      expect(db.activeRecords(5)).toHaveLength(4);
    });

    it.each(["55P03", "40P01"])("%s → 503", async (code) => {
      db.hooks.afterLock = () => {
        throw busy(code);
      };
      await expect(create(5, 0)).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
    });

    it("計畫已軟刪除 → false", async () => {
      db.plans.get(5).deletedDate = new Date();
      await expect(create(5, 0)).resolves.toBe(false);
      expect(db.saveCount).toBe(0);
    });
  });

  describe("D16 updateTrainingRecord", () => {
    const update = (id: number, body: Record<string, unknown>) =>
      service.updateTrainingRecord(id, body as never, founder);

    it("A（9）→ B（4）：取鎖順序是計畫 [4, 9]，然後才是紀錄", async () => {
      const rec = db.addRecord({ trainingPlan: 9, createdDate: at(0) });
      await expect(update(rec.id, { trainingPlan: 4 })).resolves.toBe(true);
      expect(db.lockLog).toEqual([
        "tx1:plan:4",
        "tx1:plan:9",
        `tx1:rec:${rec.id}`,
      ]);
    });

    it("目標計畫額度已滿 → 400", async () => {
      const rec = db.addRecord({ trainingPlan: 9, createdDate: at(0) });
      seed(4, 3, 10);
      await expect(update(rec.id, { trainingPlan: 4 })).rejects.toThrow(
        new BadRequestException("目標訓練計畫的額度已用完，請先提高額度"),
      );
      expect(rec.trainingPlan).toBe(9);
    });

    it("移動成功後，新舊兩個計畫都重算", async () => {
      const rec = db.addRecord({ trainingPlan: 9, createdDate: at(0) });
      db.plans.get(9).start = at(0);
      await update(rec.id, { trainingPlan: 4 });
      expect([...db.recomputeLog].sort()).toEqual([4, 9]);
      expect(db.plans.get(9).start).toBeNull();
      expect(db.plans.get(4).start).toEqual(at(0));
    });

    it("只改 createdDate → 只鎖一個計畫，不檢查額度，仍然重算", async () => {
      seed(5, 3);
      let counts = 0;
      db.hooks.afterCount = () => {
        counts++;
      };
      await update(db.records[2].id, { date: at(-5) });
      expect(db.lockLog.filter((k) => k.includes("plan:"))).toEqual([
        "tx1:plan:5",
      ]);
      expect(counts).toBe(0);
      expect(db.recomputeLog).toEqual([5]);
      expect(db.plans.get(5).start).toEqual(at(-5));
    });

    it("併發換計畫 A→B：紀錄已被另一個請求移到 C → 409", async () => {
      const rec = db.addRecord({ trainingPlan: 9, createdDate: at(0) });
      db.hooks.afterLock = (key) => {
        if (key === "plan:9") rec.trainingPlan = 5;
      };
      await expect(update(rec.id, { trainingPlan: 4 })).rejects.toThrow(
        new ConflictException("資料已變更，請重新整理後再試"),
      );
    });

    it("併發 null→A：鎖住紀錄時已經變成 A → 409", async () => {
      const rec = db.addRecord({ trainingPlan: null, createdDate: at(0) });
      db.hooks.afterLock = (key) => {
        if (key === "plan:4") rec.trainingPlan = 5;
      };
      await expect(update(rec.id, { trainingPlan: 4 })).rejects.toBeInstanceOf(
        ConflictException,
      );
    });

    it("編輯 trainingPlan 為 null 的舊紀錄（只改日期）→ 不鎖計畫、不重算；仍鎖紀錄且成功", async () => {
      const rec = db.addRecord({ trainingPlan: null, createdDate: at(0) });
      await expect(update(rec.id, { date: at(3) })).resolves.toBe(true);
      expect(db.lockLog).toEqual([`tx1:rec:${rec.id}`]);
      expect(db.recomputeLog).toEqual([]);
      expect(rec.createdDate).toEqual(at(3));
    });

    it("null 紀錄移到 A → 只鎖 A、只檢查 A、只重算 A", async () => {
      const rec = db.addRecord({ trainingPlan: null, createdDate: at(0) });
      await expect(update(rec.id, { trainingPlan: 4 })).resolves.toBe(true);
      expect(db.lockLog).toEqual(["tx1:plan:4", `tx1:rec:${rec.id}`]);
      expect(db.recomputeLog).toEqual([4]);
    });

    it("從已軟刪除的計畫移到有效計畫 → 允許；只對新計畫檢查額度", async () => {
      db.plans.get(9).deletedDate = new Date();
      const rec = db.addRecord({ trainingPlan: 9, createdDate: at(0) });
      await expect(update(rec.id, { trainingPlan: 4 })).resolves.toBe(true);
      expect(rec.trainingPlan).toBe(4);
      expect(db.plans.get(9).start).toBeNull();
    });

    it("移到已軟刪除的計畫 → false", async () => {
      db.plans.get(4).deletedDate = new Date();
      const rec = db.addRecord({ trainingPlan: 9, createdDate: at(0) });
      await expect(update(rec.id, { trainingPlan: 4 })).resolves.toBe(false);
      expect(rec.trainingPlan).toBe(9);
    });

    it("新計畫屬於其他學員 → 400（以 FK 比對）", async () => {
      db.plans.get(4).trainee = { id: 2 };
      const rec = db.addRecord({ trainingPlan: 9, createdDate: at(0) });
      await expect(update(rec.id, { trainingPlan: 4 })).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it("紀錄不存在或已軟刪除 → false", async () => {
      await expect(update(999, {})).resolves.toBe(false);
      const rec = db.addRecord({ trainingPlan: 9, createdDate: at(0) });
      rec.deletedDate = new Date();
      await expect(update(rec.id, {})).resolves.toBe(false);
    });

    it.each(["55P03", "40P01"])("%s → 503", async (code) => {
      const rec = db.addRecord({ trainingPlan: 9, createdDate: at(0) });
      db.hooks.afterLock = () => {
        throw busy(code);
      };
      await expect(update(rec.id, { trainingPlan: 4 })).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
    });
  });

  describe("審查補強", () => {
    const update = (id: number, body: Record<string, unknown>) =>
      service.updateTrainingRecord(id, body as never, founder);

    it("D16：trainingPlan 等於原計畫時不做移入額度檢查（已滿或已超額仍可編輯），只重算一次", async () => {
      seed(5, 4); // quota 3，已超額
      let counts = 0;
      db.hooks.afterCount = () => {
        counts++;
      };
      await expect(
        update(db.records[0].id, { trainingPlan: 5, date: at(-9) }),
      ).resolves.toBe(true);
      expect(counts).toBe(0);
      expect(db.recomputeLog).toEqual([5]);
    });

    it.each([
      ["已超額", 3, 4],
      ["quota = 0", 0, 0],
    ])("D16：移入%s的計畫 → 400", async (_n, quota, used) => {
      db.plans.get(4).quota = quota;
      seed(4, used, 10);
      const rec = db.addRecord({ trainingPlan: 9, createdDate: at(0) });
      await expect(update(rec.id, { trainingPlan: 4 })).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(rec.trainingPlan).toBe(9);
    });

    it("D16：兩筆不同紀錄同時移入只剩 1 席的計畫，只有一筆成功", async () => {
      seed(4, 2, 10);
      const r1 = db.addRecord({ trainingPlan: 9, createdDate: at(0) });
      const r2 = db.addRecord({ trainingPlan: 5, createdDate: at(1) });
      const gate = new Deferred();
      let gated = false;
      db.hooks.afterCount = async () => {
        if (!gated) {
          gated = true;
          await gate.promise;
        }
      };
      const a = update(r1.id, { trainingPlan: 4 });
      await flush();
      const b = update(r2.id, { trainingPlan: 4 });
      await flush();
      gate.resolve();
      const results = await Promise.allSettled([a, b]);
      expect(results.map((r) => r.status).sort()).toEqual([
        "fulfilled",
        "rejected",
      ]);
      expect(db.activeRecords(4)).toHaveLength(3);
    });

    it("D16：A→B 與 B→A 同時執行不死鎖，兩邊都依 id 由小到大取鎖", async () => {
      const r1 = db.addRecord({ trainingPlan: 9, createdDate: at(0) });
      const r2 = db.addRecord({ trainingPlan: 4, createdDate: at(1) });
      const gate = new Deferred();
      db.hooks.afterLock = async (key, tx) => {
        if (key === "plan:4" && tx.id === 1) await gate.promise;
      };
      const a = update(r1.id, { trainingPlan: 4 });
      await flush();
      const b = update(r2.id, { trainingPlan: 9 });
      await flush();
      gate.resolve();
      await expect(Promise.all([a, b])).resolves.toEqual([true, true]);
      for (const txId of [1, 2]) {
        const mine = db.lockLog.filter((k) => k.startsWith(`tx${txId}:plan`));
        expect(mine).toEqual([`tx${txId}:plan:4`, `tx${txId}:plan:9`]);
      }
    });

    it("D16：readRecordFk 之後紀錄被刪除 → false", async () => {
      const rec = db.addRecord({ trainingPlan: 9, createdDate: at(0) });
      db.hooks.afterLock = (key) => {
        if (key === "plan:9") rec.deletedDate = new Date();
      };
      await expect(update(rec.id, { date: at(5) })).resolves.toBe(false);
    });

    it("D16：已軟刪除的計畫不算團課（不可指定開課）；有效團課計畫可以", async () => {
      db.plans.get(9).planType = "GroupFitness";
      db.courses.set(7, null);
      const rec = db.addRecord({ trainingPlan: 9, createdDate: at(0) });
      await expect(update(rec.id, { openingCourse: 7 })).resolves.toBe(true);
      db.plans.get(9).deletedDate = new Date();
      await expect(update(rec.id, { openingCourse: 7 })).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it.each([
      ["已超額", 3, 4],
      ["quota = 0", 0, 0],
    ])("D15：計畫%s → 400", async (_n, quota, used) => {
      db.plans.get(5).quota = quota;
      seed(5, used);
      await expect(create(5, 50)).rejects.toBeInstanceOf(BadRequestException);
      expect(db.saveCount).toBe(0);
    });

    it("D15：軟刪除紀錄不佔額度", async () => {
      seed(5, 3);
      db.records[1].deletedDate = new Date();
      await expect(create(5, 50)).resolves.toBe(true);
    });

    it("D17：交易失敗（503 或一般錯誤）時不記稽核", async () => {
      const rec = db.addRecord({ trainingPlan: 5, createdDate: at(0) });
      db.hooks.afterLock = () => {
        throw busy("55P03");
      };
      await expect(
        service.deleteTrainingRecord(rec.id, founder),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);
      db.hooks.afterLock = () => {
        throw new Error("boom");
      };
      await expect(service.deleteTrainingRecord(rec.id, founder)).resolves.toBe(
        false,
      );
      expect(logs).toHaveLength(0);
      expect(rec.deletedDate).toBeNull();
    });

    it("D17：已超額計畫刪一筆後 end 重算為新的第 quota 筆", async () => {
      db.plans.get(5).quota = 2;
      seed(5, 4);
      db.plans.get(5).end = at(1);
      await service.deleteTrainingRecord(db.records[0].id, founder);
      expect(db.plans.get(5).start).toEqual(at(1));
      expect(db.plans.get(5).end).toEqual(at(2));
    });
  });

  describe("D17 deleteTrainingRecord", () => {
    it("順序：計畫 → 紀錄 → 軟刪除 → 重算；end 重算為 null，全部刪光 start 也變 null", async () => {
      db.plans.get(5).quota = 2;
      seed(5, 2);
      db.plans.get(5).end = at(1);
      await service.deleteTrainingRecord(db.records[1].id, founder);
      expect(db.lockLog).toEqual(["tx1:plan:5", `tx1:rec:${db.records[1].id}`]);
      expect(db.plans.get(5).end).toBeNull();
      expect(db.plans.get(5).start).toEqual(at(0));
      await service.deleteTrainingRecord(db.records[0].id, founder);
      expect(db.plans.get(5).start).toBeNull();
      expect(logs).toHaveLength(2);
    });

    it("end 改成下一筆", async () => {
      db.plans.get(5).quota = 2;
      seed(5, 3);
      db.plans.get(5).end = at(1);
      await service.deleteTrainingRecord(db.records[0].id, founder);
      expect(db.plans.get(5).start).toEqual(at(1));
      expect(db.plans.get(5).end).toEqual(at(2));
    });

    it("trainingPlan 為 null 的紀錄 → 不鎖計畫、不重算；鎖紀錄、軟刪除並記稽核", async () => {
      const rec = db.addRecord({ trainingPlan: null, createdDate: at(0) });
      await expect(service.deleteTrainingRecord(rec.id, founder)).resolves.toBe(
        true,
      );
      expect(db.lockLog).toEqual([`tx1:rec:${rec.id}`]);
      expect(db.recomputeLog).toEqual([]);
      expect(rec.deletedDate).not.toBeNull();
      expect(logs).toHaveLength(1);
    });

    it("紀錄指向已軟刪除的計畫 → 允許刪除，重算是 no-op", async () => {
      db.plans.get(5).deletedDate = new Date();
      const rec = db.addRecord({ trainingPlan: 5, createdDate: at(0) });
      await expect(service.deleteTrainingRecord(rec.id, founder)).resolves.toBe(
        true,
      );
      expect(rec.deletedDate).not.toBeNull();
      expect(db.plans.get(5).start).toBeNull();
    });

    it("併發：紀錄在 barrier 期間被移到別的計畫 → 409", async () => {
      const rec = db.addRecord({ trainingPlan: 5, createdDate: at(0) });
      db.hooks.afterLock = (key) => {
        if (key === "plan:5") rec.trainingPlan = 4;
      };
      await expect(
        service.deleteTrainingRecord(rec.id, founder),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(rec.deletedDate).toBeNull();
    });

    it("紀錄不存在或已被刪除 → true，不記稽核", async () => {
      await expect(service.deleteTrainingRecord(999, founder)).resolves.toBe(
        true,
      );
      const rec = db.addRecord({ trainingPlan: 5, createdDate: at(0) });
      rec.deletedDate = new Date();
      await expect(service.deleteTrainingRecord(rec.id, founder)).resolves.toBe(
        true,
      );
      expect(logs).toHaveLength(0);
    });

    it.each(["55P03", "40P01"])("%s → 503", async (code) => {
      const rec = db.addRecord({ trainingPlan: 5, createdDate: at(0) });
      db.hooks.afterLock = () => {
        throw busy(code);
      };
      await expect(
        service.deleteTrainingRecord(rec.id, founder),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);
    });
  });

  describe("T8 跨服務共用同一把計畫鎖", () => {
    const lineService = () =>
      new LineService(
        new ConfigService({}),
        {} as never,
        { findOneBy: jest.fn().mockResolvedValue({ id: 1 }) } as never,
        {} as never,
        {
          findOne: jest.fn().mockResolvedValue({ id: 5, quota: 3 }),
        } as never,
        { findOneBy: jest.fn() } as never,
        {
          transaction: db.transaction,
          manager: db.manager({ id: 0, held: new Set(), releases: [] }),
        } as never,
      );
    const checkin = (svc: InstanceType<typeof LineService>) =>
      svc.handlePostBack({
        type: "postback",
        replyToken: "rt",
        source: { type: "user", userId: "U" + "d".repeat(32) },
        postback: { data: "/debut/5/0" },
      } as never);

    beforeEach(() => {
      replyMessage.mockResolvedValue({});
      jest.spyOn(console, "log").mockImplementation();
      db.trainees.add(1);
    });

    it("updateTrainingPlan 持鎖時，LINE 簽到必須等待", async () => {
      seed(5, 1, -3000);
      const gate = new Deferred();
      db.hooks.afterLock = async (key, tx) => {
        if (key === "plan:5" && tx.id === 1) await gate.promise;
      };
      const upd = service.updateTrainingPlan(5, planBody(2) as never, founder);
      await flush();
      const line = checkin(lineService());
      await flush();
      expect(db.waiters.get("plan:5")).toBe(1);
      expect(db.activeRecords(5)).toHaveLength(1);
      gate.resolve();
      await Promise.all([upd, line]);
      // 改額度先完成（quota=2，used=1），簽到之後 used=2 = quota
      expect(db.plans.get(5).quota).toBe(2);
      expect(db.activeRecords(5)).toHaveLength(2);
      expect(db.plans.get(5).end).not.toBeNull();
    });

    it("LINE 簽到持鎖時，updateTrainingPlan 必須等待，並看到簽到後的數量", async () => {
      seed(5, 2, -3000);
      const gate = new Deferred();
      db.hooks.afterLock = async (key, tx) => {
        if (key === "plan:5" && tx.id === 1) await gate.promise;
      };
      const line = checkin(lineService());
      await flush();
      const upd = service.updateTrainingPlan(5, planBody(2) as never, founder);
      await flush();
      expect(db.waiters.get("plan:5")).toBe(1);
      gate.resolve();
      await line;
      // 簽到後 used = 3，額度 2 < 3 → 400
      await expect(upd).rejects.toBeInstanceOf(BadRequestException);
      expect(db.plans.get(5).quota).toBe(3);
    });
  });
});
