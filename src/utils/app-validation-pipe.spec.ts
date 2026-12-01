import { ArgumentMetadata, BadRequestException } from "@nestjs/common";
import * as fs from "fs";
import * as path from "path";
import { BindCoachDto } from "../dto/coach-invite.dto";
import { CoachDto } from "../dto/coach.dto";
import {
  BindFreelanceCoachDto,
  CreateFreelanceCoachDto,
  FreelanceIdParamDto,
  UpdateFreelanceCoachDto,
} from "../dto/freelance-coach.dto";
import { CreateFreelanceRentalDto } from "../dto/freelance-rental.dto";
import { IdDto } from "../dto/id.dto";
import { LineLoginDto } from "../dto/line-login.dto";
import { TraineeDto, UpdateTraineeDto } from "../dto/trainee.dto";
import {
  CreateTrainingRecordDto,
  GetTrainingRecordDto,
} from "../dto/training-record.dto";
import { registerSrcAlias } from "../../test/src-alias";
import { DayOfWeek, PlanType } from "../enums/enum-constant";
import {
  SYSTEM_DTOS,
  createAppValidationPipe,
  isSystemDto,
} from "./app-validation-pipe";

// 部分 DTO 以 `src/...` 匯入，載入前先註冊別名（import 會被提升，這兩個 DTO 改用 require）
registerSrcAlias();
/* eslint-disable @typescript-eslint/no-require-imports */
const { OpeningCourseDto } =
  require("../dto/opening-sourse.dto") as typeof import("../dto/opening-sourse.dto");
const { TrainingPlanDto } =
  require("../dto/training-plan.dto") as typeof import("../dto/training-plan.dto");
/* eslint-enable @typescript-eslint/no-require-imports */

const pipe = createAppValidationPipe();
const body = (metatype: ArgumentMetadata["metatype"]): ArgumentMetadata => ({
  type: "body",
  metatype,
});

/** 取得被拒絕時的 message 陣列 */
async function messagesOf(
  value: unknown,
  metatype: ArgumentMetadata["metatype"],
  type: ArgumentMetadata["type"] = "body",
): Promise<string[]> {
  try {
    await pipe.transform(value, { type, metatype });
  } catch (e) {
    expect(e).toBeInstanceOf(BadRequestException);
    const res = (e as BadRequestException).getResponse() as {
      statusCode: number;
      message: string[];
      error: string;
    };
    expect(res.statusCode).toBe(400);
    expect(res.error).toBe("Bad Request");
    return res.message;
  }
  throw new Error("expected validation to fail");
}

const slot = (start = "09:00", end = "10:00") => ({
  dayOfWeek: DayOfWeek.Monday,
  start,
  end,
});
const plan = (extra: Record<string, unknown> = {}) => ({
  planType: PlanType.PrivateTraining,
  quota: 10,
  trainee: 1,
  coach: 2,
  trainingTimeSlot: [slot()],
  ...extra,
});

