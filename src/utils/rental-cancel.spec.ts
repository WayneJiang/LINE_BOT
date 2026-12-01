import { VenueRentalStatus } from "../enums/enum-constant";
import {
  CANCEL_SELECT_SQL,
  CHECKED_IN_NOW_SQL,
  CHECKIN_ELIGIBLE_SQL,
  CANCEL_SQL,
  MY_RESERVATIONS_FIRST_SQL,
  MY_RESERVATIONS_NEXT_SQL,
  diagnoseCancellable,
  formatAuditLog,
  returningRows,
  runWithCoachTryLock,
} from "./rental-cancel";
import {
  FREELANCE_RENTAL_LOCK_NS,
  LOCK_TIMEOUT,
  runWithCoachLock,
} from "./overlap";
import { CHECKIN_DEADLINE_SQL, deriveRentalStatus } from "./rental-status";
import {
  CHECKIN_WINDOW_MINUTES,
  LATE_CREATE_GRACE_MINUTES,
} from "./rental-time";

const START = new Date("2026-12-01T06:00:00.000Z"); // 台北 14:00
const at = (offsetMs: number) => new Date(START.getTime() + offsetMs);
const row = (over: Record<string, unknown> = {}) => ({
  startAt: START,
  createdDate: null as Date | null,
  status: VenueRentalStatus.Reserved,
  deletedDate: null as Date | null,
  ...over,
});

describe("SQL 常數", () => {
  it("列表 SQL：只列 Reserved、尚未開始、未取消，且依 startAt / id 排序", () => {
    for (const sql of [MY_RESERVATIONS_FIRST_SQL, MY_RESERVATIONS_NEXT_SQL]) {
      expect(sql).toContain(`"status" = 'Reserved'`);
      expect(sql).toContain(`"startAt" > $2::timestamp`);
      expect(sql).toContain(`"deletedDate" IS NULL`);
      expect(sql).toContain(`"freelanceCoach" = $1`);
      expect(sql).toContain(`ORDER BY "startAt", "id"`);
      expect(sql).toContain("LIMIT $3");
    }
    expect(MY_RESERVATIONS_FIRST_SQL).not.toContain("$4");
    expect(MY_RESERVATIONS_NEXT_SQL).toContain(
      `("startAt", "id") > ($4::timestamp, $5::int)`,
    );
  });

  it("CANCEL_SQL：參數順序與條件", () => {
    expect(CANCEL_SQL).toContain(`"id" = $1 AND "freelanceCoach" = $2`);
    expect(CANCEL_SQL).toContain(`"status" = 'Reserved'`);
    expect(CANCEL_SQL).toContain(`"deletedDate" IS NULL`);
    expect(CANCEL_SQL).toContain(`$3::timestamp < "startAt"`);
    expect(CANCEL_SQL).toContain(`SET "deletedDate" = $3::timestamp`);
    expect(CANCEL_SQL).toContain("RETURNING");
  });

  it("CANCEL_SELECT_SQL 不過濾 deletedDate（才能診斷已取消）", () => {
    expect(CANCEL_SELECT_SQL).not.toContain("IS NULL");
    expect(CANCEL_SELECT_SQL).toContain(`"freelanceCoach" = $2`);
  });

  it("CANCEL_SELECT_SQL 含 createdDate", () => {
    expect(CANCEL_SELECT_SQL).toContain('"createdDate"');
  });
});

describe("CHECKIN_ELIGIBLE_SQL", () => {
  it("綁定本人、Reserved、未軟刪除、簽到截止與以常數組出的下界", () => {
    expect(CHECKIN_ELIGIBLE_SQL).toContain('"freelanceCoach" = $1');
    expect(CHECKIN_ELIGIBLE_SQL).toContain(`"status" = 'Reserved'`);
    expect(CHECKIN_ELIGIBLE_SQL).toContain('"deletedDate" IS NULL');
    expect(CHECKIN_ELIGIBLE_SQL).toContain('"createdDate"');
    expect(CHECKIN_ELIGIBLE_SQL).toContain(
      `${CHECKIN_DEADLINE_SQL} >= $2::timestamp`,
    );
    expect(CHECKIN_ELIGIBLE_SQL).toContain(
      `"startAt" >= $2::timestamp - make_interval(mins => ${CHECKIN_WINDOW_MINUTES + LATE_CREATE_GRACE_MINUTES})`,
    );
    expect(CHECKIN_ELIGIBLE_SQL).toContain(
      `"startAt" <= $2::timestamp + make_interval(mins => ${CHECKIN_WINDOW_MINUTES})`,
    );
    expect(CHECKIN_ELIGIBLE_SQL).not.toContain("INTERVAL '15 minutes'");
    expect(CHECKIN_ELIGIBLE_SQL).toContain('ORDER BY "startAt", "id"');
  });
});

