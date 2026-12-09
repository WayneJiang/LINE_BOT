/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-explicit-any, @typescript-eslint/no-this-alias -- jest mock 與假 DB 的參數為 any */
import {
  RECOMPUTE_PLAN_DATES_SQL,
  countActiveRecords,
  lockPlansForUpdate,
  lockRecordForUpdate,
  readRecordFk,
  recomputePlanDates,
} from "./plan-quota";

describe("lockPlansForUpdate", () => {
  it("去重並依 id 由小到大鎖，不帶 relations，withDeleted，loadEagerRelations:false", async () => {
    const order: number[] = [];
    const manager = {
      findOne: jest.fn((_e: unknown, opts: any) => {
        order.push(opts.where.id);
        if (opts.where.id === 7) return Promise.resolve(null);
        return Promise.resolve({
          id: opts.where.id,
          quota: 5,
          planType: "x",
          start: null,
          end: null,
          deletedDate: null,
          trainee: { id: 1 },
          coach: { id: 2 },
        });
      }),
    };
    const map = await lockPlansForUpdate(manager as never, [9, 4, 9, 7]);
    expect(order).toEqual([4, 7, 9]);
    for (const [, opts] of manager.findOne.mock.calls.map((c) => [
      c[0],
      c[1],
    ])) {
      expect(opts.lock).toEqual({ mode: "pessimistic_write" });
      expect(opts.withDeleted).toBe(true);
      expect(opts.loadEagerRelations).toBe(false);
      expect(opts.relations).toBeUndefined();
    }
    expect([...map.keys()]).toEqual([4, 9]);
    expect(map.get(4)).toEqual({
      id: 4,
      quota: 5,
      planType: "x",
      start: null,
      end: null,
      deletedDate: null,
    });
  });
});

describe("lockPlansForUpdate 防禦", () => {
  it("空陣列不查詢、回空 Map", async () => {
    const manager = { findOne: jest.fn() };
    const map = await lockPlansForUpdate(manager as never, []);
    expect(map.size).toBe(0);
    expect(manager.findOne).not.toHaveBeenCalled();
  });

  it.each([0, -1, 1.5, NaN, Infinity, "3" as unknown as number, null as never])(
    "id %p 不是正整數 → throw，不查詢",
    async (bad) => {
      const manager = { findOne: jest.fn() };
      await expect(
        lockPlansForUpdate(manager as never, [4, bad]),
      ).rejects.toThrow("invalid plan id");
      expect(manager.findOne).not.toHaveBeenCalled();
    },
  );

  it("Map 的 key 使用鎖住的列的 id", async () => {
    const manager = {
      findOne: jest.fn().mockResolvedValue({
        id: 4,
        quota: 1,
        planType: "x",
        start: null,
        end: null,
        deletedDate: null,
      }),
    };
    const map = await lockPlansForUpdate(manager as never, [4]);
    expect([...map.keys()]).toEqual([4]);
  });
});

describe("lockRecordForUpdate", () => {
  it("參數化 FOR UPDATE，讀原始 FK", async () => {
    const manager = {
      query: jest.fn().mockResolvedValue([{ id: 3, trainingPlan: 8 }]),
    };
    const row = await lockRecordForUpdate(manager as never, 3);
    const [sql, params] = manager.query.mock.calls[0];
    expect(sql).toContain("FOR UPDATE");
    expect(sql).toContain('"trainingPlan"');
    expect(sql).toContain("$1");
    expect(params).toEqual([3]);
    expect(row).toEqual({ id: 3, trainingPlan: 8 });
  });
  it("不存在回 null", async () => {
    const manager = { query: jest.fn().mockResolvedValue([]) };
    expect(await lockRecordForUpdate(manager as never, 3)).toBeNull();
  });
});

describe("readRecordFk", () => {
  it("不加鎖、參數化，讀原始 FK", async () => {
    const manager = {
      query: jest.fn().mockResolvedValue([{ id: 3, trainingPlan: null }]),
    };
    expect(await readRecordFk(manager as never, 3)).toEqual({
      id: 3,
      trainingPlan: null,
    });
    const [sql, params] = manager.query.mock.calls[0];
    expect(sql).not.toContain("FOR UPDATE");
    expect(params).toEqual([3]);
  });
});

describe("countActiveRecords", () => {
  it("只計未軟刪除，參數化", async () => {
    const manager = { query: jest.fn().mockResolvedValue([{ count: 4 }]) };
    expect(await countActiveRecords(manager as never, 5)).toBe(4);
    const [sql, params] = manager.query.mock.calls[0];
    expect(sql).toContain('"deletedDate" IS NULL');
    expect(params).toEqual([5]);
  });
});

describe("recomputePlanDates", () => {
  it("以參數化 SQL 重算，只改 start/end，排除軟刪除計畫與紀錄", async () => {
    const manager = { query: jest.fn().mockResolvedValue([]) };
    await recomputePlanDates(manager as never, 12);
    expect(manager.query).toHaveBeenCalledWith(RECOMPUTE_PLAN_DATES_SQL, [12]);
    expect(RECOMPUTE_PLAN_DATES_SQL).toContain(
      'ROW_NUMBER() OVER (ORDER BY r."createdDate", r.id)',
    );
    expect(RECOMPUTE_PLAN_DATES_SQL).toContain('pl."deletedDate" IS NULL');
    expect(RECOMPUTE_PLAN_DATES_SQL).toContain('r."deletedDate" IS NULL');
    expect(RECOMPUTE_PLAN_DATES_SQL).toContain("IS DISTINCT FROM");
    expect(RECOMPUTE_PLAN_DATES_SQL).not.toContain("updatedDate");
  });
});
