/**
 * 授權矩陣與標頭測試共用的測試 App：
 * 真實的 UserSessionGuard / UserSessionService / PrincipalService / AccessPolicyService / DataService，
 * 搭配 mock repository 與 mock DataSource，並以 configureApp() 套用與 main.ts 相同的全域設定。
 */
import { INestApplication } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { APP_GUARD } from "@nestjs/core";
import { Test } from "@nestjs/testing";
import { getRepositoryToken } from "@nestjs/typeorm";
import { DataSource } from "typeorm";
import { registerSrcAlias } from "./src-alias";

registerSrcAlias();
/* eslint-disable @typescript-eslint/no-require-imports */
const { configureApp } =
  require("../src/app.config") as typeof import("../src/app.config");
const { AuthController } =
  require("../src/controllers/auth.controller") as typeof import("../src/controllers/auth.controller");
const { DataController } =
  require("../src/controllers/data.controller") as typeof import("../src/controllers/data.controller");
const { MeController } =
  require("../src/controllers/me.controller") as typeof import("../src/controllers/me.controller");
const { AdminGuard } =
  require("../src/guards/admin.guard") as typeof import("../src/guards/admin.guard");
const { CronGuard } =
  require("../src/guards/cron.guard") as typeof import("../src/guards/cron.guard");
const { UserSessionGuard } =
  require("../src/guards/user-session.guard") as typeof import("../src/guards/user-session.guard");
const { AccessPolicyService } =
  require("../src/services/access-policy.service") as typeof import("../src/services/access-policy.service");
const { AdminTokenService } =
  require("../src/services/admin-token.service") as typeof import("../src/services/admin-token.service");
const { DataService } =
  require("../src/services/data.service") as typeof import("../src/services/data.service");
const { LineLoginService } =
  require("../src/services/line-login.service") as typeof import("../src/services/line-login.service");
const { LineService } =
  require("../src/services/line.service") as typeof import("../src/services/line.service");
const { PdfService } =
  require("../src/services/pdf.service") as typeof import("../src/services/pdf.service");
const { PrincipalService } =
  require("../src/services/principal.service") as typeof import("../src/services/principal.service");
const { TraineeLineNameService } =
  require("../src/services/trainee-line-name.service") as typeof import("../src/services/trainee-line-name.service");
const { UserSessionService } =
  require("../src/services/user-session.service") as typeof import("../src/services/user-session.service");
const { Coach } =
  require("../src/entities/coach.entity") as typeof import("../src/entities/coach.entity");
const { FreelanceCoach } =
  require("../src/entities/freelance-coach.entity") as typeof import("../src/entities/freelance-coach.entity");
const { OpeningCourse } =
  require("../src/entities/opening-course.entity") as typeof import("../src/entities/opening-course.entity");
const { Trainee } =
  require("../src/entities/trainee.entity") as typeof import("../src/entities/trainee.entity");
const { TrainingPlan } =
  require("../src/entities/training-plan.entity") as typeof import("../src/entities/training-plan.entity");
const { TrainingRecord } =
  require("../src/entities/training-record.entity") as typeof import("../src/entities/training-record.entity");
const { TrainingTimeSlot } =
  require("../src/entities/training-time-slot.entity") as typeof import("../src/entities/training-time-slot.entity");
const { VenueRental } =
  require("../src/entities/venue-rental.entity") as typeof import("../src/entities/venue-rental.entity");
/* eslint-enable @typescript-eslint/no-require-imports */

export const SECRETS = {
  USER_SESSION_SECRET: "u".repeat(40),
  ADMIN_TOKEN_SECRET: "a".repeat(40),
  CRON_SECRET: "c".repeat(40),
};

/** 測試用的假 userId（符合 U + 32 個小寫十六進位字元），不是任何真實 ID */
export const SUBS = {
  founder: "U" + "1".repeat(32),
  coach: "U" + "2".repeat(32),
  trainee: "U" + "3".repeat(32),
  freelanceCoach: "U" + "4".repeat(32),
  pending: "U" + "5".repeat(32),
  other: "U" + "6".repeat(32),
};

