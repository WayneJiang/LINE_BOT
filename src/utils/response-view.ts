import { Coach } from "../entities/coach.entity";
import { OpeningCourse } from "../entities/opening-course.entity";
import { Trainee } from "../entities/trainee.entity";
import { TrainingPlan } from "../entities/training-plan.entity";
import { TrainingRecord } from "../entities/training-record.entity";
import { TrainingTimeSlot } from "../entities/training-time-slot.entity";
import { CoachType, DayOfWeek, PlanType } from "../enums/enum-constant";
import { ForbiddenException } from "@nestjs/common";
import type { Principal } from "../auth/principal";
import { MSG_NO_ACCESS } from "../services/access-policy.service";

/**
 * 回應映射（欄位白名單）：所有回傳實體的端點都經過這裡。
 * 一律明確列出欄位、建構新物件，禁止用物件展開或 delete；
 * 回應不含 socialId、inviteToken（第 1、2 階段無 principal 的 D9 是唯一例外）。
 */

export interface CoachRef {
  id: number;
  name: string;
}

export interface TimeSlotView {
  id: number;
  dayOfWeek: DayOfWeek;
  start: string;
  end: string;
}

export interface OpeningCourseRef {
  id: number;
  name: string;
  dayOfWeek: DayOfWeek;
  start: string;
  end: string;
  coach: CoachRef | null;
}

export interface PlanView {
  id: number;
  planType: PlanType;
  quota: number;
  start: Date;
  end: Date;
  note: string;
  coach: CoachRef | null;
  editor: CoachRef | null;
  trainingTimeSlot: TimeSlotView[];
  trainingRecord: { id: number }[];
}

/** 一般教練看到的團課計畫外殼：note 為空、coach 為 null、沒有 editor */
export interface PlanShellView {
  id: number;
  planType: PlanType;
  quota: number;
  start: Date;
  end: Date;
  note: string;
  coach: null;
  trainingTimeSlot: TimeSlotView[];
  trainingRecord: { id: number }[];
}

export interface TraineeView {
  id: number;
  name: string;
  gender: Trainee["gender"];
  birthday: Trainee["birthday"];
  phone: string;
  height: number;
  weight: number;
  /** 只給 coach／founder */
  note?: string;
  /** 只給 coach／founder；尚未取得為 null */
  lineDisplayName?: string | null;
  /** 只給 coach／founder，且只有 D4 會帶 */
  canEdit?: boolean;
  trainingPlan: (PlanView | PlanShellView)[];
}

export interface RecordView {
  id: number;
  createdDate: Date;
  trainingPlan: {
    id: number;
    planType: PlanType;
    coach: CoachRef | null;
  } | null;
  editor: CoachRef | null;
  openingCourse: OpeningCourseRef | null;
}

export interface CoachView {
  id: number;
  name: string;
  coachType: CoachType;
}

export interface CoachListItemView extends CoachView {
  bound: boolean;
}

export interface OpeningCourseView extends OpeningCourseRef {
  note: string;
}

export const toCoachRef = (coach: Coach | null | undefined): CoachRef | null =>
  coach ? { id: coach.id, name: coach.name } : null;

const toTimeSlotView = (slot: TrainingTimeSlot): TimeSlotView => ({
  id: slot.id,
  dayOfWeek: slot.dayOfWeek,
  start: slot.start,
  end: slot.end,
});

export const toOpeningCourseRef = (
  course: OpeningCourse | null | undefined,
): OpeningCourseRef | null =>
  course
    ? {
        id: course.id,
        name: course.name,
        dayOfWeek: course.dayOfWeek,
        start: course.start,
        end: course.end,
        coach: toCoachRef(course.coach),
      }
    : null;

/** trainingPlan.trainingRecord 前端只用來計算筆數，一律只回 { id } */
const toRecordIds = (records: TrainingRecord[] | undefined): { id: number }[] =>
  (records ?? []).map((record) => ({ id: record.id }));

const toTimeSlots = (slots: TrainingTimeSlot[] | undefined): TimeSlotView[] =>
  (slots ?? []).map(toTimeSlotView);

export const toPlanView = (plan: TrainingPlan): PlanView => ({
  id: plan.id,
  planType: plan.planType,
  quota: plan.quota,
  start: plan.start,
  end: plan.end,
  note: plan.note,
  coach: toCoachRef(plan.coach),
  editor: toCoachRef(plan.editor),
  trainingTimeSlot: toTimeSlots(plan.trainingTimeSlot),
  trainingRecord: toRecordIds(plan.trainingRecord),
});

export const toPlanShellView = (plan: TrainingPlan): PlanShellView => ({
  id: plan.id,
  planType: plan.planType,
  quota: plan.quota,
  start: plan.start,
  end: plan.end,
  note: "",
  coach: null,
  trainingTimeSlot: toTimeSlots(plan.trainingTimeSlot),
  trainingRecord: toRecordIds(plan.trainingRecord),
});

/**
 * TypeScript 版的 recordBelongsToCoach（與 access-policy 的 SQL 片段同一定義）。
 * 呼叫端需保證傳入的紀錄、計畫、開課都是未刪除的（TypeORM 的 join 預設已排除）。
 */
