import { createAppValidationPipe } from "../utils/app-validation-pipe";
import { AUTH_POLICY_KEY } from "../auth/auth-policy.decorator";
import {
  GUARDS_METADATA,
  HEADERS_METADATA,
  HTTP_CODE_METADATA,
  METHOD_METADATA,
  PATH_METADATA,
} from "@nestjs/common/constants";
import { BadRequestException, RequestMethod } from "@nestjs/common";
import {
  CreateFreelanceRentalDto,
  FreelanceRentalsQueryDto,
} from "../dto/freelance-rental.dto";
import { FreelanceIdParamDto } from "../dto/freelance-coach.dto";
import { AdminGuard } from "../guards/admin.guard";
import { FreelanceRentalController } from "./freelance-rental.controller";

const proto = FreelanceRentalController.prototype as unknown as Record<
  string,
  object
>;
const meta = (key: string, name: string): unknown =>
  Reflect.getMetadata(key, proto[name]);

describe("FreelanceRentalController 路由與保護", () => {
  it.each([
    ["list", RequestMethod.GET, "freelanceRentals"],
    ["create", RequestMethod.POST, "freelanceRental"],
    ["remove", RequestMethod.DELETE, "freelanceRental/:id"],
  ])(
    "%s → %s /%s，套用 AdminGuard（Cache-Control 由全域 middleware 設定）",
    (name, method, path) => {
      expect(meta(METHOD_METADATA, name)).toBe(method);
      expect(meta(PATH_METADATA, name)).toBe(path);
      expect(meta(GUARDS_METADATA, name)).toEqual([AdminGuard]);
      expect(meta(AUTH_POLICY_KEY, name)).toEqual({ kind: "admin" });
      expect(meta(HEADERS_METADATA, name)).toBeUndefined();
    },
  );

  it("A11 回 201", () => {
    expect(meta(HTTP_CODE_METADATA, "create")).toBe(201);
  });

  it("A11 回傳 service 的 { rental, checkInDeadline } 原樣", async () => {
    const result = { rental: { id: 1 }, checkInDeadline: null };
    const service = { create: jest.fn().mockResolvedValue(result) };
    const controller = new FreelanceRentalController(service as never);
    const req = { admin: { coachId: 3 } } as never;
    const out = await controller.create(
      { coachId: 7, startAt: "a", confirmStarted: true },
      req,
    );
    expect(out).toBe(result);
    expect(Object.keys(out).sort()).toEqual(["checkInDeadline", "rental"]);
    expect(service.create).toHaveBeenCalledWith(
      { coachId: 7, startAt: "a", confirmStarted: true },
      3,
    );
  });

  it("委派給 service，管理員 id 來自 req.admin", async () => {
    const service = {
      monthly: jest.fn().mockResolvedValue("m"),
      create: jest.fn().mockResolvedValue("c"),
      cancel: jest.fn().mockResolvedValue("d"),
    };
    const controller = new FreelanceRentalController(service as never);
    const req = { admin: { coachId: 3 } } as never;
    await controller.list({ month: "2026-11", after: "1234567890123_1" });
    await controller.create({ coachId: 7, startAt: "a", endAt: "b" }, req);
    await controller.remove({ id: 9 }, req);
    expect(service.monthly).toHaveBeenCalledWith("2026-11", "1234567890123_1");
    expect(service.create).toHaveBeenCalledWith(
      { coachId: 7, startAt: "a", endAt: "b" },
      3,
    );
    expect(service.cancel).toHaveBeenCalledWith(9, 3);
  });
});