describe("CHECKED_IN_NOW_SQL", () => {
  it("綁定本人、$n::timestamp、參數化的時間窗與上限，不硬編碼 15 分鐘", () => {
    expect(CHECKED_IN_NOW_SQL).toContain('"freelanceCoach" = $1');
    expect(CHECKED_IN_NOW_SQL).toContain("$2::timestamp");
    expect(CHECKED_IN_NOW_SQL).toContain("make_interval(mins => $3)");
    expect(CHECKED_IN_NOW_SQL).toContain("make_interval(mins => $4)");
    expect(CHECKED_IN_NOW_SQL).not.toContain("INTERVAL '15 minutes'");
    expect(CHECKED_IN_NOW_SQL).toContain("'CheckedIn'");
    expect(CHECKED_IN_NOW_SQL).toContain('"deletedDate" IS NULL');
  });

  it("邊界語意：endAt > now（endAt == now 不算進行中）、取最新一筆、既有長時段由 MAX_RENTAL_MINUTES 下界涵蓋", () => {
    expect(CHECKED_IN_NOW_SQL).toContain('"endAt" > $2::timestamp');
    expect(CHECKED_IN_NOW_SQL).toContain(
      'ORDER BY "startAt" DESC, "id" DESC LIMIT 1',
    );
    expect(CHECKED_IN_NOW_SQL).toContain(
      '"startAt" >= $2::timestamp - make_interval(mins => $3)',
    );
  });
});

describe("diagnoseCancellable", () => {
  it("5 種情況與優先順序", () => {
    const now = at(-60_000);
    expect(diagnoseCancellable(null, now)).toBe("NOT_FOUND");
    expect(diagnoseCancellable(undefined, now)).toBe("NOT_FOUND");
    expect(diagnoseCancellable(row(), now)).toBe("OK");
    // 已取消優先於已簽到、已開始
    expect(
      diagnoseCancellable(
        row({
          deletedDate: new Date(),
          status: VenueRentalStatus.CheckedIn,
        }),
        at(60_000),
      ),
    ).toBe("ALREADY_CANCELLED");
    // 已簽到優先於已開始 / 未到
    expect(
      diagnoseCancellable(
        row({ status: VenueRentalStatus.CheckedIn }),
        at(3_600_000),
      ),
    ).toBe("CHECKED_IN");
  });

  it("邊界：-1ms OK；0 STARTED；+15 分 STARTED；+15 分 1ms NO_SHOW", () => {
    expect(diagnoseCancellable(row(), at(-1))).toBe("OK");
    expect(diagnoseCancellable(row(), at(0))).toBe("STARTED");
    expect(diagnoseCancellable(row(), at(15 * 60_000))).toBe("STARTED");
    expect(diagnoseCancellable(row(), at(15 * 60_000 + 1))).toBe("NO_SHOW");
  });

  it("簽到寬限：14:14:58 建立的在 14:17 為 STARTED、14:20 為 NO_SHOW；now < start 仍為 OK", () => {
    const createdDate = at(14 * 60_000 + 58_000);
    const r = row({ createdDate });
    expect(diagnoseCancellable(r, at(17 * 60_000))).toBe("STARTED");
    expect(diagnoseCancellable(r, at(19 * 60_000 + 58_000))).toBe("STARTED");
    expect(diagnoseCancellable(r, at(20 * 60_000))).toBe("NO_SHOW");
    expect(diagnoseCancellable(r, at(-1))).toBe("OK");
  });

  it("與 deriveRentalStatus 的同一組邊界一致", () => {
    for (const offset of [-1, 0, 15 * 60_000, 15 * 60_000 + 1]) {
      const now = at(offset);
      const display = deriveRentalStatus(
        {
          status: VenueRentalStatus.Reserved,
          startAt: START,
          createdDate: null,
        },
        now,
      );
      const diagnosis = diagnoseCancellable(row(), now);
      expect(diagnosis === "NO_SHOW").toBe(display === "NoShow");
      expect(diagnosis === "OK").toBe(display === "Reserved" || offset < 0);
    }
  });

  it("startAt 為字串時也能診斷", () => {
    expect(
      diagnoseCancellable(
        row({ startAt: START.toISOString() as unknown as Date }),
        at(-1),
      ),
    ).toBe("OK");
  });
});

describe("returningRows", () => {
  it("[rows, count] 與直接的列陣列都能取出列", () => {
    expect(returningRows([[{ id: 1 }], 1])).toEqual([{ id: 1 }]);
    expect(returningRows([[], 0])).toEqual([]);
    expect(returningRows([{ id: 1 }])).toEqual([{ id: 1 }]);
    expect(returningRows(undefined)).toEqual([]);
  });
});

