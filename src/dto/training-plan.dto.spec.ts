/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-explicit-any, @typescript-eslint/no-this-alias, @typescript-eslint/no-require-imports -- jest mock 與假 DB 的參數為 any */
import { BadRequestException } from "@nestjs/common";
import { createAppValidationPipe } from "../utils/app-validation-pipe";
import { PlanType } from "../enums/enum-constant";
import { registerSrcAlias } from "../../test/src-alias";

registerSrcAlias();
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { TrainingPlanDto } =
  require("./training-plan.dto") as typeof import("./training-plan.dto");
type TrainingPlanDto = import("./training-plan.dto").TrainingPlanDto;

const pipe = createAppValidationPipe();
const base = {
  planType: PlanType.PrivateTraining,
  trainee: 1,
  coach: 1,
  trainingTimeSlot: [{ dayOfWeek: "Monday", start: "10:00", end: "11:00" }],
};
const run = (extra: Record<string, unknown>) =>
  pipe.transform(
    { ...base, ...extra },
    {
      type: "body",
      metatype: TrainingPlanDto,
    },
  ) as Promise<TrainingPlanDto>;

const messagesOf = async (
  extra: Record<string, unknown>,
): Promise<string[]> => {
  try {
    await run(extra);
  } catch (e) {
    expect(e).toBeInstanceOf(BadRequestException);
    const res = (e as BadRequestException).getResponse() as {
      message: string[];
    };
    return res.message;
  }
  return [];
};

describe("TrainingPlanDto.quota", () => {
  it.each([
    [1.5, "額度必須是整數"],
    [0, "額度至少為 1"],
    [1001, "額度不可超過 1000"],
    [undefined, "額度為必填"],
  ])("%s → 中文訊息", async (quota, expected) => {
    const messages = await messagesOf({ quota });
    expect(messages.some((m) => m.includes(expected))).toBe(true);
  });

  it("1000 與字串 3 可以通過", async () => {
    await expect(run({ quota: 1000 })).resolves.toMatchObject({ quota: 1000 });
    await expect(run({ quota: "3" })).resolves.toMatchObject({ quota: 3 });
  });
});
