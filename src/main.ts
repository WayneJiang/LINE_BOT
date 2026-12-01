import { NestFactory } from "@nestjs/core";
import { AppModule } from "./app.module";
import { Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { NestExpressApplication } from "@nestjs/platform-express";
import { configureApp, configureBodyParser } from "./app.config";

const LOCAL_DEV_ORIGIN = "http://localhost:5173";

/**
 * CORS 白名單：CORS_ALLOWED_ORIGINS（以逗號分隔，必須完全比對）。
 * 格式不合格的項目會被丟棄（fail closed）；非 production 另外允許本機開發網址。
 */
function readCorsAllowlist(configService: ConfigService): string[] {
  const allowlist: string[] = [];
  const raw = configService.get<string>("CORS_ALLOWED_ORIGINS") ?? "";
  for (const item of raw.split(",")) {
    const value = item.trim();
    if (!value) continue;
    try {
      const url = new URL(value);
      // 只接受純 origin（不含 path / query / 結尾斜線）
      if (
        (url.protocol === "https:" || url.protocol === "http:") &&
        url.origin === value
      ) {
        allowlist.push(value);
        continue;
      }
    } catch {
      // 落到下面的丟棄
    }
    new Logger("Cors").warn(
      "WARNING: CORS_ALLOWED_ORIGINS has an invalid item",
    );
  }
  if (configService.get<string>("NODE_ENV") !== "production") {
    allowlist.push(LOCAL_DEV_ORIGIN);
  }
  return allowlist;
}

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    rawBody: true,
  });
  const allowlist = readCorsAllowlist(app.get(ConfigService));
  // 沒有 Origin 的請求（webhook、cron、curl）不受影響：只是不加上 CORS header
  app.enableCors({
    origin: (
      origin: string | undefined,
      cb: (err: Error | null, allow?: boolean) => void,
    ) => cb(null, Boolean(origin && allowlist.includes(origin))),
    methods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: [
      "Content-Type",
      "Authorization",
      "ngrok-skip-browser-warning",
    ],
    credentials: false,
    maxAge: 600,
  });
  // 全域 pipe、安全標頭 middleware、exception filter（與測試共用）
  configureApp(app);
  // JSON body 上限明確設為 100kb（與預設值相同）；rawBody 仍保留給 LINE webhook 簽章驗證
  configureBodyParser(app);
  await app.listen(process.env.LOCAL_PORT ?? 3000);
}
void bootstrap();
