import {
  Module,
  NestModule,
  MiddlewareConsumer,
  OnModuleInit,
  Logger,
} from "@nestjs/common";
import { APP_GUARD } from "@nestjs/core";
import { ConfigModule, ConfigService } from "@nestjs/config";
import { LineController } from "./controllers/line.controller";
import { LineService } from "./services/line.service";
import { AuthController } from "./controllers/auth.controller";
import { LineLoginService } from "./services/line-login.service";
import {
  MESSAGING_SECRET_LEGACY_NAME,
  MESSAGING_SECRET_NAME,
  readMessagingSecret,
} from "./config/line-messaging.config";
import { readLineLoginConfig } from "./services/line-login.config";
import { LineSignatureMiddleware } from "./middleware/line-signature.middleware";
import { TypeOrmModule } from "@nestjs/typeorm";
import { DataSource } from "typeorm";
import { DataController } from "./controllers/data.controller";
import { Trainee } from "./entities/trainee.entity";
import { TrainingPlan } from "./entities/training-plan.entity";
import { TrainingRecord } from "./entities/training-record.entity";
import { TrainingTimeSlot } from "./entities/training-time-slot.entity";
import { OpeningCourse } from "./entities/opening-course.entity";
import { DataService } from "./services/data.service";
import { PdfService } from "./services/pdf.service";
import { Coach } from "./entities/coach.entity";
import { FreelanceCoach } from "./entities/freelance-coach.entity";
import { VenueRental } from "./entities/venue-rental.entity";
import { ReportController } from "./controllers/report.controller";
import { FreelanceCoachController } from "./controllers/freelance-coach.controller";
import { FreelanceRentalController } from "./controllers/freelance-rental.controller";
import { CoachInviteController } from "./controllers/coach-invite.controller";
import { CoachInviteService } from "./services/coach-invite.service";
import { FreelanceCoachService } from "./services/freelance-coach.service";
import { FreelanceRichMenuService } from "./services/freelance-rich-menu.service";
import { FreelanceRentalLineService } from "./services/freelance-rental-line.service";
import { FreelanceRentalAdminService } from "./services/freelance-rental-admin.service";
import { AdminTokenService } from "./services/admin-token.service";
import { AdminGuard } from "./guards/admin.guard";
import { UserSessionGuard } from "./guards/user-session.guard";
import { UserSessionService } from "./services/user-session.service";
import { PrincipalService } from "./services/principal.service";
import { TraineeLineNameService } from "./services/trainee-line-name.service";
import { AccessPolicyService } from "./services/access-policy.service";
import { MeController } from "./controllers/me.controller";
import { readWebAppUrl } from "./config/web-app-url.config";
import { dbErrorInfo } from "./utils/db-error";
import {
  CRON_SECRET_MIN_BYTES,
  CRON_SECRET_NAME,
  CronGuard,
} from "./guards/cron.guard";

