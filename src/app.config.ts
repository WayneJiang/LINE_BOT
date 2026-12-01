import { BadRequestException, INestApplication } from "@nestjs/common";
import type { NextFunction, Request, Response } from "express";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { createAppValidationPipe } from "./utils/app-validation-pipe";
import { AllExceptionsFilter } from "./filters/all-exceptions.filter";
import { securityHeaders } from "./middleware/security-headers.middleware";

/**
 * 由 main.ts 與測試共用的全域設定：security headers middleware、ValidationPipe（createAppValidationPipe）、exception filter。
 * 全域 guard（UserSessionGuard）以 APP_GUARD 註冊在 AppModule，測試的 module 也要註冊同一個 provider。
 * CORS 維持在 main.ts（維持現狀）。
 */
export function configureApp<T extends INestApplication>(app: T): T {
  // 在 Guard 之前執行，Guard 拒絕與 @Res() 端點的回應也會帶上標頭
  app.use(securityHeaders);
  app.useGlobalPipes(createAppValidationPipe());
  app.useGlobalFilters(new AllExceptionsFilter());
  return app;
}

/** JSON body 大小上限：與 body-parser 的預設值（100kb）相同，改為明確寫出 */
export const JSON_BODY_LIMIT = "100kb";

/**
 * 明確設定 JSON body 的大小上限。必須在 app.listen() 之前呼叫，且應該在 configureApp() 之後，
 * 讓 security headers middleware 維持在 body parser 之前。
 * 建立 App 時有 rawBody: true，Nest 會自動保留 rawBody（LINE webhook 簽章驗證需要）。
 */
export function configureBodyParser(app: NestExpressApplication): void {
  app.useBodyParser("json", { limit: JSON_BODY_LIMIT });
  // 必須緊接在 body parser 之後註冊，才會收到它丟出的錯誤
  app.use(rejectMalformedJson);
}

/**
 * 格式錯誤的 JSON：body-parser 丟出 SyntaxError，Nest 預設會把 JSON.parse 的原始訊息
 * （含請求內容片段）放進 400 回應。改成固定的 400，不回傳任何請求內容。
 * 其他錯誤（例如 413）照原樣交給後續處理。
 */
export function rejectMalformedJson(
  err: unknown,
  _req: Request,
  _res: Response,
  next: NextFunction,
): void {
  if (
    err instanceof SyntaxError &&
    (err as { type?: unknown }).type === "entity.parse.failed"
  ) {
    next(new BadRequestException());
    return;
  }
  next(err);
}
