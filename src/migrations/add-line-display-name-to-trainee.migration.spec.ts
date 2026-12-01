import { QueryRunner } from "typeorm";
import { AddLineDisplayNameToTrainee1795900000000 } from "../../database/migrations/1795900000000-AddLineDisplayNameToTrainee";

const run = async (direction: "up" | "down"): Promise<string[]> => {
  const queries: string[] = [];
  const queryRunner = {
    query: jest.fn((sql: string) => {
      queries.push(sql);
      return Promise.resolve([]);
    }),
  } as unknown as QueryRunner;
  await new AddLineDisplayNameToTrainee1795900000000()[direction](queryRunner);
  return queries;
};

describe("AddLineDisplayNameToTrainee1795900000000", () => {
  it("name 含時間戳", () => {
    expect(new AddLineDisplayNameToTrainee1795900000000().name).toBe(
      "AddLineDisplayNameToTrainee1795900000000",
    );
  });

  it("up：lock_timeout → 新增可為 NULL、沒有 DEFAULT 的欄位", async () => {
    expect(await run("up")).toEqual([
      `SET LOCAL lock_timeout = '5s'`,
      `ALTER TABLE "Trainee" ADD "lineDisplayName" character varying(100)`,
    ]);
  });

  it("down：lock_timeout → 刪除欄位", async () => {
    expect(await run("down")).toEqual([
      `SET LOCAL lock_timeout = '5s'`,
      `ALTER TABLE "Trainee" DROP COLUMN "lineDisplayName"`,
    ]);
  });
});
