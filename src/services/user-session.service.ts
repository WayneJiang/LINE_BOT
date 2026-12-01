import {
  Injectable,
  InternalServerErrorException,
  Logger,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { createHmac, timingSafeEqual } from "crypto";
import { LINE_USER_ID_PATTERN } from "../utils/line-user-id";
import { CRON_SECRET_NAME } from "../guards/cron.guard";
import { LINE_LOGIN_SECRET_NAME } from "./line-login.config";
import { ADMIN_TOKEN_SECRET_NAME } from "./admin-token.service";
import {
  MESSAGING_SECRET_LEGACY_NAME,
  MESSAGING_SECRET_NAME,
} from "../config/line-messaging.config";

export const USER_SESSION_SECRET_NAME = "USER_SESSION_SECRET";
/** user session 效期：4 小時（秒）；不提供 refresh */
export const USER_SESSION_TTL_SECONDS = 4 * 60 * 60;
/** 容許 iat 比現在晚的秒數（時鐘誤差） */
const IAT_SKEW_SECONDS = 60;
const TOKEN_VERSION = "v1";
const TOKEN_MAX_LENGTH = 512;
const SECRET_MIN_BYTES = 32;
const SIGNATURE_BYTES = 32;
const BASE64URL = /^[A-Za-z0-9_-]+$/;

/** 不得與 USER_SESSION_SECRET 相同的其他 secret 名稱 */
const OTHER_SECRET_NAMES = [
  ADMIN_TOKEN_SECRET_NAME,
  CRON_SECRET_NAME,
  LINE_LOGIN_SECRET_NAME,
  MESSAGING_SECRET_NAME,
  MESSAGING_SECRET_LEGACY_NAME,
];

export type UserSessionSecretProblem =
  | "missing"
  | "too short"
  | "has surrounding whitespace"
  | "duplicate";

export interface UserSessionPayload {
  aud: "user";
  sub: string;
  iat: number;
  exp: number;
}

export interface UserSession {
  token: string;
  expiresAt: string;
}

/**
 * 使用者 session：HMAC bearer token。
 * 格式：v1.<base64url(JSON payload)>.<base64url(HMAC-SHA256(secret, "v1." + payloadB64))>
 * payload：{ aud: "user", sub, iat, exp }；角色一律由 PrincipalService 即時查 DB，不寫進 token。
 * 與 AdminTokenService 完全獨立（不同 secret、不同 aud），兩種 token 互相不通用。
 */
@Injectable()
export class UserSessionService {
  private readonly logger = new Logger(UserSessionService.name);

  constructor(private readonly configService: ConfigService) {}

  /** 供啟動時檢查：只回傳問題類別，不含任何設定值 */
  secretProblem(): UserSessionSecretProblem | null {
    const secret = this.configService.get<string>(USER_SESSION_SECRET_NAME);
    if (typeof secret !== "string" || secret.length === 0) return "missing";
    if (secret !== secret.trim()) return "has surrounding whitespace";
    if (Buffer.byteLength(secret, "utf8") < SECRET_MIN_BYTES) {
      return "too short";
    }
    // 與其他 secret 相同時 fail closed：比對原值與 trim 後的值（其他設定讀取時會 trim）
    for (const name of OTHER_SECRET_NAMES) {
      const other = this.configService.get<string>(name);
      if (typeof other !== "string" || other.length === 0) continue;
      if (other === secret || other.trim() === secret) return "duplicate";
    }
    return null;
  }

  /** secret 合格才回傳；不合格（缺少、太短、前後空白、與其他 secret 相同）回 null */
  readSecret(): string | null {
    if (this.secretProblem() !== null) return null;
    return this.configService.get<string>(USER_SESSION_SECRET_NAME);
  }

  private mac(secret: string, payloadB64: string): Buffer {
    return createHmac("sha256", secret)
      .update(`${TOKEN_VERSION}.${payloadB64}`)
      .digest();
  }

  /** 簽發 token。secret 不合格或 sub 不是 LINE userId 時 fail closed（500） */
  sign(sub: string, now: Date = new Date()): UserSession {
    const secret = this.readSecret();
    if (!secret) {
      this.logger.error("user-session: secret invalid");
      throw new InternalServerErrorException();
    }
    if (typeof sub !== "string" || !LINE_USER_ID_PATTERN.test(sub)) {
      this.logger.error("user-session: invalid sub");
      throw new InternalServerErrorException();
    }
    const iat = Math.floor(now.getTime() / 1000);
    const exp = iat + USER_SESSION_TTL_SECONDS;
    const payload: UserSessionPayload = { aud: "user", sub, iat, exp };
    const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString(
      "base64url",
    );
    const sig = this.mac(secret, payloadB64).toString("base64url");
    return {
      token: `${TOKEN_VERSION}.${payloadB64}.${sig}`,
      expiresAt: new Date(exp * 1000).toISOString(),
    };
  }

  /**
   * 驗證 token 的格式、簽章與 payload。任何不符都回傳 null（不拋出）。
   * 不查 DB；secret 必須已經確認合格（不合格時一律回 null）。
   * 驗證順序：長度 → 標準 base64url → 簽章 32 bytes → timingSafeEqual
   * → aud → exp > now → iat <= now + 60 → 0 < exp - iat <= TTL。
   */
  verify(token: string, now: Date = new Date()): UserSessionPayload | null {
    const secret = this.readSecret();
    if (!secret) return null;
    if (typeof token !== "string" || token.length > TOKEN_MAX_LENGTH) {
      return null;
    }
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const [version, payloadB64, sigB64] = parts;
    if (version !== TOKEN_VERSION) return null;
    if (!BASE64URL.test(payloadB64) || !BASE64URL.test(sigB64)) return null;

    const actual = Buffer.from(sigB64, "base64url");
    // base64url 不是唯一編碼（最後一個字元的多餘位元可不同），要求為標準寫法
    if (actual.toString("base64url") !== sigB64) return null;
    if (actual.length !== SIGNATURE_BYTES) return null;
    const expected = this.mac(secret, payloadB64);
    if (!timingSafeEqual(actual, expected)) return null;

    let raw: unknown;
    try {
      const payloadBytes = Buffer.from(payloadB64, "base64url");
      if (payloadBytes.toString("base64url") !== payloadB64) return null;
      raw = JSON.parse(payloadBytes.toString("utf8"));
    } catch {
      return null;
    }
    if (typeof raw !== "object" || raw === null) return null;
    const p = raw as Record<string, unknown>;
    if (p.aud !== "user") return null;
    const { sub, iat, exp } = p;
    if (typeof sub !== "string" || !LINE_USER_ID_PATTERN.test(sub)) {
      return null;
    }
    if (!Number.isSafeInteger(iat) || !Number.isSafeInteger(exp)) return null;
    const i = iat as number;
    const e = exp as number;
    const nowSec = Math.floor(now.getTime() / 1000);
    if (!(e > nowSec)) return null;
    if (i > nowSec + IAT_SKEW_SECONDS) return null;
    if (!(e - i > 0 && e - i <= USER_SESSION_TTL_SECONDS)) return null;
    return { aud: "user", sub, iat: i, exp: e };
  }
}
