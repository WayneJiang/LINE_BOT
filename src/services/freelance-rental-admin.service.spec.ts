import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { Coach } from "../entities/coach.entity";
import { Trainee } from "../entities/trainee.entity";
import { VenueRentalStatus } from "../enums/enum-constant";
import { rentalErrorMessage } from "../utils/rental-messages";
import { checkInDeadlineSql } from "../utils/rental-status";
import {
  checkInDeadline,
  monthRange,
  parsePickerDatetime,
  validateReservation,
} from "../utils/rental-time";
import {
  FreelanceRentalAdminService,
  INSERT_RENTAL_SQL,
  ITEMS_PAGE_SIZE,
  MSG_STARTED_CONFIRM_REQUIRED,
  STATS_SQL,
} from "./freelance-rental-admin.service";

const tp = (value: string): Date => parsePickerDatetime(value);
/** 含秒與毫秒的台北牆上時間（YYYY-MM-DDTHH:mm:ss[.SSS]） */
const tps = (value: string): Date => {
  const [minutePart, rest] = [value.slice(0, 16), value.slice(17)];
  const [sec, ms = "0"] = rest.split(".");
  return new Date(
    tp(minutePart).getTime() + Number(sec) * 1000 + Number(ms.padEnd(3, "0")),
  );
};
const NOW = tp("2026-11-30T10:00");
const SOCIAL = `U${"b".repeat(32)}`;

const ALL_TIMERS = [
  "nextTick",
  "setImmediate",
  "clearImmediate",
  "setInterval",
  "clearInterval",
  "setTimeout",
  "clearTimeout",
  "queueMicrotask",
  "performance",
  "hrtime",
] as const;

const itemRow = (
  id: number,
  start: string,
  over: Record<string, unknown> = {},
) => ({
  id,
  coachId: 7,
  coachName: "小明",
  startAt: tp(start),
  endAt: new Date(tp(start).getTime() + 3_600_000),
  status: VenueRentalStatus.Reserved,
  checkedInAt: null,
  createdDate: new Date("2026-11-01T00:00:00Z"),
  ...over,
});

const statsRow = (over: Record<string, unknown> = {}) => ({
  coachId: 7,
  coachName: "小明",
  reservations: "5",
  checkedIn: "2",
  noShow: "1",
  upcoming: "2",
  checkedInMinutes: "120",
  noShowMinutes: "60",
  upcomingMinutes: "90",
  ...over,
});

function build() {
  const calls: { sql: string; params?: unknown[]; via: string }[] = [];
  const impl = {
    stats: [] as unknown[],
    items: [] as unknown[],
    coach: { id: 7, name: "小明", socialId: SOCIAL } as unknown,
    isCoach: false,
    isTrainee: false,
    overlap: null as unknown,
    insertResult: null as unknown,
    rentalCoach: [{ freelanceCoach: 7 }] as unknown[],
    select: null as unknown,
    update: [[], 0] as unknown,
    error: null as { at: string; error: unknown } | null,
  };
  const fail = (at: string) => {
    if (impl.error?.at === at) return Promise.reject(impl.error.error as Error);
    return null;
  };
  const route = (via: string) => (sql: string, params?: unknown[]) => {
    calls.push({ sql, params, via });
    if (sql.startsWith("SET")) return Promise.resolve([]);
    if (sql.includes("pg_advisory_xact_lock")) return Promise.resolve([]);
    if (sql.includes("GROUP BY")) return Promise.resolve(impl.stats);
    if (sql.includes('FROM "FreelanceCoach"')) {
      return fail("coach") ?? Promise.resolve(impl.coach ? [impl.coach] : []);
    }
    if (sql.includes("make_interval(mins => $5)")) {
      return Promise.resolve(impl.overlap ? [impl.overlap] : []);
    }
    if (sql.startsWith("INSERT")) {
      return fail("insert") ?? Promise.resolve(impl.insertResult);
    }
    if (sql.startsWith("UPDATE")) {
      return fail("update") ?? Promise.resolve(impl.update);
    }
    if (sql.includes('SELECT "freelanceCoach" FROM')) {
      return Promise.resolve(impl.rentalCoach);
    }
    if (sql.includes('"deletedDate", "createdDate" FROM "VenueRental"')) {
      return Promise.resolve(impl.select ? [impl.select] : []);
    }
    return Promise.resolve(impl.items);
  };
  const manager = {
    query: jest.fn(route("manager")),
    getRepository: jest.fn((entity: unknown) => ({
      exists: jest
        .fn()
        .mockResolvedValue(
          entity === Coach
            ? impl.isCoach
            : entity === Trainee
              ? impl.isTrainee
              : false,
        ),
    })),
  };
  const transaction = jest.fn(
    (a: unknown, b?: (m: unknown) => Promise<unknown>) =>
      (typeof a === "function" ? (a as (m: unknown) => Promise<unknown>) : b)(
        manager,
      ),
  );
  const dataSource = { query: jest.fn(route("dataSource")), transaction };
  const service = new FreelanceRentalAdminService(dataSource as never);
  return { service, impl, calls, manager, dataSource, transaction };
}

const keys = (o: object): string[] => Object.keys(o).sort();

