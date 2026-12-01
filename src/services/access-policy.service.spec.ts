import {
  coachOwnPlanSql,
  coachReadScopeSql,
  recordBelongsToCoachSql,
} from "./access-policy.service";

describe("access-policy 的 raw SQL 輔助函式：別名與參數名稱驗證", () => {
  const bad = [
    'a"; DROP TABLE "Coach"; --',
    "a b",
    "1abc",
    "",
    "a-b",
    "a.b",
    "a:b",
    "é",
  ];

  it("合法識別字可通過", () => {
    expect(() => coachOwnPlanSql("trainee", "scopeCoachId")).not.toThrow();
    expect(() => coachReadScopeSql("t_1", "_p1")).not.toThrow();
    expect(() => recordBelongsToCoachSql("r", "p", "c", "id")).not.toThrow();
  });

  it.each(bad)("別名 %j 一律拋錯", (value) => {
    expect(() => coachOwnPlanSql(value, "p")).toThrow();
    expect(() => coachReadScopeSql(value, "p")).toThrow();
    expect(() => recordBelongsToCoachSql(value, "p", "c", "id")).toThrow();
    expect(() => recordBelongsToCoachSql("r", value, "c", "id")).toThrow();
    expect(() => recordBelongsToCoachSql("r", "p", value, "id")).toThrow();
  });

  it.each(bad)("參數名稱 %j 一律拋錯", (value) => {
    expect(() => coachOwnPlanSql("t", value)).toThrow();
    expect(() => coachReadScopeSql("t", value)).toThrow();
    expect(() => recordBelongsToCoachSql("r", "p", "c", value)).toThrow();
  });

  it("非字串一律拋錯", () => {
    expect(() => coachOwnPlanSql(undefined as never, "p")).toThrow();
    expect(() => coachOwnPlanSql("t", 5 as never)).toThrow();
  });

  it("coachOwnPlanSql 排除 GroupFitness 計畫", () => {
    expect(coachOwnPlanSql("t", "p")).toContain(
      `"scopePlan"."planType" <> 'GroupFitness'`,
    );
  });
});

