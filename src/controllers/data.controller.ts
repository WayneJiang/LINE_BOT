import {
  Body,
  Controller,
  Delete,
  Get,
  Logger,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
} from "@nestjs/common";
import { Response } from "express";
import { IdDto } from "../dto/id.dto";
import { UpdateTraineeDto } from "../dto/trainee.dto";
import { DataService } from "../services/data.service";
import { TrainingPlanDto } from "../dto/training-plan.dto";
import {
  CreateTrainingRecordDto,
  GetTrainingRecordDto,
  UpdateTrainingRecordDto,
} from "../dto/training-record.dto";
import { OpeningCourseDto } from "../dto/opening-sourse.dto";
import { CoachDto } from "../dto/coach.dto";
import { PdfService } from "../services/pdf.service";
import { LineService } from "../services/line.service";
import { AdminRequest } from "../guards/admin.guard";
import { AuthPolicy } from "../auth/auth-policy.decorator";
import { CurrentPrincipal } from "../auth/current-principal.decorator";
import type { Principal } from "../auth/principal";
import type {
  CoachListItemView,
  CoachView,
  OpeningCourseView,
  RecordView,
  TraineeView,
} from "../utils/response-view";
import { dbErrorInfo } from "../utils/db-error";
import { monthlySummaryBubble } from "../utils/training-flex";

const REPORT_ERROR_MESSAGE = "伺服器發生錯誤，請稍後再試";

@Controller()
export class DataController {
  private readonly logger = new Logger(DataController.name);

  constructor(
    private readonly dataService: DataService,
    private readonly pdfService: PdfService,
    private readonly lineService: LineService,
  ) {}

  @Get()
  @AuthPolicy.public()
  healthCheck(): { status: number; message: string } {
    console.log();

    return {
      status: 200,
      message: "Server alive",
    };
  }