describe("AppValidationPipe：中文訊息", () => {
  it("手寫訊息生效（電話、生日、身高）", async () => {
    const out = await messagesOf(
      { name: "a", gender: "Male", phone: "123", birthday: "x", height: 5 },
      TraineeDto,
    );
    expect(out).toEqual(
      expect.arrayContaining([
        "電話格式須為 0912-345-678",
        "生日格式須為 YYYY-MM-DD",
        "身高須介於 100 到 250 公分",
      ]),
    );
  });

  it("必填欄位空值（undefined、空字串）→ 「為必填」，且每個欄位只有 1 則訊息", async () => {
    const out = await messagesOf({ name: "", phone: "" }, TraineeDto);
    expect(out).toEqual(["名稱為必填", "性別為必填", "電話為必填"]);
    expect(await messagesOf({}, CoachDto)).toEqual([
      "名稱為必填",
      "教練類型為必填",
    ]);
  });

  it("數字與外鍵欄位缺少時也是「為必填」", async () => {
    expect(await messagesOf({}, GetTrainingRecordDto, "query")).toEqual([
      "學員為必填",
      "頁碼為必填",
    ]);
    const out = await messagesOf(
      { planType: PlanType.PrivateTraining, trainingTimeSlot: [slot()] },
      TrainingPlanDto,
    );
    expect(out).toEqual(
      expect.arrayContaining(["堂數為必填", "學員為必填", "教練為必填"]),
    );
    expect(await messagesOf({}, CreateFreelanceRentalDto)).toEqual([
      "教練為必填",
      "開始時間為必填",
    ]);
  });

  it("型別錯誤與範圍錯誤各只回報一則", async () => {
    expect(
      await messagesOf(
        { name: 5, gender: "Male", phone: "0912-345-678" },
        TraineeDto,
      ),
    ).toEqual(["名稱格式不正確"]);
    expect(
      await messagesOf(
        { name: "x".repeat(101), gender: "Male", phone: "0912-345-678" },
        TraineeDto,
      ),
    ).toEqual(["名稱超出允許範圍"]);
  });

  it("陣列元素錯誤顯示為「第 N 筆」（index 0 → 第 1 筆）", async () => {
    const out = await messagesOf(
      plan({
        trainingTimeSlot: [
          { ...slot(), start: undefined },
          slot(),
          { ...slot(), end: "" },
        ],
      }),
      TrainingPlanDto,
    );
    expect(out).toEqual([
      "訓練時段第 1 筆：開始時間為必填",
      "訓練時段第 3 筆：結束時間為必填",
    ]);
  });

  it("trainingTimeSlot：50 筆通過，51 筆被拒，訊息為中文", async () => {
    const make = (n: number) =>
      plan({ trainingTimeSlot: Array.from({ length: n }, () => slot()) });
    await expect(
      pipe.transform(make(50), body(TrainingPlanDto)),
    ).resolves.toBeDefined();
    expect(await messagesOf(make(51), TrainingPlanDto)).toEqual([
      "訓練時段最多 50 筆",
    ]);
  });

  it("備註的既有中文訊息保留", async () => {
    expect(
      await messagesOf(plan({ note: "a\u0007b" }), TrainingPlanDto),
    ).toEqual(["備註不可包含控制字元或隱形字元"]);
  });

  it("非陣列的 trainingTimeSlot 與夾帶未宣告的欄位：不洩漏屬性名稱", async () => {
    const out = await messagesOf(
      plan({ trainingTimeSlot: "x" }),
      TrainingPlanDto,
    );
    expect(out.join()).not.toContain("trainingTimeSlot");
    // whitelist 會直接移除未宣告的欄位（含中文屬性），不是錯誤
    const ok = (await pipe.transform(
      { ...plan(), 惡意欄位: 1 },
      body(TrainingPlanDto),
    )) as Record<string, unknown>;
    expect(ok).not.toHaveProperty("惡意欄位");
  });

  it("UpdateTraineeDto：全部不帶可通過，有帶才驗證", async () => {
    await expect(
      pipe.transform({}, body(UpdateTraineeDto)),
    ).resolves.toBeDefined();
    expect(await messagesOf({ phone: "1" }, UpdateTraineeDto)).toEqual([
      "電話格式須為 0912-345-678",
    ]);
  });

  it("OpeningCourseDto、CreateTrainingRecordDto 也只輸出中文", async () => {
    const out = [
      ...(await messagesOf({ dayOfWeek: "x", coach: "abc" }, OpeningCourseDto)),
      ...(await messagesOf(
        { trainee: 0, trainingPlan: "x", openingCourse: 1.5 },
        CreateTrainingRecordDto,
      )),
    ];
    for (const m of out) expect(m).toMatch(/[㐀-鿿]/);
  });
});