describe("AccessPolicyService：id 必須是整數才比對", () => {
  const { ForbiddenException } =
    jest.requireActual<typeof import("@nestjs/common")>("@nestjs/common");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { AccessPolicyService } = require("./access-policy.service") as {
    AccessPolicyService: typeof import("./access-policy.service").AccessPolicyService;
  };
  const getCount = jest.fn().mockResolvedValue(0);
  const qb = {
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    getCount,
  };
  const service = new AccessPolicyService({
    createQueryBuilder: () => qb,
  } as never);

  beforeEach(() => getCount.mockClear());

  const coach = (coachId: unknown) =>
    ({ role: "coach", coachId, name: "C" }) as never;
  const trainee = (traineeId: unknown) =>
    ({ role: "trainee", traineeId, name: "T" }) as never;

  it("assertCanAccessCoach：NaN／小數／字串一律 403，整數且相同才通過", () => {
    expect(() => service.assertCanAccessCoach(coach(3), 3)).not.toThrow();
    for (const bad of [NaN, 3.5, "3" as never]) {
      expect(() => service.assertCanAccessCoach(coach(bad), bad)).toThrow(
        ForbiddenException,
      );
    }
    expect(() => service.assertCanAccessCoach(coach(NaN), NaN)).toThrow(
      ForbiddenException,
    );
  });

  it("assertCanReadTrainee／WriteTrainee：學員 id 為 NaN 時 403；教練 coachId 非整數時不查詢直接 403", async () => {
    await expect(
      service.assertCanReadTrainee(trainee(NaN), NaN),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      service.assertCanWriteTrainee(trainee(NaN), NaN),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      service.assertCanReadTrainee(coach(NaN), 9),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      service.assertCanWriteTrainee(coach(2.5), 9),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(getCount).not.toHaveBeenCalled();
  });

  it("整數的學員 id 相同時通過", async () => {
    await expect(
      service.assertCanReadTrainee(trainee(9), 9),
    ).resolves.toBeUndefined();
    await expect(
      service.assertCanWriteTrainee(trainee(9), 9),
    ).resolves.toBeUndefined();
  });

  it.each([undefined, null])(
    "沒有 principal（%s）一律 403，不再略過檢查，也不查詢",
    async (missing) => {
      expect(() => service.assertCanAccessCoach(missing as never, 3)).toThrow(
        ForbiddenException,
      );
      await expect(
        service.assertCanReadTrainee(missing as never, 9),
      ).rejects.toBeInstanceOf(ForbiddenException);
      await expect(
        service.assertCanWriteTrainee(missing as never, 9),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(getCount).not.toHaveBeenCalled();
    },
  );
});

describe("AccessPolicyService：canWriteTrainee／canWriteNoteField", () => {
  const { ForbiddenException } =
    jest.requireActual<typeof import("@nestjs/common")>("@nestjs/common");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { AccessPolicyService } = require("./access-policy.service") as {
    AccessPolicyService: typeof import("./access-policy.service").AccessPolicyService;
  };
  const getCount = jest.fn().mockResolvedValue(0);
  const qb = {
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    getCount,
  };
  const service = new AccessPolicyService({
    createQueryBuilder: () => qb,
  } as never);

  beforeEach(() => getCount.mockReset().mockResolvedValue(0));

  const founder = { role: "founder", coachId: 1 } as never;
  const coach = { role: "coach", coachId: 3 } as never;
  const trainee = { role: "trainee", traineeId: 9 } as never;

  it("founder：正整數 id 為 true；學員本人為 true、他人為 false", async () => {
    await expect(service.canWriteTrainee(founder, 9)).resolves.toBe(true);
    await expect(service.canWriteTrainee(trainee, 9)).resolves.toBe(true);
    await expect(service.canWriteTrainee(trainee, 10)).resolves.toBe(false);
  });

  it("教練：依有本人計畫的查詢結果", async () => {
    getCount.mockResolvedValueOnce(1);
    await expect(service.canWriteTrainee(coach, 9)).resolves.toBe(true);
    getCount.mockResolvedValueOnce(0);
    await expect(service.canWriteTrainee(coach, 9)).resolves.toBe(false);
  });

  it.each([undefined, null])("principal 為 %s → false，不查詢", async (p) => {
    await expect(service.canWriteTrainee(p, 9)).resolves.toBe(false);
    expect(getCount).not.toHaveBeenCalled();
  });

  it.each([0, -1, 1.5, NaN])(
    "traineeId 為 %s → false（founder 也一樣），不查詢",
    async (id) => {
      await expect(service.canWriteTrainee(founder, id)).resolves.toBe(false);
      await expect(service.canWriteTrainee(trainee, id)).resolves.toBe(false);
      await expect(service.canWriteTrainee(coach, id)).resolves.toBe(false);
      expect(getCount).not.toHaveBeenCalled();
    },
  );

  it("assertCanWriteTrainee 與 canWriteTrainee 一致", async () => {
    await expect(
      service.assertCanWriteTrainee(founder, 9),
    ).resolves.toBeUndefined();
    await expect(
      service.assertCanWriteTrainee(founder, 0),
    ).rejects.toBeInstanceOf(ForbiddenException);
    getCount.mockResolvedValueOnce(0);
    await expect(
      service.assertCanWriteTrainee(coach, 9),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it("canWriteNoteField：只有 coach、founder", () => {
    expect(service.canWriteNoteField(coach)).toBe(true);
    expect(service.canWriteNoteField(founder)).toBe(true);
    for (const p of [
      trainee,
      { role: "pending" },
      { role: "freelanceCoach" },
      undefined,
      null,
    ]) {
      expect(service.canWriteNoteField(p as never)).toBe(false);
    }
  });
});

describe("AccessPolicyService.canWriteTrainee：其他角色", () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { AccessPolicyService } = require("./access-policy.service") as {
    AccessPolicyService: typeof import("./access-policy.service").AccessPolicyService;
  };
  const getCount = jest.fn().mockResolvedValue(1);
  const qb = {
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    getCount,
  };
  const service = new AccessPolicyService({
    createQueryBuilder: () => qb,
  } as never);

  beforeEach(() => getCount.mockClear());

  it.each([
    ["pending", { role: "pending" }],
    ["freelanceCoach", { role: "freelanceCoach" }],
    ["未知角色", { role: "admin" }],
  ])("%s → false，不查詢", async (_n, principal) => {
    await expect(service.canWriteTrainee(principal as never, 9)).resolves.toBe(
      false,
    );
    expect(getCount).not.toHaveBeenCalled();
  });

  it("學員的 traineeId 為字串 → false", async () => {
    await expect(
      service.canWriteTrainee({ role: "trainee", traineeId: "9" } as never, 9),
    ).resolves.toBe(false);
  });

  it("coachId 非整數的教練 → false，不查詢", async () => {
    await expect(
      service.canWriteTrainee({ role: "coach", coachId: 2.5 } as never, 9),
    ).resolves.toBe(false);
    expect(getCount).not.toHaveBeenCalled();
  });

  it("assertCanWriteTrainee 完整路徑：pending／freelanceCoach 拋 403、範圍內教練通過", async () => {
    const { ForbiddenException } =
      jest.requireActual<typeof import("@nestjs/common")>("@nestjs/common");
    await expect(
      service.assertCanWriteTrainee({ role: "pending" } as never, 9),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      service.assertCanWriteTrainee({ role: "freelanceCoach" } as never, 9),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      service.assertCanWriteTrainee({ role: "coach", coachId: 3 } as never, 9),
    ).resolves.toBeUndefined();
    expect(getCount).toHaveBeenCalledTimes(1);
  });
});
