/* eslint-disable @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-member-access -- jest mock 的呼叫參數為 any */
import { Logger } from "@nestjs/common";
import { registerSrcAlias } from "../../test/src-alias";
import { VenueRentalStatus } from "../enums/enum-constant";
import { checkInDeadlineSql } from "../utils/rental-status";
import { VenueRentalRow } from "../utils/venue-rental-summary";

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
const PRIVATE = "個人計畫簽到統計";
const GROUP = "團體課程簽到統計";
const VENUE = "自由教練場租統計";

const venueRow = (over: Partial<VenueRentalRow> = {}): VenueRentalRow => ({
  coachId: 1,
  coachName: "甲",
  coachDeleted: false,
  startAt: new Date("2026-10-05T06:30:00.000Z"),
  endAt: new Date("2026-10-05T08:30:00.000Z"),
  minutes: 120,
  status: VenueRentalStatus.CheckedIn,
  isNoShow: false,
  checkedInAt: new Date("2026-10-05T06:30:00.000Z"),
  month: MONTH,
  ...over,
});

describe("DataService 月報（B6）", () => {
  let service: InstanceType<typeof DataService>;
  let pdfService: {
    generateMonthlySummaryPdf: jest.Mock;
    generateGroupFitnessSummaryPdf: jest.Mock;
    generateVenueRentalSummaryPdf: jest.Mock;
  };
  let privateRows: jest.SpyInstance;
  let groupRows: jest.SpyInstance;
  let venueRows: jest.SpyInstance;
  let loggerError: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    loggerError = jest
      .spyOn(Logger.prototype, "error")
      .mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    const pdf = Buffer.from("%PDF-test");
    pdfService = {
      generateMonthlySummaryPdf: jest.fn().mockResolvedValue(pdf),
      generateGroupFitnessSummaryPdf: jest.fn().mockResolvedValue(pdf),
      generateVenueRentalSummaryPdf: jest.fn().mockResolvedValue(pdf),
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
    privateRows = jest
      .spyOn(service, "getMonthlySummary")
      .mockResolvedValue([{ month: MONTH }] as never);
    groupRows = jest
      .spyOn(service, "getGroupFitnessMonthlySummary")
      .mockResolvedValue([{ month: MONTH }] as never);
    venueRows = jest
      .spyOn(service, "getVenueRentalMonthlySummary")
      .mockResolvedValue([venueRow()]);
    jest
      .spyOn(service, "getPrivateTrainingYearlySummary")
      .mockResolvedValue([]);
    jest.spyOn(service, "getGroupFitnessYearlySummary").mockResolvedValue([]);
    put.mockImplementation((name: string) =>
      Promise.resolve({
        url: `https://blob.test/${name.replace(".pdf", "-Rand1.pdf")}`,
        pathname: name.replace(".pdf", "-Rand1.pdf"),
      }),
    );
    list.mockResolvedValue({ blobs: [], hasMore: false });
    del.mockResolvedValue(undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it("三份報表都上傳；場租報表沿用隨機檔名的上傳方式（S5）", async () => {
    const result = await service.generateMonthlySummaryPdfs();
    expect(result?.failed).toEqual([]);
    expect(result?.uploads.map((u) => u.label)).toEqual([
      PRIVATE,
      GROUP,
      VENUE,
    ]);
    expect(put).toHaveBeenCalledWith(
      `${MONTH}_${VENUE}.pdf`,
      expect.anything(),
      expect.objectContaining({ addRandomSuffix: true, access: "public" }),
    );
    for (const call of put.mock.calls) {
      expect(call[2]).not.toHaveProperty("allowOverwrite");
    }
    expect(list).toHaveBeenCalledWith(
      expect.objectContaining({ prefix: `${MONTH}_${VENUE}` }),
    );
    expect(pdfService.generateVenueRentalSummaryPdf).toHaveBeenCalledWith(
      MONTH,
      [venueRow()],
    );
  });

  it("報表之間互相隔離：場租報表失敗，其餘照常上傳", async () => {
    pdfService.generateVenueRentalSummaryPdf.mockRejectedValue(
      new Error("pdf-secret"),
    );
    const result = await service.generateMonthlySummaryPdfs();
    expect(result?.uploads.map((u) => u.label)).toEqual([PRIVATE, GROUP]);
    expect(result?.failed).toEqual([VENUE]);
    expect(JSON.stringify(loggerError.mock.calls)).not.toContain("pdf-secret");
  });

  it("個人報表查詢失敗，不影響團體與場租報表", async () => {
    privateRows.mockRejectedValue(new Error("db"));
    const result = await service.generateMonthlySummaryPdfs();
    expect(result?.failed).toEqual([PRIVATE]);
    expect(result?.uploads.map((u) => u.label)).toEqual([GROUP, VENUE]);
  });

  it("全部失敗時 throw", async () => {
    privateRows.mockRejectedValue(new Error("e1"));
    groupRows.mockRejectedValue(new Error("e2"));
    venueRows.mockRejectedValue(new Error("e3"));
    await expect(service.generateMonthlySummaryPdfs()).rejects.toThrow("e1");
    expect(put).not.toHaveBeenCalled();
  });

  it("全部成功且都沒有資料 → null", async () => {
    privateRows.mockResolvedValue([]);
    groupRows.mockResolvedValue([]);
    venueRows.mockResolvedValue([]);
    await expect(service.generateMonthlySummaryPdfs()).resolves.toBeNull();
  });

  it("部分失敗、其餘沒有資料時，不得回傳 null", async () => {
    privateRows.mockResolvedValue([]);
    groupRows.mockResolvedValue([]);
    venueRows.mockRejectedValue(new Error("db"));
    const result = await service.generateMonthlySummaryPdfs();
    expect(result).not.toBeNull();
    expect(result?.uploads).toEqual([]);
    expect(result?.failed).toEqual([VENUE]);
    // 沒有成功的報表可以決定月份時，退回上個月的格式
    expect(result?.month).toMatch(/^\d{4}-\d{2}$/);
  });

  it("只有未到的場租時，不產生場租報表（報表只列已簽到）", async () => {
    privateRows.mockResolvedValue([]);
    groupRows.mockResolvedValue([]);
    venueRows.mockResolvedValue([
      venueRow({
        status: VenueRentalStatus.Reserved,
        isNoShow: true,
        checkedInAt: null,
      }),
    ]);
    await expect(service.generateMonthlySummaryPdfs()).resolves.toBeNull();
    expect(pdfService.generateVenueRentalSummaryPdf).not.toHaveBeenCalled();
  });

  it("只有尚未簽到、也尚未確定未到的場租時，不產生場租報表", async () => {
    privateRows.mockResolvedValue([]);
    groupRows.mockResolvedValue([]);
    venueRows.mockResolvedValue([
      venueRow({
        status: VenueRentalStatus.Reserved,
        isNoShow: false,
        checkedInAt: null,
      }),
    ]);
    await expect(service.generateMonthlySummaryPdfs()).resolves.toBeNull();
    expect(pdfService.generateVenueRentalSummaryPdf).not.toHaveBeenCalled();
  });
});

describe("DataService.getVenueRentalMonthlySummary 的查詢", () => {
  const build = (raws: unknown[]) => {
    const calls: Record<string, unknown[][]> = {};
    const record =
      (name: string, ret?: unknown) =>
      (...args: unknown[]) => {
        (calls[name] ??= []).push(args);
        return ret ?? qb;
      };
    const qb: Record<string, unknown> = {};
    for (const name of [
      "withDeleted",
      "innerJoin",
      "where",
      "andWhere",
      "select",
      "addSelect",
      "setParameter",
      "orderBy",
      "addOrderBy",
    ]) {
      qb[name] = record(name);
    }
    qb.getRawMany = jest.fn().mockResolvedValue(raws);
    const repo = { createQueryBuilder: jest.fn().mockReturnValue(qb) };
    const service = new DataService(
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      repo as never,
      null,
      null,
    );
    return { service, calls, repo };
  };

  it("月份以台北時間換算成 UTC 半開區間 [from, to)（讓 startAt 的索引可以使用）；join 不過濾已刪除的教練，但排除已軟刪除的場租", async () => {
    // 台北 2026-12-01 00:30（UTC 還在 11/30）：上個月是台北的 11 月
    jest.useFakeTimers({
      now: new Date("2026-11-30T16:30:00.000Z").getTime(),
      doNotFake: ["nextTick", "setImmediate"],
    });
    const { service, calls, repo } = build([]);
    await service.getVenueRentalMonthlySummary();
    jest.useRealTimers();
    expect(repo.createQueryBuilder).toHaveBeenCalledWith("venueRental");
    expect(calls.withDeleted).toHaveLength(1);
    const where = calls.where[0][0] as string;
    expect(where).toBe(
      '"venueRental"."startAt" >= :from AND "venueRental"."startAt" < :to',
    );
    // where 條件不對欄位做函式運算，索引才能使用
    expect(where).not.toContain("AT TIME ZONE");
    const range = calls.where[0][1] as { from: Date; to: Date };
    expect(range.from.toISOString()).toBe("2026-10-31T16:00:00.000Z");
    expect(range.to.toISOString()).toBe("2026-11-30T16:00:00.000Z");
    expect(calls.andWhere[0][0] as string).toBe(
      '"venueRental"."deletedDate" IS NULL',
    );
    // 未到以參數 :now 推導，不使用 DB 的 now()
    expect(calls.setParameter[0][0]).toBe("now");
    expect(calls.setParameter[0][1]).toBeInstanceOf(Date);
    const selects = calls.addSelect.map((c) => c[0] as string).join("\n");
    expect(selects).toContain(":now");
    expect(selects).not.toMatch(/\bnow\(\)/i);
    // 簽到截止（含寬限）由 checkInDeadlineSql 提供，不得硬編碼 15 分鐘
    expect(selects).toContain(checkInDeadlineSql('"venueRental"'));
    expect(selects).not.toContain("INTERVAL '15 minutes'");
  });

  it.each([
    // 台北 1 月 1 日 00:00 剛過（UTC 仍是 12/31）：上個月是去年 12 月（跨年）
    [
      "2026-12-31T16:00:00.000Z",
      "2026-11-30T16:00:00.000Z",
      "2026-12-31T16:00:00.000Z",
    ],
    // 台北 12/31 23:59:59（UTC 15:59:59）：仍是 12 月，上個月是 11 月
    [
      "2026-12-31T15:59:59.000Z",
      "2026-10-31T16:00:00.000Z",
      "2026-11-30T16:00:00.000Z",
    ],
    // 閏年的 3 月 → 上個月是 2 月（29 天）
    [
      "2028-03-10T00:00:00.000Z",
      "2028-01-31T16:00:00.000Z",
      "2028-02-29T16:00:00.000Z",
    ],
  ])("月份區間邊界：now = %s", async (now, from, to) => {
    jest.useFakeTimers({
      now: new Date(now).getTime(),
      doNotFake: ["nextTick", "setImmediate"],
    });
    const { service, calls } = build([]);
    await service.getVenueRentalMonthlySummary();
    jest.useRealTimers();
    const range = calls.where[0][1] as { from: Date; to: Date };
    expect([range.from.toISOString(), range.to.toISOString()]).toEqual([
      from,
      to,
    ]);
  });

  it("轉換原始資料的型別", async () => {
    const { service } = build([
      {
        coachId: "3",
        coachName: "甲",
        coachDeleted: true,
        startAt: new Date("2026-10-05T06:30:00.000Z"),
        endAt: new Date("2026-10-05T07:30:00.000Z"),
        minutes: "60",
        status: "CheckedIn",
        isNoShow: false,
        checkedInAt: new Date("2026-10-05T06:30:00.000Z"),
        month: "2026-10",
      },
    ]);
    const [row] = await service.getVenueRentalMonthlySummary();
    expect(row.coachId).toBe(3);
    expect(row.minutes).toBe(60);
    expect(row.coachDeleted).toBe(true);
  });

  it("原始資料的 startAt / endAt / checkedInAt 統一轉成 Date（字串也可以）", async () => {
    const { service } = build([
      {
        coachId: 1,
        coachName: "甲",
        coachDeleted: false,
        startAt: "2026-10-05T06:30:00.000Z",
        endAt: "2026-10-05T08:30:00.000Z",
        minutes: 120,
        status: "CheckedIn",
        isNoShow: false,
        checkedInAt: "2026-10-05T06:30:00.000Z",
        month: "2026-10",
      },
      {
        coachId: 1,
        coachName: "甲",
        coachDeleted: false,
        startAt: new Date("2026-10-06T06:30:00.000Z"),
        endAt: new Date("2026-10-06T08:30:00.000Z"),
        minutes: 120,
        status: "Reserved",
        isNoShow: true,
        checkedInAt: null,
        month: "2026-10",
      },
    ]);
    const rows = await service.getVenueRentalMonthlySummary();
    expect(rows[0].startAt).toBeInstanceOf(Date);
    expect(rows[0].endAt).toBeInstanceOf(Date);
    expect(rows[0].checkedInAt).toBeInstanceOf(Date);
    expect(rows[1].checkedInAt).toBeNull();
  });

  it("查詢失敗時拋出（不被誤判成無資料）", async () => {
    const { service, repo } = build([]);
    jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    (
      repo.createQueryBuilder() as unknown as { getRawMany: jest.Mock }
    ).getRawMany.mockRejectedValue(new Error("db"));
    await expect(service.getVenueRentalMonthlySummary()).rejects.toThrow("db");
  });
});
