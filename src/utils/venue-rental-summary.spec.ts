import { VenueRentalStatus } from "../enums/enum-constant";
import {
  VenueRentalRow,
  formatHours,
  summarizeVenueRentals,
  totalsOf,
} from "./venue-rental-summary";

let n = 0;
const row = (overrides: Partial<VenueRentalRow>): VenueRentalRow => {
  n += 1;
  return {
    coachId: 1,
    coachName: "甲",
    coachDeleted: false,
    startAt: new Date(Date.UTC(2026, 9, 1 + n, 6, 0)),
    endAt: new Date(Date.UTC(2026, 9, 1 + n, 8, 0)),
    minutes: 120,
    status: VenueRentalStatus.CheckedIn,
    isNoShow: false,
    checkedInAt: new Date(Date.UTC(2026, 9, 1 + n, 6, 0)),
    month: "2026-10",
    ...overrides,
  };
};

describe("formatHours", () => {
  it.each([
    [30, "0.5"],
    [120, "2"],
    [150, "2.5"],
    [0, "0"],
    [45, "0.75"],
    [20, "0.33"],
  ])("%d 分鐘 → %s", (minutes, expected) => {
    expect(formatHours(minutes)).toBe(expected);
  });
});

describe("summarizeVenueRentals", () => {
  it("分組、合計（混合時長 30、60、120 分）：未到另計", () => {
    const rows = [
      row({}),
      row({ minutes: 30 }),
      row({
        status: VenueRentalStatus.Reserved,
        isNoShow: true,
        checkedInAt: null,
        minutes: 60,
      }),
      row({ coachId: 2, coachName: "乙", minutes: 90 }),
    ];
    const result = summarizeVenueRentals(rows);
    expect(result).toHaveLength(2);
    const a = result.find((r) => r.coachId === 1);
    expect(a.coachId).toBe(1);
    expect(a.checkedInCount).toBe(2);
    expect(a.checkedInMinutes).toBe(150);
    expect(a.noShowCount).toBe(1);
    expect(a.noShowMinutes).toBe(60);
    expect(totalsOf(result)).toEqual({
      coachCount: 2,
      checkedInCount: 3,
      checkedInMinutes: 240,
      noShowCount: 1,
      noShowMinutes: 60,
    });
  });

  it("尚未簽到也尚未確定未到的紀錄不列入", () => {
    const rows = [
      row({
        status: VenueRentalStatus.Reserved,
        isNoShow: false,
        checkedInAt: null,
      }),
    ];
    expect(summarizeVenueRentals(rows)).toEqual([]);
  });

  it("只有未到、只有已簽到的教練也會列出", () => {
    const rows = [
      row({
        coachId: 3,
        coachName: "丙",
        status: VenueRentalStatus.Reserved,
        isNoShow: true,
        checkedInAt: null,
      }),
      row({ coachId: 4, coachName: "丁" }),
    ];
    const result = summarizeVenueRentals(rows);
    expect(result.map((r) => r.coachId).sort()).toEqual([3, 4]);
    expect(result.find((r) => r.coachId === 3)?.checkedInCount).toBe(0);
  });

  it("同名時 duplicateName 為 true；不同名不是", () => {
    const rows = [
      row({ coachId: 5, coachName: "同名" }),
      row({ coachId: 6, coachName: "同名" }),
      row({ coachId: 7, coachName: "獨一" }),
    ];
    const result = summarizeVenueRentals(rows);
    // duplicateName 讓 PDF 先截斷名稱、再附上 #id
    expect(result.find((r) => r.coachId === 5)?.duplicateName).toBe(true);
    expect(result.find((r) => r.coachId === 7)?.duplicateName).toBe(false);
  });

  it("已刪除的教練有標示，明細依時間排序", () => {
    const later = row({
      coachDeleted: true,
      startAt: new Date(Date.UTC(2026, 9, 20)),
    });
    const earlier = row({
      coachDeleted: true,
      startAt: new Date(Date.UTC(2026, 9, 5)),
    });
    const [summary] = summarizeVenueRentals([later, earlier]);
    expect(summary.coachDeleted).toBe(true);
    expect(summary.items.map((i) => i.row)).toEqual([earlier, later]);
  });

  it("沒有資料時回傳空陣列", () => {
    expect(summarizeVenueRentals([])).toEqual([]);
  });
});
