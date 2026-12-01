import { createHash, randomBytes } from "crypto";

/** 邀請 token 格式：32 bytes 亂數的 base64url（43 字元） */
export const INVITE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** 邀請 token：32 bytes 亂數（43 字元 base64url）；DB 只存 SHA-256（沒有期限） */
export const generateInviteToken = (): string =>
  randomBytes(32).toString("base64url");

export const hashInviteToken = (token: string): string =>
  createHash("sha256").update(token, "utf8").digest("hex");

/**
 * 影響列數。TypeORM 的 manager.query 對 UPDATE / DELETE 回傳 [rows, affectedCount]。
 */
export function affectedCount(result: unknown): number {
  if (Array.isArray(result)) {
    if (result.length === 2 && Array.isArray(result[0])) {
      return typeof result[1] === "number" ? result[1] : result[0].length;
    }
    return result.length;
  }
  return 0;
}