describe("AppValidationPipe：英文預設片語與輸入值不外洩", () => {
  const PHRASES = [
    "must be",
    "should not be empty",
    "must match",
    "must not be greater than",
    "must not be less than",
    "must be shorter than",
    "must be one of",
    "should not exist",
  ];
  const secret = "SECRET-" + "v".repeat(12);

  it("各種錯誤輸入的輸出都不含英文片語、輸入值或 regex", async () => {
    const cases: [unknown, ArgumentMetadata["metatype"]][] = [
      [
        {
          name: secret.repeat(20),
          gender: secret,
          phone: secret,
          birthday: secret,
          height: secret,
          weight: secret,
          note: secret.repeat(20),
        },
        TraineeDto,
      ],
      [{ name: secret, coachType: secret }, CoachDto],
      [
        plan({
          planType: secret,
          quota: secret,
          trainee: secret,
          coach: secret,
          trainingTimeSlot: [
            { dayOfWeek: secret, start: secret.repeat(5), end: 1 },
          ],
          note: secret.repeat(50),
        }),
        TrainingPlanDto,
      ],
      [
        { name: secret, dayOfWeek: secret, start: 1, end: 2, coach: secret },
        OpeningCourseDto,
      ],
      [
        {
          coachId: secret,
          startAt: secret,
          endAt: secret,
          confirmStarted: secret,
        },
        CreateFreelanceRentalDto,
      ],
    ];
    for (const [value, metatype] of cases) {
      const out = (await messagesOf(value, metatype)).join("\n");
      expect(out).toMatch(/[㐀-鿿]/);
      expect(out).not.toContain(secret);
      expect(out).not.toMatch(/\^|\$\/|\\d/);
      for (const p of PHRASES) expect(out).not.toContain(p);
      expect(out).not.toMatch(/\b(must|should)\b/);
    }
  });

  it("DTO 原始碼沒有使用 $value／$target／$property／$constraint", () => {
    const dir = path.join(__dirname, "../dto");
    for (const f of fs
      .readdirSync(dir)
      .filter((n) => n.endsWith(".ts") && !n.endsWith(".spec.ts"))) {
      const src = fs.readFileSync(path.join(dir, f), "utf8");
      expect(src).not.toMatch(/\$(value|target|property|constraint\d?)/);
    }
  });
});

describe("AppValidationPipe：系統 DTO", () => {
  const GENERIC = ["請求參數無效"];

  it.each([
    ["空物件", {}],
    ["陣列", []],
    ["null", null],
    ["數字", 42],
    ["字串", "x"],
    ["缺欄位與超長", { code: "x".repeat(1000), redirectUri: 1 }],
  ])("LineLoginDto：payload 為%s → 通用訊息", async (_n, value) => {
    expect(await messagesOf(value, LineLoginDto)).toEqual(GENERIC);
  });

  it("子類別（BindCoachDto、BindFreelanceCoachDto）也視為系統 DTO，且不洩漏 inviteToken 的格式", async () => {
    expect(await messagesOf({ inviteToken: "bad" }, BindCoachDto)).toEqual(
      GENERIC,
    );
    expect(
      await messagesOf({ inviteToken: "bad" }, BindFreelanceCoachDto),
    ).toEqual(GENERIC);
    expect(isSystemDto(BindCoachDto)).toBe(true);
  });

  it("路徑參數 IdDto／FreelanceIdParamDto → 通用訊息", async () => {
    expect(await messagesOf({ id: "abc" }, IdDto, "param")).toEqual(GENERIC);
    expect(await messagesOf({}, FreelanceIdParamDto, "param")).toEqual(GENERIC);
  });

  it("業務 DTO 不是系統 DTO", () => {
    for (const dto of [
      TraineeDto,
      CoachDto,
      TrainingPlanDto,
      OpeningCourseDto,
    ]) {
      expect(isSystemDto(dto)).toBe(false);
      expect(SYSTEM_DTOS.has(dto)).toBe(false);
    }
  });

  it("合法的系統 DTO payload 照常通過", async () => {
    await expect(
      pipe.transform({ id: "5" }, { type: "param", metatype: IdDto }),
    ).resolves.toMatchObject({ id: 5 });
  });
});