describe("DTO 驗證（與 main.ts 相同的 createAppValidationPipe）", () => {
  const pipe = createAppValidationPipe();
  const run = (type: unknown, value: unknown, metatype: unknown) =>
    pipe.transform(value, {
      type: type as never,
      metatype: metatype as never,
    });
  const create = (over: Record<string, unknown>) =>
    run(
      "body",
      {
        coachId: 1,
        startAt: "2026-12-01T14:00",
        endAt: "2026-12-01T15:00",
        ...over,
      },
      CreateFreelanceRentalDto,
    );

  it("合法 body 通過；夾帶的 status 被移除", async () => {
    const result = (await create({ status: "CheckedIn" })) as object;
    expect(Object.keys(result).sort()).toEqual(["coachId", "endAt", "startAt"]);
  });

  it("endAt 為選填：缺少時通過；日期不存在但格式正確的 endAt 通過 DTO（由 service 回 INVALID_FORMAT）", async () => {
    await expect(create({ endAt: undefined })).resolves.toBeDefined();
    await expect(create({ endAt: "2026-02-30T15:00" })).resolves.toBeDefined();
  });

  it("endAt: null 或格式錯誤 → 400；夾帶的 hours 被移除", async () => {
    await expect(create({ endAt: null })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(create({ endAt: "x" })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    const result = (await create({ hours: 3 })) as object;
    expect(Object.keys(result)).not.toContain("hours");
  });

  it.each([true, false])("confirmStarted=%p 通過並保留", async (value) => {
    const result = (await create({ confirmStarted: value })) as {
      confirmStarted?: boolean;
    };
    expect(result.confirmStarted).toBe(value);
  });

  it("confirmStarted 缺少時通過（選填）", async () => {
    await expect(create({ confirmStarted: undefined })).resolves.toBeDefined();
  });

  it.each([null, "true", 1, "1", 0, [], {}])(
    "confirmStarted=%p → 400（無隱式轉換）",
    async (value) => {
      await expect(create({ confirmStarted: value })).rejects.toBeInstanceOf(
        BadRequestException,
      );
    },
  );

  it('endAt: "" → 400', async () => {
    await expect(create({ endAt: "" })).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it.each([true, [1], "1", 1.5, 0, 2147483648, null, undefined])(
    "coachId=%p → 400",
    async (coachId) => {
      await expect(create({ coachId })).rejects.toBeInstanceOf(
        BadRequestException,
      );
    },
  );

  it.each([
    null,
    123,
    [],
    {},
    "2026-12-01",
    "2026-12-01 14:00",
    "2026-12-01T14:00:00",
  ])("startAt / endAt=%p → 400", async (value) => {
    await expect(create({ startAt: value })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(create({ endAt: value })).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it(":id 非法 → 400", async () => {
    for (const id of ["0", "abc", "2147483648", "1.5", "-1"]) {
      await expect(
        run("param", { id }, FreelanceIdParamDto),
      ).rejects.toBeInstanceOf(BadRequestException);
    }
    await expect(
      run("param", { id: "12" }, FreelanceIdParamDto),
    ).resolves.toEqual({ id: 12 });
  });

  it("query：after 格式錯誤 → 400；合法的通過；month 錯誤 → 400", async () => {
    const q = (value: object) => run("query", value, FreelanceRentalsQueryDto);
    await expect(q({ after: "abc" })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(q({ after: "123_1" })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(q({ after: "1234567890123_0" })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(q({ after: null })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(q({ month: "2026-13" })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(q({ month: "1999-12" })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(q({ month: "2024-12" })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(q({ month: "2025-01" })).resolves.toEqual({
      month: "2025-01",
    });
    await expect(q({ month: "2100-12" })).resolves.toEqual({
      month: "2100-12",
    });
    // 12 位數 epoch（2001 年以前）不在支援範圍
    await expect(q({ after: "946684800000_1" })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(q({ after: "9999999999999999_1" })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(q({ after: "1735660800000_1" })).resolves.toEqual({
      after: "1735660800000_1",
    });
    await expect(q({ month: ["2026-01", "2026-02"] })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(q({ month: "" })).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      q({ month: "2026-11", after: "1234567890123_5" }),
    ).resolves.toEqual({ month: "2026-11", after: "1234567890123_5" });
    await expect(q({})).resolves.toEqual({});
  });

  it("CreateFreelanceRentalDto 沒有使用 @Type（避免 true / [1] 被轉成 1）", () => {
    expect(
      Reflect.getMetadata("class-transformer:type", CreateFreelanceRentalDto),
    ).toBeUndefined();
  });
});
