import {
  ConflictException,
  GoneException,
  HttpException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { DataSource, IsNull, Not, Repository } from "typeorm";
import { BindCoachDto } from "../dto/coach-invite.dto";
import { Coach } from "../entities/coach.entity";
import { FreelanceCoach } from "../entities/freelance-coach.entity";
import { Trainee } from "../entities/trainee.entity";
import { CoachType } from "../enums/enum-constant";
import { lockSocialId } from "../utils/bind-lock";
import { dbErrorInfo, isLockTimeout } from "../utils/db-error";
import {
  affectedCount,
  generateInviteToken,
  hashInviteToken,
} from "../utils/invite-token";
import type { MeView } from "../auth/principal";
import { LineLoginService } from "./line-login.service";
import { PrincipalService, toMe } from "./principal.service";
import { UserSession, UserSessionService } from "./user-session.service";

const PG_UNIQUE_VIOLATION = "23505";
const UQ_COACH_SOCIAL_ID_ACTIVE = "UQ_Coach_socialId_active";

export const MSG_INVITE_GONE = "邀請連結已失效，請聯繫管理者重新取得";
export const MSG_BIND_OTHER_COACH = "此 LINE 帳號已綁定其他教練";
export const MSG_BIND_TRAINEE =
  "此 LINE 帳號已註冊為學員，無法綁定為教練，請聯繫管理者";
export const MSG_BIND_FREELANCE =
  "此 LINE 帳號已綁定為自由教練，無法綁定為教練";
const MSG_NOT_FOUND = "找不到此教練";
const MSG_FOUNDER = "創辦人帳號不可透過邀請綁定";
const MSG_BOUND = "此教練已綁定，無法產生邀請";
const MSG_CHANGED = "此教練已綁定或已變更，無法產生邀請";
const MSG_BUSY = "系統忙碌，請稍後再試";
const MSG_SERVER = "伺服器發生錯誤，請稍後再試";

/**
 * C4 的回應。session 與 me 只在「綁定成功且 PrincipalService 解析為單一身分」時才有；
 * 否則省略（綁定結果維持成功），前端顯示「綁定完成，請重新登入」。
 */
export interface CoachBindResult {
  coachId: number;
  name: string;
  session?: UserSession;
  me?: MeView;
}

export interface CoachInviteStatus {
  id: number;
  inviteActive: boolean;
}

/**
 * 一般教練的邀請綁定（C1–C4）。
 * 綁定時 LINE userId 一律由後端以授權碼交換取得，不信任前端傳入的 socialId。
 * log 只記錄結果、目標 coach id 與操作者；不得出現 userId / socialId / token / hash / displayName。
 */
@Injectable()
export class CoachInviteService {
  private readonly logger = new Logger(CoachInviteService.name);

  constructor(
    @InjectRepository(Coach)
    private readonly coachRepository: Repository<Coach>,
    private readonly dataSource: DataSource,
    private readonly lineLoginService: LineLoginService,
    private readonly userSessionService: UserSessionService,
    private readonly principalService: PrincipalService,
  ) {}

  /* C1 邀請狀態列表：在 DB 層投影布林值，不把 hash 撈回應用層 */
  async listInviteStatus(): Promise<CoachInviteStatus[]> {
    const rows = await this.coachRepository
      .createQueryBuilder("coach")
      .select(`"coach"."id"`, "id")
      .addSelect(`("coach"."inviteToken" IS NOT NULL)`, "inviteActive")
      .where(`"coach"."deletedDate" IS NULL`)
      .orderBy(`"coach"."id"`, "ASC")
      .getRawMany<{ id: number | string; inviteActive: boolean }>();
    return rows.map((row) => ({
      id: Number(row.id),
      inviteActive: row.inviteActive === true,
    }));
  }

  /* C2 產生 / 重新產生邀請（覆寫 hash，舊 token 立即失效） */
  async generateInvite(
    id: number,
    adminCoachId: number,
  ): Promise<{ inviteToken: string }> {
    const target = await this.coachRepository.findOne({ where: { id } });
    if (!target) throw new NotFoundException(MSG_NOT_FOUND);
    if (target.coachType === CoachType.Founder) {
      this.logger.warn(
        `coach-invite:generate rejected reason=founder admin=${adminCoachId} target=${id}`,
      );
      throw new ConflictException(MSG_FOUNDER);
    }
    if (target.socialId !== "") {
      this.logger.warn(
        `coach-invite:generate rejected reason=bound admin=${adminCoachId} target=${id}`,
      );
      throw new ConflictException(MSG_BOUND);
    }

    const inviteToken = generateInviteToken();
    // 條件式更新：與綁定 / 升級 / 刪除併發時，不會寫入新的邀請
    const updated = await this.coachRepository.update(
      {
        id,
        socialId: "",
        deletedDate: IsNull(),
        coachType: Not(CoachType.Founder),
      },
      { inviteToken: hashInviteToken(inviteToken) },
    );
    if (updated?.affected !== 1) {
      this.logger.warn(
        `coach-invite:generate rejected reason=changed admin=${adminCoachId} target=${id}`,
      );
      throw new ConflictException(MSG_CHANGED);
    }
    this.logger.log(
      `coach-invite:generate ok admin=${adminCoachId} target=${id}`,
    );
    return { inviteToken };
  }

  /* C3 預覽（公開）：只回名稱 */
  async previewInvite(inviteToken: string): Promise<{ name: string }> {
    const target = await this.findBindable(hashInviteToken(inviteToken));
    if (!target) throw new GoneException(MSG_INVITE_GONE);
    return { name: target.name };
  }

  /* C4 綁定（公開） */
  async bind(dto: BindCoachDto): Promise<CoachBindResult> {
    const hash = hashInviteToken(dto.inviteToken);

    // USER_SESSION_SECRET 必須最先確認合格（早於預檢、呼叫 LINE 與進入 DB 交易），
    // 避免「綁定已完成、邀請已消耗，卻因 secret 缺少而回 500」的部分成功狀態；
    // 也避免 secret 壞掉時，用 410 / 500 的差異探測邀請是否有效
    if (!this.userSessionService.readSecret()) {
      this.logger.error("coach-invite:bind user-session secret invalid");
      throw new InternalServerErrorException(MSG_SERVER);
    }

    // 預檢：查不到 → 410，不呼叫 LINE（避免無效 token 消耗上游配額）
    const target = await this.findBindable(hash);
    if (!target) throw new GoneException(MSG_INVITE_GONE);

    // userId 由後端交換取得；錯誤（400 / 401 / 500 / 502）原樣傳出
    const profile = await this.lineLoginService.exchange({
      code: dto.code,
      redirectUri: dto.redirectUri,
      nonce: dto.nonce,
    });
    const socialId = profile.userId;
    // exchange 之後才取時間（可能已過數秒）
    const now = new Date();

    try {
      const bound = await this.dataSource.transaction(async (manager) => {
        // 以下全部使用交易 manager：互斥檢查必須與鎖、UPDATE 在同一個連線上
        await lockSocialId(manager, socialId);

        // 身分互斥（已軟刪除的紀錄不算衝突；repository 預設不含軟刪除資料）
        if (
          await manager.getRepository(Coach).exists({ where: { socialId } })
        ) {
          throw new ConflictException(MSG_BIND_OTHER_COACH);
        }
        if (
          await manager.getRepository(Trainee).exists({ where: { socialId } })
        ) {
          throw new ConflictException(MSG_BIND_TRAINEE);
        }
        if (
          await manager
            .getRepository(FreelanceCoach)
            .exists({ where: { socialId, deletedDate: IsNull() } })
        ) {
          throw new ConflictException(MSG_BIND_FREELANCE);
        }

        const updated = await manager.query<unknown>(
          `UPDATE "Coach"
              SET "socialId" = $1, "inviteToken" = NULL, "updatedDate" = $4
            WHERE "id" = $2 AND "inviteToken" = $3
              AND "socialId" = '' AND "deletedDate" IS NULL
              AND "coachType" <> 'Founder'
        RETURNING "id", "name"`,
          [socialId, target.id, hash, now],
        );
        if (affectedCount(updated) !== 1) {
          throw new GoneException(MSG_INVITE_GONE);
        }
        // coachId / name 取自 RETURNING，不使用預檢時讀到的值
        type Row = { id: number; name: string };
        const raw = updated as unknown[];
        const rows = (Array.isArray(raw[0]) ? raw[0] : raw) as Row[];
        return { coachId: Number(rows[0].id), name: rows[0].name };
      });
      this.logger.log(`coach-invite:bind ok target=${bound.coachId}`);
      return {
        ...bound,
        ...(await this.issueSession(socialId, bound.coachId)),
      };
    } catch (error) {
      if (error instanceof HttpException) throw error;
      if (isLockTimeout(error)) throw new ServiceUnavailableException(MSG_BUSY);
      const info = dbErrorInfo(error);
      if (
        info.code === PG_UNIQUE_VIOLATION &&
        info.constraint === UQ_COACH_SOCIAL_ID_ACTIVE
      ) {
        throw new ConflictException(MSG_BIND_OTHER_COACH);
      }
      this.logger.error(`coach-invite:bind failed ${JSON.stringify(info)}`);
      throw new InternalServerErrorException(MSG_SERVER);
    }
  }

  /**
   * 交易提交後解析身分並簽發 session。交易保證提交時沒有其他有效的 Coach / Trainee / FreelanceCoach，
   * 因此理論上一定解析為單一 coach；若仍多筆命中（資料在交易後被改動）或解析失敗，
   * 綁定結果維持成功，只是省略 session 與 me（PrincipalService 已發出告警）。
   */
  private async issueSession(
    socialId: string,
    boundCoachId: number,
  ): Promise<{ session?: UserSession; me?: MeView }> {
    try {
      const resolution = await this.principalService.resolve(socialId);
      if (resolution.kind !== "ok" || !resolution.principal) return {};
      // 只在解析結果就是剛綁定的那位一般教練時才簽發；其他情形（身分被改動等）省略
      const principal = resolution.principal;
      if (principal.role !== "coach" || principal.coachId !== boundCoachId) {
        return {};
      }
      return {
        session: this.userSessionService.sign(socialId),
        me: toMe(resolution.principal),
      };
    } catch (error) {
      // 綁定已提交；不得把後續的簽發失敗變成 500
      this.logger.error(
        `coach-invite:bind session failed ${JSON.stringify(dbErrorInfo(error))}`,
      );
      return {};
    }
  }

  /** 可綁定的教練：邀請符合、未綁定、非 Founder、未軟刪除（repository 預設不含軟刪除資料） */
  private async findBindable(hash: string): Promise<Coach | null> {
    return this.coachRepository.findOne({
      where: {
        inviteToken: hash,
        socialId: "",
        coachType: Not(CoachType.Founder),
      },
    });
  }
}
