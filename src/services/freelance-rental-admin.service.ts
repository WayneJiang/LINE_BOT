import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { DataSource } from "typeorm";
import { CreateFreelanceRentalDto } from "../dto/freelance-rental.dto";
import { Coach } from "../entities/coach.entity";
import { Trainee } from "../entities/trainee.entity";
import { VenueRentalStatus } from "../enums/enum-constant";
import { dbErrorInfo, isLockTimeout } from "../utils/db-error";
import { findOverlap, runWithCoachLock } from "../utils/overlap";
import {
  CANCEL_SELECT_SQL,
  CANCEL_SQL,
  CancelDiagnosis,
  diagnoseCancellable,
  formatAuditLog,
  returningRows,
} from "../utils/rental-cancel";
import { rentalErrorMessage } from "../utils/rental-messages";
import {
  RentalDisplayStatus,
  checkInDeadlineSql,
  deriveRentalStatus,
} from "../utils/rental-status";
import {
  YEAR_MAX,
  YEAR_MIN,
  checkInDeadline,
  currentMonth,
  formatClock,
  formatTaipei,
  isBeforeCheckInWindow,
  minutesBetween,
  monthRange,
  parsePickerDatetime,
  rentalEnd,
  validateReservation,
} from "../utils/rental-time";

/** A10 明細每頁筆數（keyset 分頁，前端自動載完全部頁面） */
export const ITEMS_PAGE_SIZE = 2000;
const INT4_MAX = 2147483647;

const MSG_BUSY = "系統忙碌，請稍後再試";
const MSG_ERROR = "系統發生錯誤，請稍後再試";
const MSG_DUPLICATE = "此時段已登記過";
const MSG_COACH_NOT_FOUND = "找不到此自由教練";
const MSG_RENTAL_NOT_FOUND = "找不到此預約";
/** A11：已開始的時段需要 confirmStarted: true（428 的固定文案，不含任何個資） */
export const MSG_STARTED_CONFIRM_REQUIRED =
  "此時段已開始，建立後無法取消；請確認教練與時段後再送出";

export interface MonthlyStats {
  reservations: number;
  checkedIn: number;
  noShow: number;
  upcoming: number;
  checkedInMinutes: number;
  noShowMinutes: number;
  upcomingMinutes: number;
}

export interface FreelanceMonthlyRentalItem {
  id: number;
  coachId: number;
  coachName: string;
  startAt: string;
  endAt: string;
  minutes: number;
  status: VenueRentalStatus;
  checkedInAt: string | null;
  displayStatus: RentalDisplayStatus;
  cancellable: boolean;
  createdDate: string;
}

export interface FreelanceMonthlyRentals {
  month: string;
  generatedAt: string;
  stats: {
    totals: MonthlyStats & { coachCount: number };
    coaches: Array<MonthlyStats & { id: number; name: string }>;
  } | null;
  items: FreelanceMonthlyRentalItem[];
  nextCursor: string | null;
}

/** 統計：只計算未取消的列；每個聚合都轉成 int 並以 COALESCE 處理 NULL。$1 from、$2 to、$3 now。簽到截止一律來自 checkInDeadlineSql */
export const STATS_SQL = `SELECT c."id" AS "coachId", c."name" AS "coachName",
       COUNT(*)::int AS "reservations",
       COUNT(*) FILTER (WHERE r."status" = 'CheckedIn')::int AS "checkedIn",
       COUNT(*) FILTER (WHERE r."status" = 'Reserved'
                          AND ${checkInDeadlineSql("r")} < $3::timestamp)::int AS "noShow",
       COUNT(*) FILTER (WHERE r."status" = 'Reserved'
                          AND ${checkInDeadlineSql("r")} >= $3::timestamp)::int AS "upcoming",
       COALESCE(SUM(EXTRACT(EPOCH FROM (r."endAt" - r."startAt")) / 60)
                FILTER (WHERE r."status" = 'CheckedIn'), 0)::int AS "checkedInMinutes",
       COALESCE(SUM(EXTRACT(EPOCH FROM (r."endAt" - r."startAt")) / 60)
                FILTER (WHERE r."status" = 'Reserved'
                          AND ${checkInDeadlineSql("r")} < $3::timestamp), 0)::int AS "noShowMinutes",
       COALESCE(SUM(EXTRACT(EPOCH FROM (r."endAt" - r."startAt")) / 60)
                FILTER (WHERE r."status" = 'Reserved'
                          AND ${checkInDeadlineSql("r")} >= $3::timestamp), 0)::int AS "upcomingMinutes"
  FROM "VenueRental" r JOIN "FreelanceCoach" c ON c."id" = r."freelanceCoach"
 WHERE r."startAt" >= $1::timestamp AND r."startAt" < $2::timestamp AND r."deletedDate" IS NULL
 GROUP BY c."id", c."name"
 ORDER BY c."name", c."id"`;

