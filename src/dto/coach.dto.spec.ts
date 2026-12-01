import { createAppValidationPipe } from "../utils/app-validation-pipe";
import { BadRequestException } from "@nestjs/common";
import { CoachType } from "../enums/enum-constant";
import { NAME_MAX } from "../utils/sanitize-text";
import { CoachDto } from "./coach.dto";

// 與 main.ts 相同的全域 ValidationPipe（createAppValidationPipe）
const pipe = createAppValidationPipe();
const run = (value: unknown): Promise<CoachDto> =>
  pipe.transform(value, {
    type: "body",
    metatype: CoachDto,
  }) as Promise<CoachDto>;
const rejects = (promise: Promise<unknown>) =>
  expect(promise).rejects.toBeInstanceOf(BadRequestException);

describe("CoachDto", () => {
  it("去除前後空白，保留字中的空白", async () => {
    await expect(
      run({ name: "  小 明  ", coachType: CoachType.Team }),
    ).resolves.toMatchObject({ name: "小 明" });
  });

  it("移除控制字元、零寬與 BiDi 字元", async () => {
    await expect(
      run({ name: "小​明‮\n", coachType: CoachType.Team }),
    ).resolves.toMatchObject({ name: "小明" });
  });

  it("清洗後為空（空白、控制字元、零寬）→ 400", async () => {
    for (const name of ["", "   ", "​‮ ", "\n\t"]) {
      await rejects(run({ name, coachType: CoachType.Team }));
    }
  });

  it("剛好 NAME_MAX 個 code point（含 emoji）通過；多一個被拒絕（不靜默截斷）", async () => {
    const emoji = "\u{1F600}";
    await expect(
      run({ name: emoji.repeat(NAME_MAX), coachType: CoachType.Team }),
    ).resolves.toMatchObject({ name: emoji.repeat(NAME_MAX) });
    await rejects(
      run({ name: emoji.repeat(NAME_MAX + 1), coachType: CoachType.Team }),
    );
    await rejects(
      run({ name: "a".repeat(NAME_MAX + 1), coachType: CoachType.Team }),
    );
  });

  it("超過清洗上限（UTF-16 長度 NAME_MAX * 2）→ 不清洗，原樣被 MaxLength 拒絕", async () => {
    // 即使清洗後只有 1 個字，超長的原始輸入也直接拒絕（不做昂貴的正規化）
    await rejects(
      run({
        name: " ".repeat(NAME_MAX * 2) + "明",
        coachType: CoachType.Team,
      }),
    );
    // 剛好在上限內仍會清洗
    await expect(
      run({
        name: " ".repeat(NAME_MAX * 2 - 1) + "明",
        coachType: CoachType.Team,
      }),
    ).resolves.toMatchObject({ name: "明" });
  });

  it("name 不是字串 → 400", async () => {
    await rejects(run({ name: 123, coachType: CoachType.Team }));
    await rejects(run({ coachType: CoachType.Team }));
  });

  it("coachType 不合法 → 400；夾帶的 socialId 被 whitelist 移除", async () => {
    await rejects(run({ name: "A", coachType: "Boss" }));
    const result = await run({
      name: "A",
      coachType: CoachType.Team,
      socialId: "U" + "a".repeat(32),
    });
    expect(result).not.toHaveProperty("socialId");
  });
});
