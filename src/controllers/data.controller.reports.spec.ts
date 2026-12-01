import { Logger } from "@nestjs/common";
import type { messagingApi } from "@line/bot-sdk";
import { headerTitleOf, textsOf } from "../utils/flex-test-helpers";
import { GUARDS_METADATA } from "@nestjs/common/constants";
import { registerSrcAlias } from "../../test/src-alias";
import { AdminGuard } from "../guards/admin.guard";
import { CronGuard } from "../guards/cron.guard";

registerSrcAlias();
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { DataController } = require("./data.controller") as {
  DataController: typeof import("./data.controller").DataController;
};

const guardsOf = (name: string): unknown =>
  Reflect.getMetadata(
    GUARDS_METADATA,
    Object.getOwnPropertyDescriptor(DataController.prototype, name)
      ?.value as object,
  );

const makeResponse = () => {
  const res = {
    set: jest.fn().mockReturnThis(),
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
    end: jest.fn(),
  };
  return res;
};

describe("DataController 報表出口（S2）", () => {
  let dataService: Record<string, jest.Mock>;
  let pdfService: Record<string, jest.Mock>;
  let controller: InstanceType<typeof DataController>;
  let errorLog: jest.SpyInstance;

  beforeEach(() => {
    dataService = {
      generateMonthlySummaryPdfs: jest.fn(),
      getMonthlySummary: jest.fn(),
      getGroupFitnessMonthlySummary: jest.fn(),
    };
    pdfService = {};
    controller = new DataController(
      dataService as never,
      pdfService as never,
      {} as never,
    );
    errorLog = jest
      .spyOn(Logger.prototype, "error")
      .mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it.each([
    ["regenerateReport", AdminGuard],
    ["getPrivateTrainingSummary", AdminGuard],
    ["getGroupFitnessSummary", AdminGuard],
    ["cronMonthlySummary", CronGuard],
    ["createCoach", AdminGuard],
    ["updateCoach", AdminGuard],
  ])("%s 的 Guard metadata 正確", (name, guard) => {
    expect(guardsOf(name)).toEqual([guard]);
  });

  it("iframe 版的 getMonthlySummary 已刪除", () => {
    expect(
      (DataController.prototype as unknown as Record<string, unknown>)
        .getMonthlySummary,
    ).toBeUndefined();
  });

  const secret = Object.assign(
    new Error("duplicate key value violates unique constraint (secret-detail)"),
    {
      code: "23505",
      constraint: "UQ_test",
      detail: "Key (socialId)=(U1234) already exists",
      parameters: ["U1234"],
      query: "INSERT INTO ...",
    },
  );

  it.each([
    ["regenerateReport", "regenerate"],
    ["getPrivateTrainingSummary", "privateTraining"],
    ["getGroupFitnessSummary", "groupFitness"],
    ["cronMonthlySummary", "cron"],
  ])(
    "%s 發生錯誤時只回固定訊息，log 只有 code / constraint",
    async (name, tag) => {
      dataService.generateMonthlySummaryPdfs.mockRejectedValue(secret);
      dataService.getMonthlySummary.mockRejectedValue(secret);
      dataService.getGroupFitnessMonthlySummary.mockRejectedValue(secret);
      const res = makeResponse();
      await (
        controller as unknown as Record<string, (r: unknown) => Promise<void>>
      )[name](res);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        status: "error",
        message: "伺服器發生錯誤，請稍後再試",
      });
      expect(errorLog).toHaveBeenCalledWith(
        `report:${tag} failed {"code":"23505","constraint":"UQ_test"}`,
      );
      const logged = JSON.stringify(errorLog.mock.calls);
      for (const leak of [
        "secret-detail",
        "U1234",
        "INSERT",
        "already exists",
      ]) {
        expect(logged).not.toContain(leak);
      }
    },
  );

  it("regenerateReport 不再自行設定 Cache-Control（由全域 middleware 設定 no-store, private）", async () => {
    dataService.generateMonthlySummaryPdfs.mockResolvedValue(null);
    const res = makeResponse();
    await controller.regenerateReport(res as never);
    expect(res.set).not.toHaveBeenCalledWith(
      "Cache-Control",
      expect.anything(),
    );
  });

  describe("部分 / 全部報表失敗的處理", () => {
    const ok = {
      month: "2026-10",
      uploads: [{ label: "個人計畫簽到統計", url: "https://blob.test/x.pdf" }],
    };

    it("regenerateReport：沒有任何成功的報表 → 500，不得回報「已產生」，帶 failed", async () => {
      dataService.generateMonthlySummaryPdfs.mockResolvedValue({
        month: "2026-10",
        uploads: [],
        failed: ["自由教練場租統計"],
      });
      const res = makeResponse();
      await controller.regenerateReport(res as never);
      expect(res.status).toHaveBeenCalledWith(500);
      const body = (res.json.mock.calls as unknown[][])[0][0] as {
        status: string;
        message: string;
        failed: string[];
      };
      expect(body.status).toBe("error");
      expect(body.message).not.toContain("已產生");
      expect(body.message).toContain("自由教練場租統計");
      expect(body.failed).toEqual(["自由教練場租統計"]);
      expect(errorLog).toHaveBeenCalledWith(
        'report:regenerate failed {"failed":["自由教練場租統計"]}',
      );
    });

    it("cronMonthlySummary：沒有任何成功的報表 → 500、帶 failed，且不推播", async () => {
      const push = jest.fn();
      controller = new DataController(
        dataService as never,
        pdfService as never,
        { pushFlexMessage: push } as never,
      );
      dataService.generateMonthlySummaryPdfs.mockResolvedValue({
        month: "2026-10",
        uploads: [],
        failed: ["自由教練場租統計"],
      });
      const res = makeResponse();
      await controller.cronMonthlySummary(res as never);
      expect(res.status).toHaveBeenCalledWith(500);
      expect((res.json.mock.calls as unknown[][])[0][0]).toMatchObject({
        status: "error",
        failed: ["自由教練場租統計"],
      });
      expect(push).not.toHaveBeenCalled();
      expect(errorLog).toHaveBeenCalledWith(
        'report:cron failed {"failed":["自由教練場租統計"]}',
      );
    });

    it("regenerateReport：部分失敗 → 回成功的部分並帶 failed；全部成功沒有 failed 欄位", async () => {
      dataService.generateMonthlySummaryPdfs.mockResolvedValue({
        ...ok,
        failed: ["團體課程簽到統計"],
      });
      const partial = makeResponse();
      await controller.regenerateReport(partial as never);
      expect(partial.status).not.toHaveBeenCalled();
      expect((partial.json.mock.calls as unknown[][])[0][0]).toMatchObject({
        status: "ok",
        failed: ["團體課程簽到統計"],
        uploads: ok.uploads,
      });

      dataService.generateMonthlySummaryPdfs.mockResolvedValue({
        ...ok,
        failed: [],
      });
      const full = makeResponse();
      await controller.regenerateReport(full as never);
      expect((full.json.mock.calls as unknown[][])[0][0]).not.toHaveProperty(
        "failed",
      );
    });

    it("cronMonthlySummary：部分失敗 → 推播內容附上與 LINE 相同的失敗說明，並只含成功的下載按鈕", async () => {
      const push = jest.fn().mockResolvedValue(undefined);
      controller = new DataController(
        dataService as never,
        pdfService as never,
        { pushFlexMessage: push } as never,
      );
      const original = process.env.MONTHLY_SUMMARY_TARGET_SOCIAL_ID;
      process.env.MONTHLY_SUMMARY_TARGET_SOCIAL_ID = "Utarget";
      dataService.generateMonthlySummaryPdfs.mockResolvedValue({
        ...ok,
        failed: ["自由教練場租統計"],
      });
      try {
        const res = makeResponse();
        await controller.cronMonthlySummary(res as never);
        expect(push).toHaveBeenCalledTimes(1);
        const [, altText, flex] = (push.mock.calls as unknown[][])[0] as [
          string,
          string,
          messagingApi.FlexBubble,
        ];
        const note = "以下報表產生失敗，請稍後再試：自由教練場租統計";
        expect(altText).toContain(note);
        expect(textsOf(flex.body)).toContain(note);
        expect(headerTitleOf(flex)).toBe("月度簽到統計");
        expect(flex.footer?.contents).toHaveLength(1);
        expect(res.status).not.toHaveBeenCalled();
      } finally {
        if (original === undefined)
          delete process.env.MONTHLY_SUMMARY_TARGET_SOCIAL_ID;
        else process.env.MONTHLY_SUMMARY_TARGET_SOCIAL_ID = original;
      }
    });

    it("cronMonthlySummary：全部成功時推播內容沒有失敗說明", async () => {
      const push = jest.fn().mockResolvedValue(undefined);
      controller = new DataController(
        dataService as never,
        pdfService as never,
        { pushFlexMessage: push } as never,
      );
      const original = process.env.MONTHLY_SUMMARY_TARGET_SOCIAL_ID;
      process.env.MONTHLY_SUMMARY_TARGET_SOCIAL_ID = "Utarget";
      dataService.generateMonthlySummaryPdfs.mockResolvedValue({
        ...ok,
        failed: [],
      });
      try {
        await controller.cronMonthlySummary(makeResponse() as never);
        const [, altText] = (push.mock.calls as unknown[][])[0] as [
          string,
          string,
        ];
        expect(altText).not.toContain("產生失敗");
      } finally {
        if (original === undefined)
          delete process.env.MONTHLY_SUMMARY_TARGET_SOCIAL_ID;
        else process.env.MONTHLY_SUMMARY_TARGET_SOCIAL_ID = original;
      }
    });

    it("cronMonthlySummary：沒有資料（null）→ 200", async () => {
      dataService.generateMonthlySummaryPdfs.mockResolvedValue(null);
      const res = makeResponse();
      await controller.cronMonthlySummary(res as never);
      expect(res.status).not.toHaveBeenCalled();
      expect(res.json).toHaveBeenCalledWith({
        status: "ok",
        message: "無上月簽到資料",
      });
    });
  });
});
