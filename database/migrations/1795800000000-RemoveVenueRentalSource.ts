import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * 移除 VenueRental.source（與 VenueRental_source_enum、CHK_VenueRental_walkin_checked）：
 * 不再區分預約來源；沒有預約就到場的教練改為先預約當下時段再簽到。
 *
 * 注意：
 * - 既有的 WalkIn 列保留為 status = CheckedIn，不刪除也不轉換；
 *   down() 無法還原哪些列原本是 WalkIn（使用者已決定不另存清單），revert 後全部為 Reservation。
 * - 分階段部署時，必須在新後端全面上線、舊版本的函數都已結束之後才執行；
 *   舊後端在欄位被刪除後的每條讀寫路徑都會得到 42703。
 * - 依賴 TypeORM 預設的 migrationsTransactionMode = all，SET LOCAL 才會生效（不得修改 ormconfig.ts）。
 * - 不使用 IF EXISTS：名稱不符時應該失敗。
 */
export class RemoveVenueRentalSource1795800000000 implements MigrationInterface {
  name = "RemoveVenueRentalSource1795800000000";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`SET LOCAL lock_timeout = '5s'`);
    await queryRunner.query(
      `ALTER TABLE "VenueRental" DROP CONSTRAINT "CHK_VenueRental_walkin_checked"`,
    );
    await queryRunner.query(`ALTER TABLE "VenueRental" DROP COLUMN "source"`);
    await queryRunner.query(`DROP TYPE "public"."VenueRental_source_enum"`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`SET LOCAL lock_timeout = '5s'`);
    await queryRunner.query(
      `CREATE TYPE "public"."VenueRental_source_enum" AS ENUM('Reservation', 'WalkIn')`,
    );
    await queryRunner.query(
      `ALTER TABLE "VenueRental" ADD "source" "public"."VenueRental_source_enum" NOT NULL DEFAULT 'Reservation'`,
    );
    await queryRunner.query(
      `ALTER TABLE "VenueRental" ADD CONSTRAINT "CHK_VenueRental_walkin_checked" CHECK ("source" <> 'WalkIn' OR "status" = 'CheckedIn')`,
    );
  }
}
