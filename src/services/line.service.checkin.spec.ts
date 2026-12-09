/* eslint-disable @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument -- jest mock 的呼叫參數為 any */
import { ConfigService } from "@nestjs/config";
import { registerSrcAlias } from "../../test/src-alias";
import { PlanType } from "../enums/enum-constant";
import { assertValidFlex, textsOf } from "../utils/flex-test-helpers";

const replyMessage = jest.fn();
jest.mock("@line/bot-sdk", () => ({
  ...jest.requireActual("@line/bot-sdk"),
  messagingApi: {
    MessagingApiClient: jest.fn().mockImplementation(() => ({
      replyMessage: (...a: unknown[]) => replyMessage(...a),
      showLoadingAnimation: jest.fn().mockResolvedValue({}),
    })),
  },
}));

registerSrcAlias();
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { LineService } = require("./line.service") as {
  LineService: typeof import("./line.service").LineService;
};

type Call = { method: string; args: any[] };

/** 記錄所有鏈式呼叫；getRawMany 由 resolve 依記錄決定回傳內容 */
function recordingBuilder(
  resolve: (calls: Call[]) => Promise<unknown[]>,
  sink: Call[][],
) {
  const calls: Call[] = [];
  sink.push(calls);
  const b: any = new Proxy(
    {},
    {
      get: (_t, prop: string) => {
        if (prop === "getRawMany") return () => resolve(calls);
        return (...args: unknown[]) => {
          calls.push({ method: prop, args });
          return b;
        };
      },
    },
  );
  return b;
}

const isGroupQuery = (calls: Call[]) =>
  calls.some(
    (c) =>
      c.method === "groupBy" && String(c.args[0]).includes("openingCourse"),
  );
const traineeIdOf = (calls: Call[]): number =>
  (calls.find((c) => c.method === "where").args[1] as { traineeId: number })
    .traineeId;
const idxOf = (calls: Call[], method: string, pick?: (c: Call) => boolean) =>
  calls.findIndex((c) => c.method === method && (!pick || pick(c)));