const ITEMS_SELECT = `SELECT r."id", r."freelanceCoach" AS "coachId", c."name" AS "coachName",
       r."startAt", r."endAt", r."status", r."checkedInAt", r."createdDate"
  FROM "VenueRental" r JOIN "FreelanceCoach" c ON c."id" = r."freelanceCoach"
 WHERE r."startAt" >= $1::timestamp AND r."startAt" < $2::timestamp AND r."deletedDate" IS NULL`;

/** 明細第一頁。$1 from、$2 to、$3 LIMIT */
export const ITEMS_FIRST_SQL = `${ITEMS_SELECT}
 ORDER BY r."startAt", r."id"
 LIMIT $3`;

/** 明細後續頁：多 $4 上一頁最後一筆的 startAt、$5 id（keyset） */
export const ITEMS_NEXT_SQL = `${ITEMS_SELECT}
   AND (r."startAt", r."id") > ($4::timestamp, $5::int)
 ORDER BY r."startAt", r."id"
 LIMIT $3`;

/**
 * $4 = lockedNow：createdDate 明確寫入鎖內時間（簽到截止由它推導），不依賴 DB 預設的 now()
 */
export const INSERT_RENTAL_SQL = `INSERT INTO "VenueRental" ("freelanceCoach", "startAt", "endAt", "status", "createdDate")
 VALUES ($1, $2::timestamp, $3::timestamp, 'Reserved', $4::timestamp)
RETURNING "id", "startAt", "endAt", "status", "checkedInAt", "createdDate"`;

const COACH_FOR_CREATE_SQL = `SELECT "id", "name", "socialId" FROM "FreelanceCoach" WHERE "id" = $1 AND "deletedDate" IS NULL`;
const RENTAL_COACH_SQL = `SELECT "freelanceCoach" FROM "VenueRental" WHERE "id" = $1`;

/** driver 可能把聚合以字串回傳；一律轉成數字並確認是安全整數 */
function toInt(value: unknown): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n)) {
    throw new Error("unexpected non-integer value");
  }
  return n;
}

const toIso = (value: unknown): string => new Date(value as Date).toISOString();

type StatsRow = Record<string, unknown> & { coachName: string };

function toStats(row: StatsRow): MonthlyStats {
  return {
    reservations: toInt(row.reservations),
    checkedIn: toInt(row.checkedIn),
    noShow: toInt(row.noShow),
    upcoming: toInt(row.upcoming),
    checkedInMinutes: toInt(row.checkedInMinutes),
    noShowMinutes: toInt(row.noShowMinutes),
    upcomingMinutes: toInt(row.upcomingMinutes),
  };
}

const STAT_KEYS: (keyof MonthlyStats)[] = [
  "reservations",
  "checkedIn",
  "noShow",
  "upcoming",
  "checkedInMinutes",
  "noShowMinutes",
  "upcomingMinutes",
];

interface ItemRow {
  id: number;
  coachId: number;
  coachName: string;
  startAt: Date;
  endAt: Date;
  status: VenueRentalStatus;
  checkedInAt: Date | null;
  createdDate: Date;
}

/** 以明確的 mapper 逐欄指派（不展開 row 物件，避免多餘欄位外洩） */
function toItem(row: ItemRow, now: Date): FreelanceMonthlyRentalItem {
  const startAt = new Date(row.startAt);
  const endAt = new Date(row.endAt);
  const createdDate = new Date(row.createdDate);
  return {
    id: toInt(row.id),
    coachId: toInt(row.coachId),
    coachName: row.coachName,
    startAt: startAt.toISOString(),
    endAt: endAt.toISOString(),
    minutes: minutesBetween(startAt, endAt),
    status: row.status,
    checkedInAt: row.checkedInAt ? toIso(row.checkedInAt) : null,
    displayStatus: deriveRentalStatus(
      { status: row.status, startAt, createdDate },
      now,
    ),
    cancellable:
      diagnoseCancellable({ startAt, status: row.status, createdDate }, now) ===
      "OK",
    createdDate: toIso(row.createdDate),
  };
}