export interface PrincipalRow {
  table: "coach" | "trainee" | "freelanceCoach";
  id: number;
  coachType: string | null;
  name: string | null;
  deleted: boolean;
}

export const ROWS_BY_ROLE: Record<string, PrincipalRow[]> = {
  founder: [
    {
      table: "coach",
      id: 1,
      coachType: "Founder",
      name: "創辦人",
      deleted: false,
    },
  ],
  coach: [
    { table: "coach", id: 3, coachType: "Team", name: "教練", deleted: false },
  ],
  trainee: [
    { table: "trainee", id: 9, coachType: null, name: "學員", deleted: false },
  ],
  freelanceCoach: [
    {
      table: "freelanceCoach",
      id: 4,
      coachType: null,
      name: "自由",
      deleted: false,
    },
  ],
  pending: [],
};

/** 可鏈式呼叫的 QueryBuilder mock：除了終端方法以外，每個方法都回傳自己 */
export function chain(result: {
  getOne?: () => unknown;
  getMany?: () => unknown;
  getCount?: () => unknown;
  getRawMany?: () => unknown;
}) {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const terminals: Record<string, () => unknown> = {
    getOne: result.getOne ?? (() => null),
    getMany: result.getMany ?? (() => []),
    getCount: result.getCount ?? (() => 0),
    getRawMany: result.getRawMany ?? (() => []),
  };
  const qb: any = new Proxy(
    {},
    {
      get(_t, prop: string) {
        if (prop === "calls") return calls;
        if (prop in terminals) {
          return () => {
            calls.push({ method: prop, args: [] });
            return Promise.resolve(terminals[prop]());
          };
        }
        return (...args: unknown[]) => {
          calls.push({ method: prop, args });
          return qb as unknown;
        };
      },
    },
  );
  return qb as { calls: typeof calls } & Record<string, (...a: any[]) => any>;
}

export interface World {
  /** coachReadScope／寫入範圍檢查的結果（trainee QB 的 getCount） */
  scopeCount: number;
  /** D4 的查詢結果 */
  traineeOne: unknown;
  /** 設定後，trainee QB 的終端方法會拋出這個錯誤（模擬 DB 失敗） */
  traineeError: unknown;
  /** D8 的查詢結果 */
  traineeMany: unknown[];
  /** D14 的查詢結果 */
  recordMany: unknown[];
  recordCount: number;
  /** trainee QB（含 AccessPolicy 使用）的所有呼叫，依建立順序 */
  traineeQbs: Array<ReturnType<typeof chain>>;
  recordQbs: Array<ReturnType<typeof chain>>;
  /** socialId → principal rows */
  rows: Map<string, PrincipalRow[]>;
  principalQuery: jest.Mock;
  repos: Record<string, Record<string, jest.Mock>>;
  dataSource: { query: jest.Mock; transaction: jest.Mock };
  lineLoginExchange: jest.Mock;
}

export interface TestApp {
  app: INestApplication;
  world: World;
  token: (role: keyof typeof SUBS) => string;
  tokenFor: (sub: string) => string;
  close: () => Promise<void>;
}

export interface CreateOptions {
  config?: Record<string, string | undefined>;
}

