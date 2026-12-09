import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  InternalServerErrorException,
  Logger,
  ServiceUnavailableException,
} from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { OpeningCourseDto } from "src/dto/opening-sourse.dto";
import { RegisterTraineeDto, UpdateTraineeDto } from "src/dto/trainee.dto";
import { TrainingPlanDto } from "src/dto/training-plan.dto";
import {
  CreateTrainingRecordDto,
  GetTrainingRecordDto,
  UpdateTrainingRecordDto,
} from "src/dto/training-record.dto";
import {
  CoachType,
  PlanType,
  VenueRentalStatus,
} from "src/enums/enum-constant";
import { Coach } from "src/entities/coach.entity";
import { OpeningCourse } from "src/entities/opening-course.entity";
import { Trainee } from "src/entities/trainee.entity";
import { TrainingPlan } from "src/entities/training-plan.entity";
import { TrainingRecord } from "src/entities/training-record.entity";
import { TrainingTimeSlot } from "src/entities/training-time-slot.entity";
import { FreelanceCoach } from "src/entities/freelance-coach.entity";
import { VenueRental } from "src/entities/venue-rental.entity";
import {
  DataSource,
  IsNull,
  Not,
  Repository,
  SelectQueryBuilder,
} from "typeorm";
import { CoachDto } from "src/dto/coach.dto";
import type { MeView, Principal } from "../auth/principal";
import {
  AccessPolicyService,
  MSG_NO_ACCESS,
  coachReadScopeSql,
  recordBelongsToCoachSql,
} from "./access-policy.service";
import {
  CoachListItemView,
  CoachView,
  OpeningCourseView,
  RecordView,
  TraineeView,
  toCoachListItem,
  toCoachView,
  toOpeningCourseView,
  toRecordView,
  toTraineeView,
} from "../utils/response-view";

import { PdfService } from "src/services/pdf.service";
import { del, list, put } from "@vercel/blob";
import { BLOB_LIST_MAX_PAGES } from "../utils/blob-list";
import { LINE_USER_ID_PATTERN } from "../utils/line-user-id";
import {
  lockFounderChange,
  lockSocialId,
  setLockTimeout,
} from "../utils/bind-lock";
import { dbErrorInfo, isLockBusy, isLockTimeout } from "../utils/db-error";
import {
  countActiveRecords,
  LockedPlan,
  lockPlansForUpdate,
  lockRecordForUpdate,
  readRecordFk,
  recomputePlanDates,
} from "../utils/plan-quota";
import { NO_SHOW_SQL } from "../utils/rental-status";
import { BUSINESS_TZ, monthRange } from "../utils/rental-time";
import { VenueRentalRow } from "../utils/venue-rental-summary";
import dayjs from "dayjs";
import utc from "dayjs/plugin/utc";
import timezone from "dayjs/plugin/timezone";

dayjs.extend(utc);
dayjs.extend(timezone);

interface MonthlySummaryRaw {
  coachName: string;
  traineeName: string;
  planType: string;
  month: string;
  quota: number;
  checkinCount: number;
  checkinDates: string;
  notes: { id: number; note: string }[] | null;
}

interface YearlySummaryRaw {
  coachName: string;
  year: string;
  totalCheckins: string;
}

interface GroupFitnessYearlySummaryRaw {
  coachName: string;
  year: string;
  totalAttendees: string;
  totalSessions: string;
}

interface GroupFitnessSummaryRaw {
  courseId: string | null;
  courseName: string | null;
  dayOfWeek: string | null;
  courseStart: string | null;
  courseEnd: string | null;
  coachName: string | null;
  planCoachName: string | null;
  month: string;
  date: string;
  traineeName: string;
}

const MSG_RELATION_MISMATCH = "資料關聯不一致";
const MSG_DATA_CHANGED = "資料已變更，請重新整理後再試";
const UQ_TRAINEE_SOCIAL_ID = "unique_trainee";
const PG_UNIQUE_VIOLATION = "23505";
const MSG_TRAINEE_IS_COACH = "此 LINE 帳號已是教練帳號，無法註冊為學員";
const MSG_TRAINEE_IS_FREELANCE = "此 LINE 帳號已綁定為自由教練，無法註冊為學員";
const MSG_TRAINEE_EXISTS = "此 LINE 帳號已註冊為學員";

/**
 * 課表順序（週一～週日）。不直接 ORDER BY dayOfWeek：
 * 那是字串比較，會排成 Friday, Monday, Saturday…
 */
const DAY_OF_WEEK_ORDER =
  `CASE "openingCourse"."dayOfWeek" ` +
  `WHEN 'Monday' THEN 1 WHEN 'Tuesday' THEN 2 WHEN 'Wednesday' THEN 3 ` +
  `WHEN 'Thursday' THEN 4 WHEN 'Friday' THEN 5 WHEN 'Saturday' THEN 6 ` +
  `WHEN 'Sunday' THEN 7 ELSE 8 END`;

interface GroupFitnessIdleCourseRaw {
  courseId: string;
  courseName: string;
  dayOfWeek: string;
  courseStart: string;
  courseEnd: string;
  coachName: string | null;
  month: string;
}

@Injectable()
export class DataService {
  private readonly logger = new Logger(DataService.name);

  constructor(
    @InjectRepository(Trainee)
    private traineeRepository: Repository<Trainee>,
    @InjectRepository(Coach)
    private coachRepository: Repository<Coach>,
    @InjectRepository(TrainingPlan)
    private trainingPlanRepository: Repository<TrainingPlan>,
    @InjectRepository(TrainingRecord)
    private trainingRecordRepository: Repository<TrainingRecord>,
    @InjectRepository(TrainingTimeSlot)
    private trainingTimeSlotRepository: Repository<TrainingTimeSlot>,
    @InjectRepository(OpeningCourse)
    private openingCourseRepository: Repository<OpeningCourse>,
    private pdfService: PdfService,
    @InjectRepository(FreelanceCoach)
    private freelanceCoachRepository: Repository<FreelanceCoach>,
    @InjectRepository(VenueRental)
    private venueRentalRepository: Repository<VenueRental>,
    private dataSource: DataSource,
    private access: AccessPolicyService,
  ) {}

  /**
   * editor 一律取自 principal.coachId，不接受 body。
   * 只有 founder 可以寫入計畫與紀錄（D12、D13、D15、D16）：沒有 principal 或不是 founder 一律 403。
   * coachId 不是正整數一律 400，
   * 不回 200 false，也不得以 undefined 查詢（TypeORM 會忽略條件而取到任意一筆）。
   * 必須在 try 之外呼叫，否則 400 會被 catch 吞成 false。
   */
  private requireEditorId(principal: Principal): number {
    if (
      principal === undefined ||
      principal === null ||
      principal.role !== "founder"
    ) {
      throw new ForbiddenException(MSG_NO_ACCESS);
    }
    const editorId = principal.coachId;
    if (!Number.isInteger(editorId) || editorId <= 0) {
      throw new BadRequestException("缺少編輯者（editor）");
    }
    return editorId;
  }

  /** 一般教練的範圍條件需要數字的 coachId；不是數字就拒絕（不能讓 undefined 進入比對或 SQL 參數） */
  private scopeCoachId(principal: Principal): number {
    if (typeof principal.coachId !== "number") {
      throw new ForbiddenException(MSG_NO_ACCESS);
    }
    return principal.coachId;
  }

  /** 稽核 log：只記動作、操作者、資源 id；不含個資 */
  private audit(
    action: string,
    principal: Principal,
    resourceId: number,
  ): void {
    this.logger.log(
      `audit ${JSON.stringify({
        action,
        coachId: principal?.coachId ?? null,
        resourceId,
      })}`,
    );
  }

  /** D3：教練只能取自己；回應只含 { id, name, coachType } */
  async getByCoachId(
    id: number,
    principal: Principal,
  ): Promise<CoachView | null> {
    this.access.assertCanAccessCoach(principal, id);
    const coach = await this.coachRepository.findOneBy({ id });
    return coach ? toCoachView(coach) : null;
  }

  /**
   * D4：先檢查讀取權限再查詢。一般教練的計畫在映射層依 3.3.2 過濾，
   * 所以只對教練多 join 紀錄的開課（判斷團課紀錄是否屬於本人）。
   */
  async getByTraineeId(
    id: number,
    principal: Principal,
  ): Promise<TraineeView | null> {
    await this.access.assertCanReadTrainee(principal, id);
    const queryBuilder = this.traineeRepository
      .createQueryBuilder("trainee")
      .leftJoinAndSelect("trainee.trainingPlan", "trainingPlanList")
      .leftJoinAndSelect(
        "trainingPlanList.trainingTimeSlot",
        "trainingTimeSlot",
      )
      .leftJoinAndSelect("trainingPlanList.coach", "coach")
      .leftJoinAndSelect("trainingPlanList.editor", "editor")
      .leftJoinAndSelect("trainingPlanList.trainingRecord", "trainingRecord")
      .andWhere("trainee.id = :id", { id: id })
      .addOrderBy("trainingPlanList.id", "ASC");
    if (principal && principal.role === "coach") {
      this.joinRecordCourse(queryBuilder);
    }
    const trainee = await queryBuilder.getOne();
    if (!trainee) return null;
    // canEdit 只給 coach／founder（學員本人的回應不含）；與 D11 共用同一個判斷
    const canEdit =
      principal.role === "coach" || principal.role === "founder"
        ? await this.access.canWriteTrainee(principal, id)
        : undefined;
    return toTraineeView(trainee, principal, { canEdit });
  }

