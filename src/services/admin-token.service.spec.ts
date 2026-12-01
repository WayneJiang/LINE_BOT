import { InternalServerErrorException, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { createHmac } from "crypto";
import { Repository } from "typeorm";
import { Coach } from "../entities/coach.entity";
import { CoachType } from "../enums/enum-constant";
import {
  ADMIN_TOKEN_TTL_SECONDS,
  AdminTokenService,
  socialIdHash,
} from "./admin-token.service";

const SECRET = "s".repeat(40);
const NOW = new Date("2026-11-26T00:00:00.000Z");

const makeService = (
  secret: string | null = SECRET,
  findOne: jest.Mock = jest.fn(),
) =>
  new AdminTokenService(
    new ConfigService({ ADMIN_TOKEN_SECRET: secret ?? undefined }),
    { findOne } as unknown as Repository<Coach>,
  );

const decodePayload = (token: string): Record<string, unknown> =>
  JSON.parse(
    Buffer.from(token.split(".")[1], "base64url").toString("utf8"),
  ) as Record<string, unknown>;

describe("AdminTokenService", () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  const coach = { id: 7, socialId: "U-test-founder", name: "Founder" };

  it("簽發後可往返驗證", () => {
    const svc = makeService();
    const session = svc.sign(coach, NOW);
    expect(session.coachId).toBe(7);
    expect(session.name).toBe("Founder");
    expect(session.expiresAt).toBe(
      new Date(NOW.getTime() + ADMIN_TOKEN_TTL_SECONDS * 1000).toISOString(),
    );
    const payload = svc.verify(session.token, NOW);
    expect(payload).toEqual({
      aud: "admin",
      sub: 7,
      sh: socialIdHash("U-test-founder"),
      iat: NOW.getTime() / 1000,
      exp: NOW.getTime() / 1000 + ADMIN_TOKEN_TTL_SECONDS,
    });
  });

  it("payload 只有計畫指定的欄位，且不含明文 socialId", () => {
    const { token } = makeService().sign(coach, NOW);
    const payload = decodePayload(token);
    expect(Object.keys(payload).sort()).toEqual(
      ["aud", "exp", "iat", "sh", "sub"].sort(),
    );
    expect(token).not.toContain("U-test-founder");
    expect(
      Buffer.from(token.split(".")[1], "base64url").toString(),
    ).not.toContain("U-test-founder");
  });

  const FOUNDER_ID = "U" + "f".repeat(32);

  it("只簽發給 Founder，且查詢條件帶 coachType", async () => {
    const findOne = jest.fn();
    const svc = makeService(SECRET, findOne);

    // 同 socialId 的 Partner 不會被查到（查詢條件已限定 Founder）
    findOne.mockResolvedValueOnce(null);
    await expect(svc.issueForSocialId(FOUNDER_ID, NOW)).resolves.toBeNull();
    expect(findOne).toHaveBeenLastCalledWith({
      where: { socialId: FOUNDER_ID, coachType: CoachType.Founder },
    });

    findOne.mockResolvedValueOnce({ ...coach, coachType: CoachType.Founder });
    const session = await svc.issueForSocialId(FOUNDER_ID, NOW);
    expect(session?.coachId).toBe(7);
  });

  it("即使 DB 回傳 Partner 也不簽發", async () => {
    const findOne = jest
      .fn()
      .mockResolvedValue({ ...coach, coachType: CoachType.Partner });
    await expect(
      makeService(SECRET, findOne).issueForSocialId(FOUNDER_ID, NOW),
    ).resolves.toBeNull();
  });

  it.each([
    "",
    "U-test-founder",
    "U" + "F".repeat(32),
    "U" + "f".repeat(31),
    " " + FOUNDER_ID,
  ])("socialId 格式不符（%p）→ null，且不查 DB", async (id) => {
    const findOne = jest.fn();
    await expect(
      makeService(SECRET, findOne).issueForSocialId(id, NOW),
    ).resolves.toBeNull();
    expect(findOne).not.toHaveBeenCalled();
  });

  it("Founder 但 secret 不合格 → 500", async () => {
    const findOne = jest
      .fn()
      .mockResolvedValue({ ...coach, coachType: CoachType.Founder });
    await expect(
      makeService("short", findOne).issueForSocialId(FOUNDER_ID, NOW),
    ).rejects.toBeInstanceOf(InternalServerErrorException);
  });

  it.each([null, "", "short", " " + "s".repeat(40), "s".repeat(40) + " "])(
    "secret 不合格（%p）時簽發回 500，驗證回傳 null",
    (secret) => {
      const svc = makeService(secret);
      expect(() => svc.sign(coach, NOW)).toThrow(InternalServerErrorException);
      expect(svc.readSecret()).toBeNull();
      const good = makeService().sign(coach, NOW).token;
      expect(svc.verify(good, NOW)).toBeNull();
    },
  );

  it("secretProblem 只回傳問題類別", () => {
    expect(makeService(null).secretProblem()).toBe("missing");
    expect(makeService("short").secretProblem()).toBe("too short");
    expect(makeService(" " + "s".repeat(40)).secretProblem()).toBe(
      "has surrounding whitespace",
    );
    expect(makeService().secretProblem()).toBeNull();
  });

  it("竄改 payload 或簽章後驗證失敗", () => {
    const svc = makeService();
    const { token } = svc.sign(coach, NOW);
    const [v, p, s] = token.split(".");
    const forged = Buffer.from(
      JSON.stringify({ ...decodePayload(token), sub: 1 }),
    ).toString("base64url");
    expect(svc.verify(`${v}.${forged}.${s}`, NOW)).toBeNull();
    expect(svc.verify(`${v}.${p}.${s.slice(0, -2)}AA`, NOW)).toBeNull();
    // 以其他 secret 簽的 token
    expect(makeService("x".repeat(40)).verify(token, NOW)).toBeNull();
  });

  it("簽章長度不同時不會 throw", () => {
    const svc = makeService();
    const { token } = svc.sign(coach, NOW);
    const [v, p] = token.split(".");
    expect(svc.verify(`${v}.${p}.abc`, NOW)).toBeNull();
  });

  it("過期的 token 驗證失敗，邊界為 exp 前一秒仍有效", () => {
    const svc = makeService();
    const { token } = svc.sign(coach, NOW);
    const exp = new Date(NOW.getTime() + ADMIN_TOKEN_TTL_SECONDS * 1000);
    expect(svc.verify(token, new Date(exp.getTime() - 1000))).not.toBeNull();
    expect(svc.verify(token, exp)).toBeNull();
  });

  describe("payload 檢查", () => {
    const forge = (payload: Record<string, unknown>): string => {
      const b64 = Buffer.from(JSON.stringify(payload)).toString("base64url");
      const sig = createHmac("sha256", SECRET)
        .update(`v1.${b64}`)
        .digest("base64url");
      return `v1.${b64}.${sig}`;
    };
    const base = {
      aud: "admin",
      sub: 1,
      sh: "x",
      iat: NOW.getTime() / 1000,
      exp: NOW.getTime() / 1000 + 100,
    };

    it("正常 payload 通過", () => {
      expect(makeService().verify(forge(base), NOW)).not.toBeNull();
    });

    it.each([
      ["aud 錯誤", { aud: "user" }],
      ["sub 為 0", { sub: 0 }],
      ["sub 為負數", { sub: -1 }],
      ["sub 為 1e20", { sub: 1e20 }],
      ["sub 為 1.5", { sub: 1.5 }],
      ["sub 為字串", { sub: "1" }],
      ["sub 超過 safe integer", { sub: Number.MAX_SAFE_INTEGER + 2 }],
      ["iat 為字串", { iat: "1" }],
      ["exp 為 1e20", { exp: 1e20 }],
      [
        "iat 在 61 秒之後",
        { iat: NOW.getTime() / 1000 + 61, exp: NOW.getTime() / 1000 + 200 },
      ],
      [
        "TTL 異常（超過上限）",
        { exp: NOW.getTime() / 1000 + ADMIN_TOKEN_TTL_SECONDS + 1 },
      ],
      ["exp <= iat", { exp: NOW.getTime() / 1000 }],
      ["sh 不是字串", { sh: 1 }],
    ])("%s → null", (_name, patch) => {
      expect(
        makeService().verify(forge({ ...base, ...patch }), NOW),
      ).toBeNull();
    });
  });

  describe("verify 的格式邊界", () => {
    const svc = makeService();
    const good = () => svc.sign(coach, NOW).token;
    const rawSign = (payloadB64: string): string => {
      const sig = createHmac("sha256", SECRET)
        .update(`v1.${payloadB64}`)
        .digest("base64url");
      return `v1.${payloadB64}.${sig}`;
    };

    it("簽章最後一個字元改成解碼相同的非標準寫法 → null", () => {
      const [v, p, sig] = good().split(".");
      // 32 bytes → 43 個字元，最後一個字元只有高 4 bit 有效；找出解碼相同但字元不同的寫法
      const alphabet =
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
      const decoded = Buffer.from(sig, "base64url");
      const alt = [...alphabet]
        .map((c) => sig.slice(0, -1) + c)
        .find((c) => c !== sig && Buffer.from(c, "base64url").equals(decoded));
      expect(alt).toBeDefined();
      expect(svc.verify(`${v}.${p}.${alt}`, NOW)).toBeNull();
      expect(svc.verify(`${v}.${p}.${sig}`, NOW)).not.toBeNull();
    });

    it("payload 段使用非標準 base64url 寫法 → null", () => {
      const json = JSON.stringify({
        aud: "admin",
        sub: 1,
        sh: "x",
        iat: NOW.getTime() / 1000,
        exp: NOW.getTime() / 1000 + 100,
      });
      // 補空白讓長度 % 3 === 1，最後一個字元有多餘位元
      let padded = json;
      while (Buffer.from(padded).length % 3 !== 1) {
        padded = padded.replace("}", " }");
      }
      const canonical = Buffer.from(padded).toString("base64url");
      expect(svc.verify(rawSign(canonical), NOW)).not.toBeNull();
      const alphabet =
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
      const decoded = Buffer.from(canonical, "base64url");
      const alt = [...alphabet]
        .map((c) => canonical.slice(0, -1) + c)
        .find(
          (c) => c !== canonical && Buffer.from(c, "base64url").equals(decoded),
        );
      expect(alt).toBeDefined();
      expect(svc.verify(rawSign(alt), NOW)).toBeNull();
    });

    it("長度剛好 512 的邊界", () => {
      const t = good();
      expect(svc.verify(t + "A".repeat(512 - t.length), NOW)).toBeNull(); // 簽章不符
      expect(svc.verify("v1." + "A".repeat(509), NOW)).toBeNull();
      expect(svc.verify("v1." + "A".repeat(510), NOW)).toBeNull(); // 513
    });

    it.each([
      "v1",
      "v1.a.b.c",
      "v1.a.b.c.d",
      "",
      "..",
      "v1..",
      "v1.a.",
      "v1..b",
    ])("段數或空段不符（%p）→ null", (t) => {
      expect(svc.verify(t, NOW)).toBeNull();
    });

    it.each([
      ["非 JSON", "not-json{"],
      ["JSON null", "null"],
      ["JSON 陣列", "[1,2,3]"],
      ["JSON 字串", '"admin"'],
    ])("簽章正確但 payload 是%s → null", (_n, body) => {
      const b64 = Buffer.from(body).toString("base64url");
      expect(svc.verify(rawSign(b64), NOW)).toBeNull();
    });

    it("iat 剛好在 +60 秒仍通過，+61 不通過", () => {
      const nowSec = NOW.getTime() / 1000;
      const mk = (iat: number) =>
        rawSign(
          Buffer.from(
            JSON.stringify({
              aud: "admin",
              sub: 1,
              sh: "x",
              iat,
              exp: iat + 100,
            }),
          ).toString("base64url"),
        );
      expect(svc.verify(mk(nowSec + 60), NOW)).not.toBeNull();
      expect(svc.verify(mk(nowSec + 61), NOW)).toBeNull();
    });
  });
});
