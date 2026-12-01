import { Injectable, Logger } from "@nestjs/common";
import { readMessagingAccessToken } from "../config/line-messaging.config";
import { readWebAppUrl } from "../config/web-app-url.config";
import { ConfigService } from "@nestjs/config";
import { messagingApi, webhook } from "@line/bot-sdk";
import { InjectRepository } from "@nestjs/typeorm";
import { Repository } from "typeorm";
import { TrainingRecord } from "src/entities/training-record.entity";
import { Trainee } from "src/entities/trainee.entity";
import { TrainingPlan } from "src/entities/training-plan.entity";
import { OpeningCourse } from "src/entities/opening-course.entity";
import dayjs from "dayjs";
import utc from "dayjs/plugin/utc";
import timezone from "dayjs/plugin/timezone";
import { DayOfWeek, PlanType } from "src/enums/enum-constant";
import { DataService } from "src/services/data.service";
import { toAltText } from "../utils/line-flex";
import { dbErrorInfo } from "../utils/db-error";
import { httpErrorInfo, isReplyTokenRejected } from "../utils/http-error";
import { ReportTimeoutError, withTimeout } from "../utils/with-timeout";
import {
  checkInDoneMessage,
  checkInFailedMessage,
  duplicateCheckInMessage,
  monthlySummaryBubble,
  noProfileMessage,
  noTrainingPlanMessage,
  notTodayCourseMessage,
  openPageMessage,
  trainingPlanBubble,
  trainingPlanMessages,
} from "../utils/training-flex";
import {
  MenuCommand,
  menuCommandOfPostback,
  menuCommandOfText,
} from "../utils/menu-postback";
import { COURSE_SORT_GROUP_SQL, HHMM_SQL_PATTERN } from "../utils/course-sort";

/** 訓練簽到每類計畫最多取 62 筆：最多顯示 5 則 × 12 張 = 60 張（含提示卡），多取到 62 才判斷得出是否超過 */
const CHECKIN_QUERY_LIMIT = 62;

/** 錯誤類型名稱只在符合此格式時才記錄（不記 message） */
const SAFE_ERROR_NAME = /^[A-Za-z]{1,40}$/;
const REPORT_FAILED_MESSAGE = {
  type: "text",
  text: "報表產生失敗，請稍後再試",
} as const;

/** 「產生報表」的硬性逾時（毫秒）；Vercel 函式的 maxDuration 必須大於此值 */
const MONTHLY_REPORT_TIMEOUT_MS = 120_000;

interface AvailablePlanRaw {
  id: number;
  planType: PlanType;
  coach: string | null;
  remainingQuota: number | string;
  openingCourseId?: number;
  start?: string;
  end?: string;
}

@Injectable()
export class LineService {
  private readonly logger = new Logger(LineService.name);
  private messagingApiClient: messagingApi.MessagingApiClient;
  /** 「產生報表」單飛鎖：只在同一個 instance 內有效（D8） */
  private monthlyReportInFlight = false;

  constructor(
    private configService: ConfigService,
    private dataService: DataService,
    @InjectRepository(Trainee)
    private traineeRepository: Repository<Trainee>,
    @InjectRepository(TrainingRecord)
    private trainingRecordRepository: Repository<TrainingRecord>,
    @InjectRepository(TrainingPlan)
    private trainingPlanRepository: Repository<TrainingPlan>,
    @InjectRepository(OpeningCourse)
    private openingCourseRepository: Repository<OpeningCourse>,
  ) {
    const clientConfig = {
      channelAccessToken: readMessagingAccessToken(this.configService),
    };

    this.messagingApiClient = new messagingApi.MessagingApiClient(clientConfig);
  }

  /**
   * 開啟前端頁面的連結：`${WEB_APP_URL}/?entry=line`（決策 Q10）。
   * 連結不含任何身分（socialId），前端依登入後的 session 導向；
   * 網址取自 readWebAppUrl（不合格時退回預設值，與啟動 log 一致）。
   */
  private webAppLink(): string {
    return `${readWebAppUrl(this.configService).url}/?entry=line`;
  }