  /** 一般教練判斷團課紀錄歸屬需要的 join（開課與開課教練；軟刪除的開課由 TypeORM 排除） */
  private joinRecordCourse(queryBuilder: SelectQueryBuilder<Trainee>): void {
    queryBuilder
      .leftJoinAndSelect("trainingRecord.openingCourse", "recordCourse")
      .leftJoinAndSelect("recordCourse.coach", "recordCourseCoach");
  }

  /**
   * D8：一般教練只回 coachReadScope 內的學員（與 D14 的檢查使用同一個 SQL 片段，
   * 否則一筆 403 會讓前端整批失敗）。
   */
  async getTrainees(principal: Principal): Promise<TraineeView[]> {
    // 防禦縱深：只有 founder、coach 可以呼叫（授權矩陣 D8），不依賴 guard，也不查 DB
    if (
      principal === undefined ||
      principal === null ||
      (principal.role !== "founder" && principal.role !== "coach")
    ) {
      throw new ForbiddenException(MSG_NO_ACCESS);
    }
    const queryBuilder = this.traineeRepository
      .createQueryBuilder("trainee")
      .leftJoinAndSelect("trainee.trainingPlan", "trainingPlan")
      .leftJoinAndSelect("trainingPlan.trainingTimeSlot", "trainingTimeSlot")
      .leftJoinAndSelect("trainingPlan.coach", "coach")
      .leftJoinAndSelect("trainingPlan.editor", "editor")
      .leftJoinAndSelect("trainingPlan.trainingRecord", "trainingRecord")
      .orderBy("trainee.id", "ASC")
      .addOrderBy("trainingPlan.id", "ASC")
      .addOrderBy("trainingRecord.id", "DESC");
    if (principal && principal.role === "coach") {
      this.joinRecordCourse(queryBuilder);
      queryBuilder.andWhere(coachReadScopeSql("trainee", "scopeCoachId"), {
        scopeCoachId: this.scopeCoachId(principal),
      });
    }
    const trainees = await queryBuilder.getMany();
    return trainees.map((trainee) => toTraineeView(trainee, principal));
  }

  async createCoach(body: CoachDto): Promise<boolean> {
    // Founder 不可直接建立（沒有 socialId 之後也無法以邀請綁定）：
    // 必須先以 Team 建立 → 本人以邀請綁定 → 再升級。在 try 之外拋出，否則 catch 會變成 false
    if (body.coachType === CoachType.Founder) {
      throw new BadRequestException(
        "創辦人帳號不可直接建立，請先以旗下教練建立並綁定後再升級",
      );
    }
    try {
      // 檢查是否已存在相同名字的 Coach
      const existingCoach = await this.coachRepository.findOne({
        where: { name: body.name },
      });

      if (existingCoach) {
        return false;
      }

      // 建立 Coach（socialId 一律為未綁定，只能經由邀請流程綁定）
      const coach = this.coachRepository.create({
        socialId: "",
        name: body.name,
        coachType: body.coachType,
      });

      await this.coachRepository.save(coach);
      return true;
    } catch (error) {
      this.logDbError("建立 Coach 失敗", error);
      return false;
    }
  }

  /**
   * 管理員編輯教練：只更新 name、coachType，不寫入 socialId（綁定只能經由邀請流程）。
   * - 升級為 Founder 需已綁定，以單一條件式 UPDATE 檢查並寫入，同時清除邀請。
   * - 所有更新都帶「讀取時的 coachType」作為條件；影響列數不是 1 一律不算成功。
   * - 不可降級自己，也不可讓系統沒有任何有效 Founder。
   * 409 一律在 try 之外拋出，否則 catch 會把它變成 false。
   */
  async updateCoach(
    id: number,
    body: CoachDto,
    adminCoachId: number,
  ): Promise<boolean> {
    let existing: Coach | null;
    try {
      existing = await this.coachRepository.findOne({ where: { id } });
    } catch (error) {
      this.logDbError("更新 Coach 失敗（查詢）", error);
      return false;
    }
    if (!existing) {
      return false;
    }

    const promoting =
      body.coachType === CoachType.Founder &&
      existing.coachType !== CoachType.Founder;
    const demoting =
      existing.coachType === CoachType.Founder &&
      body.coachType !== CoachType.Founder;

    if (demoting) {
      if (id === adminCoachId) {
        throw new ConflictException("不可降級自己的創辦人身分");
      }
    }

    let affected: number | undefined;
    try {
      const where = {
        id,
        deletedDate: IsNull(),
        coachType: existing.coachType,
        ...(promoting ? { socialId: Not("") } : {}),
      };
      // 升級或已是 Founder 時一併清除邀請（保險；正常情況本來就是 NULL）
      const values =
        promoting || existing.coachType === CoachType.Founder
          ? { name: body.name, coachType: body.coachType, inviteToken: null }
          : { name: body.name, coachType: body.coachType };
      if (demoting) {
        // 降級 Founder：「計數其他有效 Founder → 條件式 UPDATE」在同一個交易內，
        // 並以固定的 advisory lock 序列化，避免兩位 Founder 同時降級對方而剩 0 位
        affected = await this.dataSource.transaction(async (manager) => {
          await lockFounderChange(manager);
          const repository = manager.getRepository(Coach);
          const otherFounders = await repository.count({
            where: {
              coachType: CoachType.Founder,
              socialId: Not(""),
              deletedDate: IsNull(),
              id: Not(id),
            },
          });
          if (otherFounders < 1) {
            throw new ConflictException("至少需要保留一位有效的創辦人");
          }
          const result = await repository.update(where, values);
          return result?.affected;
        });
      } else {
        const result = await this.coachRepository.update(where, values);
        affected = result?.affected;
      }
    } catch (error) {
      // 409 不可被吞成 false；拿不到鎖回 503
      if (error instanceof HttpException) throw error;
      if (isLockTimeout(error)) {
        throw new ServiceUnavailableException("系統忙碌，請稍後再試");
      }
      this.logDbError("更新 Coach 失敗", error);
      return false;
    }

    if (affected !== 1) {
      let current: Coach | null;
      try {
        current = await this.coachRepository.findOne({ where: { id } });
      } catch (error) {
        this.logDbError("更新 Coach 失敗（重新讀取）", error);
        return false;
      }
      // 目標已不存在：維持既有行為回 false
      if (!current) return false;
      if (promoting && current.socialId === "") {
        throw new ConflictException("尚未綁定的教練不可升級為創辦人");
      }
      throw new ConflictException("教練資料已變更，請重新整理");
    }

    if (existing.coachType !== body.coachType) {
      this.logger.log(
        `coach:update-type admin=${adminCoachId} target=${id} from=${existing.coachType} to=${body.coachType}`,
      );
    }
    return true;
  }

  /** 只記錄 DB 錯誤的 code / constraint，不輸出原始錯誤物件（可能含參數與 SQL） */
  private logDbError(message: string, error: unknown): void {
    this.logger.error(`${message} ${JSON.stringify(dbErrorInfo(error))}`);
  }

  /** 是否為有效（未軟刪除）的 Founder；socialId 格式不符一律視為否 */
  async isActiveFounder(socialId: string): Promise<boolean> {
    if (typeof socialId !== "string" || !LINE_USER_ID_PATTERN.test(socialId)) {
      return false;
    }
    return this.coachRepository.exists({
      where: { socialId, coachType: CoachType.Founder },
    });
  }

  /** D9：只回 { id, name, coachType, bound }，不含 socialId */
  async getCoaches(): Promise<CoachListItemView[]> {
    const coaches = await this.coachRepository.find({
      order: { id: "ASC" },
    });
    return coaches.map((coach) => toCoachListItem(coach));
  }

