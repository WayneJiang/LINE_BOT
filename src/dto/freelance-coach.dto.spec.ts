import { createAppValidationPipe } from "../utils/app-validation-pipe";
import { BadRequestException } from "@nestjs/common";
import {
  BindFreelanceCoachDto,
  CreateFreelanceCoachDto,
  FreelanceIdParamDto,
  InvitePreviewDto,
  RentalsQueryDto,
  UpdateFreelanceCoachDto,
} from "./freelance-coach.dto";

// 與 main.ts 相同的全域 ValidationPipe（createAppValidationPipe）
const pipe = createAppValidationPipe();

const run = <T>(type: new () => T, value: unknown): Promise<T> =>
  pipe.transform(value, { type: "body", metatype: type }) as Promise<T>;
const param = <T>(type: new () => T, value: unknown): Promise<T> =>
  pipe.transform(value, { type: "param", metatype: type }) as Promise<T>;
const query = <T>(type: new () => T, value: unknown): Promise<T> =>
  pipe.transform(value, { type: "query", metatype: type }) as Promise<T>;

const rejects = (promise: Promise<unknown>) =>
  expect(promise).rejects.toBeInstanceOf(BadRequestException);

const emoji = (n: number): string => "\u{1F600}".repeat(n);

describe("FreelanceIdParamDto", () => {
  it.each(["1", "2147483647"])("%s 通過並轉成數字", async (id) => {
    await expect(param(FreelanceIdParamDto, { id })).resolves.toMatchObject({
      id: Number(id),
    });
  });

  it.each(["0", "-1", "1.5", "abc", "2147483648", "", "1e3x"])(
    "%p → 400",
    async (id) => {
      await rejects(param(FreelanceIdParamDto, { id }));
    },
  );
});

describe("CreateFreelanceCoachDto", () => {
  it("name 剛好 50 個 code point（含 emoji）通過；51 個被拒絕（不靜默截斷）", async () => {
    await expect(
      run(CreateFreelanceCoachDto, { name: emoji(50) }),
    ).resolves.toMatchObject({ name: emoji(50) });
    await rejects(run(CreateFreelanceCoachDto, { name: emoji(51) }));
    await rejects(run(CreateFreelanceCoachDto, { name: "a".repeat(51) }));
  });

  it("含空白的超長輸入也被拒絕：50 個字加上「 b」", async () => {
    await rejects(
      run(CreateFreelanceCoachDto, { name: `${"a".repeat(50)} b` }),
    );
  });

  it("清洗後為空的 name（空白、控制字元、零寬、BiDi）→ 400", async () => {
    for (const name of ["", "   ", "​‮  ", "\n\t", "‍"]) {
      await rejects(run(CreateFreelanceCoachDto, { name }));
    }
  });

  it("name 非字串（數字、null、物件、陣列）→ 400", async () => {
    for (const name of [123, null, {}, ["a"], true]) {
      await rejects(run(CreateFreelanceCoachDto, { name }));
    }
    await rejects(run(CreateFreelanceCoachDto, {}));
  });

  it("note：省略、空字串、剛好 200 通過；201、null、非字串 → 400", async () => {
    await expect(
      run(CreateFreelanceCoachDto, { name: "a" }),
    ).resolves.toBeDefined();
    await expect(
      run(CreateFreelanceCoachDto, { name: "a", note: "" }),
    ).resolves.toBeDefined();
    await expect(
      run(CreateFreelanceCoachDto, { name: "a", note: "字".repeat(200) }),
    ).resolves.toBeDefined();
    await rejects(
      run(CreateFreelanceCoachDto, { name: "a", note: "字".repeat(201) }),
    );
    await rejects(run(CreateFreelanceCoachDto, { name: "a", note: null }));
    await rejects(run(CreateFreelanceCoachDto, { name: "a", note: 5 }));
  });

  it("清洗：移除控制字元與換行、trim；多餘的欄位被 whitelist 移除", async () => {
    const dto = await run(CreateFreelanceCoachDto, {
      name: "  小‮明\n ",
      note: "備註​",
      socialId: "U".padEnd(33, "a"),
    });
    expect(dto).toMatchObject({ name: "小明", note: "備註" });
    expect(dto).not.toHaveProperty("socialId");
  });
});

describe("UpdateFreelanceCoachDto", () => {
  it("空物件通過（欄位皆為選填）", async () => {
    await expect(run(UpdateFreelanceCoachDto, {})).resolves.toBeDefined();
  });

  it("name: null / note: null → 400（不會通過到 NOT NULL 違反）", async () => {
    await rejects(run(UpdateFreelanceCoachDto, { name: null }));
    await rejects(run(UpdateFreelanceCoachDto, { note: null }));
  });

  it("name 空字串或清洗後為空 → 400；note 空字串通過", async () => {
    await rejects(run(UpdateFreelanceCoachDto, { name: "" }));
    await rejects(run(UpdateFreelanceCoachDto, { name: "​" }));
    await expect(
      run(UpdateFreelanceCoachDto, { note: "" }),
    ).resolves.toMatchObject({ note: "" });
  });

  it("超長 → 400", async () => {
    await rejects(run(UpdateFreelanceCoachDto, { name: "a".repeat(51) }));
    await rejects(run(UpdateFreelanceCoachDto, { note: "a".repeat(201) }));
  });
});

describe("RentalsQueryDto.month", () => {
  it.each([undefined, "2026-01", "2026-12", "2000-01", "2100-12"])(
    "%p 通過",
    async (month) => {
      await expect(query(RentalsQueryDto, { month })).resolves.toBeDefined();
    },
  );

  it.each([
    "2026-00",
    "2026-13",
    "2026-1",
    "26-01",
    "2026/01",
    "",
    "2026-01-01",
  ])("%p → 400", async (month) => {
    await rejects(query(RentalsQueryDto, { month }));
  });

  it("month: null → 400", async () => {
    await rejects(query(RentalsQueryDto, { month: null }));
  });
});

describe("inviteToken（InvitePreviewDto / BindFreelanceCoachDto）", () => {
  const ok = "A".repeat(43);
  const bind = {
    code: "abc",
    redirectUri: "https://x.test/cb",
    nonce: "n".repeat(43),
  };

  it("43 字元 base64url 通過", async () => {
    await expect(
      run(InvitePreviewDto, { inviteToken: ok }),
    ).resolves.toBeDefined();
    await expect(
      run(BindFreelanceCoachDto, {
        ...bind,
        inviteToken: `${"a-_".repeat(14)}a`,
      }),
    ).resolves.toBeDefined();
  });

  it.each([
    "A".repeat(42),
    "A".repeat(44),
    `${"A".repeat(42)}+`,
    `${"A".repeat(42)}/`,
    `${"A".repeat(42)}=`,
    "",
    ` ${"A".repeat(42)}`,
  ])("%p → 400", async (inviteToken) => {
    await rejects(run(InvitePreviewDto, { inviteToken }));
    await rejects(run(BindFreelanceCoachDto, { ...bind, inviteToken }));
  });

  it("綁定缺少授權碼相關欄位 → 400", async () => {
    await rejects(run(BindFreelanceCoachDto, { inviteToken: ok }));
    await rejects(
      run(BindFreelanceCoachDto, { ...bind, code: "", inviteToken: ok }),
    );
  });
});
