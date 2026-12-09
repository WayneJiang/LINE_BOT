/* eslint-disable @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment -- jest mock 的呼叫參數為 any */
import { ConfigService } from "@nestjs/config";
import dayjs from "dayjs";
import utc from "dayjs/plugin/utc";
import timezone from "dayjs/plugin/timezone";
import { registerSrcAlias } from "../../test/src-alias";
import { DayOfWeek, PlanType } from "../enums/enum-constant";
import {
  assertValidFlex,
  bulletsOf,
  headerTitleOf,
} from "../utils/flex-test-helpers";
import { FakeDb } from "../utils/fake-quota-db";

// 簽到交易內的 plan-quota helper 改用 in-memory 假 DB（見 fake-quota-db.ts）
jest.mock("../utils/plan-quota", () => {
  const get =
    (name: string) =>
    (...args: unknown[]) =>
      // eslint-disable-next-line @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-explicit-any
      (globalThis as any).__fakeDb.fakeModule()[name](...args);
  return new Proxy({}, { get: (_t, prop: string) => get(prop) });
});

dayjs.extend(utc);
dayjs.extend(timezone);

const replyMessage = jest.fn();
const showLoadingAnimation = jest.fn();
const getProfile = jest.fn();
const pushMessage = jest.fn();
jest.mock("@line/bot-sdk", () => ({
  ...jest.requireActual("@line/bot-sdk"),
  messagingApi: {
    MessagingApiClient: jest.fn().mockImplementation(() => ({
      replyMessage: (...a: unknown[]) => replyMessage(...a),
      showLoadingAnimation: (...a: unknown[]) => showLoadingAnimation(...a),
      getProfile: (...a: unknown[]) => getProfile(...a),
      pushMessage: (...a: unknown[]) => pushMessage(...a),
    })),
  },
}));

registerSrcAlias();
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { LineService } = require("./line.service") as {
  LineService: typeof import("./line.service").LineService;
};

const USER_ID = "U" + "d".repeat(32);
// 連結不含任何身分（決策 Q10）：`${WEB_APP_URL}/?entry=line`
const URI = "https://managment-web.vercel.app/?entry=line";

type Flex = {
  type: string;
  altText: string;
  contents: any;
};
type Sent = { replyToken: string; messages: any[] };

/** 可鏈式呼叫的 query builder mock；getRawMany / getOne 依序回傳佇列內容 */
const builder = (raw: unknown[][] = [], one: unknown = null) => {
  const queue = [...raw];
  const b: any = new Proxy(
    {},
    {
      get: (_t, prop: string) => {
        if (prop === "getRawMany")
          return () => Promise.resolve(queue.shift() ?? []);
        if (prop === "getOne") return () => Promise.resolve(one);
        return () => b;
      },
    },
  );
  return b;
};

const lastReply = (): Sent => {
  const calls = replyMessage.mock.calls;
  return calls[calls.length - 1][0] as Sent;
};
const buttonsOf = (bubble: any): any[] =>
  (bubble.footer?.contents ?? []) as any[];