  /**
   * POST /trainee/me（取代 D10）：socialId 只取自 token，不接受任何來自 body 或路徑的身分。
   * - 只有 pending 可以註冊；其他角色回 409（沿用既有的互斥訊息）；
   * - 在 socialId 鎖內重新檢查互斥：Coach 以 withDeleted 檢查（已停用的教練不能轉成學員，Q13），
   *   FreelanceCoach 只檢查未刪除，既有 Trainee 也以 withDeleted 檢查（含軟刪除列）；
   * - 不寫入 note 與 lineDisplayName（使用預設值；LINE 名稱由下次 AU1 登入寫入）；成功回傳 { me }。
   */
  async registerTrainee(
    principal: Principal,
    socialId: string,
    body: RegisterTraineeDto,
  ): Promise<{ me: MeView }> {
    if (typeof socialId !== "string" || !LINE_USER_ID_PATTERN.test(socialId)) {
      throw new BadRequestException("socialId 格式不正確");
    }
    // fail-closed：沒有 principal（理論上不會發生，路由標記為 user("pending")）也一律拒絕
    if (!principal) {
      throw new ForbiddenException();
    }
    if (principal.role !== "pending") {
      throw new ConflictException(
        principal.role === "trainee"
          ? MSG_TRAINEE_EXISTS
          : principal.role === "freelanceCoach"
            ? MSG_TRAINEE_IS_FREELANCE
            : MSG_TRAINEE_IS_COACH,
      );
    }
    try {
      return await this.dataSource.transaction(async (manager) => {
        await lockSocialId(manager, socialId);
        if (
          await manager
            .getRepository(Coach)
            .exists({ where: { socialId }, withDeleted: true })
        ) {
          throw new ConflictException(MSG_TRAINEE_IS_COACH);
        }
        if (
          await manager
            .getRepository(FreelanceCoach)
            .exists({ where: { socialId, deletedDate: IsNull() } })
        ) {
          throw new ConflictException(MSG_TRAINEE_IS_FREELANCE);
        }
        const repository = manager.getRepository(Trainee);
        if (
          await repository.exists({ where: { socialId }, withDeleted: true })
        ) {
          throw new ConflictException(MSG_TRAINEE_EXISTS);
        }
        const saved = await repository.save(
          repository.create({
            socialId: socialId,
            name: body.name,
            birthday: body.birthday as unknown as Date,
            gender: body.gender,
            height: body.height,
            weight: body.weight,
            phone: body.phone,
          }),
        );
        return {
          me: {
            role: "trainee" as const,
            traineeId: saved.id,
            name: saved.name,
          },
        };
      });
    } catch (error) {
      if (error instanceof HttpException) throw error;
      if (isLockTimeout(error)) {
        throw new ServiceUnavailableException("系統忙碌，請稍後再試");
      }
      const info = dbErrorInfo(error);
      if (
        info.code === PG_UNIQUE_VIOLATION &&
        info.constraint === UQ_TRAINEE_SOCIAL_ID
      ) {
        throw new ConflictException(MSG_TRAINEE_EXISTS);
      }
      this.logDbError("註冊 Trainee 失敗", error);
      throw new InternalServerErrorException("伺服器發生錯誤，請稍後再試");
    }
  }

  /**
   * D11：先檢查寫入權限（學員本人、有本人計畫的教練、Founder）。
   * 只寫入 !== undefined 且 !== null 的欄位：學員登入時前端只送 name、gender、phone、note，
   * 若把 undefined 也寫入，會清掉既有的生日、身高、體重。
   * 不接受 socialId、id、deletedDate 或任何關聯。
   */
  async updateTrainee(
    id: number,
    body: UpdateTraineeDto,
    principal: Principal,
  ): Promise<boolean> {
    await this.access.assertCanWriteTrainee(principal, id);
    // 學員不能寫入 note（Q20）：整筆請求拒絕，不寫入任何欄位（null 也拒絕）
    if (body.note !== undefined && !this.access.canWriteNoteField(principal)) {
      throw new ForbiddenException(MSG_NO_ACCESS);
    }
    try {
      // 驗證 Trainee 是否存在
      const trainee = await this.traineeRepository.findOne({
        where: { id },
      });

      if (!trainee) {
        return false;
      }

      // 只寫入「有帶且不是 null」的欄位：undefined 與 null 都不覆寫既有資料
      const has = (value: unknown): boolean =>
        value !== undefined && value !== null;
      const values: Partial<Trainee> = {};
      if (has(body.name)) values.name = body.name;
      if (has(body.birthday)) {
        values.birthday = body.birthday as unknown as Date;
      }
      if (has(body.gender)) values.gender = body.gender;
      if (has(body.height)) values.height = body.height;
      if (has(body.weight)) values.weight = body.weight;
      if (has(body.phone)) values.phone = body.phone;
      if (has(body.note)) values.note = body.note;

      // 沒有任何要更新的欄位：TypeORM 的 update 會因為沒有值而拋錯
      if (Object.keys(values).length === 0) return true;

      await this.traineeRepository.update({ id }, values);

      return true;
    } catch (error) {
      if (error instanceof HttpException) throw error;
      this.logDbError("更新 Trainee 時發生錯誤:", error);
      return false;
    }
  }

  /**
   * D12：團體課程一律不指定教練（忽略 body 的 coach）；
   * editor 有 principal 時一律用 principal.coachId。
   */
  async createTrainingPlan(
    body: TrainingPlanDto,
    principal: Principal,
  ): Promise<boolean> {
    const editorId = this.requireEditorId(principal);
    try {
      // 驗證相關實體是否存在
      const trainee = await this.traineeRepository.findOneBy({
        id: body.trainee,
      });
      // 團體課程不指定教練，授課教練是看簽到紀錄掛的開課
      const wantsCoach = body.planType !== PlanType.GroupFitness && body.coach;
      const coach = wantsCoach
        ? await this.coachRepository.findOneBy({ id: body.coach })
        : null;
      const editor = await this.coachRepository.findOneBy({ id: editorId });

      if (!trainee || !editor || (wantsCoach && !coach)) {
        return false;
      }

      // 建立訓練計畫
      const trainingPlan = this.trainingPlanRepository.create({
        planType: body.planType,
        quota: body.quota,
        note: body.note ?? "",
        trainee: trainee,
        coach: coach,
        editor: editor,
      });

      // 先儲存訓練計畫以取得 ID
      const savedTrainingPlan =
        await this.trainingPlanRepository.save(trainingPlan);

      if (body.trainingTimeSlot && body.trainingTimeSlot.length > 0) {
        // 建立並儲存訓練時段
        const trainingTimeSlots = body.trainingTimeSlot.map((timeSlot) =>
          this.trainingTimeSlotRepository.create({
            dayOfWeek: timeSlot.dayOfWeek,
            start: timeSlot.start,
            end: timeSlot.end,
            trainingPlan: savedTrainingPlan,
          }),
        );

        // 儲存所有訓練時段
        await this.trainingTimeSlotRepository.save(trainingTimeSlots);
      }

      return true;
    } catch (error) {
      this.logDbError("建立 TrainingPlan 時發生錯誤:", error);
      return false;
    }
  }

  /**
   * D13：與 D12 相同的 coach／editor 規則。
   * 整段在交易內，先以 pessimistic_write 鎖定計畫列（不帶 relations）：
   * - body.trainee 與計畫目前的學員不同，且計畫底下有任何紀錄（含軟刪除）→ 400；
   * - 計畫從團課改成其他類型時，同一交易內把該計畫下所有紀錄（含軟刪除）的 openingCourse 清為 null，
   *   避免日後改回團課時殘留的開課關聯重新生效；
   * - 額度有變更時，新額度不可少於目前的有效簽到數（400），並在更新後重算 start／end。
   */
  async updateTrainingPlan(
    id: number,
    body: TrainingPlanDto,
    principal: Principal,
  ): Promise<boolean> {
    const editorId = this.requireEditorId(principal);
    try {
      return await this.dataSource.transaction(async (manager) => {
        await setLockTimeout(manager);
        const planRepository = manager.getRepository(TrainingPlan);
        const recordRepository = manager.getRepository(TrainingRecord);
        // 先單獨加鎖（不帶 relations：PostgreSQL 的 FOR UPDATE 不能用在 LEFT JOIN 的可為空側）；
        // 鎖住的列只用來讀 quota，關聯一律從下面重新查詢的結果讀取
        const locked = (await lockPlansForUpdate(manager, [id])).get(id);
        if (!locked || locked.deletedDate) {
          return false;
        }
        // 驗證 TrainingPlan 是否存在
        const trainingPlan = await planRepository.findOne({
          where: { id },
          relations: ["trainingTimeSlot", "trainee"],
        });

        if (!trainingPlan) {
          return false;
        }

        if (body.trainee !== trainingPlan.trainee?.id) {
          const hasRecords = await recordRepository.exists({
            where: { trainingPlan: { id } },
            withDeleted: true,
          });
          if (hasRecords) {
            throw new BadRequestException(MSG_RELATION_MISMATCH);
          }
        }

        // 驗證相關實體是否存在
        // 團體課程不指定教練，改成團體課程時也要一併清掉原本的教練
        const coachRepository = manager.getRepository(Coach);
        const wantsCoach =
          body.planType !== PlanType.GroupFitness && body.coach;
        const coach = wantsCoach
          ? await coachRepository.findOne({
              where: { id: body.coach },
            })
          : null;
        const editor = await coachRepository.findOne({
          where: { id: editorId },
        });

        if (!editor || (wantsCoach && !coach)) {
          return false;
        }

        // 額度有變更時，新額度不可少於目前的有效簽到數（額度不變時不檢查，已超額的計畫仍可編輯其他欄位）
        const quotaChanged = body.quota !== locked.quota;
        if (quotaChanged) {
          const used = await countActiveRecords(manager, id);
          if (body.quota < used) {
            throw new BadRequestException(`額度不可少於已簽到的 ${used} 堂`);
          }
        }

        // 更新 TrainingPlan 基本資料
        await planRepository.update(
          { id },
          {
            planType: body.planType,
            quota: body.quota,
            ...(body.note !== undefined && { note: body.note }),
            coach: coach,
            editor: editor,
          },
        );

        // 團課改成其他類型：清掉該計畫下所有紀錄（含軟刪除）殘留的開課
        if (
          trainingPlan.planType === PlanType.GroupFitness &&
          body.planType !== PlanType.GroupFitness
        ) {
          await recordRepository.update(
            { trainingPlan: { id } },
            { openingCourse: null },
          );
        }

        if (quotaChanged) {
          await recomputePlanDates(manager, id);
        }

        // 處理訓練時段的更新
        if (body.trainingTimeSlot && body.trainingTimeSlot.length > 0) {
          const slotRepository = manager.getRepository(TrainingTimeSlot);
          // 刪除現有的訓練時段
          await slotRepository.delete({
            trainingPlan: { id },
          });

          // 建立新的訓練時段
          const trainingTimeSlots = body.trainingTimeSlot.map((timeSlot) =>
            slotRepository.create({
              dayOfWeek: timeSlot.dayOfWeek,
              start: timeSlot.start,
              end: timeSlot.end,
              trainingPlan: trainingPlan,
            }),
          );

          // 儲存新的訓練時段
          await slotRepository.save(trainingTimeSlots);
        }

        return true;
      });
    } catch (error) {
      // 400 不可被吞成 false；拿不到鎖或 deadlock 回 503
      if (error instanceof HttpException) throw error;
      if (isLockBusy(error)) {
        throw new ServiceUnavailableException("系統忙碌，請稍後再試");
      }
      this.logDbError("更新 TrainingPlan 時發生錯誤:", error);
      return false;
    }
  }