describe("FreelanceRentalAdminService", () => {
  let log: jest.SpyInstance;
  const logLines = (): string[] =>
    (log.mock.calls as string[][]).map((c) => c[0]);
  let error: jest.SpyInstance;
  beforeEach(() => {
    jest.useFakeTimers({ now: NOW.getTime(), doNotFake: [...ALL_TIMERS] });
    log = jest
      .spyOn(Logger.prototype, "log")
      .mockImplementation(() => undefined);
    error = jest
      .spyOn(Logger.prototype, "error")
      .mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  describe("A10 月總覽", () => {
    it("台北 2026-12 → UTC [2026-11-30T16:00Z, 2026-12-31T16:00Z)；預設本月", async () => {
      const t = build();
      await t.service.monthly("2026-12");
      const stats = t.calls.find((c) => c.sql.includes("GROUP BY"));
      expect(stats?.params?.[0]).toEqual(new Date("2026-11-30T16:00:00Z"));
      expect(stats?.params?.[1]).toEqual(new Date("2026-12-31T16:00:00Z"));
      expect(stats?.params?.[2]).toEqual(NOW);
      // 只有 [from, to, now]：多傳未引用的參數在 PostgreSQL 會報錯
      expect(stats?.params).toHaveLength(3);
      const def = await t.service.monthly();
      expect(def.month).toBe("2026-11");
    });

    it.each(["2026-00", "2026-13", "1999-12", "2024-12", "2101-01", "abc"])(
      "月份 %s → 400",
      async (month) => {
        const t = build();
        await expect(t.service.monthly(month)).rejects.toBeInstanceOf(
          BadRequestException,
        );
        expect(t.dataSource.query).not.toHaveBeenCalled();
      },
    );

    it("第一頁：REPEATABLE READ + READ ONLY，統計與明細在同一個 transaction", async () => {
      const t = build();
      await t.service.monthly("2026-11");
      expect(t.transaction.mock.calls[0][0]).toBe("REPEATABLE READ");
      const sqls = t.calls.map((c) => c.sql);
      expect(sqls[0]).toBe("SET TRANSACTION READ ONLY");
      expect(sqls.some((s) => s.includes("GROUP BY"))).toBe(true);
      expect(t.calls.every((c) => c.via === "manager")).toBe(true);
    });

    it("統計欄位以字串模擬：轉成數字，totals 加總，NULL 分鐘為 0", async () => {
      const t = build();
      t.impl.stats = [
        statsRow(),
        statsRow({
          coachId: "8",
          coachName: "小華",
          reservations: "3",
          checkedIn: "1",
          noShow: "0",
          upcoming: "2",
          checkedInMinutes: "30",
          noShowMinutes: null,
          upcomingMinutes: "60",
        }),
      ];
      const result = await t.service.monthly("2026-11");
      expect(result.stats?.coaches[0]).toEqual({
        id: 7,
        name: "小明",
        reservations: 5,
        checkedIn: 2,
        noShow: 1,
        upcoming: 2,
        checkedInMinutes: 120,
        noShowMinutes: 60,
        upcomingMinutes: 90,
      });
      // null → Number(null) = 0
      expect(result.stats?.coaches[1].noShowMinutes).toBe(0);
      expect(result.stats?.totals).toEqual({
        coachCount: 2,
        reservations: 8,
        checkedIn: 3,
        noShow: 1,
        upcoming: 4,
        checkedInMinutes: 150,
        noShowMinutes: 60,
        upcomingMinutes: 150,
      });
      const totals = result.stats.totals;
      expect(totals.reservations).toBe(
        totals.checkedIn + totals.noShow + totals.upcoming,
      );
    });

    it("非整數的聚合值 → 500（不會字串串接）", async () => {
      const t = build();
      t.impl.stats = [statsRow({ reservations: "abc" })];
      await expect(t.service.monthly("2026-11")).rejects.toBeInstanceOf(
        HttpException,
      );
    });

    it("明細：displayStatus、cancellable、minutes；Object.keys 嚴格斷言", async () => {
      const t = build();
      t.impl.items = [
        itemRow(1, "2026-12-01T14:00"),
        itemRow(2, "2026-11-30T09:00"), // 已開始 / 未到
        itemRow(3, "2026-11-30T10:20", {
          status: VenueRentalStatus.CheckedIn,
          checkedInAt: tp("2026-11-30T10:20"),
        }),
      ];
      const result = await t.service.monthly("2026-11");
      expect(keys(result)).toEqual(
        ["generatedAt", "items", "month", "nextCursor", "stats"].sort(),
      );
      expect(keys(result.items[0])).toEqual(
        [
          "cancellable",
          "checkedInAt",
          "coachId",
          "coachName",
          "createdDate",
          "displayStatus",
          "endAt",
          "id",
          "minutes",
          "startAt",
          "status",
        ].sort(),
      );
      expect(keys(result.stats)).toEqual(["coaches", "totals"]);
      expect(result.items.map((i) => i.displayStatus)).toEqual([
        "Reserved",
        "NoShow",
        "CheckedIn",
      ]);
      expect(result.items.map((i) => i.cancellable)).toEqual([
        true,
        false,
        false,
      ]);
      expect(result.items[0].minutes).toBe(60);
      expect(result.items[0].startAt).toBe("2026-12-01T06:00:00.000Z");
      expect(result.generatedAt).toBe(NOW.toISOString());
      const text = JSON.stringify(result);
      expect(text).not.toMatch(/socialId|inviteToken|note|deletedDate/);
    });

    it("統計列的鍵值集合", async () => {
      const t = build();
      t.impl.stats = [statsRow()];
      const result = await t.service.monthly("2026-11");
      const statKeys = [
        "checkedIn",
        "checkedInMinutes",
        "noShow",
        "noShowMinutes",
        "reservations",
        "upcoming",
        "upcomingMinutes",
      ];
      expect(keys(result.stats.totals)).toEqual(
        [...statKeys, "coachCount"].sort(),
      );
      expect(keys(result.stats.coaches[0])).toEqual(
        [...statKeys, "id", "name"].sort(),
      );
    });

    it("nextCursor：恰好 ITEMS_PAGE_SIZE 筆為 null；多 1 筆有值且只回傳一頁", async () => {
      const t = build();
      const make = (n: number) =>
        Array.from({ length: n }, (_, i) => itemRow(i + 1, "2026-11-30T16:00"));
      t.impl.items = make(ITEMS_PAGE_SIZE);
      expect((await t.service.monthly("2026-12")).nextCursor).toBeNull();
      t.impl.items = make(ITEMS_PAGE_SIZE + 1);
      const result = await t.service.monthly("2026-12");
      expect(result.items).toHaveLength(ITEMS_PAGE_SIZE);
      expect(result.nextCursor).toBe(
        `${tp("2026-11-30T16:00").getTime()}_${ITEMS_PAGE_SIZE}`,
      );
      const limit = t.calls.filter((c) => c.sql.includes("LIMIT"));
      expect(limit[limit.length - 1]?.params?.[2]).toBe(ITEMS_PAGE_SIZE + 1);
    });

    it("後續頁：只查明細、stats 為 null、keyset 參數正確", async () => {
      const t = build();
      const after = `${tp("2026-11-15T10:00").getTime()}_42`;
      const result = await t.service.monthly("2026-11", after);
      expect(result.stats).toBeNull();
      expect(t.transaction).not.toHaveBeenCalled();
      expect(t.calls).toHaveLength(1);
      expect(t.calls[0].sql).toContain(
        `(r."startAt", r."id") > ($4::timestamp, $5::int)`,
      );
      expect(t.calls[0].params?.[3]).toEqual(tp("2026-11-15T10:00"));
      expect(t.calls[0].params?.[4]).toBe(42);
    });

    it.each([
      ["id 超過 int4", `${tp("2026-11-15T10:00").getTime()}_2147483648`],
      ["epoch 早於該月", `${tp("2026-10-15T10:00").getTime()}_1`],
      ["epoch 晚於該月", `${tp("2026-12-01T10:00").getTime()}_1`],
      ["格式錯誤", "abc"],
    ])("游標 %s → 400", async (_n, after) => {
      const t = build();
      await expect(t.service.monthly("2026-11", after)).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it("年份範圍 2025–2100：2025-01、2100-12 合法；後端自己產生的 13 位數游標都能再被接受", async () => {
      const t = build();
      await expect(
        t.service.monthly(
          "2025-01",
          `${monthRange("2025-01").from.getTime()}_1`,
        ),
      ).resolves.toBeDefined();
      await expect(t.service.monthly("2100-12")).resolves.toBeDefined();
      for (const m of ["2025-01", "2100-12"]) {
        expect(String(monthRange(m).from.getTime())).toHaveLength(13);
      }
    });

    it("使用 monthRange 的邊界：該月第一毫秒可用、下月第一毫秒不可用", async () => {
      const t = build();
      const range = monthRange("2026-11");
      await expect(
        t.service.monthly("2026-11", `${range.from.getTime()}_1`),
      ).resolves.toBeDefined();
      await expect(
        t.service.monthly("2026-11", `${range.to.getTime()}_1`),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it("DB 失敗 → 500，log 只記分類代碼", async () => {
      const t = build();
      t.dataSource.query.mockRejectedValueOnce({
        code: "XX000",
        message: "secret query text",
      });
      await expect(
        t.service.monthly("2026-11", `${tp("2026-11-15T10:00").getTime()}_1`),
      ).rejects.toBeInstanceOf(HttpException);
      expect(JSON.stringify(error.mock.calls)).not.toContain("secret");
    });
  });

  describe("A11 新增預約", () => {
    const body = (over: Record<string, unknown> = {}) => ({
      coachId: 7,
      startAt: "2026-12-01T14:00",
      endAt: "2026-12-01T15:00",
      ...over,
    });
    const inserted = (start = "2026-12-01T14:00", end = "2026-12-01T15:00") => [
      {
        id: 31,
        startAt: tp(start),
        endAt: tp(end),
        status: "Reserved",
        checkedInAt: null,
        createdDate: new Date("2026-11-30T02:00:00Z"),
      },
    ];

    it("成功：UTC 寫入 Reserved（不含 source）；回應只有 rental；稽核含 adminCoachId、不含 socialId", async () => {
      const t = build();
      t.impl.insertResult = inserted();
      const result = await t.service.create(body() as never, 3);
      const insert = t.calls.find((c) => c.sql.startsWith("INSERT"));
      expect(insert?.params).toEqual([
        7,
        new Date("2026-12-01T06:00:00Z"),
        new Date("2026-12-01T07:00:00Z"),
        NOW,
      ]);
      expect(insert?.sql).toContain("'Reserved'");
      expect(insert?.sql).not.toContain("source");
      expect(keys(result)).toEqual(["checkInDeadline", "rental"]);
      expect(result.checkInDeadline).toBeNull();
      expect(result.rental).toMatchObject({
        id: 31,
        coachId: 7,
        coachName: "小明",
        status: "Reserved",
        displayStatus: "Reserved",
        cancellable: true,
        createdDate: "2026-11-30T02:00:00.000Z",
      });
      expect(keys(result.rental)).toHaveLength(11);
      expect(keys(result.rental)).not.toContain("source");
      // 鎖在 SQL 之前取得
      expect(
        t.calls.findIndex((c) => c.sql.includes("pg_advisory_xact_lock")),
      ).toBeLessThan(t.calls.findIndex((c) => c.sql.startsWith("INSERT")));
      const line = logLines()[0];
      expect(line).toBe(
        "freelance-rental:audit action=create actor=admin adminCoachId=3 coachId=7 rentalId=31 range=2026-12-01T06:00:00.000Z~2026-12-01T07:00:00.000Z started=false createdAt=2026-11-30T02:00:00.000Z checkInDeadline=2026-12-01T06:15:00.000Z",
      );
      expect(line).not.toContain(SOCIAL);
    });

    it("displayStatus 依 lockedNow 計算：開始前 10 分鐘建立 → CheckInOpen", async () => {
      jest.setSystemTime(tp("2026-11-30T13:50").getTime());
      const t = build();
      t.impl.insertResult = inserted("2026-11-30T14:00", "2026-11-30T15:00");
      const result = await t.service.create(
        body({
          startAt: "2026-11-30T14:00",
          endAt: "2026-11-30T15:00",
        }) as never,
        3,
      );
      expect(result.rental.displayStatus).toBe("CheckInOpen");
    });

    it.each([
      [
        "營業時間外",
        { startAt: "2026-12-01T05:30", endAt: "2026-12-01T06:30" },
      ],
      ["過去", { startAt: "2026-11-29T10:00", endAt: "2026-11-29T11:00" }],
      ["31 天後", { startAt: "2026-12-31T10:00", endAt: "2026-12-31T11:00" }],
      [
        "21:30（最晚開始 21:00）",
        { startAt: "2026-12-01T21:30", endAt: "2026-12-01T22:30" },
      ],
      [
        "不存在的日期",
        { startAt: "2026-02-30T10:00", endAt: "2026-02-30T11:00" },
      ],
    ])("%s → 400，沒有任何 DB 呼叫", async (_n, over) => {
      const t = build();
      await expect(
        t.service.create(body(over) as never, 3),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(t.calls).toEqual([]);
    });

    it("TOO_FAR 的訊息與 rentalErrorMessage 一致", async () => {
      const t = build();
      await expect(
        t.service.create(
          body({
            startAt: "2026-12-31T10:00",
            endAt: "2026-12-31T11:00",
          }) as never,
          3,
        ),
      ).rejects.toThrow("最遠只能預約 30 天後（至 12/30），請重新選擇");
    });

    it("教練不存在 / 已軟刪除 → 404", async () => {
      const t = build();
      t.impl.coach = null;
      await expect(t.service.create(body() as never, 3)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(t.calls.some((c) => c.sql.startsWith("INSERT"))).toBe(false);
    });

    it("未綁定 → 409", async () => {
      const t = build();
      t.impl.coach = { id: 7, name: "小明", socialId: null };
      await expect(t.service.create(body() as never, 3)).rejects.toThrow(
        "此教練尚未綁定 LINE，無法代為預約",
      );
    });

    it.each([["isCoach"], ["isTrainee"]])(
      "身分衝突（%s）→ 409",
      async (flag) => {
        const t = build();
        (t.impl as Record<string, unknown>)[flag] = true;
        await expect(
          t.service.create(body() as never, 3),
        ).rejects.toBeInstanceOf(ConflictException);
        expect(t.calls.some((c) => c.sql.startsWith("INSERT"))).toBe(false);
      },
    );

    it("重疊 → 409（含時段）；時段完全相同 → 此時段已登記過", async () => {
      const t = build();
      t.impl.overlap = {
        id: 1,
        startAt: tp("2026-12-01T14:30"),
        endAt: tp("2026-12-01T15:30"),
        status: "CheckedIn",
      };
      await expect(t.service.create(body() as never, 3)).rejects.toThrow(
        "與該教練 12/01 14:30~15:30 的場租重疊",
      );
      t.impl.overlap = {
        id: 1,
        startAt: tp("2026-12-01T14:00"),
        endAt: tp("2026-12-01T15:00"),
        status: "Reserved",
      };
      await expect(t.service.create(body() as never, 3)).rejects.toThrow(
        "此時段已登記過",
      );
      expect(log).not.toHaveBeenCalled();
    });

    it("23505 → 409；55P03 → 503；其他 → 500（log 不含錯誤訊息）", async () => {
      const t = build();
      t.impl.error = { at: "insert", error: { code: "23505" } };
      await expect(t.service.create(body() as never, 3)).rejects.toBeInstanceOf(
        ConflictException,
      );
      t.impl.error = { at: "insert", error: { code: "55P03" } };
      await expect(t.service.create(body() as never, 3)).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
      t.impl.error = {
        at: "insert",
        error: { code: "XX000", message: `leak ${SOCIAL}` },
      };
      await expect(t.service.create(body() as never, 3)).rejects.toBeInstanceOf(
        HttpException,
      );
      expect(JSON.stringify(error.mock.calls)).not.toContain(SOCIAL);
      expect(log).not.toHaveBeenCalled();
    });

    it("INSERT 沒有回傳列 → 500，log 只記分類代碼", async () => {
      const t = build();
      t.impl.insertResult = [];
      await expect(t.service.create(body() as never, 3)).rejects.toMatchObject({
        status: 500,
      });
      expect(log).not.toHaveBeenCalled();
    });

    it("鎖內丟出的 HttpException 原樣傳出（不變成 500）", async () => {
      const t = build();
      t.impl.coach = null;
      await expect(t.service.create(body() as never, 3)).rejects.toMatchObject({
        status: 404,
      });
    });

    it("鎖內以 lockedNow 再驗證一次（取得鎖前後跨過開始時間 + 簽到時間窗 → 400）", async () => {
      jest.setSystemTime(tp("2026-11-30T13:59").getTime());
      const t = build();
      t.manager.query.mockImplementationOnce(() => {
        // SET LOCAL lock_timeout 時，時間已跨過開始時間 + 簽到時間窗
        jest.setSystemTime(tp("2026-11-30T14:16").getTime());
        return Promise.resolve([]);
      });
      await expect(
        t.service.create(
          body({
            startAt: "2026-11-30T14:00",
            endAt: "2026-11-30T15:00",
          }) as never,
          3,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it("身分檢查在同一個交易連線上循序執行（不並發）", async () => {
      const t = build();
      t.impl.insertResult = inserted();
      let running = 0;
      let maxRunning = 0;
      t.manager.getRepository.mockImplementation(() => ({
        exists: jest.fn(async () => {
          running++;
          maxRunning = Math.max(maxRunning, running);
          await Promise.resolve();
          running--;
          return false;
        }),
      }));
      await t.service.create(body() as never, 3);
      expect(maxRunning).toBe(1);
    });

    it("當下已開始、仍在簽到時間窗內的時段可代建（Q2 = (a)）；仍是 Reserved", async () => {
      jest.setSystemTime(tp("2026-11-30T10:05").getTime());
      const t = build();
      t.impl.insertResult = inserted("2026-11-30T10:00", "2026-11-30T11:00");
      const result = await t.service.create(
        body({
          startAt: "2026-11-30T10:00",
          endAt: undefined,
          confirmStarted: true,
        }) as never,
        3,
      );
      expect(result.rental.status).toBe("Reserved");
      expect(result.rental.cancellable).toBe(false);
      const insert = t.calls.find((c) => c.sql.startsWith("INSERT"));
      expect(insert?.sql).toContain("'Reserved'");
    });

    // 與 LINE 共用同一個 validateReservation：同一組邊界、同一個結果
    it.each([
      ["now = start", 0, true],
      ["now = start + 15 分", 15 * 60_000, true],
      ["now = start + 15 分 + 1ms", 15 * 60_000 + 1, false],
      ["now = start + 30 分", 30 * 60_000, false],
    ])("邊界：%s", async (_n, offset, ok) => {
      const start = tp("2026-11-30T14:00");
      const now = new Date(start.getTime() + offset);
      jest.setSystemTime(now.getTime());
      expect(validateReservation(start, now).ok).toBe(ok);
      const t = build();
      t.impl.insertResult = inserted("2026-11-30T14:00", "2026-11-30T15:00");
      const call = t.service.create(
        body({
          startAt: "2026-11-30T14:00",
          endAt: undefined,
          confirmStarted: true,
        }) as never,
        3,
      );
      if (ok) {
        await expect(call).resolves.toBeDefined();
      } else {
        await expect(call).rejects.toBeInstanceOf(BadRequestException);
        expect(t.calls).toEqual([]);
      }
    });

    it("只有 startAt → 一筆 start + 60 分、INSERT 一次", async () => {
      const t = build();
      t.impl.insertResult = inserted();
      await t.service.create(body({ endAt: undefined }) as never, 3);
      const inserts = t.calls.filter((c) => c.sql.startsWith("INSERT"));
      expect(inserts).toHaveLength(1);
      expect(inserts[0].params).toEqual([
        7,
        new Date("2026-12-01T06:00:00Z"),
        new Date("2026-12-01T07:00:00Z"),
        NOW,
      ]);
    });

    it("endAt = start + 120 分 → 400 DURATION_FIXED，不取鎖", async () => {
      const t = build();
      await expect(
        t.service.create(body({ endAt: "2026-12-01T16:00" }) as never, 3),
      ).rejects.toThrow(rentalErrorMessage("DURATION_FIXED", NOW));
      expect(t.calls).toEqual([]);
    });

    it("endAt 日期不存在（通過 DTO 格式）→ 400 INVALID_FORMAT（不是 DURATION_FIXED、不是 500），不取鎖", async () => {
      const t = build();
      const promise = t.service.create(
        body({ endAt: "2026-02-30T15:00" }) as never,
        3,
      );
      await expect(promise).rejects.toBeInstanceOf(BadRequestException);
      await expect(promise).rejects.toThrow(
        rentalErrorMessage("INVALID_FORMAT", NOW),
      );
      expect(t.calls).toEqual([]);
    });

    it("startAt 日期不存在 → 400 INVALID_FORMAT", async () => {
      const t = build();
      await expect(
        t.service.create(
          body({ startAt: "2026-02-30T10:00", endAt: undefined }) as never,
          3,
        ),
      ).rejects.toThrow(rentalErrorMessage("INVALID_FORMAT", NOW));
      expect(t.calls).toEqual([]);
    });

    it("超過簽到時間窗（已是未到的時段）→ 400，不會建立", async () => {
      jest.setSystemTime(tp("2026-11-30T10:16").getTime());
      const t = build();
      t.impl.insertResult = inserted("2026-11-30T10:00", "2026-11-30T11:00");
      await expect(
        t.service.create(
          body({ startAt: "2026-11-30T10:00", endAt: undefined }) as never,
          3,
        ),
      ).rejects.toThrow("此時段已超過可預約的時間");
      expect(t.calls).toEqual([]);
    });

    it("A11 代建已開始的時段後，A12 取消 → 409「此預約已開始，無法取消」", async () => {
      jest.setSystemTime(tp("2026-11-30T10:05").getTime());
      const t = build();
      t.impl.rentalCoach = [{ freelanceCoach: 7 }];
      t.impl.select = {
        id: 5,
        startAt: tp("2026-11-30T10:00"),
        endAt: tp("2026-11-30T11:00"),
        status: VenueRentalStatus.Reserved,
        deletedDate: null,
        createdDate: tp("2026-11-30T09:00"),
      };
      await expect(t.service.cancel(5, 3)).rejects.toThrow(
        "此預約已開始，無法取消",
      );
    });

    it("沒有推播：service 沒有注入 messaging client", () => {
      const t = build();
      expect(Object.keys(t.service)).not.toContain("client");
      expect(FreelanceRentalAdminService.length).toBe(1);
    });
  });

  describe("簽到截止（寬限）與 confirmStarted", () => {
    const body = (over: Record<string, unknown> = {}) => ({
      coachId: 7,
      startAt: "2026-11-30T14:00",
      ...over,
    });
    const inserted = (createdDate: Date) => [
      {
        id: 31,
        startAt: tp("2026-11-30T14:00"),
        endAt: tp("2026-11-30T15:00"),
        status: "Reserved",
        checkedInAt: null,
        createdDate,
      },
    ];
    /** 執行 create 並回傳被丟出的例外 */
    const caught = async (
      promise: Promise<unknown>,
    ): Promise<HttpException> => {
      try {
        await promise;
      } catch (e) {
        return e as HttpException;
      }
      throw new Error("expected rejection");
    };

    it('STATS_SQL 四處使用 checkInDeadlineSql("r")，不含 $4 與 make_interval(mins => $4)', () => {
      const deadline = checkInDeadlineSql("r");
      expect(STATS_SQL.split(deadline)).toHaveLength(5);
      expect(STATS_SQL).not.toContain("$4");
      expect(STATS_SQL).not.toContain("make_interval(mins => $4)");
      expect(STATS_SQL).toContain(`${deadline} < $3::timestamp`);
      expect(STATS_SQL).toContain(`${deadline} >= $3::timestamp`);
    });

    it("INSERT_RENTAL_SQL 寫入 createdDate（$4::timestamp）並 RETURNING createdDate", () => {
      expect(INSERT_RENTAL_SQL).toContain('"createdDate")');
      expect(INSERT_RENTAL_SQL).toContain("$4::timestamp");
      expect(INSERT_RENTAL_SQL).toMatch(/RETURNING[^;]*"createdDate"/);
    });

    it("A10 toItem：寬限中的列 displayStatus 為 CheckInOpen、cancellable 為 false；超過截止為 NoShow", async () => {
      const t = build();
      // NOW = 10:00；09:43 的時段、09:57:58 建立 → 截止 10:02:58
      t.impl.items = [
        itemRow(1, "2026-11-30T09:43", {
          createdDate: tps("2026-11-30T09:57:58"),
        }),
        // 08:30 的時段、窗外建立 → 截止 08:45，已是未到
        itemRow(2, "2026-11-30T08:30"),
      ];
      const result = await t.service.monthly("2026-11");
      expect(result.items[0]).toMatchObject({
        displayStatus: "CheckInOpen",
        cancellable: false,
      });
      expect(result.items[1].displayStatus).toBe("NoShow");
    });

    it("A12：寬限中的列 → 409「此預約已開始，無法取消」（不是已超過簽到時間）", async () => {
      jest.setSystemTime(tp("2026-11-30T10:17").getTime());
      const t = build();
      t.impl.select = {
        id: 5,
        startAt: tp("2026-11-30T10:00"),
        endAt: tp("2026-11-30T11:00"),
        status: VenueRentalStatus.Reserved,
        deletedDate: null,
        createdDate: tps("2026-11-30T10:14:58"),
      };
      await expect(t.service.cancel(5, 3)).rejects.toThrow(
        "此預約已開始，無法取消",
      );
      jest.setSystemTime(tp("2026-11-30T10:20").getTime());
      await expect(t.service.cancel(5, 3)).rejects.toThrow(
        "此預約已超過簽到時間，無法取消",
      );
    });

    it("尚未開始、未帶旗標 → 201；13:00 建 14:00 的 checkInDeadline 為 null", async () => {
      jest.setSystemTime(tp("2026-11-30T13:00").getTime());
      const t = build();
      t.impl.insertResult = inserted(tp("2026-11-30T13:00"));
      const result = await t.service.create(body() as never, 3);
      expect(result.checkInDeadline).toBeNull();
      expect(t.calls.filter((c) => c.sql.startsWith("INSERT"))).toHaveLength(1);
    });

    it("13:50 建 14:00（簽到已開放）→ checkInDeadline 為 14:15（台北）", async () => {
      jest.setSystemTime(tp("2026-11-30T13:50").getTime());
      const t = build();
      t.impl.insertResult = inserted(tp("2026-11-30T13:50"));
      const result = await t.service.create(body() as never, 3);
      expect(result.checkInDeadline).toBe("2026-11-30T06:15:00.000Z");
    });

    it("尚未開始、confirmStarted: true → 201（旗標無作用）", async () => {
      jest.setSystemTime(tp("2026-11-30T13:00").getTime());
      const t = build();
      t.impl.insertResult = inserted(tp("2026-11-30T13:00"));
      await expect(
        t.service.create(body({ confirmStarted: true }) as never, 3),
      ).resolves.toBeDefined();
    });

    it.each([
      ["未帶旗標", {}],
      ["confirmStarted: false", { confirmStarted: false }],
    ])(
      "已開始（14:05 建 14:00）、%s → 428，不取鎖、不 INSERT",
      async (_n, over) => {
        const now = tp("2026-11-30T14:05");
        jest.setSystemTime(now.getTime());
        const t = build();
        t.impl.insertResult = inserted(now);
        const err = await caught(t.service.create(body(over) as never, 3));
        expect(err).toBeInstanceOf(HttpException);
        expect(err.getStatus()).toBe(HttpStatus.PRECONDITION_REQUIRED);
        expect(err.getResponse()).toMatchObject({
          code: "STARTED_CONFIRM_REQUIRED",
          message: MSG_STARTED_CONFIRM_REQUIRED,
          checkInDeadline: checkInDeadline(
            tp("2026-11-30T14:00"),
            now,
          ).toISOString(),
        });
        expect(t.calls).toEqual([]);
        expect(t.transaction).not.toHaveBeenCalled();
        expect(log).not.toHaveBeenCalled();
      },
    );

    it("已開始、confirmStarted: true → 201；checkInDeadline 依 lockedNow（14:05 → 14:15、14:12 → 14:17）", async () => {
      for (const [at, expected] of [
        ["14:05", "2026-11-30T06:15:00.000Z"],
        ["14:12", "2026-11-30T06:17:00.000Z"],
      ]) {
        const now = tp(`2026-11-30T${at}`);
        jest.setSystemTime(now.getTime());
        const t = build();
        t.impl.insertResult = inserted(now);
        const result = await t.service.create(
          body({ confirmStarted: true }) as never,
          3,
        );
        expect(result.checkInDeadline).toBe(expected);
        const insert = t.calls.find((c) => c.sql.startsWith("INSERT"));
        expect(insert?.params?.[3]).toEqual(now);
      }
    });

    it("稽核 log：started、createdAt、checkInDeadline；428 不寫 log", async () => {
      const now = tp("2026-11-30T14:12");
      jest.setSystemTime(now.getTime());
      const t = build();
      t.impl.insertResult = inserted(now);
      await t.service.create(body({ confirmStarted: true }) as never, 3);
      expect(logLines()[0]).toBe(
        "freelance-rental:audit action=create actor=admin adminCoachId=3 coachId=7 rentalId=31 range=2026-11-30T06:00:00.000Z~2026-11-30T07:00:00.000Z started=true createdAt=2026-11-30T06:12:00.000Z checkInDeadline=2026-11-30T06:17:00.000Z",
      );
    });

    it("start == now（14:00:00.000）、未帶旗標 → 428（已開始含端點）", async () => {
      jest.setSystemTime(tp("2026-11-30T14:00").getTime());
      const t = build();
      const err = await caught(t.service.create(body() as never, 3));
      expect(err.getStatus()).toBe(HttpStatus.PRECONDITION_REQUIRED);
    });

    it("TOCTOU：鎖外 13:59:59.900 未開始、lockedNow 14:00:00.100、未帶旗標 → 鎖內 428（failure() 原樣傳出，不是 500），不 INSERT", async () => {
      jest.setSystemTime(tps("2026-11-30T13:59:59.900").getTime());
      const t = build();
      t.impl.insertResult = inserted(tp("2026-11-30T14:00"));
      t.manager.query.mockImplementationOnce(() => {
        jest.setSystemTime(tps("2026-11-30T14:00:00.100").getTime());
        return Promise.resolve([]);
      });
      const err = await caught(t.service.create(body() as never, 3));
      expect(err.getStatus()).toBe(HttpStatus.PRECONDITION_REQUIRED);
      expect(err.getResponse()).toMatchObject({
        code: "STARTED_CONFIRM_REQUIRED",
        checkInDeadline: checkInDeadline(
          tp("2026-11-30T14:00"),
          tps("2026-11-30T14:00:00.100"),
        ).toISOString(),
      });
      expect(t.calls.some((c) => c.sql.startsWith("INSERT"))).toBe(false);
      expect(t.transaction).toHaveBeenCalled();
    });

    it("14:16 建 14:00、confirmStarted: true → 400 START_IN_PAST（旗標不放寬時間規則）", async () => {
      jest.setSystemTime(tp("2026-11-30T14:16").getTime());
      const t = build();
      await expect(
        t.service.create(body({ confirmStarted: true }) as never, 3),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(t.calls).toEqual([]);
    });

    it("已開始、未帶旗標、鎖內有重疊 → 鎖外即 428；帶旗標再送 → 鎖內重疊 409", async () => {
      jest.setSystemTime(tp("2026-11-30T14:05").getTime());
      const t = build();
      t.impl.overlap = {
        id: 1,
        startAt: tp("2026-11-30T14:30"),
        endAt: tp("2026-11-30T15:30"),
        status: "CheckedIn",
      };
      const first = await caught(t.service.create(body() as never, 3));
      expect(first.getStatus()).toBe(HttpStatus.PRECONDITION_REQUIRED);
      const second = await caught(
        t.service.create(body({ confirmStarted: true }) as never, 3),
      );
      expect(second).toBeInstanceOf(ConflictException);
      expect(second.message).toContain("與該教練");
    });

    it("鎖外帶旗標通過、鎖內 lockedNow 跨過 start + 15 分 → 400，不 INSERT", async () => {
      jest.setSystemTime(tp("2026-11-30T14:10").getTime());
      const t = build();
      t.manager.query.mockImplementationOnce(() => {
        jest.setSystemTime(tp("2026-11-30T14:16").getTime());
        return Promise.resolve([]);
      });
      await expect(
        t.service.create(body({ confirmStarted: true }) as never, 3),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(t.calls.some((c) => c.sql.startsWith("INSERT"))).toBe(false);
    });

    it("endAt 不符且已開始未帶旗標 → 400 DURATION_FIXED（先於確認檢查）", async () => {
      jest.setSystemTime(tp("2026-11-30T14:05").getTime());
      const t = build();
      await expect(
        t.service.create(body({ endAt: "2026-11-30T16:00" }) as never, 3),
      ).rejects.toThrow(rentalErrorMessage("DURATION_FIXED", NOW));
    });
  });

  describe("A12 取消預約", () => {
    const selectRow = (over: Record<string, unknown> = {}) => ({
      id: 5,
      startAt: tp("2026-12-01T14:00"),
      endAt: tp("2026-12-01T15:00"),
      status: VenueRentalStatus.Reserved,
      deletedDate: null,
      createdDate: tp("2026-11-01T10:00"),
      ...over,
    });

    it("可取消 → 軟刪除；鎖的 key 是該列的教練；回應只有 deleted、id", async () => {
      const t = build();
      t.impl.rentalCoach = [{ freelanceCoach: 9 }];
      t.impl.select = selectRow();
      t.impl.update = [
        [
          {
            id: 5,
            startAt: tp("2026-12-01T14:00"),
            endAt: tp("2026-12-01T15:00"),
          },
        ],
        1,
      ];
      const result = await t.service.cancel(5, 3);
      expect(result).toEqual({ deleted: true, id: 5 });
      expect(keys(result)).toEqual(["deleted", "id"]);
      // 鎖外預讀不過濾 deletedDate
      const pre = t.calls[0];
      expect(pre.via).toBe("dataSource");
      expect(pre.sql).not.toContain("deletedDate");
      const lock = t.calls.find((c) => c.sql.includes("pg_advisory_xact_lock"));
      expect(lock?.params?.[1]).toBe(9);
      const update = t.calls.find((c) => c.sql.startsWith("UPDATE"));
      expect(update?.params?.slice(0, 2)).toEqual([5, 9]);
      expect(logLines()[0]).toBe(
        "freelance-rental:audit action=cancel actor=admin adminCoachId=3 coachId=9 rentalId=5 range=2026-12-01T06:00:00.000Z~2026-12-01T07:00:00.000Z",
      );
    });

    it.each([
      ["已取消", selectRow({ deletedDate: new Date() }), 409, "此預約已取消"],
      [
        "已簽到",
        selectRow({ status: VenueRentalStatus.CheckedIn }),
        409,
        "此預約已簽到，無法取消",
      ],
      [
        "已開始",
        selectRow({ startAt: tp("2026-11-30T09:50") }),
        409,
        "此預約已開始，無法取消",
      ],
      [
        "未到",
        selectRow({ startAt: tp("2026-11-30T09:00") }),
        409,
        "此預約已超過簽到時間，無法取消",
      ],
      ["鎖內查無", null, 404, "找不到此預約"],
    ])("%s → %i", async (_n, row, status, message) => {
      const t = build();
      t.impl.select = row;
      const promise = t.service.cancel(5, 3);
      await expect(promise).rejects.toMatchObject({ status });
      await expect(promise).rejects.toThrow(message);
      expect(t.calls.some((c) => c.sql.startsWith("UPDATE"))).toBe(false);
      expect(log).not.toHaveBeenCalled();
    });

    it("簽到時間窗邊界：lockedNow = 開始 + 15 分 → 已開始；+ 1ms → 已超過簽到時間", async () => {
      const start = tp("2026-11-30T09:00");
      for (const [offset, message] of [
        [15 * 60_000, "此預約已開始，無法取消"],
        [15 * 60_000 + 1, "此預約已超過簽到時間，無法取消"],
      ] as const) {
        jest.setSystemTime(start.getTime() + offset);
        const t = build();
        t.impl.select = selectRow({ startAt: start });
        await expect(t.service.cancel(5, 3)).rejects.toThrow(message);
      }
    });

    it("不存在（鎖外預讀查無）→ 404，不取鎖", async () => {
      const t = build();
      t.impl.rentalCoach = [];
      await expect(t.service.cancel(5, 3)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(t.transaction).not.toHaveBeenCalled();
    });

    it("UPDATE 0 列 → 409 且沒有稽核 log", async () => {
      const t = build();
      t.impl.select = selectRow();
      t.impl.update = [[], 0];
      await expect(t.service.cancel(5, 3)).rejects.toThrow(
        "此預約狀態已改變，請重新整理",
      );
      expect(log).not.toHaveBeenCalled();
    });

    it("55P03 → 503", async () => {
      const t = build();
      t.impl.select = selectRow();
      t.impl.error = { at: "update", error: { code: "55P03" } };
      await expect(t.service.cancel(5, 3)).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
    });
  });
});
