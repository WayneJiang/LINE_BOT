import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * 自由教練場租：FreelanceCoach、VenueRental 與相關的 enum / 索引 / CHECK。
 * - 時間欄位為 TIMESTAMP（存 UTC，前提：Node 程序與 DB session 都是 UTC）
 * - FreelanceCoach.socialId 沒有 DEFAULT（未綁定時為 NULL）
 * - CHK_VenueRental_half_hour 的 `EXTRACT(EPOCH ...) % 1800`（numeric 取餘數）需要 PostgreSQL 14 以上
 * - 營業時間（06:00–22:00）只在應用層驗證，刻意不加 DB 約束
 * - CHK_VenueRental_max_duration 的 720 分鐘須與 rental-time.ts 的 MAX_RENTAL_MINUTES 一致
 * - revert 會刪除場租資料，執行前必須確認
 */
export class AddFreelanceCoachAndVenueRental1795600000000 implements MigrationInterface {
  name = "AddFreelanceCoachAndVenueRental1795600000000";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TYPE "public"."VenueRental_status_enum" AS ENUM('Reserved', 'CheckedIn')`,
    );
    await queryRunner.query(
      `CREATE TYPE "public"."VenueRental_source_enum" AS ENUM('Reservation', 'WalkIn')`,
    );

    await queryRunner.query(
      `CREATE TABLE "FreelanceCoach" ("id" SERIAL NOT NULL, "name" character varying(50) NOT NULL, "note" character varying(200) NOT NULL DEFAULT '', "socialId" character varying, "inviteToken" character(64), "createdDate" TIMESTAMP NOT NULL DEFAULT now(), "updatedDate" TIMESTAMP NOT NULL DEFAULT now(), "deletedDate" TIMESTAMP, CONSTRAINT "PK_8e7f83b3efaedd485eda43464ee" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(
      `CREATE TABLE "VenueRental" ("id" SERIAL NOT NULL, "startAt" TIMESTAMP NOT NULL, "endAt" TIMESTAMP NOT NULL, "status" "public"."VenueRental_status_enum" NOT NULL DEFAULT 'Reserved', "source" "public"."VenueRental_source_enum" NOT NULL DEFAULT 'Reservation', "checkedInAt" TIMESTAMP, "createdDate" TIMESTAMP NOT NULL DEFAULT now(), "updatedDate" TIMESTAMP NOT NULL DEFAULT now(), "deletedDate" TIMESTAMP, "freelanceCoach" integer NOT NULL, CONSTRAINT "CHK_VenueRental_range" CHECK ("endAt" > "startAt"), CONSTRAINT "CHK_VenueRental_half_hour" CHECK (EXTRACT(EPOCH FROM "startAt") % 1800 = 0 AND EXTRACT(EPOCH FROM "endAt") % 1800 = 0), CONSTRAINT "CHK_VenueRental_max_duration" CHECK ("endAt" - "startAt" <= INTERVAL '720 minutes'), CONSTRAINT "CHK_VenueRental_checkin_pair" CHECK (("status" = 'CheckedIn') = ("checkedInAt" IS NOT NULL)), CONSTRAINT "CHK_VenueRental_walkin_checked" CHECK ("source" <> 'WalkIn' OR "status" = 'CheckedIn'), CONSTRAINT "PK_542f3b75fdcfbc072b287c6ba6a" PRIMARY KEY ("id"))`,
    );

    await queryRunner.query(
      `CREATE UNIQUE INDEX "UQ_FreelanceCoach_socialId_active" ON "FreelanceCoach" ("socialId") WHERE "socialId" IS NOT NULL AND "deletedDate" IS NULL`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_FreelanceCoach_socialId" ON "FreelanceCoach" ("socialId") WHERE "socialId" IS NOT NULL`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX "UQ_FreelanceCoach_inviteToken" ON "FreelanceCoach" ("inviteToken") WHERE "inviteToken" IS NOT NULL`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX "UQ_VenueRental_coach_range_active" ON "VenueRental" ("freelanceCoach", "startAt", "endAt") WHERE "deletedDate" IS NULL`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_VenueRental_coach_start_active" ON "VenueRental" ("freelanceCoach", "startAt") WHERE "deletedDate" IS NULL`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_VenueRental_startAt" ON "VenueRental" ("startAt")`,
    );

    await queryRunner.query(
      `ALTER TABLE "VenueRental" ADD CONSTRAINT "FK_f1b4b1396ccd1ae0f8708b5b74f" FOREIGN KEY ("freelanceCoach") REFERENCES "FreelanceCoach"("id") ON DELETE NO ACTION ON UPDATE NO ACTION`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "VenueRental" DROP CONSTRAINT "FK_f1b4b1396ccd1ae0f8708b5b74f"`,
    );
    await queryRunner.query(`DROP INDEX "public"."IDX_VenueRental_startAt"`);
    await queryRunner.query(
      `DROP INDEX "public"."IDX_VenueRental_coach_start_active"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."UQ_VenueRental_coach_range_active"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."UQ_FreelanceCoach_inviteToken"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."IDX_FreelanceCoach_socialId"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."UQ_FreelanceCoach_socialId_active"`,
    );
    await queryRunner.query(`DROP TABLE "VenueRental"`);
    await queryRunner.query(`DROP TABLE "FreelanceCoach"`);
    await queryRunner.query(`DROP TYPE "public"."VenueRental_source_enum"`);
    await queryRunner.query(`DROP TYPE "public"."VenueRental_status_enum"`);
  }
}