describe("AppValidationPipe：trainingTimeSlot 與計畫類型", () => {
  const flex = (extra: Record<string, unknown> = {}) => {
    const { trainingTimeSlot: _omit, ...rest } = plan();
    void _omit;
    return { ...rest, planType: PlanType.FlexPrivate, ...extra };
  };

  it("FlexPrivate 不帶或帶 [] 通過", async () => {
    await expect(
      pipe.transform(flex(), body(TrainingPlanDto)),
    ).resolves.toBeDefined();
    await expect(
      pipe.transform(flex({ trainingTimeSlot: [] }), body(TrainingPlanDto)),
    ).resolves.toBeDefined();
  });

  it("FlexPrivate 帶 50 筆通過、51 筆回 400（service 只要有帶就會儲存）", async () => {
    const make = (n: number) => Array.from({ length: n }, () => slot());
    await expect(
      pipe.transform(
        flex({ trainingTimeSlot: make(50) }),
        body(TrainingPlanDto),
      ),
    ).resolves.toBeDefined();
    expect(
      await messagesOf(flex({ trainingTimeSlot: make(51) }), TrainingPlanDto),
    ).toEqual(["訓練時段最多 50 筆"]);
  });

  it("FlexPrivate 帶格式錯誤的時段回 400；非陣列也回 400", async () => {
    expect(
      await messagesOf(
        flex({ trainingTimeSlot: [{ ...slot(), start: undefined }] }),
        TrainingPlanDto,
      ),
    ).toEqual(["訓練時段第 1 筆：開始時間為必填"]);
    expect(
      (await messagesOf(flex({ trainingTimeSlot: "x" }), TrainingPlanDto))
        .length,
    ).toBe(1);
    expect(
      (await messagesOf(flex({ trainingTimeSlot: null }), TrainingPlanDto))
        .length,
    ).toBe(1);
  });

  it("需要時段的計畫類型不帶時仍是必填", async () => {
    const { trainingTimeSlot: _omit, ...rest } = plan();
    void _omit;
    expect(await messagesOf(rest, TrainingPlanDto)).toEqual(["訓練時段為必填"]);
  });
});

describe("AppValidationPipe：body 頂層必須是物件", () => {
  it.each([
    ["空陣列", []],
    ["含物件的陣列", [{ name: "x" }]],
    ["null", null],
    ["數字", 5],
    ["字串", "s"],
    ["布林", true],
  ])(
    "全選填的 DTO（UpdateFreelanceCoachDto）收到%s → 400 通用訊息",
    async (_n, v) => {
      expect(await messagesOf(v, UpdateFreelanceCoachDto)).toEqual([
        "請求參數無效",
      ]);
      expect(await messagesOf(v, UpdateTraineeDto)).toEqual(["請求參數無效"]);
    },
  );

  it("全選填的 DTO 收到 {} 或沒有 body（undefined）仍通過", async () => {
    await expect(
      pipe.transform({}, body(UpdateFreelanceCoachDto)),
    ).resolves.toBeDefined();
    await expect(
      pipe.transform(undefined, body(UpdateFreelanceCoachDto)),
    ).resolves.toBeDefined();
  });

  it("非 DTO 類別（例如 webhook 的 interface 為 Object）與非 body 參數不受影響", async () => {
    await expect(pipe.transform([1, 2], body(Object))).resolves.toEqual([1, 2]);
    await expect(pipe.transform({ events: [] }, body(Object))).resolves.toEqual(
      { events: [] },
    );
  });
});

describe("AppValidationPipe：名稱與備註長度的訊息一致", () => {
  it("CoachDto、自由教練的名稱／備註超長 → 「超出允許範圍」", async () => {
    expect(
      await messagesOf({ name: "名".repeat(51), coachType: "Team" }, CoachDto),
    ).toEqual(["名稱超出允許範圍"]);
    expect(
      await messagesOf({ name: "x".repeat(51) }, CreateFreelanceCoachDto),
    ).toEqual(["名稱超出允許範圍"]);
    expect(
      await messagesOf(
        { name: "ok", note: "x".repeat(201) },
        CreateFreelanceCoachDto,
      ),
    ).toEqual(["備註超出允許範圍"]);
    expect(
      await messagesOf({ name: "x".repeat(51) }, UpdateFreelanceCoachDto),
    ).toEqual(["名稱超出允許範圍"]);
    expect(
      await messagesOf({ note: "x".repeat(201) }, UpdateFreelanceCoachDto),
    ).toEqual(["備註超出允許範圍"]);
  });
});

