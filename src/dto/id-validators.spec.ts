import { plainToInstance } from "class-transformer";
import { validate } from "class-validator";
import { registerSrcAlias } from "../../test/src-alias";
import { MAX_DB_INT } from "./id-validators";
import { IdDto } from "./id.dto";
import {
  CreateTrainingRecordDto,
  GetTrainingRecordDto,
  UpdateTrainingRecordDto,
} from "./training-record.dto";
import { CoachDto } from "./coach.dto";

// 部分 DTO 以 `src/...` 匯入（tsconfig 的 baseUrl），jest 需要先註冊別名再載入
registerSrcAlias();
/* eslint-disable @typescript-eslint/no-require-imports */
const { OpeningCourseDto } =
  require("./opening-sourse.dto") as typeof import("./opening-sourse.dto");
const { TrainingPlanDto } =
  require("./training-plan.dto") as typeof import("./training-plan.dto");
const { TraineeDto, RegisterTraineeDto, UpdateTraineeDto } =
  require("./trainee.dto") as typeof import("./trainee.dto");
/* eslint-enable @typescript-eslint/no-require-imports */

const errorsOf = async <T extends object>(
  cls: new () => T,
  plain: Record<string, unknown>,
): Promise<string[]> =>
  (await validate(plainToInstance(cls, plain), { whitelist: true })).map(
    (e) => e.property,
  );

