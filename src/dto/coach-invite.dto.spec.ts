import { createAppValidationPipe } from "../utils/app-validation-pipe";
import { BadRequestException } from "@nestjs/common";
import {
  BindCoachDto,
  CoachIdParamDto,
  CoachInvitePreviewDto,
} from "./coach-invite.dto";

// 與 main.ts 相同的全域 ValidationPipe（createAppValidationPipe）
const pipe = createAppValidationPipe();

const body = <T>(type: new () => T, value: unknown): Promise<T> =>
  pipe.transform(value, { type: "body", metatype: type }) as Promise<T>;
const param = <T>(type: new () => T, value: unknown): Promise<T> =>
  pipe.transform(value, { type: "param", metatype: type }) as Promise<T>;
const rejects = (promise: Promise<unknown>) =>
  expect(promise).rejects.toBeInstanceOf(BadRequestException);

const TOKEN = "A".repeat(43);
const bindBody = {
  code: "abc",
  redirectUri: "https://x.test/cb",
  nonce: "n".repeat(43),
  inviteToken: TOKEN,
};

describe("CoachIdParamDto", () => {
  it.each(["1", "2147483647"])("%s 通過並轉成數字", async (id) => {
    await expect(param(CoachIdParamDto, { id })).resolves.toMatchObject({
      id: Number(id),
    });
  });

  it.each(["0", "-1", "1.5", "abc", "2147483648", ""])(
    "%p → 400",
    async (id) => {
      await rejects(param(CoachIdParamDto, { id }));
    },
  );
});

describe("CoachInvitePreviewDto", () => {
  it("43 字元 base64url 通過", async () => {
    await expect(
      body(CoachInvitePreviewDto, { inviteToken: TOKEN }),
    ).resolves.toMatchObject({ inviteToken: TOKEN });
  });

  it.each([
    "A".repeat(42),
    "A".repeat(44),
    `${"A".repeat(42)}+`,
    `${"A".repeat(42)}/`,
    `${"A".repeat(42)}=`,
    "",
  ])("%p → 400", async (inviteToken) => {
    await rejects(body(CoachInvitePreviewDto, { inviteToken }));
  });

  it("沒有 inviteToken 或型別錯誤 → 400", async () => {
    await rejects(body(CoachInvitePreviewDto, {}));
    await rejects(body(CoachInvitePreviewDto, { inviteToken: 123 }));
  });
});

describe("BindCoachDto", () => {
  it("完整欄位通過；夾帶的 socialId 被 whitelist 移除", async () => {
    const result = await body(BindCoachDto, {
      ...bindBody,
      socialId: "U" + "a".repeat(32),
    });
    expect(result).toMatchObject(bindBody);
    expect(result).not.toHaveProperty("socialId");
  });

  it.each([
    "A".repeat(42),
    "A".repeat(44),
    `${"A".repeat(42)}+`,
    `${"A".repeat(42)}=`,
  ])("inviteToken %p → 400", async (inviteToken) => {
    await rejects(body(BindCoachDto, { ...bindBody, inviteToken }));
  });

  it("缺少 code / nonce / inviteToken → 400", async () => {
    for (const key of ["code", "nonce", "inviteToken"] as const) {
      const { [key]: _omit, ...rest } = bindBody;
      void _omit;
      await rejects(body(BindCoachDto, rest));
    }
  });
});
