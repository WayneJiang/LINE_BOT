/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment -- jest mock 的呼叫參數為 any */
import {
  ConflictException,
  GoneException,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from "@nestjs/common";
import { IsNull, Not } from "typeorm";
import { Coach } from "../entities/coach.entity";
import { FreelanceCoach } from "../entities/freelance-coach.entity";
import { Trainee } from "../entities/trainee.entity";
import { CoachType } from "../enums/enum-constant";
import { SOCIAL_ID_BIND_LOCK_NS } from "../utils/bind-lock";
import { INVITE_TOKEN_PATTERN, hashInviteToken } from "../utils/invite-token";
import {
  CoachInviteService,
  MSG_BIND_FREELANCE,
  MSG_BIND_OTHER_COACH,
  MSG_BIND_TRAINEE,
} from "./coach-invite.service";

const USER = "U" + "a".repeat(32);
const TOKEN = "T".repeat(43);
const dto = {
  code: "AUTHCODE-xyz",
  redirectUri: "https://x.test/cb",
  nonce: "n".repeat(43),
  inviteToken: TOKEN,
};

const team = (over: Record<string, unknown> = {}) => ({
  id: 5,
  name: "小明",
  coachType: CoachType.Team,
  socialId: "",
  ...over,
});

let logs: string[];

function build() {
  const qbSql: {
    select: unknown[][];
    addSelect: unknown[][];
    where: unknown[][];
  } = {
    select: [],
    addSelect: [],
    where: [],
  };
  const qb: Record<string, jest.Mock> = {};
  qb.select = jest.fn((...a: unknown[]) => (qbSql.select.push(a), qb));
  qb.addSelect = jest.fn((...a: unknown[]) => (qbSql.addSelect.push(a), qb));
  qb.where = jest.fn((...a: unknown[]) => (qbSql.where.push(a), qb));
  qb.orderBy = jest.fn(() => qb);
  qb.getRawMany = jest.fn().mockResolvedValue([]);

  const coachRepo = {
    createQueryBuilder: jest.fn(() => qb),
    findOne: jest.fn().mockResolvedValue(team({ id: 5 })),
    update: jest.fn().mockResolvedValue({ affected: 1 }),
    exists: jest.fn().mockResolvedValue(true),
  };

  // 交易 manager 的 repository（與注入的 repository 分開，用來驗證沒有串錯）
  const txCoachExists = jest
    .fn<Promise<boolean>, unknown[]>()
    .mockResolvedValue(false);
  const txTraineeExists = jest
    .fn<Promise<boolean>, unknown[]>()
    .mockResolvedValue(false);
  const txFreelanceExists = jest
    .fn<Promise<boolean>, unknown[]>()
    .mockResolvedValue(false);
  const order: string[] = [];
  const queries: Array<{ sql: string; params?: unknown[] }> = [];
  let queryImpl: (sql: string) => unknown = () => [
    [{ id: 5, name: "小明" }],
    1,
  ];
  const manager = {
    query: jest.fn((sql: string, params?: unknown[]) => {
      queries.push({ sql, params });
      if (sql.includes("set_config")) order.push("lock_timeout");
      else if (sql.includes("pg_advisory_xact_lock")) order.push("lock");
      else if (sql.includes('UPDATE "Coach"')) order.push("update");
      if (sql.includes("set_config") || sql.includes("pg_advisory")) {
        return Promise.resolve([]);
      }
      return Promise.resolve(queryImpl(sql));
    }),
    getRepository: jest.fn((entity: unknown) => {
      if (entity === Coach) {
        return {
          exists: jest.fn((...a: unknown[]) => {
            order.push("exists:Coach");
            return txCoachExists(...a);
          }),
        };
      }
      if (entity === Trainee) {
        return {
          exists: jest.fn((...a: unknown[]) => {
            order.push("exists:Trainee");
            return txTraineeExists(...a);
          }),
        };
      }
      if (entity === FreelanceCoach) {
        return {
          exists: jest.fn((...a: unknown[]) => {
            order.push("exists:Freelance");
            return txFreelanceExists(...a);
          }),
        };
      }
      throw new Error("unexpected entity");
    }),
  };
  const dataSource = {
    transaction: jest.fn((fn: (m: unknown) => Promise<unknown>) => fn(manager)),
  };
  const login = {
    exchange: jest
      .fn()
      .mockResolvedValue({ userId: USER, displayName: "Line 名稱" }),
  };
  const SESSION = { token: "v1.x.y", expiresAt: "2026-12-03T04:00:00.000Z" };
  const userSession = {
    readSecret: jest.fn().mockReturnValue("s".repeat(40)),
    sign: jest.fn().mockReturnValue(SESSION),
  };
  const principals = {
    resolve: jest.fn().mockResolvedValue({
      kind: "ok",
      principal: {
        role: "coach",
        coachId: 5,
        coachType: CoachType.Team,
        name: "小明",
      },
    }),
  };
  const service = new CoachInviteService(
    coachRepo as never,
    dataSource as never,
    login as never,
    userSession as never,
    principals as never,
  );
  return {
    service,
    coachRepo,
    qb,
    qbSql,
    dataSource,
    manager,
    login,
    userSession,
    principals,
    SESSION,
    queries,
    order,
    txCoachExists,
    txTraineeExists,
    txFreelanceExists,
    setQuery: (fn: (sql: string) => unknown) => {
      queryImpl = fn;
    },
  };
}

beforeEach(() => {
  logs = [];
  const sink = (message: unknown) => {
    logs.push(typeof message === "string" ? message : JSON.stringify(message));
  };
  jest.spyOn(Logger.prototype, "log").mockImplementation(sink);
  jest.spyOn(Logger.prototype, "warn").mockImplementation(sink);
  jest.spyOn(Logger.prototype, "error").mockImplementation(sink);
});
afterEach(() => jest.restoreAllMocks());

describe("CoachInviteService", () => {
  describe("C1 listInviteStatus", () => {
    it("在 DB 層投影布林值（不選取 inviteToken 原欄位），只排除軟刪除", async () => {
      const t = build();
      t.qb.getRawMany.mockResolvedValue([
        { id: "1", inviteActive: true },
        { id: 2, inviteActive: false },
        { id: 3, inviteActive: null },
      ]);
      const result = await t.service.listInviteStatus();
      expect(t.qbSql.addSelect[0][0]).toBe(
        `("coach"."inviteToken" IS NOT NULL)`,
      );
      // 投影的是 IS NOT NULL 的布林值，而不是 inviteToken 原欄位
      const selected = [...t.qbSql.select, ...t.qbSql.addSelect].map(
        (args) => args[0],
      );
      expect(selected).not.toContain(`"coach"."inviteToken"`);
      expect(selected).not.toContain("coach.inviteToken");
      expect(t.qbSql.where[0][0]).toBe(`"coach"."deletedDate" IS NULL`);
      expect(result).toEqual([
        { id: 1, inviteActive: true },
        { id: 2, inviteActive: false },
        { id: 3, inviteActive: false },
      ]);
      for (const row of result) {
        expect(Object.keys(row).sort()).toEqual(["id", "inviteActive"]);
        expect(typeof row.id).toBe("number");
        expect(typeof row.inviteActive).toBe("boolean");
      }
    });
  });

  describe("C2 generateInvite", () => {
    it.each([["找不到 / 已軟刪除", null]])("%s → 404", async (_n, row) => {
      const t = build();
      t.coachRepo.findOne.mockResolvedValue(row);
      await expect(t.service.generateInvite(5, 1)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(t.coachRepo.update).not.toHaveBeenCalled();
    });

    it("Founder → 409，不寫入", async () => {
      const t = build();
      t.coachRepo.findOne.mockResolvedValue(
        team({ coachType: CoachType.Founder }),
      );
      await expect(t.service.generateInvite(5, 1)).rejects.toBeInstanceOf(
        ConflictException,
      );
      expect(t.coachRepo.update).not.toHaveBeenCalled();
    });

    it("已綁定 → 409，不寫入", async () => {
      const t = build();
      t.coachRepo.findOne.mockResolvedValue(team({ socialId: USER }));
      await expect(t.service.generateInvite(5, 1)).rejects.toBeInstanceOf(
        ConflictException,
      );
      expect(t.coachRepo.update).not.toHaveBeenCalled();
    });

    it("成功：回傳 43 字元 base64url，寫入的是 hash 而不是明文，且條件式更新", async () => {
      const t = build();
      const result = await t.service.generateInvite(5, 1);
      expect(result.inviteToken).toMatch(INVITE_TOKEN_PATTERN);
      const [where, values] = t.coachRepo.update.mock.calls[0];
      expect(values).toEqual({
        inviteToken: hashInviteToken(result.inviteToken),
      });
      expect(JSON.stringify(values)).not.toContain(result.inviteToken);
      expect(where).toEqual({
        id: 5,
        socialId: "",
        deletedDate: IsNull(),
        coachType: Not(CoachType.Founder),
      });
    });

    it("條件式更新影響 0 列 → 409", async () => {
      const t = build();
      t.coachRepo.update.mockResolvedValue({ affected: 0 });
      await expect(t.service.generateInvite(5, 1)).rejects.toBeInstanceOf(
        ConflictException,
      );
    });

    it("再次產生會覆寫 hash（兩次的 hash 不同）", async () => {
      const t = build();
      const a = await t.service.generateInvite(5, 1);
      const b = await t.service.generateInvite(5, 1);
      expect(a.inviteToken).not.toBe(b.inviteToken);
      expect(t.coachRepo.update.mock.calls[0][1]).not.toEqual(
        t.coachRepo.update.mock.calls[1][1],
      );
    });

    it("log 含 admin 與 target，不含 token / hash", async () => {
      const t = build();
      const result = await t.service.generateInvite(5, 9);
      const logged = logs.join("\n");
      expect(logged).toContain("coach-invite:generate ok admin=9 target=5");
      expect(logged).not.toContain(result.inviteToken);
      expect(logged).not.toContain(hashInviteToken(result.inviteToken));
    });
  });

  describe("C3 previewInvite", () => {
    it("查詢條件：hash、未綁定、非 Founder（軟刪除由 repository 排除）", async () => {
      const t = build();
      await t.service.previewInvite(TOKEN);
      expect(t.coachRepo.findOne).toHaveBeenCalledWith({
        where: {
          inviteToken: hashInviteToken(TOKEN),
          socialId: "",
          coachType: Not(CoachType.Founder),
        },
      });
    });

    it("查不到 → 410", async () => {
      const t = build();
      t.coachRepo.findOne.mockResolvedValue(null);
      await expect(t.service.previewInvite(TOKEN)).rejects.toBeInstanceOf(
        GoneException,
      );
    });

    it("成功只回 { name }", async () => {
      const t = build();
      t.coachRepo.findOne.mockResolvedValue(team({ id: 5, name: "小明" }));
      await expect(t.service.previewInvite(TOKEN)).resolves.toEqual({
        name: "小明",
      });
    });
  });

  describe("C4 bind：user session（T4）", () => {
    it("成功時回應含 session 與 me（不含 socialId）", async () => {
      const t = build();
      const result = await t.service.bind(dto);
      expect(result).toEqual({
        coachId: 5,
        name: "小明",
        session: t.SESSION,
        me: {
          role: "coach",
          coachId: 5,
          coachType: CoachType.Team,
          name: "小明",
        },
      });
      expect(t.userSession.sign).toHaveBeenCalledWith(USER);
      expect(JSON.stringify(result)).not.toContain(USER);
    });

    it("secret 不合格 → 500，且不呼叫 LINE、不進交易、邀請未被消耗", async () => {
      const t = build();
      t.userSession.readSecret.mockReturnValue(null);
      await expect(t.service.bind(dto)).rejects.toBeInstanceOf(
        InternalServerErrorException,
      );
      expect(t.login.exchange).not.toHaveBeenCalled();
      expect(t.dataSource.transaction).not.toHaveBeenCalled();
      expect(t.queries).toHaveLength(0);
    });

    it("secret 檢查在預檢之前：secret 不合格時連邀請無效也回 500，且不查邀請", async () => {
      const t = build();
      t.userSession.readSecret.mockReturnValue(null);
      t.coachRepo.findOne.mockResolvedValue(null);
      await expect(t.service.bind(dto)).rejects.toBeInstanceOf(
        InternalServerErrorException,
      );
      expect(t.coachRepo.findOne).not.toHaveBeenCalled();
    });

    it.each([
      ["解析成其他角色", { role: "trainee", traineeId: 5 }],
      ["解析成其他 coachId", { role: "coach", coachId: 99 }],
      ["解析成 founder", { role: "founder", coachId: 5 }],
      ["解析成 pending", { role: "pending" }],
    ])("交易後 %s：綁定仍成功，但不簽發 session", async (_n, principal) => {
      const t = build();
      t.principals.resolve.mockResolvedValue({ kind: "ok", principal });
      const result = await t.service.bind(dto);
      expect(result).toEqual({ coachId: 5, name: "小明" });
      expect(t.userSession.sign).not.toHaveBeenCalled();
    });

    it("交易後 resolve 多筆命中：綁定仍成功，但省略 session 與 me", async () => {
      const t = build();
      t.principals.resolve.mockResolvedValue({ kind: "conflict" });
      const result = await t.service.bind(dto);
      expect(result).toEqual({ coachId: 5, name: "小明" });
      expect(result).not.toHaveProperty("session");
      expect(result).not.toHaveProperty("me");
      expect(t.userSession.sign).not.toHaveBeenCalled();
    });

    it("交易後 resolve 拋出錯誤：綁定仍成功（不變成 500）", async () => {
      const t = build();
      t.principals.resolve.mockRejectedValue(new Error("db down"));
      await expect(t.service.bind(dto)).resolves.toEqual({
        coachId: 5,
        name: "小明",
      });
      expect(logs.join("\n")).not.toContain("db down");
    });

    it("exchange 拋出 401 時不寫入任何綁定", async () => {
      const t = build();
      t.login.exchange.mockRejectedValue(new UnauthorizedException());
      await expect(t.service.bind(dto)).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
      expect(t.dataSource.transaction).not.toHaveBeenCalled();
      expect(t.queries).toHaveLength(0);
      expect(t.userSession.sign).not.toHaveBeenCalled();
    });

    it("決策 Q20：只有軟刪除 Coach 或 Trainee 的 socialId 可經有效邀請綁定並取得新身分", async () => {
      const t = build();
      // 互斥檢查（預設排除軟刪除）找不到有效紀錄
      t.txCoachExists.mockResolvedValue(false);
      t.txTraineeExists.mockResolvedValue(false);
      const result = await t.service.bind(dto);
      expect(result.session).toEqual(t.SESSION);
      expect(result.me?.role).toBe("coach");
      for (const call of [t.txCoachExists, t.txTraineeExists]) {
        const arg = call.mock.calls[0][0] as { withDeleted?: boolean };
        expect(arg.withDeleted).toBeUndefined();
      }
    });
  });

  describe("C4 bind", () => {
    it("預檢失敗 → 410，且 exchange 未被呼叫", async () => {
      const t = build();
      t.coachRepo.findOne.mockResolvedValue(null);
      await expect(t.service.bind(dto)).rejects.toBeInstanceOf(GoneException);
      expect(t.login.exchange).not.toHaveBeenCalled();
      expect(t.dataSource.transaction).not.toHaveBeenCalled();
    });

    it("exchange 的錯誤原樣傳出，不進交易", async () => {
      const t = build();
      const error = new ServiceUnavailableException("x");
      t.login.exchange.mockRejectedValue(error);
      await expect(t.service.bind(dto)).rejects.toBe(error);
      expect(t.dataSource.transaction).not.toHaveBeenCalled();
    });

    it("只傳 code / redirectUri / nonce 給 exchange（不含 inviteToken）", async () => {
      const t = build();
      await t.service.bind(dto);
      expect(t.login.exchange).toHaveBeenCalledWith({
        code: dto.code,
        redirectUri: dto.redirectUri,
        nonce: dto.nonce,
      });
    });

    it("順序：lock_timeout → 鎖 → 互斥檢查 → UPDATE，全部經由交易 manager", async () => {
      const t = build();
      await t.service.bind(dto);
      expect(t.order).toEqual([
        "lock_timeout",
        "lock",
        "exists:Coach",
        "exists:Trainee",
        "exists:Freelance",
        "update",
      ]);
      const lock = t.queries.find((q) =>
        q.sql.includes("pg_advisory_xact_lock"),
      );
      expect(lock?.params).toEqual([SOCIAL_ID_BIND_LOCK_NS, USER]);
      expect(lock?.sql).toContain("hashtext($2)");
      // 注入的 repository 在交易期間只有預檢的 findOne，沒有其他互斥檢查或寫入
      expect(t.coachRepo.findOne).toHaveBeenCalledTimes(1);
      expect(t.coachRepo.exists).not.toHaveBeenCalled();
      expect(t.coachRepo.update).not.toHaveBeenCalled();
    });

    it("另一位 Coach → 409，不 UPDATE", async () => {
      const t = build();
      t.txCoachExists.mockResolvedValue(true);
      const error: unknown = await t.service.bind(dto).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ConflictException);
      expect((error as ConflictException).message).toBe(MSG_BIND_OTHER_COACH);
      expect(t.order).not.toContain("update");
    });

    it("Trainee → 409（學員訊息），不 UPDATE", async () => {
      const t = build();
      t.txTraineeExists.mockResolvedValue(true);
      const error: unknown = await t.service.bind(dto).catch((e: unknown) => e);
      expect((error as ConflictException).message).toBe(MSG_BIND_TRAINEE);
      expect(t.order).not.toContain("update");
    });

    it("有效的自由教練 → 409（自由教練訊息），查詢排除軟刪除", async () => {
      const t = build();
      t.txFreelanceExists.mockResolvedValue(true);
      const error: unknown = await t.service.bind(dto).catch((e: unknown) => e);
      expect((error as ConflictException).message).toBe(MSG_BIND_FREELANCE);
      expect(t.order).not.toContain("update");
      const arg = t.txFreelanceExists.mock.calls[0][0] as {
        where: { socialId: string; deletedDate: { type: string } };
      };
      expect(arg.where.socialId).toBe(USER);
      expect(arg.where.deletedDate.type).toBe("isNull");
    });

    it("三種訊息各不相同", () => {
      expect(
        new Set([MSG_BIND_OTHER_COACH, MSG_BIND_TRAINEE, MSG_BIND_FREELANCE])
          .size,
      ).toBe(3);
    });

    it("已軟刪除的紀錄不算衝突（查詢為預設的 where，不含軟刪除資料）→ 可綁定", async () => {
      const t = build();
      await expect(t.service.bind(dto)).resolves.toMatchObject({
        coachId: 5,
        name: "小明",
      });
    });

    it("UPDATE 影響 0 列 → 410", async () => {
      const t = build();
      t.setQuery(() => [[], 0]);
      await expect(t.service.bind(dto)).rejects.toBeInstanceOf(GoneException);
    });

    it("UPDATE SQL：清除 inviteToken、排除 Founder、RETURNING id, name；參數含 hash", async () => {
      const t = build();
      await t.service.bind(dto);
      const update = t.queries.find((q) => q.sql.includes('UPDATE "Coach"'));
      expect(update?.sql).toContain('"inviteToken" = NULL');
      expect(update?.sql).toContain(`"coachType" <> 'Founder'`);
      expect(update?.sql).toContain(`"socialId" = ''`);
      expect(update?.sql).toContain('"deletedDate" IS NULL');
      expect(update?.sql).toContain('RETURNING "id", "name"');
      expect(update?.params?.[0]).toBe(USER);
      expect(update?.params?.[1]).toBe(5);
      expect(update?.params?.[2]).toBe(hashInviteToken(TOKEN));
      expect(update?.params?.[3]).toBeInstanceOf(Date);
    });

    it("coachId / name 取自 RETURNING，而不是預檢讀到的值", async () => {
      const t = build();
      t.coachRepo.findOne.mockResolvedValue(team({ id: 5, name: "舊名" }));
      t.setQuery(() => [[{ id: 5, name: "新名" }], 1]);
      await expect(t.service.bind(dto)).resolves.toMatchObject({
        coachId: 5,
        name: "新名",
      });
    });

    it("55P03 → 503", async () => {
      const t = build();
      t.dataSource.transaction.mockRejectedValueOnce(
        Object.assign(new Error("lock"), { code: "55P03" }),
      );
      await expect(t.service.bind(dto)).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
    });

    it("23505 + UQ_Coach_socialId_active → 409", async () => {
      const t = build();
      t.dataSource.transaction.mockRejectedValueOnce(
        Object.assign(new Error("dup"), {
          code: "23505",
          constraint: "UQ_Coach_socialId_active",
        }),
      );
      await expect(t.service.bind(dto)).rejects.toBeInstanceOf(
        ConflictException,
      );
    });

    it("23505 + 其他 constraint → 500 固定訊息", async () => {
      const t = build();
      t.dataSource.transaction.mockRejectedValueOnce(
        Object.assign(new Error("secret-detail"), {
          code: "23505",
          constraint: "UQ_Coach_inviteToken",
        }),
      );
      await expect(t.service.bind(dto)).rejects.toBeInstanceOf(
        InternalServerErrorException,
      );
      expect(logs.join("\n")).not.toContain("secret-detail");
    });

    it("其他 DB 錯誤 → 500 固定訊息，log 只含代碼", async () => {
      const t = build();
      t.dataSource.transaction.mockRejectedValueOnce(
        Object.assign(new Error("secret-detail"), { code: "XX000" }),
      );
      const error: unknown = await t.service.bind(dto).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(InternalServerErrorException);
      expect(logs.join("\n")).toContain("XX000");
      expect(logs.join("\n")).not.toContain("secret-detail");
    });

    it("log 不含 userId / token / hash / 授權碼 / displayName", async () => {
      const t = build();
      await t.service.bind(dto);
      const logged = logs.join("\n");
      expect(logged).toContain("coach-invite:bind ok target=5");
      for (const secret of [
        USER,
        TOKEN,
        hashInviteToken(TOKEN),
        dto.code,
        "Line 名稱",
      ]) {
        expect(logged).not.toContain(secret);
      }
    });
  });
});
