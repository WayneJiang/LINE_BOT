import {
  Injectable,
  InternalServerErrorException,
  Logger,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { InjectRepository } from "@nestjs/typeorm";
import { createHash, createHmac, timingSafeEqual } from "crypto";
import { Repository } from "typeorm";
import { Coach } from "../entities/coach.entity";
import { CoachType } from "../enums/enum-constant";
import { LINE_USER_ID_PATTERN } from "../utils/line-user-id";

export const ADMIN_TOKEN_SECRET_NAME = "ADMIN_TOKEN_SECRET";
/** 管理員 token 效期：4 小時（秒） */
export const ADMIN_TOKEN_TTL_SECONDS = 4 * 60 * 60;
/** 容許 iat 比現在晚的秒數（時鐘誤差） */
const IAT_SKEW_SECONDS = 60;
const TOKEN_VERSION = "v1";
const TOKEN_MAX_LENGTH = 512;
const SECRET_MIN_BYTES = 32;
const BASE64URL = /^[A-Za-z0-9_-]+$/;

export interface AdminTokenPayload {
  aud: "admin";
  sub: number;
  sh: string;
  iat: number;
  exp: number;
}

export interface AdminSession {
  token: string;
  expiresAt: string;
  coachId: number;
  name: string;
}

/** socialId 的 SHA-256 前 16 bytes（base64url），用來偵測 Coach 的 socialId 被改動 */
export const socialIdHash = (socialId: string): string =>
  createHash("sha256")
    .update(socialId ?? "", "utf8")
    .digest()
    .subarray(0, 16)
    .toString("base64url");

/**
 * 管理員憑證：HMAC bearer token。
 * 格式：v1.<base64url(JSON payload)>.<base64url(HMAC-SHA256(secret, "v1." + payloadB64))>
 */
@Injectable()
export class AdminTokenService {
  private readonly logger = new Logger(AdminTokenService.name);

  constructor(
    private readonly configService: ConfigService,
    @InjectRepository(Coach)
    private readonly coachRepository: Repository<Coach>,
  ) {}

  /** secret 合格才回傳：不做 trim，長度 >= 32 bytes 且前後不得有空白 */
  readSecret(): string | null {
    const secret = this.configService.get<string>(ADMIN_TOKEN_SECRET_NAME);
    if (
      typeof secret !== "string" ||
      Buffer.byteLength(secret, "utf8") < SECRET_MIN_BYTES ||
      secret !== secret.trim()
    ) {
      return null;
    }
    return secret;
  }

  /** 供啟動時檢查：只回傳問題類別，不含任何設定值 */
  secretProblem():
    | "missing"
    | "too short"
    | "has surrounding whitespace"
    | null {
    const secret = this.configService.get<string>(ADMIN_TOKEN_SECRET_NAME);
    if (typeof secret !== "string" || secret.length === 0) return "missing";
    if (secret !== secret.trim()) return "has surrounding whitespace";
    if (Buffer.byteLength(secret, "utf8") < SECRET_MIN_BYTES) {
      return "too short";
    }
    return null;
  }

  private mac(secret: string, payloadB64: string): Buffer {
    return createHmac("sha256", secret)
      .update(`${TOKEN_VERSION}.${payloadB64}`)
      .digest();
  }

  /** 簽發 token。secret 不合格時 fail closed（500） */
  sign(
    coach: { id: number; socialId: string; name: string },
    now: Date = new Date(),
  ): AdminSession {
    const secret = this.readSecret();
    if (!secret) {
      this.logger.error("admin-token: secret invalid");
      throw new InternalServerErrorException();
    }
    const iat = Math.floor(now.getTime() / 1000);
    const exp = iat + ADMIN_TOKEN_TTL_SECONDS;
    const payload: AdminTokenPayload = {
      aud: "admin",
      sub: coach.id,
      sh: socialIdHash(coach.socialId),
      iat,
      exp,
    };
    const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString(
      "base64url",
    );
    const sig = this.mac(secret, payloadB64).toString("base64url");
    return {
      token: `${TOKEN_VERSION}.${payloadB64}.${sig}`,
      expiresAt: new Date(exp * 1000).toISOString(),
      coachId: coach.id,
      name: coach.name,
    };
  }

  /**
   * 只簽發給有效（未軟刪除）的 Founder；其他情況回傳 null。
   * socialId 格式不符一律不簽發（不查 DB）。
   * Coach.socialId 本身不是唯一的（唯一約束在 [id, socialId]），所以查詢條件
   * 必須同時帶 coachType，避免同 socialId 的非 Founder 紀錄擋住 Founder。
   */
  async issueForSocialId(
    socialId: string,
    now: Date = new Date(),
  ): Promise<AdminSession | null> {
    if (typeof socialId !== "string" || !LINE_USER_ID_PATTERN.test(socialId)) {
      return null;
    }
    const coach = await this.coachRepository.findOne({
      where: { socialId, coachType: CoachType.Founder },
    });
    if (!coach || coach.coachType !== CoachType.Founder) return null;
    return this.sign({ id: coach.id, socialId, name: coach.name }, now);
  }

  /**
   * 驗證 token 的格式、簽章與 payload。任何不符都回傳 null（不拋出）。
   * 不查 DB；secret 必須已經確認合格。
   */
  verify(token: string, now: Date = new Date()): AdminTokenPayload | null {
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

    const expected = this.mac(secret, payloadB64);
    const actual = Buffer.from(sigB64, "base64url");
    // base64url 不是唯一編碼（最後一個字元的多餘位元可不同），要求為標準寫法
    if (actual.toString("base64url") !== sigB64) return null;
    if (actual.length !== expected.length) return null;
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
    if (p.aud !== "admin") return null;
    if (typeof p.sh !== "string") return null;
    const { sub, iat, exp } = p;
    if (
      !Number.isSafeInteger(sub) ||
      !Number.isSafeInteger(iat) ||
      !Number.isSafeInteger(exp)
    ) {
      return null;
    }
    const s = sub as number;
    const i = iat as number;
    const e = exp as number;
    const nowSec = Math.floor(now.getTime() / 1000);
    if (s < 1) return null;
    if (!(e > nowSec)) return null;
    if (i > nowSec + IAT_SKEW_SECONDS) return null;
    if (!(e - i > 0 && e - i <= ADMIN_TOKEN_TTL_SECONDS)) return null;
    return { aud: "admin", sub: s, sh: p.sh, iat: i, exp: e };
  }
}
