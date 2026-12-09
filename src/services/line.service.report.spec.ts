/* eslint-disable @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-member-access -- jest mock 的呼叫參數為 any */
import { ConfigService } from "@nestjs/config";
import { Logger } from "@nestjs/common";
import { HTTPFetchError } from "@line/bot-sdk";
import { registerSrcAlias } from "../../test/src-alias";
import { CoachType } from "../enums/enum-constant";

const replyMessage = jest.fn();
const pushMessage = jest.fn();
jest.mock("@line/bot-sdk", () => ({
  ...jest.requireActual("@line/bot-sdk"),
  messagingApi: {
    MessagingApiClient: jest.fn().mockImplementation(() => ({
      replyMessage: (...a: unknown[]) => replyMessage(...a),
      pushMessage: (...a: unknown[]) => pushMessage(...a),
    })),
  },
}));

registerSrcAlias();
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { LineService } = require("./line.service") as {
  LineService: typeof import("./line.service").LineService;
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { DataService } = require("./data.service") as {
  DataService: typeof import("./data.service").DataService;
};

const USER_ID = "U" + "c".repeat(32);

describe("LINE「產生報表」只限 Founder（S4）", () => {
  let coachRepo: { exists: jest.Mock };
  let dataService: InstanceType<typeof DataService>;
  let generate: jest.SpyInstance;
  let service: InstanceType<typeof LineService>;

  beforeEach(() => {
    jest.clearAllMocks();
    coachRepo = { exists: jest.fn() };
    dataService = new DataService(
      null,
      coachRepo as never,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
    );
    generate = jest
      .spyOn(dataService, "generateMonthlySummaryPdfs")
      .mockResolvedValue({
        month: "2026-10",
        uploads: [
          { label: "個人計畫簽到統計", url: "https://blob.test/x.pdf" },
        ],
        failed: [],
      });
    service = new LineService(
      new ConfigService({}),
      dataService,
      null,
      null,
      null,
      null,
      null as never,
    );
  });

  const lastText = (): string =>
    (
      replyMessage.mock.calls[replyMessage.mock.calls.length - 1]?.[0] as {
        messages: { type: string; text?: string }[];
      }
    ).messages[0].text ?? "";

  it("有效的 Founder 可以產生報表", async () => {
    coachRepo.exists.mockResolvedValue(true);
    await service.generateAndSendMonthlySummary("rt", {
      type: "user",
      userId: USER_ID,
    } as never);
    expect(coachRepo.exists).toHaveBeenCalledWith({
      where: { socialId: USER_ID, coachType: CoachType.Founder },
    });
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("Team / Partner / 已軟刪除的 Founder / 非 Coach（查不到有效 Founder）被拒，且不產生報表", async () => {
    coachRepo.exists.mockResolvedValue(false);
    await service.generateAndSendMonthlySummary("rt", {
      type: "user",
      userId: USER_ID,
    } as never);
    expect(generate).not.toHaveBeenCalled();
    expect(lastText()).toBe("此功能僅限管理者使用");
  });

  it("查詢條件只看 Founder（Team、Partner 不會通過）", async () => {
    coachRepo.exists.mockResolvedValue(false);
    await service.generateAndSendMonthlySummary("rt", {
      type: "user",
      userId: USER_ID,
    } as never);
    const arg = coachRepo.exists.mock.calls[0][0] as {
      where: { coachType: CoachType };
    };
    expect(arg.where.coachType).toBe(CoachType.Founder);
  });

  it.each([undefined, "", " ", "U123", "u" + "c".repeat(32)])(
    "userId 格式錯誤（%p）→ 拒絕，且不查 DB",
    async (userId) => {
      await service.generateAndSendMonthlySummary("rt", {
        type: "user",
        userId,
      } as never);
      expect(coachRepo.exists).not.toHaveBeenCalled();
      expect(generate).not.toHaveBeenCalled();
      expect(lastText()).toBe("此功能僅限管理者使用");
    },
  );

  it("群組 / 聊天室維持既有行為", async () => {
    await service.generateAndSendMonthlySummary("rt", {
      type: "group",
      groupId: "G1",
      userId: USER_ID,
    } as never);
    expect(generate).not.toHaveBeenCalled();
    expect(coachRepo.exists).not.toHaveBeenCalled();
    expect(lastText()).toBe("請於一對一聊天中使用此功能");
  });

  it("聊天室（room）來源維持既有行為", async () => {
    await service.generateAndSendMonthlySummary("rt", {
      type: "room",
      roomId: "R1",
      userId: USER_ID,
    } as never);
    expect(generate).not.toHaveBeenCalled();
    expect(coachRepo.exists).not.toHaveBeenCalled();
    expect(lastText()).toBe("請於一對一聊天中使用此功能");
  });

  it("source 為 undefined 時不 throw，也不查 DB", async () => {
    await service.generateAndSendMonthlySummary("rt", undefined as never);
    expect(coachRepo.exists).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
  });

  it("部分報表失敗時，在訊息中加註失敗的報表（B6）", async () => {
    coachRepo.exists.mockResolvedValue(true);
    generate.mockResolvedValueOnce({
      month: "2026-10",
      uploads: [{ label: "個人計畫簽到統計", url: "https://blob.test/x.pdf" }],
      failed: ["自由教練場租統計"],
    });
    await service.generateAndSendMonthlySummary("rt", {
      type: "user",
      userId: USER_ID,
    } as never);
    const messages = (
      replyMessage.mock.calls[replyMessage.mock.calls.length - 1][0] as {
        messages: { type: string; text?: string }[];
      }
    ).messages;
    expect(messages.map((m) => m.type)).toEqual(["flex", "text"]);
    expect(messages[1].text).toContain("自由教練場租統計");
  });

  it("只有失敗的報表時，回覆失敗說明而不是空的 Flex（B6）", async () => {
    coachRepo.exists.mockResolvedValue(true);
    generate.mockResolvedValueOnce({
      month: "2026-10",
      uploads: [],
      failed: ["自由教練場租統計"],
    });
    await service.generateAndSendMonthlySummary("rt", {
      type: "user",
      userId: USER_ID,
    } as never);
    expect(lastText()).toContain("自由教練場租統計");
  });
});

// T3：錯誤處理、reply／push（R3）、單飛鎖、逾時
describe("LINE「產生報表」錯誤處理（T3）", () => {
  let coachRepo: { exists: jest.Mock };
  let generate: jest.SpyInstance;
  let service: InstanceType<typeof LineService>;
  let warn: jest.SpyInstance;
  let error: jest.SpyInstance;

  // 假 ID／網址在執行期才組出
  const FAKE_ID = "U" + "a".repeat(32);
  const FAKE_URL = "https://" + "secret-host" + ".invalid/path";
  const source = { type: "user", userId: USER_ID } as never;

  const okResult = {
    month: "2026-10",
    uploads: [{ label: "個人計畫簽到統計", url: "https://blob.test/x.pdf" }],
    failed: [],
  };

  const fetchErr = (status: number, body: string) =>
    new HTTPFetchError("request failed", {
      status,
      statusText: "x",
      headers: new Headers(),
      body,
    } as never);
  const invalidToken = () =>
    fetchErr(400, JSON.stringify({ message: "Invalid reply token" }));

  const logs = (): string =>
    [...(warn.mock.calls as string[][]), ...(error.mock.calls as string[][])]
      .map((c) => c[0])
      .join("\n");

  beforeEach(() => {
    jest.clearAllMocks();
    replyMessage.mockReset();
    pushMessage.mockReset();
    replyMessage.mockResolvedValue({});
    pushMessage.mockResolvedValue({});
    warn = jest.spyOn(Logger.prototype, "warn").mockImplementation();
    error = jest.spyOn(Logger.prototype, "error").mockImplementation();
    coachRepo = { exists: jest.fn().mockResolvedValue(true) };
    const dataService = new DataService(
      null,
      coachRepo as never,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
    );
    generate = jest
      .spyOn(dataService, "generateMonthlySummaryPdfs")
      .mockResolvedValue(okResult);
    service = new LineService(
      new ConfigService({}),
      dataService,
      null,
      null,
      null,
      null,
      null as never,
    );
  });

  afterEach(() => {
    jest.useRealTimers();
    warn.mockRestore();
    error.mockRestore();
  });

  const callsOf = (fn: jest.Mock): unknown[][] => fn.mock.calls as unknown[][];
  const firstText = (call: unknown[]): string =>
    (call[0] as { messages: { text?: string }[] }).messages[0].text ?? "";

  describe("reply／push 路徑（R3）", () => {
    it("reply 成功：不 push", async () => {
      await service.generateAndSendMonthlySummary("rt", source);
      expect(replyMessage).toHaveBeenCalledTimes(1);
      expect(pushMessage).not.toHaveBeenCalled();
    });

    it("reply token 逾時 → 再確認 Founder → push 相同訊息；log 不含 ID", async () => {
      replyMessage.mockRejectedValueOnce(invalidToken());
      await service.generateAndSendMonthlySummary("rt", source);
      // 驗證 Founder 一次、push 前再驗一次
      // 驗證一次、reply 前一次、push 前一次
      expect(coachRepo.exists).toHaveBeenCalledTimes(3);
      expect(pushMessage).toHaveBeenCalledTimes(1);
      const pushed = pushMessage.mock.calls[0][0] as {
        to: string;
        messages: unknown;
      };
      expect(pushed.to).toBe(USER_ID);
      expect(pushed.messages).toEqual(
        (replyMessage.mock.calls[0][0] as { messages: unknown }).messages,
      );
      expect(logs()).not.toContain(USER_ID);
    });

    it("push 前重新確認時已不是 Founder：不 push，記錄 skipped", async () => {
      replyMessage.mockRejectedValueOnce(invalidToken());
      coachRepo.exists
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false);
      await service.generateAndSendMonthlySummary("rt", source);
      expect(pushMessage).not.toHaveBeenCalled();
      expect(logs()).toContain('report:line delivery skipped {"stage":"push"}');
    });

    it("reply 前重新確認時已不是 Founder：不 reply、不 push，也不送出報表內容", async () => {
      coachRepo.exists.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      await service.generateAndSendMonthlySummary("rt", source);
      expect(replyMessage).not.toHaveBeenCalled();
      expect(pushMessage).not.toHaveBeenCalled();
      expect(logs()).toContain(
        'report:line delivery skipped {"stage":"reply"}',
      );
    });

    it("重新確認 Founder 時查詢出錯：不送出任何內容，log 只有分類代碼、不含 ID", async () => {
      coachRepo.exists
        .mockResolvedValueOnce(true)
        .mockRejectedValueOnce(
          Object.assign(new Error(`db ${FAKE_ID}`), { code: "57P01" }),
        );
      await service.generateAndSendMonthlySummary("rt", source);
      expect(replyMessage).not.toHaveBeenCalled();
      expect(pushMessage).not.toHaveBeenCalled();
      expect(logs()).toContain("report:line founder-check failed");
      expect(logs()).toContain('"stage":"reply"');
      expect(logs()).toContain("57P01");
      expect(logs()).not.toContain(FAKE_ID);
      expect(logs()).not.toContain(USER_ID);
    });

    it("進入單飛鎖之前的 Founder 檢查出錯：回失敗訊息、log 不含 userId，而且沒有上鎖", async () => {
      coachRepo.exists.mockRejectedValueOnce(
        Object.assign(new Error(`db ${FAKE_ID}`), { code: "57P01" }),
      );
      await service.generateAndSendMonthlySummary("rt1", source);
      expect(firstText(callsOf(replyMessage)[0])).toBe(
        "報表產生失敗，請稍後再試",
      );
      expect(generate).not.toHaveBeenCalled();
      expect(logs()).toContain('"stage":"authorize"');
      expect(logs()).toContain("57P01");
      expect(logs()).not.toContain(FAKE_ID);
      expect(logs()).not.toContain(USER_ID);
      // 沒有上鎖：下一個請求可以正常產生
      await service.generateAndSendMonthlySummary("rt2", source);
      expect(generate).toHaveBeenCalledTimes(1);
    });

    it("push 失敗（429）：只記錄 status，不拋錯", async () => {
      replyMessage.mockRejectedValueOnce(invalidToken());
      pushMessage.mockRejectedValueOnce(
        fetchErr(429, "rate limited " + FAKE_ID),
      );
      await expect(
        service.generateAndSendMonthlySummary("rt", source),
      ).resolves.toBeUndefined();
      expect(logs()).toContain("report:line push failed");
      expect(logs()).toContain('"status":429');
      expect(logs()).not.toContain(FAKE_ID);
      expect(logs()).not.toContain("rate limited");
    });

    it.each([
      ["status 500", () => fetchErr(500, '{"message":"Invalid reply token"}')],
      ["400 但 message 不同", () => fetchErr(400, '{"message":"Bad"}')],
      ["body 不是 JSON", () => fetchErr(400, "oops")],
    ])("非逾時的錯誤（%s）不 push", async (_n, make) => {
      replyMessage.mockRejectedValueOnce(make());
      await expect(
        service.generateAndSendMonthlySummary("rt", source),
      ).resolves.toBeUndefined();
      expect(pushMessage).not.toHaveBeenCalled();
      expect(logs()).toContain("report:line reply failed");
    });
  });

  describe("safeReply", () => {
    it.each([
      ["群組", { type: "group", groupId: "G1", userId: USER_ID }],
      ["非 Founder", { type: "user", userId: USER_ID }],
    ])(
      "%s 的固定回覆送出失敗：不拋錯、不 push，log 只有 status",
      async (name, src) => {
        if (name === "非 Founder") coachRepo.exists.mockResolvedValue(false);
        replyMessage.mockRejectedValueOnce(invalidToken());
        await expect(
          service.generateAndSendMonthlySummary("rt", src as never),
        ).resolves.toBeUndefined();
        expect(pushMessage).not.toHaveBeenCalled();
        expect(logs()).toContain("report:line safe-reply failed");
        expect(logs()).toContain('"status":400');
        expect(logs()).not.toContain("Invalid reply token");
      },
    );

    it("「報表產生中」回覆送出失敗：不拋錯", async () => {
      let release: (v: typeof okResult) => void = () => undefined;
      generate.mockReturnValueOnce(new Promise((r) => (release = r)));
      const first = service.generateAndSendMonthlySummary("rt1", source);
      await new Promise((r) => setImmediate(r));
      replyMessage.mockRejectedValueOnce(fetchErr(500, "x"));
      await expect(
        service.generateAndSendMonthlySummary("rt2", source),
      ).resolves.toBeUndefined();
      expect(logs()).toContain("report:line safe-reply failed");
      release(okResult);
      await first;
    });
  });

  describe("產生失敗", () => {
    it("回覆固定文字；log 不含假 ID、網址與 message", async () => {
      generate.mockRejectedValueOnce(
        Object.assign(new Error(`failed for ${FAKE_ID} at ${FAKE_URL}`), {
          code: "ECONNRESET",
          status: 502,
        }),
      );
      await service.generateAndSendMonthlySummary("rt", source);
      expect(firstText(callsOf(replyMessage)[0])).toBe(
        "報表產生失敗，請稍後再試",
      );
      const all = logs();
      expect(all).toContain("report:line failed");
      expect(all).toContain('"status":502');
      expect(all).not.toContain(FAKE_ID);
      expect(all).not.toContain(FAKE_URL);
      expect(all).not.toContain("failed for");
    });

    it("失敗後鎖已釋放", async () => {
      generate.mockRejectedValueOnce(new Error("x"));
      await service.generateAndSendMonthlySummary("rt", source);
      await service.generateAndSendMonthlySummary("rt", source);
      expect(generate).toHaveBeenCalledTimes(2);
    });

    it("失敗訊息遇到 reply token 逾時時改用 push", async () => {
      generate.mockRejectedValueOnce(new Error("x"));
      replyMessage.mockRejectedValueOnce(invalidToken());
      await service.generateAndSendMonthlySummary("rt", source);
      expect(firstText(callsOf(pushMessage)[0])).toBe(
        "報表產生失敗，請稍後再試",
      );
    });
  });

  describe("沒有可送出的內容與組訊息失敗", () => {
    it("沒有任何成功的報表，也沒有失敗清單：不送空字串，改送失敗訊息", async () => {
      generate.mockResolvedValueOnce({
        month: "2026-10",
        uploads: [],
        failed: [],
      });
      await service.generateAndSendMonthlySummary("rt", source);
      expect(firstText(callsOf(replyMessage)[0])).toBe(
        "報表產生失敗，請稍後再試",
      );
    });

    it("組訊息時出錯（例如 uploads 格式異常）：安全 log，並回失敗訊息", async () => {
      generate.mockResolvedValueOnce({
        month: "2026-10",
        uploads: [null],
        failed: [],
      } as never);
      await service.generateAndSendMonthlySummary("rt", source);
      expect(firstText(callsOf(replyMessage)[0])).toBe(
        "報表產生失敗，請稍後再試",
      );
      expect(logs()).toContain("report:line failed");
      expect(logs()).toContain('"errorName":"TypeError"');
    });

    it("失敗 log 的錯誤類型只在名稱符合白名單時輸出，且不含 message", async () => {
      const bad = Object.assign(new Error(`oops ${FAKE_ID}`), {
        name: `Bad Name ${FAKE_ID}`,
      });
      generate.mockRejectedValueOnce(bad);
      await service.generateAndSendMonthlySummary("rt", source);
      expect(logs()).not.toContain("errorName");
      expect(logs()).not.toContain("oops");
      expect(logs()).not.toContain(FAKE_ID);
    });
  });

  describe("逾時", () => {
    it("120 秒後回覆失敗訊息、釋放鎖，下一個請求可正常開始", async () => {
      jest.useFakeTimers();
      generate.mockReturnValueOnce(new Promise(() => undefined));
      const p = service.generateAndSendMonthlySummary("rt1", source);
      await jest.advanceTimersByTimeAsync(119_000);
      expect(replyMessage).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1_000);
      await p;
      expect(firstText(callsOf(replyMessage)[0])).toBe(
        "報表產生失敗，請稍後再試",
      );
      expect(logs()).toContain('"timeout":true');

      await service.generateAndSendMonthlySummary("rt2", source);
      expect(generate).toHaveBeenCalledTimes(2);
      expect(replyMessage.mock.calls[1][0]).toMatchObject({
        messages: [{ type: "flex" }],
      });
    });
  });

  describe("並發", () => {
    it("3 個 Founder 請求：只產生一次，第 2、3 個收到「報表產生中，請稍候」", async () => {
      let release: (v: typeof okResult) => void = () => undefined;
      generate.mockReturnValueOnce(new Promise((r) => (release = r)));
      const all = Promise.all([
        service.generateAndSendMonthlySummary("rt1", source),
        service.generateAndSendMonthlySummary("rt2", source),
        service.generateAndSendMonthlySummary("rt3", source),
      ]);
      await new Promise((r) => setImmediate(r));
      release(okResult);
      await all;
      expect(generate).toHaveBeenCalledTimes(1);
      const byToken = (t: string) =>
        replyMessage.mock.calls.find(
          (c) => (c[0] as { replyToken: string }).replyToken === t,
        );
      expect(firstText(byToken("rt2") as unknown[])).toBe("報表產生中，請稍候");
      expect(firstText(byToken("rt3") as unknown[])).toBe("報表產生中，請稍候");
      expect(
        (byToken("rt1")?.[0] as { messages: { type: string }[] }).messages[0]
          .type,
      ).toBe("flex");
    });

    it("成功後鎖釋放，下一個請求可再產生", async () => {
      await service.generateAndSendMonthlySummary("rt1", source);
      await service.generateAndSendMonthlySummary("rt2", source);
      expect(generate).toHaveBeenCalledTimes(2);
    });

    it("非 Founder 與群組來源不會取得也不會釋放鎖", async () => {
      let release: (v: typeof okResult) => void = () => undefined;
      generate.mockReturnValueOnce(new Promise((r) => (release = r)));
      const first = service.generateAndSendMonthlySummary("rt1", source);
      await new Promise((r) => setImmediate(r));

      // 進行中送出非 Founder 與群組請求
      coachRepo.exists.mockResolvedValueOnce(false);
      await service.generateAndSendMonthlySummary("rt2", source);
      await service.generateAndSendMonthlySummary("rt3", {
        type: "group",
        groupId: "G1",
        userId: USER_ID,
      } as never);
      expect(generate).toHaveBeenCalledTimes(1);

      // 鎖仍然存在：Founder 的新請求被擋下
      await service.generateAndSendMonthlySummary("rt4", source);
      const calls = replyMessage.mock.calls as unknown[][];
      const last = calls[calls.length - 1];
      expect(firstText(last)).toBe("報表產生中，請稍候");
      expect(generate).toHaveBeenCalledTimes(1);

      release(okResult);
      await first;
    });
  });
});
