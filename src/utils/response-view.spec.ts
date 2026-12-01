import { PlanType } from "../enums/enum-constant";
import { ForbiddenException } from "@nestjs/common";
import {
  recordBelongsToCoach,
  toCoachListItem,
  toTraineeView,
} from "./response-view";

const dirty = (id: number | undefined) => ({ id, name: "C" });
const plan = (over: Record<string, unknown> = {}) =>
  ({
    id: 1,
    planType: PlanType.PrivateTraining,
    quota: 1,
    note: "n",
    coach: dirty(3),
    editor: null,
    trainingTimeSlot: [],
    trainingRecord: [],
    ...over,
  }) as never;

describe("response-view：coachId 型別與團課規則", () => {
  it("recordBelongsToCoach：coachId 不是數字一律不符（undefined 對 undefined 不算相等）", () => {
    const p = plan({ coach: dirty(undefined) });
    expect(recordBelongsToCoach({} as never, p, undefined as never)).toBe(
      false,
    );
    expect(recordBelongsToCoach({} as never, p, null as never)).toBe(false);
    expect(recordBelongsToCoach({} as never, p, "3" as never)).toBe(false);
    expect(recordBelongsToCoach({} as never, plan(), 3)).toBe(true);
  });

  it("toTraineeView：教練沒有數字 coachId 時，不回傳任何計畫", () => {
    const trainee = {
      id: 9,
      trainingPlan: [plan({ coach: dirty(undefined) }), plan()],
    } as never;
    const view = toTraineeView(trainee, { role: "coach" });
    expect(view.trainingPlan).toEqual([]);
  });

  it("toTraineeView：團課計畫的 coach 欄位是本人，沒有本人授課的紀錄 → 不回傳", () => {
    const trainee = {
      id: 9,
      trainingPlan: [plan({ planType: PlanType.GroupFitness })],
    } as never;
    const view = toTraineeView(trainee, { role: "coach", coachId: 3 });
    expect(view.trainingPlan).toEqual([]);
  });
});

describe("toTraineeView：角色白名單（fail closed）", () => {
  const trainee = () =>
    ({ id: 9, trainingPlan: [plan(), plan({ id: 2 })] }) as never;

  it("founder：全部計畫", () => {
    expect(
      toTraineeView(trainee(), { role: "founder", coachId: 1 }).trainingPlan,
    ).toHaveLength(2);
  });

  it("trainee：只有 traineeId 與學員 id 相同才回全部計畫", () => {
    expect(
      toTraineeView(trainee(), { role: "trainee", traineeId: 9 }).trainingPlan,
    ).toHaveLength(2);
  });

  it.each([
    ["undefined", undefined],
    ["null", null],
    ["pending", { role: "pending" }],
    ["freelanceCoach", { role: "freelanceCoach" }],
    ["他人的 trainee", { role: "trainee", traineeId: 10 }],
    ["沒有 traineeId 的 trainee", { role: "trainee" }],
    ["traineeId 為字串", { role: "trainee", traineeId: "9" }],
    ["未知角色", { role: "admin" }],
  ])("%s：拋 403", (_n, principal) => {
    expect(() => toTraineeView(trainee(), principal as never)).toThrow(
      ForbiddenException,
    );
  });
});

describe("toCoachListItem（D9）", () => {
  const coach = (socialId: unknown) =>
    ({ id: 1, name: "C", coachType: "Team", socialId }) as never;

  it.each([[null], [undefined], [""]])(
    "socialId 為 %p：bound 為 false",
    (socialId) => {
      expect(toCoachListItem(coach(socialId)).bound).toBe(false);
    },
  );

  it("只有 id、name、coachType、bound 四個 key，且不含 socialId 的值", () => {
    const view = toCoachListItem(coach("U" + "1".repeat(32)));
    expect(Object.keys(view).sort()).toEqual([
      "bound",
      "coachType",
      "id",
      "name",
    ]);
    expect(view.bound).toBe(true);
    expect(JSON.stringify(view)).not.toContain("U" + "1".repeat(32));
  });
});

describe("toTraineeView：note、lineDisplayName、canEdit 只給 coach／founder", () => {
  const trainee = (extra: Record<string, unknown> = {}) =>
    ({
      id: 9,
      name: "學員",
      note: "教練備註",
      lineDisplayName: "小明",
      trainingPlan: [plan()],
      ...extra,
    }) as never;

  it("學員本人：沒有 note、canEdit、lineDisplayName 這三個鍵", () => {
    const view = toTraineeView(
      trainee(),
      { role: "trainee", traineeId: 9 },
      { canEdit: true },
    );
    expect(view).not.toHaveProperty("note");
    expect(view).not.toHaveProperty("canEdit");
    expect(view).not.toHaveProperty("lineDisplayName");
    expect(JSON.stringify(view)).not.toContain("教練備註");
    expect(JSON.stringify(view)).not.toContain("小明");
  });

  it.each([
    ["coach", { role: "coach", coachId: 3 }],
    ["founder", { role: "founder", coachId: 1 }],
  ])("%s：有 note、lineDisplayName；null／undefined 都變成 null", (_n, p) => {
    const view = toTraineeView(trainee(), p as never);
    expect(view).toMatchObject({ note: "教練備註", lineDisplayName: "小明" });
    for (const empty of [null, undefined]) {
      expect(
        toTraineeView(trainee({ lineDisplayName: empty }), p as never)
          .lineDisplayName,
      ).toBeNull();
    }
  });

  it("canEdit 只在傳入 boolean 時出現（D8 不傳）", () => {
    const p = { role: "coach", coachId: 3 } as never;
    expect(toTraineeView(trainee(), p)).not.toHaveProperty("canEdit");
    expect(toTraineeView(trainee(), p, { canEdit: true }).canEdit).toBe(true);
    expect(toTraineeView(trainee(), p, { canEdit: false }).canEdit).toBe(false);
  });
});