/**
 * 管理端的預約管理（A10 月總覽、A11 代建、A12 取消）。
 * - 只限 Founder（由 controller 的 AdminGuard 保護）
 * - 不推播通知教練（N3）；不注入任何 LINE Messaging client
 * - 寫入都在教練鎖內；時間規則一律來自 rental-time.ts
 */
@Injectable()
export class FreelanceRentalAdminService {
  private readonly logger = new Logger(FreelanceRentalAdminService.name);

  constructor(private readonly dataSource: DataSource) {}

  /* ------------------------------------------------------------------ *
   * A10 月總覽
   * ------------------------------------------------------------------ */

  async monthly(
    month?: string,
    after?: string,
  ): Promise<FreelanceMonthlyRentals> {
    const now = new Date();
    const label = month ?? currentMonth(now);
    const range = monthRange(label);
    const rangeYear = Number(label.slice(0, 4));
    // A10 的年份範圍與 LINE 預約相同（YEAR_MIN–YEAR_MAX），游標 epoch 因此一定是 13 位數
    if (!range || rangeYear < YEAR_MIN || rangeYear > YEAR_MAX) {
      throw new BadRequestException("月份格式必須為 YYYY-MM");
    }

    let cursor: { startAt: Date; id: number } | null = null;
    if (after !== undefined) {
      const match = /^(\d{13,16})_([1-9]\d{0,9})$/.exec(after);
      const epoch = match ? Number(match[1]) : NaN;
      const id = match ? Number(match[2]) : NaN;
      if (
        !match ||
        !Number.isSafeInteger(epoch) ||
        id > INT4_MAX ||
        epoch < range.from.getTime() ||
        epoch >= range.to.getTime()
      ) {
        throw new BadRequestException("分頁游標不正確");
      }
      cursor = { startAt: new Date(epoch), id };
    }

    const itemParams: unknown[] = cursor
      ? [range.from, range.to, ITEMS_PAGE_SIZE + 1, cursor.startAt, cursor.id]
      : [range.from, range.to, ITEMS_PAGE_SIZE + 1];
    const itemSql = cursor ? ITEMS_NEXT_SQL : ITEMS_FIRST_SQL;

    let statsRows: StatsRow[] | null = null;
    let itemRows: ItemRow[];
    try {
      if (cursor) {
        itemRows = await this.dataSource.query<ItemRow[]>(itemSql, itemParams);
      } else {
        // 統計與第一頁明細在同一個唯讀快照
        const result = await this.dataSource.transaction(
          "REPEATABLE READ",
          async (manager) => {
            await manager.query("SET TRANSACTION READ ONLY");
            const stats = await manager.query<StatsRow[]>(STATS_SQL, [
              range.from,
              range.to,
              now,
            ]);
            const items = await manager.query<ItemRow[]>(itemSql, itemParams);
            return { stats, items };
          },
        );
        statsRows = result.stats;
        itemRows = result.items;
      }
    } catch (error) {
      throw this.failure(error, "admin-monthly");
    }

    try {
      const list = Array.isArray(itemRows) ? itemRows : [];
      const page = list.slice(0, ITEMS_PAGE_SIZE);
      const last = page[page.length - 1];
      const nextCursor =
        list.length > ITEMS_PAGE_SIZE && last
          ? `${new Date(last.startAt).getTime()}_${last.id}`
          : null;

      let stats: FreelanceMonthlyRentals["stats"] = null;
      if (statsRows) {
        const coaches = statsRows.map((row) => ({
          id: toInt(row.coachId),
          name: row.coachName,
          ...toStats(row),
        }));
        const sums = {} as MonthlyStats;
        for (const key of STAT_KEYS) {
          sums[key] = coaches.reduce((sum, coach) => sum + coach[key], 0);
        }
        stats = {
          totals: { ...sums, coachCount: coaches.length },
          coaches,
        };
      }

      return {
        month: label,
        generatedAt: now.toISOString(),
        stats,
        items: page.map((row) => toItem(row, now)),
        nextCursor,
      };
    } catch (error) {
      throw this.failure(error, "admin-monthly");
    }
  }

  /* ------------------------------------------------------------------ *
   * A11 代教練新增預約
   * ------------------------------------------------------------------ */

