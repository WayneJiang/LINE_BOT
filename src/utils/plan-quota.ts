import type { EntityManager } from "typeorm";
import { TrainingPlan } from "../entities/training-plan.entity";
import { PlanType } from "../enums/enum-constant";

/**
 * 鎖住的計畫列：只有純量欄位，不帶任何關聯。
 * 需要關聯時，必須在同一個交易內另外查詢（不加鎖），或改讀 FK 欄位。
 */
export interface LockedPlan {
  id: number;
  quota: number;
  planType: PlanType;
  start: Date | null;
  end: Date | null;
  deletedDate: Date | null;
}

/** 鎖住的紀錄列：直接讀原始 FK 欄位（不經過會過濾軟刪除的 relation join） */
export interface LockedRecord {
  id: number;
  trainingPlan: number | null;
  trainee: number | null;
  openingCourse: number | null;
  deletedDate: Date | null;
}

/**
 * 依 id 由小到大逐一以 pessimistic_write 鎖住計畫列（含已軟刪除）。
 * 不帶 relations，也不載入 eager 關聯。不存在的 id 不會出現在回傳的 Map 裡；
 * 計畫是否有效（deletedDate）由呼叫端判斷。
 */
export async function lockPlansForUpdate(
  manager: EntityManager,
  ids: number[],
): Promise<Map<number, LockedPlan>> {
  for (const id of ids) {
    if (!Number.isInteger(id) || id <= 0) {
      throw new Error("lockPlansForUpdate: invalid plan id");
    }
  }
  const sorted = Array.from(new Set(ids)).sort((a, b) => a - b);
  const result = new Map<number, LockedPlan>();
  for (const id of sorted) {
    const plan = await manager.findOne(TrainingPlan, {
      where: { id },
      lock: { mode: "pessimistic_write" },
      withDeleted: true,
      loadEagerRelations: false,
    });
    if (!plan) continue;
    result.set(plan.id, {
      id: plan.id,
      quota: plan.quota,
      planType: plan.planType,
      start: plan.start ?? null,
      end: plan.end ?? null,
      deletedDate: plan.deletedDate ?? null,
    });
  }
  return result;
}

/** 以 FOR UPDATE 鎖住紀錄（含已軟刪除），直接讀原始 FK 欄位；不存在回 null */
export async function lockRecordForUpdate(
  manager: EntityManager,
  id: number,
): Promise<LockedRecord | null> {
  const rows: LockedRecord[] = await manager.query(
    `SELECT id, "trainingPlan", "trainee", "openingCourse", "deletedDate" FROM "TrainingRecord" WHERE id = $1 FOR UPDATE`,
    [id],
  );
  return rows[0] ?? null;
}

/**
 * 不加鎖地讀出紀錄的原始 FK 欄位（含已軟刪除）。
 * 用途：先得知要鎖哪些計畫（取鎖順序：計畫 → 紀錄），之後再以 lockRecordForUpdate 重新確認。
 */
export async function readRecordFk(
  manager: EntityManager,
  id: number,
): Promise<LockedRecord | null> {
  const rows: LockedRecord[] = await manager.query(
    `SELECT id, "trainingPlan", "trainee", "openingCourse", "deletedDate" FROM "TrainingRecord" WHERE id = $1`,
    [id],
  );
  return rows[0] ?? null;
}

/** 計畫底下的有效（未軟刪除）紀錄數 */
export async function countActiveRecords(
  manager: EntityManager,
  planId: number,
): Promise<number> {
  const rows: Array<{ count: number }> = await manager.query(
    `SELECT COUNT(*)::int AS count FROM "TrainingRecord" WHERE "trainingPlan" = $1 AND "deletedDate" IS NULL`,
    [planId],
  );
  return Number(rows[0]?.count ?? 0);
}

/**
 * 依不變量重算 start／end（值在 DB 內直接複製，不經過 JS Date）：
 * - start：第一筆有效紀錄的 createdDate；沒有紀錄時為 null
 * - end：quota > 0 且有效紀錄數 ≥ quota 時，為第 quota 筆的 createdDate；否則為 null
 * 已軟刪除的計畫不處理（no-op）。
 */
export async function recomputePlanDates(
  manager: EntityManager,
  planId: number,
): Promise<void> {
  await manager.query(RECOMPUTE_PLAN_DATES_SQL, [planId]);
}

export const RECOMPUTE_PLAN_DATES_SQL = `UPDATE "TrainingPlan" p
SET "start" = e.expected_start, "end" = e.expected_end
FROM (
  SELECT
    MIN(x."createdDate") FILTER (WHERE x.rn = 1)        AS expected_start,
    MIN(x."createdDate") FILTER (WHERE x.rn = pl.quota) AS expected_end
  FROM "TrainingPlan" pl
  LEFT JOIN (
    SELECT r."createdDate",
           ROW_NUMBER() OVER (ORDER BY r."createdDate", r.id) AS rn
    FROM "TrainingRecord" r
    WHERE r."trainingPlan" = $1 AND r."deletedDate" IS NULL
  ) x ON true
  WHERE pl.id = $1 AND pl."deletedDate" IS NULL
  GROUP BY pl.quota
) e
WHERE p.id = $1
  AND p."deletedDate" IS NULL
  AND (p."start" IS DISTINCT FROM e.expected_start OR p."end" IS DISTINCT FROM e.expected_end)`;
