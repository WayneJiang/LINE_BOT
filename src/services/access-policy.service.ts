import { ForbiddenException, Injectable } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { Repository } from "typeorm";
import type { Principal } from "../auth/principal";
import { Trainee } from "../entities/trainee.entity";

export const MSG_NO_ACCESS = "無權限存取此資料";

const SQL_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** 別名與參數名稱會被直接拼進 SQL，只接受單純的識別字，其他一律拋錯（不得由使用者輸入決定） */
function assertSqlIdentifier(value: string, what: string): void {
  if (typeof value !== "string" || !SQL_IDENTIFIER.test(value)) {
    throw new Error(`invalid SQL ${what}`);
  }
}

/**
 * 紀錄歸屬規則（recordBelongsToCoach），與前端 CoachInfo.vue / CoachRecords.vue 的判斷一致：
 * - 計畫是 GroupFitness，且紀錄掛有未刪除的 OpeningCourse：歸屬於 openingCourse.coach；
 * - 否則歸屬於 trainingPlan.coach；
 * - 計畫已軟刪除的紀錄不歸屬任何一般教練。
 * 以 SQL 片段實作，D8 的過濾、D4／D11／D14 的檢查共用同一個定義。
 * 使用 raw SQL 時不能依賴 TypeORM 的自動條件，三個資料表的軟刪除條件都明寫。
 *
 * @param record  TrainingRecord 的別名
 * @param plan    TrainingPlan 的別名
 * @param course  OpeningCourse 的別名（LEFT JOIN）
 * @param param   教練 id 的具名參數（不含冒號）
 */
export function recordBelongsToCoachSql(
  record: string,
  plan: string,
  course: string,
  param: string,
): string {
  assertSqlIdentifier(record, "alias");
  assertSqlIdentifier(plan, "alias");
  assertSqlIdentifier(course, "alias");
  assertSqlIdentifier(param, "parameter");
  return (
    `("${record}"."deletedDate" IS NULL AND "${plan}"."deletedDate" IS NULL AND ` +
    `(CASE WHEN "${plan}"."planType" = 'GroupFitness' ` +
    `AND "${course}"."id" IS NOT NULL AND "${course}"."deletedDate" IS NULL ` +
    `THEN "${course}"."coach" ELSE "${plan}"."coach" END) = :${param})`
  );
}

/** 學員有一筆未刪除、且教練是本人的 TrainingPlan（Q1a 條件 1；也是寫入範圍，Q1b） */
export function coachOwnPlanSql(trainee: string, param: string): string {
  assertSqlIdentifier(trainee, "alias");
  assertSqlIdentifier(param, "parameter");
  // 排除 GroupFitness：團課的權限只靠開課教練（紀錄歸屬），不因計畫的 coach 欄位取得範圍
  return (
    `EXISTS (SELECT 1 FROM "TrainingPlan" "scopePlan" ` +
    `WHERE "scopePlan"."trainee" = "${trainee}"."id" ` +
    `AND "scopePlan"."coach" = :${param} AND "scopePlan"."deletedDate" IS NULL ` +
    `AND "scopePlan"."planType" <> 'GroupFitness')`
  );
}

/**
 * 教練讀取範圍 coachReadScope（Q1a）：學員符合任一條件
 * 1. 有一筆未刪除、非 GroupFitness 的 TrainingPlan，其 coach 是本人；
 * 2. 有一筆未刪除的 TrainingRecord，依歸屬規則屬於本人（實務上即本人授課的團課開課）。
 */
export function coachReadScopeSql(trainee: string, param: string): string {
  assertSqlIdentifier(trainee, "alias");
  assertSqlIdentifier(param, "parameter");
  return (
    `(${coachOwnPlanSql(trainee, param)} OR EXISTS (` +
    `SELECT 1 FROM "TrainingRecord" "scopeRecord" ` +
    `INNER JOIN "TrainingPlan" "scopeRecordPlan" ON "scopeRecordPlan"."id" = "scopeRecord"."trainingPlan" ` +
    `LEFT JOIN "OpeningCourse" "scopeCourse" ON "scopeCourse"."id" = "scopeRecord"."openingCourse" ` +
    `WHERE "scopeRecord"."trainee" = "${trainee}"."id" AND ` +
    recordBelongsToCoachSql(
      "scopeRecord",
      "scopeRecordPlan",
      "scopeCourse",
      param,
    ) +
    `))`
  );
}

