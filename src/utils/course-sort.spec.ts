import {
  COURSE_SORT_GROUP_SQL,
  HHMM_SQL_PATTERN,
  courseSortGroup,
} from "./course-sort";

describe("courseSortGroup（HH:mm 分組）", () => {
  const NOW = "11:30";

  it("未結束 → 0", () => {
    expect(courseSortGroup("19:00", "20:00", NOW)).toBe(0);
    expect(courseSortGroup("10:00", "11:31", NOW)).toBe(0);
  });

  it("已結束 → 1", () => {
    expect(courseSortGroup("08:00", "09:00", NOW)).toBe(1);
  });

  it("end == now 屬於已結束", () => {
    expect(courseSortGroup("10:00", "11:30", NOW)).toBe(1);
  });

  it("end < start（含跨午夜）與 end == start → 異常 2", () => {
    expect(courseSortGroup("23:00", "01:00", NOW)).toBe(2);
    expect(courseSortGroup("10:00", "10:00", NOW)).toBe(2);
  });

  it("只有一欄合法、兩欄都不合法、null／undefined → 2", () => {
    expect(courseSortGroup("10:00", "abc", NOW)).toBe(2);
    expect(courseSortGroup("abc", "12:00", NOW)).toBe(2);
    expect(courseSortGroup("9:00", "10:00", NOW)).toBe(2);
    expect(courseSortGroup("xx", "yy", NOW)).toBe(2);
    expect(courseSortGroup("24:00", "25:00", NOW)).toBe(2);
    expect(courseSortGroup(null, "10:00", NOW)).toBe(2);
    expect(courseSortGroup("10:00", undefined, NOW)).toBe(2);
  });

  it("SQL 版使用參數化的 pattern 與 now，且與 TS 版共用同一個 pattern", () => {
    expect(COURSE_SORT_GROUP_SQL).toContain(":hhmmPattern");
    expect(COURSE_SORT_GROUP_SQL).toContain(":nowHhmm");
    expect(new RegExp(HHMM_SQL_PATTERN).test("23:59")).toBe(true);
    expect(new RegExp(HHMM_SQL_PATTERN).test("24:00")).toBe(false);
  });
});
