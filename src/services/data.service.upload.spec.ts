/* eslint-disable @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-member-access -- jest mock 的呼叫參數為 any */
import { Logger } from "@nestjs/common";
import { registerSrcAlias } from "../../test/src-alias";
import { BLOB_LIST_MAX_PAGES } from "../utils/blob-list";

const put = jest.fn();
const list = jest.fn();
const del = jest.fn();
jest.mock("@vercel/blob", () => ({
  put: (...a: unknown[]) => put(...a),
  list: (...a: unknown[]) => list(...a),
  del: (...a: unknown[]) => del(...a),
}));

registerSrcAlias();
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { DataService } = require("./data.service") as {
  DataService: typeof import("./data.service").DataService;
};

const MONTH = "2026-10";

describe("DataService 報表上傳（S5）", () => {
  let service: InstanceType<typeof DataService>;
  let warn: jest.SpyInstance;
  const pdf = Buffer.from("%PDF-test");

  beforeEach(() => {
    jest.clearAllMocks();
    warn = jest
      .spyOn(Logger.prototype, "warn")
      .mockImplementation(() => undefined);
    const pdfService = {
      generateMonthlySummaryPdf: jest.fn().mockResolvedValue(pdf),
      generateGroupFitnessSummaryPdf: jest.fn().mockResolvedValue(pdf),
    };
    service = new DataService(
      null,
      null,
      null,
      null,
      null,
      null,
      pdfService as never,
      null,
      null,
      null,
      null,
    );
    jest
      .spyOn(service, "getMonthlySummary")
      .mockResolvedValue([{ month: MONTH }] as never);
    jest
      .spyOn(service, "getGroupFitnessMonthlySummary")
      .mockResolvedValue([{ month: MONTH }] as never);
    jest
      .spyOn(service, "getPrivateTrainingYearlySummary")
      .mockResolvedValue([]);
    jest.spyOn(service, "getGroupFitnessYearlySummary").mockResolvedValue([]);
    // 自由教練場租（B6）：這份 spec 只驗證既有兩份報表的上傳行為
    jest.spyOn(service, "getVenueRentalMonthlySummary").mockResolvedValue([]);
    put.mockImplementation((name: string) =>
      Promise.resolve({
        url: `https://blob.test/${name.replace(".pdf", "-Rand123.pdf")}`,
        pathname: name.replace(".pdf", "-Rand123.pdf"),
      }),
    );
    list.mockResolvedValue({ blobs: [], hasMore: false });
    del.mockResolvedValue(undefined);
  });

  it("put 使用 addRandomSuffix，且沒有 allowOverwrite", async () => {
    await service.generateMonthlySummaryPdfs();
    expect(put).toHaveBeenCalledTimes(2);
    for (const call of put.mock.calls) {
      const options = call[2] as Record<string, unknown>;
      expect(options.addRandomSuffix).toBe(true);
      expect(options).not.toHaveProperty("allowOverwrite");
      expect(options.access).toBe("public");
    }
    expect(put.mock.calls[0][0]).toBe(`${MONTH}_個人計畫簽到統計.pdf`);
    expect(put.mock.calls[1][0]).toBe(`${MONTH}_團體課程簽到統計.pdf`);
  });

  it("以正確的 prefix 清理，且只刪除同名稱的舊檔", async () => {
    list.mockImplementation(({ prefix }: { prefix: string }) =>
      Promise.resolve({
        hasMore: false,
        blobs:
          prefix === `${MONTH}_個人計畫簽到統計`
            ? [
                { pathname: `${MONTH}_個人計畫簽到統計.pdf`, url: "fixed-old" },
                {
                  pathname: `${MONTH}_個人計畫簽到統計-Old999.pdf`,
                  url: "old",
                },
                {
                  pathname: `${MONTH}_個人計畫簽到統計-bad_x.pdf`,
                  url: "other1",
                },
                {
                  pathname: `${MONTH}_個人計畫簽到統計備份.pdf`,
                  url: "other2",
                },
              ]
            : [],
      }),
    );
    const result = await service.generateMonthlySummaryPdfs();
    expect(list).toHaveBeenCalledWith(
      expect.objectContaining({ prefix: `${MONTH}_個人計畫簽到統計` }),
    );
    expect(list).toHaveBeenCalledWith(
      expect.objectContaining({ prefix: `${MONTH}_團體課程簽到統計` }),
    );
    expect(del).toHaveBeenCalledTimes(1);
    expect(del).toHaveBeenCalledWith(["fixed-old", "old"]);
    expect(result.uploads).toEqual([
      {
        label: "個人計畫簽到統計",
        url: `https://blob.test/${MONTH}_個人計畫簽到統計-Rand123.pdf`,
      },
      {
        label: "團體課程簽到統計",
        url: `https://blob.test/${MONTH}_團體課程簽到統計-Rand123.pdf`,
      },
    ]);
  });

  it("沒有舊檔時不呼叫 del", async () => {
    await service.generateMonthlySummaryPdfs();
    expect(del).not.toHaveBeenCalled();
  });

  it("list 有分頁時會取完所有頁", async () => {
    // 三份報表同時進行（Promise.allSettled），所以依 prefix 與 cursor 回應，不依呼叫順序
    const prefix = `${MONTH}_個人計畫簽到統計`;
    list.mockImplementation(
      ({ prefix: p, cursor }: { prefix: string; cursor?: string }) => {
        if (p !== prefix) return Promise.resolve({ hasMore: false, blobs: [] });
        return Promise.resolve(
          cursor
            ? {
                hasMore: false,
                blobs: [{ pathname: `${prefix}-B2.pdf`, url: "p2" }],
              }
            : {
                hasMore: true,
                cursor: "c1",
                blobs: [{ pathname: `${prefix}-A1.pdf`, url: "p1" }],
              },
        );
      },
    );
    await service.generateMonthlySummaryPdfs();
    expect(list).toHaveBeenCalledWith(
      expect.objectContaining({ prefix, cursor: "c1" }),
    );
    expect(del).toHaveBeenCalledWith(["p1", "p2"]);
  });

  it("del 失敗不影響結果，且 warn 不含原始錯誤", async () => {
    list.mockResolvedValue({
      hasMore: false,
      blobs: [{ pathname: `${MONTH}_個人計畫簽到統計-Old1.pdf`, url: "old" }],
    });
    del.mockRejectedValue(new Error("secret-detail"));
    await expect(service.generateMonthlySummaryPdfs()).resolves.toMatchObject({
      month: MONTH,
    });
    expect(warn).toHaveBeenCalledWith("report:cleanup failed");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("secret-detail");
  });

  it("list 失敗不影響上傳結果，且不刪除任何檔案", async () => {
    list.mockRejectedValue(new Error("boom-detail"));
    const result = await service.generateMonthlySummaryPdfs();
    expect(result.uploads).toHaveLength(2);
    expect(del).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith("report:cleanup failed");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("boom-detail");
  });

  it("list 在 put 之前執行；put 之後才出現的檔案不會被刪除", async () => {
    const order: string[] = [];
    list.mockImplementation(({ prefix }: { prefix: string }) => {
      order.push(`list:${prefix}`);
      // 預先收集時只有一個舊檔；put 之後別人上傳的檔案不會出現在這個集合
      return Promise.resolve({
        hasMore: false,
        blobs:
          prefix === `${MONTH}_個人計畫簽到統計`
            ? [
                {
                  pathname: `${MONTH}_個人計畫簽到統計-Old1.pdf`,
                  url: "old",
                },
              ]
            : [],
      });
    });
    put.mockImplementation((name: string) => {
      order.push(`put:${name}`);
      return Promise.resolve({
        url: `https://blob.test/${name}-mine`,
        pathname: name,
      });
    });
    await service.generateMonthlySummaryPdfs();
    for (const name of ["個人計畫簽到統計", "團體課程簽到統計"]) {
      expect(order.indexOf(`list:${MONTH}_${name}`)).toBeGreaterThanOrEqual(0);
      expect(order.indexOf(`list:${MONTH}_${name}`)).toBeLessThan(
        order.indexOf(`put:${MONTH}_${name}.pdf`),
      );
    }
    expect(list).toHaveBeenCalledTimes(2); // 每個報表只在 put 之前列出一次
    expect(del).toHaveBeenCalledTimes(1);
    expect(del).toHaveBeenCalledWith(["old"]);
  });

  it("分頁有上限，hasMore 永遠為 true 時也會停止", async () => {
    list.mockImplementation(() =>
      Promise.resolve({
        hasMore: true,
        cursor: `c${list.mock.calls.length}`,
        blobs: [],
      }),
    );
    await service.generateMonthlySummaryPdfs();
    // 兩份報表，每份最多 BLOB_LIST_MAX_PAGES 次
    expect(list.mock.calls.length).toBeLessThanOrEqual(2 * BLOB_LIST_MAX_PAGES);
    expect(list.mock.calls.length).toBeGreaterThan(2);
  });

  it("cursor 重複或為空時停止", async () => {
    list.mockResolvedValue({ hasMore: true, cursor: "same", blobs: [] });
    await service.generateMonthlySummaryPdfs();
    // 每份報表：第一頁 cursor=same，第二頁再得到 same → 停止（共 2 次）
    expect(list).toHaveBeenCalledTimes(4);

    list.mockClear();
    list.mockResolvedValue({ hasMore: true, cursor: "", blobs: [] });
    await service.generateMonthlySummaryPdfs();
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("put 失敗時不刪除任何檔案，失敗的報表列在 failed（場租報表沒有資料，所以不是全部失敗）", async () => {
    list.mockResolvedValue({
      hasMore: false,
      blobs: [{ pathname: `${MONTH}_個人計畫簽到統計-Old1.pdf`, url: "old" }],
    });
    put.mockRejectedValue(new Error("upload failed"));
    jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    const result = await service.generateMonthlySummaryPdfs();
    expect(result.uploads).toEqual([]);
    expect(result.failed).toEqual(["個人計畫簽到統計", "團體課程簽到統計"]);
    expect(del).not.toHaveBeenCalled();
  });
});
