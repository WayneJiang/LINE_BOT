/* eslint-disable @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-member-access -- jest mock 的呼叫參數為 any */
import { GUARDS_METADATA } from "@nestjs/common/constants";
import { AUTH_POLICY_KEY } from "../auth/auth-policy.decorator";
import { HEADERS_METADATA } from "@nestjs/common/constants";
import { InternalServerErrorException, Logger } from "@nestjs/common";
import { AdminGuard } from "../guards/admin.guard";
import { BLOB_LIST_MAX_PAGES } from "../utils/blob-list";
import { ReportController, toDisplayName } from "./report.controller";

const list = jest.fn();
jest.mock("@vercel/blob", () => ({
  list: (...a: unknown[]) => list(...a),
}));

const blob = (pathname: string, uploadedAt: string, size = 10) => ({
  url: `https://blob.test/${pathname}`,
  pathname,
  size,
  uploadedAt: new Date(uploadedAt),
});

describe("ReportController", () => {
  const controller = new ReportController();
  const handler = (): object =>
    Object.getOwnPropertyDescriptor(ReportController.prototype, "getReports")
      ?.value as object;

  beforeEach(() => {
    list.mockReset();
    jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it("套用 AdminGuard（授權標記 admin），Cache-Control 由全域 middleware 設定", () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, handler())).toEqual([
      AdminGuard,
    ]);
    expect(Reflect.getMetadata(AUTH_POLICY_KEY, handler())).toEqual({
      kind: "admin",
    });
    expect(Reflect.getMetadata(HEADERS_METADATA, handler())).toBeUndefined();
  });

  it("iframe 版的 endpoint 已從 DataController 刪除", () => {
    const src =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      (require("fs") as typeof import("fs")).readFileSync(
        `${__dirname}/data.controller.ts`,
        "utf8",
      );
    expect(src).not.toContain('@Get("monthlySummary")');
    expect(src).not.toContain("<iframe");
  });

  it("只回傳 .pdf，並依時間由新到舊排序", async () => {
    list.mockResolvedValueOnce({
      hasMore: false,
      blobs: [
        blob("2026-09_個人計畫簽到統計.pdf", "2026-10-01T00:00:00Z"),
        blob("notes.txt", "2026-12-01T00:00:00Z"),
        blob("2026-10_團體課程簽到統計-Ab12.pdf", "2026-11-01T00:00:00Z"),
      ],
    });
    const result = await controller.getReports();
    expect(result.map((r) => r.pathname)).toEqual([
      "2026-10_團體課程簽到統計-Ab12.pdf",
      "2026-09_個人計畫簽到統計.pdf",
    ]);
    expect(result[0]).toEqual({
      url: "https://blob.test/2026-10_團體課程簽到統計-Ab12.pdf",
      pathname: "2026-10_團體課程簽到統計-Ab12.pdf",
      displayName: "2026-10_團體課程簽到統計.pdf",
      size: 10,
      uploadedAt: "2026-11-01T00:00:00.000Z",
    });
  });

  it("處理 cursor，取完所有頁", async () => {
    list
      .mockResolvedValueOnce({
        hasMore: true,
        cursor: "next",
        blobs: [blob("a.pdf", "2026-01-01T00:00:00Z")],
      })
      .mockResolvedValueOnce({
        hasMore: false,
        blobs: [blob("b.pdf", "2026-02-01T00:00:00Z")],
      });
    const result = await controller.getReports();
    expect(list).toHaveBeenCalledTimes(2);
    expect(list.mock.calls[1][0]).toEqual(
      expect.objectContaining({ cursor: "next" }),
    );
    expect(result.map((r) => r.pathname)).toEqual(["b.pdf", "a.pdf"]);
  });

  it("list 失敗時回固定訊息的 500，log 不含原始錯誤", async () => {
    const error = jest.spyOn(Logger.prototype, "error");
    list.mockRejectedValueOnce(new Error("token=SECRET-VALUE"));
    const err = await controller.getReports().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(InternalServerErrorException);
    expect(JSON.stringify((err as Error).message)).not.toContain("SECRET");
    expect(JSON.stringify(error.mock.calls)).not.toContain("SECRET");
  });

  it("沒有任何檔案時回傳空陣列", async () => {
    list.mockResolvedValueOnce({ hasMore: false, blobs: [] });
    await expect(controller.getReports()).resolves.toEqual([]);
  });

  it("hasMore 為 true 但 cursor 為空時停止", async () => {
    list.mockResolvedValue({
      hasMore: true,
      cursor: "",
      blobs: [blob("a.pdf", "2026-01-01T00:00:00Z")],
    });
    const result = await controller.getReports();
    expect(list).toHaveBeenCalledTimes(1);
    expect(result).toHaveLength(1);
  });

  it("cursor 重複時停止", async () => {
    list.mockResolvedValue({ hasMore: true, cursor: "same", blobs: [] });
    await controller.getReports();
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("分頁有上限", async () => {
    list.mockImplementation(() =>
      Promise.resolve({
        hasMore: true,
        cursor: `c${list.mock.calls.length}`,
        blobs: [],
      }),
    );
    await controller.getReports();
    expect(list).toHaveBeenCalledTimes(BLOB_LIST_MAX_PAGES);
  });

  it("第二頁失敗 → 500，且不回傳第一頁的部分結果", async () => {
    list
      .mockResolvedValueOnce({
        hasMore: true,
        cursor: "next",
        blobs: [blob("a.pdf", "2026-01-01T00:00:00Z")],
      })
      .mockRejectedValueOnce(new Error("page2-secret"));
    const err = await controller.getReports().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(InternalServerErrorException);
    expect(JSON.stringify((err as Error).message)).not.toContain("secret");
  });

  describe("toDisplayName", () => {
    it("有隨機後綴時還原成原本的檔名", () => {
      expect(toDisplayName("2026-10_個人計畫簽到統計-aB3xYz.pdf")).toBe(
        "2026-10_個人計畫簽到統計.pdf",
      );
    });
    it("沒有後綴的固定檔名維持原樣", () => {
      expect(toDisplayName("2026-10_團體課程簽到統計.pdf")).toBe(
        "2026-10_團體課程簽到統計.pdf",
      );
    });
    it("不符合格式時顯示 pathname", () => {
      expect(toDisplayName("other/report.pdf")).toBe("other/report.pdf");
      expect(toDisplayName("2026-10_個人計畫簽到統計-bad_x.pdf")).toBe(
        "2026-10_個人計畫簽到統計-bad_x.pdf",
      );
    });
  });
});