  /**
   * D14：先檢查讀取權限（學員只能讀自己、教練須在 coachReadScope 內）。
   * 一般教練在查詢層用 recordBelongsToCoach 過濾，**之後**才計數與分頁，
   * 因此 totalPages 只反映可見的紀錄，也不會出現「某頁為空但仍有下一頁」。
   * Founder 與學員本人維持現行查詢。
   */
  async getTrainingRecords(
    body: GetTrainingRecordDto,
    principal: Principal,
  ): Promise<{
    data: RecordView[];
    totalPages: number;
    currentPage: number;
  }> {
    await this.access.assertCanReadTrainee(principal, body.trainee);
    try {
      const pageSize = 30;
      const page = body.page || 1;
      const skip = (page - 1) * pageSize;

      const queryBuilder = this.trainingRecordRepository
        .createQueryBuilder("trainingRecord")
        .leftJoinAndSelect("trainingRecord.trainingPlan", "trainingPlan")
        .leftJoinAndSelect("trainingPlan.coach", "coach")
        .leftJoinAndSelect("trainingRecord.editor", "editor")
        .leftJoinAndSelect("trainingRecord.openingCourse", "openingCourse")
        .leftJoinAndSelect("openingCourse.coach", "openingCourseCoach")
        .where("trainingRecord.trainee = :trainee", { trainee: body.trainee })
        // 依簽到時間排序，補登的紀錄才會和同一天的紀錄排在一起；同時間再用 id 確保分頁穩定
        .orderBy("trainingRecord.createdDate", "DESC")
        .addOrderBy("trainingRecord.id", "DESC");

      if (principal && principal.role === "coach") {
        queryBuilder.andWhere(
          recordBelongsToCoachSql(
            "trainingRecord",
            "trainingPlan",
            "openingCourse",
            "visibleCoachId",
          ),
          { visibleCoachId: this.scopeCoachId(principal) },
        );
      }

      // 取得總筆數
      const totalCount = await queryBuilder.getCount();

      // 計算總頁數
      const totalPages = Math.ceil(totalCount / pageSize);

      // 取得分頁資料
      const records = await queryBuilder.skip(skip).take(pageSize).getMany();

      return {
        data: records.map(toRecordView),
        totalPages,
        currentPage: page,
      };
    } catch (error) {
      // 403 等 HttpException 不可被吞成空結果
      if (error instanceof HttpException) throw error;
      this.logDbError("查詢 TrainingRecord 時發生錯誤:", error);
      return {
        data: [],
        totalPages: 0,
        currentPage: 1,
      };
    }
  }

  /**
   * D15：寫入關聯一致性（違反回 400）——
   * 計畫必須屬於該學員；只有團課計畫可以指定開課。
   * 先以 pessimistic_write 鎖住計畫列（與 LINE 簽到、改額度共用同一把鎖），
   * 額度已滿回 400；OpeningCourse 以 pessimistic_read（FOR SHARE）讀取，
   * 避免驗證通過後、寫入前被其他請求改掉。寫入後重算計畫的 start／end。
   */
  async createTrainingRecord(
    body: CreateTrainingRecordDto,
    principal: Principal,
  ): Promise<boolean> {
    const editorId = this.requireEditorId(principal);
    try {
      return await this.dataSource.transaction(async (manager) => {
        await setLockTimeout(manager);
        const planRepository = manager.getRepository(TrainingPlan);
        // 先單獨加寫入鎖（不帶 relations），再另外查學員關聯；已軟刪除的計畫視為不存在
        const lockedPlan = (
          await lockPlansForUpdate(manager, [body.trainingPlan])
        ).get(body.trainingPlan);
        // 驗證相關實體是否存在
        const trainee = await manager
          .getRepository(Trainee)
          .findOneBy({ id: body.trainee });
        const trainingPlan =
          lockedPlan && !lockedPlan.deletedDate
            ? await planRepository.findOne({
                where: { id: body.trainingPlan },
                relations: { trainee: true },
              })
            : null;
        const editor = await manager
          .getRepository(Coach)
          .findOneBy({ id: editorId });

        if (!trainee || !trainingPlan || !editor || !lockedPlan) {
          return false;
        }

        if (trainingPlan.trainee?.id !== trainee.id) {
          throw new BadRequestException(MSG_RELATION_MISMATCH);
        }

        // 團體課程要一併掛上開課，教練歸屬才查得到；非團課不得指定開課
        let openingCourse: OpeningCourse | null = null;
        if (body.openingCourse !== null && body.openingCourse !== undefined) {
          if (trainingPlan.planType !== PlanType.GroupFitness) {
            throw new BadRequestException(MSG_RELATION_MISMATCH);
          }
          openingCourse = await manager.getRepository(OpeningCourse).findOne({
            where: { id: body.openingCourse },
            lock: { mode: "pessimistic_read" },
          });
          if (!openingCourse) {
            return false;
          }
        }

        // 額度已滿不可再新增有效紀錄（計數與寫入都在計畫列的寫入鎖內）
        const used = await countActiveRecords(manager, body.trainingPlan);
        if (used >= lockedPlan.quota) {
          throw new BadRequestException("此訓練計畫的額度已用完，請先提高額度");
        }

        // 建立訓練紀錄
        const recordRepository = manager.getRepository(TrainingRecord);
        const trainingRecord = recordRepository.create({
          trainee: trainee,
          trainingPlan: trainingPlan,
          editor: editor,
          openingCourse: openingCourse,
          createdDate: body.date || new Date(),
        });

        await recordRepository.save(trainingRecord);
        await recomputePlanDates(manager, body.trainingPlan);
        return true;
      });
    } catch (error) {
      // 400 不可被吞成 false；拿不到鎖或 deadlock 回 503
      if (error instanceof HttpException) throw error;
      if (isLockBusy(error)) {
        throw new ServiceUnavailableException("系統忙碌，請稍後再試");
      }
      this.logDbError("建立 TrainingRecord 時發生錯誤:", error);
      return false;
    }
  }

