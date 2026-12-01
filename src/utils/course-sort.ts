/**
 * 「訓練簽到」團體課的排序分組（D6）。
 *   0：未結束   start、end 都合法，end > start，且 end > now
 *   1：已結束   start、end 都合法，end > start，且 end <= now
 *   2：異常     其餘（任一欄不合法、只有一欄合法、end <= start，含跨午夜）
 * 合法的 `HH:mm` 補零後，字典序就等於時間順序，所以可直接比較字串。
 */
export type CourseSortGroup = 0 | 1 | 2;

const HHMM = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;

/** 與 SQL 版（COURSE_SORT_GROUP_SQL）語意相同的 TypeScript 版，供測試鎖定分組定義 */
export function courseSortGroup(
  start: string | null | undefined,
  end: string | null | undefined,
  now: string,
): CourseSortGroup {
  if (
    typeof start !== "string" ||
    typeof end !== "string" ||
    !HHMM.test(start) ||
    !HHMM.test(end) ||
    end <= start
  ) {
    return 2;
  }
  return end > now ? 0 : 1;
}

/** SQL 用的 HH:mm 正規表示式，以參數 :hhmmPattern 傳入 */
export const HHMM_SQL_PATTERN = HHMM.source;

/**
 * SQL 版的分組運算式。參數：:hhmmPattern（HHMM_SQL_PATTERN）、:nowHhmm（台灣時間 HH:mm）。
 * 用到的 openingCourse.start / openingCourse.end 都必須在 GROUP BY 中。
 */
export const COURSE_SORT_GROUP_SQL =
  "CASE WHEN openingCourse.start ~ :hhmmPattern AND openingCourse.end ~ :hhmmPattern " +
  "AND openingCourse.end > openingCourse.start " +
  "THEN (CASE WHEN openingCourse.end > :nowHhmm THEN 0 ELSE 1 END) ELSE 2 END";
