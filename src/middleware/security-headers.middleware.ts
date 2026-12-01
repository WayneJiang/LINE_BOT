import type { NextFunction, Request, Response } from "express";

/**
 * 在請求進入時就設定快取與安全標頭，因此 Guard 拒絕的 401 / 403、
 * exception filter 產生的錯誤回應，以及使用 @Res() 的端點都會帶上。
 * 不採用 interceptor：它在 Guard 之後才執行，涵蓋不到被 Guard 拒絕的回應。
 * 各 controller 不得再另外設定 Cache-Control（會覆寫成不含 private 的值）。
 */
export function securityHeaders(
  _req: Request,
  res: Response,
  next: NextFunction,
): void {
  res.setHeader("Cache-Control", "no-store, private");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  next();
}
