/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-explicit-any, @typescript-eslint/no-this-alias -- jest mock 與假 DB 的參數為 any */
/**
 * 簽到額度防護測試用的 in-memory 假 DB（只給 spec 使用，不被正式程式引用）。
 *
 * - 假的 plan-quota helper 直接操作 in-memory 資料；鎖住的計畫列只回傳純量欄位（關聯屬性一律剝掉）。
 * - 每個 planId、recordId 各有一個 promise mutex，交易結束時釋放；並記錄取鎖順序。
 * - hooks 提供注入點（afterLock／afterCount），由測試控制 promise 來排定併發順序，不依賴 setTimeout。
 * - lockingEnabled=false 可切換成不加鎖的模式，用來反向驗證測試真的能抓到競態。
 */
import dayjs from "dayjs";
import utc from "dayjs/plugin/utc";
import timezone from "dayjs/plugin/timezone";

dayjs.extend(utc);
dayjs.extend(timezone);

export interface FakePlan {
  id: number;
  quota: number;
  planType: string;
  start: Date | null;
  end: Date | null;
  deletedDate: Date | null;
  trainee: { id: number } | null;
  /** 只在重新查詢（relations）時才會帶出 */
  [key: string]: unknown;
}

export interface FakeRecord {
  id: number;
  trainingPlan: number | null;
  trainee: number | null;
  openingCourse: number | null;
  createdDate: Date;
  deletedDate: Date | null;
  editor: number | null;
}

class Mutex {
  private tail: Promise<void> = Promise.resolve();
  busy = 0;
  acquire(): Promise<() => void> {
    let release!: () => void;
    const next = new Promise<void>((r) => (release = r));
    const prev = this.tail;
    this.tail = prev.then(() => next);
    this.busy++;
    return prev.then(() => () => {
      this.busy--;
      release();
    });
  }
}

export interface FakeTx {
  id: number;
  held: Set<string>;
  releases: Array<() => void>;
}

export class Deferred<T = void> {
  promise: Promise<T>;
  resolve!: (v: T) => void;
  constructor() {
    this.promise = new Promise<T>((r) => (this.resolve = r));
  }
}

/** 讓出事件迴圈，直到所有已排定的 microtask 都跑完 */
export const flush = async (n = 30): Promise<void> => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};

export class FakeDb {
  plans = new Map<number, FakePlan>();
  records: FakeRecord[] = [];
  trainees = new Set<number>();
  /** 開課：id → deletedDate */
  courses = new Map<number, Date | null>();
  nextRecordId = 1;
  clock = new Date("2026-12-07T02:00:00Z");
  lockingEnabled = true;
  lockLog: string[] = [];
  saveCount = 0;
  saveReturnsNothing = false;
  /** 開課查詢紀錄：呼叫參數與當時已取得的鎖數量 */
  courseLookups: Array<{ opts: any; locksHeld: number }> = [];
  recomputeLog: number[] = [];
  queryLog: string[] = [];
  /** 取鎖等待中的數量（key → 數量） */
  waiters = new Map<string, number>();
  hooks: {
    afterLock?: (key: string, tx: FakeTx) => Promise<void> | void;
    afterCount?: (tx: FakeTx) => Promise<void> | void;
  } = {};
  private mutexes = new Map<string, Mutex>();
  private txSeq = 0;

  addPlan(over: Partial<FakePlan> & { id: number }): FakePlan {
    const plan: FakePlan = {
      quota: 10,
      planType: "PrivateTraining",
      start: null,
      end: null,
      deletedDate: null,
      trainee: { id: 1 },
      ...over,
    };
    this.plans.set(plan.id, plan);
    return plan;
  }

  addRecord(over: Partial<FakeRecord> & { trainingPlan: number | null }) {
    const rec: FakeRecord = {
      id: this.nextRecordId++,
      trainee: 1,
      openingCourse: null,
      createdDate: this.tick(),
      deletedDate: null,
      editor: null,
      ...over,
    };
    this.records.push(rec);
    return rec;
  }

  tick(): Date {
    const d = new Date(this.clock);
    this.clock = new Date(this.clock.getTime() + 1000);
    return d;
  }

