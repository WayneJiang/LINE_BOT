import { createHash, randomBytes } from "crypto";
import {
  INVITE_TOKEN_PATTERN,
  affectedCount,
  generateInviteToken,
  hashInviteToken,
} from "./invite-token";

// 包裝 randomBytes（保留真實實作），以確認傳入的 byte 數
jest.mock("crypto", () => {
  const actual = jest.requireActual<typeof import("crypto")>("crypto");
  return { ...actual, randomBytes: jest.fn(actual.randomBytes) };
});

describe("generateInviteToken", () => {
  it("符合 43 字元 base64url，且每次不同", () => {
    const a = generateInviteToken();
    expect(a).toMatch(INVITE_TOKEN_PATTERN);
    expect(generateInviteToken()).not.toBe(a);
  });

  it("以 randomBytes(32) 產生（256 bits）", () => {
    generateInviteToken();
    expect(randomBytes).toHaveBeenCalledWith(32);
  });
});

describe("hashInviteToken", () => {
  it("為 64 字元小寫 hex，且等於 SHA-256", () => {
    const token = generateInviteToken();
    const hash = hashInviteToken(token);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).toBe(createHash("sha256").update(token, "utf8").digest("hex"));
    expect(hash).not.toContain(token);
  });
});

describe("INVITE_TOKEN_PATTERN", () => {
  it.each([
    "A".repeat(42),
    "A".repeat(44),
    `${"A".repeat(42)}+`,
    `${"A".repeat(42)}/`,
    `${"A".repeat(42)}=`,
  ])("%p 不符", (value) => {
    expect(INVITE_TOKEN_PATTERN.test(value)).toBe(false);
  });

  it("43 字元的 base64url 符合（含 - 與 _）", () => {
    expect(INVITE_TOKEN_PATTERN.test(`${"A".repeat(41)}-_`)).toBe(true);
  });
});

describe("affectedCount", () => {
  it("[rows, count]、扁平陣列與非陣列", () => {
    expect(affectedCount([[], 2])).toBe(2);
    expect(affectedCount([[{ id: 1 }], 1])).toBe(1);
    expect(affectedCount([{ id: 1 }, { id: 2 }, { id: 3 }])).toBe(3);
    expect(affectedCount(undefined)).toBe(0);
  });
});
