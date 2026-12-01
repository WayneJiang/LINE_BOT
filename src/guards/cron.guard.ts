import {
  CanActivate,
  ExecutionContext,
  Injectable,
  InternalServerErrorException,
  Logger,
  UnauthorizedException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { createHash, timingSafeEqual } from "crypto";
import type { Request } from "express";

export const CRON_SECRET_NAME = "CRON_SECRET";
export const CRON_SECRET_MIN_BYTES = 16;

const sha256 = (value: string): Buffer =>
  createHash("sha256").update(value, "utf8").digest();

/** Vercel Cron 以 `Authorization: Bearer <CRON_SECRET>` 呼叫 */
@Injectable()
export class CronGuard implements CanActivate {
  private readonly logger = new Logger(CronGuard.name);

  constructor(private readonly configService: ConfigService) {}

  canActivate(context: ExecutionContext): boolean {
    const secret = this.configService.get<string>(CRON_SECRET_NAME);
    if (
      typeof secret !== "string" ||
      Buffer.byteLength(secret, "utf8") < CRON_SECRET_MIN_BYTES ||
      secret !== secret.trim()
    ) {
      this.logger.error("cron-guard: secret invalid");
      throw new InternalServerErrorException();
    }
    const req = context.switchToHttp().getRequest<Request>();
    const header = req.headers?.authorization;
    const received = sha256(typeof header === "string" ? header : "");
    const expected = sha256(`Bearer ${secret}`);
    // 兩邊都是 SHA-256（固定 32 bytes），長度一定相同
    if (!timingSafeEqual(received, expected)) {
      throw new UnauthorizedException();
    }
    return true;
  }
}