  activeRecords(planId: number): FakeRecord[] {
    return this.records
      .filter((r) => r.trainingPlan === planId && !r.deletedDate)
      .sort(
        (a, b) =>
          a.createdDate.getTime() - b.createdDate.getTime() || a.id - b.id,
      );
  }

  private mutex(key: string): Mutex {
    let m = this.mutexes.get(key);
    if (!m) this.mutexes.set(key, (m = new Mutex()));
    return m;
  }

  async acquire(tx: FakeTx, key: string): Promise<void> {
    if (!tx.held.has(key)) {
      if (this.lockingEnabled) {
        const m = this.mutex(key);
        const waited = m.busy > 0;
        if (waited) this.waiters.set(key, (this.waiters.get(key) ?? 0) + 1);
        const release = await m.acquire();
        if (waited) this.waiters.set(key, (this.waiters.get(key) ?? 1) - 1);
        tx.releases.push(release);
      }
      tx.held.add(key);
    }
    this.lockLog.push(`tx${tx.id}:${key}`);
    await this.hooks.afterLock?.(key, tx);
  }

  /** 交易：結束（成功或失敗）時才釋放所有鎖 */
  transaction = async <T>(work: (manager: any) => Promise<T>): Promise<T> => {
    const tx: FakeTx = { id: ++this.txSeq, held: new Set(), releases: [] };
    try {
      return await work(this.manager(tx));
    } finally {
      for (const release of tx.releases) release();
    }
  };

  manager(tx: FakeTx): any {
    const db = this;
    const repoFor = (entity: { name: string }) => db.repo(entity.name);
    return {
      __fake: { db, tx },
      getRepository: repoFor,
      query: (sql: string, params: unknown[] = []) => {
        db.queryLog.push(sql);
        if (sql.includes("set_config")) return Promise.resolve([]);
        if (sql.includes("Asia/Taipei")) {
          const [traineeId, planId, day] = params as [number, number, string];
          const hit = db.records.some(
            (r) =>
              r.trainee === traineeId &&
              r.trainingPlan === planId &&
              !r.deletedDate &&
              dayjs(r.createdDate).tz("Asia/Taipei").format("YYYY-MM-DD") ===
                day,
          );
          return Promise.resolve(hit ? [{ "?column?": 1 }] : []);
        }
        return Promise.reject(new Error(`unexpected query: ${sql}`));
      },
      findOne: (entity: { name: string }, opts: any) =>
        repoFor(entity).findOne(opts),
      create: (entity: { name: string }, v: any) => repoFor(entity).create(v),
      save: (entity: { name: string }, v: any) => repoFor(entity).save(v),
    };
  }