const UTC_TIMEZONES = ["UTC", "GMT", "Etc/UTC", "Etc/GMT"];

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      // .env.local（本機開發用，不進 git）優先於 .env
      envFilePath: [".env.local", ".env"],
    }),
    TypeOrmModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => ({
        type: "postgres",
        host: configService.get<string>("POSTGRES_HOST"),
        port: Number(configService.get<string>("POSTGRES_PORT") ?? 5432),
        username: configService.get<string>("POSTGRES_USER"),
        password: configService.get<string>("POSTGRES_PASSWORD"),
        database: configService.get<string>("POSTGRES_DATABASE"),
        autoLoadEntities: true,
        ssl: configService.get<string>("DB_SSL") !== "false",
        // SQL 與參數（可能含個資）不得寫進 log
        logging: false,
      }),
    }),
    TypeOrmModule.forFeature([
      Trainee,
      Coach,
      TrainingPlan,
      TrainingRecord,
      TrainingTimeSlot,
      OpeningCourse,
      FreelanceCoach,
      VenueRental,
    ]),
  ],
  controllers: [
    LineController,
    DataController,
    MeController,
    AuthController,
    ReportController,
    FreelanceCoachController,
    FreelanceRentalController,
    CoachInviteController,
  ],
  providers: [
    LineService,
    DataService,
    PdfService,
    LineLoginService,
    AdminTokenService,
    UserSessionService,
    PrincipalService,
    TraineeLineNameService,
    AccessPolicyService,
    AdminGuard,
    CronGuard,
    // 全域 guard：每個 handler 都必須有 AuthPolicy 標記，沒有標記一律 403
    { provide: APP_GUARD, useClass: UserSessionGuard },
    FreelanceRichMenuService,
    FreelanceCoachService,
    CoachInviteService,
    FreelanceRentalLineService,
    FreelanceRentalAdminService,
  ],
})
export class AppModule implements NestModule, OnModuleInit {
  constructor(
    private configService: ConfigService,
    private dataSource: DataSource,
    private adminTokenService: AdminTokenService,
    private userSessionService: UserSessionService,
  ) {}
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(LineSignatureMiddleware).forRoutes(LineController);
  }

  async onModuleInit() {
    // 只輸出問題類別（不含任何設定值），不中止啟動
    const startupLogger = new Logger(AppModule.name);
    if (!readMessagingSecret(this.configService)) {
      startupLogger.warn(
        `WARNING: ${MESSAGING_SECRET_NAME} missing (also checked ${MESSAGING_SECRET_LEGACY_NAME})`,
      );
    }
    const loginConfig = readLineLoginConfig(this.configService);
    if (!loginConfig.config) {
      startupLogger.warn(`WARNING: LINE Login config ${loginConfig.problem}`);
    }

    const adminSecretProblem = this.adminTokenService.secretProblem();
    if (adminSecretProblem) {
      startupLogger.warn(`WARNING: ADMIN_TOKEN_SECRET ${adminSecretProblem}`);
    }

    // 只輸出問題類別；不合格時需要 user token 的端點會回 500（fail closed）
    const userSecretProblem = this.userSessionService.secretProblem();
    if (userSecretProblem) {
      startupLogger.warn(`WARNING: user-session secret: ${userSecretProblem}`);
    }

    // WEB_APP_URL 不合格時 fail closed：退回寫死的正式網址
    const webAppUrl = readWebAppUrl(this.configService);
    if (webAppUrl.problem) {
      startupLogger.warn(
        `WARNING: WEB_APP_URL ${webAppUrl.problem}, using default`,
      );
    }

    // 只輸出問題類別，不輸出任何設定值
    const cronSecret = this.configService.get<string>(CRON_SECRET_NAME);
    if (typeof cronSecret !== "string" || cronSecret.length === 0) {
      startupLogger.warn(`WARNING: ${CRON_SECRET_NAME} missing`);
    } else if (
      cronSecret !== cronSecret.trim() ||
      Buffer.byteLength(cronSecret, "utf8") < CRON_SECRET_MIN_BYTES
    ) {
      startupLogger.warn(`WARNING: ${CRON_SECRET_NAME} invalid`);
    }

    // 時區前提：Node 程序與 DB session 都必須是 UTC（TIMESTAMP 以 UTC 存放）
    // offset 為 0 不代表是 UTC（例如冬季的 Europe/London），所以同時檢查時區名稱
    const nodeTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (
      new Date().getTimezoneOffset() !== 0 ||
      !UTC_TIMEZONES.includes(nodeTimeZone)
    ) {
      startupLogger.warn(
        "WARNING: Node timezone is not UTC (start with TZ=UTC; do not set TZ on Vercel)",
      );
    }

    try {
      await this.dataSource.query("SELECT 1");
      try {
        const rows: { TimeZone?: string }[] =
          await this.dataSource.query("SHOW TimeZone");
        const tz = rows?.[0]?.TimeZone;
        if (!tz || !UTC_TIMEZONES.includes(tz)) {
          startupLogger.warn("WARNING: DB session timezone is not UTC");
        }
      } catch {
        startupLogger.warn("WARNING: could not check DB session timezone");
      }
      console.log("✅ Database connected successfully!");
    } catch (error) {
      // 只輸出錯誤的 code / constraint，不輸出原始錯誤物件
      startupLogger.error(
        `Database connection failed ${JSON.stringify(dbErrorInfo(error))}`,
      );
    }
  }
}
