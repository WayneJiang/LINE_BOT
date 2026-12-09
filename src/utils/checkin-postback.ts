/** 簽到 postback 的解析結果（純函式，不碰 DB，也不呼叫 LINE API） */
export type CheckInPostback =
  | {
      action: "debut" | "otherDay";
      planId: number;
      openingCourseId: number;
    }
  | {
      action: "again";
      planId: number;
      openingCourseId: number;
      /** 新格式才有；舊格式（4 段）為 null */
      expectedUsed: number | null;
      /** 新格式才有（yyyymmdd，台灣日期）；舊格式為 null */
      date: string | null;
    };

const MAX_INT4 = 2147483647;
const ID_PATTERN = /^[1-9]\d{0,9}$/;
const DATE_PATTERN = /^\d{8}$/;

function parseId(value: string): number | null {
  if (!ID_PATTERN.test(value)) return null;
  const n = Number(value);
  return n <= MAX_INT4 ? n : null;
}

/**
 * 嚴格解析簽到 postback（3 段式為舊版按鈕，視為 openingCourseId = 0）：
 * - debut / otherDay：剛好 4 段（"", action, planId, openingCourseId）
 * - again：剛好 6 段（新格式）或剛好 4 段（舊格式）
 * 其他一律回 null。
 */
export function parseCheckInPostback(data: unknown): CheckInPostback | null {
  if (typeof data !== "string") return null;
  const parts = data.split("/");
  if (parts[0] !== "") return null;
  const action = parts[1];

  if (action === "debut" || action === "otherDay") {
    // 3 段（沒有課程 id）是舊版按鈕的格式，視為 openingCourseId = 0
    if (parts.length !== 4 && parts.length !== 3) return null;
    const planId = parseId(parts[2]);
    const openingCourseId =
      parts.length === 3 ? 0 : parts[3] === "0" ? 0 : parseId(parts[3]);
    if (planId === null || openingCourseId === null) return null;
    return { action, planId, openingCourseId };
  }

  if (action === "again") {
    if (parts.length !== 3 && parts.length !== 4 && parts.length !== 6)
      return null;
    const planId = parseId(parts[2]);
    const openingCourseId =
      parts.length === 3 ? 0 : parts[3] === "0" ? 0 : parseId(parts[3]);
    if (planId === null || openingCourseId === null) return null;
    if (parts.length <= 4) {
      return {
        action,
        planId,
        openingCourseId,
        expectedUsed: null,
        date: null,
      };
    }
    const expectedUsed = parseId(parts[4]);
    if (expectedUsed === null || !DATE_PATTERN.test(parts[5])) return null;
    return {
      action,
      planId,
      openingCourseId,
      expectedUsed,
      date: parts[5],
    };
  }

  return null;
}
