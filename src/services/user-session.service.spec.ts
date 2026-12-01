import { InternalServerErrorException, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { createHmac } from "crypto";
import {
  AdminTokenService,
  ADMIN_TOKEN_SECRET_NAME,
} from "./admin-token.service";
import {
  USER_SESSION_SECRET_NAME,
  USER_SESSION_TTL_SECONDS,
  UserSessionService,
} from "./user-session.service";

const SECRET = "u".repeat(40);
const OTHER = "o".repeat(40);
const NOW = new Date("2026-12-03T00:00:00.000Z");
const NOW_SEC = NOW.getTime() / 1000;
const USER = "U" + "a".repeat(32);

const makeService = (env: Record<string, string | undefined> = {}) => {
  const values: Record<string, string> = {};
  for (const [k, v] of Object.entries({
    [USER_SESSION_SECRET_NAME]: SECRET,
    ...env,
  })) {
    if (v !== undefined) values[k] = v;
  }
  return new UserSessionService(new ConfigService(values));
};

const b64 = (value: unknown): string =>
  Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
const mac = (secret: string, payloadB64: string): string =>
  createHmac("sha256", secret)
    .update(`v1.${payloadB64}`)
    .digest()
    .toString("base64url");
/** 以指定 payload 簽出「簽章正確」的 token，用來測試 payload 的各項檢查 */
const forge = (payload: Record<string, unknown>, secret = SECRET): string => {
  const payloadB64 = b64(payload);
  return `v1.${payloadB64}.${mac(secret, payloadB64)}`;
};
const goodPayload = (over: Record<string, unknown> = {}) => ({
  aud: "user",
  sub: USER,
  iat: NOW_SEC,
  exp: NOW_SEC + USER_SESSION_TTL_SECONDS,
  ...over,
});

describe("UserSessionService（T1）", () => {
  let errorLog: jest.SpyInstance;
  beforeEach(() => {
    errorLog = jest
      .spyOn(Logger.prototype, "error")
      .mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  describe("簽發與驗證", () => {
    it("簽發後可往返驗證，格式為 v1.<payload>.<sig>", () => {
      const svc = makeService();
      const session = svc.sign(USER, NOW);
      expect(session.token.startsWith("v1.")).toBe(true);
      expect(session.token.split(".")).toHaveLength(3);
      expect(session.expiresAt).toBe(
        new Date(NOW.getTime() + USER_SESSION_TTL_SECONDS * 1000).toISOString(),
      );
      expect(svc.verify(session.token, NOW)).toEqual(goodPayload());
    });

    it("TTL 為 4 小時；payload 只有 aud、sub、iat、exp", () => {
      expect(USER_SESSION_TTL_SECONDS).toBe(4 * 60 * 60);
      const { token } = makeService().sign(USER, NOW);
      const payload = JSON.parse(
        Buffer.from(token.split(".")[1], "base64url").toString("utf8"),
      ) as Record<string, unknown>;
      expect(Object.keys(payload).sort()).toEqual(["aud", "exp", "iat", "sub"]);
    });

    it("簽章包含版本前綴（以沒有前綴的 HMAC 偽造會被拒絕）", () => {
      const svc = makeService();
      const payloadB64 = b64(goodPayload());
      const noPrefixSig = createHmac("sha256", SECRET)
        .update(payloadB64)
        .digest()
        .toString("base64url");
      expect(svc.verify(`v1.${payloadB64}.${noPrefixSig}`, NOW)).toBeNull();
      expect(svc.verify(forge(goodPayload()), NOW)).not.toBeNull();
    });

    it("sub 不是 LINE userId 時拒絕簽發（500）", () => {
      for (const sub of ["", "U-test", undefined, null]) {
        expect(() => makeService().sign(sub as never, NOW)).toThrow(
          InternalServerErrorException,
        );
      }
    });
  });

  describe("以下情況都要被拒絕", () => {
    const svc = makeService();
    const valid = svc.sign(USER, NOW).token;

    it("內容被竄改", () => {
      const [v, p, s] = valid.split(".");
      const tampered = b64({ ...goodPayload(), sub: "U" + "b".repeat(32) });
      expect(svc.verify([v, tampered, s].join("."), NOW)).toBeNull();
      expect(
        svc.verify([v, p, s.replace(/.$/, "A")].join("."), NOW),
      ).toBeNull();
    });

    it("版本前綴不是 v1、段數不對、過長", () => {
      const [, p, s] = valid.split(".");
      expect(svc.verify(`v2.${p}.${s}`, NOW)).toBeNull();
      expect(svc.verify(`${p}.${s}`, NOW)).toBeNull();
      expect(svc.verify(`${valid}.x`, NOW)).toBeNull();
      expect(svc.verify("v1." + "a".repeat(600) + ".x", NOW)).toBeNull();
      expect(svc.verify(undefined as never, NOW)).toBeNull();
    });

    it("非標準 base64url（含 padding 或非法字元）", () => {
      const [v, p, s] = valid.split(".");
      expect(svc.verify([v, p + "=", s].join("."), NOW)).toBeNull();
      expect(svc.verify([v, p, s + "="].join("."), NOW)).toBeNull();
      expect(svc.verify([v, p + "+", s].join("."), NOW)).toBeNull();
      // 最後一個字元的多餘位元不同的「非標準寫法」
      const last = s[s.length - 1];
      const alt =
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
          .split("")
          .find(
            (c) =>
              c !== last &&
              Buffer.from(s.slice(0, -1) + c, "base64url").equals(
                Buffer.from(s, "base64url"),
              ),
          );
      if (alt) {
        expect(
          svc.verify([v, p, s.slice(0, -1) + alt].join("."), NOW),
        ).toBeNull();
      }
    });

    it("簽章解碼後長度不是 32 bytes", () => {
      const [v, p] = valid.split(".");
      for (const len of [0, 16, 31, 33, 64]) {
        const sig = Buffer.alloc(len, 1).toString("base64url");
        expect(svc.verify([v, p, sig].join("."), NOW)).toBeNull();
      }
    });

    it.each([
      ["iat 不是整數", { iat: 1.5 }],
      ["iat 是字串", { iat: String(NOW_SEC) }],
      ["exp 不是整數", { exp: NOW_SEC + 100.5 }],
      ["exp 超出安全整數", { exp: Number.MAX_SAFE_INTEGER + 2 }],
      ["iat 缺少", { iat: undefined }],
      ["exp 缺少", { exp: undefined }],
      ["已過期", { iat: NOW_SEC - 100, exp: NOW_SEC - 1 }],
      ["剛好到期", { exp: NOW_SEC }],
      ["iat 在未來（超過 60 秒）", { iat: NOW_SEC + 61, exp: NOW_SEC + 3600 }],
      ["TTL 過長", { exp: NOW_SEC + USER_SESSION_TTL_SECONDS + 1 }],
      ["exp 不大於 iat", { iat: NOW_SEC, exp: NOW_SEC }],
      ["aud 是 admin", { aud: "admin" }],
      ["aud 缺少", { aud: undefined }],
      ["sub 不是 LINE userId", { sub: "U-test" }],
      ["sub 是空字串", { sub: "" }],
      ["sub 是數字", { sub: 7 }],
    ])("%s", (_name, over) => {
      expect(svc.verify(forge(goodPayload(over)), NOW)).toBeNull();
    });

    it("payload 不是 JSON 物件", () => {
      for (const body of ["not json", "null", "[1]", "7"]) {
        const payloadB64 = Buffer.from(body, "utf8").toString("base64url");
        expect(
          svc.verify(`v1.${payloadB64}.${mac(SECRET, payloadB64)}`, NOW),
        ).toBeNull();
      }
    });

    /** 以額外欄位把 JSON 補到指定 bytes，讓整個 token 剛好是指定長度 */
    const tokenOfLength = (total: number): string => {
      const sigLen = 43;
      const payloadLen = total - "v1.".length - 1 - sigLen;
      expect([464, 466, 467]).toContain(payloadLen);
      // base64url 長度 = ceil(4n / 3) → 找出對應的 JSON bytes
      let n = Math.floor((payloadLen * 3) / 4);
      while (Math.ceil((4 * n) / 3) < payloadLen) n++;
      const base = JSON.stringify({ ...goodPayload(), pad: "" });
      const pad = "x".repeat(n - Buffer.byteLength(base));
      const token = forge({ ...goodPayload(), pad });
      expect(token.length).toBe(total);
      return token;
    };

    // base64url 的長度只能是 464、466、467、468…（沒有 465），所以簽章正確的 token 長度不可能剛好 512；
    // 以最接近上限的 511（可接受）與 513（超出，即使簽章正確也拒絕）驗證邊界
    it("token 長度 511 可接受、513 拒絕（長度上限在簽章比對之前）", () => {
      expect(svc.verify(tokenOfLength(511), NOW)).not.toBeNull();
      expect(svc.verify(tokenOfLength(513), NOW)).toBeNull();
    });

    it("時間邊界：exp = now + 1 可接受；iat = now + 61 拒絕；TTL 剛好 4 小時可接受", () => {
      expect(
        svc.verify(
          forge(goodPayload({ iat: NOW_SEC - 100, exp: NOW_SEC + 1 })),
          NOW,
        ),
      ).not.toBeNull();
      expect(
        svc.verify(forge(goodPayload({ iat: NOW_SEC + 61 })), NOW),
      ).toBeNull();
      expect(
        svc.verify(
          forge(
            goodPayload({
              iat: NOW_SEC,
              exp: NOW_SEC + USER_SESSION_TTL_SECONDS,
            }),
          ),
          NOW,
        ),
      ).not.toBeNull();
    });

    it("payload 的非標準 base64url 寫法（簽章對應該字串）也拒絕", () => {
      const raw = Buffer.from(JSON.stringify(goodPayload()), "utf8");
      const canonical = raw.toString("base64url");
      const alphabet =
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
      const last = canonical[canonical.length - 1];
      const alt = alphabet
        .split("")
        .find(
          (c) =>
            c !== last &&
            Buffer.from(canonical.slice(0, -1) + c, "base64url").equals(raw),
        );
      if (alt) {
        const payloadB64 = canonical.slice(0, -1) + alt;
        expect(
          svc.verify(`v1.${payloadB64}.${mac(SECRET, payloadB64)}`, NOW),
        ).toBeNull();
      }
    });

    it("iat 在 60 秒時鐘誤差內可接受", () => {
      expect(
        svc.verify(forge(goodPayload({ iat: NOW_SEC + 60 })), NOW),
      ).not.toBeNull();
    });

    it("以其他 secret 簽出的 token", () => {
      expect(svc.verify(forge(goodPayload(), OTHER), NOW)).toBeNull();
    });
  });

  describe("admin token 與 user token 互相拒絕", () => {
    it("user token 不能當 admin token", () => {
      const admin = new AdminTokenService(
        new ConfigService({ [ADMIN_TOKEN_SECRET_NAME]: OTHER }),
        {} as never,
      );
      const { token } = makeService().sign(USER, NOW);
      expect(admin.verify(token, NOW)).toBeNull();
    });

    it("admin token 不能當 user token（即使兩者 secret 被誤設成相同也因 aud 不同而拒絕）", () => {
      const sharedSecret = SECRET;
      const admin = new AdminTokenService(
        new ConfigService({ [ADMIN_TOKEN_SECRET_NAME]: sharedSecret }),
        {} as never,
      );
      const adminToken = admin.sign(
        { id: 7, socialId: USER, name: "F" },
        NOW,
      ).token;
      // secret 相同時 UserSessionService 本身 fail closed，所以先取消重複來驗證 aud
      const svc = makeService({ [ADMIN_TOKEN_SECRET_NAME]: undefined });
      expect(svc.verify(adminToken, NOW)).toBeNull();
    });
  });

  describe("secret 不合格 → fail closed", () => {
    const bad: Array<[string, Record<string, string | undefined>, string]> = [
      ["缺少", { [USER_SESSION_SECRET_NAME]: undefined }, "missing"],
      ["空字串", { [USER_SESSION_SECRET_NAME]: "" }, "missing"],
      [
        "短於 32 bytes",
        { [USER_SESSION_SECRET_NAME]: "s".repeat(31) },
        "too short",
      ],
      [
        "前後有空白",
        { [USER_SESSION_SECRET_NAME]: ` ${SECRET}` },
        "has surrounding whitespace",
      ],
      [
        "與 ADMIN_TOKEN_SECRET 相同",
        { ADMIN_TOKEN_SECRET: SECRET },
        "duplicate",
      ],
      ["與 CRON_SECRET 相同", { CRON_SECRET: SECRET }, "duplicate"],
      ["與 LINE_LOGIN_SECRET 相同", { LINE_LOGIN_SECRET: SECRET }, "duplicate"],
      [
        "與 LINE_MESSAGE_CHANNEL_SECRET 相同",
        { LINE_MESSAGE_CHANNEL_SECRET: SECRET },
        "duplicate",
      ],
      ["與備援的 CHANNEL_SECRET 相同", { CHANNEL_SECRET: SECRET }, "duplicate"],
      [
        "與其他 secret 只差前後空白（其他設定讀取時會 trim）",
        { LINE_LOGIN_SECRET: ` ${SECRET} ` },
        "duplicate",
      ],
    ];

    it.each(bad)(
      "%s → readSecret 為 null、啟動檢查回報類別",
      (_n, env, problem) => {
        const svc = makeService(env);
        expect(svc.readSecret()).toBeNull();
        expect(svc.secretProblem()).toBe(problem);
      },
    );

    it.each(bad)(
      "%s → sign 回 500，verify 一律 null，log 不含 secret 值",
      (_n, env) => {
        const svc = makeService(env);
        expect(() => svc.sign(USER, NOW)).toThrow(InternalServerErrorException);
        expect(svc.verify(forge(goodPayload()), NOW)).toBeNull();
        const logged = JSON.stringify(errorLog.mock.calls);
        expect(logged).not.toContain(SECRET);
        expect(logged).not.toContain("s".repeat(31));
      },
    );

    it("與其他 secret 都不同時合格", () => {
      const svc = makeService({
        ADMIN_TOKEN_SECRET: "a".repeat(40),
        CRON_SECRET: "c".repeat(40),
        LINE_LOGIN_SECRET: "l".repeat(40),
        LINE_MESSAGE_CHANNEL_SECRET: "m".repeat(40),
        CHANNEL_SECRET: "h".repeat(40),
      });
      expect(svc.secretProblem()).toBeNull();
      expect(svc.readSecret()).toBe(SECRET);
    });
  });
});