/** 所有權檢查的集中處；沒有 principal 一律拒絕；沒有權限與資源不存在一律回相同的 403 */
@Injectable()
export class AccessPolicyService {
  constructor(
    @InjectRepository(Trainee)
    private readonly traineeRepository: Repository<Trainee>,
  ) {}

  private forbidden(): ForbiddenException {
    return new ForbiddenException(MSG_NO_ACCESS);
  }

  /** D3、D7：教練只能取自己 */
  assertCanAccessCoach(principal: Principal, coachId: number): void {
    // fail-closed：沒有 principal（理論上不會發生，guard 一定會設定）一律拒絕
    if (principal === undefined || principal === null) throw this.forbidden();
    if (principal.role === "founder") return;
    if (
      principal.role === "coach" &&
      Number.isInteger(coachId) &&
      principal.coachId === coachId
    )
      return;
    throw this.forbidden();
  }

  /** D4、D14 讀取：學員本人；教練在 coachReadScope 內；Founder 全部 */
  async assertCanReadTrainee(
    principal: Principal,
    traineeId: number,
  ): Promise<void> {
    // fail-closed：沒有 principal（理論上不會發生，guard 一定會設定）一律拒絕
    if (principal === undefined || principal === null) throw this.forbidden();
    if (principal.role === "founder") return;
    if (principal.role === "trainee") {
      if (Number.isInteger(traineeId) && principal.traineeId === traineeId)
        return;
      throw this.forbidden();
    }
    if (principal.role === "coach" && Number.isInteger(principal.coachId)) {
      const inScope = await this.traineeRepository
        .createQueryBuilder("trainee")
        .where("trainee.id = :traineeId", { traineeId })
        .andWhere(coachReadScopeSql("trainee", "scopeCoachId"), {
          scopeCoachId: principal.coachId,
        })
        .getCount();
      if (inScope > 0) return;
    }
    throw this.forbidden();
  }

  /**
   * D11 寫入：學員本人；教練只限「有本人計畫」的學員（Q1b）；Founder 全部。
   * 回傳 boolean（D4 的 canEdit 與 assertCanWriteTrainee 共用同一個判斷）。
   * traineeId 不是正整數一律 false（Founder 也一樣），不查 DB。
   */
  async canWriteTrainee(
    principal: Principal | null | undefined,
    traineeId: number,
  ): Promise<boolean> {
    // fail-closed：沒有 principal（理論上不會發生，guard 一定會設定）一律拒絕
    if (principal === undefined || principal === null) return false;
    if (!Number.isInteger(traineeId) || traineeId <= 0) return false;
    if (principal.role === "founder") return true;
    if (principal.role === "trainee") {
      return principal.traineeId === traineeId;
    }
    if (principal.role === "coach" && Number.isInteger(principal.coachId)) {
      const writable = await this.traineeRepository
        .createQueryBuilder("trainee")
        .where("trainee.id = :traineeId", { traineeId })
        .andWhere(coachOwnPlanSql("trainee", "scopeCoachId"), {
          scopeCoachId: principal.coachId,
        })
        .getCount();
      return writable > 0;
    }
    return false;
  }

  async assertCanWriteTrainee(
    principal: Principal,
    traineeId: number,
  ): Promise<void> {
    if (!(await this.canWriteTrainee(principal, traineeId))) {
      throw this.forbidden();
    }
  }

  /**
   * 純角色判斷（不查 DB）：學員備註（note）欄位只有 coach、founder 能寫入（Q14、Q20）。
   * 呼叫端必須先通過 assertCanWriteTrainee（誰能寫哪位學員）；本函式只回答「這個角色能不能寫備註欄位」。
   */
  canWriteNoteField(principal: Principal | null | undefined): boolean {
    return principal?.role === "coach" || principal?.role === "founder";
  }
}
