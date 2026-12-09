/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-explicit-any, @typescript-eslint/no-this-alias -- jest mock 與假 DB 的參數為 any */
import { ConfigService } from "@nestjs/config";
import { Logger } from "@nestjs/common";
import { registerSrcAlias } from "../../test/src-alias";
import { DayOfWeek } from "../enums/enum-constant";
import { bulletsOf } from "../utils/flex-test-helpers";
import { Deferred, FakeDb, flush } from "../utils/fake-quota-db";

const replyMessage = jest.fn();
const showLoadingAnimation = jest.fn();
const getProfile = jest.fn();
jest.mock("@line/bot-sdk", () => ({
  ...jest.requireActual("@line/bot-sdk"),
  messagingApi: {
    MessagingApiClient: jest.fn().mockImplementation(() => ({
      replyMessage: (...a: unknown[]) => replyMessage(...a),
      showLoadingAnimation: (...a: unknown[]) => showLoadingAnimation(...a),
      getProfile: (...a: unknown[]) => getProfile(...a),
      pushMessage: jest.fn(),
    })),
  },
}));

// plan-quota helper 全部改用 in-memory 假 DB
jest.mock("../utils/plan-quota", () => {
  const get =
    (name: string) =>
    (...args: unknown[]) =>
      (globalThis as any).__fakeDb.fakeModule()[name](...args);
  return new Proxy({}, { get: (_t, prop: string) => get(prop) });
});

registerSrcAlias();
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { LineService } = require("./line.service") as {
  LineService: typeof import("./line.service").LineService;
};

const USER_ID = "U" + "d".repeat(32);
const TODAY = "20261207"; // 固定時間：台北時間 2026-12-07（週一）12:00
const YESTERDAY = "20261206";
const NOW = Date.parse("2026-12-07T04:00:00Z");
// 今天（台北）早上 9 點
const TODAY_AT = new Date("2026-12-07T01:00:00Z");
const YESTERDAY_AT = new Date("2026-12-06T01:00:00Z");

const NOT_TODAY_COURSE_ID = 9;
const TODAY_COURSE_ID = 8;

const bulletsOfLast = (): string[] => {
  const calls = replyMessage.mock.calls;
  const m = calls[calls.length - 1][0].messages[0];
  return bulletsOf(m.contents);
};
const lastAlt = (): string => {
  const calls = replyMessage.mock.calls;
  return calls[calls.length - 1][0].messages[0].altText as string;
};
const lastButtons = (): any[] => {
  const calls = replyMessage.mock.calls;
  return calls[calls.length - 1][0].messages[0].contents.footer.contents;
};

