import { VenueRentalStatus } from "../enums/enum-constant";
import {
  FREELANCE_RENTAL_LOCK_NS,
  OVERLAP_SQL,
  OverlapCandidate,
  findOverlap,
  findOverlapInMemory,
  overlapParams,
  runWithCoachLock,
} from "./overlap";
import { CHECKIN_DEADLINE_SQL } from "./rental-status";
import {
  CHECKIN_WINDOW_MINUTES,
  LATE_CREATE_GRACE_MINUTES,
  MAX_RENTAL_MINUTES,
  parseCompact,
} from "./rental-time";

const t = (compact: string): Date => parseCompact(compact);
const now = t("202611261400");

let nextId = 1;
const row = (
  s: string,
  e: string,
  overrides: Partial<OverlapCandidate> = {},
): OverlapCandidate => ({
  id: nextId++,
  freelanceCoach: 1,
  startAt: t(s),
  endAt: t(e),
  status: VenueRentalStatus.CheckedIn,
  // 預設：昨天建立（窗外建立，簽到截止等同 start + 時間窗）
  createdDate: new Date(t(s).getTime() - 24 * 60 * 60 * 1000),
  ...overrides,
});

const query = (s: string, e: string, extra = {}) => ({
  coachId: 1,
  start: t(s),
  end: t(e),
  now,
  includeReserved: true,
  ...extra,
});

describe("overlap（半開區間）", () => {
  it("相鄰的時段不算重疊", () => {
    const rows = [row("202611261400", "202611261500")];
    expect(
      findOverlapInMemory(rows, query("202611261500", "202611261600")),
    ).toBeNull();
    expect(
      findOverlapInMemory(rows, query("202611261300", "202611261400")),
    ).toBeNull();
  });

  it("包含、被包含、部分重疊、完全相同", () => {
    const rows = [row("202611261400", "202611261600")];
    expect(
      findOverlapInMemory(rows, query("202611261430", "202611261500")),
    ).not.toBeNull();
    expect(
      findOverlapInMemory(rows, query("202611261300", "202611261700")),
    ).not.toBeNull();
    expect(
      findOverlapInMemory(rows, query("202611261500", "202611261700")),
    ).not.toBeNull();
    expect(
      findOverlapInMemory(rows, query("202611261400", "202611261600")),
    ).not.toBeNull();
  });

  it("CheckedIn 一律有效，即使已超過時間窗很久", () => {
    const rows = [row("202611260800", "202611261500")];
    expect(
      findOverlapInMemory(rows, query("202611261400", "202611261500")),
    ).not.toBeNull();
  });

  it("Reserved 以簽到截止（窗外建立時為 startAt + 15 分）為邊界", () => {
    const reserved = (s: string, e: string) =>
      row(s, e, { status: VenueRentalStatus.Reserved });
    // now = 14:00：13:45 開始的預約 + 15 分 = 14:00，仍有效
    expect(
      findOverlapInMemory(
        [reserved("202611261345", "202611261530")],
        query("202611261400", "202611261500"),
      ),
    ).not.toBeNull();
    // 13:44 開始 + 15 分 = 13:59 < 14:00：已確定未到，不擋
    expect(
      findOverlapInMemory(
        [reserved("202611261344", "202611261530")],
        query("202611261400", "202611261500"),
      ),
    ).toBeNull();
  });

  it("不同教練、已軟刪除的紀錄不擋", () => {
    const rows = [
      row("202611261400", "202611261600", { freelanceCoach: 2 }),
      row("202611261400", "202611261600", { deletedDate: new Date() }),
    ];
    expect(
      findOverlapInMemory(rows, query("202611261400", "202611261600")),
    ).toBeNull();
  });

  it("簽到確認：只看 CheckedIn，並排除自己", () => {
    const own = row("202611261400", "202611261600", {
      status: VenueRentalStatus.Reserved,
    });
    const other = row("202611261430", "202611261530", {
      status: VenueRentalStatus.Reserved,
    });
    const q = query("202611261400", "202611261600", {
      includeReserved: false,
      excludeId: own.id,
    });
    // 其他 Reserved 不擋，自己也被排除
    expect(findOverlapInMemory([own, other], q)).toBeNull();
    const checkedIn = row("202611261430", "202611261530");
    expect(findOverlapInMemory([own, other, checkedIn], q)).toBe(checkedIn);
  });

  it("下界為 startAt >= start - MAX_RENTAL_MINUTES（含）", () => {
    const lowerBound = new Date(
      t("202611261400").getTime() - MAX_RENTAL_MINUTES * 60 * 1000,
    );
    const q = query("202611261400", "202611261500");
    // 恰好在下界：納入查詢範圍（但其 endAt 不可能晚於 start，所以用較長的假資料驗證邊界語意）
    const atBound = row("202611260200", "202611261430");
    expect(atBound.startAt.getTime()).toBe(lowerBound.getTime());
    expect(findOverlapInMemory([atBound], q)).toBe(atBound);
    const beforeBound = row("202611260159", "202611261430");
    expect(findOverlapInMemory([beforeBound], q)).toBeNull();
  });

  it("回傳依 startAt 排序的第一筆", () => {
    const late = row("202611261500", "202611261600");
    const early = row("202611261400", "202611261530");
    expect(
      findOverlapInMemory([late, early], query("202611261400", "202611261600")),
    ).toBe(early);
  });
});

