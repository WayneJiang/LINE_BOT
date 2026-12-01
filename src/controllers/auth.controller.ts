import {
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  HttpCode,
  InternalServerErrorException,
  Logger,
  Post,
  UnauthorizedException,
} from "@nestjs/common";
import { AuthPolicy } from "../auth/auth-policy.decorator";
import type { MeView } from "../auth/principal";
import { LineLoginDto } from "../dto/line-login.dto";
import { LineLoginService } from "../services/line-login.service";
import {
  AdminSession,
  AdminTokenService,
} from "../services/admin-token.service";
import { PrincipalService, toMe } from "../services/principal.service";
import { TraineeLineNameService } from "../services/trainee-line-name.service";
import {
  UserSession,
  UserSessionService,
} from "../services/user-session.service";

export const MSG_ACCOUNT_CONFLICT = "帳號資料需要管理員確認，請聯繫管理員";
export const MSG_ACCOUNT_DISABLED = "帳號已停用，請聯繫管理員";

// 注意：此 endpoint 以伺服器端授權碼向 LINE 換取使用者身分。
// 回應帶 user session 與 me；只有 principal 的角色是 Founder 時，才額外簽發管理員 token（admin）。
@Controller("auth")
export class AuthController {
  private readonly logger = new Logger(AuthController.name);

  constructor(
    private readonly lineLoginService: LineLoginService,
    private readonly adminTokenService: AdminTokenService,
    private readonly userSessionService: UserSessionService,
    private readonly principalService: PrincipalService,
    private readonly traineeLineName: TraineeLineNameService,
  ) {}

  /**
   * 處理順序（4.5 規則 7）：
   * 1. DTO 驗證 code 格式（全域 ValidationPipe）；
   * 2. USER_SESSION_SECRET 合格才繼續（不合格回 500，且不呼叫 LINE，避免白白消耗授權碼）；
   * 3. exchange（含 id_token claims 的本地比對）；
   * 4. PrincipalService.resolve：多筆命中回 409、已停用回 403，兩者都不簽發任何 token；
   * 5. 簽發 user session；
   * 6. 只有 founder 才簽發 admin token；
   * 7. 學員：把 LINE 顯示名稱寫入 Trainee.lineDisplayName（有逾時，失敗只記 log，不影響登入）。
   * 回應只含 { session, me, admin? }：不含 displayName、userId（socialId）與 freelanceCoach（決策 Q11、Q21）。
   */
  @Post("line-login")
  @HttpCode(200)
  @AuthPolicy.public()
  async lineLogin(@Body() dto: LineLoginDto): Promise<{
    session: UserSession;
    me: MeView;
    admin?: AdminSession;
  }> {
    if (!this.userSessionService.readSecret()) {
      this.logger.error("auth: user-session secret invalid");
      throw new InternalServerErrorException();
    }

    const profile = await this.lineLoginService.exchange(dto);

    const resolution = await this.principalService.resolve(profile.userId);
    if (resolution.kind === "conflict") {
      throw new ConflictException(MSG_ACCOUNT_CONFLICT);
    }
    if (resolution.kind === "disabled") {
      throw new ForbiddenException(MSG_ACCOUNT_DISABLED);
    }
    if (resolution.kind !== "ok" || !resolution.principal) {
      throw new UnauthorizedException();
    }
    const principal = resolution.principal;

    const session = this.userSessionService.sign(profile.userId);
    const admin =
      principal.role === "founder"
        ? await this.adminTokenService.issueForSocialId(profile.userId)
        : null;

    // profile.displayName 只在伺服器內部使用，不放進 HTTP 回應
    await this.traineeLineName.refresh(
      principal,
      profile.userId,
      profile.displayName,
    );

    return {
      session,
      me: toMe(principal),
      ...(admin ? { admin } : {}),
    };
  }
}
