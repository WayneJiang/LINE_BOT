/* eslint-disable @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-member-access -- jest mock 的呼叫參數為 any */
import { ConfigService } from "@nestjs/config";
import { Logger } from "@nestjs/common";
import dayjs from "dayjs";
import utc from "dayjs/plugin/utc";
import timezone from "dayjs/plugin/timezone";
import { registerSrcAlias } from "../../test/src-alias";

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

const USER_ID = "U" + "e".repeat(32);
const URI = "https://managment-web.vercel.app/?entry=line";

const builder = (raw: unknown[][] = []) => {
  const queue = [...raw];
  const b: any = new Proxy(
    {},
    {
      get: (_t, prop: string) => {
        if (prop === "then") return undefined;
        if (prop === "getRawMany")
          return () => Promise.resolve(queue.shift() ?? []);
        return () => b;
      },
    },
  );
  return b;
};

const COMMANDS: [string, string][] = [
  ["checkin", "訓練簽到"],
  ["profile", "個人資訊"],
  ["admin", "管理頁面"],
  ["report", "產生報表"],
];

describe("LineService 選單指令：文字與 postback 一致", () => {
  let traineeRepo: { findOneBy: jest.Mock };
  let planRepo: { createQueryBuilder: jest.Mock };
  let dataService: {
    isActiveFounder: jest.Mock;
    generateMonthlySummaryPdfs: jest.Mock;
  };
  let service: InstanceType<typeof LineService>;
  let warn: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, "log").mockImplementation();
    warn = jest
      .spyOn(Logger.prototype, "warn")
      .mockImplementation(() => undefined);
    traineeRepo = { findOneBy: jest.fn().mockResolvedValue(null) };
    planRepo = { createQueryBuilder: jest.fn().mockReturnValue(builder()) };
    dataService = {
      isActiveFounder: jest.fn().mockResolvedValue(true),
      generateMonthlySummaryPdfs: jest.fn().mockResolvedValue({
        month: "2026-10",
        uploads: [{ label: "報表", url: "https://blob.test/x.pdf" }],
        failed: [],
      }),
    };
    replyMessage.mockResolvedValue({});
    showLoadingAnimation.mockResolvedValue({});
    service = new LineService(
      new ConfigService({}),
      dataService as never,
      traineeRepo as never,
      {} as never,
      planRepo as never,
      {} as never,
      {} as never,
    );
  });
  afterEach(() => jest.restoreAllMocks());

  const source = { type: "user", userId: USER_ID };
  const text = (t: string, src: unknown = source) =>
    service.handleTextMessage({
      type: "message",
      replyToken: "rt",
      source: src,
      message: { type: "text", text: t },
    } as never);
  const postback = (data: string, src: unknown = source) =>
    service.handleMenuPostback({
      type: "postback",
      replyToken: "rt",
      source: src,
      postback: { data },
    } as never);

  const run = async (via: "text" | "postback", cmd: string) => {
    const label = COMMANDS.find(([c]) => c === cmd)?.[1] ?? "";
    jest.clearAllMocks();
    replyMessage.mockResolvedValue({});
    showLoadingAnimation.mockResolvedValue({});
    if (via === "text") await text(label);
    else await postback(`menu:${cmd}`);
    return {
      loading: showLoadingAnimation.mock.calls,
      reply: replyMessage.mock.calls,
      profile: getProfile.mock.calls.length,
    };
  };

  describe.each(COMMANDS)("%s", (cmd) => {
    it("showLoadingAnimation 與 replyMessage 兩條路徑相同，且不呼叫 getProfile", async () => {
      const a = await run("text", cmd);
      const b = await run("postback", cmd);
      expect(b.loading).toEqual([[{ chatId: USER_ID, loadingSeconds: 10 }]]);
      expect(b.loading).toEqual(a.loading);
      expect(b.reply).toEqual(a.reply);
      expect(b.reply.length).toBeGreaterThan(0);
      expect(a.profile).toBe(0);
      expect(b.profile).toBe(0);
    });
  });

  it.each(["profile", "admin"])("%s 的連結不含 userId", async (cmd) => {
    const r = await run("postback", cmd);
    const json = JSON.stringify(r.reply);
    expect(json).toContain(URI);
    expect(json).not.toContain(USER_ID);
  });

  describe("checkin 三種狀態", () => {
    it("無 Trainee：noProfile，以 source.userId 查詢", async () => {
      const a = await run("text", "checkin");
      const b = await run("postback", "checkin");
      expect(b.reply).toEqual(a.reply);
      expect(traineeRepo.findOneBy).toHaveBeenCalledWith({
        socialId: USER_ID,
      });
    });

    it("有 Trainee 無計畫", async () => {
      traineeRepo.findOneBy.mockResolvedValue({ id: 1 });
      planRepo.createQueryBuilder.mockImplementation(() => builder([[], []]));
      const a = await run("text", "checkin");
      const b = await run("postback", "checkin");
      expect(b.reply).toEqual(a.reply);
      expect(b.reply).toHaveLength(1);
    });

    it("有 Trainee 有計畫：carousel 含 /debut/ postback", async () => {
      traineeRepo.findOneBy.mockResolvedValue({ id: 1 });
      planRepo.createQueryBuilder.mockImplementation(() =>
        builder([
          [
            {
              id: 7,
              planType: "PrivateTraining",
              coach: "C",
              remainingQuota: 3,
            },
          ],
          [],
        ]),
      );
      const a = await run("text", "checkin");
      const b = await run("postback", "checkin");
      expect(b.reply).toEqual(a.reply);
      expect(JSON.stringify(b.reply)).toContain("/debut/7/0");
    });
  });

  describe("report 權限", () => {
    it("Founder 產生報表一次", async () => {
      await postback("menu:report");
      expect(dataService.generateMonthlySummaryPdfs).toHaveBeenCalledTimes(1);
    });

    it("非 Founder 被拒且不產生報表", async () => {
      dataService.isActiveFounder.mockResolvedValue(false);
      await postback("menu:report");
      expect(dataService.isActiveFounder).toHaveBeenCalledWith(USER_ID);
      expect(dataService.generateMonthlySummaryPdfs).not.toHaveBeenCalled();
      expect(JSON.stringify(replyMessage.mock.calls)).toContain(
        "此功能僅限管理者使用",
      );
    });

    it.each(["group", "room"])("source.type 為 %s 被拒，不查 DB", async (t) => {
      await postback("menu:report", { type: t, userId: USER_ID });
      expect(dataService.isActiveFounder).not.toHaveBeenCalled();
      expect(JSON.stringify(replyMessage.mock.calls)).toContain(
        "請於一對一聊天中使用此功能",
      );
    });

    it("userId 格式不符被拒，不查 DB", async () => {
      await postback("menu:report", { type: "user", userId: "bad" });
      expect(dataService.isActiveFounder).not.toHaveBeenCalled();
      expect(dataService.generateMonthlySummaryPdfs).not.toHaveBeenCalled();
    });

    it("isActiveFounder 拋錯：固定失敗訊息，之後仍可再產生", async () => {
      dataService.isActiveFounder.mockRejectedValueOnce(new Error("db"));
      await postback("menu:report");
      expect(JSON.stringify(replyMessage.mock.calls)).toContain(
        "報表產生失敗，請稍後再試",
      );
      expect(dataService.generateMonthlySummaryPdfs).not.toHaveBeenCalled();
      await postback("menu:report");
      expect(dataService.generateMonthlySummaryPdfs).toHaveBeenCalledTimes(1);
    });

    /** 讓 generateMonthlySummaryPdfs 卡住，started 在它被呼叫時 resolve */
    const holdReport = () => {
      let release!: () => void;
      let markStarted!: () => void;
      const started = new Promise<void>((r) => (markStarted = r));
      dataService.generateMonthlySummaryPdfs.mockImplementation(() => {
        markStarted();
        return new Promise((resolve) => {
          release = () =>
            resolve({ month: "2026-10", uploads: [], failed: [] });
        });
      });
      return { started, release: () => release() };
    };
    const BUSY = "報表產生中，請稍候";
    const replyTexts = (): string[] =>
      replyMessage.mock.calls.map(
        (c) =>
          (c[0] as { messages: { text?: string }[] }).messages[0].text ?? "",
      );

    it("單飛鎖跨路徑與連點：只產生一次，每個被擋下的請求各收到產生中", async () => {
      const { started, release } = holdReport();
      const first = postback("menu:report");
      await started;
      await text("產生報表");
      await postback("menu:report");
      expect(replyTexts()).toEqual([BUSY, BUSY]);
      release();
      await first;
      expect(dataService.generateMonthlySummaryPdfs).toHaveBeenCalledTimes(1);
    });

    it("反方向：文字「產生報表」先拿到鎖，menu:report 被擋下", async () => {
      const { started, release } = holdReport();
      const first = text("產生報表");
      await started;
      await postback("menu:report");
      expect(replyTexts()).toEqual([BUSY]);
      release();
      await first;
      expect(dataService.generateMonthlySummaryPdfs).toHaveBeenCalledTimes(1);
    });

    it("menu:report 產生報表拋錯：回固定失敗訊息並釋放鎖", async () => {
      dataService.generateMonthlySummaryPdfs.mockRejectedValueOnce(
        new Error("boom"),
      );
      await postback("menu:report");
      expect(JSON.stringify(replyMessage.mock.calls)).toContain(
        "報表產生失敗，請稍後再試",
      );
      expect(JSON.stringify(replyMessage.mock.calls)).not.toContain("boom");
      replyMessage.mockClear();
      await postback("menu:report");
      expect(dataService.generateMonthlySummaryPdfs).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(replyMessage.mock.calls)).not.toContain(
        "報表產生中",
      );
    });

    it("文字「產生報表」的非 Founder 也被拒絕", async () => {
      dataService.isActiveFounder.mockResolvedValue(false);
      await text("產生報表");
      expect(JSON.stringify(replyMessage.mock.calls)).toContain(
        "此功能僅限管理者使用",
      );
      expect(dataService.generateMonthlySummaryPdfs).not.toHaveBeenCalled();
    });

    it("非 Founder 帶任何形式的 data 都不產生報表", async () => {
      dataService.isActiveFounder.mockResolvedValue(false);
      await postback("menu:report");
      await postback("menu:report|founder=1");
      expect(dataService.generateMonthlySummaryPdfs).not.toHaveBeenCalled();
    });
  });

  describe("未知 data", () => {
    it.each(["menu:unknown", "menu:", "menu:report "])(
      "%s：不做任何事，只記一行不含 data 與 userId 的 warn",
      async (data) => {
        const spy = jest.spyOn(service, "handlePostBack");
        await expect(postback(data)).resolves.toBeUndefined();
        expect(showLoadingAnimation).not.toHaveBeenCalled();
        expect(getProfile).not.toHaveBeenCalled();
        expect(replyMessage).not.toHaveBeenCalled();
        expect(traineeRepo.findOneBy).not.toHaveBeenCalled();
        expect(planRepo.createQueryBuilder).not.toHaveBeenCalled();
        expect(dataService.isActiveFounder).not.toHaveBeenCalled();
        expect(dataService.generateMonthlySummaryPdfs).not.toHaveBeenCalled();
        expect(spy).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledTimes(1);
        const logged = JSON.stringify(warn.mock.calls);
        expect(warn.mock.calls[0]).toEqual(["line:menu ignored-unknown"]);
        expect(logged).not.toContain(data);
        expect(logged).not.toContain(USER_ID);
      },
    );
  });

  it.each([
    ["profile", "個人資訊"],
    ["admin", "管理頁面"],
  ])("%s 的回覆包含「%s」", async (cmd, title) => {
    await postback(`menu:${cmd}`);
    expect(JSON.stringify(replyMessage.mock.calls)).toContain(title);
  });

  it("非文字訊息（sticker）：不顯示載入動畫、不回覆、不查 repository", async () => {
    await service.handleTextMessage({
      type: "message",
      replyToken: "rt",
      source,
      message: { type: "sticker" },
    } as never);
    expect(showLoadingAnimation).not.toHaveBeenCalled();
    expect(replyMessage).not.toHaveBeenCalled();
    expect(traineeRepo.findOneBy).not.toHaveBeenCalled();
    expect(planRepo.createQueryBuilder).not.toHaveBeenCalled();
  });

  it.each(["你好", "訓練簽到 ", "constructor"])(
    "非指令文字「%s」：不顯示載入動畫、不回覆、不查 repository",
    async (t) => {
      await text(t);
      expect(showLoadingAnimation).not.toHaveBeenCalled();
      expect(replyMessage).not.toHaveBeenCalled();
      expect(traineeRepo.findOneBy).not.toHaveBeenCalled();
      expect(planRepo.createQueryBuilder).not.toHaveBeenCalled();
      expect(dataService.isActiveFounder).not.toHaveBeenCalled();
    },
  );

  describe("showLoadingAnimation 失敗（模擬 429）不影響指令", () => {
    describe.each(COMMANDS)("%s", (cmd) => {
      it.each(["text", "postback"] as const)("經由 %s", async (via) => {
        const ok = await run(via, cmd);
        dataService.isActiveFounder.mockClear();
        warn.mockClear();
        jest.clearAllMocks();
        replyMessage.mockResolvedValue({});
        showLoadingAnimation.mockRejectedValue(
          Object.assign(new Error("429"), { statusCode: 429 }),
        );
        const label = COMMANDS.find(([c]) => c === cmd)?.[1] ?? "";
        if (via === "text") await text(label);
        else await postback(`menu:${cmd}`);
        expect(showLoadingAnimation).toHaveBeenCalledTimes(1);
        expect(replyMessage.mock.calls).toEqual(ok.reply);
        if (cmd === "report") {
          expect(dataService.isActiveFounder).toHaveBeenCalledWith(USER_ID);
        }
        expect(warn).toHaveBeenCalledWith("line:loading failed");
        expect(JSON.stringify(warn.mock.calls)).not.toContain(USER_ID);
      });
    });

    it("report 在載入動畫失敗時，非 Founder 仍被拒絕", async () => {
      showLoadingAnimation.mockRejectedValue(new Error("429"));
      dataService.isActiveFounder.mockResolvedValue(false);
      await postback("menu:report");
      expect(dataService.generateMonthlySummaryPdfs).not.toHaveBeenCalled();
      expect(JSON.stringify(replyMessage.mock.calls)).toContain(
        "此功能僅限管理者使用",
      );
    });
  });

  it("合法 menu: data 不會呼叫 handlePostBack", async () => {
    const spy = jest.spyOn(service, "handlePostBack");
    for (const [cmd] of COMMANDS) await postback(`menu:${cmd}`);
    expect(spy).not.toHaveBeenCalled();
  });
});
