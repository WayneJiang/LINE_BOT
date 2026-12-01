import type { DataSource, EntityManager } from "typeorm";
import { VenueRentalStatus } from "../enums/enum-constant";
import { CHECKIN_DEADLINE_SQL } from "./rental-status";
import { MAX_RENTAL_MINUTES, checkInDeadline } from "./rental-time";

/** advisory lock 的 namespace（int4）；不可與其他功能重複 */
export const FREELANCE_RENTAL_LOCK_NS = 7301;
/** 拿不到鎖時的等待上限 */
export const LOCK_TIMEOUT = "3s";

/**
 * 在同一位教練的 advisory lock 內執行（transaction + lock_timeout）。
 * 拿不到鎖時，PostgreSQL 會丟出 55P03（由呼叫端以 isLockTimeout 判斷）。
 */
export async function runWithCoachLock<T>(
  dataSource: DataSource,
  coachId: number,
  work: (manager: EntityManager) => Promise<T>,
): Promise<T> {
  return dataSource.transaction(async (manager) => {
    await manager.query(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`);
    await manager.query("SELECT pg_advisory_xact_lock($1, $2)", [
      FREELANCE_RENTAL_LOCK_NS,
      coachId,
    ]);
    return work(manager);
  });
}

/**
 * 重疊檢查（半開區間 [startAt, endAt)；相鄰的時段不算重疊）。
 * 有效紀錄：未軟刪除，且 status = 'CheckedIn'，或（$6 為 true 時）
 * status = 'Reserved' 且 簽到截止（checkInDeadlineSql）>= now。已確定未到的紀錄不擋。
 *
 * `startAt >= $2 - MAX_RENTAL_MINUTES` 讓 (freelanceCoach, startAt) 的索引可以使用：
 * 單筆最長 MAX_RENTAL_MINUTES（既有資料的上限，與 CHK_VenueRental_max_duration 一致；
 * 新建立的預約固定為 RENTAL_MINUTES），更早開始的紀錄不可能重疊。
 *
 * 參數：$1 教練 id、$2 start、$3 end、$4 now、$5 MAX_RENTAL_MINUTES、
 * $6 建立時為 true / 簽到確認時為 false、$7 簽到確認時為自己的 id，其他為 NULL
 */
export const OVERLAP_SQL = `SELECT id, "startAt", "endAt", "status", "createdDate" FROM "VenueRental"
 WHERE "freelanceCoach" = $1 AND "deletedDate" IS NULL
   AND "startAt" < $3 AND "endAt" > $2
   AND "startAt" >= $2::timestamp - make_interval(mins => $5)
   AND ("status" = 'CheckedIn' OR ($6::boolean AND ${CHECKIN_DEADLINE_SQL} >= $4))
   AND ($7::int IS NULL OR "id" <> $7)
 ORDER BY "startAt" LIMIT 1`;

export interface OverlapRow {
  id: number;
  startAt: Date;
  endAt: Date;
  status: VenueRentalStatus;
  createdDate: Date;
}

export interface OverlapQuery {
  coachId: number;
  start: Date;
  end: Date;
  now: Date;
  /** 建立時為 true；簽到確認時為 false（只看 CheckedIn） */
  includeReserved: boolean;
  /** 簽到確認時排除自己 */
  excludeId?: number | null;
}

/** 組出 OVERLAP_SQL 的參數 */
export function overlapParams(q: OverlapQuery): unknown[] {
  return [
    q.coachId,
    q.start,
    q.end,
    q.now,
    MAX_RENTAL_MINUTES,
    q.includeReserved,
    q.excludeId ?? null,
  ];
}

/** 執行重疊檢查，回傳第一筆重疊的紀錄（沒有則 null） */
export async function findOverlap(
  manager: Pick<EntityManager, "query">,
  q: OverlapQuery,
): Promise<OverlapRow | null> {
  const rows = await manager.query<OverlapRow[]>(OVERLAP_SQL, overlapParams(q));
  return rows?.[0] ?? null;
}

export interface OverlapCandidate {
  id: number;
  freelanceCoach: number;
  startAt: Date;
  endAt: Date;
  status: VenueRentalStatus;
  createdDate: Date;
  deletedDate?: Date | null;
}

/**
 * OVERLAP_SQL 的純函式版本（測試用，語意必須一致）。
 * 回傳依 startAt 排序的第一筆重疊紀錄。
 */
export function findOverlapInMemory<T extends OverlapCandidate>(
  rows: T[],
  q: OverlapQuery,
): T | null {
  const lowerBound = q.start.getTime() - MAX_RENTAL_MINUTES * 60 * 1000;
  return (
    rows
      .filter(
        (r) =>
          r.freelanceCoach === q.coachId &&
          !r.deletedDate &&
          r.startAt.getTime() < q.end.getTime() &&
          r.endAt.getTime() > q.start.getTime() &&
          r.startAt.getTime() >= lowerBound &&
          (r.status === VenueRentalStatus.CheckedIn ||
            (q.includeReserved &&
              checkInDeadline(r.startAt, r.createdDate).getTime() >=
                q.now.getTime())) &&
          (q.excludeId == null || r.id !== q.excludeId),
      )
      .sort((a, b) => a.startAt.getTime() - b.startAt.getTime())[0] ?? null
  );
}
