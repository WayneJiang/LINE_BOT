/* eslint-disable @typescript-eslint/no-unsafe-assignment -- expect.anything() 為 any */
import {
  BadRequestException,
  ConflictException,
  GoneException,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from "@nestjs/common";
import { AUTH_POLICY_KEY } from "../auth/auth-policy.decorator";
import { GUARDS_METADATA, HEADERS_METADATA } from "@nestjs/common/constants";
import { plainToInstance } from "class-transformer";
import { validate } from "class-validator";
import { createHash } from "crypto";
import {
  BindFreelanceCoachDto,
  CreateFreelanceCoachDto,
  FreelanceIdParamDto,
  InvitePreviewDto,
  RentalsQueryDto,
  UpdateFreelanceCoachDto,
} from "../dto/freelance-coach.dto";
import { FreelanceCoachController } from "../controllers/freelance-coach.controller";
import { VenueRentalStatus } from "../enums/enum-constant";
import { AdminGuard } from "../guards/admin.guard";
import { SOCIAL_ID_BIND_LOCK_NS } from "../utils/bind-lock";
import { FREELANCE_RENTAL_LOCK_NS } from "../utils/overlap";
import { NOTE_PREFIX } from "../utils/sanitize-text";
import {
  CHECKIN_DEADLINE_SQL,
  deriveRentalStatus,
} from "../utils/rental-status";
import {
  CHECKIN_WINDOW_MINUTES,
  LATE_CREATE_GRACE_MINUTES,
  checkInDeadline,
} from "../utils/rental-time";
import {
  FreelanceCoachService,
  MSG_BIND_COACH,
  MSG_BIND_OTHER,
  MSG_BIND_TRAINEE,
  affectedCount,
  generateInviteToken,
  hashInviteToken,
} from "./freelance-coach.service";

const USER = `U${"a".repeat(32)}`;
const NOW = new Date("2026-11-26T04:00:00.000Z");

const VIEW_KEYS = [
  "bound",
  "conflictWith",
  "createdDate",
  "id",
  "inviteActive",
  "name",
  "note",
].sort();

interface Row {
  id: number;
  name: string;
  note: string;
  socialId: string | null;
  inviteToken: string | null;
  createdDate: Date;
}

const baseRow = (over: Partial<Row> = {}): Row => ({
  id: 1,
  name: "小明",
  note: "",
  socialId: null,
  inviteToken: "h".repeat(64),
  createdDate: new Date("2020-01-01T00:00:00.000Z"),
  ...over,
});

function build() {
  const qbCalls: { where: unknown[][]; andWhere: unknown[][] } = {
    where: [],
    andWhere: [],
  };
  let oneResult: Row | null = baseRow();
  let manyResult: Row[] = [];
  const qb: Record<string, jest.Mock> = {};
  for (const name of ["addSelect", "orderBy", "addOrderBy"]) {
    qb[name] = jest.fn().mockReturnValue(qb);
  }
  qb.where = jest.fn((...args: unknown[]) => {
    qbCalls.where.push(args);
    return qb;
  });
  qb.andWhere = jest.fn((...args: unknown[]) => {
    qbCalls.andWhere.push(args);
    return qb;
  });
  qb.getOne = jest.fn(() => Promise.resolve(oneResult));
  qb.getMany = jest.fn(() => Promise.resolve(manyResult));

  const coachRepo = {
    createQueryBuilder: jest.fn().mockReturnValue(qb),
    create: jest.fn((v: unknown) => v),
    save: jest.fn((v: Record<string, unknown>) =>
      Promise.resolve({ ...v, id: 1 }),
    ),
    update: jest.fn().mockResolvedValue({ affected: 1 }),
    // where.id：link 之後確認教練仍有效（預設有效）；where.socialId：是否已被其他自由教練綁定（預設沒有）
    exists: jest.fn((arg?: { where?: { id?: number } }) =>
      Promise.resolve(arg?.where?.id !== undefined),
    ),
  };

  const rentalQb: Record<string, jest.Mock> = {};
  for (const name of ["where", "andWhere", "orderBy", "addOrderBy"]) {
    rentalQb[name] = jest.fn().mockReturnValue(rentalQb);
  }
  rentalQb.getMany = jest.fn().mockResolvedValue([]);
  const rentalRepo = {
    createQueryBuilder: jest.fn().mockReturnValue(rentalQb),
  };

  const baseCoachRepo = {
    exists: jest.fn().mockResolvedValue(false),
    find: jest.fn().mockResolvedValue([]),
  };
  const traineeRepo = {
    exists: jest.fn().mockResolvedValue(false),
    find: jest.fn().mockResolvedValue([]),
  };

  // 交易內重查其他有效自由教練用的 repository（預設沒有）
  const txFreelanceRepo = { exists: jest.fn().mockResolvedValue(false) };
  const queries: { sql: string; params?: unknown[] }[] = [];
  let queryImpl: (sql: string) => unknown = (sql) =>
    sql.includes('RETURNING old."id", old."socialId"')
      ? [[{ id: 1, socialId: oneResult?.socialId ?? null }], 1]
      : [[{ id: 1 }], 1];
  const manager = {
    query: jest.fn((sql: string, params?: unknown[]) => {
      queries.push({ sql, params });
      if (sql.includes("set_config") || sql.includes("pg_advisory")) {
        return Promise.resolve([]);
      }
      return Promise.resolve(queryImpl(sql));
    }),
    // 交易內的互斥檢查必須經由 manager（與鎖在同一個連線上）
    getRepository: jest.fn((entity: { name: string }) => {
      if (entity.name === "Coach") return baseCoachRepo;
      if (entity.name === "FreelanceCoach") return txFreelanceRepo;
      return traineeRepo;
    }),
  };
  const dataSource = {
    transaction: jest.fn((fn: (m: unknown) => Promise<unknown>) => fn(manager)),
  };
  const richMenu = {
    link: jest.fn().mockResolvedValue("ok"),
    unlink: jest.fn().mockResolvedValue("ok"),
  };
  const login = {
    exchange: jest
      .fn()
      .mockResolvedValue({ userId: USER, displayName: "Line 名稱" }),
  };

  const service = new FreelanceCoachService(
    coachRepo as never,
    rentalRepo as never,
    baseCoachRepo as never,
    traineeRepo as never,
    dataSource as never,
    richMenu as never,
    login as never,
  );

  return {
    service,
    coachRepo,
    qbCalls,
    rentalRepo,
    rentalQb,
    baseCoachRepo,
    traineeRepo,
    manager,
    txFreelanceRepo,
    queries,
    dataSource,
    richMenu,
    login,
    setOne: (row: Row | null) => {
      oneResult = row;
    },
    setMany: (rows: Row[]) => {
      manyResult = rows;
    },
    setQuery: (fn: (sql: string) => unknown) => {
      queryImpl = fn;
    },
  };
}

describe("FreelanceCoachService", () => {
  let logs: string[];

  beforeEach(() => {
    jest.useFakeTimers({
      now: NOW.getTime(),
      doNotFake: ["nextTick", "setImmediate"],
    });
    logs = [];
    for (const level of ["log", "warn", "error"] as const) {
      jest
        .spyOn(Logger.prototype, level)
        .mockImplementation((...args: unknown[]) => {
          logs.push(args.map(String).join(" "));
        });
    }
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  describe("邀請 token", () => {
    it("32 bytes 亂數、43 字元 base64url，每次不同；DB 只存 SHA-256", () => {
      const a = generateInviteToken();
      expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(generateInviteToken()).not.toBe(a);
      expect(hashInviteToken(a)).toBe(
        createHash("sha256").update(a).digest("hex"),
      );
      expect(hashInviteToken(a)).toHaveLength(64);
    });
  });

  describe("A2 建立", () => {
    it("回傳 43 字元 token，只存雜湊；回應只有允許的欄位", async () => {
      const t = build();
      const result = await t.service.create({ name: "小明", note: "" });
      expect(result.inviteToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
      const saved = (t.coachRepo.create.mock.calls as unknown[][])[0][0] as {
        inviteToken: string;
      };
      expect(saved.inviteToken).toBe(hashInviteToken(result.inviteToken));
      expect(JSON.stringify(t.coachRepo.create.mock.calls)).not.toContain(
        result.inviteToken,
      );
      expect(Object.keys(result.coach).sort()).toEqual(VIEW_KEYS);
      expect(result.coach.inviteActive).toBe(true);
      expect(result.coach.bound).toBe(false);
    });

    it("允許同名（不檢查名稱重複）", async () => {
      const t = build();
      await expect(
        t.service.create({ name: "同名", note: "" }),
      ).resolves.toBeDefined();
      await expect(
        t.service.create({ name: "同名", note: "" }),
      ).resolves.toBeDefined();
      expect(t.coachRepo.exists).not.toHaveBeenCalled();
    });
  });

  describe("A5 重新產生", () => {
    it("舊 token 失效：hash 被覆寫為新值", async () => {
      const t = build();
      const result = await t.service.regenerateInvite(1);
      expect(t.coachRepo.update).toHaveBeenCalledWith(
        { id: 1, socialId: expect.anything(), deletedDate: expect.anything() },
        { inviteToken: hashInviteToken(result.inviteToken) },
      );
      expect(hashInviteToken(result.inviteToken)).not.toBe("h".repeat(64));
    });

    it("已綁定時回 409；不存在回 404", async () => {
      const t = build();
      t.setOne(baseRow({ socialId: USER }));
      await expect(t.service.regenerateInvite(1)).rejects.toBeInstanceOf(
        ConflictException,
      );
      t.setOne(null);
      await expect(t.service.regenerateInvite(1)).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });
  });

  describe("沒有期限", () => {
    it("很久以前建立的 token 仍可預覽，且查詢條件中沒有到期時間", async () => {
      const t = build();
      t.setOne(baseRow({ createdDate: new Date("2000-01-01T00:00:00.000Z") }));
      await expect(t.service.previewInvite("A".repeat(43))).resolves.toEqual({
        name: "小明",
      });
      const conditions = JSON.stringify([
        ...t.qbCalls.where,
        ...t.qbCalls.andWhere,
      ]);
      expect(conditions).toContain("inviteToken");
      expect(conditions).toContain("socialId IS NULL");
      expect(conditions).not.toMatch(/expire|createdDate|now|NOW/i);
    });

    it("已使用 / 已重新產生 / 已刪除（查不到）→ 410", async () => {
      const t = build();
      t.setOne(null);
      await expect(
        t.service.previewInvite("A".repeat(43)),
      ).rejects.toBeInstanceOf(GoneException);
    });
  });

  describe("A9 綁定", () => {
    const dto = {
      code: "c",
      redirectUri: "https://x.test/cb",
      nonce: "n".repeat(43),
      inviteToken: "A".repeat(43),
    };

    it.each(["已使用", "已重新產生", "已刪除"])(
      "%s → 410，且不呼叫 exchange",
      async () => {
        const t = build();
        t.setOne(null);
        await expect(t.service.bind(dto)).rejects.toBeInstanceOf(GoneException);
        expect(t.login.exchange).not.toHaveBeenCalled();
      },
    );

    it("Coach → 409（教練訊息）；不寫入、不 link", async () => {
      const t = build();
      t.baseCoachRepo.exists.mockResolvedValue(true);
      await expect(t.service.bind(dto)).rejects.toThrow(MSG_BIND_COACH);
      expect(t.dataSource.transaction).not.toHaveBeenCalled();
      expect(t.richMenu.link).not.toHaveBeenCalled();
    });

    it("交易內先取得 7302 socialId 鎖，再以交易 manager 重新檢查 Coach / Trainee，最後才 UPDATE", async () => {
      const t = build();
      await t.service.bind(dto);
      const order = t.queries.map((q) => q.sql);
      const lockIdx = order.findIndex((q) => q.includes("hashtext"));
      const updateIdx = order.findIndex((q) =>
        q.includes('UPDATE "FreelanceCoach"'),
      );
      expect(lockIdx).toBeGreaterThan(-1);
      expect(updateIdx).toBeGreaterThan(lockIdx);
      expect(t.queries[lockIdx].params).toEqual([SOCIAL_ID_BIND_LOCK_NS, USER]);
      expect(t.manager.getRepository).toHaveBeenCalledTimes(3);
    });

    it("鎖內發現已是 Coach（預檢之後才綁定）→ 409，不 UPDATE、不 link", async () => {
      const t = build();
      t.baseCoachRepo.exists
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(true);
      await expect(t.service.bind(dto)).rejects.toThrow(MSG_BIND_COACH);
      expect(
        t.queries.some((q) => q.sql.includes('UPDATE "FreelanceCoach"')),
      ).toBe(false);
      expect(t.richMenu.link).not.toHaveBeenCalled();
    });

    it("鎖內發現已是 Trainee → 409，不 UPDATE", async () => {
      const t = build();
      t.traineeRepo.exists
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(true);
      await expect(t.service.bind(dto)).rejects.toThrow(MSG_BIND_TRAINEE);
      expect(
        t.queries.some((q) => q.sql.includes('UPDATE "FreelanceCoach"')),
      ).toBe(false);
    });

    it("Trainee → 409（學員訊息）", async () => {
      const t = build();
      t.traineeRepo.exists.mockResolvedValue(true);
      await expect(t.service.bind(dto)).rejects.toThrow(MSG_BIND_TRAINEE);
      expect(MSG_BIND_TRAINEE).not.toBe(MSG_BIND_COACH);
    });

    it("已軟刪除的 Coach / Trainee 不算衝突（查詢不含軟刪除資料）→ 可以綁定", async () => {
      const t = build();
      await expect(t.service.bind(dto)).resolves.toEqual({
        name: "小明",
        richMenuLinked: true,
      });
      expect(t.baseCoachRepo.exists).toHaveBeenCalledWith({
        where: { socialId: USER },
      });
    });

    it("已是其他自由教練 → 409", async () => {
      const t = build();
      t.coachRepo.exists.mockResolvedValue(true);
      await expect(t.service.bind(dto)).rejects.toThrow(MSG_BIND_OTHER);
    });

    it("條件式 UPDATE 影響 0 列 → 410", async () => {
      const t = build();
      t.setQuery(() => [[], 0]);
      await expect(t.service.bind(dto)).rejects.toBeInstanceOf(GoneException);
      expect(t.richMenu.link).not.toHaveBeenCalled();
    });

    it("23505 + UQ_FreelanceCoach_socialId_active → 409", async () => {
      const t = build();
      t.dataSource.transaction.mockRejectedValueOnce(
        Object.assign(new Error("dup"), {
          code: "23505",
          constraint: "UQ_FreelanceCoach_socialId_active",
        }),
      );
      await expect(t.service.bind(dto)).rejects.toThrow(MSG_BIND_OTHER);
    });

    it("23505 + 其他 constraint 或沒有 constraint → 500，不回 409", async () => {
      for (const constraint of ["UQ_FreelanceCoach_inviteToken", undefined]) {
        const t = build();
        t.dataSource.transaction.mockRejectedValueOnce(
          Object.assign(new Error("dup"), { code: "23505", constraint }),
        );
        await expect(t.service.bind(dto)).rejects.toBeInstanceOf(
          InternalServerErrorException,
        );
      }
    });

    it("鎖內以交易 manager 重查其他有效自由教練（排除目標本身、排除軟刪除）→ 409，不 UPDATE", async () => {
      const t = build();
      t.txFreelanceRepo.exists.mockResolvedValue(true);
      await expect(t.service.bind(dto)).rejects.toThrow(MSG_BIND_OTHER);
      const arg = (
        t.txFreelanceRepo.exists.mock.calls as unknown[][]
      )[0][0] as {
        where: { socialId: string; deletedDate: { type: string }; id: unknown };
      };
      expect(arg.where.socialId).toBe(USER);
      expect(arg.where.deletedDate.type).toBe("isNull");
      expect((arg.where.id as { type: string }).type).toBe("not");
      expect(
        t.queries.some((q) => q.sql.includes('UPDATE "FreelanceCoach"')),
      ).toBe(false);
    });

    it("exchange 失敗時錯誤原樣傳出", async () => {
      const t = build();
      const error = new GoneException("x");
      t.login.exchange.mockRejectedValue(error);
      await expect(t.service.bind(dto)).rejects.toBe(error);
      expect(t.dataSource.transaction).not.toHaveBeenCalled();
    });

    it("exchange 拋出 401（T16 的 claims 不符）時不寫入任何綁定", async () => {
      const t = build();
      t.login.exchange.mockRejectedValue(new UnauthorizedException());
      await expect(t.service.bind(dto)).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
      expect(t.dataSource.transaction).not.toHaveBeenCalled();
      expect(t.richMenu.link).not.toHaveBeenCalled();
      expect(
        t.queries.some((q) => q.sql.includes('UPDATE "FreelanceCoach"')),
      ).toBe(false);
    });

    it("link 失敗仍回 200，只記固定 log、不寫 DB、不 unlink", async () => {
      const t = build();
      t.richMenu.link.mockResolvedValue("failed");
      await expect(t.service.bind(dto)).resolves.toEqual({
        name: "小明",
        richMenuLinked: false,
      });
      expect(t.coachRepo.update).not.toHaveBeenCalled();
      expect(t.richMenu.unlink).not.toHaveBeenCalled();
      expect(logs.join("\n")).not.toContain(USER);
    });

    it("成功只 link 一次，不寫 DB", async () => {
      const t = build();
      await expect(t.service.bind(dto)).resolves.toEqual({
        name: "小明",
        richMenuLinked: true,
      });
      expect(t.richMenu.link).toHaveBeenCalledTimes(1);
      expect(t.coachRepo.update).not.toHaveBeenCalled();
    });

    it("link 之後發現教練已被刪除：只 unlink 一次（allowTraineeConflict），失敗也只記 log", async () => {
      const t = build();
      // 預設 exists 對 where.id 回傳 true；這裡讓教練在 link 之後變成已刪除
      t.coachRepo.exists.mockResolvedValue(false);
      t.richMenu.unlink.mockResolvedValue("failed");
      await t.service.bind(dto);
      expect(t.richMenu.unlink).toHaveBeenCalledTimes(1);
      expect(t.richMenu.unlink).toHaveBeenCalledWith(USER, {
        allowTraineeConflict: true,
      });
      expect(t.coachRepo.update).not.toHaveBeenCalled();
      expect(logs.join("\n")).not.toContain(USER);
    });

    it("note：寫入 buildBindNote 的結果；socialId 與 hash 清除交給同一個 UPDATE", async () => {
      const t = build();
      await t.service.bind(dto);
      const update = t.queries.find((q) =>
        q.sql.includes('UPDATE "FreelanceCoach"'),
      );
      expect(update?.params?.[0]).toBe(USER);
      expect(update?.params?.[1]).toBe(`${NOTE_PREFIX}Line 名稱`);
      expect(update?.params?.[3]).toBe(hashInviteToken(dto.inviteToken));
      expect(update?.params?.[4]).toEqual(NOW);
      expect(update?.sql).toContain('"inviteToken" = NULL');
      expect(update?.sql).toContain('"socialId" IS NULL');
      expect(update?.sql).toContain('"deletedDate" IS NULL');
      // 沒有到期條件
      expect(update?.sql).not.toMatch(/expire/i);
    });

    it("名稱為空時以 COALESCE 保留原值（參數為 null）", async () => {
      const t = build();
      t.login.exchange.mockResolvedValue({ userId: USER, displayName: "​" });
      await t.service.bind(dto);
      const update = t.queries.find((q) =>
        q.sql.includes('UPDATE "FreelanceCoach"'),
      );
      expect(update?.sql).toContain('COALESCE($2, "note")');
      expect(update?.params?.[1]).toBeNull();
    });

    it("名稱過長時仍成功，note 長度 <= 200", async () => {
      const t = build();
      t.login.exchange.mockResolvedValue({
        userId: USER,
        displayName: "字".repeat(500),
      });
      await expect(t.service.bind(dto)).resolves.toBeDefined();
      const update = t.queries.find((q) =>
        q.sql.includes('UPDATE "FreelanceCoach"'),
      );
      expect(
        Array.from(update?.params?.[1] as string).length,
      ).toBeLessThanOrEqual(200);
    });

    it("重新綁定時，清除已軟刪除的舊紀錄的 socialId（同一個 transaction）", async () => {
      const t = build();
      await t.service.bind(dto);
      const cleanup = t.queries.find((q) =>
        q.sql.includes('"deletedDate" IS NOT NULL'),
      );
      expect(cleanup?.sql).toContain('"socialId" = NULL');
      expect(cleanup?.sql).not.toContain("richMenu");
      expect(cleanup?.params?.[0]).toBe(USER);
      expect(t.dataSource.transaction).toHaveBeenCalledTimes(1);
    });

    it("log 中沒有 token、授權碼或 socialId", async () => {
      const t = build();
      const withCode = { ...dto, code: "AUTHCODE-xyz" };
      await t.service.bind(withCode);
      const logged = logs.join("\n");
      expect(logged).not.toContain(dto.inviteToken);
      expect(logged).not.toContain(withCode.code);
      expect(logged).not.toContain(USER);
    });

    it("未預期的例外 → 500 固定訊息，log 只含代碼", async () => {
      const t = build();
      t.dataSource.transaction.mockRejectedValueOnce(
        Object.assign(new Error("secret-detail"), { code: "XX000" }),
      );
      await expect(t.service.bind(dto)).rejects.toBeInstanceOf(
        InternalServerErrorException,
      );
      expect(logs.join("\n")).not.toContain("secret-detail");
    });
  });

  describe("A4 刪除", () => {
    it("先取得教練鎖，再軟刪除並清除 token 與 note", async () => {
      const t = build();
      t.setOne(baseRow({ socialId: null }));
      const result = await t.service.remove(1);
      const sqls = t.queries.map((q) => q.sql);
      expect(sqls[0]).toContain("lock_timeout");
      expect(sqls[1]).toContain("pg_advisory_xact_lock");
      expect(t.queries[1].params).toEqual([FREELANCE_RENTAL_LOCK_NS, 1]);
      const del = t.queries.find((q) =>
        q.sql.includes('UPDATE "FreelanceCoach"'),
      );
      expect(del?.sql).toContain(`"note" = ''`);
      expect(del?.sql).toContain('"inviteToken" = NULL');
      expect(result).toEqual({
        deleted: true,
        richMenuUnlinked: null,
        cancelledReservations: 1,
      });
      expect(t.richMenu.unlink).not.toHaveBeenCalled();
    });

    it("軟刪除所有尚未變成未到的 Reserved，並回報取消筆數", async () => {
      const t = build();
      t.setQuery((sql) =>
        sql.includes('UPDATE "VenueRental"') ? [[], 3] : [[{ id: 1 }], 1],
      );
      const result = await t.service.remove(1);
      expect(result.cancelledReservations).toBe(3);
      const cancel = t.queries.find((q) =>
        q.sql.includes('UPDATE "VenueRental"'),
      );
      expect(cancel?.sql).toContain(`"status" = 'Reserved'`);
      expect(cancel?.sql).toContain(`${CHECKIN_DEADLINE_SQL} >= $2::timestamp`);
      expect(cancel?.sql).toContain(
        `"startAt" >= $2::timestamp - make_interval(mins => ${CHECKIN_WINDOW_MINUTES + LATE_CREATE_GRACE_MINUTES})`,
      );
      expect(cancel?.sql).not.toContain("INTERVAL '15 minutes'");
      expect(cancel?.sql).not.toContain("CheckedIn");
      expect(cancel?.params).toEqual([1, NOW]);
    });

    it.each([
      ["start−20m", -20 * 60_000, true],
      ["start−10m（簽到時間窗內）", -10 * 60_000, true],
      ["start+15m 整", 15 * 60_000, true],
      ["start+15m+1ms（已是未到）", 15 * 60_000 + 1, false],
      ["start+1 小時（已是未到）", 60 * 60_000, false],
    ])("A4 取消邊界與 NO_SHOW 互補：now = %s", (_n, offset, cancelled) => {
      const start = new Date("2026-11-26T06:00:00.000Z");
      const now = new Date(start.getTime() + offset);
      // 與 remove() 的 SQL 條件相同：startAt + 15 分 >= now
      const cancelledBySql = start.getTime() + 15 * 60_000 >= now.getTime();
      expect(cancelledBySql).toBe(cancelled);
      const display = deriveRentalStatus(
        {
          status: VenueRentalStatus.Reserved,
          startAt: start,
          createdDate: null,
        },
        now,
      );
      // 取消的條件恰好是「尚未變成未到」，沒有缺口也不重疊
      expect(cancelledBySql).toBe(display !== "NoShow");
    });

    it.each([
      [
        "14:14:58 建立，14:19:58.000",
        14 * 60_000 + 58_000,
        19 * 60_000 + 58_000,
        true,
      ],
      [
        "14:14:58 建立，14:19:58.001",
        14 * 60_000 + 58_000,
        19 * 60_000 + 58_001,
        false,
      ],
      ["窗外建立，14:15:00.000", -60 * 60_000, 15 * 60_000, true],
      ["窗外建立，14:15:00.001", -60 * 60_000, 15 * 60_000 + 1, false],
    ])(
      "寬限：簽到截止 >= now 才取消，與 deriveRentalStatus 互補：%s",
      (_n, createdOffset, nowOffset, cancelled) => {
        const start = new Date("2026-11-26T06:00:00.000Z");
        const createdDate = new Date(start.getTime() + createdOffset);
        const now = new Date(start.getTime() + nowOffset);
        const cancelledBySql =
          checkInDeadline(start, createdDate).getTime() >= now.getTime();
        expect(cancelledBySql).toBe(cancelled);
        const display = deriveRentalStatus(
          { status: VenueRentalStatus.Reserved, startAt: start, createdDate },
          now,
        );
        expect(cancelledBySql).toBe(display !== "NoShow");
      },
    );

    it("CheckedIn 不會被取消（SQL 只處理 status = Reserved）", async () => {
      const t = build();
      await t.service.remove(1);
      const cancel = t.queries.find((q) =>
        q.sql.includes('UPDATE "VenueRental"'),
      );
      expect(cancel?.sql).toContain(`"status" = 'Reserved'`);
    });

    it("已被刪除（0 列）→ 404", async () => {
      const t = build();
      t.setQuery(() => [[], 0]);
      await expect(t.service.remove(1)).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it("拿不到鎖（55P03）→ 503，不更新選單", async () => {
      const t = build();
      t.setOne(baseRow({ socialId: USER }));
      t.dataSource.transaction.mockRejectedValueOnce(
        Object.assign(new Error("lock"), { code: "55P03" }),
      );
      await expect(t.service.remove(1)).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
      expect(t.richMenu.unlink).not.toHaveBeenCalled();
    });

    describe("Q31：commit 之後的 unlink", () => {
      it("呼叫 unlink 時帶 allowTraineeConflict: true", async () => {
        const t = build();
        t.setOne(baseRow({ socialId: USER }));
        await t.service.remove(1);
        expect(t.richMenu.unlink).toHaveBeenCalledWith(USER, {
          allowTraineeConflict: true,
        });
      });

      it("Trainee 衝突：unlink 成功 → 階段二不寫 DB", async () => {
        const t = build();
        t.setOne(baseRow({ socialId: USER }));
        t.richMenu.unlink.mockResolvedValue("ok");
        const result = await t.service.remove(1);
        expect(result.richMenuUnlinked).toBe(true);
        expect(t.coachRepo.update).not.toHaveBeenCalled();
      });

      it("Trainee 衝突：unlink 失敗 → 階段二不寫 DB、不保留標記", async () => {
        const t = build();
        t.setOne(baseRow({ socialId: USER }));
        t.richMenu.unlink.mockResolvedValue("failed");
        const result = await t.service.remove(1);
        expect(result.richMenuUnlinked).toBe(false);
        expect(t.coachRepo.update).not.toHaveBeenCalled();
        expect(t.richMenu.unlink).toHaveBeenCalledTimes(1);
      });

      it("Coach 衝突：skipped-conflict → 階段二不寫 DB", async () => {
        const t = build();
        t.setOne(baseRow({ socialId: USER }));
        t.richMenu.unlink.mockResolvedValue("skipped-conflict");
        const result = await t.service.remove(1);
        expect(result.richMenuUnlinked).toBe(false);
        expect(t.coachRepo.update).not.toHaveBeenCalled();
      });

      it("沒有衝突：失敗時只記 log，且 log 不含 userId", async () => {
        const t = build();
        t.setOne(baseRow({ socialId: USER }));
        t.richMenu.unlink.mockResolvedValue("failed");
        await t.service.remove(1);
        expect(t.coachRepo.update).not.toHaveBeenCalled();
        expect(logs.join("\n")).not.toContain(USER);
      });
    });
  });

  describe("A6 重新綁定選單", () => {
    it("尚未綁定 → 409；衝突 → 409；不傳入任何 unlink 選項", async () => {
      const t = build();
      await expect(t.service.relinkRichMenu(1)).rejects.toBeInstanceOf(
        ConflictException,
      );
      t.setOne(baseRow({ socialId: USER }));
      t.richMenu.link.mockResolvedValue("skipped-conflict");
      await expect(t.service.relinkRichMenu(1)).rejects.toBeInstanceOf(
        ConflictException,
      );
      expect(t.richMenu.unlink).not.toHaveBeenCalled();
    });

    it("回應為 { linked }：成功 true；失敗 false；不寫 DB", async () => {
      const t = build();
      t.setOne(baseRow({ socialId: USER }));
      await expect(t.service.relinkRichMenu(1)).resolves.toEqual({
        linked: true,
      });
      t.richMenu.link.mockResolvedValue("failed");
      await expect(t.service.relinkRichMenu(1)).resolves.toEqual({
        linked: false,
      });
      expect(t.coachRepo.update).not.toHaveBeenCalled();
    });
  });

  describe("A1 列表 / A3 編輯", () => {
    it("conflictWith 正確（Coach 優先於 Trainee），回應沒有敏感欄位", async () => {
      const t = build();
      const U2 = `U${"b".repeat(32)}`;
      const U3 = `U${"c".repeat(32)}`;
      t.setMany([
        baseRow({ id: 1, socialId: USER }),
        baseRow({ id: 2, socialId: U2 }),
        baseRow({ id: 3, socialId: U3 }),
        baseRow({ id: 4, socialId: null, inviteToken: null }),
      ]);
      t.baseCoachRepo.find.mockResolvedValue([{ socialId: USER }]);
      t.traineeRepo.find.mockResolvedValue([
        { socialId: USER },
        { socialId: U2 },
      ]);
      const list = await t.service.list();
      expect(list.map((v) => v.conflictWith)).toEqual([
        "Coach",
        "Trainee",
        null,
        null,
      ]);
      expect(list.map((v) => v.bound)).toEqual([true, true, true, false]);
      expect(list.map((v) => v.inviteActive)).toEqual([
        true,
        true,
        true,
        false,
      ]);
      for (const view of list) {
        expect(Object.keys(view).sort()).toEqual(VIEW_KEYS);
      }
      const text = JSON.stringify(list);
      expect(text).not.toContain(USER);
      expect(text).not.toContain("h".repeat(64));
    });

    it("A3：只更新有提供的欄位；找不到 → 404", async () => {
      const t = build();
      await t.service.update(1, { name: "新名稱" });
      expect(t.coachRepo.update).toHaveBeenCalledWith(
        { id: 1, deletedDate: expect.anything() },
        { name: "新名稱" },
      );
      t.setOne(null);
      await expect(t.service.update(1, { note: "x" })).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });
  });

  describe("A7 場租紀錄", () => {
    const rental = (over: Record<string, unknown>) => ({
      id: 1,
      startAt: new Date("2026-11-10T06:00:00.000Z"),
      endAt: new Date("2026-11-10T08:00:00.000Z"),
      status: VenueRentalStatus.CheckedIn,
      checkedInAt: new Date("2026-11-10T06:00:00.000Z"),
      createdDate: new Date("2026-11-01T00:00:00.000Z"),
      ...over,
    });

    it("統計與 displayStatus；時間為 ISO 8601（UTC）", async () => {
      const t = build();
      t.rentalQb.getMany.mockResolvedValue([
        rental({ id: 1 }),
        rental({
          id: 2,
          startAt: new Date("2026-11-11T06:00:00.000Z"),
          endAt: new Date("2026-11-11T06:30:00.000Z"),
        }),
        rental({
          id: 3,
          status: VenueRentalStatus.Reserved,
          checkedInAt: null,
          startAt: new Date("2026-11-12T06:00:00.000Z"),
          endAt: new Date("2026-11-12T07:00:00.000Z"),
        }),
        rental({
          id: 4,
          status: VenueRentalStatus.Reserved,
          checkedInAt: null,
          startAt: new Date("2026-11-30T06:00:00.000Z"),
          endAt: new Date("2026-11-30T07:00:00.000Z"),
        }),
      ]);
      const result = await t.service.rentals(1, "2026-11");
      expect(result).toMatchObject({
        month: "2026-11",
        checkedIn: 2,
        noShow: 1,
        upcoming: 1,
      });
      expect(result.items.map((i) => i.displayStatus)).toEqual([
        "CheckedIn",
        "CheckedIn",
        "NoShow",
        "Reserved",
      ]);
      expect(result.items[0]).toMatchObject({
        minutes: 120,
        startAt: "2026-11-10T06:00:00.000Z",
      });
      expect(result.items[1].minutes).toBe(30);
    });

    it("寬限中的 Reserved：displayStatus 為 CheckInOpen，不計入 noShow", async () => {
      const t = build();
      // start = now − 17 分；開始後 14 分 58 秒才建立 → 截止為 start + 19 分 58 秒（仍在 now 之後）
      const start = new Date(NOW.getTime() - 17 * 60_000);
      const createdDate = new Date(start.getTime() + 14 * 60_000 + 58_000);
      t.rentalQb.getMany.mockResolvedValue([
        rental({
          id: 5,
          status: VenueRentalStatus.Reserved,
          checkedInAt: null,
          startAt: start,
          endAt: new Date(start.getTime() + 3_600_000),
          createdDate,
        }),
      ]);
      const result = await t.service.rentals(1, "2026-11");
      expect(result.items[0].displayStatus).toBe("CheckInOpen");
      expect(result.noShow).toBe(0);
      expect(result.upcoming).toBe(1);
    });

    it("月份區間以台北時間計算（半開區間）", async () => {
      const t = build();
      await t.service.rentals(1, "2026-12");
      const params = (t.rentalQb.andWhere.mock.calls as unknown[][])[0][1] as {
        from: Date;
        to: Date;
      };
      expect(params.from.toISOString()).toBe("2026-11-30T16:00:00.000Z");
      expect(params.to.toISOString()).toBe("2026-12-31T16:00:00.000Z");
    });

    it("沒有指定月份時使用目前（台北）的月份；格式錯誤 → 400；找不到 → 404", async () => {
      const t = build();
      await expect(t.service.rentals(1)).resolves.toMatchObject({
        month: "2026-11",
      });
      await expect(t.service.rentals(1, "2026-13")).rejects.toBeInstanceOf(
        BadRequestException,
      );
      t.setOne(null);
      await expect(t.service.rentals(1, "2026-11")).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });
  });

  describe("affectedCount", () => {
    it("支援 [rows, count] 與 rows 兩種形狀", () => {
      expect(affectedCount([[], 2])).toBe(2);
      expect(affectedCount([[{ id: 1 }], 1])).toBe(1);
      expect(affectedCount([{ id: 1 }, { id: 2 }, { id: 3 }])).toBe(3);
      expect(affectedCount(undefined)).toBe(0);
    });
  });
});

describe("DTO 驗證", () => {
  const errorsOf = async <T extends object>(
    cls: new () => T,
    plain: object,
  ): Promise<string[]> =>
    (await validate(plainToInstance(cls, plain), { whitelist: true })).map(
      (e) => e.property,
    );

  it("FreelanceIdParamDto：非法值回 400（驗證失敗）", async () => {
    for (const id of ["abc", "0", "-1", "1.5", "2147483648", ""]) {
      expect(await errorsOf(FreelanceIdParamDto, { id })).toEqual(["id"]);
    }
    expect(await errorsOf(FreelanceIdParamDto, { id: "2147483647" })).toEqual(
      [],
    );
  });

  it("name / note：清洗、長度以 code point 計算", async () => {
    const dto = plainToInstance(CreateFreelanceCoachDto, {
      name: "  小‮明\n ",
      note: "備註​",
    });
    expect(dto.name).toBe("小明");
    expect(dto.note).toBe("備註");
    expect(await errorsOf(CreateFreelanceCoachDto, { name: "名" })).toEqual([]);
    expect(await errorsOf(CreateFreelanceCoachDto, { name: "​  " })).toEqual([
      "name",
    ]);
    expect(
      await errorsOf(CreateFreelanceCoachDto, { name: "\u{1F600}".repeat(50) }),
    ).toEqual([]);
    expect(
      await errorsOf(CreateFreelanceCoachDto, { name: "\u{1F600}".repeat(51) }),
    ).toEqual(["name"]);
    expect(
      await errorsOf(CreateFreelanceCoachDto, {
        name: "名",
        note: "字".repeat(201),
      }),
    ).toEqual(["note"]);
    expect(await errorsOf(CreateFreelanceCoachDto, { name: 123 })).toEqual([
      "name",
    ]);
  });

  it("UpdateFreelanceCoachDto：欄位皆為選填；有提供時要合格", async () => {
    expect(await errorsOf(UpdateFreelanceCoachDto, {})).toEqual([]);
    expect(await errorsOf(UpdateFreelanceCoachDto, { name: "" })).toEqual([
      "name",
    ]);
    expect(await errorsOf(UpdateFreelanceCoachDto, { note: "" })).toEqual([]);
  });

  it("inviteToken 必須是 43 字元的 base64url", async () => {
    expect(
      await errorsOf(InvitePreviewDto, { inviteToken: "A".repeat(43) }),
    ).toEqual([]);
    for (const inviteToken of [
      "A".repeat(42),
      "A".repeat(44),
      `${"A".repeat(42)}+`,
      "",
    ]) {
      expect(await errorsOf(InvitePreviewDto, { inviteToken })).toEqual([
        "inviteToken",
      ]);
    }
    const bind = {
      code: "abc",
      redirectUri: "https://x.test/cb",
      nonce: "n".repeat(43),
    };
    expect(await errorsOf(BindFreelanceCoachDto, bind)).toEqual([
      "inviteToken",
    ]);
    expect(
      await errorsOf(BindFreelanceCoachDto, {
        ...bind,
        inviteToken: "A".repeat(43),
      }),
    ).toEqual([]);
  });

  it("month 查詢參數", async () => {
    expect(await errorsOf(RentalsQueryDto, {})).toEqual([]);
    expect(await errorsOf(RentalsQueryDto, { month: "2026-11" })).toEqual([]);
    for (const month of ["2026-13", "2026-1", "202611", "2026-11-01"]) {
      expect(await errorsOf(RentalsQueryDto, { month })).toEqual(["month"]);
    }
  });
});

describe("FreelanceCoachController 的 metadata", () => {
  const proto = FreelanceCoachController.prototype as unknown as Record<
    string,
    object
  >;
  const guardsOf = (name: string): unknown[] =>
    (Reflect.getMetadata(GUARDS_METADATA, proto[name]) as unknown[]) ?? [];
  const headersOf = (name: string) =>
    Reflect.getMetadata(HEADERS_METADATA, proto[name]) as {
      name: string;
      value: string;
    }[];

  it.each([
    "list",
    "create",
    "update",
    "remove",
    "regenerateInvite",
    "relinkRichMenu",
    "rentals",
  ])("A1–A7 的 %s 套用 AdminGuard", (name) => {
    expect(guardsOf(name)).toContain(AdminGuard);
  });

  it.each(["preview", "bind"])("A8 / A9 的 %s 為公開", (name) => {
    expect(guardsOf(name)).toEqual([]);
  });

  it.each([
    "list",
    "create",
    "update",
    "remove",
    "regenerateInvite",
    "relinkRichMenu",
    "rentals",
    "preview",
    "bind",
  ])("%s 沒有 @Header（Cache-Control 由全域 middleware 設定）", (name) => {
    expect(headersOf(name) ?? []).toEqual([]);
  });

  it.each([
    ["list", "admin"],
    ["create", "admin"],
    ["update", "admin"],
    ["remove", "admin"],
    ["regenerateInvite", "admin"],
    ["relinkRichMenu", "admin"],
    ["rentals", "admin"],
    ["preview", "public"],
    ["bind", "public"],
  ])("%s 的授權標記為 %s", (name, kind) => {
    expect(
      (Reflect.getMetadata(AUTH_POLICY_KEY, proto[name]) as { kind: string })
        .kind,
    ).toBe(kind);
  });
});

describe("FreelanceCoachService 的併發競態", () => {
  const dto = {
    code: "c",
    redirectUri: "https://x.test/cb",
    nonce: "n".repeat(43),
    inviteToken: "A".repeat(43),
  };

  beforeEach(() => {
    for (const level of ["log", "warn", "error"] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
    }
  });
  afterEach(() => jest.restoreAllMocks());

  it("remove：socialId 取自鎖內的 RETURNING，不使用鎖外讀到的值", async () => {
    const t = build();
    // 鎖外讀到未綁定，但鎖內（bind 剛完成）已綁定
    t.setOne(baseRow({ socialId: null }));
    t.setQuery((sql) =>
      sql.includes('RETURNING old."id", old."socialId"')
        ? [[{ id: 1, socialId: USER }], 1]
        : [[], 0],
    );
    const result = await t.service.remove(1);
    expect(t.richMenu.unlink).toHaveBeenCalledWith(USER, {
      allowTraineeConflict: true,
    });
    expect(result.richMenuUnlinked).toBe(true);
  });

  it("remove：階段一的 UPDATE 不再寫入任何選單標記，並以 RETURNING 取回 socialId", async () => {
    const t = build();
    await t.service.remove(1);
    const del = t.queries.find((q) =>
      q.sql.includes('UPDATE "FreelanceCoach"'),
    );
    expect(del?.sql).not.toMatch(/richMenu|UnlinkFailed/);
    expect(del?.sql).toContain('RETURNING old."id", old."socialId"');
  });

  it("remove：階段一在鎖內執行（先 lock_timeout、再 advisory lock）", async () => {
    const t = build();
    await t.service.remove(1);
    expect(t.queries[0].sql).toContain("lock_timeout");
    expect(t.queries[1].sql).toContain("pg_advisory_xact_lock");
  });

  it("bind：條件式 UPDATE 在同一把教練鎖內（與 remove 序列化）", async () => {
    const t = build();
    await t.service.bind(dto);
    expect(t.queries[0].sql).toContain("lock_timeout");
    expect(t.queries[1].sql).toContain("pg_advisory_xact_lock");
    expect(t.queries[1].params?.[1]).toBe(1);
    // 之後才是 socialId 鎖（7302），最後是條件式 UPDATE
    expect(t.queries[2].sql).toContain("lock_timeout");
    expect(t.queries[3].params?.[0]).toBe(SOCIAL_ID_BIND_LOCK_NS);
    expect(t.queries[4].sql).toContain('UPDATE "FreelanceCoach"');
  });

  it("bind：拿不到鎖（55P03）→ 503，且不 link", async () => {
    const t = build();
    t.dataSource.transaction.mockRejectedValueOnce(
      Object.assign(new Error("lock"), { code: "55P03" }),
    );
    await expect(t.service.bind(dto)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(t.richMenu.link).not.toHaveBeenCalled();
  });

  it("bind：link 成功但教練已在期間被刪除 → 立即 unlink（allowTraineeConflict）", async () => {
    const t = build();
    t.coachRepo.exists.mockResolvedValue(false);
    await expect(t.service.bind(dto)).resolves.toEqual({
      name: "小明",
      richMenuLinked: false,
    });
    expect(t.richMenu.unlink).toHaveBeenCalledWith(USER, {
      allowTraineeConflict: true,
    });
  });

  it("A6：link 之後教練已被刪除 → 404，且已 link 的選單只 unlink 一次", async () => {
    const t = build();
    t.setOne(baseRow({ socialId: USER }));
    t.coachRepo.exists.mockResolvedValue(false);
    await expect(t.service.relinkRichMenu(1)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(t.richMenu.unlink).toHaveBeenCalledTimes(1);
    expect(t.richMenu.unlink).toHaveBeenCalledWith(USER, {
      allowTraineeConflict: true,
    });
  });

  it("A5：條件式更新影響 0 列（已綁定或已刪除）→ 409", async () => {
    const t = build();
    t.coachRepo.update.mockResolvedValue({ affected: 0 });
    await expect(t.service.regenerateInvite(1)).rejects.toBeInstanceOf(
      ConflictException,
    );
  });

  it("A3：條件式更新影響 0 列（已刪除）→ 404", async () => {
    const t = build();
    t.coachRepo.update.mockResolvedValue({ affected: 0 });
    await expect(
      t.service.update(1, { name: "新名稱" }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it("A3：空修改不呼叫 update，仍回傳最新視圖", async () => {
    const t = build();
    const view = await t.service.update(1, {});
    expect(t.coachRepo.update).not.toHaveBeenCalled();
    expect(view.id).toBe(1);
  });

  it("bind：exchange 之後才取時間；清除舊紀錄時使用同一個時間", async () => {
    const t = build();
    t.login.exchange.mockImplementation(() => {
      jest.setSystemTime(NOW.getTime() + 5000);
      return Promise.resolve({ userId: USER, displayName: "Line 名稱" });
    });
    jest.useFakeTimers({
      now: NOW.getTime(),
      doNotFake: ["nextTick", "setImmediate"],
    });
    await t.service.bind(dto);
    jest.useRealTimers();
    const update = t.queries.find((q) =>
      q.sql.includes('UPDATE "FreelanceCoach"'),
    );
    expect(update?.params?.[4]).toEqual(new Date(NOW.getTime() + 5000));
    const cleanup = t.queries.find((q) =>
      q.sql.includes('"deletedDate" IS NOT NULL'),
    );
    expect(cleanup?.params?.[1]).toEqual(new Date(NOW.getTime() + 5000));
  });

  it("remove 階段一：同一個 UPDATE 把 socialId 清成 NULL，並以 CTE 取回舊值", async () => {
    const t = build();
    t.setOne(baseRow({ socialId: USER }));
    await t.service.remove(1);
    const del = t.queries.find((q) =>
      q.sql.includes('UPDATE "FreelanceCoach"'),
    );
    expect(del?.sql).toContain('"socialId" = NULL');
    expect(del?.sql).toContain("FOR UPDATE");
    expect(del?.sql).toContain('RETURNING old."id", old."socialId"');
  });

  it("remove 階段二：只 unlink 與記 log，完全不寫 DB（unlink 失敗也一樣）", async () => {
    for (const result of ["ok", "failed", "skipped-conflict"]) {
      const t = build();
      t.setOne(baseRow({ socialId: USER }));
      t.richMenu.unlink.mockResolvedValue(result);
      await t.service.remove(1);
      expect(t.coachRepo.update).not.toHaveBeenCalled();
    }
  });

  it("bind：link 之後教練已被刪除（active: false）→ richMenuLinked 為 false，log 反映 deleted", async () => {
    const t = build();
    const logged: string[] = [];
    jest
      .spyOn(Logger.prototype, "log")
      .mockImplementation((message: unknown) => {
        logged.push(typeof message === "string" ? message : "");
      });
    t.coachRepo.exists.mockResolvedValue(false);
    await expect(t.service.bind(dto)).resolves.toEqual({
      name: "小明",
      richMenuLinked: false,
    });
    expect(logged.join("\n")).toContain("link=deleted");
  });
});
