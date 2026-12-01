import {
  BadRequestException,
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
import { DataSource, In, IsNull, Not, Repository } from "typeorm";
import {
  BindFreelanceCoachDto,
  CreateFreelanceCoachDto,
  UpdateFreelanceCoachDto,
} from "../dto/freelance-coach.dto";
import { Coach } from "../entities/coach.entity";
import { FreelanceCoach } from "../entities/freelance-coach.entity";
import { Trainee } from "../entities/trainee.entity";
import { VenueRental } from "../entities/venue-rental.entity";
import { VenueRentalStatus } from "../enums/enum-constant";
import { lockSocialId } from "../utils/bind-lock";
import { dbErrorInfo, isLockTimeout } from "../utils/db-error";
import {
  affectedCount,
  generateInviteToken,
  hashInviteToken,
} from "../utils/invite-token";
import { runWithCoachLock } from "../utils/overlap";
import {
  CHECKIN_DEADLINE_SQL,
  RentalDisplayStatus,
  deriveRentalStatus,
} from "../utils/rental-status";
import {
  CHECKIN_WINDOW_MINUTES,
  LATE_CREATE_GRACE_MINUTES,
  currentMonth,
  minutesBetween,
  monthRange,
} from "../utils/rental-time";
import { buildBindNote } from "../utils/sanitize-text";
import {
  FreelanceRichMenuService,
  RichMenuResult,
} from "./freelance-rich-menu.service";
import { LineLoginService } from "./line-login.service";

const PG_UNIQUE_VIOLATION = "23505";
const UQ_FREELANCE_SOCIAL_ID_ACTIVE = "UQ_FreelanceCoach_socialId_active";

export const MSG_INVITE_GONE = "邀請連結已失效，請聯繫管理者重新取得";
export const MSG_BIND_COACH = "此 LINE 帳號已是教練帳號，無法綁定為自由教練";
export const MSG_BIND_TRAINEE =
  "此 LINE 帳號已註冊為學員，無法綁定為自由教練，請聯繫管理者";
export const MSG_BIND_OTHER = "此 LINE 帳號已綁定其他自由教練";
const MSG_NOT_FOUND = "找不到此自由教練";
const MSG_BUSY = "系統忙碌，請稍後再試";
const MSG_SERVER = "伺服器發生錯誤，請稍後再試";

export interface FreelanceCoachView {
  id: number;
  name: string;
  note: string;
  bound: boolean;
  inviteActive: boolean;
  conflictWith: "Coach" | "Trainee" | null;
  createdDate: string;
}

export interface FreelanceRentalView {
  id: number;
  startAt: string;
  endAt: string;
  minutes: number;
  status: VenueRentalStatus;
  checkedInAt: string | null;
  displayStatus: RentalDisplayStatus;
  createdDate: string;
}

// 共用工具已抽到 utils/invite-token.ts；re-export 讓既有 import 不需修改
export {
  affectedCount,
  generateInviteToken,
  hashInviteToken,
} from "../utils/invite-token";

/**
 * 無狀態的 link：呼叫保護入口 link 一次，不寫 DB。
 * link 完成後若教練已被刪除（link 期間併發刪除）且 link 成功，代表剛刪除的教練被補上了選單，
 * 只 unlink 一次（與刪除時相同的保護入口；Trainee 衝突時恢復學員選單）並記 log，不做標記補償。
 * 回傳 link 的結果，以及教練在 link 之後是否仍有效。
 */
export async function linkWithDeleteGuard(
  repository: Repository<FreelanceCoach>,
  richMenu: FreelanceRichMenuService,
  logger: Logger,
  id: number,
  socialId: string,
): Promise<{ result: RichMenuResult; active: boolean }> {
  const result = await richMenu.link(socialId);
  if (result === "skipped-conflict") return { result, active: true };
  // repository 預設不含軟刪除資料
  const active = await repository.exists({ where: { id } });
  if (!active && result === "ok") {
    logger.warn("freelance-coach:link-after-delete unlinking");
    const unlinked = await richMenu.unlink(socialId, {
      allowTraineeConflict: true,
    });
    if (unlinked === "failed") {
      logger.warn("freelance-coach:link-after-delete unlink-failed");
    }
  }
  return { result, active };
}

const iso = (date: Date | null | undefined): string | null =>
  date ? new Date(date).toISOString() : null;

@Injectable()
export class FreelanceCoachService {
  private readonly logger = new Logger(FreelanceCoachService.name);

  constructor(
    @InjectRepository(FreelanceCoach)
    private readonly coachRepository: Repository<FreelanceCoach>,
    @InjectRepository(VenueRental)
    private readonly rentalRepository: Repository<VenueRental>,
    @InjectRepository(Coach)
    private readonly baseCoachRepository: Repository<Coach>,
    @InjectRepository(Trainee)
    private readonly traineeRepository: Repository<Trainee>,
    private readonly dataSource: DataSource,
    private readonly richMenu: FreelanceRichMenuService,
    private readonly lineLoginService: LineLoginService,
  ) {}

  /* ------------------------------------------------------------------ *
   * A1 列表
   * ------------------------------------------------------------------ */

  async list(): Promise<FreelanceCoachView[]> {
    const rows = await this.coachRepository
      .createQueryBuilder("fc")
      .addSelect(["fc.socialId", "fc.inviteToken"])
      .orderBy("fc.id", "ASC")
      .getMany();
    const conflicts = await this.lookupConflicts(
      rows.map((row) => row.socialId).filter((id): id is string => !!id),
    );
    return rows.map((row) =>
      this.toView(
        row,
        row.socialId ? (conflicts.get(row.socialId) ?? null) : null,
      ),
    );
  }

  /* ------------------------------------------------------------------ *
   * A2 建立 / A3 編輯
   * ------------------------------------------------------------------ */

  async create(
    dto: CreateFreelanceCoachDto,
  ): Promise<{ coach: FreelanceCoachView; inviteToken: string }> {
    const inviteToken = generateInviteToken();
    const saved = await this.coachRepository.save(
      this.coachRepository.create({
        name: dto.name,
        note: dto.note ?? "",
        inviteToken: hashInviteToken(inviteToken),
      }),
    );
    return { coach: await this.viewOf(saved.id), inviteToken };
  }

  async update(
    id: number,
    dto: UpdateFreelanceCoachDto,
  ): Promise<FreelanceCoachView> {
    await this.requireActive(id);
    const patch: Partial<Pick<FreelanceCoach, "name" | "note">> = {};
    if (dto.name !== undefined) patch.name = dto.name;
    if (dto.note !== undefined) patch.note = dto.note;
    if (Object.keys(patch).length > 0) {
      // 條件帶 deletedDate IS NULL：與刪除併發時，已刪除的教練不可被改寫
      const updated = await this.coachRepository.update(
        { id, deletedDate: IsNull() },
        patch,
      );
      if (updated?.affected === 0) throw new NotFoundException(MSG_NOT_FOUND);
    }
    return this.viewOf(id);
  }

  /* ------------------------------------------------------------------ *
   * A4 刪除
   * ------------------------------------------------------------------ */

  async remove(id: number): Promise<{
    deleted: true;
    richMenuUnlinked: boolean | null;
    cancelledReservations: number;
  }> {
    const now = new Date();
    await this.requireActive(id);

    // 階段一：transaction 內（先取得教練鎖）。軟刪除的同時把 socialId 清成 NULL（程序在兩階段之間中斷也不會殘留），
    // 舊值由 CTE 在鎖內取得（RETURNING old."socialId"），
    // 不使用鎖外讀到的值，才能與 bind / 補 link 的併發序列化
    let cancelledReservations = 0;
    let socialId: string | null = null;
    try {
      const phase1 = await runWithCoachLock(
        this.dataSource,
        id,
        async (manager) => {
          const deleted = await manager.query<unknown>(
            `WITH old AS (
               SELECT "id", "socialId" FROM "FreelanceCoach"
                WHERE "id" = $1 AND "deletedDate" IS NULL FOR UPDATE)
             UPDATE "FreelanceCoach" fc
                SET "deletedDate" = $2, "inviteToken" = NULL, "note" = '', "updatedDate" = $2, "socialId" = NULL
               FROM old WHERE fc."id" = old."id"
           RETURNING old."id", old."socialId"`,
            [id, now],
          );
          if (affectedCount(deleted) !== 1) {
            throw new NotFoundException(MSG_NOT_FOUND);
          }
          const rows = Array.isArray(deleted) ? (deleted[0] as unknown) : null;
          const lockedSocialId = Array.isArray(rows)
            ? (rows[0] as { socialId?: string | null } | undefined)?.socialId
            : null;
          // 取消所有「尚未變成未到」的 Reserved（含已進入簽到時間窗的）：
          // 簽到截止 >= now。已簽到（CheckedIn）與已確定未到
          // （簽到截止 < now，與 NO_SHOW_SQL 互補、沒有缺口也不重疊）的紀錄保留。
          // startAt 下界：截止最多為 start + W + G，更早開始的列必定已是未到
          // （語意不變，且讓 (freelanceCoach, startAt) 索引可用）
          const cancelled = await manager.query<unknown>(
            `UPDATE "VenueRental" SET "deletedDate" = $2, "updatedDate" = $2
              WHERE "freelanceCoach" = $1 AND "status" = 'Reserved' AND "deletedDate" IS NULL
                AND "startAt" >= $2::timestamp - make_interval(mins => ${CHECKIN_WINDOW_MINUTES + LATE_CREATE_GRACE_MINUTES})
                AND ${CHECKIN_DEADLINE_SQL} >= $2::timestamp`,
            [id, now],
          );
          return {
            cancelled: affectedCount(cancelled),
            socialId: lockedSocialId ?? null,
          };
        },
      );
      cancelledReservations = phase1.cancelled;
      socialId = phase1.socialId;
    } catch (error) {
      this.rethrow("remove", error);
    }

    // 階段二：commit 之後處理選單（Q31：只有這裡允許對 Trainee 衝突 unlink）
    let richMenuUnlinked: boolean | null = null;
    if (socialId) {
      const result = await this.richMenu.unlink(socialId, {
        allowTraineeConflict: true,
      });
      richMenuUnlinked = result === "ok";
      // socialId 已在階段一清除；unlink 失敗時，只有對方按下場租選單才會補救
      if (result === "failed") {
        this.logger.warn(`freelance-coach:remove unlink-failed id=${id}`);
      }
    }

    return { deleted: true, richMenuUnlinked, cancelledReservations };
  }

  /* ------------------------------------------------------------------ *
   * A5 重新產生邀請 / A6 重新綁定選單
   * ------------------------------------------------------------------ */

  async regenerateInvite(id: number): Promise<{ inviteToken: string }> {
    const target = await this.requireActive(id);
    if (target.socialId) {
      throw new ConflictException("此教練已綁定，無法重新產生邀請");
    }
    const inviteToken = generateInviteToken();
    // 條件式更新：與綁定 / 刪除併發時，已綁定或已刪除的教練不會被寫入新的邀請
    const updated = await this.coachRepository.update(
      { id, socialId: IsNull(), deletedDate: IsNull() },
      { inviteToken: hashInviteToken(inviteToken) },
    );
    if (updated?.affected === 0) {
      throw new ConflictException("此教練已綁定或已刪除，無法重新產生邀請");
    }
    return { inviteToken };
  }

  async relinkRichMenu(id: number): Promise<{ linked: boolean }> {
    const target = await this.requireActive(id);
    if (!target.socialId) {
      throw new ConflictException("此教練尚未綁定 LINE 帳號");
    }
    // 不傳入任何 unlink 選項；link 內建 Coach / Trainee 保護
    const { result, active } = await linkWithDeleteGuard(
      this.coachRepository,
      this.richMenu,
      this.logger,
      id,
      target.socialId,
    );
    if (result === "skipped-conflict") {
      throw new ConflictException(
        "此 LINE 帳號同時是教練或學員帳號，無法套用自由教練選單",
      );
    }
    // link 之後教練已被刪除
    if (!active) throw new NotFoundException(MSG_NOT_FOUND);
    return { linked: result === "ok" };
  }

  /* ------------------------------------------------------------------ *
   * A7 場租紀錄
   * ------------------------------------------------------------------ */

  async rentals(
    id: number,
    month?: string,
  ): Promise<{
    month: string;
    checkedIn: number;
    noShow: number;
    upcoming: number;
    items: FreelanceRentalView[];
  }> {
    const now = new Date();
    await this.requireActive(id);
    const label = month ?? currentMonth(now);
    const range = monthRange(label);
    if (!range) throw new BadRequestException("月份格式必須為 YYYY-MM");

    const rows = await this.rentalRepository
      .createQueryBuilder("rental")
      .where(`"rental"."freelanceCoach" = :id`, { id })
      .andWhere(`"rental"."startAt" >= :from AND "rental"."startAt" < :to`, {
        from: range.from,
        to: range.to,
      })
      .orderBy(`"rental"."startAt"`, "ASC")
      .addOrderBy(`"rental"."id"`, "ASC")
      .getMany();

    const items = rows.map<FreelanceRentalView>((row) => ({
      id: row.id,
      startAt: new Date(row.startAt).toISOString(),
      endAt: new Date(row.endAt).toISOString(),
      minutes: minutesBetween(row.startAt, row.endAt),
      status: row.status,
      checkedInAt: iso(row.checkedInAt),
      displayStatus: deriveRentalStatus(row, now),
      createdDate: new Date(row.createdDate).toISOString(),
    }));

    return {
      month: label,
      checkedIn: items.filter((i) => i.status === VenueRentalStatus.CheckedIn)
        .length,
      noShow: items.filter((i) => i.displayStatus === "NoShow").length,
      upcoming: items.filter(
        (i) =>
          i.displayStatus === "Reserved" || i.displayStatus === "CheckInOpen",
      ).length,
      items,
    };
  }

  /* ------------------------------------------------------------------ *
   * A8 預覽 / A9 綁定（公開）
   * ------------------------------------------------------------------ */

  async previewInvite(inviteToken: string): Promise<{ name: string }> {
    const target = await this.findBindable(hashInviteToken(inviteToken));
    if (!target) throw new GoneException(MSG_INVITE_GONE);
    return { name: target.name };
  }

  async bind(
    dto: BindFreelanceCoachDto,
  ): Promise<{ name: string; richMenuLinked: boolean }> {
    const hash = hashInviteToken(dto.inviteToken);

    // 預檢：查不到 → 410，不呼叫 LINE
    const target = await this.findBindable(hash);
    if (!target) throw new GoneException(MSG_INVITE_GONE);

    const profile = await this.lineLoginService.exchange({
      code: dto.code,
      redirectUri: dto.redirectUri,
      nonce: dto.nonce,
    });
    const socialId = profile.userId;
    // exchange 之後才取時間（可能已過數秒）
    const now = new Date();

    // 身分互斥：已軟刪除的 Coach / Trainee 不算衝突（repository 預設不含軟刪除資料）
    if (await this.baseCoachRepository.exists({ where: { socialId } })) {
      throw new ConflictException(MSG_BIND_COACH);
    }
    if (await this.traineeRepository.exists({ where: { socialId } })) {
      throw new ConflictException(MSG_BIND_TRAINEE);
    }
    if (await this.coachRepository.exists({ where: { socialId } })) {
      throw new ConflictException(MSG_BIND_OTHER);
    }

    // 名稱為空時回傳 null，由 COALESCE 保留原本的 note
    const bindNote = buildBindNote(profile.displayName);

    try {
      // 與刪除共用同一把教練鎖：bind 與 remove 序列化
      const bound = await runWithCoachLock(
        this.dataSource,
        target.id,
        async (manager) => {
          // 與一般教練綁定、學員註冊取同一把 socialId 鎖，並在鎖內以交易 manager 重新檢查互斥，
          // 避免同一個 LINE 帳號同時被綁成 Coach / Trainee 與自由教練
          await lockSocialId(manager, socialId);
          if (
            await manager.getRepository(Coach).exists({ where: { socialId } })
          ) {
            throw new ConflictException(MSG_BIND_COACH);
          }
          if (
            await manager.getRepository(Trainee).exists({ where: { socialId } })
          ) {
            throw new ConflictException(MSG_BIND_TRAINEE);
          }
          // 其他有效的自由教練（排除目標本身）；DB 的唯一索引是最後防線
          if (
            await manager.getRepository(FreelanceCoach).exists({
              where: { socialId, deletedDate: IsNull(), id: Not(target.id) },
            })
          ) {
            throw new ConflictException(MSG_BIND_OTHER);
          }
          const updated = await manager.query<unknown>(
            `UPDATE "FreelanceCoach"
              SET "socialId" = $1, "note" = COALESCE($2, "note"),
                  "inviteToken" = NULL, "updatedDate" = $5
            WHERE "id" = $3 AND "inviteToken" = $4
              AND "socialId" IS NULL AND "deletedDate" IS NULL
        RETURNING "id"`,
            [socialId, bindNote, target.id, hash, now],
          );
          if (affectedCount(updated) !== 1) return false;
          // 同一個 LINE 帳號先前綁定過、已軟刪除的舊紀錄：清除 socialId
          await manager.query(
            `UPDATE "FreelanceCoach"
              SET "socialId" = NULL, "updatedDate" = $2
            WHERE "socialId" = $1 AND "deletedDate" IS NOT NULL`,
            [socialId, now],
          );
          return true;
        },
      );
      if (!bound) throw new GoneException(MSG_INVITE_GONE);
    } catch (error) {
      if (error instanceof HttpException) throw error;
      if (isLockTimeout(error)) throw new ServiceUnavailableException(MSG_BUSY);
      const info = dbErrorInfo(error);
      if (
        info.code === PG_UNIQUE_VIOLATION &&
        info.constraint === UQ_FREELANCE_SOCIAL_ID_ACTIVE
      ) {
        throw new ConflictException(MSG_BIND_OTHER);
      }
      this.logger.error(
        `freelance-coach:bind failed ${JSON.stringify(dbErrorInfo(error))}`,
      );
      throw new InternalServerErrorException(MSG_SERVER);
    }

    // 經過保護入口執行 link 一次；link 失敗不影響綁定，只記固定訊息（不含 userId / token）
    let linkResult: RichMenuResult = "failed";
    let linkActive = true;
    try {
      ({ result: linkResult, active: linkActive } = await linkWithDeleteGuard(
        this.coachRepository,
        this.richMenu,
        this.logger,
        target.id,
        socialId,
      ));
    } catch (error) {
      this.logger.error(
        `freelance-coach:bind link failed ${JSON.stringify(dbErrorInfo(error))}`,
      );
    }
    if (linkResult === "failed") {
      this.logger.warn(`freelance-coach:bind link-failed id=${target.id}`);
    }
    this.logger.log(
      `freelance-coach:bind ok id=${target.id} link=${linkActive ? linkResult : "deleted"}`,
    );
    return {
      name: target.name,
      richMenuLinked: linkActive && linkResult === "ok",
    };
  }

  /* ------------------------------------------------------------------ *
   * 內部
   * ------------------------------------------------------------------ */

  /** 未軟刪除的教練（含 select: false 的欄位）；找不到回傳 null */
  private async loadActive(id: number): Promise<FreelanceCoach | null> {
    return this.coachRepository
      .createQueryBuilder("fc")
      .addSelect(["fc.socialId", "fc.inviteToken"])
      .where("fc.id = :id", { id })
      .getOne();
  }

  private async requireActive(id: number): Promise<FreelanceCoach> {
    const row = await this.loadActive(id);
    if (!row) throw new NotFoundException(MSG_NOT_FOUND);
    return row;
  }

  private async viewOf(id: number): Promise<FreelanceCoachView> {
    const row = await this.requireActive(id);
    const conflicts = await this.lookupConflicts(
      row.socialId ? [row.socialId] : [],
    );
    return this.toView(
      row,
      row.socialId ? (conflicts.get(row.socialId) ?? null) : null,
    );
  }

  /** 邀請有效：hash 相符、尚未綁定、未軟刪除 */
  private async findBindable(
    hash: string,
  ): Promise<{ id: number; name: string } | null> {
    const row = await this.coachRepository
      .createQueryBuilder("fc")
      .where("fc.inviteToken = :hash", { hash })
      .andWhere("fc.socialId IS NULL")
      .getOne();
    return row ? { id: row.id, name: row.name } : null;
  }

  /** socialId → 衝突對象（Coach 優先於 Trainee）；只看未軟刪除的資料 */
  private async lookupConflicts(
    socialIds: string[],
  ): Promise<Map<string, "Coach" | "Trainee">> {
    const result = new Map<string, "Coach" | "Trainee">();
    if (socialIds.length === 0) return result;
    const [coaches, trainees] = await Promise.all([
      this.baseCoachRepository.find({ where: { socialId: In(socialIds) } }),
      this.traineeRepository.find({ where: { socialId: In(socialIds) } }),
    ]);
    for (const trainee of trainees) result.set(trainee.socialId, "Trainee");
    for (const coach of coaches) result.set(coach.socialId, "Coach");
    return result;
  }

  /** 回應中不得包含 socialId / inviteToken */
  private toView(
    row: FreelanceCoach,
    conflictWith: "Coach" | "Trainee" | null,
  ): FreelanceCoachView {
    return {
      id: row.id,
      name: row.name,
      note: row.note,
      bound: !!row.socialId,
      inviteActive: !!row.inviteToken,
      conflictWith,
      createdDate: new Date(row.createdDate).toISOString(),
    };
  }

  private rethrow(label: string, error: unknown): never {
    if (error instanceof HttpException) throw error;
    if (isLockTimeout(error)) throw new ServiceUnavailableException(MSG_BUSY);
    this.logger.error(
      `freelance-coach:${label} failed ${JSON.stringify(dbErrorInfo(error))}`,
    );
    throw new InternalServerErrorException(MSG_SERVER);
  }
}
