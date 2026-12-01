/* eslint-disable @typescript-eslint/no-unsafe-member-access -- jest mock 的呼叫參數為 any */
import {
  BadRequestException,
  ConflictException,
  ExecutionContext,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from "@nestjs/common";
import { GUARDS_METADATA } from "@nestjs/common/constants";
import { ConfigService } from "@nestjs/config";
import { IsNull, Not, Repository } from "typeorm";
import { registerSrcAlias } from "../../test/src-alias";
import { Coach } from "../entities/coach.entity";
import { CoachType } from "../enums/enum-constant";
import { AdminGuard, AdminRequest } from "../guards/admin.guard";
import { AdminTokenService } from "../services/admin-token.service";

registerSrcAlias();
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { DataController } = require("./data.controller") as {
  DataController: typeof import("./data.controller").DataController;
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { DataService } = require("../services/data.service") as {
  DataService: typeof import("../services/data.service").DataService;
};

const SECRET = "s".repeat(40);
const LINE_ID = "U" + "a".repeat(32);

const ctx = (req: Partial<AdminRequest>): ExecutionContext =>
  ({ switchToHttp: () => ({ getRequest: () => req }) }) as ExecutionContext;

describe("既有教練 API 加固（S3）", () => {
  let coachRepo: {
    findOne: jest.Mock;
    update: jest.Mock;
    exists: jest.Mock;
    count: jest.Mock;
    create: jest.Mock;
    save: jest.Mock;
  };
  let service: InstanceType<typeof DataService>;
  let controller: InstanceType<typeof DataController>;
  let txQueries: Array<{ sql: string; params?: unknown[] }>;
  let dataSource: { transaction: jest.Mock };
  const unbound = {
    id: 5,
    name: "T",
    coachType: CoachType.Team,
    socialId: "",
  };
  const adminReq = { admin: { coachId: 1 } } as AdminRequest;

  beforeEach(() => {
    coachRepo = {
      findOne: jest.fn().mockResolvedValue(unbound),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      exists: jest.fn().mockResolvedValue(false),
      count: jest.fn().mockResolvedValue(1),
      create: jest.fn((v: unknown) => v),
      save: jest.fn().mockResolvedValue(undefined),
    };
    txQueries = [];
    dataSource = {
      // 降級 Founder 的計數與 UPDATE 在同一個交易內，且都經由交易 manager 的 repository
      transaction: jest.fn((work: (m: unknown) => unknown) =>
        work({
          query: jest.fn((sql: string, params?: unknown[]) => {
            txQueries.push({ sql, params });
            return Promise.resolve([]);
          }),
          getRepository: jest.fn(() => coachRepo),
        }),
      ),
    };
    service = new DataService(
      null,
      coachRepo as never,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      dataSource as never,
      null,
    );
    controller = new DataController(service, {} as never, {} as never);
  });

  afterEach(() => jest.restoreAllMocks());

  describe("POST /coach", () => {
    it("套用 AdminGuard；沒有 token → 401", async () => {
      const guards = Reflect.getMetadata(
        GUARDS_METADATA,
        Object.getOwnPropertyDescriptor(DataController.prototype, "createCoach")
          ?.value as object,
      ) as unknown[];
      expect(guards).toEqual([AdminGuard]);

      const tokens = new AdminTokenService(
        new ConfigService({ ADMIN_TOKEN_SECRET: SECRET }),
        { findOne: jest.fn() } as unknown as Repository<Coach>,
      );
      const guard = new AdminGuard(tokens, {
        findOne: jest.fn(),
      } as unknown as Repository<Coach>);
      await expect(
        guard.canActivate(ctx({ headers: {} } as Partial<AdminRequest>)),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('寫入 socialId 為 ""，並忽略 body 中的 socialId', async () => {
      coachRepo.findOne.mockResolvedValueOnce(null);
      await controller.createCoach({
        name: "New",
        coachType: CoachType.Team,
        socialId: LINE_ID,
      } as never);
      expect(coachRepo.create).toHaveBeenCalledWith({
        socialId: "",
        name: "New",
        coachType: CoachType.Team,
      });
    });
  });

  describe("POST /coach 的 Founder 規則", () => {
    it("coachType 為 Founder → 400，不被 catch 吞成 false，也不寫入", async () => {
      await expect(
        controller.createCoach({ name: "F", coachType: CoachType.Founder }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(coachRepo.save).not.toHaveBeenCalled();
    });
  });

  describe("POST /coach 的其他行為", () => {
    it("同名教練已存在 → false，不寫入", async () => {
      coachRepo.findOne.mockResolvedValueOnce({ id: 9 });
      await expect(
        controller.createCoach({ name: "New", coachType: CoachType.Team }),
      ).resolves.toBe(false);
      expect(coachRepo.save).not.toHaveBeenCalled();
    });

    it("寫入拋錯 → false，log 只含 DB 代碼", async () => {
      const errorLog = jest
        .spyOn(Logger.prototype, "error")
        .mockImplementation(() => undefined);
      coachRepo.findOne.mockResolvedValueOnce(null);
      coachRepo.save.mockRejectedValueOnce(
        Object.assign(new Error("secret-detail"), { code: "23505" }),
      );
      await expect(
        controller.createCoach({ name: "New", coachType: CoachType.Team }),
      ).resolves.toBe(false);
      const logged = JSON.stringify(errorLog.mock.calls);
      expect(logged).toContain("23505");
      expect(logged).not.toContain("secret-detail");
    });
  });

  describe("PATCH /coach/:id", () => {
    const patch = (
      body: { name: string; coachType: CoachType },
      req: AdminRequest = adminReq,
    ) => controller.updateCoach({ id: 5 }, body, req);

    it("套用 AdminGuard；沒有 token → 401", async () => {
      const guards = Reflect.getMetadata(
        GUARDS_METADATA,
        Object.getOwnPropertyDescriptor(DataController.prototype, "updateCoach")
          ?.value as object,
      ) as unknown[];
      expect(guards).toEqual([AdminGuard]);

      const guard = new AdminGuard(
        new AdminTokenService(
          new ConfigService({ ADMIN_TOKEN_SECRET: SECRET }),
          { findOne: jest.fn() } as unknown as Repository<Coach>,
        ),
        { findOne: jest.fn() } as unknown as Repository<Coach>,
      );
      await expect(
        guard.canActivate(ctx({ headers: {} } as Partial<AdminRequest>)),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it("沒有 updateCoach 以外的舊綁定路徑", () => {
      expect(
        (DataService.prototype as unknown as Record<string, unknown>)
          .bindCoachWithoutAdmin,
      ).toBeUndefined();
    });

    it("只更新 name / coachType，body 中的 socialId 不會寫入（Q3）", async () => {
      await expect(
        patch({
          name: "Renamed",
          coachType: CoachType.Partner,
          socialId: LINE_ID,
        } as never),
      ).resolves.toBe(true);
      expect(coachRepo.update).toHaveBeenCalledTimes(1);
      const [where, values] = coachRepo.update.mock.calls[0] as [
        Record<string, unknown>,
        Record<string, unknown>,
      ];
      // 帶讀取時的 coachType 作為條件：併發降級後不會被寫回舊的 coachType
      expect(where).toEqual({
        id: 5,
        deletedDate: IsNull(),
        coachType: CoachType.Team,
      });
      expect(values).toEqual({ name: "Renamed", coachType: CoachType.Partner });
      expect(values).not.toHaveProperty("socialId");
    });

    it("找不到（或已軟刪除）→ false，不寫入", async () => {
      coachRepo.findOne.mockResolvedValueOnce(null);
      await expect(
        patch({ name: "T", coachType: CoachType.Team }),
      ).resolves.toBe(false);
      expect(coachRepo.update).not.toHaveBeenCalled();
    });

    it("coachType 有變更時記 log（含 admin 與 target），沒有變更時不記", async () => {
      const log = jest
        .spyOn(Logger.prototype, "log")
        .mockImplementation(() => undefined);
      await patch({ name: "T", coachType: CoachType.Partner });
      expect(log).toHaveBeenCalledWith(
        `coach:update-type admin=1 target=5 from=${CoachType.Team} to=${CoachType.Partner}`,
      );
      log.mockClear();
      await patch({ name: "T2", coachType: CoachType.Team });
      expect(log).not.toHaveBeenCalled();
    });

    describe("影響列數不是 1", () => {
      it("一般更新 0 列、目標仍存在 → 409，不寫 log，不回 true", async () => {
        const log = jest
          .spyOn(Logger.prototype, "log")
          .mockImplementation(() => undefined);
        coachRepo.update.mockResolvedValueOnce({ affected: 0 });
        const error: unknown = await patch({
          name: "T",
          coachType: CoachType.Partner,
        }).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(ConflictException);
        expect((error as ConflictException).message).toBe(
          "教練資料已變更，請重新整理",
        );
        expect(log).not.toHaveBeenCalled();
      });

      it("一般更新 0 列、目標已不存在 → false（維持既有的 404 行為），不寫 log", async () => {
        const log = jest
          .spyOn(Logger.prototype, "log")
          .mockImplementation(() => undefined);
        coachRepo.findOne
          .mockResolvedValueOnce(unbound)
          .mockResolvedValueOnce(null);
        coachRepo.update.mockResolvedValueOnce({ affected: 0 });
        await expect(
          patch({ name: "T", coachType: CoachType.Partner }),
        ).resolves.toBe(false);
        expect(log).not.toHaveBeenCalled();
      });

      it.each([undefined, 2])(
        "affected 為 %p → 不回 true",
        async (affected) => {
          coachRepo.update.mockResolvedValueOnce({ affected });
          await expect(
            patch({ name: "T", coachType: CoachType.Team }),
          ).rejects.toBeInstanceOf(ConflictException);
        },
      );

      it("update 拋錯 → false，log 只含 DB 代碼，不輸出原始錯誤", async () => {
        const errorLog = jest
          .spyOn(Logger.prototype, "error")
          .mockImplementation(() => undefined);
        coachRepo.update.mockRejectedValueOnce(
          Object.assign(new Error("secret-detail"), { code: "XX000" }),
        );
        await expect(
          patch({ name: "T", coachType: CoachType.Team }),
        ).resolves.toBe(false);
        const logged = JSON.stringify(errorLog.mock.calls);
        expect(logged).toContain("XX000");
        expect(logged).not.toContain("secret-detail");
      });
    });

    describe("Founder 降級", () => {
      const founderRow = {
        ...unbound,
        socialId: LINE_ID,
        coachType: CoachType.Founder,
      };
      const demote = (id = 5) =>
        controller.updateCoach(
          { id },
          { name: "T", coachType: CoachType.Team },
          adminReq,
        );

      it("降級自己（id === adminCoachId）→ 409，不寫入", async () => {
        coachRepo.findOne.mockResolvedValueOnce(founderRow);
        const request = { admin: { coachId: 5 } } as AdminRequest;
        await expect(
          controller.updateCoach(
            { id: 5 },
            { name: "T", coachType: CoachType.Team },
            request,
          ),
        ).rejects.toBeInstanceOf(ConflictException);
        expect(coachRepo.update).not.toHaveBeenCalled();
      });

      it("降級後沒有其他有效 Founder → 409，不寫入", async () => {
        coachRepo.findOne.mockResolvedValueOnce(founderRow);
        coachRepo.count.mockResolvedValueOnce(0);
        await expect(demote()).rejects.toBeInstanceOf(ConflictException);
        expect(coachRepo.update).not.toHaveBeenCalled();
        const arg = coachRepo.count.mock.calls[0][0] as {
          where: Record<string, unknown>;
        };
        expect(arg.where.coachType).toBe(CoachType.Founder);
        expect(arg.where.socialId).toEqual(Not(""));
        expect(arg.where.id).toEqual(Not(5));
        expect(arg.where.deletedDate).toEqual(IsNull());
      });

      it("計數與 UPDATE 在同一個交易內，先取得 7303 Founder 鎖（序列化同時降級）", async () => {
        coachRepo.findOne.mockResolvedValueOnce(founderRow);
        await demote();
        expect(dataSource.transaction).toHaveBeenCalledTimes(1);
        expect(txQueries[0].sql).toContain("set_config('lock_timeout'");
        expect(txQueries[1].params).toEqual([7303, 0]);
        // 鎖之後才計數與更新
        expect(coachRepo.count).toHaveBeenCalledTimes(1);
        expect(coachRepo.update).toHaveBeenCalledTimes(1);
      });

      it("拿不到鎖（55P03）→ 503，不寫入", async () => {
        coachRepo.findOne.mockResolvedValueOnce(founderRow);
        dataSource.transaction.mockRejectedValueOnce(
          Object.assign(new Error("lock"), { code: "55P03" }),
        );
        await expect(demote()).rejects.toBeInstanceOf(
          ServiceUnavailableException,
        );
        expect(coachRepo.update).not.toHaveBeenCalled();
      });

      it("交易拋出非預期錯誤 → false，log 只含代碼", async () => {
        const errorLog = jest
          .spyOn(Logger.prototype, "error")
          .mockImplementation(() => undefined);
        coachRepo.findOne.mockResolvedValueOnce(founderRow);
        dataSource.transaction.mockRejectedValueOnce(
          Object.assign(new Error("secret-detail"), { code: "XX000" }),
        );
        await expect(demote()).resolves.toBe(false);
        expect(JSON.stringify(errorLog.mock.calls)).not.toContain(
          "secret-detail",
        );
      });

      it("非降級的更新不開交易、不取 Founder 鎖", async () => {
        await patch({ name: "T", coachType: CoachType.Partner });
        expect(dataSource.transaction).not.toHaveBeenCalled();
      });

      it("還有其他有效 Founder → 降級成功，條件帶原本的 Founder 並清除 inviteToken", async () => {
        coachRepo.findOne.mockResolvedValueOnce(founderRow);
        coachRepo.count.mockResolvedValueOnce(1);
        await expect(demote()).resolves.toBe(true);
        const [where, values] = coachRepo.update.mock.calls[0] as [
          Record<string, unknown>,
          Record<string, unknown>,
        ];
        expect(where.coachType).toBe(CoachType.Founder);
        expect(values).toEqual({
          name: "T",
          coachType: CoachType.Team,
          inviteToken: null,
        });
      });

      it("併發降級（0 列且仍存在）→ 409，不寫 log", async () => {
        const log = jest
          .spyOn(Logger.prototype, "log")
          .mockImplementation(() => undefined);
        coachRepo.findOne
          .mockResolvedValueOnce(founderRow)
          .mockResolvedValueOnce({ ...founderRow, coachType: CoachType.Team });
        coachRepo.update.mockResolvedValueOnce({ affected: 0 });
        await expect(demote()).rejects.toBeInstanceOf(ConflictException);
        expect(log).not.toHaveBeenCalled();
      });
    });

    describe("升級為 Founder", () => {
      const bound = { ...unbound, socialId: LINE_ID };
      const promote = () => patch({ name: "T", coachType: CoachType.Founder });

      it("已綁定 → 單一條件式 UPDATE 同時寫入 Founder 與清除 inviteToken", async () => {
        coachRepo.findOne.mockResolvedValueOnce(bound);
        await expect(promote()).resolves.toBe(true);
        expect(coachRepo.update).toHaveBeenCalledTimes(1);
        const [where, values] = coachRepo.update.mock.calls[0] as [
          Record<string, unknown>,
          Record<string, unknown>,
        ];
        expect(where).toMatchObject({
          id: 5,
          coachType: CoachType.Team,
          deletedDate: IsNull(),
        });
        expect(where.socialId).toEqual(Not(""));
        expect(values).toEqual({
          name: "T",
          coachType: CoachType.Founder,
          inviteToken: null,
        });
      });

      it("未綁定 → 409（不被 catch 吞成 false）", async () => {
        coachRepo.findOne.mockResolvedValue(unbound);
        coachRepo.update.mockResolvedValueOnce({ affected: 0 });
        await expect(promote()).rejects.toBeInstanceOf(ConflictException);
      });

      it("原 coachType 被併發修改（0 列、已綁定）→ 409 請重新整理", async () => {
        coachRepo.findOne
          .mockResolvedValueOnce(bound)
          .mockResolvedValueOnce({ ...bound, coachType: CoachType.Partner });
        coachRepo.update.mockResolvedValueOnce({ affected: 0 });
        const error: unknown = await promote().catch((e: unknown) => e);
        expect(error).toBeInstanceOf(ConflictException);
        expect((error as ConflictException).message).toBe(
          "教練資料已變更，請重新整理",
        );
      });

      it("0 列且目標已不存在 → false", async () => {
        coachRepo.findOne
          .mockResolvedValueOnce(bound)
          .mockResolvedValueOnce(null);
        coachRepo.update.mockResolvedValueOnce({ affected: 0 });
        await expect(promote()).resolves.toBe(false);
      });
    });

    it("已是 Founder 的編輯：更新 name 並一併清除 inviteToken", async () => {
      coachRepo.findOne.mockResolvedValueOnce({
        ...unbound,
        socialId: LINE_ID,
        coachType: CoachType.Founder,
      });
      await expect(
        patch({ name: "F2", coachType: CoachType.Founder }),
      ).resolves.toBe(true);
      expect(coachRepo.update.mock.calls[0][1]).toEqual({
        name: "F2",
        coachType: CoachType.Founder,
        inviteToken: null,
      });
    });
  });
});