export function recordBelongsToCoach(
  record: TrainingRecord,
  plan: TrainingPlan,
  coachId: number,
): boolean {
  // coachId 必須是數字；undefined 與 undefined 相等不能被當成符合
  if (typeof coachId !== "number") return false;
  if (plan.planType === PlanType.GroupFitness && record.openingCourse) {
    return record.openingCourse.coach?.id === coachId;
  }
  return plan.coach?.id === coachId;
}

/**
 * 一般教練看到的計畫（3.3.2）：
 * - 非 GroupFitness、未刪除、coach 是本人：完整計畫（GroupFitness 計畫不因 coach 欄位給完整計畫）；
 * - GroupFitness 且至少一筆未刪除紀錄屬於本人：計畫外殼；
 * - 其他：不回傳（null）。
 */
function planForCoach(
  plan: TrainingPlan,
  coachId: number,
): PlanView | PlanShellView | null {
  if (typeof coachId !== "number") return null;
  // 團課計畫的權限只靠開課教練（紀錄歸屬），計畫本身的 coach 欄位不給完整計畫
  if (plan.planType !== PlanType.GroupFitness && plan.coach?.id === coachId) {
    return toPlanView(plan);
  }
  if (
    plan.planType === PlanType.GroupFitness &&
    (plan.trainingRecord ?? []).some((record) =>
      recordBelongsToCoach(record, plan, coachId),
    )
  ) {
    return toPlanShellView(plan);
  }
  return null;
}

/**
 * D4、D8 的學員。學員個資不遮蔽（決策 Q21）；不含 socialId。
 * 角色白名單（fail closed，不依賴 guard）：
 * - coach：計畫依 planForCoach 過濾；
 * - founder：全部計畫；
 * - trainee：只有 principal.traineeId === trainee.id 才回全部計畫（保留 editor: { id, name }，決策 Q21）；
 * - 其他（沒有 principal、pending、freelanceCoach、他人的學員）一律拋 403。
 */
export function toTraineeView(
  trainee: Trainee,
  principal: Principal,
  options: { canEdit?: boolean } = {},
): TraineeView {
  const plans = trainee.trainingPlan ?? [];
  let trainingPlan: (PlanView | PlanShellView)[];
  if (principal === undefined || principal === null) {
    throw new ForbiddenException(MSG_NO_ACCESS);
  }
  if (principal.role === "coach") {
    trainingPlan = plans
      .map((plan) => planForCoach(plan, principal.coachId))
      .filter((plan): plan is PlanView | PlanShellView => plan !== null);
  } else if (principal.role === "founder") {
    trainingPlan = plans.map(toPlanView);
  } else if (
    principal.role === "trainee" &&
    Number.isInteger(principal.traineeId) &&
    principal.traineeId === trainee.id
  ) {
    trainingPlan = plans.map(toPlanView);
  } else {
    throw new ForbiddenException(MSG_NO_ACCESS);
  }
  if (principal.role === "trainee") {
    // 學員本人：不含 note、lineDisplayName、canEdit
    return {
      id: trainee.id,
      name: trainee.name,
      gender: trainee.gender,
      birthday: trainee.birthday,
      phone: trainee.phone,
      height: trainee.height,
      weight: trainee.weight,
      trainingPlan,
    };
  }
  // coach／founder
  return {
    id: trainee.id,
    name: trainee.name,
    gender: trainee.gender,
    birthday: trainee.birthday,
    phone: trainee.phone,
    height: trainee.height,
    weight: trainee.weight,
    note: trainee.note,
    lineDisplayName: trainee.lineDisplayName ?? null,
    ...(typeof options.canEdit === "boolean"
      ? { canEdit: options.canEdit }
      : {}),
    trainingPlan,
  };
}

/** D3 */
export const toCoachView = (coach: Coach): CoachView => ({
  id: coach.id,
  name: coach.name,
  coachType: coach.coachType,
});

/** D9：只回 { id, name, coachType, bound }，不含 socialId */
export function toCoachListItem(coach: Coach): CoachListItemView {
  return {
    id: coach.id,
    name: coach.name,
    coachType: coach.coachType,
    bound: typeof coach.socialId === "string" && coach.socialId !== "",
  };
}

/** D14 的一筆紀錄 */
export const toRecordView = (record: TrainingRecord): RecordView => ({
  id: record.id,
  createdDate: record.createdDate,
  trainingPlan: record.trainingPlan
    ? {
        id: record.trainingPlan.id,
        planType: record.trainingPlan.planType,
        coach: toCoachRef(record.trainingPlan.coach),
      }
    : null,
  editor: toCoachRef(record.editor),
  // 開課只對團課紀錄有意義；其他計畫即使關聯殘留也不輸出
  openingCourse:
    record.trainingPlan?.planType === PlanType.GroupFitness
      ? toOpeningCourseRef(record.openingCourse)
      : null,
});

/** D19 */
export const toOpeningCourseView = (
  course: OpeningCourse,
): OpeningCourseView => ({
  id: course.id,
  name: course.name,
  dayOfWeek: course.dayOfWeek,
  start: course.start,
  end: course.end,
  coach: toCoachRef(course.coach),
  note: course.note,
});