  /**
   * D16：
   * - 帶了 trainingPlan 時，新計畫必須屬於這筆紀錄原本的學員（否則 400）；
   * - 沒帶 trainingPlan 時維持原計畫——不得以 undefined 查詢
   *   （TypeORM 在條件值為 undefined 時會忽略該條件，可能取到任意一筆計畫）；
   * - 只有團課計畫可以指定開課；目標計畫不是團課而原紀錄有殘留開課、請求又沒帶 openingCourse 時，清為 null；
   * - 取鎖順序：計畫（新、舊，id 由小到大，pessimistic_write）→ 紀錄（FOR UPDATE）→ 開課（FOR SHARE）；
   * - 紀錄的計畫一律讀原始 FK；鎖紀錄後發現 FK 與先前讀到的不同 → 409；
   * - 移到另一個計畫時，目標計畫額度已滿 → 400；寫入後對新、舊計畫重算 start／end；
   * - 拿不到鎖或 deadlock 回 503。
   */
  async updateTrainingRecord(
    id: number,
    body: UpdateTrainingRecordDto,
    principal: Principal,
  ): Promise<boolean> {
    const editorId = this.requireEditorId(principal);
    try {
      // 讀取 → 關聯驗證 → 寫入 在同一個交易內，並對目標紀錄加 FOR UPDATE 鎖，
      // 避免驗證通過後、寫入前被其他請求改掉（例如計畫換學員）
      return await this.dataSource.transaction(async (manager) => {
        await setLockTimeout(manager);
        const recordRepository = manager.getRepository(TrainingRecord);

        // 先不加鎖讀出原始 FK，才知道要鎖哪些計畫
        const pre = await readRecordFk(manager, id);
        if (!pre || pre.deletedDate) {
          return false;
        }
        const oldPlanId = pre.trainingPlan;
        const requestedPlanId =
          body.trainingPlan !== undefined && body.trainingPlan !== null
            ? body.trainingPlan
            : null;
        const newPlanId = requestedPlanId ?? oldPlanId;
        const planIds = [oldPlanId, newPlanId].filter(
          (v): v is number => v !== null,
        );
        // 兩邊都沒有計畫時不鎖計畫、也不重算
        const lockedPlans =
          planIds.length > 0
            ? await lockPlansForUpdate(manager, planIds)
            : new Map<number, LockedPlan>();

        // 一律鎖紀錄；FK 與先前讀到的不同（含 null 與有值之間的變化）→ 409
        const lockedRecord = await lockRecordForUpdate(manager, id);
        if (!lockedRecord || lockedRecord.deletedDate) {
          return false;
        }
        if (lockedRecord.trainingPlan !== oldPlanId) {
          throw new ConflictException(MSG_DATA_CHANGED);
        }

        let nextPlan: TrainingPlan | null = null;
        if (requestedPlanId !== null) {
          const lockedNext = lockedPlans.get(requestedPlanId);
          if (!lockedNext || lockedNext.deletedDate) {
            return false;
          }
          const planRepository = manager.getRepository(TrainingPlan);
          // 鎖住的列沒有關聯，另外查學員
          nextPlan = await planRepository.findOne({
            where: { id: requestedPlanId },
            relations: { trainee: true },
          });
          if (!nextPlan) {
            return false;
          }
          // 任一側沒有學員（null／undefined）一律拒絕，不能讓 undefined !== undefined 放行
          const nextTraineeId = nextPlan.trainee?.id;
          const recordTraineeId = lockedRecord.trainee;
          if (
            typeof nextTraineeId !== "number" ||
            typeof recordTraineeId !== "number" ||
            nextTraineeId !== recordTraineeId
          ) {
            throw new BadRequestException(MSG_RELATION_MISMATCH);
          }
        }

        const editor = await manager
          .getRepository(Coach)
          .findOneBy({ id: editorId });
        if (!editor) {
          return false;
        }

        // 開課決定團體課程的授課教練：帶 id 就換綁、帶 null 就解除、沒帶則維持原狀
        let openingCourse: OpeningCourse | null | undefined;
        if (body.openingCourse === null) {
          openingCourse = null;
        } else if (body.openingCourse !== undefined) {
          openingCourse = await manager.getRepository(OpeningCourse).findOne({
            where: { id: body.openingCourse },
            lock: { mode: "pessimistic_read" },
          });

          if (!openingCourse) {
            return false;
          }
        }

        // 目標計畫的類型一律從鎖住的列讀取（鎖住的列沒有關聯，但 planType 是純量欄位）
        // 已軟刪除的計畫不算團課（與修改前透過 relation 讀到 null 的行為一致）
        const targetLocked =
          newPlanId !== null ? lockedPlans.get(newPlanId) : undefined;
        const targetPlanType =
          targetLocked && !targetLocked.deletedDate
            ? targetLocked.planType
            : null;
        const isGroupPlan = targetPlanType === PlanType.GroupFitness;
        if (openingCourse && !isGroupPlan) {
          throw new BadRequestException(MSG_RELATION_MISMATCH);
        }
        // 目標計畫不是團課、請求沒帶 openingCourse，而紀錄有殘留的開課：直接清為 null（不回 400）
        if (
          openingCourse === undefined &&
          lockedRecord.openingCourse !== null &&
          !isGroupPlan
        ) {
          openingCourse = null;
        }

        // 移到另一個計畫：目標計畫額度已滿 → 400
        if (newPlanId !== null && newPlanId !== oldPlanId) {
          const lockedTarget = lockedPlans.get(newPlanId);
          if (lockedTarget) {
            const used = await countActiveRecords(manager, newPlanId);
            if (used >= lockedTarget.quota) {
              throw new BadRequestException(
                "目標訓練計畫的額度已用完，請先提高額度",
              );
            }
          }
        }

        // 更新訓練紀錄：只寫入有帶的欄位（沒帶 date 不得把 createdDate 寫成 undefined／清掉）
        await recordRepository.update(
          { id },
          {
            ...(nextPlan ? { trainingPlan: nextPlan } : {}),
            editor: editor,
            ...(body.date !== undefined && body.date !== null
              ? { createdDate: body.date }
              : {}),
            ...(openingCourse !== undefined
              ? { openingCourse: openingCourse }
              : {}),
          },
        );

        // 新、舊計畫都重算（含只改 createdDate 的情況）；已軟刪除的計畫重算是 no-op
        for (const planId of new Set(planIds)) {
          await recomputePlanDates(manager, planId);
        }

        return true;
      });
    } catch (error) {
      if (error instanceof HttpException) throw error;
      if (isLockBusy(error)) {
        throw new ServiceUnavailableException("系統忙碌，請稍後再試");
      }
      this.logDbError("更新 TrainingRecord 時發生錯誤:", error);
      return false;
    }
  }

  /**
   * 取鎖順序：計畫（pessimistic_write）→ 紀錄（FOR UPDATE）→ 軟刪除 → 重算 start／end。
   * 紀錄指向已軟刪除的計畫時仍可刪除（重算是 no-op）；紀錄不存在或已刪除維持回 true（冪等）。
   */
  async deleteTrainingRecord(
    id: number,
    principal: Principal,
  ): Promise<boolean> {
    try {
      const affected = await this.dataSource.transaction(async (manager) => {
        await setLockTimeout(manager);
        const pre = await readRecordFk(manager, id);
        if (!pre || pre.deletedDate) return 0;
        const planId = pre.trainingPlan;
        if (planId !== null) {
          await lockPlansForUpdate(manager, [planId]);
        }
        const lockedRecord = await lockRecordForUpdate(manager, id);
        if (!lockedRecord || lockedRecord.deletedDate) return 0;
        if (lockedRecord.trainingPlan !== planId) {
          throw new ConflictException(MSG_DATA_CHANGED);
        }
        const result = await manager
          .getRepository(TrainingRecord)
          .softDelete({ id, deletedDate: IsNull() });
        if (planId !== null) {
          await recomputePlanDates(manager, planId);
        }
        return result?.affected ?? 0;
      });
      // 只有實際刪除（affected > 0）才記稽核；commit 之後才記
      if (affected) this.audit("trainingRecord.delete", principal, id);
      return true;
    } catch (error) {
      if (error instanceof HttpException) throw error;
      if (isLockBusy(error)) {
        throw new ServiceUnavailableException("系統忙碌，請稍後再試");
      }
      this.logDbError("刪除 TrainingRecord 時發生錯誤:", error);
      return false;
    }
  }

  async createOpeningCourse(body: OpeningCourseDto): Promise<boolean> {
    try {
      // 驗證教練是否存在
      const coach = await this.coachRepository.findOneBy({ id: body.coach });
      if (!coach) {
        return false;
      }

      // 檢查同一個教練、同日期、同時間是否已存在
      const existingCourse = await this.openingCourseRepository.findOne({
        where: {
          coach: { id: body.coach },
          dayOfWeek: body.dayOfWeek,
          start: body.start,
          end: body.end,
        },
      });

      if (existingCourse) {
        return false;
      }

      const openingCourse = this.openingCourseRepository.create({
        name: body.name,
        dayOfWeek: body.dayOfWeek,
        start: body.start,
        end: body.end,
        note: body.note,
        coach: coach,
      });
      await this.openingCourseRepository.save(openingCourse);
      return true;
    } catch (error) {
      this.logDbError("建立 OpeningCourse 時發生錯誤:", error);
      return false;
    }
  }

  /** D19：只回未刪除的開課，欄位為 OpeningCourseRef + note */
  async getOpeningCourse(): Promise<OpeningCourseView[]> {
    try {
      const courses = await this.openingCourseRepository
        .createQueryBuilder("openingCourse")
        .leftJoinAndSelect("openingCourse.coach", "coach")
        .orderBy("openingCourse.id", "ASC")
        .getMany();
      return courses.map(toOpeningCourseView);
    } catch (error) {
      this.logDbError("查詢 OpeningCourse 時發生錯誤:", error);
      return [];
    }
  }

  async updateOpeningCourse(
    id: number,
    body: OpeningCourseDto,
  ): Promise<boolean> {
    try {
      // 驗證 OpeningCourse 是否存在
      const openingCourse = await this.openingCourseRepository.findOneBy({
        id,
      });
      if (!openingCourse) {
        return false;
      }

      // 驗證教練是否存在
      const coach = await this.coachRepository.findOneBy({ id: body.coach });
      if (!coach) {
        return false;
      }

      await this.openingCourseRepository.update(id, {
        name: body.name,
        dayOfWeek: body.dayOfWeek,
        start: body.start,
        end: body.end,
        note: body.note,
        coach: coach,
      });
      return true;
    } catch (error) {
      this.logDbError("更新 OpeningCourse 時發生錯誤:", error);
      return false;
    }
  }