describe("ID 驗證（3.3.4）", () => {
  it.each(["1", "9", "2147483647", "123"])(
    "路徑 :id = %p 通過並轉成數字",
    async (id) => {
      const dto = plainToInstance(IdDto, { id });
      expect(await validate(dto)).toHaveLength(0);
      expect(dto.id).toBe(Number(id));
    },
  );

  it.each([
    "",
    " ",
    "0",
    "-1",
    "+1",
    "1.5",
    "1e2",
    "0x10",
    "01",
    "abc",
    "1 ",
    " 1",
    "2147483648",
    "99999999999999999999",
    "１２",
  ])('路徑 :id = %p → 拒絕（+"" 不會變成 0）', async (id) => {
    expect(await errorsOf(IdDto, { id })).toEqual(["id"]);
  });

  it("缺少 id → 拒絕", async () => {
    expect(await errorsOf(IdDto, {})).toEqual(["id"]);
  });

  it("上限就是 2147483647", () => {
    expect(MAX_DB_INT).toBe(2147483647);
  });

  describe("D14 query", () => {
    it.each([
      [{ trainee: "9", page: "1" }, []],
      [{ trainee: "9", page: "1000" }, []],
      [{ trainee: "9" }, ["page"]],
      [{ page: "1" }, ["trainee"]],
      [{}, ["trainee", "page"]],
      [{ trainee: "9", page: "0" }, ["page"]],
      [{ trainee: "9", page: "1001" }, ["page"]],
      [{ trainee: "9", page: "-1" }, ["page"]],
      [{ trainee: "9", page: "1.5" }, ["page"]],
      [{ trainee: "9", page: "abc" }, ["page"]],
      [{ trainee: "0", page: "1" }, ["trainee"]],
      [{ trainee: "1e2", page: "1" }, ["trainee"]],
      [{ trainee: "", page: "1" }, ["trainee"]],
    ])("%j → 錯誤欄位 %j", async (query, expected) => {
      expect(await errorsOf(GetTrainingRecordDto, query)).toEqual(expected);
    });
  });

  describe("body 的關聯 ID", () => {
    it.each([1.5, 0, -1, 2147483648, "abc", null, true])(
      "D15 trainee／trainingPlan 為 %p → 拒絕",
      async (bad) => {
        expect(
          await errorsOf(CreateTrainingRecordDto, {
            trainee: bad,
            trainingPlan: 5,
          }),
        ).toContain("trainee");
        expect(
          await errorsOf(CreateTrainingRecordDto, {
            trainee: 9,
            trainingPlan: bad,
          }),
        ).toContain("trainingPlan");
      },
    );

    it("openingCourse 允許 null 與不帶；其他非法值拒絕", async () => {
      const base = { trainee: 9, trainingPlan: 5 };
      expect(await errorsOf(CreateTrainingRecordDto, base)).toEqual([]);
      expect(
        await errorsOf(CreateTrainingRecordDto, {
          ...base,
          openingCourse: null,
        }),
      ).toEqual([]);
      expect(
        await errorsOf(CreateTrainingRecordDto, { ...base, openingCourse: 7 }),
      ).toEqual([]);
      for (const bad of [0, -1, 1.5, "x", 2147483648]) {
        expect(
          await errorsOf(CreateTrainingRecordDto, {
            ...base,
            openingCourse: bad,
          }),
        ).toEqual(["openingCourse"]);
      }
    });

    it("editor 不再屬於 DTO：不帶也沒事，帶了會被 whitelist 移除（編輯者一律取自 principal）", async () => {
      const base = { trainee: 9, trainingPlan: 5 };
      expect(await errorsOf(CreateTrainingRecordDto, base)).toEqual([]);
      for (const cls of [CreateTrainingRecordDto, UpdateTrainingRecordDto]) {
        const instance = plainToInstance(cls, { ...base, editor: 99 });
        expect(await validate(instance, { whitelist: true })).toEqual([]);
        expect(instance).not.toHaveProperty("editor");
      }
      const plan = plainToInstance(TrainingPlanDto, { editor: 99 });
      await validate(plan, { whitelist: true });
      expect(plan).not.toHaveProperty("editor");
    });

    it("D16：trainingPlan 可不帶；openingCourse 可為 null", async () => {
      expect(await errorsOf(UpdateTrainingRecordDto, {})).toEqual([]);
      expect(
        await errorsOf(UpdateTrainingRecordDto, { openingCourse: null }),
      ).toEqual([]);
      expect(
        await errorsOf(UpdateTrainingRecordDto, { trainingPlan: 0 }),
      ).toEqual(["trainingPlan"]);
    });
  });

  describe("字串長度上限", () => {
    const course = {
      name: "團課",
      dayOfWeek: "Monday",
      start: "10:00",
      end: "11:00",
      coach: 3,
    };
    it("OpeningCourseDto：合法值通過；name／start／end／note 過長拒絕", async () => {
      expect(await errorsOf(OpeningCourseDto, course)).toEqual([]);
      for (const field of ["name", "start", "end", "note"]) {
        expect(
          await errorsOf(OpeningCourseDto, {
            ...course,
            [field]: "x".repeat(1000),
          }),
        ).toEqual([field]);
      }
    });

    it("CoachDto：name 過長拒絕（含以 UTF-16 長度計會超過、以 code point 計未超過的情況不誤擋）", async () => {
      expect(
        await errorsOf(CoachDto, { name: "x".repeat(51), coachType: "Team" }),
      ).toEqual(["name"]);
      expect(
        await errorsOf(CoachDto, { name: "x".repeat(1000), coachType: "Team" }),
      ).toEqual(["name"]);
      expect(
        await errorsOf(CoachDto, { name: "😀".repeat(50), coachType: "Team" }),
      ).toEqual([]);
    });

    const trainee = { name: "學員", gender: "Male", phone: "0912-345-678" };
    it.each([TraineeDto, RegisterTraineeDto, UpdateTraineeDto])(
      "%p：name 過長拒絕",
      async (cls) => {
        expect(await errorsOf(cls, trainee)).toEqual([]);
        expect(
          await errorsOf(cls, { ...trainee, name: "x".repeat(101) }),
        ).toEqual(["name"]);
      },
    );

    it("UpdateTraineeDto：note 過長拒絕；note 100 字（前端上限）可通過（註冊不接受 note，見 trainee.dto.spec.ts）", async () => {
      expect(
        await errorsOf(UpdateTraineeDto, { ...trainee, note: "x".repeat(100) }),
      ).toEqual([]);
      expect(
        await errorsOf(UpdateTraineeDto, { ...trainee, note: "x".repeat(101) }),
      ).toEqual(["note"]);
    });

    it("RegisterTraineeDto／UpdateTraineeDto 只接受 allowlist 的欄位（socialId、id、deletedDate 被移除）", () => {
      for (const cls of [RegisterTraineeDto, UpdateTraineeDto]) {
        const instance = plainToInstance(cls, {
          ...trainee,
          socialId: "U" + "9".repeat(32),
          id: 7,
          deletedDate: "x",
          trainingPlan: [],
        });
        // whitelist 的實際移除由 ValidationPipe 負責
        return validate(instance, { whitelist: true }).then(() => {
          expect(instance).not.toHaveProperty("socialId");
          expect(instance).not.toHaveProperty("id");
          expect(instance).not.toHaveProperty("deletedDate");
          expect(instance).not.toHaveProperty("trainingPlan");
        });
      }
    });
  });
});