describe("LineService「訓練簽到」分則回覆（T4）", () => {
  let traineeRepo: { findOneBy: jest.Mock };
  let planRepo: { createQueryBuilder: jest.Mock };
  let sink: Call[][];
  let privateRows: (traineeId: number) => unknown[];
  let groupRows: (traineeId: number) => unknown[];
  let delayOf: (traineeId: number) => number;
  let service: InstanceType<typeof LineService>;

  const userOf = (n: number) => "U" + String(n).padStart(32, "0");

  beforeEach(() => {
    jest.clearAllMocks();
    replyMessage.mockResolvedValue({});
    sink = [];
    privateRows = () => [];
    groupRows = () => [];
    delayOf = () => 0;
    traineeRepo = {
      // socialId 為執行期組出的假 ID，trainee.id 取其尾端數字
      findOneBy: jest.fn(({ socialId }: { socialId: string }) =>
        Promise.resolve({ id: Number(socialId.slice(1)) }),
      ),
    };
    planRepo = {
      createQueryBuilder: jest.fn(() =>
        recordingBuilder(async (calls) => {
          const id = traineeIdOf(calls);
          await new Promise((r) => setTimeout(r, delayOf(id)));
          return isGroupQuery(calls) ? groupRows(id) : privateRows(id);
        }, sink),
      ),
    };
    service = new LineService(
      new ConfigService({}),
      { isActiveFounder: jest.fn() } as never,
      traineeRepo as never,
      null,
      planRepo as never,
      null,
      null as never,
    );
  });

  afterEach(() => jest.useRealTimers());

  const privateRow = (id: number) => ({
    id,
    planType: PlanType.PrivateTraining,
    coach: "王教練",
    remainingQuota: 3,
  });
  const groupRow = (id: number) => ({
    id,
    planType: PlanType.GroupFitness,
    coach: "李教練",
    remainingQuota: 2,
    openingCourseId: 7,
    start: "19:00",
    end: "20:00",
  });

  const text = (userId: string, replyToken = "rt") =>
    service.handleTextMessage({
      type: "message",
      replyToken,
      source: { type: "user", userId },
      message: { type: "text", text: "訓練簽到" },
    } as never);

  const repliesOf = (token: string) =>
    replyMessage.mock.calls
      .map((c) => c[0] as { replyToken: string; messages: any[] })
      .filter((c) => c.replyToken === token);

  it("兩個查詢都有確定性排序，且 orderBy 在 limit(62) 之前", async () => {
    privateRows = () => [privateRow(1)];
    groupRows = () => [groupRow(2)];
    await text(userOf(5));

    const priv = sink.find((c) => !isGroupQuery(c));
    const group = sink.find(isGroupQuery);

    // 個人計畫：id DESC
    const pOrder = idxOf(priv, "orderBy");
    expect(priv[pOrder].args).toEqual(["trainingPlan.id", "DESC"]);
    expect(priv[idxOf(priv, "limit")].args).toEqual([62]);
    expect(pOrder).toBeGreaterThan(-1);
    expect(pOrder).toBeLessThan(idxOf(priv, "limit"));

    // 團體課：sortGroup 先於 start、課程 id、計畫 id DESC
    const sel = idxOf(group, "addSelect");
    expect(group[sel].args[1]).toBe("sortGroup");
    const gOrder = idxOf(group, "orderBy");
    expect(group[gOrder].args).toEqual(['"sortGroup"', "ASC"]);
    expect(
      group.filter((c) => c.method === "addOrderBy").map((c) => c.args),
    ).toEqual([
      ["openingCourse.start", "ASC"],
      ["openingCourse.id", "ASC"],
      ["trainingPlan.id", "DESC"],
    ]);
    const limit = idxOf(group, "limit");
    expect(group[limit].args).toEqual([62]);
    expect(gOrder).toBeLessThan(limit);
    expect(sel).toBeLessThan(gOrder);
    // GROUP BY 含排序用到的欄位
    const gb = String(group[idxOf(group, "groupBy")].args[0]);
    for (const col of [
      "trainingPlan.id",
      "openingCourse.id",
      "openingCourse.start",
      "openingCourse.end",
    ]) {
      expect(gb).toContain(col);
    }
  });

  it("以台灣時間的 HH:mm 作為 now 參數（固定系統時間）", async () => {
    jest.useFakeTimers({
      now: Date.parse("2026-12-04T03:30:00Z"),
      doNotFake: ["setTimeout", "setImmediate", "nextTick", "queueMicrotask"],
    });
    await text(userOf(5));
    const group = sink.find(isGroupQuery);
    const params = group[idxOf(group, "setParameters")].args[0] as Record<
      string,
      string
    >;
    expect(params.nowHhmm).toBe("11:30");
    expect(params.hhmmPattern).toBeDefined();
  });

  it("沒有任何計畫 → 查無訓練計畫", async () => {
    await text(userOf(5));
    const sent = repliesOf("rt");
    expect(sent).toHaveLength(1);
    expect(sent[0].messages).toHaveLength(1);
    expect(textsOf(sent[0].messages[0])).toContain("查無訓練計畫");
  });

  it("超過 12 張：分成多則，且每一則都合法", async () => {
    privateRows = () => Array.from({ length: 13 }, (_, i) => privateRow(i + 1));
    await text(userOf(5));
    const { messages } = repliesOf("rt")[0];
    expect(messages).toHaveLength(2);
    for (const m of messages) assertValidFlex(m);
    expect(messages[0].altText).toBe("訓練簽到（第 1 則／共 2 則）");
  });

  it("任一類取滿 62 筆 → capped：提示卡文案為「至少」", async () => {
    privateRows = () => Array.from({ length: 62 }, (_, i) => privateRow(i + 1));
    await text(userOf(5));
    const { messages } = repliesOf("rt")[0];
    expect(messages).toHaveLength(5);
    const all = messages.flatMap((m) => textsOf(m));
    expect(all.some((t) => t.startsWith("還有至少 "))).toBe(true);
  });

  it("並發：4 位學員同時簽到，各自的回覆只含自己的卡片", async () => {
    privateRows = (t) => [privateRow(t * 1000 + 1)];
    groupRows = (t) => [groupRow(t * 1000 + 2)];
    // 讓完成順序與送出順序相反
    delayOf = (t) => (5 - t) * 5;
    const traineeIds = [1, 2, 3, 4];
    await Promise.all(traineeIds.map((t) => text(userOf(t), `rt${t}`)));
    for (const t of traineeIds) {
      const sent = repliesOf(`rt${t}`);
      expect(sent).toHaveLength(1);
      const data = JSON.stringify(sent[0].messages);
      expect(data).toContain(`/debut/${t * 1000 + 1}/0`);
      expect(data).toContain(`/debut/${t * 1000 + 2}/7`);
      for (const other of traineeIds.filter((o) => o !== t)) {
        expect(data).not.toContain(`/debut/${other * 1000 + 1}/`);
        expect(data).not.toContain(`/debut/${other * 1000 + 2}/`);
      }
    }
  });
});