  /**
   * 載入動畫：文字與 postback 兩條路徑共用。
   * 只是介面提示，失敗（429、5xx、400）只記 warn（不記 userId 與錯誤物件），不影響指令執行。
   */
  private async showLoading(source: webhook.Source | undefined): Promise<void> {
    try {
      await this.messagingApiClient.showLoadingAnimation({
        chatId: source?.userId || "",
        loadingSeconds: 10,
      });
    } catch {
      this.logger.warn("line:loading failed");
    }
  }

  /** 「訓練簽到」：列出可簽到的計畫（文字與 postback 共用） */
  private async replyCheckInPlans(
    replyToken: string,
    source: webhook.Source | undefined,
  ): Promise<void> {
    const contents: messagingApi.FlexBubble[] = [];

    const socialId = source?.userId;
    if (socialId) {
      const trainee = await this.traineeRepository.findOneBy({
        socialId: socialId,
      });

      if (trainee) {
        const privateTrainingPlans = await this.trainingPlanRepository
          .createQueryBuilder("trainingPlan")
          .leftJoinAndSelect("trainingPlan.coach", "coach")
          .leftJoin(
            "TrainingRecord",
            "trainingRecord",
            "trainingRecord.trainingPlan = trainingPlan.id",
          )
          .where("trainingPlan.trainee = :traineeId", {
            traineeId: trainee.id,
          })
          .andWhere("trainingPlan.planType IN (:...planTypes)", {
            planTypes: [
              PlanType.PrivateTraining,
              PlanType.FlexPrivate,
              PlanType.SemiPrivate,
            ],
          })
          .groupBy("trainingPlan.id, coach.name")
          .having("trainingPlan.quota - COUNT(DISTINCT trainingRecord.id) > 0")
          .select([
            'trainingPlan.id AS "id"',
            'trainingPlan.planType AS "planType"',
            'coach.name AS "coach"',
            'trainingPlan.quota - COUNT(DISTINCT trainingRecord.id) AS "remainingQuota"',
          ])
          // 結果是分組後的 raw 列，limit 不受一對多 join 展開影響
          .orderBy("trainingPlan.id", "DESC")
          .limit(CHECKIN_QUERY_LIMIT)
          .getRawMany<AvailablePlanRaw>();

        const dayOfWeekMap = [
          DayOfWeek.Sunday,
          DayOfWeek.Monday,
          DayOfWeek.Tuesday,
          DayOfWeek.Wednesday,
          DayOfWeek.Thursday,
          DayOfWeek.Friday,
          DayOfWeek.Saturday,
        ];
        // 伺服器跑在 UTC，要用台灣時間判斷星期，否則 00:00-08:00 會列出前一天的課
        const nowTaipei = dayjs().tz("Asia/Taipei");
        const today = dayOfWeekMap[nowTaipei.day()];

        const groupFitnessPlans = await this.trainingPlanRepository
          .createQueryBuilder("trainingPlan")
          .leftJoin("OpeningCourse", "openingCourse", "1=1")
          .leftJoin("Coach", "coach", "openingCourse.coach = coach.id")
          .leftJoin(
            "TrainingRecord",
            "trainingRecord",
            "trainingRecord.trainingPlan = trainingPlan.id",
          )
          .where("trainingPlan.trainee = :traineeId", {
            traineeId: trainee.id,
          })
          .andWhere("trainingPlan.planType = :planType", {
            planType: PlanType.GroupFitness,
          })
          .andWhere("openingCourse.dayOfWeek = :today", {
            today,
          })
          .groupBy(
            "trainingPlan.id, openingCourse.id, coach.name, openingCourse.start, openingCourse.end",
          )
          .having("trainingPlan.quota - COUNT(trainingRecord.id) > 0")
          .select([
            'trainingPlan.id AS "id"',
            'trainingPlan.planType AS "planType"',
            'coach.name AS "coach"',
            'trainingPlan.quota - COUNT(trainingRecord.id) AS "remainingQuota"',
            'openingCourse.id AS "openingCourseId"',
            'openingCourse.start AS "start"',
            'openingCourse.end AS "end"',
          ])
          // 確定性排序後才套用上限：未結束 → 已結束 → 異常，再依開課時間、課程 id、計畫 id
          .addSelect(COURSE_SORT_GROUP_SQL, "sortGroup")
          .setParameters({
            hhmmPattern: HHMM_SQL_PATTERN,
            nowHhmm: nowTaipei.format("HH:mm"),
          })
          .orderBy('"sortGroup"', "ASC")
          .addOrderBy("openingCourse.start", "ASC")
          .addOrderBy("openingCourse.id", "ASC")
          .addOrderBy("trainingPlan.id", "DESC")
          .limit(CHECKIN_QUERY_LIMIT)
          .getRawMany<AvailablePlanRaw>();

        // 任一類取滿上限，代表實際數量至少是取回的筆數
        const capped =
          privateTrainingPlans.length >= CHECKIN_QUERY_LIMIT ||
          groupFitnessPlans.length >= CHECKIN_QUERY_LIMIT;

        const allAvailablePlans = [
          ...privateTrainingPlans,
          ...groupFitnessPlans,
        ];

        allAvailablePlans.forEach((plan) => {
          contents.push(
            trainingPlanBubble({
              title:
                plan.planType === PlanType.GroupFitness
                  ? `${this.planTypeToText(plan.planType)} ${plan.start}~${plan.end}`
                  : this.planTypeToText(plan.planType),
              coach: plan.coach,
              remainingQuota: plan.remainingQuota,
              postbackData: `/debut/${plan.id}/${plan.openingCourseId || 0}`,
            }),
          );
        });

        if (contents.length > 0) {
          await this.messagingApiClient.replyMessage({
            replyToken: replyToken,
            messages: trainingPlanMessages(contents, capped),
          });
        } else {
          await this.messagingApiClient.replyMessage({
            replyToken: replyToken,
            messages: [noTrainingPlanMessage()],
          });
        }
      } else {
        const link = this.webAppLink();
        await this.messagingApiClient.replyMessage({
          replyToken: replyToken,
          messages: [noProfileMessage(link)],
        });
      }
    }
  }

