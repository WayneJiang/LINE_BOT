/* eslint-disable @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment -- jest mock 的呼叫參數為 any */
import {
  BadRequestException,
  ConflictException,
  InternalServerErrorException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { registerSrcAlias } from "../../test/src-alias";
import { Gender } from "../enums/enum-constant";
import { SOCIAL_ID_BIND_LOCK_NS } from "../utils/bind-lock";

registerSrcAlias();
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { DataService } = require("./data.service") as {
  DataService: typeof import("./data.service").DataService;
};

const ID = "U" + "f".repeat(32);
const body = {
  name: "學員",
  height: 170,
  weight: 60,
  gender: Gender.Male,
  birthday: "2000-01-01",
  phone: "",
};

// D10（POST /trainee/info/:socialId）已在第 3 階段刪除；
// 這裡的身分互斥與 socialId 鎖測試改以其替代品 registerTrainee（POST /trainee/me）驗證
const PENDING = { role: "pending" } as never;
const register = (
  service: { registerTrainee: (...args: never[]) => Promise<unknown> },
  socialId: string,
) => service.registerTrainee(PENDING, socialId as never, body as never);

describe("DataService.registerTrainee 的身分互斥與 socialId 鎖", () => {
  let freelanceExists: jest.Mock;
  let coachExists: jest.Mock;
  let traineeRepo: {
    exists: jest.Mock;
    findOne: jest.Mock;
    create: jest.Mock;
    save: jest.Mock;
  };
  let queries: Array<{ sql: string; params?: unknown[] }>;
  let transaction: jest.Mock;
  let service: InstanceType<typeof DataService>;

  beforeEach(() => {
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    freelanceExists = jest.fn().mockResolvedValue(false);
    coachExists = jest.fn().mockResolvedValue(false);
    traineeRepo = {
      exists: jest.fn().mockResolvedValue(false),
      findOne: jest.fn().mockResolvedValue(null),
      create: jest.fn((v: unknown) => v),
      save: jest.fn().mockResolvedValue({ id: 7, name: "學員" }),
    };
    queries = [];
    const manager = {
      query: jest.fn((sql: string, params?: unknown[]) => {
        queries.push({ sql, params });
        return Promise.resolve([]);
      }),
      getRepository: jest.fn((entity: { name: string }) => {
        if (entity.name === "Coach") return { exists: coachExists };
        if (entity.name === "FreelanceCoach") {
          return { exists: freelanceExists };
        }
        return traineeRepo;
      }),
    };
    transaction = jest.fn((work: (m: unknown) => unknown) => work(manager));
    service = new DataService(
      traineeRepo as never,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      { transaction } as never,
      null,
    );
  });
  afterEach(() => jest.restoreAllMocks());

  it("交易內先取得 7302 socialId 鎖，再檢查互斥與寫入", async () => {
    await expect(register(service, ID)).resolves.toEqual({
      me: { role: "trainee", traineeId: 7, name: "學員" },
    });
    expect(queries[0].sql).toContain("lock_timeout");
    expect(queries[1].params).toEqual([SOCIAL_ID_BIND_LOCK_NS, ID]);
    expect(queries[1].sql).toContain("pg_advisory_xact_lock");
    // 互斥與既有 Trainee 的檢查都在鎖之後（同一個交易 manager）
    expect(coachExists).toHaveBeenCalledTimes(1);
    expect(traineeRepo.exists).toHaveBeenCalledTimes(1);
    // 寫入走交易 manager 的 repository，而不是注入的 repository
    expect(traineeRepo.save).toHaveBeenCalledTimes(1);
  });

  it("socialId 屬於有效的 Coach → 409，沒有寫入", async () => {
    coachExists.mockResolvedValue(true);
    const error = await register(service, ID).catch((e) => e);
    expect(error).toBeInstanceOf(ConflictException);
    expect((error as ConflictException).message).toBe(
      "此 LINE 帳號已是教練帳號，無法註冊為學員",
    );
    // 已停用（軟刪除）的教練也不得轉成學員（Q13），與 registerTrainee 一致
    expect(coachExists).toHaveBeenCalledWith({
      where: { socialId: ID },
      withDeleted: true,
    });
    expect(traineeRepo.save).not.toHaveBeenCalled();
  });

  it("有效的自由教練 → 409，訊息正確，且沒有呼叫 save", async () => {
    freelanceExists.mockResolvedValue(true);
    const error = await register(service, ID).catch((e) => e);
    expect(error).toBeInstanceOf(ConflictException);
    expect((error as ConflictException).message).toBe(
      "此 LINE 帳號已綁定為自由教練，無法註冊為學員",
    );
    expect(traineeRepo.save).not.toHaveBeenCalled();
    expect(traineeRepo.findOne).not.toHaveBeenCalled();
  });

  it("自由教練查詢條件為 socialId 且未軟刪除", async () => {
    await register(service, ID);
    const arg = freelanceExists.mock.calls[0][0] as {
      where: { socialId: string; deletedDate: unknown };
    };
    expect(arg.where.socialId).toBe(ID);
    // IsNull() 的 FindOperator
    expect((arg.where.deletedDate as { type: string }).type).toBe("isNull");
  });

  it("既有 Trainee（含軟刪除列）→ 409，不是 false", async () => {
    traineeRepo.exists.mockResolvedValue(true);
    const error = await register(service, ID).catch((e) => e);
    expect(error).toBeInstanceOf(ConflictException);
    expect((error as ConflictException).message).toBe(
      "此 LINE 帳號已註冊為學員",
    );
    expect(traineeRepo.exists).toHaveBeenCalledWith({
      where: { socialId: ID },
      withDeleted: true,
    });
    expect(traineeRepo.save).not.toHaveBeenCalled();
  });

  it("409 沒有被 catch 吞掉（回傳 false 的行為只屬於一般例外）", async () => {
    coachExists.mockResolvedValue(true);
    await expect(register(service, ID)).rejects.toThrow(ConflictException);
  });

  it("save 失敗 → 500（不再回傳 false）", async () => {
    traineeRepo.save.mockRejectedValue(new Error("db"));
    await expect(register(service, ID)).rejects.toBeInstanceOf(
      InternalServerErrorException,
    );
  });

  it("拿不到鎖（55P03）→ 503", async () => {
    transaction.mockRejectedValue(
      Object.assign(new Error("x"), { code: "55P03" }),
    );
    await expect(register(service, ID)).rejects.toThrow(
      ServiceUnavailableException,
    );
  });

  // 非 LINE 格式的 socialId 一律 400，沒有「不加鎖」的分支
  it.each(["U-test", "", "u" + "a".repeat(32), "U" + "a".repeat(31)])(
    "socialId 格式不符（%p）→ 400，不取鎖、不查詢互斥、不寫入",
    async (socialId) => {
      await expect(register(service, socialId)).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(transaction).not.toHaveBeenCalled();
      expect(freelanceExists).not.toHaveBeenCalled();
      expect(coachExists).not.toHaveBeenCalled();
      expect(traineeRepo.save).not.toHaveBeenCalled();
    },
  );
});