  async getMonthlySummary(): Promise<
    {
      coachName: string;
      traineeName: string;
      planType: string;
      month: string;
      quota: number;
      checkinCount: number;
      checkinDates: string;
      notes: string[];
    }[]
  > {
    try {
      // createdDate 以 UTC 儲存，先轉成台北時區再格式化/分組/篩選，避免跨日邊界歸錯月份
      // 別名必須加雙引號：TypeORM 產生的 JOIN 別名為 "trainingRecord"（大小寫敏感），
      // 未加引號會被 PostgreSQL 折疊成小寫而找不到對應表
      const localCreated = `("trainingRecord"."createdDate" AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Taipei')`;
      const lastMonth = `DATE_TRUNC('month', (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Taipei') - INTERVAL '1 month')`;
      // 查詢個人教練計畫的上月簽到摘要，含簽到日期
      const results = await this.trainingPlanRepository
        .createQueryBuilder("trainingPlan")
        .innerJoin("trainingPlan.coach", "coach")
        .innerJoin("trainingPlan.trainee", "trainee")
        .innerJoin("trainingPlan.trainingRecord", "trainingRecord")
        .where(`DATE_TRUNC('month', ${localCreated}) = ${lastMonth}`)
        .andWhere("trainingPlan.planType IN (:...planTypes)", {
          planTypes: [
            PlanType.PrivateTraining,
            PlanType.FlexPrivate,
            PlanType.SemiPrivate,
          ],
        })
        .select("coach.name", "coachName")
        .addSelect("trainee.name", "traineeName")
        .addSelect("trainingPlan.planType", "planType")
        .addSelect(
          `TO_CHAR(DATE_TRUNC('month', ${localCreated}), 'YYYY-MM')`,
          "month",
        )
        .addSelect("trainingPlan.quota", "quota")
        .addSelect("COUNT(trainingRecord.id)", "checkinCount")
        .addSelect(
          `STRING_AGG(TO_CHAR(${localCreated}, 'MM/DD'), CHR(10) ORDER BY ${localCreated})`,
          "checkinDates",
        )
        // 以 (計畫 id, 備註) 為單位彙總，join 簽到紀錄造成的重複列會被 DISTINCT 合併
        .addSelect(
          `JSONB_AGG(DISTINCT JSONB_BUILD_OBJECT('id', "trainingPlan"."id", 'note', "trainingPlan"."note")) FILTER (WHERE "trainingPlan"."note" <> '')`,
          "notes",
        )
        .groupBy("coach.name")
        .addGroupBy("coach.id")
        .addGroupBy("trainee.name")
        .addGroupBy("trainee.id")
        .addGroupBy("trainingPlan.planType")
        .addGroupBy(`DATE_TRUNC('month', ${localCreated})`)
        .addGroupBy("trainingPlan.quota")
        .orderBy("coach.name", "ASC")
        .addOrderBy("coach.id", "ASC")
        .addOrderBy("trainee.name", "ASC")
        .addOrderBy("trainee.id", "ASC")
        .getRawMany<MonthlySummaryRaw>();

      return results.map((result) => ({
        coachName: result.coachName,
        traineeName: result.traineeName,
        planType: result.planType,
        month: result.month,
        quota: Number(result.quota),
        checkinCount: Number(result.checkinCount),
        checkinDates: result.checkinDates || "",
        notes: [...(result.notes ?? [])]
          .sort((a, b) => a.id - b.id)
          .map((item) => item.note),
      }));
    } catch (error) {
      // 不吞掉錯誤，避免查詢失敗被誤判成「無上月資料」
      this.logDbError("查詢教練月度簽到摘要時發生錯誤:", error);
      throw error;
    }
  }

  /** 未指定 openingCourse 的簽到共用的課程代號，讓它們自成一頁而不是被丟掉 */
  private static readonly UNASSIGNED_COURSE_ID = 0;

  async getGroupFitnessMonthlySummary(): Promise<
    {
      courseId: number;
      courseName: string;
      courseTime: string;
      coachName: string;
      month: string;
      date: string;
      traineeName: string;
    }[]
  > {
    const DAY_OF_WEEK_LABEL: Record<string, string> = {
      Monday: "週一",
      Tuesday: "週二",
      Wednesday: "週三",
      Thursday: "週四",
      Friday: "週五",
      Saturday: "週六",
      Sunday: "週日",
    };

    try {
      // createdDate 以 UTC 儲存，先轉成台北時區再格式化/分組/篩選，避免跨日邊界歸錯月份
      // 別名必須加雙引號：TypeORM 產生的 JOIN 別名大小寫敏感，
      // 未加引號會被 PostgreSQL 折疊成小寫而找不到對應表
      const localCreated = `("trainingRecord"."createdDate" AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Taipei')`;
      const lastMonth = `DATE_TRUNC('month', (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Taipei') - INTERVAL '1 month')`;
      // openingCourse 一律用 leftJoin：簽到時漏選課程的紀錄照樣扣了學員額度，
      // 用 innerJoin 會讓它們從報表上無聲消失，改為歸入「未指定課程」讓人看得到並補資料
      const results = await this.trainingRecordRepository
        .createQueryBuilder("trainingRecord")
        .innerJoin("trainingRecord.trainingPlan", "trainingPlan")
        .innerJoin("trainingRecord.trainee", "trainee")
        .leftJoin("trainingRecord.openingCourse", "openingCourse")
        .leftJoin("openingCourse.coach", "coach")
        .leftJoin("trainingPlan.coach", "planCoach")
        .where(`DATE_TRUNC('month', ${localCreated}) = ${lastMonth}`)
        .andWhere("trainingPlan.planType = :planType", {
          planType: PlanType.GroupFitness,
        })
        .select("openingCourse.id", "courseId")
        .addSelect("openingCourse.name", "courseName")
        .addSelect("openingCourse.dayOfWeek", "dayOfWeek")
        .addSelect("openingCourse.start", "courseStart")
        .addSelect("openingCourse.end", "courseEnd")
        .addSelect("coach.name", "coachName")
        .addSelect("planCoach.name", "planCoachName")
        .addSelect(
          `TO_CHAR(DATE_TRUNC('month', ${localCreated}), 'YYYY-MM')`,
          "month",
        )
        .addSelect(`TO_CHAR(${localCreated}, 'MM/DD')`, "date")
        .addSelect("trainee.name", "traineeName")
        // 這個順序同時決定 PDF 的頁序與列序：
        // 先依週次、時段排出課表順序（課程頁的先後），同一堂課內部再依日期排（列的先後）。
        // 同名課程可能有多個時段，需再依 id 分開，否則後續會被當成同一堂課
        .orderBy(DAY_OF_WEEK_ORDER, "ASC")
        .addOrderBy("openingCourse.start", "ASC")
        .addOrderBy("openingCourse.id", "ASC")
        .addOrderBy(`TO_CHAR(${localCreated}, 'MM/DD')`, "ASC")
        .addOrderBy("trainee.name", "ASC")
        .getRawMany<GroupFitnessSummaryRaw>();

      const mapped = results.map((result) => ({
        courseId: Number(result.courseId ?? DataService.UNASSIGNED_COURSE_ID),
        courseName: result.courseName ?? "未指定課程",
        courseTime: result.courseId
          ? `${DAY_OF_WEEK_LABEL[result.dayOfWeek] || result.dayOfWeek} ${result.courseStart}-${result.courseEnd}`
          : "",
        // 沒有開課教練可循時，退而顯示計畫的負責教練，至少知道該找誰補資料
        coachName: result.coachName ?? result.planCoachName ?? "未指定",
        month: result.month,
        date: result.date,
        traineeName: result.traineeName,
      }));

      // 當月一個人都沒來的課程同樣要有一頁，否則報表看不出「有開課但沒人上」，
      // 只會整堂消失。用 date/traineeName 留空的佔位列表示，PdfService 會印成 0 人次
      const attendedCourseIds = new Set(
        mapped
          .filter((row) => row.courseId !== DataService.UNASSIGNED_COURSE_ID)
          .map((row) => row.courseId),
      );
      const idleCourses = await this.openingCourseRepository
        .createQueryBuilder("openingCourse")
        .leftJoin("openingCourse.coach", "coach")
        // 報表月之後才建立的課程不該回溯出現在當月報表
        .where(
          `("openingCourse"."createdDate" AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Taipei') < ${lastMonth} + INTERVAL '1 month'`,
        )
        .select("openingCourse.id", "courseId")
        .addSelect("openingCourse.name", "courseName")
        .addSelect("openingCourse.dayOfWeek", "dayOfWeek")
        .addSelect("openingCourse.start", "courseStart")
        .addSelect("openingCourse.end", "courseEnd")
        .addSelect("coach.name", "coachName")
        .addSelect(`TO_CHAR(${lastMonth}, 'YYYY-MM')`, "month")
        .orderBy(DAY_OF_WEEK_ORDER, "ASC")
        .addOrderBy("openingCourse.start", "ASC")
        .addOrderBy("openingCourse.id", "ASC")
        .getRawMany<GroupFitnessIdleCourseRaw>();

      const idleRows = idleCourses
        .filter((raw) => !attendedCourseIds.has(Number(raw.courseId)))
        .map((raw) => ({
          courseId: Number(raw.courseId),
          courseName: raw.courseName,
          courseTime: `${DAY_OF_WEEK_LABEL[raw.dayOfWeek] || raw.dayOfWeek} ${raw.courseStart}-${raw.courseEnd}`,
          coachName: raw.coachName ?? "未指定",
          month: raw.month,
          date: "",
          traineeName: "",
        }));

      // idleCourses 查的是全部課程且已依週次、時段排序，索引即課表順序
      const scheduleOrder = new Map<number, number>(
        idleCourses.map((raw, index) => [Number(raw.courseId), index]),
      );

      // 有人上的課與沒人上的課要一起依課表排，不能把後者整批接在末尾，
      // 否則週二的空堂會排到週六後面。sort 是穩定的，同一堂課內部維持 SQL 的日期順序
      const scheduled = [
        ...mapped.filter(
          (row) => row.courseId !== DataService.UNASSIGNED_COURSE_ID,
        ),
        ...idleRows,
      ].sort(
        (a, b) =>
          (scheduleOrder.get(a.courseId) ?? Number.MAX_SAFE_INTEGER) -
          (scheduleOrder.get(b.courseId) ?? Number.MAX_SAFE_INTEGER),
      );

      // 「未指定課程」沒有時段可排，殿後
      return [
        ...scheduled,
        ...mapped.filter(
          (row) => row.courseId === DataService.UNASSIGNED_COURSE_ID,
        ),
      ];
    } catch (error) {
      this.logDbError("查詢團體課程月度摘要時發生錯誤:", error);
      return [];
    }
  }