describe("簽到截止（寬限）套用到重疊", () => {
  const reserved = (s: string, e: string, createdCompact: string) =>
    row(s, e, {
      status: VenueRentalStatus.Reserved,
      createdDate: new Date(t(createdCompact).getTime() + 58_000),
    });
  const at = (compact: string, extraMs = 0) => ({
    ...query("202611261430", "202611261530"),
    now: new Date(t(compact).getTime() + extraMs),
  });

  it("14:14:58 建立的 14:00 預約：14:17 擋住 14:30、14:19:58.001 不擋", () => {
    const rows = [reserved("202611261400", "202611261500", "202611261414")];
    expect(findOverlapInMemory(rows, at("202611261417"))).toBe(rows[0]);
    // 截止 14:19:58.000（含）
    expect(findOverlapInMemory(rows, at("202611261419", 58_000))).toBe(rows[0]);
    expect(findOverlapInMemory(rows, at("202611261419", 58_001))).toBeNull();
  });

  it("13:00 建立的 14:00 預約在 14:16 不擋（回歸）", () => {
    const rows = [reserved("202611261400", "202611261500", "202611261300")];
    expect(findOverlapInMemory(rows, at("202611261416"))).toBeNull();
  });

  it("includeReserved: false 時 Reserved 都不擋（簽到模式）", () => {
    const rows = [reserved("202611261400", "202611261500", "202611261414")];
    expect(
      findOverlapInMemory(rows, {
        ...at("202611261417"),
        includeReserved: false,
      }),
    ).toBeNull();
  });
});

describe("OVERLAP_SQL 與參數", () => {
  it("SELECT 含 createdDate、WHERE 使用 CHECKIN_DEADLINE_SQL，不含硬編碼 INTERVAL", () => {
    expect(OVERLAP_SQL).toContain('"createdDate" FROM "VenueRental"');
    expect(OVERLAP_SQL).toContain(`${CHECKIN_DEADLINE_SQL} >= $4`);
    expect(OVERLAP_SQL).not.toContain("INTERVAL '15 minutes'");
    expect(OVERLAP_SQL).not.toContain('"source"');
    expect(CHECKIN_WINDOW_MINUTES + LATE_CREATE_GRACE_MINUTES).toBeLessThan(30);
  });

  it("包含 7 個參數，且與純函式的條件一致", () => {
    for (let i = 1; i <= 7; i++) expect(OVERLAP_SQL).toContain(`$${i}`);
    expect(OVERLAP_SQL).toContain('"startAt" < $3 AND "endAt" > $2');
    expect(OVERLAP_SQL).toContain("make_interval(mins => $5)");
    expect(OVERLAP_SQL).toContain('"startAt" >= $2::timestamp');
  });

  it("overlapParams 依序組出參數", () => {
    const q = query("202611261400", "202611261500", { excludeId: 9 });
    expect(overlapParams(q)).toEqual([
      1,
      q.start,
      q.end,
      now,
      MAX_RENTAL_MINUTES,
      true,
      9,
    ]);
    expect(overlapParams(query("202611261400", "202611261500"))[6]).toBeNull();
  });

  it("findOverlap 回傳第一筆或 null", async () => {
    const manager = { query: jest.fn().mockResolvedValueOnce([{ id: 5 }]) };
    await expect(
      findOverlap(manager, query("202611261400", "202611261500")),
    ).resolves.toEqual({ id: 5 });
    manager.query.mockResolvedValueOnce([]);
    await expect(
      findOverlap(manager, query("202611261400", "202611261500")),
    ).resolves.toBeNull();
  });
});

describe("runWithCoachLock", () => {
  it("transaction 內依序設定 lock_timeout、取得 advisory lock，再執行工作", async () => {
    const calls: string[] = [];
    const manager = {
      query: jest.fn((sql: string, params?: unknown[]) => {
        calls.push(sql.startsWith("SET") ? "timeout" : "lock");
        if (params) expect(params).toEqual([FREELANCE_RENTAL_LOCK_NS, 7]);
        return Promise.resolve([]);
      }),
    };
    const dataSource = {
      transaction: jest.fn((fn: (m: unknown) => Promise<unknown>) =>
        fn(manager),
      ),
    };
    const result = await runWithCoachLock(dataSource as never, 7, () => {
      calls.push("work");
      return Promise.resolve("done");
    });
    expect(result).toBe("done");
    expect(calls).toEqual(["timeout", "lock", "work"]);
    expect(manager.query.mock.calls[0][0]).toContain("lock_timeout");
  });

  it("拿不到鎖時錯誤原樣往外拋，不執行工作", async () => {
    const err = Object.assign(new Error("x"), { code: "55P03" });
    const manager = {
      query: jest.fn().mockResolvedValueOnce([]).mockRejectedValueOnce(err),
    };
    const dataSource = {
      transaction: jest.fn((fn: (m: unknown) => Promise<unknown>) =>
        fn(manager),
      ),
    };
    const work = jest.fn();
    await expect(runWithCoachLock(dataSource as never, 7, work)).rejects.toBe(
      err,
    );
    expect(work).not.toHaveBeenCalled();
  });
});

describe("OVERLAP_SQL 欄位", () => {
  it("不再選取 source", () => {
    expect(OVERLAP_SQL).not.toContain('"source"');
  });
});
