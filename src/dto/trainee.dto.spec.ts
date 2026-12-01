import { createAppValidationPipe } from "../utils/app-validation-pipe";
import { BadRequestException } from "@nestjs/common";
import {
  RegisterTraineeDto,
  TraineeDto,
  UpdateTraineeDto,
} from "./trainee.dto";

// 與 main.ts 相同的全域 ValidationPipe（createAppValidationPipe）
const pipe = createAppValidationPipe();
const run = <T>(metatype: new () => T, value: unknown): Promise<T> =>
  pipe.transform(value, { type: "body", metatype }) as Promise<T>;
const rejects = (promise: Promise<unknown>) =>
  expect(promise).rejects.toBeInstanceOf(BadRequestException);

describe("UpdateTraineeDto（D11 部分更新）", () => {
  it("空物件通過（所有欄位都可不帶）", async () => {
    await expect(run(UpdateTraineeDto, {})).resolves.toEqual({});
  });

  it("只帶 note 通過", async () => {
    await expect(run(UpdateTraineeDto, { note: "x" })).resolves.toMatchObject({
      note: "x",
    });
  });

  it("有帶的欄位仍要通過格式檢查", async () => {
    await rejects(run(UpdateTraineeDto, { phone: "0912345678" }));
    await rejects(run(UpdateTraineeDto, { gender: "Other" }));
    await rejects(run(UpdateTraineeDto, { name: "" }));
    await rejects(run(UpdateTraineeDto, { name: "a".repeat(101) }));
    await rejects(run(UpdateTraineeDto, { height: 50 }));
  });

  it("null 不驗證（service 不會寫入 null）", async () => {
    await expect(
      run(UpdateTraineeDto, { name: null, phone: null }),
    ).resolves.toBeDefined();
  });

  it("不接受 socialId、id（whitelist 移除）", async () => {
    const dto = await run(UpdateTraineeDto, {
      note: "x",
      socialId: "U1",
      id: 3,
    });
    expect(dto).not.toHaveProperty("socialId");
    expect(dto).not.toHaveProperty("id");
  });
});

describe("TraineeDto（建立）仍要求必填欄位", () => {
  it("缺少 name、gender、phone → 400", async () => {
    await rejects(run(TraineeDto, {}));
  });
});

describe("文字清理與 note／lineDisplayName 規則（trainee-form-redesign 4.7）", () => {
  const registerBody = {
    name: "學員",
    gender: "Male",
    phone: "0912-345-678",
  };

  it("D11 沒帶 note、name → 維持 undefined，不寫入", async () => {
    const dto = await run(UpdateTraineeDto, {});
    expect(dto.note).toBeUndefined();
    expect(dto.name).toBeUndefined();
  });

  it("D11 { note: null } → 維持 null", async () => {
    const dto = await run(UpdateTraineeDto, { note: null });
    expect(dto.note).toBeNull();
  });

  it.each([
    ["note 為數字", { note: 123 }],
    ["name 為物件", { name: {} }],
    ["phone 為陣列", { phone: [] }],
  ])("%s → 400（原樣交給 @IsString）", async (_n, payload) => {
    await rejects(run(UpdateTraineeDto, payload));
  });

  it("name 只含不可見字元 → 清理後為空 → 400", async () => {
    await rejects(run(UpdateTraineeDto, { name: "\u200B\u200E \u202E" }));
    await rejects(run(RegisterTraineeDto, { ...registerBody, name: "\u200B" }));
  });

  it("name 前後空白與零寬字元被清理", async () => {
    const dto = await run(UpdateTraineeDto, { name: " \u200B小明\u200B " });
    expect(dto.name).toBe("小明");
  });

  it("phone 含零寬字元，清理後通過", async () => {
    const dto = await run(UpdateTraineeDto, { phone: "0912\u200B-345-678" });
    expect(dto.phone).toBe("0912-345-678");
  });

  it("note 保留換行、移除控制字元（含 U+202E）", async () => {
    const dto = await run(UpdateTraineeDto, {
      note: "第一行\r\n第二\u202E行\u0007",
    });
    expect(dto.note).toBe("第一行\n第二行");
  });

  it("note 超過 100 個 UTF-16 字元 → 400；剛好 100 通過", async () => {
    await rejects(run(UpdateTraineeDto, { note: "x".repeat(101) }));
    await expect(
      run(UpdateTraineeDto, { note: "x".repeat(100) }),
    ).resolves.toBeDefined();
  });

  it("note 可清空", async () => {
    const dto = await run(UpdateTraineeDto, { note: "" });
    expect(dto.note).toBe("");
  });

  it.each([
    ["字串", "備註"],
    ["空字串", ""],
    ["null", null],
  ])("註冊帶 note（%s）→ 400「註冊資料不可包含備註」", async (_n, note) => {
    await expect(
      run(RegisterTraineeDto, { ...registerBody, note }),
    ).rejects.toMatchObject({
      response: { message: ["註冊資料不可包含備註"] },
    });
  });

  it("註冊帶 lineDisplayName → 400", async () => {
    await rejects(
      run(RegisterTraineeDto, { ...registerBody, lineDisplayName: "名稱" }),
    );
    await rejects(
      run(RegisterTraineeDto, { ...registerBody, lineDisplayName: null }),
    );
  });

  it("D11 帶 lineDisplayName → 400", async () => {
    await rejects(run(UpdateTraineeDto, { lineDisplayName: "名稱" }));
    await rejects(run(UpdateTraineeDto, { lineDisplayName: null }));
  });

  it("註冊正常資料通過，結果沒有 note、lineDisplayName", async () => {
    const dto = await run(RegisterTraineeDto, registerBody);
    expect(dto.note).toBeUndefined();
    expect(dto.lineDisplayName).toBeUndefined();
    expect(dto.name).toBe("學員");
  });
});