  async getPrivateTrainingYearlySummary(): Promise<
    {
      coachName: string;
      year: string;
      totalAttendees: number;
      totalSessions: number;
    }[]
  > {
    try {
      // createdDate 以 UTC 儲存，先轉成台北時區再分組/篩選
      // 軟刪除必須自己排除：raw SQL 不像 QueryBuilder 會自動補上 deletedDate IS NULL，
      // 少了這兩行，年度總結頁會比同一份報表的月份明細多算已刪除的簽到
      const results = await this.trainingPlanRepository.query(`
        SELECT
          coach.name AS "coachName",
          TO_CHAR(DATE_TRUNC('year', trainingRecord."createdDate" AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Taipei'), 'YYYY') AS "year",
          COUNT(DISTINCT trainingPlan.trainee)::int AS "totalAttendees",
          COUNT(trainingRecord.id)::int AS "totalSessions"
        FROM "TrainingPlan" trainingPlan
        INNER JOIN "Coach" coach ON coach.id = trainingPlan.coach
        INNER JOIN "TrainingRecord" trainingRecord ON trainingRecord."trainingPlan" = trainingPlan.id
        WHERE (trainingRecord."createdDate" AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Taipei') >= DATE_TRUNC('year', (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Taipei') - INTERVAL '1 month')
          AND (trainingRecord."createdDate" AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Taipei') < DATE_TRUNC('month', (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Taipei'))
          AND trainingPlan."planType" IN ('PrivateTraining', 'FlexPrivate', 'SemiPrivate')
          AND trainingRecord."deletedDate" IS NULL
          AND trainingPlan."deletedDate" IS NULL
        GROUP BY coach.name, DATE_TRUNC('year', trainingRecord."createdDate" AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Taipei')
        ORDER BY coach.name ASC
      `);

      return results.map((r) => ({
        coachName: r.coachName,
        year: r.year,
        totalAttendees: Number(r.totalAttendees),
        totalSessions: Number(r.totalSessions),
      }));
    } catch (error) {
      this.logDbError("查詢個人計畫年度總結時發生錯誤:", error);
      return [];
    }
  }

  async getCoachYearlySummary(
    coachId: number,
    principal: Principal,
  ): Promise<{
    privateTraining: {
      year: string;
      totalAttendees: number;
      totalSessions: number;
    }[];
    groupFitness: {
      year: string;
      totalAttendees: number;
      totalSessions: number;
    }[];
  }> {
    this.access.assertCanAccessCoach(principal, coachId);
    try {
      const [privateTraining, groupFitness] = await Promise.all([
        this.trainingPlanRepository.query(
          `
          SELECT
            TO_CHAR(DATE_TRUNC('year', trainingRecord."createdDate" AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Taipei'), 'YYYY') AS "year",
            COUNT(DISTINCT trainingPlan.trainee)::int AS "totalAttendees",
            COUNT(trainingRecord.id)::int AS "totalSessions"
          FROM "TrainingPlan" trainingPlan
          INNER JOIN "TrainingRecord" trainingRecord ON trainingRecord."trainingPlan" = trainingPlan.id
          WHERE trainingPlan.coach = $1
            AND trainingPlan."planType" IN ('PrivateTraining', 'FlexPrivate', 'SemiPrivate')
            AND trainingRecord."deletedDate" IS NULL
            AND trainingPlan."deletedDate" IS NULL
          GROUP BY DATE_TRUNC('year', trainingRecord."createdDate" AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Taipei')
          ORDER BY "year" DESC
          `,
          [coachId],
        ),
        this.trainingRecordRepository.query(
          `
          SELECT
            TO_CHAR(DATE_TRUNC('year', trainingRecord."createdDate" AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Taipei'), 'YYYY') AS "year",
            COUNT(DISTINCT trainingRecord.trainee)::int AS "totalAttendees",
            COUNT(DISTINCT DATE_TRUNC('day', trainingRecord."createdDate" AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Taipei') || '-' || trainingRecord."openingCourse")::int AS "totalSessions"
          FROM "TrainingRecord" trainingRecord
          INNER JOIN "TrainingPlan" trainingPlan ON trainingPlan.id = trainingRecord."trainingPlan"
          INNER JOIN "OpeningCourse" openingCourse ON openingCourse.id = trainingRecord."openingCourse"
          WHERE openingCourse.coach = $1
            AND trainingPlan."planType" = 'GroupFitness'
            AND trainingRecord."deletedDate" IS NULL
            AND trainingPlan."deletedDate" IS NULL
            AND openingCourse."deletedDate" IS NULL
          GROUP BY DATE_TRUNC('year', trainingRecord."createdDate" AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Taipei')
          ORDER BY "year" DESC
          `,
          [coachId],
        ),
      ]);

      return {
        privateTraining: privateTraining.map((r) => ({
          year: r.year,
          totalAttendees: Number(r.totalAttendees),
          totalSessions: Number(r.totalSessions),
        })),
        groupFitness: groupFitness.map((r) => ({
          year: r.year,
          totalAttendees: Number(r.totalAttendees),
          totalSessions: Number(r.totalSessions),
        })),
      };
    } catch (error) {
      this.logDbError("查詢教練年度總結時發生錯誤:", error);
      return { privateTraining: [], groupFitness: [] };
    }
  }

  async getGroupFitnessYearlySummary(): Promise<
    {
      coachName: string;
      year: string;
      totalAttendees: number;
      totalSessions: number;
    }[]
  > {
    try {
      // createdDate 以 UTC 儲存，先轉成台北時區再分組/篩選
      // 軟刪除必須自己排除：raw SQL 不像 QueryBuilder 會自動補上 deletedDate IS NULL，
      // 少了這兩行，年度總結頁會比同一份報表的月份明細多算已刪除的簽到
      const results = await this.trainingRecordRepository.query(`
        SELECT
          coach.name AS "coachName",
          TO_CHAR(DATE_TRUNC('year', trainingRecord."createdDate" AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Taipei'), 'YYYY') AS "year",
          COUNT(DISTINCT trainingRecord.trainee)::int AS "totalAttendees",
          COUNT(DISTINCT DATE_TRUNC('day', trainingRecord."createdDate" AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Taipei') || '-' || trainingRecord."openingCourse")::int AS "totalSessions"
        FROM "TrainingRecord" trainingRecord
        INNER JOIN "TrainingPlan" trainingPlan ON trainingPlan.id = trainingRecord."trainingPlan"
        INNER JOIN "OpeningCourse" openingCourse ON openingCourse.id = trainingRecord."openingCourse"
        INNER JOIN "Coach" coach ON coach.id = openingCourse.coach
        WHERE (trainingRecord."createdDate" AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Taipei') >= DATE_TRUNC('year', (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Taipei') - INTERVAL '1 month')
          AND (trainingRecord."createdDate" AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Taipei') < DATE_TRUNC('month', (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Taipei'))
          AND trainingPlan."planType" = 'GroupFitness'
          AND trainingRecord."deletedDate" IS NULL
          AND trainingPlan."deletedDate" IS NULL
        GROUP BY coach.name, DATE_TRUNC('year', trainingRecord."createdDate" AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Taipei')
        ORDER BY coach.name ASC
      `);

      return results.map((r) => ({
        coachName: r.coachName,
        year: r.year,
        totalAttendees: Number(r.totalAttendees),
        totalSessions: Number(r.totalSessions),
      }));
    } catch (error) {
      this.logDbError("查詢團體課程年度總結時發生錯誤:", error);
      return [];
    }
  }