  /**
   * 學員／管理者選單的四個指令；文字與 postback 共用。
   * 只有 report 在後端以 source 與 DB 檢查 Founder 權限；
   * profile 與 admin 只回同一個網頁入口連結，權限由網頁端登入與 API 授權控管。
   */
  private async runMenuCommand(
    command: MenuCommand,
    replyToken: string,
    source: webhook.Source | undefined,
  ): Promise<void> {
    switch (command) {
      case "checkin":
        await this.replyCheckInPlans(replyToken, source);
        break;
      case "profile": {
        const link = this.webAppLink();
        await this.messagingApiClient.replyMessage({
          replyToken: replyToken,
          messages: [openPageMessage("個人資訊", link)],
        });
        break;
      }
      case "admin": {
        const link = this.webAppLink();
        await this.messagingApiClient.replyMessage({
          replyToken: replyToken,
          messages: [openPageMessage("管理頁面", link)],
        });
        break;
      }
      case "report":
        await this.generateAndSendMonthlySummary(replyToken, source);
        break;
    }
  }

  async handleTextMessage(event: webhook.MessageEvent): Promise<void> {
    if (event.message.type != "text") {
      return;
    }

    // 非指令文字不顯示載入動畫、不查 DB、不回覆
    const command = menuCommandOfText(event.message.text);
    if (!command) {
      return;
    }

    dayjs.extend(utc);
    dayjs.extend(timezone);

    await this.showLoading(event.source);
    await this.runMenuCommand(command, event.replyToken, event.source);
  }

  /** RichMenu 的 postback（`menu:` 前綴）；未知 data 靜默忽略，不查 DB、不回覆 */
  async handleMenuPostback(event: webhook.PostbackEvent): Promise<void> {
    const command = menuCommandOfPostback(event.postback?.data);
    if (!command) {
      this.logger.warn("line:menu ignored-unknown");
      return;
    }

    dayjs.extend(utc);
    dayjs.extend(timezone);

    await this.showLoading(event.source);
    await this.runMenuCommand(command, event.replyToken, event.source);
  }