  private repo(name: string): any {
    const db = this;
    switch (name) {
      case "Trainee":
        return {
          findOne: ({ where }: any) =>
            Promise.resolve(
              db.trainees.has(where.id) ? { id: where.id } : null,
            ),
          findOneBy: ({ id }: any) =>
            Promise.resolve(db.trainees.has(id) ? { id } : null),
        };
      case "Coach":
        return {
          findOne: ({ where }: any) => Promise.resolve({ id: where.id }),
          findOneBy: ({ id }: any) => Promise.resolve({ id }),
        };
      case "OpeningCourse":
        return {
          findOne: (opts: any) => {
            db.courseLookups.push({ opts, locksHeld: db.lockLog.length });
            const { where } = opts;
            return Promise.resolve(
              db.courses.has(where.id) && !db.courses.get(where.id)
                ? { id: where.id }
                : null,
            );
          },
        };
      case "TrainingTimeSlot":
        return {
          delete: () => Promise.resolve(),
          create: (v: any) => v,
          save: (v: any) => Promise.resolve(v),
        };
      case "TrainingPlan":
        return {
          findOne: ({ where, relations }: any) => {
            const plan = db.plans.get(where.id);
            if (!plan || plan.deletedDate) return Promise.resolve(null);
            const copy: any = { ...plan };
            if (!relations) {
              delete copy.trainee;
            } else if (Array.isArray(relations)) {
              copy.trainingTimeSlot = [];
            }
            return Promise.resolve(copy);
          },
          update: ({ id }: any, patch: any) => {
            const plan = db.plans.get(id);
            if (plan) Object.assign(plan, patch);
            return Promise.resolve({ affected: plan ? 1 : 0 });
          },
        };
      case "TrainingRecord":
        return {
          create: (v: any) => v,
          save: (v: any) => {
            db.saveCount++;
            const rec: FakeRecord = {
              id: db.nextRecordId++,
              trainingPlan: v.trainingPlan?.id ?? null,
              trainee: v.trainee?.id ?? null,
              openingCourse: v.openingCourse?.id ?? null,
              createdDate: v.createdDate ?? db.tick(),
              deletedDate: null,
              editor: v.editor?.id ?? null,
            };
            db.records.push(rec);
            return Promise.resolve(
              db.saveReturnsNothing ? undefined : { ...v, id: rec.id },
            );
          },
          exists: ({ where }: any) =>
            Promise.resolve(
              db.records.some((r) => r.trainingPlan === where.trainingPlan.id),
            ),
          update: (where: any, patch: any) => {
            const targets = db.records.filter((r) =>
              where.id !== undefined
                ? r.id === where.id
                : r.trainingPlan === where.trainingPlan?.id,
            );
            for (const r of targets) {
              if ("trainingPlan" in patch)
                r.trainingPlan = patch.trainingPlan?.id ?? null;
              if ("createdDate" in patch) r.createdDate = patch.createdDate;
              if ("openingCourse" in patch)
                r.openingCourse = patch.openingCourse?.id ?? null;
              if ("editor" in patch) r.editor = patch.editor?.id ?? null;
            }
            return Promise.resolve({ affected: targets.length });
          },
          softDelete: ({ id }: any) => {
            const r = db.records.find((x) => x.id === id && !x.deletedDate);
            if (r) r.deletedDate = new Date(db.clock);
            return Promise.resolve({ affected: r ? 1 : 0 });
          },
        };
      default:
        throw new Error(`unexpected repository: ${name}`);
    }
  }

  // ---- 假的 plan-quota helper ----

  fakeModule(): Record<string, (...args: any[]) => any> {
    const db = this;
    const ctx = (manager: any): FakeTx => manager.__fake.tx;
    return {
      lockPlansForUpdate: async (manager: any, ids: number[]) => {
        const sorted = Array.from(new Set(ids)).sort((a, b) => a - b);
        const map = new Map<number, any>();
        for (const id of sorted) {
          await db.acquire(ctx(manager), `plan:${id}`);
          const p = db.plans.get(id);
          if (!p) continue;
          // 只回傳純量欄位的新物件，關聯屬性全部剝掉
          map.set(id, {
            id: p.id,
            quota: p.quota,
            planType: p.planType,
            start: p.start,
            end: p.end,
            deletedDate: p.deletedDate,
          });
        }
        return map;
      },
      lockRecordForUpdate: async (manager: any, id: number) => {
        await db.acquire(ctx(manager), `rec:${id}`);
        const r = db.records.find((x) => x.id === id);
        return r ? db.fk(r) : null;
      },
      readRecordFk: (_manager: any, id: number) => {
        const r = db.records.find((x) => x.id === id);
        return Promise.resolve(r ? db.fk(r) : null);
      },
      countActiveRecords: async (manager: any, planId: number) => {
        const n = db.activeRecords(planId).length;
        await db.hooks.afterCount?.(ctx(manager));
        return n;
      },
      recomputePlanDates: (_manager: any, planId: number) => {
        db.recomputeLog.push(planId);
        const plan = db.plans.get(planId);
        if (!plan || plan.deletedDate) return Promise.resolve();
        const active = db.activeRecords(planId);
        plan.start = active[0]?.createdDate ?? null;
        plan.end =
          plan.quota > 0 && active.length >= plan.quota
            ? active[plan.quota - 1].createdDate
            : null;
        return Promise.resolve();
      },
    };
  }

  fk(r: FakeRecord) {
    return {
      id: r.id,
      trainingPlan: r.trainingPlan,
      trainee: r.trainee,
      openingCourse: r.openingCourse,
      deletedDate: r.deletedDate,
    };
  }
}