  /**
   * 上傳報表：使用隨機後綴的檔名（網址不可預測），上傳成功後清除同月份、同名稱的舊版本。
   * 清除失敗只記 log，不影響結果。
   */
  private async uploadReport(
    month: string,
    name: string,
    pdf: Buffer,
  ): Promise<string> {
    const base = `${month}_${name}`;

    // 先收集既有版本，再上傳：只刪除這個集合，避免同時重新產生時互刪對方剛上傳的檔案
    let existing: string[] = [];
    let collected = true;
    try {
      existing = await this.collectReportVersions(base);
    } catch {
      collected = false;
      // 不輸出原始錯誤物件
      this.logger.warn("report:cleanup failed");
    }

    const { url } = await put(`${base}.pdf`, pdf, {
      access: "public",
      addRandomSuffix: true,
      cacheControlMaxAge: 60, // 縮短快取，避免重新產生後仍下載到舊報表
    });

    if (collected && existing.length > 0) {
      try {
        // 新檔案不可能在 existing 內，但仍保險排除
        const stale = existing.filter((u) => u !== url);
        if (stale.length > 0) await del(stale);
      } catch {
        this.logger.warn("report:cleanup failed");
      }
    }
    return url;
  }

  /** 列出 `<base>` 的所有既有版本網址；分頁有上限，cursor 重複或為空時停止 */
  private async collectReportVersions(base: string): Promise<string[]> {
    const urls: string[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < BLOB_LIST_MAX_PAGES; page++) {
      const result = await list({ prefix: base, cursor });
      for (const blob of result.blobs) {
        if (this.isReportVersionOf(base, blob.pathname)) urls.push(blob.url);
      }
      if (!result.hasMore || !result.cursor || seen.has(result.cursor)) break;
      seen.add(result.cursor);
      cursor = result.cursor;
    }
    return urls;
  }

  /** `<base>.pdf` 或 `<base>-<隨機後綴>.pdf`（只比對同一個名稱，不誤刪其他檔案） */
  private isReportVersionOf(base: string, pathname: string): boolean {
    if (pathname === `${base}.pdf`) return true;
    return (
      pathname.startsWith(`${base}-`) &&
      pathname.endsWith(".pdf") &&
      /^[A-Za-z0-9]+$/.test(pathname.slice(base.length + 1, -".pdf".length))
    );
  }

  /**
   * 上月自由教練場租的原始明細（只含未軟刪除的場租；教練已軟刪除也列入，並標示）。
   * 月份以 startAt 歸屬（台北時間）。查詢失敗時拋出。
   */
  async getVenueRentalMonthlySummary(): Promise<VenueRentalRow[]> {
    try {
      const now = new Date();
      // 台北時間的上個月，換算成 UTC 的半開區間 [from, to)，讓 IDX_VenueRental_startAt 可以使用
      const lastMonthLabel = dayjs(now)
        .tz(BUSINESS_TZ)
        .subtract(1, "month")
        .format("YYYY-MM");
      const range = monthRange(lastMonthLabel);
      const localStart = `("venueRental"."startAt" AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Taipei')`;
      const raws = await this.venueRentalRepository
        .createQueryBuilder("venueRental")
        // join FreelanceCoach 時不過濾 deletedDate；場租本身的軟刪除另外明確排除
        .withDeleted()
        .innerJoin("venueRental.freelanceCoach", "coach")
        .where(
          `"venueRental"."startAt" >= :from AND "venueRental"."startAt" < :to`,
          { from: range.from, to: range.to },
        )
        .andWhere(`"venueRental"."deletedDate" IS NULL`)
        .select("coach.id", "coachId")
        .addSelect("coach.name", "coachName")
        .addSelect(`"coach"."deletedDate" IS NOT NULL`, "coachDeleted")
        .addSelect("venueRental.startAt", "startAt")
        .addSelect("venueRental.endAt", "endAt")
        .addSelect(
          `(EXTRACT(EPOCH FROM ("venueRental"."endAt" - "venueRental"."startAt")) / 60)::int`,
          "minutes",
        )
        .addSelect("venueRental.status", "status")
        .addSelect(`(${NO_SHOW_SQL})`, "isNoShow")
        .addSelect("venueRental.checkedInAt", "checkedInAt")
        .addSelect(
          `TO_CHAR(DATE_TRUNC('month', ${localStart}), 'YYYY-MM')`,
          "month",
        )
        .setParameter("now", now)
        .orderBy("coach.name", "ASC")
        .addOrderBy("coach.id", "ASC")
        .addOrderBy("venueRental.startAt", "ASC")
        .getRawMany<VenueRentalRow>();

      return raws.map((raw) => ({
        ...raw,
        // 統一成 Date（不同驅動 / mock 可能回傳字串）
        startAt: new Date(raw.startAt),
        endAt: new Date(raw.endAt),
        checkedInAt: raw.checkedInAt ? new Date(raw.checkedInAt) : null,
        coachId: Number(raw.coachId),
        minutes: Number(raw.minutes),
        coachDeleted: Boolean(raw.coachDeleted),
        isNoShow: Boolean(raw.isNoShow),
      }));
    } catch (error) {
      // 不吞掉錯誤，避免查詢失敗被誤判成「無上月資料」
      this.logger.error(
        `report:venueRental query failed ${JSON.stringify(dbErrorInfo(error))}`,
      );
      throw error;
    }
  }

  /**
   * 產生並上傳上月的三份報表。三份報表互相隔離（Promise.allSettled）：
   * - 全部成功且都沒有資料 → null
   * - 全部失敗 → 拋出
   * - 部分失敗 → 回傳成功的部分，失敗的名稱放在 failed（不得回傳 null）
   */
  async generateMonthlySummaryPdfs(): Promise<{
    month: string;
    uploads: { label: string; url: string }[];
    failed: string[];
  } | null> {
    const privateLabel = "個人計畫簽到統計";
    const groupLabel = "團體課程簽到統計";
    const venueLabel = "自由教練場租統計";

    const reports: {
      label: string;
      run: () => Promise<{ month: string; url: string } | null>;
    }[] = [
      {
        label: privateLabel,
        run: async () => {
          const [rows, yearly] = await Promise.all([
            this.getMonthlySummary(),
            this.getPrivateTrainingYearlySummary(),
          ]);
          if (rows.length === 0) return null;
          const month = rows[0].month;
          const pdf = await this.pdfService.generateMonthlySummaryPdf(
            month,
            rows,
            yearly,
          );
          return {
            month,
            url: await this.uploadReport(month, privateLabel, pdf),
          };
        },
      },
      {
        label: groupLabel,
        run: async () => {
          const [rows, yearly] = await Promise.all([
            this.getGroupFitnessMonthlySummary(),
            this.getGroupFitnessYearlySummary(),
          ]);
          if (rows.length === 0) return null;
          const month = rows[0].month;
          const pdf = await this.pdfService.generateGroupFitnessSummaryPdf(
            month,
            rows,
            yearly,
          );
          return {
            month,
            url: await this.uploadReport(month, groupLabel, pdf),
          };
        },
      },
      {
        label: venueLabel,
        run: async () => {
          const rows = await this.getVenueRentalMonthlySummary();
          // 報表只列已簽到的場租：沒有任何已簽到時不產生
          if (!rows.some((r) => r.status === VenueRentalStatus.CheckedIn)) {
            return null;
          }
          const month = rows[0].month;
          const pdf = await this.pdfService.generateVenueRentalSummaryPdf(
            month,
            rows,
          );
          return {
            month,
            url: await this.uploadReport(month, venueLabel, pdf),
          };
        },
      },
    ];

    const settled = await Promise.allSettled(reports.map((r) => r.run()));

    const uploads: { label: string; url: string }[] = [];
    const failed: string[] = [];
    let month: string | null = null;
    let firstReason: unknown;
    settled.forEach((result, index) => {
      const { label } = reports[index];
      if (result.status === "rejected") {
        failed.push(label);
        firstReason ??= result.reason;
        // 只記分類代碼，不輸出原始錯誤物件
        this.logger.error(
          `report:${label} failed ${JSON.stringify(dbErrorInfo(result.reason))}`,
        );
      } else if (result.value) {
        month ??= result.value.month;
        uploads.push({ label, url: result.value.url });
      }
    });

    if (failed.length === reports.length) throw firstReason;
    if (failed.length === 0 && uploads.length === 0) return null;

    // 沒有任何成功的報表可以決定月份時，退回台北時間的上個月
    month ??= dayjs().tz(BUSINESS_TZ).subtract(1, "month").format("YYYY-MM");
    return { month, uploads, failed };
  }

  async deleteOpeningCourse(
    id: number,
    principal: Principal,
  ): Promise<boolean> {
    try {
      const result = await this.openingCourseRepository.softDelete({
        id,
        deletedDate: IsNull(),
      });
      // 只有實際刪除（affected > 0）才記稽核
      if (result?.affected) this.audit("openingCourse.delete", principal, id);
      return true;
    } catch (error) {
      this.logDbError("刪除 OpeningCourse 時發生錯誤:", error);
      return false;
    }
  }
}
