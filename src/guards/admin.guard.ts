import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  Logger,
  UnauthorizedException,
} from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import type { Request } from "express";
import { Repository } from "typeorm";
import { Coach } from "../entities/coach.entity";
import { CoachType } from "../enums/enum-constant";
import {
  AdminTokenService,
  socialIdHash,
} from "../services/admin-token.service";

export interface AdminContext {
  coachId: number;
}

export type AdminRequest = Request & { admin?: AdminContext };

const BEARER_PREFIX = "Bearer ";

/** 取出 Bearer token；格式不符回傳 null */
const readBearer = (req: Request): string | null => {
  const header = req.headers?.authorization;
  if (typeof header !== "string" || !header.startsWith(BEARER_PREFIX)) {
    return null;
  }
  return header.slice(BEARER_PREFIX.length);
};

/**
 * 驗證 token 並確認 Coach 仍是有效的 Founder，且 socialId 未被改動。
 * 回傳 "unauthorized" / "forbidden" 或通過時的 coach id。
 */
async function authenticate(
  tokens: AdminTokenService,
  coachRepository: Repository<Coach>,
  req: Request,
): Promise<"unauthorized" | "forbidden" | AdminContext> {
  const token = readBearer(req);
  if (token === null) return "unauthorized";
  const payload = tokens.verify(token);
  if (!payload) return "unauthorized";

  const coach = await coachRepository.findOne({ where: { id: payload.sub } });
  if (
    !coach ||
    coach.coachType !== CoachType.Founder ||
    !coach.socialId ||
    socialIdHash(coach.socialId) !== payload.sh
  ) {
    return "forbidden";
  }
  return { coachId: coach.id };
}

/** 只有通過驗證的有效 Founder 才能通過；log 中不得出現 token */
@Injectable()
export class AdminGuard implements CanActivate {
  private readonly logger = new Logger(AdminGuard.name);

  constructor(
    private readonly tokens: AdminTokenService,
    @InjectRepository(Coach)
    private readonly coachRepository: Repository<Coach>,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (!this.tokens.readSecret()) {
      this.logger.error("admin-guard: secret invalid");
      throw new InternalServerErrorException();
    }
    const req = context.switchToHttp().getRequest<AdminRequest>();
    const result = await authenticate(this.tokens, this.coachRepository, req);
    if (result === "unauthorized") throw new UnauthorizedException();
    if (result === "forbidden") throw new ForbiddenException();
    req.admin = result;
    return true;
  }
}
