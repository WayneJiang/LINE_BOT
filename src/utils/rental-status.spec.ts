import { VenueRentalStatus } from "../enums/enum-constant";
import {
  CHECKIN_DEADLINE_SQL,
  NO_SHOW_SQL,
  checkInDeadlineSql,
  deriveRentalStatus,
} from "./rental-status";
import {
  CHECKIN_WINDOW_MINUTES,
  LATE_CREATE_GRACE_MINUTES,
} from "./rental-time";

const start = new Date("2026-11-26T06:00:00.000Z"); // 台北 14:00
const at = (offsetMs: number): Date => new Date(start.getTime() + offsetMs);
const MIN = 60 * 1000;
const W = CHECKIN_WINDOW_MINUTES;
const G = LATE_CREATE_GRACE_MINUTES;

const reserved = {
  status: VenueRentalStatus.Reserved,
  startAt: start,
  createdDate: null as Date | null,
};

describe("deriveRentalStatus", () => {
  it("已簽到 → CheckedIn", () => {
    expect(
      deriveRentalStatus(
        { ...reserved, status: VenueRentalStatus.CheckedIn },
        at(0),
      ),
    ).toBe("CheckedIn");
  });

  it("已簽到的紀錄不會變成未到", () => {
    expect(
      deriveRentalStatus(
        { ...reserved, status: VenueRentalStatus.CheckedIn },
        at(10 * 60 * MIN),
      ),
    ).toBe("CheckedIn");
  });

  it.each([
    [-16 * MIN, "Reserved"],
    [-15 * MIN - 1, "Reserved"],
    [-15 * MIN, "CheckInOpen"],
    [0, "CheckInOpen"],
    [15 * MIN, "CheckInOpen"],
    [15 * MIN + 1, "NoShow"],
    [60 * MIN, "NoShow"],
  ])(
    "Reserved（createdDate: null）：now 相對開始時間 %d ms → %s",
    (offset, expected) => {
      expect(deriveRentalStatus(reserved, at(offset))).toBe(expected);
    },
  );

  it("14:14:58 建立：14:17 為 CheckInOpen，14:19:58.000 仍為 CheckInOpen，14:19:58.001 為 NoShow", () => {
    const createdDate = new Date(start.getTime() + 14 * MIN + 58_000);
    const row = { ...reserved, createdDate };
    expect(deriveRentalStatus(row, at(17 * MIN))).toBe("CheckInOpen");
    expect(deriveRentalStatus(row, at(19 * MIN + 58_000))).toBe("CheckInOpen");
    expect(deriveRentalStatus(row, at(19 * MIN + 58_001))).toBe("NoShow");
  });

  it("13:00 建立：14:15:00.000 為 CheckInOpen，14:15:00.001 為 NoShow（回歸）", () => {
    const row = { ...reserved, createdDate: at(-60 * MIN) };
    expect(deriveRentalStatus(row, at(15 * MIN))).toBe("CheckInOpen");
    expect(deriveRentalStatus(row, at(15 * MIN + 1))).toBe("NoShow");
  });
});

describe("checkInDeadlineSql", () => {
  const expected = (s: string, c: string) =>
    `GREATEST(${s} + make_interval(mins => ${W}), LEAST(COALESCE(${c}, ${s}), ${s} + make_interval(mins => ${W})) + make_interval(mins => ${G}))`;

  it("無 alias", () => {
    expect(checkInDeadlineSql()).toBe(expected('"startAt"', '"createdDate"'));
    expect(CHECKIN_DEADLINE_SQL).toBe(checkInDeadlineSql());
  });

  it('alias r 與 "venueRental"', () => {
    expect(checkInDeadlineSql("r")).toBe(
      expected('r."startAt"', 'r."createdDate"'),
    );
    expect(checkInDeadlineSql('"venueRental"')).toBe(
      expected('"venueRental"."startAt"', '"venueRental"."createdDate"'),
    );
  });

  it.each(["venueRental", "R", '"r"', "r; DROP", ""])(
    "alias 白名單：%j 執行期丟出錯誤",
    (alias) => {
      expect(() => checkInDeadlineSql(alias as never)).toThrow();
    },
  );

  it("alias 型別檢查（只做型別檢查，不執行）", () => {
    const typeOnly = (): void => {
      // @ts-expect-error 未加引號的 alias 不在聯集內
      checkInDeadlineSql("venueRental");
      // @ts-expect-error 大小寫不符
      checkInDeadlineSql("R");
      // @ts-expect-error 任意字串
      checkInDeadlineSql("r; DROP");
    };
    expect(typeof typeOnly).toBe("function");
  });

  it("NO_SHOW_SQL 含 checkInDeadlineSql 與 < :now，不含 INTERVAL '15 minutes'", () => {
    expect(NO_SHOW_SQL).toContain("'Reserved'");
    expect(NO_SHOW_SQL).toContain(
      `${checkInDeadlineSql('"venueRental"')} < :now`,
    );
    expect(NO_SHOW_SQL).not.toContain("INTERVAL '15 minutes'");
  });
});
