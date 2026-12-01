import { Logger } from "@nestjs/common";
import { CoachType } from "../enums/enum-constant";
import {
  PRINCIPAL_RESOLVE_SQL,
  PrincipalService,
  toMe,
} from "./principal.service";

const SOCIAL = "U" + "a".repeat(32);

type Row = {
  table: "coach" | "trainee" | "freelanceCoach";
  id: number;
  coachType: string | null;
  name: string | null;
  deleted: boolean;
};
const coach = (over: Partial<Row> = {}): Row => ({
  table: "coach",
  id: 3,
  coachType: CoachType.Team,
  name: "教練",
  deleted: false,
  ...over,
});
const trainee = (over: Partial<Row> = {}): Row => ({
  table: "trainee",
  id: 9,
  coachType: null,
  name: "學員",
  deleted: false,
  ...over,
});
const freelance = (over: Partial<Row> = {}): Row => ({
  table: "freelanceCoach",
  id: 4,
  coachType: null,
  name: "自由",
  deleted: false,
  ...over,
});

describe("PrincipalService（T2）", () => {
  let query: jest.Mock;
  let service: PrincipalService;
  let warn: jest.SpyInstance;

  beforeEach(() => {
    query = jest.fn().mockResolvedValue([]);
    service = new PrincipalService({ query } as never);
    warn = jest
      .spyOn(Logger.prototype, "warn")
      .mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  const rowsOf = (rows: Row[]) => query.mockResolvedValue(rows);

  describe("五種角色", () => {
    it("founder", async () => {
      rowsOf([coach({ coachType: CoachType.Founder, id: 1 })]);
      await expect(service.resolve(SOCIAL)).resolves.toEqual({
        kind: "ok",
        principal: {
          role: "founder",
          coachId: 1,
          coachType: CoachType.Founder,
          name: "教練",
        },
      });
    });

    it.each([CoachType.Partner, CoachType.Team])(
      "coach（%s）",
      async (type) => {
        rowsOf([coach({ coachType: type })]);
        const result = await service.resolve(SOCIAL);
        expect(result).toEqual({
          kind: "ok",
          principal: {
            role: "coach",
            coachId: 3,
            coachType: type,
            name: "教練",
          },
        });
      },
    );

    it("trainee", async () => {
      rowsOf([trainee()]);
      await expect(service.resolve(SOCIAL)).resolves.toEqual({
        kind: "ok",
        principal: { role: "trainee", traineeId: 9, name: "學員" },
      });
    });

    it("freelanceCoach（網頁沒有資料權限）", async () => {
      rowsOf([freelance()]);
      await expect(service.resolve(SOCIAL)).resolves.toEqual({
        kind: "ok",
        principal: { role: "freelanceCoach", name: "自由" },
      });
    });

    it("pending：沒有任何資料", async () => {
      rowsOf([]);
      await expect(service.resolve(SOCIAL)).resolves.toEqual({
        kind: "ok",
        principal: { role: "pending" },
      });
    });

    it("Coach 的 coachType 為 null（資料異常）時不輸出 coachType", async () => {
      rowsOf([coach({ coachType: null })]);
      const result = await service.resolve(SOCIAL);
      expect(result.kind === "ok" && result.principal).toEqual({
        role: "coach",
        coachId: 3,
        name: "教練",
      });
      expect(result.kind === "ok" && "coachType" in result.principal).toBe(
        false,
      );
    });

    it("pg 回傳字串 id 時轉成數字", async () => {
      rowsOf([trainee({ id: "9" as unknown as number })]);
      const result = await service.resolve(SOCIAL);
      expect(result.kind === "ok" && result.principal.traineeId).toBe(9);
    });
  });

  describe("預設 ID：只命中一筆 Trainee 時本人可以正常解析", () => {
    it("解析為 trainee，不被拒絕", async () => {
      // 預設 ID 的值不寫進測試；它符合 LINE userId 格式，與一般 ID 沒有差別
      rowsOf([trainee({ id: 77 })]);
      await expect(service.resolve("U" + "0".repeat(32))).resolves.toEqual({
        kind: "ok",
        principal: { role: "trainee", traineeId: 77, name: "學員" },
      });
      expect(warn).not.toHaveBeenCalled();
    });
  });

  describe("多筆命中一律 conflict，不自動選擇，並發出不含個資的告警", () => {
    it.each([
      ["Coach 與 Trainee 同時命中", [coach(), trainee()]],
      ["Coach 與 FreelanceCoach", [coach(), freelance()]],
      ["Trainee 與 FreelanceCoach", [trainee(), freelance()]],
      ["同一張表兩筆（Coach）", [coach({ id: 3 }), coach({ id: 4 })]],
      ["同一張表兩筆（Trainee）", [trainee({ id: 8 }), trainee({ id: 9 })]],
    ])("%s", async (_n, rows) => {
      rowsOf(rows);
      await expect(service.resolve(SOCIAL)).resolves.toEqual({
        kind: "conflict",
      });
      expect(warn).toHaveBeenCalledTimes(1);
      const message = (warn.mock.calls as string[][])[0][0];
      expect(message).toContain("principal:conflict");
      expect(message).not.toContain(SOCIAL);
      expect(message).not.toContain("教練");
      expect(message).not.toContain("學員");
      const body = JSON.parse(message.replace("principal:conflict ", "")) as {
        tables: string[];
        ids: number[];
      };
      expect(Object.keys(body).sort()).toEqual(["ids", "tables"]);
    });

    it("有效資料與軟刪除資料並存時，軟刪除不算多筆命中", async () => {
      rowsOf([trainee(), coach({ deleted: true })]);
      const result = await service.resolve(SOCIAL);
      expect(result.kind).toBe("ok");
      expect(warn).not.toHaveBeenCalled();
    });
  });

  describe("sub 檢查", () => {
    it.each(["", "U-test", "u" + "a".repeat(32), undefined, null, 5])(
      "%p → invalid，且不查 DB",
      async (sub) => {
        await expect(service.resolve(sub as never)).resolves.toEqual({
          kind: "invalid",
        });
        expect(query).not.toHaveBeenCalled();
      },
    );

    it("SQL 的每個子查詢都帶 socialId <> '' 條件，不會配對到未綁定的教練", () => {
      expect(PRINCIPAL_RESOLVE_SQL.match(/<> ''/g)).toHaveLength(5);
      expect(PRINCIPAL_RESOLVE_SQL.match(/"socialId" = \$1/g)).toHaveLength(5);
    });
  });

  describe("已停用", () => {
    it.each([
      ["軟刪除的 Coach", [coach({ deleted: true })]],
      ["軟刪除的 Trainee", [trainee({ deleted: true })]],
    ])("只有%s → disabled", async (_n, rows) => {
      rowsOf(rows);
      await expect(service.resolve(SOCIAL)).resolves.toEqual({
        kind: "disabled",
      });
    });

    it("只有軟刪除的 FreelanceCoach → pending（SQL 不查詢軟刪除的自由教練）", async () => {
      rowsOf([]);
      const result = await service.resolve(SOCIAL);
      expect(result).toEqual({ kind: "ok", principal: { role: "pending" } });
      // 自由教練只有一個「未刪除」的子查詢
      const freelanceSubqueries = PRINCIPAL_RESOLVE_SQL.match(
        /FROM "FreelanceCoach"/g,
      );
      expect(freelanceSubqueries).toHaveLength(1);
      expect(PRINCIPAL_RESOLVE_SQL).toMatch(
        /FROM "FreelanceCoach" f[\s\S]*?f\."deletedDate" IS NULL/,
      );
    });

    it("同時有有效紀錄與軟刪除紀錄時，以有效紀錄為準", async () => {
      rowsOf([coach({ id: 3 }), trainee({ deleted: true })]);
      const result = await service.resolve(SOCIAL);
      expect(result.kind === "ok" && result.principal.role).toBe("coach");
    });
  });

  describe("效能與查詢形狀", () => {
    it("一次解析只發出一次 DB 查詢，參數只有 socialId", async () => {
      rowsOf([trainee()]);
      await service.resolve(SOCIAL);
      expect(query).toHaveBeenCalledTimes(1);
      expect((query.mock.calls as unknown[][])[0][1]).toEqual([SOCIAL]);
    });

    it("5 個子查詢都用確定性排序與 LIMIT 2，並以 UNION ALL 合併", () => {
      expect(
        PRINCIPAL_RESOLVE_SQL.match(/ORDER BY \w\."id" ASC LIMIT 2/g),
      ).toHaveLength(5);
      expect(PRINCIPAL_RESOLVE_SQL.match(/UNION ALL/g)).toHaveLength(4);
      // 有效資料 3 個、軟刪除 2 個
      expect(
        PRINCIPAL_RESOLVE_SQL.match(/"deletedDate" IS NULL/g),
      ).toHaveLength(3);
      expect(
        PRINCIPAL_RESOLVE_SQL.match(/"deletedDate" IS NOT NULL/g),
      ).toHaveLength(2);
    });

    it("SQL 沒有字串拼接 socialId（只用 $1）", () => {
      expect(PRINCIPAL_RESOLVE_SQL).not.toContain("${");
      expect(PRINCIPAL_RESOLVE_SQL).toContain("$1");
    });
  });

  describe("toMe", () => {
    it("只含身分欄位，不含 socialId", () => {
      expect(
        toMe({
          role: "coach",
          coachId: 3,
          coachType: CoachType.Team,
          name: "N",
        }),
      ).toEqual({
        role: "coach",
        coachId: 3,
        coachType: CoachType.Team,
        name: "N",
      });
      expect(toMe({ role: "pending" })).toEqual({ role: "pending" });
      expect(
        JSON.stringify(toMe({ role: "trainee", traineeId: 1 })),
      ).not.toContain("socialId");
    });
  });
});