  async handlePostBack(event: webhook.PostbackEvent): Promise<void> {
    if (event.type != "postback") {
      return;
    }

    dayjs.extend(utc);
    dayjs.extend(timezone);

    console.log("Receive postback event");

    const replyToken = event.replyToken;

    const data = event.postback.data.split("/");

    // debut：第一次按簽到；otherDay：已確認要簽別天的課；again：已確認要重複簽到
    const action = data[1];
    const debut = action == "debut" || action == "otherDay";
    const planId = Number(data[2]);
    const openingCourseId = data[3] ? Number(data[3]) : 0;

    await this.messagingApiClient.showLoadingAnimation({
      chatId: event.source?.userId || "",
      loadingSeconds: 10,
    });

    const profile = await this.messagingApiClient.getProfile(
      event.source?.userId || "",
    );
    // 不輸出 LINE profile（含 userId 與顯示名稱）

    const trainee = await this.traineeRepository.findOneBy({
      socialId: profile.userId,
    });

    if (trainee) {
      const trainingPlan = await this.trainingPlanRepository.findOne({
        where: { id: Number(planId) },
        relations: ["coach", "trainee"],
      });

      if (trainingPlan) {
        // 取得 OpeningCourse（如果有的話）
        const openingCourse =
          openingCourseId > 0
            ? await this.openingCourseRepository.findOneBy({
                id: openingCourseId,
              })
            : null;

        const nowTaipei = dayjs().tz("Asia/Taipei");

        // 簽到按鈕帶著課程 id，舊訊息裡的按鈕隔天按下去仍然有效。
        // 允許補簽別天的課，但先提醒並讓學員確認，避免誤按舊訊息簽到錯的課
        const dayOfWeekLabel: Record<DayOfWeek, string> = {
          [DayOfWeek.Monday]: "週一",
          [DayOfWeek.Tuesday]: "週二",
          [DayOfWeek.Wednesday]: "週三",
          [DayOfWeek.Thursday]: "週四",
          [DayOfWeek.Friday]: "週五",
          [DayOfWeek.Saturday]: "週六",
          [DayOfWeek.Sunday]: "週日",
        };
        const dayOfWeekMap = [
          DayOfWeek.Sunday,
          DayOfWeek.Monday,
          DayOfWeek.Tuesday,
          DayOfWeek.Wednesday,
          DayOfWeek.Thursday,
          DayOfWeek.Friday,
          DayOfWeek.Saturday,
        ];
        if (
          action == "debut" &&
          openingCourse &&
          openingCourse.dayOfWeek !== dayOfWeekMap[nowTaipei.day()]
        ) {
          await this.messagingApiClient.replyMessage({
            replyToken: replyToken,
            messages: [
              notTodayCourseMessage(
                `${openingCourse.name} ${dayOfWeekLabel[openingCourse.dayOfWeek] || openingCourse.dayOfWeek} ${openingCourse.start}~${openingCourse.end}`,
                `/otherDay/${trainingPlan.id}/${openingCourseId}`,
              ),
            ],
          });
          return;
        }

        // 檢查當天（台灣時間）是否已經有這個 TrainingPlan 的 TrainingRecord
        // createdDate 以 UTC 儲存，要先轉成台灣時間再取日期
        const existingRecord = await this.trainingRecordRepository
          .createQueryBuilder("trainingRecord")
          .leftJoinAndSelect("trainingRecord.trainee", "trainee")
          .leftJoinAndSelect("trainingRecord.trainingPlan", "trainingPlan")
          .where("trainee.id = :traineeId", { traineeId: trainee.id })
          .andWhere("trainingPlan.id = :planId", { planId: trainingPlan.id })
          .andWhere(
            `("trainingRecord"."createdDate" AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Taipei')::date = :today`,
            { today: nowTaipei.format("YYYY-MM-DD") },
          )
          .getOne();

        if (existingRecord && debut) {
          await this.messagingApiClient.replyMessage({
            replyToken: replyToken,
            messages: [
              duplicateCheckInMessage(
                `/again/${trainingPlan.id}/${openingCourseId}`,
              ),
            ],
          });
          return;
        }

        await this.trainingRecordRepository.save(
          this.trainingRecordRepository.create({
            trainee: trainee,
            trainingPlan: trainingPlan,
            openingCourse: openingCourse,
          }),
        );

        // 計算已使用的 quota
        const usedQuota = await this.trainingRecordRepository.count({
          where: { trainingPlan: { id: trainingPlan.id } },
        });

        if (trainingPlan.quota - usedQuota === 1) {
          trainingPlan.end = dayjs().toDate();
          // 只更新變更的欄位，避免用載入時的舊值覆蓋同時被編輯的備註 / 額度
          await this.trainingPlanRepository.update(
            { id: trainingPlan.id },
            { end: trainingPlan.end },
          );
        } else {
          trainingPlan.start = dayjs().toDate();
          await this.trainingPlanRepository.update(
            { id: trainingPlan.id },
            { start: trainingPlan.start },
          );
        }

        await this.messagingApiClient.replyMessage({
          replyToken: replyToken,
          messages: [
            checkInDoneMessage(
              dayjs().tz("Asia/Taipei").format("YYYY/MM/DD HH:mm:ss"),
            ),
          ],
        });
      } else {
        await this.messagingApiClient.replyMessage({
          replyToken: replyToken,
          messages: [checkInFailedMessage("找不到可用的訓練計畫")],
        });
      }
    } else {
      await this.messagingApiClient.replyMessage({
        replyToken: replyToken,
        messages: [checkInFailedMessage("找不到你的資料")],
      });
    }
  }