describe("runWithCoachTryLock", () => {
  const make = (locked: boolean) => {
    const calls: { sql: string; params?: unknown[] }[] = [];
    const manager = {
      query: jest.fn((sql: string, params?: unknown[]) => {
        calls.push({ sql, params });
        return Promise.resolve(
          sql.includes("pg_try_advisory_xact_lock") ? [{ locked }] : [],
        );
      }),
    };
    const dataSource = {
      transaction: jest.fn((fn: (m: unknown) => Promise<unknown>) =>
        fn(manager),
      ),
    };
    return { calls, manager, dataSource };
  };

  it("先 SET LOCAL lock_timeout 再 try-lock；取得鎖才執行 work", async () => {
    const t = make(true);
    const work = jest.fn().mockResolvedValue("done");
    const result = await runWithCoachTryLock(t.dataSource as never, 7, work);
    expect(result).toEqual({ kind: "ok", value: "done" });
    expect(t.calls[0].sql).toBe(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`);
    expect(t.calls[1].sql).toContain("pg_try_advisory_xact_lock");
    expect(t.calls[1].params).toEqual([FREELANCE_RENTAL_LOCK_NS, 7]);
    expect(work).toHaveBeenCalledWith(t.manager);
  });

  it("拿不到鎖 → busy，不執行 work", async () => {
    const t = make(false);
    const work = jest.fn();
    const result = await runWithCoachTryLock(t.dataSource as never, 7, work);
    expect(result).toEqual({ kind: "busy" });
    expect(work).not.toHaveBeenCalled();
  });

  it("與 runWithCoachLock 傳入相同的 namespace 與 key", async () => {
    const a = make(true);
    const b = make(true);
    await runWithCoachTryLock(a.dataSource as never, 9, () =>
      Promise.resolve(null),
    );
    await runWithCoachLock(b.dataSource as never, 9, () =>
      Promise.resolve(null),
    );
    const lockParams = (calls: { sql: string; params?: unknown[] }[]) =>
      calls.find((c) => c.sql.includes("advisory_xact_lock"))?.params;
    expect(lockParams(a.calls)).toEqual(lockParams(b.calls));
    expect(lockParams(a.calls)).toEqual([FREELANCE_RENTAL_LOCK_NS, 9]);
  });

  it("work 的例外原樣往外丟", async () => {
    const t = make(true);
    await expect(
      runWithCoachTryLock(t.dataSource as never, 7, () =>
        Promise.reject(new Error("boom")),
      ),
    ).rejects.toThrow("boom");
  });
});

describe("formatAuditLog", () => {
  it("固定格式，只含整數 id 與 UTC ISO", () => {
    expect(
      formatAuditLog({
        action: "cancel",
        actor: "admin",
        adminCoachId: 3,
        coachId: 7,
        rentalId: 11,
        start: START,
        end: at(3_600_000),
      }),
    ).toBe(
      "freelance-rental:audit action=cancel actor=admin adminCoachId=3 coachId=7 rentalId=11 range=2026-12-01T06:00:00.000Z~2026-12-01T07:00:00.000Z",
    );
    expect(
      formatAuditLog({
        action: "create",
        actor: "coach",
        adminCoachId: null,
        coachId: 7,
        rentalId: null,
        start: START,
        end: at(1_800_000),
      }),
    ).toContain("adminCoachId=- coachId=7 rentalId=-");
  });

  it("create 提供 started / createdAt / checkInDeadline 時附加在尾端", () => {
    const line = formatAuditLog({
      action: "create",
      actor: "coach",
      adminCoachId: null,
      coachId: 7,
      rentalId: 11,
      start: START,
      end: at(3_600_000),
      started: true,
      createdAt: at(5 * 60_000),
      checkInDeadline: at(15 * 60_000),
    });
    expect(line).toBe(
      "freelance-rental:audit action=create actor=coach adminCoachId=- coachId=7 rentalId=11 range=2026-12-01T06:00:00.000Z~2026-12-01T07:00:00.000Z started=true createdAt=2026-12-01T06:05:00.000Z checkInDeadline=2026-12-01T06:15:00.000Z",
    );
    expect(line).not.toMatch(/socialId|userId|replyToken/);
  });

  it("cancel / checkin 即使帶了新欄位，輸出也不變", () => {
    for (const action of ["cancel", "checkin"] as const) {
      expect(
        formatAuditLog({
          action,
          actor: "coach",
          adminCoachId: null,
          coachId: 7,
          rentalId: 11,
          start: START,
          end: at(3_600_000),
          started: true,
          createdAt: START,
          checkInDeadline: START,
        }),
      ).toBe(
        `freelance-rental:audit action=${action} actor=coach adminCoachId=- coachId=7 rentalId=11 range=2026-12-01T06:00:00.000Z~2026-12-01T07:00:00.000Z`,
      );
    }
  });
});