  async create(
    body: CreateFreelanceRentalDto,
    adminCoachId: number,
  ): Promise<{
    rental: FreelanceMonthlyRentalItem;
    /** 建立當下簽到已開放時的實際簽到截止（UTC ISO）；尚未開放時為 null */
    checkInDeadline: string | null;
  }> {
    const start = parsePickerDatetime(body.startAt);
    if (!start) {
      throw new BadRequestException(
        rentalErrorMessage("INVALID_FORMAT", new Date()),
      );
    }
    // 每次請求只建立一筆固定時長的預約；結束時間由後端推導（唯一來源）
    const end = rentalEnd(start);
    if (body.endAt !== undefined) {
      // 舊頁面可能仍送 endAt：先判斷格式（日期不存在 → null），再判斷時長；不符一律拒絕而非靜默忽略
      const parsedEnd = parsePickerDatetime(body.endAt);
      if (!parsedEnd) {
        throw new BadRequestException(
          rentalErrorMessage("INVALID_FORMAT", new Date()),
        );
      }
      if (parsedEnd.getTime() !== end.getTime()) {
        throw new BadRequestException(
          rentalErrorMessage("DURATION_FIXED", new Date()),
        );
      }
    }
    const now0 = new Date();
    this.assertReservable(start, now0);
    // 已開始的時段需要送出者確認（鎖外快速失敗；鎖內以 lockedNow 再檢查一次）
    const confirmed = body.confirmStarted === true;
    if (!confirmed && start.getTime() <= now0.getTime()) {
      throw this.startedConfirmRequired(start, now0);
    }

    let created: { row: ItemRow; lockedNow: Date };
    try {
      created = await runWithCoachLock(
        this.dataSource,
        body.coachId,
        async (manager) => {
          const lockedNow = new Date();
          const coaches = await manager.query<
            { id: number; name: string; socialId: string | null }[]
          >(COACH_FOR_CREATE_SQL, [body.coachId]);
          const coach = coaches?.[0];
          if (!coach) throw new NotFoundException(MSG_COACH_NOT_FOUND);
          if (!coach.socialId) {
            throw new ConflictException("此教練尚未綁定 LINE，無法代為預約");
          }
          // 同一個交易連線不可並發查詢：循序執行
          const isCoach = await manager
            .getRepository(Coach)
            .exists({ where: { socialId: coach.socialId } });
          const isTrainee = isCoach
            ? false
            : await manager
                .getRepository(Trainee)
                .exists({ where: { socialId: coach.socialId } });
          if (isCoach || isTrainee) {
            throw new ConflictException(
              "此教練的 LINE 帳號同時是教練或學員帳號，無法使用場租功能",
            );
          }

          this.assertReservable(start, lockedNow);

          const overlap = await findOverlap(manager, {
            coachId: body.coachId,
            start,
            end,
            now: lockedNow,
            includeReserved: true,
          });
          if (overlap) {
            const same =
              new Date(overlap.startAt).getTime() === start.getTime() &&
              new Date(overlap.endAt).getTime() === end.getTime();
            throw new ConflictException(
              same
                ? MSG_DUPLICATE
                : `與該教練 ${formatTaipei(new Date(overlap.startAt), "MM/DD HH:mm")}~${formatClock(new Date(overlap.endAt))} 的場租重疊`,
            );
          }

          // 等鎖期間跨過開始時間，且送出者沒有確認 → 不建立
          if (!confirmed && start.getTime() <= lockedNow.getTime()) {
            throw this.startedConfirmRequired(start, lockedNow);
          }

          const inserted = returningRows<
            Omit<ItemRow, "coachId" | "coachName">
          >(
            await manager.query<unknown>(INSERT_RENTAL_SQL, [
              body.coachId,
              start,
              end,
              lockedNow,
            ]),
          );
          if (inserted.length !== 1) throw new Error("insert returned no row");
          return {
            row: {
              ...inserted[0],
              coachId: body.coachId,
              coachName: coach.name,
            },
            lockedNow,
          };
        },
      );
    } catch (error) {
      throw this.failure(error, "admin-create");
    }

    // commit 之後才寫稽核 log；不推播
    this.logger.log(
      formatAuditLog({
        action: "create",
        actor: "admin",
        adminCoachId,
        coachId: body.coachId,
        rentalId: created.row.id,
        start,
        end,
        started: start.getTime() <= created.lockedNow.getTime(),
        createdAt: created.lockedNow,
        checkInDeadline: checkInDeadline(start, created.lockedNow),
      }),
    );
    return {
      rental: toItem(created.row, created.lockedNow),
      checkInDeadline: isBeforeCheckInWindow(start, created.lockedNow)
        ? null
        : checkInDeadline(start, created.lockedNow).toISOString(),
    };
  }

  /* ------------------------------------------------------------------ *
   * A12 取消（軟刪除）
   * ------------------------------------------------------------------ */