describe("姓名填充字元、IsAbsent 邊界、清理與驗證的順序", () => {
  const base = { name: "學員", gender: "Male", phone: "0912-345-678" };

  it("姓名只有填充字元（ㅤ）→ 400", async () => {
    await rejects(run(UpdateTraineeDto, { name: "\u3164" }));
    await rejects(run(RegisterTraineeDto, { ...base, name: "\u2800\u115F" }));
  });

  it("姓名中的填充字元被移除", async () => {
    const dto = await run(UpdateTraineeDto, { name: "小\u3164明" });
    expect(dto.name).toBe("小明");
  });

  it("先清理再驗證長度：100 字加上零寬字元通過，101 字拒絕", async () => {
    await expect(
      run(UpdateTraineeDto, { name: "x".repeat(100) + "\u200B\u200B" }),
    ).resolves.toBeDefined();
    await rejects(run(UpdateTraineeDto, { name: "x".repeat(101) }));
  });

  it.each([null, "", 0, false, {}, []])(
    "IsAbsent：lineDisplayName 為 %j → 400（註冊與 D11）",
    async (value) => {
      await rejects(
        run(RegisterTraineeDto, { ...base, lineDisplayName: value }),
      );
      await rejects(run(UpdateTraineeDto, { lineDisplayName: value }));
    },
  );

  it.each([0, false, {}, []])("註冊帶 note 為 %j → 400", async (value) => {
    await rejects(run(RegisterTraineeDto, { ...base, note: value }));
  });
});

describe("UpdateTraineeDto：null、前後空白、astral 字元的長度", () => {
  it("所有欄位為 null 時被 @IsOptional 略過", async () => {
    await expect(
      run(UpdateTraineeDto, {
        name: null,
        gender: null,
        phone: null,
        note: null,
        birthday: null,
        height: null,
        weight: null,
      }),
    ).resolves.toBeDefined();
  });

  it("note 去掉前後空白後剛好 100 字 → 通過", async () => {
    const dto = await run(UpdateTraineeDto, {
      note: "  " + "x".repeat(100) + "  ",
    });
    expect(dto.note).toBe("x".repeat(100));
  });

  it("astral emoji：class-validator 的 MaxLength 以 code point 計數；101 個 → 400，100 個通過（前端以 UTF-16 計，只會更嚴格）", async () => {
    const emoji = "\u{1F600}";
    await rejects(run(UpdateTraineeDto, { name: emoji.repeat(101) }));
    await rejects(run(UpdateTraineeDto, { note: emoji.repeat(101) }));
    await expect(
      run(UpdateTraineeDto, {
        name: emoji.repeat(100),
        note: emoji.repeat(100),
      }),
    ).resolves.toBeDefined();
  });
});