describe("LineService 訊息樣式與接線", () => {
  let traineeRepo: { findOneBy: jest.Mock };
  let planRepo: {
    createQueryBuilder: jest.Mock;
    findOne: jest.Mock;
    update: jest.Mock;
  };
  let recordRepo: {
    createQueryBuilder: jest.Mock;
    save: jest.Mock;
    create: jest.Mock;
    count: jest.Mock;
  };
  let courseRepo: { findOneBy: jest.Mock };
  let dataService: {
    isActiveFounder: jest.Mock;
    generateMonthlySummaryPdfs: jest.Mock;
  };
  let service: InstanceType<typeof LineService>;
  let logSpy: jest.SpyInstance;
  let db: FakeDb;

  beforeEach(() => {
    jest.clearAllMocks();
    db = new FakeDb();
    (globalThis as unknown as { __fakeDb: FakeDb }).__fakeDb = db;
    db.addPlan({ id: 3, quota: 10, planType: "GroupFitness" });
    db.trainees.add(1);
    logSpy = jest.spyOn(console, "log").mockImplementation();
    traineeRepo = { findOneBy: jest.fn() };
    planRepo = {
      createQueryBuilder: jest.fn(),
      findOne: jest.fn(),
      update: jest.fn().mockResolvedValue(undefined),
    };
    recordRepo = {
      createQueryBuilder: jest.fn().mockReturnValue(builder([], null)),
      save: jest.fn().mockResolvedValue(undefined),
      create: jest.fn().mockImplementation((v: unknown) => v),
      count: jest.fn().mockResolvedValue(1),
    };
    courseRepo = { findOneBy: jest.fn().mockResolvedValue(null) };
    dataService = {
      isActiveFounder: jest.fn().mockResolvedValue(true),
      generateMonthlySummaryPdfs: jest.fn(),
    };
    getProfile.mockResolvedValue({ userId: USER_ID });
    replyMessage.mockResolvedValue({});
    service = new LineService(
      new ConfigService({}),
      dataService as never,
      traineeRepo as never,
      recordRepo as never,
      planRepo as never,
      courseRepo as never,
      {
        transaction: db.transaction,
        manager: db.manager({ id: 0, held: new Set(), releases: [] }),
      } as never,
    );
  });

  afterEach(() => {
    logSpy.mockRestore();
    jest.useRealTimers();
  });

  const text = (t: string) =>
    service.handleTextMessage({
      type: "message",
      replyToken: "rt",
      source: { type: "user", userId: USER_ID },
      message: { type: "text", text: t },
    } as never);

  const postback = (data: string) =>
    service.handlePostBack({
      type: "postback",
      replyToken: "rt",
      source: { type: "user", userId: USER_ID },
      postback: { data },
    } as never);

  describe("訓練簽到", () => {
    it("carousel：postback /debut/{id}/{oc||0}、coach 為 null 顯示「未指定」、altText 不變", async () => {
      traineeRepo.findOneBy.mockResolvedValue({ id: 1 });
      planRepo.createQueryBuilder
        .mockReturnValueOnce(
          builder([
            [
              {
                id: 11,
                planType: PlanType.PrivateTraining,
                coach: null,
                remainingQuota: 4,
              },
            ],
          ]),
        )
        .mockReturnValueOnce(
          builder([
            [
              {
                id: 12,
                planType: PlanType.GroupFitness,
                coach: "王教練",
                remainingQuota: "2",
                openingCourseId: 9,
                start: "19:00",
                end: "20:00",
              },
            ],
          ]),
        );
      await text("訓練簽到");
      const sent = lastReply();
      expect(sent.messages).toHaveLength(1);
      const m = sent.messages[0] as Flex;
      expect(m.altText).toBe("訓練簽到");
      assertValidFlex(m as never);
      const [a, b] = m.contents.contents;
      expect(headerTitleOf(a)).toBe("個人教練");
      expect(bulletsOf(a)).toEqual(["教練：未指定", "剩餘：4 堂"]);
      expect(buttonsOf(a)[0].action).toEqual({
        type: "postback",
        label: "訓練簽到",
        data: "/debut/11/0",
      });
      expect(headerTitleOf(b)).toBe("團體課程 19:00~20:00");
      expect(bulletsOf(b)).toEqual(["教練：王教練", "剩餘：2 堂"]);
      expect(buttonsOf(b)[0].action.data).toBe("/debut/12/9");
    });

    it("沒有任何計畫 → 查無訓練計畫（1 則、altText 不變）", async () => {
      traineeRepo.findOneBy.mockResolvedValue({ id: 1 });
      planRepo.createQueryBuilder.mockImplementation(() => builder([[]]));
      await text("訓練簽到");
      const sent = lastReply();
      expect(sent.messages).toHaveLength(1);
      expect(sent.messages[0].altText).toBe("訓練簽到");
      expect(headerTitleOf(sent.messages[0].contents)).toBe("查無訓練計畫");
      assertValidFlex(sent.messages[0]);
    });

    it("沒有您的資料：uri 完全相等", async () => {
      traineeRepo.findOneBy.mockResolvedValue(null);
      await text("訓練簽到");
      const sent = lastReply();
      expect(sent.messages).toHaveLength(1);
      const m = sent.messages[0] as Flex;
      expect(m.altText).toBe("訓練簽到");
      expect(headerTitleOf(m.contents)).toBe("沒有您的資料");
      expect(buttonsOf(m.contents)[0].action).toEqual({
        type: "uri",
        label: "開啟",
        uri: URI,
      });
      assertValidFlex(m as never);
    });
  });

  describe.each(["個人資訊", "管理頁面"])("%s", (kind) => {
    it("header＋說明行，uri 完全相等，altText 不變", async () => {
      await text(kind);
      const sent = lastReply();
      expect(sent.messages).toHaveLength(1);
      const m = sent.messages[0] as Flex;
      expect(m.altText).toBe(kind);
      expect(headerTitleOf(m.contents)).toBe(kind);
      expect(bulletsOf(m.contents)).toEqual(["點選下方「開啟」進入頁面"]);
      expect(buttonsOf(m.contents)).toHaveLength(1);
      expect(buttonsOf(m.contents)[0].action).toEqual({
        type: "uri",
        label: "開啟",
        uri: URI,
      });
      assertValidFlex(m as never);
    });

    const withConfig = (config: Record<string, string>, userId?: string) => {
      const svc = new LineService(
        new ConfigService(config),
        dataService as never,
        traineeRepo as never,
        recordRepo as never,
        planRepo as never,
        courseRepo as never,
        {} as never,
      );
      return svc.handleTextMessage({
        type: "message",
        replyToken: "rt",
        source: { type: "user", userId },
        message: { type: "text", text: kind },
      } as never);
    };

    it("WEB_APP_URL 合格時用它組連結；整份訊息不含 socialId、undefined 與 userId", async () => {
      await withConfig({ WEB_APP_URL: "https://example.test" }, USER_ID);
      const m = lastReply().messages[0] as Flex;
      expect(buttonsOf(m.contents)[0].action.uri).toBe(
        "https://example.test/?entry=line",
      );
      const json = JSON.stringify(m);
      expect(json).not.toContain("socialId");
      expect(json).not.toContain("undefined");
      expect(json).not.toContain(USER_ID);
    });

    it.each(["http://example.test", "https://example.test/", "not a url"])(
      "WEB_APP_URL 不合格（%s）時退回預設值",
      async (bad) => {
        await withConfig({ WEB_APP_URL: bad }, USER_ID);
        const m = lastReply().messages[0] as Flex;
        expect(buttonsOf(m.contents)[0].action.uri).toBe(URI);
      },
    );

    it("event.source 整個 undefined：不拋例外，仍回對應標題的訊息", async () => {
      const svc = new LineService(
        new ConfigService({}),
        dataService as never,
        traineeRepo as never,
        recordRepo as never,
        planRepo as never,
        courseRepo as never,
        {} as never,
      );
      await expect(
        svc.handleTextMessage({
          type: "message",
          replyToken: "rt",
          source: undefined,
          message: { type: "text", text: kind },
        } as never),
      ).resolves.toBeUndefined();
      const m = lastReply().messages[0] as Flex;
      expect(headerTitleOf(m.contents as never)).toBe(kind);
      expect(buttonsOf(m.contents as never)[0].action.uri).toBe(URI);
    });

    it.each([undefined, "", "Uabc", "U" + "D".repeat(32), "x?y=1", USER_ID])(
      "連結與 userId（%s）無關：一律是 ?entry=line，不含 socialId 與 undefined",
      async (userId) => {
        await withConfig({}, userId);
        const m = lastReply().messages[0] as Flex;
        const uri = buttonsOf(m.contents)[0].action.uri as string;
        expect(uri).toBe(URI);
        // 沒有 userId（undefined、空字串）也是對應標題的 openPageMessage，不是「找不到你的資料」
        expect(m.altText).toBe(kind);
        expect(headerTitleOf(m.contents as never)).toBe(kind);
        const json = JSON.stringify(m);
        expect(json).not.toContain("socialId");
        expect(json).not.toContain("undefined");
        if (userId) expect(json).not.toContain(userId);
      },
    );
  });

  describe("簽到 postback", () => {
    const WEEK = [
      DayOfWeek.Sunday,
      DayOfWeek.Monday,
      DayOfWeek.Tuesday,
      DayOfWeek.Wednesday,
      DayOfWeek.Thursday,
      DayOfWeek.Friday,
      DayOfWeek.Saturday,
    ];
    const plan = { id: 3, quota: 10, planType: "GroupFitness" };

    it("非今日課程：/otherDay/... 與 message「訓練簽到」；不寫入紀錄", async () => {
      // 固定為台北時間 2026-12-02（週三）；課程設為週四
      jest.useFakeTimers({
        now: Date.parse("2026-12-02T04:00:00Z"),
        doNotFake: ["nextTick", "setImmediate", "setTimeout", "setInterval"],
      });
      const today = dayjs().tz("Asia/Taipei").day();
      expect(today).toBe(3);
      const other = WEEK[4];
      traineeRepo.findOneBy.mockResolvedValue({ id: 1 });
      planRepo.findOne.mockResolvedValue(plan);
      courseRepo.findOneBy.mockResolvedValue({
        id: 9,
        name: "瑜珈",
        dayOfWeek: other,
        start: "19:00",
        end: "20:00",
      });
      await postback("/debut/3/9");
      const sent = lastReply();
      expect(sent.messages).toHaveLength(1);
      const m = sent.messages[0] as Flex;
      expect(m.altText).toBe("非今日課程");
      expect(headerTitleOf(m.contents)).toBe("提醒");
      const bullets = bulletsOf(m.contents);
      expect(bullets[0]).toBe("這不是今天的課程");
      expect(bullets[1]).toMatch(/^瑜珈 週. 19:00~20:00$/);
      expect(bullets[2]).toBe("確定要簽到這堂課嗎？");
      const bs = buttonsOf(m.contents);
      expect(bs.map((b) => b.action)).toEqual([
        { type: "postback", label: "確定簽到", data: "/otherDay/3/9" },
        { type: "message", label: "重新選課", text: "訓練簽到" },
      ]);
      expect(bs[0].color).toBe("#D32F2F");
      expect(bs[1].style).toBe("secondary");
      expect(db.saveCount).toBe(0);
      assertValidFlex(m as never);
    });

    it("重複簽到：/again/{plan}/{course}/{used}/{yyyymmdd}（danger）與 message「沒事了」（secondary）；不寫入紀錄", async () => {
      jest.useFakeTimers({
        now: Date.parse("2026-12-07T04:00:00Z"),
        doNotFake: ["nextTick", "setImmediate", "setTimeout", "setInterval"],
      });
      traineeRepo.findOneBy.mockResolvedValue({ id: 1 });
      planRepo.findOne.mockResolvedValue(plan);
      db.addRecord({
        trainingPlan: 3,
        createdDate: new Date("2026-12-07T01:00:00Z"),
      });
      await postback("/debut/3/0");
      const sent = lastReply();
      expect(sent.messages).toHaveLength(1);
      const m = sent.messages[0] as Flex;
      expect(m.altText).toBe("重複簽到");
      expect(bulletsOf(m.contents)).toEqual([
        "此課程今天已經簽到",
        "重複簽到會減少額度",
      ]);
      const bs = buttonsOf(m.contents);
      expect(bs.map((b) => b.action)).toEqual([
        {
          type: "postback",
          label: "了解，再簽到一次",
          data: "/again/3/0/1/20261207",
        },
        { type: "message", label: "沒事了", text: "沒事了" },
      ]);
      expect(bs[0]).toEqual(
        expect.objectContaining({ style: "primary", color: "#B71C1C" }),
      );
      expect(bs[1]).toEqual(
        expect.objectContaining({ style: "secondary", color: "#EEEEEE" }),
      );
      expect(db.saveCount).toBe(0);
      assertValidFlex(m as never);
    });

    it("簽到完成：寫入紀錄並回 1 則卡片，不呼叫 getProfile", async () => {
      traineeRepo.findOneBy.mockResolvedValue({ id: 1 });
      planRepo.findOne.mockResolvedValue(plan);
      await postback("/debut/3/0");
      expect(db.saveCount).toBe(1);
      expect(getProfile).not.toHaveBeenCalled();
      const sent = lastReply();
      expect(sent.messages).toHaveLength(1);
      const m = sent.messages[0] as Flex;
      expect(m.altText).toBe("簽到完成");
      expect(headerTitleOf(m.contents)).toBe("簽到完成");
      expect(bulletsOf(m.contents)[0]).toMatch(
        /^簽到時間：\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2}$/,
      );
      assertValidFlex(m as never);
    });

    it("日誌不輸出 userId，也不輸出 reply 回應（T13）", async () => {
      replyMessage.mockResolvedValue({ sentMessages: [{ id: "m1" }] });
      traineeRepo.findOneBy.mockResolvedValue({ id: 1 });
      planRepo.findOne.mockResolvedValue(plan);
      await postback("/debut/3/0");
      await text("個人資訊");
      const logged = JSON.stringify(logSpy.mock.calls);
      expect(logged).not.toContain(USER_ID);
      expect(logged).not.toContain("sentMessages");
    });

    it("簽到失敗：找不到計畫／找不到學員", async () => {
      traineeRepo.findOneBy.mockResolvedValue({ id: 1 });
      db.plans.delete(3);
      await postback("/debut/3/0");
      let m = lastReply().messages[0] as Flex;
      expect(m.altText).toBe("簽到失敗");
      expect(bulletsOf(m.contents)).toEqual(["找不到可用的訓練計畫"]);
      assertValidFlex(m as never);

      traineeRepo.findOneBy.mockResolvedValue(null);
      await postback("/debut/3/0");
      m = lastReply().messages[0] as Flex;
      expect(m.altText).toBe("簽到失敗");
      expect(bulletsOf(m.contents)).toEqual(["找不到你的資料"]);
      assertValidFlex(m as never);
    });
  });

  describe("產生報表", () => {
    const source = { type: "user", userId: USER_ID } as never;
    const upload = {
      label: "個人計畫簽到統計",
      url: "https://blob.test/x.pdf",
    };

    it("正常：1 則卡片，按鈕 uri 完全相等", async () => {
      dataService.generateMonthlySummaryPdfs.mockResolvedValue({
        month: "2026-10",
        uploads: [upload],
        failed: [],
      });
      await service.generateAndSendMonthlySummary("rt", source);
      const sent = lastReply();
      expect(sent.messages).toHaveLength(1);
      const m = sent.messages[0] as Flex;
      expect(m.altText).toBe("2026-10 簽到統計");
      expect(headerTitleOf(m.contents)).toBe("月度簽到統計");
      expect(bulletsOf(m.contents)).toEqual(["2026-10 月份"]);
      expect(buttonsOf(m.contents).map((b) => b.action)).toEqual([
        { type: "uri", label: `下載${upload.label}`, uri: upload.url },
      ]);
      assertValidFlex(m as never);
    });

    it("部分失敗：第 2 則為 text（內容不變），卡片本身不含失敗說明", async () => {
      dataService.generateMonthlySummaryPdfs.mockResolvedValue({
        month: "2026-10",
        uploads: [upload],
        failed: ["自由教練場租統計"],
      });
      await service.generateAndSendMonthlySummary("rt", source);
      const sent = lastReply();
      expect(sent.messages.map((m) => m.type)).toEqual(["flex", "text"]);
      expect(sent.messages[1].text).toBe(
        "以下報表產生失敗，請稍後再試：自由教練場租統計",
      );
      expect(bulletsOf(sent.messages[0].contents)).toEqual(["2026-10 月份"]);
    });

    it("uploads=[]：只送一則 text", async () => {
      dataService.generateMonthlySummaryPdfs.mockResolvedValue({
        month: "2026-10",
        uploads: [],
        failed: ["個人計畫簽到統計"],
      });
      await service.generateAndSendMonthlySummary("rt", source);
      const sent = lastReply();
      expect(sent.messages).toEqual([
        {
          type: "text",
          text: "以下報表產生失敗，請稍後再試：個人計畫簽到統計",
        },
      ]);
    });
  });

  describe("pushFlexMessage", () => {
    it("altText 空白時丟錯（嚴格行為）；呼叫端 altText 恆含「簽到統計」", async () => {
      await expect(
        service.pushFlexMessage(USER_ID, "  ", { type: "bubble" } as never),
      ).rejects.toThrow();
      expect(pushMessage).not.toHaveBeenCalled();
    });

    it("altText 經 toAltText：UTF-16 長度截斷至 400", async () => {
      await service.pushFlexMessage(USER_ID, "😀".repeat(500), {
        type: "bubble",
      } as never);
      const arg = pushMessage.mock.calls[0][0];
      expect(arg.to).toBe(USER_ID);
      expect(arg.messages[0].altText).toHaveLength(400);
    });
  });
});
