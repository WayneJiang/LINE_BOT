import { Logger } from "@nestjs/common";
import type { Principal } from "../auth/principal";
import { TraineeLineNameService } from "./trainee-line-name.service";

const SOCIAL = "U" + "a".repeat(32);
const trainee: Principal = { role: "trainee", traineeId: 9, name: "S" };

describe("TraineeLineNameService.refresh", () => {
  let queries: Array<{ sql: string; params?: unknown[] }>;
  let transaction: jest.Mock;
  let warn: jest.SpyInstance;
  let service: TraineeLineNameService;

  beforeEach(() => {
    queries = [];
    const manager = {
      query: jest.fn((sql: string, params?: unknown[]) => {
        queries.push({ sql, params });
        return Promise.resolve([]);
      }),
    };
    transaction = jest.fn((work: (m: unknown) => unknown) => work(manager));
    warn = jest
      .spyOn(Logger.prototype, "warn")
      .mockImplementation(() => undefined);
    service = new TraineeLineNameService({ transaction } as never);
  });
  afterEach(() => jest.restoreAllMocks());

  it.each<[string, Principal | undefined, unknown, unknown]>([
    ["coach", { role: "coach", coachId: 3 } as Principal, SOCIAL, "名稱"],
    ["founder", { role: "founder", coachId: 1 } as Principal, SOCIAL, "名稱"],
    ["pending", { role: "pending" }, SOCIAL, "名稱"],
    ["undefined principal", undefined, SOCIAL, "名稱"],
    [
      "traineeId 為 0",
      { role: "trainee", traineeId: 0 } as Principal,
      SOCIAL,
      "名稱",
    ],
    [
      "traineeId 為負數",
      { role: "trainee", traineeId: -1 } as Principal,
      SOCIAL,
      "名稱",
    ],
    [
      "traineeId 為小數",
      { role: "trainee", traineeId: 1.5 } as Principal,
      SOCIAL,
      "名稱",
    ],
    ["沒有 traineeId", { role: "trainee" } as Principal, SOCIAL, "名稱"],
    ["socialId 非字串", trainee, 123, "名稱"],
    ["socialId 空字串", trainee, "", "名稱"],
    ["名稱非字串", trainee, SOCIAL, undefined],
    ["名稱只含不可見字元", trainee, SOCIAL, " ​ㅤ "],
  ])("%s → 不開交易", async (_n, principal, socialId, name) => {
    await service.refresh(principal as Principal, socialId, name);
    expect(transaction).not.toHaveBeenCalled();
  });

  it("學員：交易內依序 SET LOCAL statement_timeout、lock_timeout 與 UPDATE，條件與參數正確", async () => {
    await service.refresh(trainee, SOCIAL, "  小明​ ");
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(queries).toHaveLength(3);
    expect(queries[0].sql).toBe(`SET LOCAL statement_timeout = '2s'`);
    expect(queries[1].sql).toBe(`SET LOCAL lock_timeout = '1s'`);
    const update = queries[2];
    expect(update.sql).toContain(`UPDATE "Trainee" SET "lineDisplayName"`);
    expect(update.sql).toContain(`"id" = $2`);
    expect(update.sql).toContain(`"socialId" = $3`);
    expect(update.sql).toContain(`"deletedDate" IS NULL`);
    expect(update.sql).toContain(`IS DISTINCT FROM $1::varchar`);
    expect(update.params).toEqual(["小明", 9, SOCIAL]);
  });

  it.each([
    ["driverError.code", { driverError: { code: "42703" } }, "42703"],
    ["code", { code: "55P03" }, "55P03"],
    ["沒有 code", new Error("secret-detail"), "unknown"],
    ["格式不符的 code", { code: "not-a-sqlstate" }, "unknown"],
  ])(
    "交易 reject（%s）→ 不拋出，log 只有事件名稱與錯誤碼",
    async (_n, error, code) => {
      transaction.mockRejectedValueOnce(error);
      await expect(
        service.refresh(trainee, SOCIAL, "小明"),
      ).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        `trainee_line_name_update_failed ${code}`,
      );
      const logged = JSON.stringify(warn.mock.calls);
      expect(logged).not.toContain("小明");
      expect(logged).not.toContain(SOCIAL);
      expect(logged).not.toContain("secret-detail");
    },
  );

  it("名稱超過 64 個 code point 時截斷後才寫入", async () => {
    await service.refresh(trainee, SOCIAL, "a".repeat(100));
    expect(queries[2].params).toEqual(["a".repeat(64), 9, SOCIAL]);
  });

  it("❤️ 不被截成 ❤；填充字元不佔名額", async () => {
    await service.refresh(
      trainee,
      SOCIAL,
      "\u3164".repeat(80) + "\u2764\uFE0F",
    );
    expect(queries[2].params).toEqual(["\u2764\uFE0F", 9, SOCIAL]);
  });

  it("traineeId 為字串 → 不開交易", async () => {
    await service.refresh(
      { role: "trainee", traineeId: "9" } as never,
      SOCIAL,
      "小明",
    );
    expect(transaction).not.toHaveBeenCalled();
  });

  it.each([NaN, Infinity, -Infinity])(
    "traineeId 為 %s → 提早返回",
    async (id) => {
      await service.refresh(
        { role: "trainee", traineeId: id } as never,
        SOCIAL,
        "小明",
      );
      expect(transaction).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["57014", { driverError: { code: "57014" } }],
    ["55P03", { code: "55P03" }],
  ])("query 拋出 %s → log 只有錯誤碼", async (code, error) => {
    transaction.mockRejectedValueOnce(error);
    await service.refresh(trainee, SOCIAL, "小明");
    expect(warn).toHaveBeenCalledWith(
      `trainee_line_name_update_failed ${code}`,
    );
  });

  it.each([null, undefined, "boom", 42])(
    "錯誤為 %j（不是物件）→ 記為 unknown，不拋出",
    async (error) => {
      transaction.mockRejectedValueOnce(error);
      await expect(
        service.refresh(trainee, SOCIAL, "小明"),
      ).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledWith(
        "trainee_line_name_update_failed unknown",
      );
    },
  );
});