  // D3：教練只能取自己
  @Get("coach/info/:id")
  @AuthPolicy.user("coach", "founder")
  async getCoachInfo(
    @Param() param: IdDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<CoachView | null> {
    return this.dataService.getByCoachId(param.id, principal);
  }

  // D4：學員本人、範圍內的教練、Founder
  @Get("trainee/info/:id")
  @AuthPolicy.user("trainee", "coach", "founder")
  async getTraineeInfo(
    @Param() param: IdDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<TraineeView | null> {
    return this.dataService.getByTraineeId(param.id, principal);
  }

  @Post("coach")
  @AuthPolicy.admin()
  async createCoach(@Body() body: CoachDto): Promise<boolean> {
    return this.dataService.createCoach(body);
  }

  // 只限 Founder；沒有 token → 401。綁定 LINE 帳號只能走邀請流程（POST /coach/bind）
  @Patch("coach/:id")
  @AuthPolicy.admin()
  async updateCoach(
    @Param() param: IdDto,
    @Body() body: CoachDto,
    @Req() req: AdminRequest,
  ): Promise<boolean> {
    return this.dataService.updateCoach(param.id, body, req.admin.coachId);
  }

  // D7
  @Get("coach/:id/yearlySummary")
  @AuthPolicy.user("coach", "founder")
  async getCoachYearlySummary(
    @Param() param: IdDto,
    @CurrentPrincipal() principal: Principal,
  ) {
    return this.dataService.getCoachYearlySummary(param.id, principal);
  }

  // D8：一般教練只回範圍內的學員（後端過濾）
  @Get("trainees")
  @AuthPolicy.user("coach", "founder")
  async getTrainees(
    @CurrentPrincipal() principal: Principal,
  ): Promise<TraineeView[]> {
    return this.dataService.getTrainees(principal);
  }

  // D9：精簡欄位 { id, name, coachType, bound }，不含 socialId
  @Get("coaches")
  @AuthPolicy.user("coach", "founder")
  async getCoaches(): Promise<CoachListItemView[]> {
    return this.dataService.getCoaches();
  }

  // D11
  @Patch("trainee/info/:id")
  @AuthPolicy.user("trainee", "coach", "founder")
  async updateTrainee(
    @Param() param: IdDto,
    @Body() body: UpdateTraineeDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<boolean> {
    return this.dataService.updateTrainee(param.id, body, principal);
  }

  // D12
  @Post("trainingPlan")
  @AuthPolicy.user("founder")
  async createTrainingPlan(
    @Body() body: TrainingPlanDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<boolean> {
    return this.dataService.createTrainingPlan(body, principal);
  }

  // D13
  @Patch("trainingPlan/:id")
  @AuthPolicy.user("founder")
  async updateTrainingPlan(
    @Param() param: IdDto,
    @Body() body: TrainingPlanDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<boolean> {
    return this.dataService.updateTrainingPlan(param.id, body, principal);
  }

  // D14
  @Get("trainingRecord")
  @AuthPolicy.user("trainee", "coach", "founder")
  async getTrainingRecord(
    @Query() param: GetTrainingRecordDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<{
    data: RecordView[];
    totalPages: number;
    currentPage: number;
  }> {
    return this.dataService.getTrainingRecords(param, principal);
  }

  // D15
  @Post("trainingRecord")
  @AuthPolicy.user("founder")
  async createTrainingRecord(
    @Body() body: CreateTrainingRecordDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<boolean> {
    return this.dataService.createTrainingRecord(body, principal);
  }

  // D16
  @Patch("trainingRecord/:id")
  @AuthPolicy.user("founder")
  async updateTrainingRecord(
    @Param() param: IdDto,
    @Body() body: UpdateTrainingRecordDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<boolean> {
    return this.dataService.updateTrainingRecord(param.id, body, principal);
  }

  // D17
  @Delete("trainingRecord/:id")
  @AuthPolicy.user("founder")
  async deleteTrainingRecord(
    @Param() param: IdDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<boolean> {
    return this.dataService.deleteTrainingRecord(param.id, principal);
  }

  // D18
  @Post("openingCourse")
  @AuthPolicy.user("founder")
  async createOpeningCourse(@Body() body: OpeningCourseDto): Promise<boolean> {
    return this.dataService.createOpeningCourse(body);
  }

  // D19
  @Get("openingCourses")
  @AuthPolicy.user("coach", "founder")
  async getOpeningCourses(): Promise<OpeningCourseView[]> {
    return this.dataService.getOpeningCourse();
  }

  // D20
  @Patch("openingCourse/:id")
  @AuthPolicy.user("founder")
  async updateOpeningCourse(
    @Param() param: IdDto,
    @Body() body: OpeningCourseDto,
  ): Promise<boolean> {
    return this.dataService.updateOpeningCourse(param.id, body);
  }

  @Get("monthlySummary/privateTraining")
  @AuthPolicy.admin()
  async getPrivateTrainingSummary(@Res() response: Response): Promise<void> {
    try {
      const rows = await this.dataService.getMonthlySummary();

      if (rows.length === 0) {
        response.json({ status: "ok", message: "無上月個人教練資料" });
        return;
      }

      const month = rows[0].month;
      const yearlyRows =
        await this.dataService.getPrivateTrainingYearlySummary();

      const pdfBuffer = await this.pdfService.generateMonthlySummaryPdf(
        month,
        rows,
        yearlyRows,
      );

      response.set({
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="${month}_privateTraining.pdf"; filename*=UTF-8''${encodeURIComponent(`${month}_個人計畫簽到統計.pdf`)}`,
        "Content-Length": pdfBuffer.length,
      });
      response.end(pdfBuffer);
    } catch (error: unknown) {
      this.logger.error(
        `report:privateTraining failed ${JSON.stringify(dbErrorInfo(error))}`,
      );
      response
        .status(500)
        .json({ status: "error", message: REPORT_ERROR_MESSAGE });
    }
  }

  // D22
  @Delete("openingCourse/:id")
  @AuthPolicy.user("founder")
  async deleteOpeningCourse(
    @Param() param: IdDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<boolean> {
    return this.dataService.deleteOpeningCourse(param.id, principal);
  }

  @Get("cron/monthlySummary")
  @AuthPolicy.cron()
  async cronMonthlySummary(@Res() response: Response): Promise<void> {
    const TARGET_SOCIAL_IDS = (
      process.env.MONTHLY_SUMMARY_TARGET_SOCIAL_ID || ""
    )
      .split(",")
      .filter(Boolean);

    try {
      const result = await this.dataService.generateMonthlySummaryPdfs();

      if (!result) {
        response.json({ status: "ok", message: "無上月簽到資料" });
        return;
      }

      const { month, uploads, failed } = result;
      const failedNote =
        failed?.length > 0 ? `（失敗：${failed.join("、")}）` : "";

      const failedText =
        failed?.length > 0
          ? `以下報表產生失敗，請稍後再試：${failed.join("、")}`
          : "";

      if (uploads.length === 0) {
        // 只有失敗的報表：沒有可以發送的內容，視為失敗（log 只含固定的報表名稱）
        this.logger.error(`report:cron failed ${JSON.stringify({ failed })}`);
        response.status(500).json({
          status: "error",
          message: `報表產生失敗，未發送${failedNote}`,
          failed,
        });
        return;
      }

      const flexContent = monthlySummaryBubble(
        month,
        uploads,
        failedText || undefined,
      );

      await Promise.all(
        TARGET_SOCIAL_IDS.map((id) =>
          this.lineService.pushFlexMessage(
            id,
            failedText
              ? `${month} 簽到統計（${failedText}）`
              : `${month} 簽到統計`,
            flexContent,
          ),
        ),
      );

      const labels = uploads.map((upload) => upload.label).join("、");
      console.log(`✅ 已發送 ${month} ${labels}`);
      response.json({
        status: "ok",
        message: `已發送 ${month} ${labels}${failedNote}`,
        ...(failed?.length > 0 ? { failed } : {}),
      });
    } catch (error: unknown) {
      this.logger.error(
        `report:cron failed ${JSON.stringify(dbErrorInfo(error))}`,
      );
      response
        .status(500)
        .json({ status: "error", message: REPORT_ERROR_MESSAGE });
    }
  }

  @Get("regenerateReport")
  @AuthPolicy.admin()
  async regenerateReport(@Res() response: Response): Promise<void> {
    try {
      const result = await this.dataService.generateMonthlySummaryPdfs();

      if (!result) {
        response.json({ status: "ok", message: "無上月簽到資料" });
        return;
      }

      const { month, uploads, failed } = result;
      if (uploads.length === 0 && failed?.length > 0) {
        // 沒有任何成功的報表：不得回報「已產生」
        this.logger.error(
          `report:regenerate failed ${JSON.stringify({ failed })}`,
        );
        response.status(500).json({
          status: "error",
          message: `報表產生失敗：${failed.join("、")}`,
          failed,
        });
        return;
      }
      const labels = uploads.map((upload) => upload.label).join("、");
      const failedNote =
        failed?.length > 0 ? `（失敗：${failed.join("、")}）` : "";
      response.json({
        status: "ok",
        message: `已產生 ${month} ${labels}${failedNote}`,
        uploads,
        ...(failed?.length > 0 ? { failed } : {}),
      });
    } catch (error: unknown) {
      this.logger.error(
        `report:regenerate failed ${JSON.stringify(dbErrorInfo(error))}`,
      );
      response
        .status(500)
        .json({ status: "error", message: REPORT_ERROR_MESSAGE });
    }
  }

  @Get("monthlySummary/groupFitness")
  @AuthPolicy.admin()
  async getGroupFitnessSummary(@Res() response: Response): Promise<void> {
    try {
      const rows = await this.dataService.getGroupFitnessMonthlySummary();

      if (rows.length === 0) {
        response.json({ status: "ok", message: "無上月團體課程資料" });
        return;
      }

      const month = rows[0].month;
      const yearlyRows = await this.dataService.getGroupFitnessYearlySummary();

      const pdfBuffer = await this.pdfService.generateGroupFitnessSummaryPdf(
        month,
        rows,
        yearlyRows,
      );

      response.set({
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="${month}_groupFitness_summary.pdf"; filename*=UTF-8''${encodeURIComponent(`${month}_團體課程簽到統計.pdf`)}`,
        "Content-Length": pdfBuffer.length,
      });
      response.end(pdfBuffer);
    } catch (error: unknown) {
      this.logger.error(
        `report:groupFitness failed ${JSON.stringify(dbErrorInfo(error))}`,
      );
      response
        .status(500)
        .json({ status: "error", message: REPORT_ERROR_MESSAGE });
    }
  }
}
