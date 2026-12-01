import { Injectable, Logger } from "@nestjs/common";
import { DataSource } from "typeorm";
import type { Principal } from "../auth/principal";
import { dbErrorInfo } from "../utils/db-error";
import { buildLineDisplayName } from "../utils/sanitize-text";

/** SQLSTATE 只接受 5 碼大寫英數字，否則記為 unknown（不把原始訊息寫進 log） */
const SQLSTATE = /^[0-9A-Z]{5}$/;
const safeDbCode = (error: unknown): string => {
  const code = dbErrorInfo(error).code;
  return code !== undefined && SQLSTATE.test(code) ? code : "unknown";
};

/**
 * AU1 登入成功後，把學員的 LINE 顯示名稱寫入 Trainee.lineDisplayName（只給 coach／founder 看）。
 * - 只處理 role 為 trainee 的 principal；名稱清理後為空則保留舊值；
 * - 原生 SQL 不觸發 @UpdateDateColumn；IS DISTINCT FROM 讓名稱沒變時不寫入；
 * - 交易內 SET LOCAL 限制鎖等待 1 秒、整句 2 秒；任何失敗只記錄事件名稱與錯誤碼，不影響登入。
 */
@Injectable()
export class TraineeLineNameService {
  private readonly logger = new Logger(TraineeLineNameService.name);

  constructor(private readonly dataSource: DataSource) {}

  async refresh(
    principal: Principal,
    socialId: unknown,
    displayName: unknown,
  ): Promise<void> {
    if (principal?.role !== "trainee") return;
    const traineeId = principal.traineeId;
    if (
      typeof traineeId !== "number" ||
      !Number.isInteger(traineeId) ||
      traineeId <= 0
    ) {
      return;
    }
    if (typeof socialId !== "string" || socialId.length === 0) return;
    const name = buildLineDisplayName(displayName);
    if (name === null) return; // 保留舊值（Q23）
    try {
      await this.dataSource.transaction(async (manager) => {
        await manager.query(`SET LOCAL statement_timeout = '2s'`);
        await manager.query(`SET LOCAL lock_timeout = '1s'`);
        await manager.query(
          `UPDATE "Trainee" SET "lineDisplayName" = $1::varchar
            WHERE "id" = $2 AND "socialId" = $3 AND "deletedDate" IS NULL
              AND "lineDisplayName" IS DISTINCT FROM $1::varchar`,
          [name, traineeId, socialId],
        );
      });
    } catch (error) {
      this.logger.warn(`trainee_line_name_update_failed ${safeDbCode(error)}`);
    }
  }
}