  async cancel(
    id: number,
    adminCoachId: number,
  ): Promise<{ deleted: true; id: number }> {
    let coachId: number;
    try {
      // 鎖外預讀：不過濾 deletedDate，已取消的列在鎖內得到「此預約已取消」而不是 404
      const rows = await this.dataSource.query<{ freelanceCoach: number }[]>(
        RENTAL_COACH_SQL,
        [id],
      );
      if (!rows?.[0]) throw new NotFoundException(MSG_RENTAL_NOT_FOUND);
      coachId = toInt(rows[0].freelanceCoach);
    } catch (error) {
      throw this.failure(error, "admin-cancel");
    }

    let cancelled: { startAt: Date; endAt: Date };
    try {
      cancelled = await runWithCoachLock(
        this.dataSource,
        coachId,
        async (manager) => {
          const lockedNow = new Date();
          const found = await manager.query<
            {
              startAt: Date;
              createdDate: Date | null;
              status: VenueRentalStatus;
              deletedDate: Date | null;
            }[]
          >(CANCEL_SELECT_SQL, [id, coachId]);
          const diagnosis = diagnoseCancellable(found?.[0], lockedNow);
          if (diagnosis !== "OK") throw this.refusal(diagnosis);

          const updated = returningRows<{
            id: number;
            startAt: Date;
            endAt: Date;
          }>(
            await manager.query<unknown>(CANCEL_SQL, [id, coachId, lockedNow]),
          );
          if (updated.length !== 1) {
            throw new ConflictException("此預約狀態已改變，請重新整理");
          }
          return { startAt: updated[0].startAt, endAt: updated[0].endAt };
        },
      );
    } catch (error) {
      throw this.failure(error, "admin-cancel");
    }

    this.logger.log(
      formatAuditLog({
        action: "cancel",
        actor: "admin",
        adminCoachId,
        coachId,
        rentalId: id,
        start: new Date(cancelled.startAt),
        end: new Date(cancelled.endAt),
      }),
    );
    return { deleted: true, id };
  }

  /* ------------------------------------------------------------------ *
   * 共用
   * ------------------------------------------------------------------ */

  /** 與 LINE 共用同一個開始時間判斷（validateReservation） */
  private assertReservable(start: Date, now: Date): void {
    const result = validateReservation(start, now);
    if (!result.ok) {
      throw new BadRequestException(rentalErrorMessage(result.code, now));
    }
  }

  /**
   * 428 Precondition Required：已開始的時段需要 confirmStarted: true。
   * NestJS 沒有內建 428 例外類別，以 HttpException 搭配 HttpStatus.PRECONDITION_REQUIRED 拋出。
   * checkInDeadline 以傳入的 now 估計（建立時間只會更晚，實際截止只會相同或更晚）。
   */
  private startedConfirmRequired(start: Date, now: Date): HttpException {
    return new HttpException(
      {
        statusCode: HttpStatus.PRECONDITION_REQUIRED,
        error: "Precondition Required",
        message: MSG_STARTED_CONFIRM_REQUIRED,
        code: "STARTED_CONFIRM_REQUIRED",
        checkInDeadline: checkInDeadline(start, now).toISOString(),
      },
      HttpStatus.PRECONDITION_REQUIRED,
    );
  }

  /** 5.5 表格的 A12 欄 */
  private refusal(diagnosis: CancelDiagnosis): HttpException {
    switch (diagnosis) {
      case "ALREADY_CANCELLED":
        return new ConflictException("此預約已取消");
      case "CHECKED_IN":
        return new ConflictException("此預約已簽到，無法取消");
      case "STARTED":
        return new ConflictException("此預約已開始，無法取消");
      case "NO_SHOW":
        return new ConflictException("此預約已超過簽到時間，無法取消");
      default:
        return new NotFoundException(MSG_RENTAL_NOT_FOUND);
    }
  }

  /** HttpException 原樣傳出；55P03 → 503；23505 → 409；其他 → 500（log 只記分類代碼） */
  private failure(error: unknown, label: string): HttpException {
    if (error instanceof HttpException) return error;
    if (isLockTimeout(error)) return new ServiceUnavailableException(MSG_BUSY);
    const info = dbErrorInfo(error);
    if (info.code === "23505") return new ConflictException(MSG_DUPLICATE);
    this.logger.error(
      `freelance-rental:${label} failed ${JSON.stringify(info)}`,
    );
    return new InternalServerErrorException(MSG_ERROR);
  }
}
