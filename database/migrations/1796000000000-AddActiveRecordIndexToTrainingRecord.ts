import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * 新增部分索引 IDX_TrainingRecord_plan_active：加速「計畫底下有效紀錄」的計數與排序
 * （簽到額度檢查與 start／end 重算會在持有計畫列鎖期間執行）。
 *
 * 注意：
 * - 不使用 CONCURRENTLY：依賴 TypeORM 預設的 migrationsTransactionMode = all，SET LOCAL 才會生效
 *   （不得修改 ormconfig.ts）。資料量小，建立索引的鎖定時間很短。
 * - 沒有這個索引時，新後端也能正確運作，只是比較慢。
 */
export class AddActiveRecordIndexToTrainingRecord1796000000000 implements MigrationInterface {
  name = "AddActiveRecordIndexToTrainingRecord1796000000000";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`SET LOCAL lock_timeout = '5s'`);
    await queryRunner.query(
      `CREATE INDEX "IDX_TrainingRecord_plan_active" ON "TrainingRecord" ("trainingPlan", "createdDate", "id") WHERE "deletedDate" IS NULL`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`SET LOCAL lock_timeout = '5s'`);
    await queryRunner.query(
      `DROP INDEX IF EXISTS "IDX_TrainingRecord_plan_active"`,
    );
  }
}