  async pushFlexMessage(
    socialId: string,
    altText: string,
    flexContents: messagingApi.FlexContainer,
  ): Promise<void> {
    await this.messagingApiClient.pushMessage({
      to: socialId,
      messages: [
        {
          type: "flex",
          altText: toAltText(altText),
          contents: flexContents,
        },
      ],
    });
  }

  async generateAndSendMonthlySummary(
    replyToken: string,
    source: webhook.Source,
  ): Promise<void> {
    const LINE_USER_ID = /^U[0-9a-f]{32}$/;

    // 1. 只允許一對一聊天（群組 / 多人聊天室中的連結會被其他成員看到）
    if (source?.type !== "user") {
      await this.safeReply(replyToken, [
        { type: "text", text: "請於一對一聊天中使用此功能" },
      ]);
      return;
    }

    // 2. 先驗證 userId 格式（涵蓋 undefined、""、空白等），再查詢是否為有效的 Founder
    const socialId = source.userId;
    let isFounder: boolean;
    try {
      isFounder =
        typeof socialId === "string" && LINE_USER_ID.test(socialId)
          ? await this.dataService.isActiveFounder(socialId)
          : false;
    } catch (error) {
      // 查詢出錯：只記分類代碼（不含 userId），回固定的失敗訊息；尚未上鎖
      this.logger.warn(
        `report:line founder-check failed ${JSON.stringify({ stage: "authorize", ...dbErrorInfo(error) })}`,
      );
      await this.safeReply(replyToken, [REPORT_FAILED_MESSAGE]);
      return;
    }
    if (!isFounder || typeof socialId !== "string") {
      await this.safeReply(replyToken, [
        { type: "text", text: "此功能僅限管理者使用" },
      ]);
      return;
    }

    // 3. 單飛鎖（只在同一個 instance 內有效）。檢查與上鎖之間不可有 await；
    //    前面所有提早 return 的分支都在 try 之外，不會誤釋放其他請求持有的鎖
    if (this.monthlyReportInFlight) {
      await this.safeReply(replyToken, [
        { type: "text", text: "報表產生中，請稍候" },
      ]);
      return;
    }
    this.monthlyReportInFlight = true;
    try {
      let messages: messagingApi.Message[];
      try {
        messages = await this.buildMonthlySummaryMessages();
      } catch (error) {
        // 產生報表（含逾時）與組訊息出錯：只記安全 log，回固定的失敗訊息
        this.logReportFailure(error);
        messages = [REPORT_FAILED_MESSAGE];
      }
      await this.replyOrPush(replyToken, socialId, messages);
    } finally {
      this.monthlyReportInFlight = false;
    }
  }

