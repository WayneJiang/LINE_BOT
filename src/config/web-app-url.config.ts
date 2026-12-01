import type { ConfigService } from "@nestjs/config";

export const WEB_APP_URL_NAME = "WEB_APP_URL";
/** WEB_APP_URL 不合格或缺少時退回的正式網址（fail closed） */
export const DEFAULT_WEB_APP_URL = "https://managment-web.vercel.app";

export type WebAppUrlProblem = "missing" | "invalid";

export interface WebAppUrlResult {
  /** 一律可用：不合格時為 DEFAULT_WEB_APP_URL */
  url: string;
  problem?: WebAppUrlProblem;
}

/**
 * 讀取前端網址：必須是 https 的純 origin（不含 path、query、hash、結尾斜線與帳密）。
 * 只回傳問題類別，不回傳設定值。
 */
export function readWebAppUrl(
  config: Pick<ConfigService, "get">,
): WebAppUrlResult {
  const raw = config.get<string>(WEB_APP_URL_NAME);
  if (typeof raw !== "string" || raw.length === 0) {
    return { url: DEFAULT_WEB_APP_URL, problem: "missing" };
  }
  try {
    const url = new URL(raw);
    if (
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      url.origin === raw
    ) {
      return { url: raw };
    }
  } catch {
    // 落到下面的 invalid
  }
  return { url: DEFAULT_WEB_APP_URL, problem: "invalid" };
}
