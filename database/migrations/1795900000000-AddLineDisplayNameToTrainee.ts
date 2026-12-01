import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * 新增 Trainee.lineDisplayName：學員以 LINE 登入時由後端寫入的顯示名稱（只給 coach／founder 看）。
 *
 * 注意：
 * - 欄位可為 NULL、沒有 DEFAULT：舊資料不搬移，下次登入才會填入；舊後端與多出的 NULL 欄位相容。
 * - 部署時必須在新後端之前執行：新後端以 repository 讀取學員會選取這個欄位，欄位不存在時得到 42703。
 * - down() 會永久刪除已取得的名稱（下次登入可重新取得）。
 * - 依賴 TypeORM 預設的 migrationsTransactionMode = all，SET LOCAL 才會生效（不得修改 ormconfig.ts）。
 */
export class AddLineDisplayNameToTrainee1795900000000 implements MigrationInterface {
  name = "AddLineDisplayNameToTrainee1795900000000";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`SET LOCAL lock_timeout = '5s'`);
    await queryRunner.query(
      `ALTER TABLE "Trainee" ADD "lineDisplayName" character varying(100)`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`SET LOCAL lock_timeout = '5s'`);
    await queryRunner.query(
      `ALTER TABLE "Trainee" DROP COLUMN "lineDisplayName"`,
    );
  }
}