describe("AppValidationPipe：基本行為不變", () => {
  it("whitelist 與 transform 仍然有效", async () => {
    const out = (await pipe.transform(
      {
        name: "a",
        gender: "Male",
        phone: "0912-345-678",
        height: "170",
        socialId: "x",
      },
      body(TraineeDto),
    )) as Record<string, unknown>;
    expect(out.height).toBe(170);
    expect(out).not.toHaveProperty("socialId");
  });
});

describe("AppValidationPipe：trainingTimeSlot 元素與放大攻擊", () => {
  const withSlots = (trainingTimeSlot: unknown) => plan({ trainingTimeSlot });

  it.each([
    ["[[]]", [[]]],
    ["[null]", [null]],
    ["[123]", [123]],
    ["['x']", ["x"]],
  ])("元素不是物件 %s → 400", async (_n, slots) => {
    const out = await messagesOf(withSlots(slots), TrainingPlanDto);
    expect(out.length).toBeGreaterThan(0);
    for (const m of out) expect(m).toMatch(/[㐀-鿿]/);
  });

  it("5000 層巢狀陣列 → 400，不是 500", async () => {
    let nested: unknown[] = [];
    for (let i = 0; i < 5000; i++) nested = [nested];
    const out = await messagesOf(withSlots(nested), TrainingPlanDto);
    expect(out.length).toBeGreaterThan(0);
  });

  it("34000 個 {} → 400，訊息含「訓練時段最多 50 筆」", async () => {
    const out = await messagesOf(
      withSlots(Array.from({ length: 34000 }, () => ({}))),
      TrainingPlanDto,
    );
    expect(out).toContain("訓練時段最多 50 筆");
    expect(out).not.toEqual(["請求參數無效"]);
  });

  it("時段裡未宣告的欄位會被移除", async () => {
    const out = (await pipe.transform(
      withSlots([{ ...slot(), extra: "x", 惡意: 1 }]),
      body(TrainingPlanDto),
    )) as { trainingTimeSlot: Record<string, unknown>[] };
    expect(out.trainingTimeSlot[0]).not.toHaveProperty("extra");
    expect(out.trainingTimeSlot[0]).not.toHaveProperty("惡意");
    expect(out.trainingTimeSlot[0].start).toBe("09:00");
  });

  it.each([
    PlanType.PrivateTraining,
    PlanType.SemiPrivate,
    PlanType.GroupFitness,
  ])("%s 送 [] → 400「訓練時段為必填」", async (planType) => {
    expect(
      await messagesOf(
        plan({ planType, trainingTimeSlot: [] }),
        TrainingPlanDto,
      ),
    ).toEqual(["訓練時段為必填"]);
  });

  it("FlexPrivate 送 [] 仍通過", async () => {
    await expect(
      pipe.transform(
        plan({ planType: PlanType.FlexPrivate, trainingTimeSlot: [] }),
        body(TrainingPlanDto),
      ),
    ).resolves.toBeDefined();
  });
});

describe("AppValidationPipe：完全沒有 body", () => {
  it("必填的業務 DTO 與系統 DTO 收到 undefined → 400", async () => {
    await expect(
      pipe.transform(undefined, body(CoachDto)),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      pipe.transform(undefined, body(LineLoginDto)),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(await messagesOf(undefined, LineLoginDto)).toEqual(["請求參數無效"]);
    expect(await messagesOf(undefined, CoachDto)).toEqual([
      "名稱為必填",
      "教練類型為必填",
    ]);
  });
});