describe("LINE 簽到額度防護（checkin-quota-guard）", () => {
  let db: FakeDb;
  let service: InstanceType<typeof LineService>;
  let traineeRepo: { findOneBy: jest.Mock };
  let planRepo: { findOne: jest.Mock };
  let courseRepo: { findOneBy: jest.Mock };
  let warn: jest.SpyInstance;
  let logSpy: jest.SpyInstance;
  let errSpy: jest.SpyInstance;
  let countTxIds: number[];
  let events: string[];

  /** 外部（交易外）讀到的計畫額度；預設與 DB 相同，可被個別測試覆蓋 */
  let outsideQuota: number | undefined;

  const postback = (
    data: string,
    source: unknown = { type: "user", userId: USER_ID },
  ) =>
    service.handlePostBack({
      type: "postback",
      replyToken: "rt-secret",
      source,
      postback: { data },
    } as never);

  const setupPlan = (quota: number, records: Date[] = []) => {
    db.plans.get(3).quota = quota;
    for (const createdDate of records) {
      db.addRecord({ trainingPlan: 3, createdDate });
    }
  };
  const plan = () => db.plans.get(3);

  beforeEach(() => {
    jest.useFakeTimers({
      now: NOW,
      doNotFake: ["nextTick", "setImmediate", "setTimeout", "setInterval"],
    });
    jest.clearAllMocks();
    db = new FakeDb();
    (globalThis as any).__fakeDb = db;
    db.addPlan({ id: 3, quota: 5, planType: "GroupFitness" });
    db.trainees.add(1);
    countTxIds = [];
    events = [];
    db.hooks.afterCount = (tx) => {
      countTxIds.push(tx.id);
    };
    outsideQuota = undefined;
    warn = jest.spyOn(Logger.prototype, "warn").mockImplementation();
    logSpy = jest.spyOn(console, "log").mockImplementation();
    errSpy = jest.spyOn(Logger.prototype, "error").mockImplementation();
    traineeRepo = { findOneBy: jest.fn().mockResolvedValue({ id: 1 }) };
    planRepo = {
      findOne: jest.fn().mockImplementation(({ where }: any) => {
        const p = db.plans.get(where.id);
        return Promise.resolve(
          p
            ? {
                id: p.id,
                quota: outsideQuota ?? p.quota,
                planType: p.planType,
              }
            : null,
        );
      }),
    };
    courseRepo = {
      findOneBy: jest.fn().mockImplementation(({ id }: any) => {
        if (id === NOT_TODAY_COURSE_ID)
          return Promise.resolve({
            id,
            name: "瑜珈",
            dayOfWeek: DayOfWeek.Thursday,
            start: "19:00",
            end: "20:00",
          });
        if (id === TODAY_COURSE_ID)
          return Promise.resolve({
            id,
            name: "有氧",
            dayOfWeek: DayOfWeek.Monday,
            start: "19:00",
            end: "20:00",
          });
        return Promise.resolve(null);
      }),
    };
    db.courses.set(NOT_TODAY_COURSE_ID, null);
    db.courses.set(TODAY_COURSE_ID, null);
    replyMessage.mockImplementation(() => {
      events.push("reply");
      return Promise.resolve({});
    });
    showLoadingAnimation.mockResolvedValue({});
    const transaction = async (work: any) => {
      const r = await db.transaction(work);
      events.push("commit");
      return r;
    };
    service = new LineService(
      new ConfigService({}),
      {} as never,
      traineeRepo as never,
      {} as never,
      planRepo as never,
      courseRepo as never,
      {
        transaction,
        manager: db.manager({ id: 0, held: new Set(), releases: [] }),
      } as never,
    );
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  describe("額度已滿", () => {
    it.each([
      ["debut", "/debut/3/0"],
      ["otherDay", "/otherDay/3/0"],
      ["again 新格式", `/again/3/0/2/${TODAY}`],
      ["again 舊格式", "/again/3/0"],
    ])("%s 被擋下，不 save、不重算", async (_n, data) => {
      setupPlan(2, [TODAY_AT, YESTERDAY_AT]);
      await postback(data);
      expect(db.saveCount).toBe(0);
      expect(db.recomputeLog).toEqual([]);
      expect(bulletsOfLast()).toEqual(["此訓練計畫的額度已用完，請洽詢教練"]);
    });

    it("額度用完而且今天已有紀錄 → 回額度已用完，不是重複簽到確認", async () => {
      setupPlan(1, [TODAY_AT]);
      await postback("/debut/3/0");
      expect(lastAlt()).toBe("簽到失敗");
      expect(bulletsOfLast()).toEqual(["此訓練計畫的額度已用完，請洽詢教練"]);
    });

    it("額度用完而且不是今天的課程（debut）→ 預檢擋下，不開交易", async () => {
      setupPlan(1, [YESTERDAY_AT]);
      await postback(`/debut/3/${NOT_TODAY_COURSE_ID}`);
      expect(bulletsOfLast()).toEqual(["此訓練計畫的額度已用完，請洽詢教練"]);
      expect(db.lockLog).toEqual([]);
      expect(countTxIds).toEqual([0]);
    });

    it("預檢放行，但鎖內發現額度已滿 → 以鎖內的結果為準", async () => {
      setupPlan(2, [YESTERDAY_AT]);
      await postback(`/debut/3/${NOT_TODAY_COURSE_ID}`);
      expect(lastAlt()).toBe("非今日課程");
      // 使用者按下確定之前，額度被別人用完
      db.addRecord({ trainingPlan: 3, createdDate: YESTERDAY_AT });
      await postback(`/otherDay/3/${NOT_TODAY_COURSE_ID}`);
      expect(bulletsOfLast()).toEqual(["此訓練計畫的額度已用完，請洽詢教練"]);
      expect(db.saveCount).toBe(0);
    });

    it("不是今天的課程而且額度還有剩 → notTodayCourseMessage；預檢只出現在這條路徑", async () => {
      setupPlan(5, [YESTERDAY_AT]);
      await postback(`/debut/3/${NOT_TODAY_COURSE_ID}`);
      expect(lastAlt()).toBe("非今日課程");
      expect(countTxIds).toEqual([0]);
      expect(db.lockLog).toEqual([]);

      countTxIds.length = 0;
      await postback(`/debut/3/${TODAY_COURSE_ID}`);
      expect(countTxIds).toEqual([1]); // 只有交易內計數，沒有預檢
    });

    it("quota = 0 → 擋下", async () => {
      setupPlan(0);
      await postback("/debut/3/0");
      expect(db.saveCount).toBe(0);
      expect(bulletsOfLast()).toEqual(["此訓練計畫的額度已用完，請洽詢教練"]);
    });

    it("已經超額的舊資料 → 擋下，start／end 不變", async () => {
      setupPlan(2, [TODAY_AT, YESTERDAY_AT, YESTERDAY_AT]);
      plan().start = new Date("2020-01-01T00:00:00Z");
      plan().end = new Date("2020-01-02T00:00:00Z");
      await postback("/debut/3/0");
      expect(db.saveCount).toBe(0);
      expect(plan().start).toEqual(new Date("2020-01-01T00:00:00Z"));
      expect(plan().end).toEqual(new Date("2020-01-02T00:00:00Z"));
    });

    it("額度從鎖住的列讀取（交易外讀到 10、鎖內讀到 2）", async () => {
      setupPlan(2, [YESTERDAY_AT, YESTERDAY_AT]);
      outsideQuota = 10;
      await postback("/debut/3/0");
      expect(db.saveCount).toBe(0);
      expect(bulletsOfLast()).toEqual(["此訓練計畫的額度已用完，請洽詢教練"]);
    });
  });

  describe("併發（barrier）", () => {
    /** 第一個到達 afterCount 的交易會停住，直到 gate 被放行 */
    const gateFirstCount = () => {
      const gate = new Deferred();
      let gated = false;
      db.hooks.afterCount = async () => {
        if (!gated) {
          gated = true;
          await gate.promise;
        }
      };
      return gate;
    };

    it("剩 1 堂時同時兩個合法的 /again → 只 save 一次", async () => {
      setupPlan(3, [TODAY_AT, YESTERDAY_AT]);
      const gate = gateFirstCount();
      const a = postback(`/again/3/0/2/${TODAY}`);
      await flush();
      const b = postback(`/again/3/0/2/${TODAY}`);
      await flush();
      expect(db.waiters.get("plan:3")).toBe(1);
      expect(db.saveCount).toBe(0);
      gate.resolve();
      await Promise.all([a, b]);
      expect(db.saveCount).toBe(1);
      expect(db.activeRecords(3)).toHaveLength(3);
    });

    it("反向驗證：不加鎖時，同樣的情境會 save 兩次（證明測試抓得到問題）", async () => {
      db.lockingEnabled = false;
      setupPlan(3, [TODAY_AT, YESTERDAY_AT]);
      const gate = gateFirstCount();
      const a = postback(`/again/3/0/2/${TODAY}`);
      await flush();
      const b = postback(`/again/3/0/2/${TODAY}`);
      await flush();
      gate.resolve();
      await Promise.all([a, b]);
      expect(db.saveCount).toBe(2);
    });

    it("併發兩個 /debut → 一個 save，另一個回重複簽到確認（帶新的 used 與今天日期）", async () => {
      setupPlan(5);
      const gate = gateFirstCount();
      const a = postback("/debut/3/0");
      await flush();
      const b = postback("/debut/3/0");
      await flush();
      gate.resolve();
      await Promise.all([a, b]);
      expect(db.saveCount).toBe(1);
      expect(lastAlt()).toBe("重複簽到");
      expect(lastButtons()[0].action.data).toBe(`/again/3/0/1/${TODAY}`);
    });

    it("updateTrainingPlan 這類持有計畫鎖的交易會讓簽到等待（共用同一把鎖）", async () => {
      setupPlan(5);
      const gate = new Deferred();
      let held = false;
      db.hooks.afterLock = async (key, tx) => {
        if (key === "plan:3" && tx.id === 1 && !held) {
          held = true;
          await gate.promise;
        }
      };
      // 另一個交易先鎖住計畫（模擬管理端改額度）
      const other = db.transaction(async (manager: any) => {
        await db.fakeModule().lockPlansForUpdate(manager, [3]);
      });
      await flush();
      const p = postback("/debut/3/0");
      await flush();
      expect(db.waiters.get("plan:3")).toBe(1);
      expect(db.saveCount).toBe(0);
      gate.resolve();
      await Promise.all([other, p]);
      expect(db.saveCount).toBe(1);
    });
  });

  describe("/again 防重放", () => {
    it("連點 /again 只寫入一筆", async () => {
      setupPlan(5, [TODAY_AT, YESTERDAY_AT]);
      await postback(`/again/3/0/2/${TODAY}`);
      await postback(`/again/3/0/2/${TODAY}`);
      expect(db.saveCount).toBe(1);
      expect(lastAlt()).toBe("簽到確認已失效");
    });

    it("跨日重放：日期不符 → staleConfirm", async () => {
      setupPlan(5, [TODAY_AT, YESTERDAY_AT]);
      await postback(`/again/3/0/2/${YESTERDAY}`);
      expect(db.saveCount).toBe(0);
      expect(lastAlt()).toBe("簽到確認已失效");
    });

    it("條件相符但今天沒有紀錄 → staleConfirm", async () => {
      setupPlan(5, [YESTERDAY_AT, YESTERDAY_AT]);
      await postback(`/again/3/0/2/${TODAY}`);
      expect(db.saveCount).toBe(0);
      expect(lastAlt()).toBe("簽到確認已失效");
    });

    it("expectedUsed 不符 → staleConfirm", async () => {
      setupPlan(5, [TODAY_AT, YESTERDAY_AT]);
      await postback(`/again/3/0/1/${TODAY}`);
      expect(db.saveCount).toBe(0);
      expect(lastAlt()).toBe("簽到確認已失效");
    });

    it("舊格式：今天有紀錄 → 回新格式的重複簽到確認；沒有 → staleConfirm；都不 save", async () => {
      setupPlan(5, [TODAY_AT]);
      await postback("/again/3/0");
      expect(lastAlt()).toBe("重複簽到");
      expect(lastButtons()[0].action.data).toBe(`/again/3/0/1/${TODAY}`);
      expect(db.saveCount).toBe(0);

      db.records.length = 0;
      db.addRecord({ trainingPlan: 3, createdDate: YESTERDAY_AT });
      await postback("/again/3/0");
      expect(lastAlt()).toBe("簽到確認已失效");
      expect(db.saveCount).toBe(0);
    });

    it("ABA 記錄性測試：同一天、計數回到相同值 → 寫入，但不超額", async () => {
      // 確認訊息當下 used = 2；之後刪一筆再補一筆，used 仍是 2
      setupPlan(3, [TODAY_AT, YESTERDAY_AT]);
      await postback(`/again/3/0/2/${TODAY}`);
      expect(db.saveCount).toBe(1);
      expect(db.activeRecords(3)).toHaveLength(3);
      await postback(`/again/3/0/2/${TODAY}`);
      expect(db.activeRecords(3)).toHaveLength(3);
    });
  });

  describe("審查修正", () => {
    it("非團課計畫帶課程 id → courseNotFound，不寫入；預檢也不進行（不是 notToday）", async () => {
      db.plans.get(3).planType = "PrivateTraining";
      for (const data of [
        `/debut/3/${TODAY_COURSE_ID}`,
        `/debut/3/${NOT_TODAY_COURSE_ID}`,
        `/otherDay/3/${TODAY_COURSE_ID}`,
        `/again/3/${TODAY_COURSE_ID}`,
      ]) {
        await postback(data);
        expect(bulletsOfLast()).toEqual([
          "找不到這堂課程，請重新點選「訓練簽到」",
        ]);
      }
      expect(db.saveCount).toBe(0);
    });

    it("團課計畫配課程 0 不被擋（不加反方向檢查）", async () => {
      await postback("/debut/3/0");
      expect(db.saveCount).toBe(1);
    });

    it("/again 新格式失效且額度已滿 → staleConfirm（不是額度已用完）", async () => {
      setupPlan(2, [TODAY_AT, YESTERDAY_AT]);
      await postback(`/again/3/0/1/${TODAY}`);
      expect(lastAlt()).toBe("簽到確認已失效");
      await postback(`/again/3/0/2/${YESTERDAY}`);
      expect(lastAlt()).toBe("簽到確認已失效");
    });

    it("/again 新格式有效但額度已滿 → 額度已用完；debut／舊格式仍先檢查額度", async () => {
      setupPlan(2, [TODAY_AT, YESTERDAY_AT]);
      await postback(`/again/3/0/2/${TODAY}`);
      expect(bulletsOfLast()).toEqual(["此訓練計畫的額度已用完，請洽詢教練"]);
      await postback("/debut/3/0");
      expect(bulletsOfLast()).toEqual(["此訓練計畫的額度已用完，請洽詢教練"]);
      expect(db.saveCount).toBe(0);
    });

    it("交易外只在 debut 且帶課程時才查計畫與開課；trainee 一律查", async () => {
      for (const data of ["/debut/3/0", `/otherDay/3/${TODAY_COURSE_ID}`]) {
        await postback(data);
      }
      expect(planRepo.findOne).not.toHaveBeenCalled();
      expect(courseRepo.findOneBy).not.toHaveBeenCalled();
      expect(traineeRepo.findOneBy).toHaveBeenCalledTimes(2);
      await postback(`/debut/3/${TODAY_COURSE_ID}`);
      expect(planRepo.findOne).toHaveBeenCalledTimes(1);
      expect(courseRepo.findOneBy).toHaveBeenCalledTimes(1);
    });

    it("計畫不存在（debut 無課程）由交易內回 planNotFound", async () => {
      await postback("/debut/77/0");
      expect(bulletsOfLast()).toEqual(["找不到可用的訓練計畫"]);
    });

    it("/again 新格式成功寫入：補滿最後一堂並設定 end", async () => {
      setupPlan(3, [TODAY_AT, YESTERDAY_AT]);
      await postback(`/again/3/0/2/${TODAY}`);
      expect(db.saveCount).toBe(1);
      expect(plan().end).toEqual(db.records[2].createdDate);
      expect(lastAlt()).toBe("簽到完成");
    });

    it("同計畫不同學員的 hasToday 互不影響", async () => {
      db.addRecord({ trainingPlan: 3, trainee: 2, createdDate: TODAY_AT });
      await postback("/debut/3/0");
      expect(db.saveCount).toBe(1);
      expect(lastAlt()).toBe("簽到完成");
    });

    it("台北時間跨日邊界：UTC 15:59:59 仍是同一天，16:00:00 換日", async () => {
      jest.setSystemTime(Date.parse("2026-12-07T15:59:59Z"));
      db.addRecord({
        trainingPlan: 3,
        createdDate: new Date("2026-12-07T15:59:58Z"),
      });
      await postback("/debut/3/0");
      expect(lastAlt()).toBe("重複簽到");
      expect(lastButtons()[0].action.data).toBe("/again/3/0/1/20261207");
      jest.setSystemTime(Date.parse("2026-12-07T16:00:00Z"));
      await postback("/debut/3/0");
      expect(db.saveCount).toBe(1);
      expect(lastAlt()).toBe("簽到完成");
    });

    it("回覆錯誤沒有 status 時不拋出，warn 不帶 status", async () => {
      replyMessage.mockRejectedValue(new Error("network"));
      await expect(postback("/debut/3/0")).resolves.toBeUndefined();
      const logged = JSON.stringify(warn.mock.calls);
      expect(logged).toContain("checkin:reply failed after commit");
      expect(logged).not.toContain("status=");
    });
  });

  describe("start／end 重算", () => {
    it("quota = 3：第 1、2、3 堂之後的 start／end", async () => {
      setupPlan(3);
      await postback("/debut/3/0");
      const first = db.records[0].createdDate;
      expect(plan().start).toEqual(first);
      expect(plan().end).toBeNull();

      await postback(`/again/3/0/1/${TODAY}`);
      expect(plan().start).toEqual(first);
      expect(plan().end).toBeNull();

      await postback(`/again/3/0/2/${TODAY}`);
      expect(plan().start).toEqual(first);
      expect(plan().end).toEqual(db.records[2].createdDate);
      expect(db.recomputeLog).toEqual([3, 3, 3]);
    });

    it("quota = 1：第一堂之後 start === end；之後被擋下", async () => {
      setupPlan(1);
      await postback("/debut/3/0");
      expect(plan().start).toEqual(plan().end);
      expect(plan().start).not.toBeNull();
      await postback(`/again/3/0/1/${TODAY}`);
      expect(db.saveCount).toBe(1);
    });

    it("軟刪除不計入；全部刪除後再簽到，start 會變成新的那一筆", async () => {
      setupPlan(2, [YESTERDAY_AT, YESTERDAY_AT]);
      db.records[0].deletedDate = new Date();
      await postback("/debut/3/0");
      expect(db.saveCount).toBe(1);

      for (const r of db.records) r.deletedDate = new Date();
      await postback("/otherDay/3/0");
      const last = db.records[db.records.length - 1];
      expect(plan().start).toEqual(last.createdDate);
    });

    it("save 沒有帶回任何值 → 不拋例外、仍然重算、回覆格式正確", async () => {
      db.saveReturnsNothing = true;
      setupPlan(5);
      await expect(postback("/debut/3/0")).resolves.toBeUndefined();
      expect(db.recomputeLog).toEqual([3]);
      expect(lastAlt()).toBe("簽到完成");
    });
  });

  describe("交易內重新確認", () => {
    it("Trainee 已失效 → 找不到你的資料，不 save", async () => {
      db.trainees.delete(1);
      await postback("/debut/3/0");
      expect(db.saveCount).toBe(0);
      expect(bulletsOfLast()).toEqual(["找不到你的資料"]);
    });

    it("開課已被軟刪除 → courseNotFound；開課以 pessimistic_read 查詢，順序在計畫鎖之後", async () => {
      db.courses.set(TODAY_COURSE_ID, new Date());
      await postback(`/debut/3/${TODAY_COURSE_ID}`);
      expect(db.saveCount).toBe(0);
      expect(bulletsOfLast()).toEqual([
        "找不到這堂課程，請重新點選「訓練簽到」",
      ]);
      const lookup = db.courseLookups[0];
      expect(lookup.opts.lock).toEqual({ mode: "pessimistic_read" });
      expect(lookup.opts.loadEagerRelations).toBe(false);
      expect(lookup.locksHeld).toBeGreaterThan(0);
    });

    it("計畫在交易內已軟刪除 → planNotFound", async () => {
      plan().deletedDate = new Date();
      await postback("/debut/3/0");
      expect(db.saveCount).toBe(0);
      expect(bulletsOfLast()).toEqual(["找不到可用的訓練計畫"]);
    });

    it("計畫在交易內已不存在 → planNotFound", async () => {
      planRepo.findOne.mockResolvedValue({ id: 77, quota: 5 });
      await postback("/debut/77/0");
      expect(db.saveCount).toBe(0);
      expect(bulletsOfLast()).toEqual(["找不到可用的訓練計畫"]);
    });
  });

  describe("拿不到鎖", () => {
    it.each(["55P03", "40P01"])("%s → 系統忙碌", async (code) => {
      db.hooks.afterLock = () => {
        throw Object.assign(new Error("x"), { code });
      };
      await postback("/debut/3/0");
      expect(bulletsOfLast()).toEqual(["系統忙碌，請稍後再試"]);
      expect(db.saveCount).toBe(0);
    });

    it("其他錯誤 → rejects", async () => {
      db.hooks.afterLock = () => {
        throw Object.assign(new Error("x"), { code: "23505" });
      };
      await expect(postback("/debut/3/0")).rejects.toBeDefined();
    });

    it("lock_timeout 設為 1500ms", async () => {
      const queries: unknown[][] = [];
      const manager = db.manager({ id: 5, held: new Set(), releases: [] });
      const original = manager.query;
      manager.query = (sql: string, params: unknown[]) => {
        queries.push([sql, params]);
        return original(sql, params);
      };
      (service as any).dataSource = {
        transaction: (work: any) => work(manager),
        manager,
      };
      await postback("/debut/3/0");
      expect(queries[0]).toEqual([
        "SELECT set_config('lock_timeout', $1, true)",
        ["1500ms"],
      ]);
    });
  });

  describe("postback 輸入", () => {
    it.each([
      "/debut/1.5/0",
      "/debut/1e2/0",
      "/debut/2147483648/0",
      "/debut/0/0",
      "/debut/-1/0",
      "/debut/01/0",
      "/debut//0",
      "/debut/3/0/1",
      "/debut/3/abc",
      "/debut/3/00",
      `/again/3/0/0/${TODAY}`,
      `/again/3/0/1.5/${TODAY}`,
      "/again/3/0/2/2026120",
      "/again/3/0/2",
      "/unknown/3/0",
    ])(
      "%j → 不回覆、不查 DB、不開交易、不呼叫 showLoadingAnimation",
      async (data) => {
        await postback(data);
        expect(replyMessage).not.toHaveBeenCalled();
        expect(showLoadingAnimation).not.toHaveBeenCalled();
        expect(traineeRepo.findOneBy).not.toHaveBeenCalled();
        expect(planRepo.findOne).not.toHaveBeenCalled();
        expect(db.lockLog).toEqual([]);
        expect(warn).toHaveBeenCalledWith(
          "line:checkin ignored-invalid-postback",
        );
        expect(JSON.stringify(warn.mock.calls)).not.toContain(data || "\u0000");
      },
    );

    it("邊界值 2147483647 可通過解析（進入交易）", async () => {
      await postback("/debut/2147483647/0");
      expect(db.lockLog).toContain("tx1:plan:2147483647");
    });

    it("舊版 3 段式 /debut/3 視為沒有課程，正常簽到", async () => {
      await postback("/debut/3");
      expect(db.saveCount).toBe(1);
    });
  });

  describe("來源與身分", () => {
    it.each([
      ["group", { type: "group", groupId: "G1", userId: USER_ID }],
      ["room", { type: "room", roomId: "R1", userId: USER_ID }],
      ["沒有 source", null],
    ])("%s → 忽略，記固定 warn", async (_n, source) => {
      await postback("/debut/3/0", source);
      expect(replyMessage).not.toHaveBeenCalled();
      expect(showLoadingAnimation).not.toHaveBeenCalled();
      expect(getProfile).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith("line:checkin ignored-non-user-source");
    });

    it.each(["", "Uabc", "u" + "d".repeat(32), "U" + "D".repeat(32)])(
      "userId %j 不合法 → 忽略",
      async (userId) => {
        await postback("/debut/3/0", { type: "user", userId });
        expect(replyMessage).not.toHaveBeenCalled();
        expect(showLoadingAnimation).not.toHaveBeenCalled();
        expect(getProfile).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledWith("line:checkin ignored-invalid-user");
      },
    );

    it("showLoadingAnimation 失敗不影響後續流程", async () => {
      showLoadingAnimation.mockRejectedValue(new Error("429"));
      await postback("/debut/3/0");
      expect(db.saveCount).toBe(1);
      expect(warn).toHaveBeenCalledWith("line:loading failed");
    });
  });

  describe("回覆", () => {
    it("回覆發生在交易 commit 之後", async () => {
      await postback("/debut/3/0");
      expect(events).toEqual(["commit", "reply"]);
    });

    it("commit 後回覆失敗：正常 resolve，只記 status，不外洩 token、userId、replyToken", async () => {
      const error = Object.assign(new Error("Bearer test-secret-token"), {
        status: 500,
        headers: { Authorization: "Bearer test-secret-token" },
        config: { headers: { Authorization: "Bearer test-secret-token" } },
        body: USER_ID,
      });
      replyMessage.mockRejectedValue(error);
      await expect(postback("/debut/3/0")).resolves.toBeUndefined();
      expect(db.saveCount).toBe(1);
      const logged = JSON.stringify([
        warn.mock.calls,
        errSpy.mock.calls,
        logSpy.mock.calls,
      ]);
      expect(logged).toContain("checkin:reply failed after commit");
      expect(logged).toContain("status=500");
      for (const secret of [
        "test-secret-token",
        "Bearer",
        USER_ID,
        "rt-secret",
      ]) {
        expect(logged).not.toContain(secret);
      }
    });

    it("其他回覆失敗：記 checkin:reply failed，不往外拋", async () => {
      replyMessage.mockRejectedValue({ status: 400 });
      setupPlan(1, [YESTERDAY_AT]);
      await expect(postback("/debut/3/0")).resolves.toBeUndefined();
      expect(JSON.stringify(warn.mock.calls)).toContain(
        "checkin:reply failed status=400",
      );
    });
  });
});
