import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * 一般教練邀請綁定：
 * - Coach.inviteToken（邀請 token 的 SHA-256，nullable、不回填）與其唯一索引
 * - Coach.socialId 的 DEFAULT 改為 ''（原本是寫死的真實 LINE userId）
 * - UQ_Coach_socialId_active：同一個 LINE 帳號最多是一位有效教練。
 *   既有資料若有重複的 socialId 會導致 migration 失敗，上線前須先檢查。
 * - 只改 DEFAULT，不修改任何既有列的 socialId
 */
export class AddInviteTokenToCoach1795700000000 implements MigrationInterface {
  name = "AddInviteTokenToCoach1795700000000";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "Coach" ADD "inviteToken" character(64)`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX "UQ_Coach_inviteToken" ON "Coach" ("inviteToken") WHERE "inviteToken" IS NOT NULL`,
    );
    await queryRunner.query(
      `ALTER TABLE "Coach" ALTER COLUMN "socialId" SET DEFAULT ''`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX "UQ_Coach_socialId_active" ON "Coach" ("socialId") WHERE "socialId" <> '' AND "deletedDate" IS NULL`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX "public"."UQ_Coach_socialId_active"`);
    // 不還原舊的 DEFAULT：舊值是寫死的真實 LINE userId，任何沒有指定 socialId 的 INSERT
    // 都會把該帳號綁上去。revert 後仍維持 ''（未綁定）。
    await queryRunner.query(
      `ALTER TABLE "Coach" ALTER COLUMN "socialId" SET DEFAULT ''`,
    );
    await queryRunner.query(`DROP INDEX "public"."UQ_Coach_inviteToken"`);
    await queryRunner.query(`ALTER TABLE "Coach" DROP COLUMN "inviteToken"`);
  }
}
