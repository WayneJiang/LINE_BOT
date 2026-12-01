import { Injectable, Logger } from "@nestjs/common";
import { DataSource } from "typeorm";
import { MeView, Principal } from "../auth/principal";
import { CoachType } from "../enums/enum-constant";
import { LINE_USER_ID_PATTERN } from "../utils/line-user-id";

/**
 * 一次 DB 往返解析 socialId 對應的身分（4.5 規則 6）：
 * 5 個子查詢（有效 Coach / Trainee / FreelanceCoach、軟刪除 Coach / Trainee），
 * 每個都帶「socialId 不為空」條件、確定性排序與 LIMIT 2（只為了偵測多筆命中）。
 */
export const PRINCIPAL_RESOLVE_SQL = `
(SELECT 'coach' AS "table", c."id" AS "id", c."coachType"::text AS "coachType", c."name" AS "name", false AS "deleted"
   FROM "Coach" c
  WHERE c."socialId" = $1 AND c."socialId" <> '' AND c."deletedDate" IS NULL
  ORDER BY c."id" ASC LIMIT 2)
UNION ALL
(SELECT 'trainee', t."id", NULL::text, t."name", false
   FROM "Trainee" t
  WHERE t."socialId" = $1 AND t."socialId" <> '' AND t."deletedDate" IS NULL
  ORDER BY t."id" ASC LIMIT 2)
UNION ALL
(SELECT 'freelanceCoach', f."id", NULL::text, f."name", false
   FROM "FreelanceCoach" f
  WHERE f."socialId" = $1 AND f."socialId" <> '' AND f."deletedDate" IS NULL
  ORDER BY f."id" ASC LIMIT 2)
UNION ALL
(SELECT 'coach', c."id", c."coachType"::text, c."name", true
   FROM "Coach" c
  WHERE c."socialId" = $1 AND c."socialId" <> '' AND c."deletedDate" IS NOT NULL
  ORDER BY c."id" ASC LIMIT 2)
UNION ALL
(SELECT 'trainee', t."id", NULL::text, t."name", true
   FROM "Trainee" t
  WHERE t."socialId" = $1 AND t."socialId" <> '' AND t."deletedDate" IS NOT NULL
  ORDER BY t."id" ASC LIMIT 2)
`;

type PrincipalTable = "coach" | "trainee" | "freelanceCoach";

interface PrincipalRow {
  table: PrincipalTable;
  id: number | string;
  coachType: string | null;
  name: string | null;
  deleted: boolean;
}

/**
 * - ok：解析成功（含 pending）
 * - conflict：多筆有效資料命中（同表或跨表），一律拒絕，不自動選擇
 * - disabled：沒有有效資料，但有軟刪除的 Coach 或 Trainee（已停用）
 * - invalid：socialId 格式不符或為空
 */
export type PrincipalResolution =
  | { kind: "ok"; principal: Principal }
  | { kind: "conflict" }
  | { kind: "disabled" }
  | { kind: "invalid" };

@Injectable()
export class PrincipalService {
  private readonly logger = new Logger(PrincipalService.name);

  constructor(private readonly dataSource: DataSource) {}

  /**
   * 解析規則（4.5）：
   * 1. 空字串／格式不符一律拒絕（invalid）；
   * 2. 只看有效資料；多筆命中一律 conflict 並發出不含個資的告警；
   * 3. 沒有有效資料時，有軟刪除的 Coach / Trainee 就是 disabled；
   *    只有軟刪除的 FreelanceCoach 視為 pending（不查詢）；
   * 4. 預設 ID 只命中一筆時視為本人，不特別處理。
   */
  async resolve(socialId: string): Promise<PrincipalResolution> {
    if (typeof socialId !== "string" || !LINE_USER_ID_PATTERN.test(socialId)) {
      return { kind: "invalid" };
    }
    const rows = await this.dataSource.query<PrincipalRow[]>(
      PRINCIPAL_RESOLVE_SQL,
      [socialId],
    );
    const list = Array.isArray(rows) ? rows : [];
    const active = list.filter((row) => !isDeleted(row));
    const deleted = list.filter((row) => isDeleted(row));

    if (active.length >= 2) {
      // 告警只含表名與 id，不含 socialId 與名字
      this.logger.warn(
        `principal:conflict ${JSON.stringify({
          tables: active.map((row) => row.table),
          ids: active.map((row) => Number(row.id)),
        })}`,
      );
      return { kind: "conflict" };
    }
    if (active.length === 1) {
      return { kind: "ok", principal: toPrincipal(active[0]) };
    }
    if (deleted.length > 0) return { kind: "disabled" };
    return { kind: "ok", principal: { role: "pending" } };
  }
}

// pg 的 boolean 為 true / false；保守處理字串形式
const isDeleted = (row: PrincipalRow): boolean =>
  (row.deleted as unknown) === true || (row.deleted as unknown) === "t";

function toPrincipal(row: PrincipalRow): Principal {
  const id = Number(row.id);
  const name = typeof row.name === "string" ? row.name : undefined;
  if (row.table === "coach") {
    const founder = row.coachType === (CoachType.Founder as string);
    const principal: Principal = {
      role: founder ? "founder" : "coach",
      coachId: id,
      name,
    };
    // coachType 為 null（資料異常）時不輸出，避免 MeView 帶出 null
    if (typeof row.coachType === "string") {
      principal.coachType = row.coachType as CoachType;
    }
    return principal;
  }
  if (row.table === "trainee") {
    return { role: "trainee", traineeId: id, name };
  }
  return { role: "freelanceCoach", name };
}

/** GET /me 等回應用：只含身分資訊，不含 socialId */
export function toMe(principal: Principal): MeView {
  const me: MeView = { role: principal.role };
  if (principal.coachId !== undefined) me.coachId = principal.coachId;
  if (principal.traineeId !== undefined) me.traineeId = principal.traineeId;
  if (principal.coachType !== undefined) me.coachType = principal.coachType;
  if (principal.name !== undefined) me.name = principal.name;
  return me;
}
