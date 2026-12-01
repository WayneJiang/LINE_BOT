import { Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { InjectRepository } from "@nestjs/typeorm";
import { messagingApi, webhook } from "@line/bot-sdk";
import { DataSource, EntityManager, Repository } from "typeorm";
import { readMessagingAccessToken } from "../config/line-messaging.config";
import { Coach } from "../entities/coach.entity";
import { FreelanceCoach } from "../entities/freelance-coach.entity";
import { Trainee } from "../entities/trainee.entity";
import { VenueRental } from "../entities/venue-rental.entity";
import { VenueRentalStatus } from "../enums/enum-constant";
import { dbErrorInfo, isLockTimeout } from "../utils/db-error";
import {
  bubble,
  cancelConfirmMessage,
  carousel,
  flexMessage,
  reservationBubble,
} from "../utils/freelance-rental-flex";
import { truncateUtf16 } from "../utils/line-flex";
import {
  FcrAction,
  buildFcr,
  freelanceCommandOf,
  parseFcrPostback,
} from "../utils/freelance-postback";
import { LINE_USER_ID_PATTERN } from "../utils/line-user-id";
import { OverlapRow, findOverlap, runWithCoachLock } from "../utils/overlap";
import {
  CANCEL_SELECT_SQL,
  CANCEL_SQL,
  CHECKED_IN_NOW_SQL,
  CHECKIN_ELIGIBLE_SQL,
  CancelDiagnosis,
  MY_RESERVATIONS_FIRST_SQL,
  MY_RESERVATIONS_NEXT_SQL,
  diagnoseCancellable,
  formatAuditLog,
  returningRows,
  runWithCoachTryLock,
} from "../utils/rental-cancel";
import {
  MSG_STALE,
  RENTAL_DURATION_TEXT,
  rentalErrorMessage,
} from "../utils/rental-messages";
import {
  CHECKIN_DEADLINE_SQL,
  deriveRentalStatus,
} from "../utils/rental-status";
import {
  CHECKIN_WINDOW_MINUTES,
  CLOSE_TIME,
  MAX_RENTAL_MINUTES,
  OPEN_TIME,
  RentalErrorCode,
  checkInDeadline,
  earliestReservableStart,
  endOfTaipeiDay,
  formatClock,
  formatPickerDatetime,
  formatTaipei,
  hasReservableCurrentSlot,
  isAfterCheckInDeadline,
  isBeforeCheckInWindow,
  isCheckInOpen,
  lastStartOf,
  latestReservableStart,
  minutesBetween,
  nextReservableStart,
  parsePickerDatetime,
  rentalEnd,
  validateReservation,
} from "../utils/rental-time";
import { affectedCount, linkWithDeleteGuard } from "./freelance-coach.service";
import { FreelanceRichMenuService } from "./freelance-rich-menu.service";

const MINUTE_MS = 60 * 1000;
const WINDOW_MS = CHECKIN_WINDOW_MINUTES * MINUTE_MS;
/** 同時有多筆可簽到的預約時，最多列出的筆數（Q15） */
const MAX_CHECKIN_CHOICES = 10;

const MSG_GROUP = "請於一對一聊天中使用此功能";
const MSG_ONLY_FREELANCE = "此功能僅限已綁定的自由教練使用";
const MSG_CONFLICT =
  "此 LINE 帳號同時是教練或學員帳號，無法使用自由教練場租功能，請聯繫管理者";
const MSG_BUSY = "系統忙碌，請稍後再試";
const MSG_ERROR = "系統發生錯誤，請稍後再試";
const MSG_DUPLICATE = "此時段已登記過，不會重複建立";
const MSG_CANCEL_BUSY = "處理中，請勿重複點擊";
/** 我的預約每頁筆數（carousel 加上「更多」bubble 後總數 <= 12） */
const MY_PAGE_SIZE = 10;
const WEEKDAYS = ["日", "一", "二", "三", "四", "五", "六"];

type Message = messagingApi.Message;
type Action = messagingApi.Action;

interface Caller {
  id: number;
  name: string;
}

interface Context {
  coach: Caller;
  userId: string;
  now: Date;
}

type CallerResolution =
  | { kind: "ok"; coach: Caller }
  | { kind: "reply"; text: string; after?: () => Promise<void> }
  | { kind: "ignore" };

interface RentalRow {
  id: number;
  startAt: Date;
  endAt: Date;
  status: VenueRentalStatus;
}

/**
 * 簽到截止需要建立時間：凡是以簽到截止判斷的查詢結果都必須含 createdDate。
 * 不使用選填鍵，讓漏查 createdDate 的地方在編譯時就會被發現。
 */
type RentalDeadlineRow = RentalRow & { createdDate: Date };

/** DB 驅動可能回傳字串或 Date；統一轉成 Date（null 維持 null） */
const toDateOrNull = (value: Date | string | null | undefined): Date | null =>
  value == null ? null : new Date(value);

/**
 * 自由教練場租的 LINE webhook 流程：預約（固定時長）、簽到確認。
 * - 時間規則一律來自 rental-time.ts（營業時間、固定時長、簽到時間窗）
 * - LINE 端不直接寫入 CheckedIn：簽到只能經由 checkInConfirm
 * - 寫入（建立 / 簽到確認）都在「教練鎖」內：transaction + lock_timeout + advisory lock
 * - 不呼叫 showLoadingAnimation / getProfile；follow 的 link 與非自由教練的 unlink 補救（無狀態）都在 reply 之後
 * - 任何方法都不會往外拋出例外
 */
@Injectable()
export class FreelanceRentalLineService {
  private readonly logger = new Logger(FreelanceRentalLineService.name);
  private client: messagingApi.MessagingApiClient;

  constructor(
    private readonly configService: ConfigService,
    @InjectRepository(Coach)
    private readonly coachRepository: Repository<Coach>,
    @InjectRepository(Trainee)
    private readonly traineeRepository: Repository<Trainee>,
    @InjectRepository(FreelanceCoach)
    private readonly freelanceRepository: Repository<FreelanceCoach>,
    private readonly dataSource: DataSource,
    private readonly richMenu: FreelanceRichMenuService,
  ) {
    this.client = new messagingApi.MessagingApiClient({
      channelAccessToken: readMessagingAccessToken(this.configService),
    });
  }

  /* ------------------------------------------------------------------ *
   * 入口
   * ------------------------------------------------------------------ */

  /** 文字指令（預約場租 / 場租簽到 / 場租）；不是指令時不處理 */
  async handleText(event: webhook.MessageEvent): Promise<void> {
    const data =
      event.message?.type === "text"
        ? freelanceCommandOf(event.message.text)
        : null;
    const action = parseFcrPostback(data);
    if (!action || action.type === "invalid") return;
    await this.process(event.replyToken, event.source, action);
  }

  /** `fcr:` 開頭的 postback */
  async handlePostback(event: webhook.PostbackEvent): Promise<void> {
    const action = parseFcrPostback(event.postback?.data);
    if (action === null) return;
    // 格式不符：同樣要先通過身分檢查（一對一聊天、有效的自由教練），
    // 其他人與一般的拒絕相同，不會收到首頁按鈕
    await this.process(
      event.replyToken,
      event.source,
      action,
      event.postback?.params?.datetime,
      true,
    );
  }

  /** follow 事件：有效的自由教練一律呼叫 link（冪等；無狀態，不查也不寫選單狀態） */
  async handleFollow(event: webhook.FollowEvent): Promise<void> {
    try {
      const userId = event.source?.userId;
      if (
        event.source?.type !== "user" ||
        typeof userId !== "string" ||
        !LINE_USER_ID_PATTERN.test(userId)
      ) {
        return;
      }
      const coach = await this.findActive(userId);
      if (!coach) return;
      await this.ensureLinked(coach, userId);
    } catch (error) {
      this.logger.error(
        `freelance-rental:follow failed ${JSON.stringify(dbErrorInfo(error))}`,
      );
    }
  }

  /* ------------------------------------------------------------------ *
   * 共用前置檢查（5.2）與分派
   * ------------------------------------------------------------------ */

  private async process(
    replyToken: string,
    source: webhook.Source,
    action: FcrAction | { type: "invalid" },
    datetime?: string,
    remedyNonFreelance = false,
  ): Promise<void> {
    let after: (() => Promise<void>) | undefined;
    try {
      const resolution = await this.resolveCaller(source, remedyNonFreelance);
      if (resolution.kind === "ignore") return;
      if (resolution.kind === "reply") {
        after = resolution.after;
        await this.safeReply(replyToken, [
          { type: "text", text: resolution.text },
        ]);
        return;
      }

      const now = new Date();
      const ctx: Context = {
        coach: resolution.coach,
        userId: (source as webhook.UserSource).userId,
        now,
      };
      let messages: Message[];
      try {
        messages = await this.dispatch(ctx, action, datetime);
      } catch (error) {
        this.logger.error(
          `freelance-rental:${action.type} failed ${JSON.stringify(dbErrorInfo(error))}`,
        );
        messages = [{ type: "text", text: MSG_ERROR }];
      }
      await this.safeReply(replyToken, messages);
    } catch (error) {
      this.logger.error(
        `freelance-rental:process failed ${JSON.stringify(dbErrorInfo(error))}`,
      );
    } finally {
      // reply 之後才處理選單（非自由教練的 unlink 補救）；失敗不影響使用者
      if (after) {
        try {
          await after();
        } catch (error) {
          this.logger.error(
            `freelance-rental:after failed ${JSON.stringify(dbErrorInfo(error))}`,
          );
        }
      }
    }
  }

  /** 5.2：先查 Coach / Trainee，再查自由教練，依表格分流 */
  private async resolveCaller(
    source: webhook.Source,
    remedyNonFreelance: boolean,
  ): Promise<CallerResolution> {
    if (source?.type !== "user") return { kind: "reply", text: MSG_GROUP };
    const userId = source.userId;
    if (typeof userId !== "string" || !LINE_USER_ID_PATTERN.test(userId)) {
      return { kind: "ignore" };
    }

    const [isCoach, isTrainee] = await Promise.all([
      this.coachRepository.exists({ where: { socialId: userId } }),
      this.traineeRepository.exists({ where: { socialId: userId } }),
    ]);
    const hasBaseIdentity = isCoach || isTrainee;
    const coach = await this.findActive(userId);

    if (hasBaseIdentity && coach) {
      // 身分衝突：絕不 link 或 unlink，只記錄；管理頁會顯示 conflictWith
      this.logger.warn(`freelance-coach-conflict id=${coach.id}`);
      return { kind: "reply", text: MSG_CONFLICT };
    }
    if (!coach) {
      return {
        kind: "reply",
        text: MSG_ONLY_FREELANCE,
        // 無狀態補救：postback 送出者不是有效自由教練，且不是 Coach / Trainee 時 unlink 一次
        // （Coach / Trainee 一律不 unlink，Q31）；經過 FreelanceRichMenuService 的保護入口
        after:
          remedyNonFreelance && !hasBaseIdentity
            ? async () => {
                await this.richMenu.unlink(userId);
              }
            : undefined,
      };
    }
    return { kind: "ok", coach };
  }

  private async dispatch(
    ctx: Context,
    action: FcrAction | { type: "invalid" },
    datetime?: string,
  ): Promise<Message[]> {
    switch (action.type) {
      case "home":
        return [this.homeMessage()];
      case "rsv":
        return [this.reservationIntro(ctx.now)];
      case "rsv-start":
        return this.reservationStart(ctx, datetime);
      case "rsv-ok":
        return this.reservationConfirm(ctx, action.s, action.warned);
      case "my":
        return this.myReservations(ctx, action.after);
      case "cxl":
        return this.cancelConfirmation(ctx, action.r);
      case "cxl-ok":
        return this.cancelReservation(ctx, action.r);
      case "ci":
        return this.checkIn(ctx);
      case "ci-ok":
        return this.checkInConfirm(ctx, action.r);
      case "ci-later":
        // 已先經 resolveCaller；不查詢 VenueRental、不取鎖、不寫資料，文案不描述特定預約的狀態
        return [
          this.homeButtonMessage(
            "好的，預約已保留。請於簽到時間內使用「場租簽到」；尚未開始的預約可於「我的預約」取消",
          ),
        ];
      default:
        return [this.homeButtonMessage(MSG_STALE)];
    }
  }

  /* ------------------------------------------------------------------ *
   * 預約流程（5.4）
   * ------------------------------------------------------------------ */

  private reservationIntro(now: Date): Message {
    return this.flex(
      "預約場租",
      "預約場租",
      [
        `每筆預約固定 ${RENTAL_DURATION_TEXT}，開始時間須為整點或半點`,
        `可預約時間：每日 ${OPEN_TIME}–${CLOSE_TIME}（最晚 ${formatClock(lastStartOf(now))} 開始）`,
        `已到場：可預約目前的時段（開始後 ${CHECKIN_WINDOW_MINUTES} 分鐘內），預約後即可簽到`,
        "需要多個小時，請連續預約相鄰的時段",
      ],
      [this.startPicker(now), this.myButton()],
    );
  }

  private async reservationStart(
    ctx: Context,
    datetime?: string,
  ): Promise<Message[]> {
    const start = parsePickerDatetime(datetime);
    if (!start) {
      return this.retryStart(
        ctx.now,
        this.errorText("INVALID_FORMAT", ctx.now),
      );
    }
    const result = validateReservation(start, ctx.now);
    if (!result.ok) {
      return this.retryStart(ctx.now, this.errorText(result.code, ctx.now));
    }
    return this.reservationPrecheck(ctx, start, rentalEnd(start));
  }

  /** 不加鎖的重疊預查；通過才顯示確認畫面（真正的檢查在確認時的鎖內） */
  private async reservationPrecheck(
    ctx: Context,
    start: Date,
    end: Date,
    opts: { reconfirm?: boolean } = {},
  ): Promise<Message[]> {
    const overlap = await findOverlap(this.dataSource, {
      coachId: ctx.coach.id,
      start,
      end,
      now: ctx.now,
      includeReserved: true,
    });
    if (overlap)
      return this.overlapMessages(overlap, start, end, ctx.now, "create");
    return [this.reservationSummary(ctx.now, start, opts)];
  }

  /**
   * 確認預約。warned = 使用者按下的卡片已顯示過「此時段已開始，預約後無法取消」（w=1）。
   * 已開始的時段若沒有 warned，不建立，改回更新後（含警告）的確認卡片。
   */
  private async reservationConfirm(
    ctx: Context,
    start: Date,
    warned: boolean,
  ): Promise<Message[]> {
    const result = validateReservation(start, ctx.now);
    if (!result.ok) {
      return this.retryStart(ctx.now, this.errorText(result.code, ctx.now));
    }
    const end = rentalEnd(start);
    if (!warned && start.getTime() <= ctx.now.getTime()) {
      return this.reservationPrecheck(ctx, start, end, { reconfirm: true });
    }
    return this.insertRental(ctx, start, end, warned);
  }

  /* ------------------------------------------------------------------ *
   * 簽到流程（5.5、5.6）
   * ------------------------------------------------------------------ */

  private async checkIn(ctx: Context): Promise<Message[]> {
    const rows = await this.dataSource.query<RentalDeadlineRow[]>(
      CHECKIN_ELIGIBLE_SQL,
      [ctx.coach.id, ctx.now],
    );

    if (!rows || rows.length === 0) return this.checkInEmpty(ctx);

    if (rows.length === 1) {
      const row = rows[0];
      return [
        this.flex(
          "確認簽到",
          "確認簽到",
          [this.range(row.startAt, row.endAt)],
          [
            {
              type: "postback",
              label: "確認簽到",
              data: buildFcr.ciOk(row.id),
            },
          ],
        ),
      ];
    }

    return [
      this.flex(
        "選擇要簽到的預約",
        "選擇要簽到的預約",
        ["目前有多筆預約可簽到，請選擇一筆"],
        rows.slice(0, MAX_CHECKIN_CHOICES).map<Action>((row) => ({
          type: "postback",
          label: `簽到 ${formatClock(row.startAt)}~${formatClock(row.endAt)}`,
          data: buildFcr.ciOk(row.id),
        })),
      ),
    ];
  }

  /**
   * 沒有可簽到的 Reserved：已有簽到中的紀錄 → 「您已簽到」；否則引導先「預約場租」。
   * 只做唯讀查詢，不取鎖、不寫資料、不建立任何紀錄。
   */
  private async checkInEmpty(ctx: Context): Promise<Message[]> {
    const hintAfter = new Date(ctx.now.getTime() + WINDOW_MS);
    const done = await this.dataSource.query<RentalRow[]>(CHECKED_IN_NOW_SQL, [
      ctx.coach.id,
      ctx.now,
      MAX_RENTAL_MINUTES,
      CHECKIN_WINDOW_MINUTES,
    ]);
    const buttons: Action[] = [
      { type: "postback", label: "預約場租", data: buildFcr.rsv() },
      this.myButton(),
    ];
    // 查詢只執行一次；失敗時為 null（best-effort）
    const later = await this.laterReservations(ctx, hintAfter);
    const hint = this.laterReservationHintText(later);

    if (Array.isArray(done) && done.length > 0) {
      const current = done[0];
      const doneEnd = new Date(current.endAt).getTime();
      // 只有「下一個時段本身可預約、查詢成功、且沒有緊接的預約」才引導接著預約
      const nextStart = new Date(current.endAt);
      const offerNext =
        validateReservation(nextStart, ctx.now).ok &&
        later !== null &&
        !later.some((row) => new Date(row.startAt).getTime() === doneEnd) &&
        (await this.nextSlotFree(ctx, nextStart));
      return [
        this.flex(
          "場租簽到",
          "您已簽到",
          [
            `您已簽到 ${this.range(current.startAt, current.endAt)}，不需要再簽到`,
            ...(offerNext ? ["若要接著使用下一個時段，請按「預約場租」"] : []),
            ...(hint ? [hint] : []),
          ],
          buttons,
        ),
      ];
    }
    const guide = hasReservableCurrentSlot(ctx.now)
      ? [
          `若已到場，請按「預約場租」預約目前的時段（開始後 ${CHECKIN_WINDOW_MINUTES} 分鐘內仍可預約），預約完成後即可簽到`,
        ]
      : [
          `目前沒有可立即簽到的時段（每日 ${OPEN_TIME}–${CLOSE_TIME}，最晚 ${formatClock(lastStartOf(ctx.now))} 開始）`,
          `下一個可預約的時段為 ${formatTaipei(nextReservableStart(ctx.now), "MM/DD HH:mm")}，可以先用「預約場租」預約，開始前 ${CHECKIN_WINDOW_MINUTES} 分鐘起可簽到`,
        ];
    return [
      this.flex(
        "場租簽到",
        "目前沒有可簽到的預約",
        [...guide, ...(hint ? [hint] : [])],
        buttons,
      ),
    ];
  }

  private async checkInConfirm(
    ctx: Context,
    rentalId: number,
  ): Promise<Message[]> {
    type Outcome =
      | { kind: "ok"; row: RentalDeadlineRow }
      | { kind: "overlap"; overlap: OverlapRow; row: RentalDeadlineRow }
      | { kind: "gone"; text: string }
      | { kind: "late"; deadline: Date; at: Date }
      | { kind: "notfound" | "already" | "early" | "unchanged" };

    let outcome: Outcome;
    try {
      outcome = await runWithCoachLock(
        this.dataSource,
        ctx.coach.id,
        async (manager): Promise<Outcome> => {
          // 取得鎖之後才取時間：等鎖期間可能已跨過簽到時間窗的邊界
          const lockedNow = new Date();
          // 鎖內重新確認教練仍然有效（可能在等鎖期間被刪除）
          const problem = await this.lockedIdentityProblem(
            manager,
            ctx.coach.id,
            ctx.userId,
          );
          if (problem) return { kind: "gone", text: problem };
          const found = await manager.query<RentalDeadlineRow[]>(
            `SELECT id, "startAt", "endAt", "status", "createdDate" FROM "VenueRental"
              WHERE "id" = $1 AND "freelanceCoach" = $2 AND "deletedDate" IS NULL`,
            [rentalId, ctx.coach.id],
          );
          const row = found?.[0];
          if (!row) return { kind: "notfound" };

          // 先檢查狀態與簽到時間窗，通過後才檢查重疊與寫入
          if (row.status === VenueRentalStatus.CheckedIn) {
            return { kind: "already" };
          }
          if (isBeforeCheckInWindow(row.startAt, lockedNow)) {
            return { kind: "early" };
          }
          if (
            isAfterCheckInDeadline(
              row.startAt,
              toDateOrNull(row.createdDate),
              lockedNow,
            )
          ) {
            return {
              kind: "late",
              deadline: checkInDeadline(
                row.startAt,
                toDateOrNull(row.createdDate),
              ),
              at: lockedNow,
            };
          }

          const overlap = await findOverlap(manager, {
            coachId: ctx.coach.id,
            start: row.startAt,
            end: row.endAt,
            now: lockedNow,
            includeReserved: false,
            excludeId: row.id,
          });
          if (overlap) return { kind: "overlap", overlap, row };

          // 條件式 UPDATE：只會成功一次，且只在「簽到開始 ~ 簽到截止」內成功
          // （與上面的 JS 判斷使用同一個 createdDate 欄位）
          const updated = await manager.query<unknown>(
            `UPDATE "VenueRental"
                SET "status" = 'CheckedIn', "checkedInAt" = $3, "updatedDate" = $3
              WHERE "id" = $1 AND "freelanceCoach" = $2
                AND "status" = 'Reserved' AND "deletedDate" IS NULL
                AND $3::timestamp >= "startAt" - make_interval(mins => ${CHECKIN_WINDOW_MINUTES})
                AND $3::timestamp <= ${CHECKIN_DEADLINE_SQL}
          RETURNING "id", "startAt", "endAt", "checkedInAt"`,
            [rentalId, ctx.coach.id, lockedNow],
          );
          if (affectedCount(updated) === 1) return { kind: "ok", row };
          // 條件式 UPDATE 沒有影響任何列：不得回報簽到成功
          return { kind: "unchanged" };
        },
      );
    } catch (error) {
      return this.writeFailure(error, "ci-ok");
    }

    switch (outcome.kind) {
      case "ok": {
        this.logger.log(
          formatAuditLog({
            action: "checkin",
            actor: "coach",
            adminCoachId: null,
            coachId: ctx.coach.id,
            rentalId: outcome.row.id,
            start: new Date(outcome.row.startAt),
            end: new Date(outcome.row.endAt),
          }),
        );
        // 簽到已 commit；提示查詢為 best-effort，失敗只少一行文字
        const hint = this.laterReservationHintText(
          await this.laterReservations(ctx, new Date(outcome.row.startAt)),
        );
        const done = `簽到完成：${this.range(outcome.row.startAt, outcome.row.endAt)}`;
        return [this.homeButtonMessage(hint ? `${done}\n${hint}` : done)];
      }
      case "overlap":
        return this.overlapMessages(
          outcome.overlap,
          outcome.row.startAt,
          outcome.row.endAt,
          ctx.now,
          "checkin",
        );
      case "gone":
        return [{ type: "text", text: outcome.text }];
      case "already":
        return [{ type: "text", text: "此預約已簽到，不需要重複簽到" }];
      case "early":
        return [
          {
            type: "text",
            text: `尚未到簽到時間（開始前 ${CHECKIN_WINDOW_MINUTES} 分鐘起可簽到）`,
          },
        ];
      case "unchanged":
        // 只記分類代碼與 rentalId；不寫 action=checkin 稽核
        this.logger.warn(
          `freelance-rental:checkin-update-unchanged rentalId=${rentalId}`,
        );
        return [
          this.flex(
            "場租簽到",
            "簽到未完成",
            ["簽到未完成，請重新按「場租簽到」確認"],
            [{ type: "postback", label: "場租簽到", data: buildFcr.ci() }],
          ),
        ];
      case "late":
        return [
          this.flex(
            "場租簽到",
            "已超過簽到時間",
            [
              `此預約的簽到截止為 ${formatClock(outcome.deadline)}，已超過，視為未到`,
              hasReservableCurrentSlot(outcome.at)
                ? "若已到場，請按「預約場租」預約目前的時段"
                : "可按「預約場租」預約其他時段",
            ],
            [{ type: "postback", label: "預約場租", data: buildFcr.rsv() }],
          ),
        ];
      default:
        return [{ type: "text", text: "找不到此預約" }];
    }
  }

  /**
   * 下一個時段 [start, rentalEnd(start)) 內沒有本人任何有效紀錄
   * （已簽到，或簽到截止未過的 Reserved；與建立預約的重疊判斷相同語意）。
   * best-effort：查詢失敗時回傳 false（不引導）。
   */
  private async nextSlotFree(ctx: Context, start: Date): Promise<boolean> {
    try {
      const overlap = await findOverlap(this.dataSource, {
        coachId: ctx.coach.id,
        start,
        end: rentalEnd(start),
        now: ctx.now,
        includeReserved: true,
      });
      return overlap === null;
    } catch (error) {
      this.logger.error(
        `freelance-rental:next-slot-check-failed code=${dbErrorInfo(error).code ?? "-"}`,
      );
      return false;
    }
  }

  /**
   * 今天稍晚的 Reserved 預約（startAt > after、早於台北今天結束）。
   * best-effort：失敗只記分類代碼、回傳 null，不影響呼叫端的回覆。
   */
  private async laterReservations(
    ctx: Context,
    after: Date,
  ): Promise<RentalDeadlineRow[] | null> {
    try {
      const rows = await this.dataSource.query<RentalDeadlineRow[]>(
        `SELECT id, "startAt", "endAt", "status", "createdDate" FROM "VenueRental"
          WHERE "freelanceCoach" = $1 AND "status" = 'Reserved' AND "deletedDate" IS NULL
            AND "startAt" > $2::timestamp AND "startAt" < $3::timestamp
          ORDER BY "startAt", "id"`,
        [ctx.coach.id, after, endOfTaipeiDay(ctx.now)],
      );
      return Array.isArray(rows) ? rows : [];
    } catch (error) {
      this.logger.error(
        `freelance-rental:later-hint-failed code=${dbErrorInfo(error).code ?? "-"}`,
      );
      return null;
    }
  }

  /** 今天稍晚有預約時的提示文字；沒有（或查詢失敗）時回傳 null */
  private laterReservationHintText(
    rows: RentalDeadlineRow[] | null,
  ): string | null {
    const next = rows?.[0];
    if (!next) return null;
    const nextStart = new Date(next.startAt);
    const from = formatClock(new Date(nextStart.getTime() - WINDOW_MS));
    const to = formatClock(
      checkInDeadline(nextStart, new Date(next.createdDate)),
    );
    return `您今天 ${formatClock(nextStart)} 有預約，簽到時間為 ${from}~${to}`;
  }

  /* ------------------------------------------------------------------ *
   * 寫入（鎖內：重疊檢查 → insert）
   * ------------------------------------------------------------------ */

  /**
   * 建立 Reserved 預約（LINE 端沒有直接寫入 CheckedIn 的路徑；簽到只能經 checkInConfirm）。
   * warned：確認卡片已顯示過「已開始，無法取消」；已開始且未 warned 時不 insert，改回重新確認卡片。
   */
  private async insertRental(
    ctx: Context,
    start: Date,
    end: Date,
    warned: boolean,
  ): Promise<Message[]> {
    let overlap: OverlapRow | null;
    let goneText: string | null = null;
    let inserted = false;
    let reconfirm = false;
    let rentalId: number | null = null;
    let invalidCode: RentalErrorCode | null = null;
    // 取得鎖之後重新取的時間；之後的訊息一律以它為準
    let lockedAt = ctx.now;
    try {
      overlap = await runWithCoachLock(
        this.dataSource,
        ctx.coach.id,
        async (manager) => {
          const lockedNow = new Date();
          lockedAt = lockedNow;
          // 鎖內重新確認教練仍然有效（可能在等鎖期間被刪除）
          const problem = await this.lockedIdentityProblem(
            manager,
            ctx.coach.id,
            ctx.userId,
          );
          if (problem) {
            goneText = problem;
            return null;
          }
          // 以 lockedNow 重新驗證（等鎖期間可能已超過簽到時間窗）
          const recheck = validateReservation(start, lockedNow);
          if (!recheck.ok) {
            invalidCode = recheck.code;
            return null;
          }
          const found = await findOverlap(manager, {
            coachId: ctx.coach.id,
            start,
            end,
            now: lockedNow,
            includeReserved: true,
          });
          if (found) return found;
          // 等鎖期間跨過開始時間，且使用者沒有看過「無法取消」警告 → 不建立
          if (!warned && start.getTime() <= lockedNow.getTime()) {
            reconfirm = true;
            return null;
          }
          const result = await manager.getRepository(VenueRental).insert({
            freelanceCoach: { id: ctx.coach.id },
            startAt: start,
            endAt: end,
            status: VenueRentalStatus.Reserved,
            // 簽到截止由 createdDate 推導：明確寫入鎖內的 lockedNow，不依賴 DB 預設
            createdDate: lockedNow,
          });
          const identifier = result?.identifiers?.[0] as
            | { id?: unknown }
            | undefined;
          rentalId = typeof identifier?.id === "number" ? identifier.id : null;
          inserted = true;
          return null;
        },
      );
    } catch (error) {
      return this.writeFailure(error, "rsv-ok");
    }

    if (goneText) return [{ type: "text", text: goneText }];
    if (invalidCode) {
      return this.retryStart(lockedAt, this.errorText(invalidCode, lockedAt));
    }
    if (overlap)
      return this.overlapMessages(overlap, start, end, lockedAt, "create");
    if (reconfirm) {
      return [this.reservationSummary(lockedAt, start, { reconfirm: true })];
    }

    if (inserted) {
      this.logger.log(
        formatAuditLog({
          action: "create",
          actor: "coach",
          adminCoachId: null,
          coachId: ctx.coach.id,
          rentalId,
          start,
          end,
          started: start.getTime() <= lockedAt.getTime(),
          createdAt: lockedAt,
          checkInDeadline: checkInDeadline(start, lockedAt),
        }),
      );
    }

    const detail = `${this.range(start, end)}（${this.durationText(start, end)}）`;
    const deadline = checkInDeadline(start, lockedAt);
    const from = formatClock(new Date(start.getTime() - WINDOW_MS));
    const to = formatClock(deadline);
    if (!isCheckInOpen(start, lockedAt, lockedAt)) {
      return [
        this.homeButtonMessage(
          `預約完成：${detail}\n請於 ${from}~${to} 使用「場租簽到」`,
        ),
      ];
    }
    // 當下時段：再跳出「是否現在簽到」確認；簽到走既有的 ci-ok（checkInConfirm）
    const started = start.getTime() <= lockedAt.getTime();
    return [
      this.flex(
        "預約完成，是否現在簽到",
        "預約完成，是否現在簽到？",
        [
          `預約完成：${detail}`,
          `請於 ${formatClock(deadline)} 前簽到`,
          ...(started ? ["此時段已開始，無法取消"] : []),
        ],
        [
          rentalId !== null
            ? { type: "postback", label: "簽到", data: buildFcr.ciOk(rentalId) }
            : { type: "postback", label: "場租簽到", data: buildFcr.ci() },
          { type: "postback", label: "先不要", data: buildFcr.ciLater() },
        ],
      ),
    ];
  }

  /** 鎖內確認自由教練仍存在且未軟刪除 */
  private async coachStillActive(
    manager: Pick<EntityManager, "query">,
    coachId: number,
    socialId: string,
  ): Promise<boolean> {
    // 同時比對 socialId：等鎖期間教練被刪除、或帳號被改綁，都視為已失效
    const rows = await manager.query<{ id: number }[]>(
      `SELECT "id" FROM "FreelanceCoach" WHERE "id" = $1 AND "socialId" = $2 AND "deletedDate" IS NULL`,
      [coachId, socialId],
    );
    return Array.isArray(rows) && rows.length > 0;
  }

  /**
   * 鎖內重新確認身分：教練仍有效且 socialId 相符，且同一個 LINE 帳號沒有變成 Coach / Trainee。
   * 回傳要回覆給使用者的文字；沒有問題時回傳 null（三個查詢循序執行，不並發）
   */
  private async lockedIdentityProblem(
    manager: Pick<EntityManager, "query">,
    coachId: number,
    socialId: string,
  ): Promise<string | null> {
    if (!(await this.coachStillActive(manager, coachId, socialId))) {
      return MSG_ONLY_FREELANCE;
    }
    const coachRows = await manager.query<unknown[]>(
      `SELECT 1 FROM "Coach" WHERE "socialId" = $1 AND "deletedDate" IS NULL LIMIT 1`,
      [socialId],
    );
    if (Array.isArray(coachRows) && coachRows.length > 0) return MSG_CONFLICT;
    const traineeRows = await manager.query<unknown[]>(
      `SELECT 1 FROM "Trainee" WHERE "socialId" = $1 AND "deletedDate" IS NULL LIMIT 1`,
      [socialId],
    );
    if (Array.isArray(traineeRows) && traineeRows.length > 0) {
      return MSG_CONFLICT;
    }
    return null;
  }

  /** 例外分類：忙碌（55P03）、重複（23505）、其他；log 只記分類代碼 */
  private writeFailure(error: unknown, label: string): Message[] {
    if (isLockTimeout(error)) return [{ type: "text", text: MSG_BUSY }];
    const info = dbErrorInfo(error);
    if (info.code === "23505") return [{ type: "text", text: MSG_DUPLICATE }];
    this.logger.error(
      `freelance-rental:${label} failed ${JSON.stringify(info)}`,
    );
    return [{ type: "text", text: MSG_ERROR }];
  }

  /* ------------------------------------------------------------------ *
   * 我的預約與取消
   * ------------------------------------------------------------------ */

  /** 列出尚未開始的 Reserved 預約（keyset 分頁）；讀取不加鎖 */
  private async myReservations(
    ctx: Context,
    after?: { a: Date; i: number },
  ): Promise<Message[]> {
    const rows = await this.dataSource.query<RentalRow[]>(
      after ? MY_RESERVATIONS_NEXT_SQL : MY_RESERVATIONS_FIRST_SQL,
      after
        ? [ctx.coach.id, ctx.now, MY_PAGE_SIZE + 1, after.a, after.i]
        : [ctx.coach.id, ctx.now, MY_PAGE_SIZE + 1],
    );
    const list = Array.isArray(rows) ? rows : [];
    if (list.length === 0) {
      return after
        ? [
            this.flex(
              "我的預約",
              "已經沒有更多預約",
              [],
              [this.myButton({ label: "返回我的預約" })],
            ),
          ]
        : [
            this.flex(
              "我的預約",
              "目前沒有尚未開始的預約",
              [],
              [{ type: "postback", label: "預約場租", data: buildFcr.rsv() }],
            ),
          ];
    }

    const hasMore = list.length > MY_PAGE_SIZE;
    const page = list.slice(0, MY_PAGE_SIZE);
    const bubbles = page.map((row) => {
      const start = new Date(row.startAt);
      const end = new Date(row.endAt);
      const display = deriveRentalStatus(
        // 列一定 startAt > now，簽到截止與狀態無關，不需要建立時間
        {
          status: VenueRentalStatus.Reserved,
          startAt: start,
          createdDate: null,
        },
        ctx.now,
      );
      const open = display === "CheckInOpen";
      const weekday = WEEKDAYS[Number(formatTaipei(start, "d"))];
      return reservationBubble(
        `${formatTaipei(start, "MM/DD")}（週${weekday}） ${formatClock(start)}~${formatClock(end)}`,
        [this.durationText(start, end), `狀態：${open ? "可簽到" : "已預約"}`],
        open ? buildFcr.ci() : null,
        buildFcr.cxl(row.id),
      );
    });
    if (hasMore) {
      const last = new Date(page[page.length - 1].startAt);
      bubbles.push(
        bubble(
          "還有更多預約",
          ["點選「更多」查看其餘預約"],
          [
            {
              type: "postback",
              label: "更多",
              data: buildFcr.my({ a: last, i: page[page.length - 1].id }),
            },
          ],
        ),
      );
    }
    return [carousel("我的預約", bubbles)];
  }

  private async cancelConfirmation(
    ctx: Context,
    rentalId: number,
  ): Promise<Message[]> {
    const rows = await this.dataSource.query<RentalDeadlineRow[]>(
      CANCEL_SELECT_SQL,
      [rentalId, ctx.coach.id],
    );
    const row = rows?.[0];
    const diagnosis = diagnoseCancellable(row, ctx.now);
    if (diagnosis !== "OK") return this.cancelRefusal(diagnosis);
    return [
      cancelConfirmMessage(
        this.range(row.startAt, row.endAt),
        buildFcr.cxlOk(rentalId),
        buildFcr.my(),
      ),
    ];
  }

  /** 取消（軟刪除）：try-lock 內以 lockedNow 診斷後條件式 UPDATE */
  private async cancelReservation(
    ctx: Context,
    rentalId: number,
  ): Promise<Message[]> {
    type Outcome =
      | { kind: "ok"; row: RentalRow }
      | { kind: "refused"; diagnosis: CancelDiagnosis }
      | { kind: "gone"; text: string }
      | { kind: "changed" };

    let result: Awaited<ReturnType<typeof runWithCoachTryLock<Outcome>>>;
    try {
      result = await runWithCoachTryLock(
        this.dataSource,
        ctx.coach.id,
        async (manager): Promise<Outcome> => {
          const lockedNow = new Date();
          const problem = await this.lockedIdentityProblem(
            manager,
            ctx.coach.id,
            ctx.userId,
          );
          if (problem) return { kind: "gone", text: problem };
          const found = await manager.query<
            (RentalDeadlineRow & { deletedDate: Date | null })[]
          >(CANCEL_SELECT_SQL, [rentalId, ctx.coach.id]);
          const diagnosis = diagnoseCancellable(found?.[0], lockedNow);
          if (diagnosis !== "OK") return { kind: "refused", diagnosis };

          const updated = returningRows<RentalRow>(
            await manager.query<unknown>(CANCEL_SQL, [
              rentalId,
              ctx.coach.id,
              lockedNow,
            ]),
          );
          if (updated.length !== 1) return { kind: "changed" };
          return { kind: "ok", row: updated[0] };
        },
      );
    } catch (error) {
      return this.writeFailure(error, "cxl-ok");
    }

    if (result.kind === "busy") {
      return [{ type: "text", text: MSG_CANCEL_BUSY }];
    }
    const outcome = result.value;
    switch (outcome.kind) {
      case "ok": {
        this.logger.log(
          formatAuditLog({
            action: "cancel",
            actor: "coach",
            adminCoachId: null,
            coachId: ctx.coach.id,
            rentalId: outcome.row.id,
            start: new Date(outcome.row.startAt),
            end: new Date(outcome.row.endAt),
          }),
        );
        return [
          this.flex(
            "場租預約已取消",
            `已取消：${this.range(outcome.row.startAt, outcome.row.endAt)}`,
            [],
            [
              this.myButton(),
              { type: "postback", label: "預約場租", data: buildFcr.rsv() },
            ],
          ),
        ];
      }
      case "gone":
        return [{ type: "text", text: outcome.text }];
      case "refused":
        return this.cancelRefusal(outcome.diagnosis);
      default:
        return [this.flex("場租預約通知", MSG_STALE, [], [this.myButton()])];
    }
  }

  /** 取消被拒絕時的回覆（5.5） */
  private cancelRefusal(diagnosis: CancelDiagnosis): Message[] {
    const rsv: Action = {
      type: "postback",
      label: "預約場租",
      data: buildFcr.rsv(),
    };
    const reply = (text: string, buttons: Action[]): Message[] => [
      this.flex("場租預約通知", text, [], buttons),
    ];
    switch (diagnosis) {
      case "ALREADY_CANCELLED":
        return reply("此預約已取消", [this.myButton(), rsv]);
      case "CHECKED_IN":
        return reply("此預約已簽到，無法取消", [this.myButton()]);
      case "STARTED":
        return reply("預約已開始，無法取消；若已到場，請使用「場租簽到」", [
          { type: "postback", label: "場租簽到", data: buildFcr.ci() },
        ]);
      case "NO_SHOW":
        return reply("此預約已超過簽到時間，無法取消", [this.myButton()]);
      default:
        return reply("找不到此預約", [this.myButton()]);
    }
  }

  /* ------------------------------------------------------------------ *
   * 選單與殘留資料（reply 之後執行）
   * ------------------------------------------------------------------ */

  private async findActive(socialId: string): Promise<Caller | null> {
    const row = await this.freelanceRepository.findOne({
      where: { socialId },
    });
    return row ? { id: row.id, name: row.name } : null;
  }

  /**
   * follow 時 link：經過保護入口；不寫 DB。
   * link 期間教練被刪除時會立即 unlink 一次（見 linkWithDeleteGuard）
   */
  private async ensureLinked(coach: Caller, userId: string): Promise<void> {
    await linkWithDeleteGuard(
      this.freelanceRepository,
      this.richMenu,
      this.logger,
      coach.id,
      userId,
    );
  }

  /* ------------------------------------------------------------------ *
   * 訊息
   * ------------------------------------------------------------------ */

  private async safeReply(
    replyToken: string,
    messages: Message[],
  ): Promise<void> {
    try {
      await this.client.replyMessage({ replyToken, messages });
    } catch {
      // 不輸出原始錯誤物件（可能含 token）
      this.logger.error("freelance-rental:reply failed");
    }
  }

  private flex(
    altText: string,
    title: string,
    lines: string[],
    buttons: Action[],
  ): Message {
    return flexMessage(altText, title, lines, buttons);
  }

  private homeMessage(): Message {
    return this.flex(
      "自由教練場租",
      "自由教練場租",
      ["請選擇功能"],
      [
        { type: "postback", label: "預約場租", data: buildFcr.rsv() },
        this.myButton(),
        { type: "postback", label: "場租簽到", data: buildFcr.ci() },
      ],
    );
  }

  /** 「我的預約」入口按鈕 */
  private myButton(opts: { label?: string } = {}): Action {
    return {
      type: "postback",
      label: opts.label ?? "我的預約",
      data: buildFcr.my(),
    };
  }

  /** 附上入口按鈕的文字訊息（流程結束或需要重新開始時使用） */
  private homeButtonMessage(text: string): Message {
    const parts = text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l !== "");
    // 全空白時不丟錯：以入口標題當通知標題（line-flex 不允許空白標題）
    const [title, ...rest] = parts.length > 0 ? parts : ["自由教練場租"];
    const altText = text.trim() === "" ? title : truncateUtf16(text, 100);
    return this.flex(altText, title, rest, [
      { type: "postback", label: "預約場租", data: buildFcr.rsv() },
      this.myButton(),
      { type: "postback", label: "場租簽到", data: buildFcr.ci() },
    ]);
  }

  /**
   * 開始時間 picker：initial 為尚未開始的第一個可預約時段（避免順手選到無法取消的已開始時段）；
   * min 為最早可預約時段（可能是當下已開始、仍在簽到時間窗內的時段）；max 為最遠可預約（30 天）。
   */
  private startPicker(now: Date, label = "選擇開始時間"): Action {
    return {
      type: "datetimepicker",
      label,
      data: buildFcr.rsvStart(),
      mode: "datetime",
      initial: formatPickerDatetime(nextReservableStart(now)),
      min: formatPickerDatetime(earliestReservableStart(now)),
      max: formatPickerDatetime(latestReservableStart(now)),
    };
  }

  private retryStart(now: Date, text: string): Message[] {
    return [
      { type: "text", text },
      this.flex(
        "重新選擇開始時間",
        "重新選擇開始時間",
        [],
        [this.startPicker(now)],
      ),
    ];
  }

  /**
   * 確認預約卡片。已開始（start <= now）時附警告，且按鈕帶 w=1（使用者看過警告的憑據）；
   * reconfirm：從「確認預約」跨過開始時間而重新顯示。
   */
  private reservationSummary(
    now: Date,
    start: Date,
    opts: { reconfirm?: boolean } = {},
  ): Message {
    const end = rentalEnd(start);
    const started = start.getTime() <= now.getTime();
    const lines = [
      ...(opts.reconfirm ? ["此時段已在您確認前開始，請再次確認"] : []),
      this.range(start, end),
      this.durationText(start, end),
      ...(started
        ? [
            `此時段已開始，預約後無法取消，請於 ${formatClock(checkInDeadline(start, now))} 前簽到`,
          ]
        : []),
    ];
    return this.flex(`確認預約 ${this.range(start, end)}`, "確認預約", lines, [
      {
        type: "postback",
        label: "確認預約",
        data: buildFcr.rsvOk(start, { warned: started }),
      },
      this.startPicker(now, "重新選擇"),
    ]);
  }

  /** 4.5：重疊時的回覆 */
  private overlapMessages(
    overlap: OverlapRow,
    start: Date,
    end: Date,
    now: Date,
    mode: "create" | "checkin",
  ): Message[] {
    const range = this.range(overlap.startAt, overlap.endAt);
    if (mode === "checkin") {
      return [{ type: "text", text: `與您已簽到的 ${range} 重疊，無法簽到` }];
    }
    // 簽到時間窗內、尚未簽到的預約：優先引導簽到（即使時段完全相同，例如 Founder 代建的預約）
    if (
      overlap.status === VenueRentalStatus.Reserved &&
      isCheckInOpen(
        new Date(overlap.startAt),
        toDateOrNull(overlap.createdDate),
        now,
      )
    ) {
      return [
        this.flex(
          "與您的預約重疊",
          `與您 ${range} 的預約重疊`,
          ["若已到場，請改為簽到該預約"],
          [{ type: "postback", label: "場租簽到", data: buildFcr.ci() }],
        ),
      ];
    }
    const same =
      new Date(overlap.startAt).getTime() === start.getTime() &&
      new Date(overlap.endAt).getTime() === end.getTime();
    if (same) return [{ type: "text", text: MSG_DUPLICATE }];
    return [{ type: "text", text: `與您 ${range} 的場租重疊，請重新選擇` }];
  }

  private errorText(code: RentalErrorCode, now: Date): string {
    return rentalErrorMessage(code, now);
  }

  private range(start: Date, end: Date): string {
    const s = new Date(start);
    const e = new Date(end);
    return `${formatTaipei(s, "MM/DD HH:mm")}~${formatClock(e)}`;
  }

  private durationText(start: Date, end: Date): string {
    const minutes = minutesBetween(new Date(start), new Date(end));
    return `共 ${Number((minutes / 60).toFixed(2))} 小時`;
  }
}
