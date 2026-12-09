import { QueryRunner } from "typeorm";
import { AddActiveRecordIndexToTrainingRecord1796000000000 } from "../../database/migrations/1796000000000-AddActiveRecordIndexToTrainingRecord";

const run = async (direction: "up" | "down"): Promise<string[]> => {
  const queries: string[] = [];
  const queryRunner = {
    query: jest.fn((sql: string) => {
      queries.push(sql);
      return Promise.resolve([]);
    }),
  } as unknown as QueryRunner;
  await new AddActiveRecordIndexToTrainingRecord1796000000000()[direction](
    queryRunner,
  );
  return queries;
};

describe("AddActiveRecordIndexToTrainingRecord1796000000000", () => {
  it("name 含時間戳", () => {
    expect(new AddActiveRecordIndexToTrainingRecord1796000000000().name).toBe(
      "AddActiveRecordIndexToTrainingRecord1796000000000",
    );
  });

  it("up：lock_timeout → 建立部分索引（不使用 CONCURRENTLY）", async () => {
    const q = await run("up");
    expect(q).toEqual([
      `SET LOCAL lock_timeout = '5s'`,
      `CREATE INDEX "IDX_TrainingRecord_plan_active" ON "TrainingRecord" ("trainingPlan", "createdDate", "id") WHERE "deletedDate" IS NULL`,
    ]);
    expect(q.join(" ")).not.toContain("CONCURRENTLY");
  });

  it("down：lock_timeout → DROP INDEX IF EXISTS", async () => {
    expect(await run("down")).toEqual([
      `SET LOCAL lock_timeout = '5s'`,
      `DROP INDEX IF EXISTS "IDX_TrainingRecord_plan_active"`,
    ]);
  });
});
