import { QueryRunner } from "typeorm";
import { RemoveVenueRentalSource1795800000000 } from "../../database/migrations/1795800000000-RemoveVenueRentalSource";

const run = async (direction: "up" | "down"): Promise<string[]> => {
  const queries: string[] = [];
  const queryRunner = {
    query: jest.fn((sql: string) => {
      queries.push(sql);
      return Promise.resolve([]);
    }),
  } as unknown as QueryRunner;
  await new RemoveVenueRentalSource1795800000000()[direction](queryRunner);
  return queries;
};

describe("RemoveVenueRentalSource1795800000000", () => {
  it("name 含時間戳", () => {
    expect(new RemoveVenueRentalSource1795800000000().name).toBe(
      "RemoveVenueRentalSource1795800000000",
    );
  });

  it("up：lock_timeout → 刪約束 → 刪欄位 → 刪型別（不使用 IF EXISTS）", async () => {
    expect(await run("up")).toEqual([
      `SET LOCAL lock_timeout = '5s'`,
      `ALTER TABLE "VenueRental" DROP CONSTRAINT "CHK_VenueRental_walkin_checked"`,
      `ALTER TABLE "VenueRental" DROP COLUMN "source"`,
      `DROP TYPE "public"."VenueRental_source_enum"`,
    ]);
  });

  it("down：lock_timeout → 建型別 → 加欄位 → 加約束", async () => {
    const queries = await run("down");
    expect(queries).toHaveLength(4);
    expect(queries[0]).toBe(`SET LOCAL lock_timeout = '5s'`);
    expect(queries[1]).toContain(
      `CREATE TYPE "public"."VenueRental_source_enum" AS ENUM('Reservation', 'WalkIn')`,
    );
    expect(queries[2]).toContain(
      `ADD "source" "public"."VenueRental_source_enum" NOT NULL DEFAULT 'Reservation'`,
    );
    expect(queries[3]).toContain(
      `ADD CONSTRAINT "CHK_VenueRental_walkin_checked" CHECK ("source" <> 'WalkIn' OR "status" = 'CheckedIn')`,
    );
  });
});
