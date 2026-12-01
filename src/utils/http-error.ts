/**
 * LINE SDK（HTTPFetchError）等 HTTP 錯誤的安全摘要。
 * 只取出 HTTP 狀態碼；body、headers、message、replyToken 一律不輸出。
 */
export interface HttpErrorInfo {
  status?: number;
}

const toStatus = (value: unknown): number | undefined =>
  typeof value === "number" &&
  Number.isInteger(value) &&
  value >= 100 &&
  value <= 599
    ? value
    : undefined;

/** 只取 `status` 或 `statusCode`，而且必須是 100–599 的整數 */
export function httpErrorInfo(err: unknown): HttpErrorInfo {
  if (typeof err !== "object" || err === null) return {};
  const e = err as { status?: unknown; statusCode?: unknown };
  const status = toStatus(e.status) ?? toStatus(e.statusCode);
  return status === undefined ? {} : { status };
}

/**
 * 是否為「reply token 逾時或無效」：status 為 400，
 * 而且 body 是 JSON 字串、`message` 符合 /invalid reply token/i。
 * 解析失敗一律回 false；body 不記錄、也不回傳。
 */
export function isReplyTokenRejected(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const e = err as { status?: unknown; body?: unknown };
  if (e.status !== 400 || typeof e.body !== "string") return false;
  try {
    const parsed: unknown = JSON.parse(e.body);
    if (typeof parsed !== "object" || parsed === null) return false;
    const message = (parsed as { message?: unknown }).message;
    return typeof message === "string" && /invalid reply token/i.test(message);
  } catch {
    return false;
  }
}