export async function createTestApp(
  options: CreateOptions = {},
): Promise<TestApp> {
  const world = {
    scopeCount: 1,
    traineeOne: null,
    traineeError: undefined,
    traineeMany: [],
    recordMany: [],
    recordCount: 0,
    traineeQbs: [],
    recordQbs: [],
    rows: new Map<string, PrincipalRow[]>(),
  } as unknown as World;
  for (const [role, rows] of Object.entries(ROWS_BY_ROLE)) {
    world.rows.set(SUBS[role as keyof typeof SUBS], rows);
  }

  const repo = (extra: Record<string, jest.Mock> = {}) => ({
    findOne: jest.fn().mockResolvedValue(null),
    findOneBy: jest.fn().mockResolvedValue(null),
    find: jest.fn().mockResolvedValue([]),
    exists: jest.fn().mockResolvedValue(false),
    count: jest.fn().mockResolvedValue(0),
    update: jest.fn().mockResolvedValue({ affected: 1 }),
    softDelete: jest.fn().mockResolvedValue({ affected: 1 }),
    delete: jest.fn().mockResolvedValue({ affected: 1 }),
    save: jest.fn((v: unknown) => Promise.resolve(v)),
    create: jest.fn((v: unknown) => v),
    ...extra,
  });
  const traineeRepo = repo({
    createQueryBuilder: jest.fn(() => {
      const fail = () => {
        if (world.traineeError) throw world.traineeError;
      };
      const qb = chain({
        getOne: () => (fail(), world.traineeOne),
        getMany: () => (fail(), world.traineeMany),
        getCount: () => (fail(), world.scopeCount),
      });
      world.traineeQbs.push(qb);
      return qb;
    }),
  });
  const recordRepo = repo({
    createQueryBuilder: jest.fn(() => {
      const qb = chain({
        getMany: () => world.recordMany,
        getCount: () => world.recordCount,
      });
      world.recordQbs.push(qb);
      return qb;
    }),
  });
  const openingCourseRepo = repo({
    createQueryBuilder: jest.fn(() => chain({ getMany: () => [] })),
  });
  const repos = {
    Trainee: traineeRepo,
    Coach: repo(),
    TrainingPlan: repo(),
    TrainingRecord: recordRepo,
    TrainingTimeSlot: repo(),
    OpeningCourse: openingCourseRepo,
    FreelanceCoach: repo(),
    VenueRental: repo(),
  };
  world.repos = repos as never;

  world.principalQuery = jest.fn((_sql: string, params: string[]) =>
    Promise.resolve(world.rows.get(params?.[0]) ?? []),
  );
  world.dataSource = {
    query: world.principalQuery,
    transaction: jest.fn(),
  };
  world.lineLoginExchange = jest.fn();

  const config = new ConfigService({
    ...SECRETS,
    ...options.config,
  } as Record<string, string>);

  const moduleRef = await Test.createTestingModule({
    controllers: [DataController, MeController, AuthController],
    providers: [
      { provide: ConfigService, useValue: config },
      { provide: DataSource, useValue: world.dataSource },
      { provide: getRepositoryToken(Trainee), useValue: repos.Trainee },
      { provide: getRepositoryToken(Coach), useValue: repos.Coach },
      {
        provide: getRepositoryToken(TrainingPlan),
        useValue: repos.TrainingPlan,
      },
      {
        provide: getRepositoryToken(TrainingRecord),
        useValue: repos.TrainingRecord,
      },
      {
        provide: getRepositoryToken(TrainingTimeSlot),
        useValue: repos.TrainingTimeSlot,
      },
      {
        provide: getRepositoryToken(OpeningCourse),
        useValue: repos.OpeningCourse,
      },
      {
        provide: getRepositoryToken(FreelanceCoach),
        useValue: repos.FreelanceCoach,
      },
      { provide: getRepositoryToken(VenueRental), useValue: repos.VenueRental },
      { provide: PdfService, useValue: {} },
      { provide: LineService, useValue: {} },
      {
        provide: LineLoginService,
        useValue: { exchange: world.lineLoginExchange },
      },
      DataService,
      AccessPolicyService,
      AdminTokenService,
      AdminGuard,
      CronGuard,
      UserSessionService,
      PrincipalService,
      TraineeLineNameService,
      { provide: APP_GUARD, useClass: UserSessionGuard },
    ],
  }).compile();

  const app = configureApp(moduleRef.createNestApplication());
  await app.init();

  const sessions = moduleRef.get(UserSessionService);
  const tokenFor = (sub: string) => sessions.sign(sub).token;
  return {
    app,
    world,
    token: (role) => tokenFor(SUBS[role]),
    tokenFor,
    close: () => app.close(),
  };
}