  /** 產生報表並組成要回覆的訊息；任何錯誤（含逾時）由呼叫端處理 */
  private async buildMonthlySummaryMessages(): Promise<messagingApi.Message[]> {
    const result = await withTimeout(
      this.dataService.generateMonthlySummaryPdfs(),
      MONTHLY_REPORT_TIMEOUT_MS,
    );
    if (!result) return [{ type: "text", text: "無上月簽到資料" }];

    const { month, uploads, failed } = result;
    // 部分報表產生失敗時，在訊息中加註
    const failedText =
      failed?.length > 0
        ? `以下報表產生失敗，請稍後再試：${failed.join("、")}`
        : "";
    if (uploads.length === 0) {
      // 沒有任何成功的報表：不送空字串
      return [
        failedText ? { type: "text", text: failedText } : REPORT_FAILED_MESSAGE,
      ];
    }
    return [
      {
        type: "flex",
        altText: `${month} 簽到統計`,
        contents: monthlySummaryBubble(month, uploads),
      },
      ...(failedText ? [{ type: "text" as const, text: failedText }] : []),
    ];
  }

  /** log 只記分類代碼、HTTP 狀態與錯誤類型名稱；不輸出原始錯誤物件、message、網址或 ID */
  private logReportFailure(error: unknown): void {
    const name = (error as { name?: unknown } | null)?.name;
    this.logger.error(
      `report:line failed ${JSON.stringify({
        ...dbErrorInfo(error),
        ...httpErrorInfo(error),
        ...(typeof name === "string" && SAFE_ERROR_NAME.test(name)
          ? { errorName: name }
          : {}),
        ...(error instanceof ReportTimeoutError ? { timeout: true } : {}),
      })}`,
    );
  }

  /**
   * 用於「僅限一對一」「僅限管理者」「報表產生中」三種固定回覆（尚未確認身分，不可 push）。
   * 失敗只在內部記錄 HTTP 狀態，不向外拋出原始的 HTTPFetchError。
   */
  private async safeReply(
    replyToken: string,
    messages: messagingApi.Message[],
  ): Promise<void> {
    try {
      await this.messagingApiClient.replyMessage({ replyToken, messages });
    } catch (error) {
      this.logger.warn(
        `report:line safe-reply failed ${JSON.stringify(httpErrorInfo(error))}`,
      );
    }
  }

  /**
   * 只用於通過 Founder 驗證之後的回覆（D7，R3）：先 reply；只有 reply token 逾時或無效時才改用 push。
   * 偏離計畫 R3（較嚴格，已接受）：reply 與 push 之前都要重新確認仍是有效的 Founder，
   * 確認失敗或查詢出錯時不送出任何報表內容，只記 log（不含 userId）。
   * push 失敗也只記錄，不往外拋。userId 只來自已驗證的 source.userId，不寫進 log、錯誤訊息或回傳值。
   */
  private async replyOrPush(
    replyToken: string,
    userId: string,
    messages: messagingApi.Message[],
  ): Promise<void> {
    if (!(await this.stillFounder(userId, "reply"))) return;
    try {
      await this.messagingApiClient.replyMessage({ replyToken, messages });
      return;
    } catch (error) {
      if (!isReplyTokenRejected(error)) {
        this.logger.warn(
          `report:line reply failed ${JSON.stringify(httpErrorInfo(error))}`,
        );
        return;
      }
    }

    try {
      // 報表產生可能很久，push 前再確認一次
      if (!(await this.stillFounder(userId, "push"))) return;
      await this.messagingApiClient.pushMessage({ to: userId, messages });
    } catch (error) {
      this.logger.warn(
        `report:line push failed ${JSON.stringify({
          ...dbErrorInfo(error),
          ...httpErrorInfo(error),
        })}`,
      );
    }
  }

  /** 仍是有效的 Founder。不是或查詢出錯都回 false 並記 log（不含 userId） */
  private async stillFounder(
    userId: string,
    stage: "reply" | "push",
  ): Promise<boolean> {
    try {
      if (await this.dataService.isActiveFounder(userId)) return true;
      this.logger.warn(
        `report:line delivery skipped ${JSON.stringify({ stage })}`,
      );
    } catch (error) {
      this.logger.warn(
        `report:line founder-check failed ${JSON.stringify({ stage, ...dbErrorInfo(error) })}`,
      );
    }
    return false;
  }

  private planTypeToText(planType: PlanType): string {
    switch (planType) {
      case PlanType.PrivateTraining:
        return "個人教練";
      case PlanType.FlexPrivate:
        return "個人彈性";
      case PlanType.SemiPrivate:
        return "個人小班";
      case PlanType.GroupFitness:
        return "團體課程";
      default:
        return "未分類課程";
    }
  }
}
