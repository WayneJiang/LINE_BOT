/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment -- jest mock 的呼叫參數為 any */
import PDFDocument from "pdfkit";
import { VenueRentalStatus } from "../enums/enum-constant";
import { PdfService } from "./pdf.service";
import { VenueRentalRow } from "../utils/venue-rental-summary";

let seq = 0;
const row = (over: Partial<VenueRentalRow> = {}): VenueRentalRow => {
  seq += 1;
  // 每筆相隔一天，開始時間為台北 14:30（= 06:30Z）
  const start = new Date(Date.UTC(2026, 9, 1 + (seq % 28), 6, 30));
  return {
    coachId: 1,
    coachName: "甲",
    coachDeleted: false,
    startAt: start,
    endAt: new Date(start.getTime() + 2 * 60 * 60 * 1000),
    minutes: 120,
    status: VenueRentalStatus.CheckedIn,
    isNoShow: false,
    checkedInAt: start,
    month: "2026-10",
    ...over,
  };
};

const noShow = (over: Partial<VenueRentalRow> = {}) =>
  row({
    status: VenueRentalStatus.Reserved,
    isNoShow: true,
    checkedInAt: null,
    ...over,
  });

describe("PdfService.generateVenueRentalSummaryPdf", () => {
  const service = new PdfService();
  let texts: string[];

  beforeEach(() => {
    texts = [];
    const original = PDFDocument.prototype.text;
    jest.spyOn(PDFDocument.prototype, "text").mockImplementation(function (
      this: unknown,
      ...args: unknown[]
    ) {
      if (typeof args[0] === "string") texts.push(args[0]);
      return (original as (...a: unknown[]) => unknown).apply(
        this,
        args,
      ) as never;
    });
  });
  afterEach(() => jest.restoreAllMocks());

  const generate = async (rows: VenueRentalRow[]): Promise<Buffer> => {
    const buffer = await service.generateVenueRentalSummaryPdf("2026-10", rows);
    expect(buffer.subarray(0, 4).toString()).toBe("%PDF");
    return buffer;
  };

  it("一般情況：已簽到（混合時長）、未到", async () => {
    await generate([
      row(),
      row({
        minutes: 30,
        endAt: new Date("2026-10-05T07:00:00.000Z"),
      }),
      noShow(),
    ]);
    expect(texts).toContain("自由教練場租統計");
    const joined = texts.join("|");
    expect(joined).not.toContain("未到");
    expect(joined).not.toContain("只計算已簽到");
    expect(texts).toContain("本月合計 ｜ 已簽到 2 次 ｜ 2.5 小時");
  });

  it("06:30Z 顯示為台北時間 14:30", async () => {
    await generate([
      row({
        startAt: new Date("2026-10-05T06:30:00.000Z"),
        endAt: new Date("2026-10-05T08:30:00.000Z"),
      }),
    ]);
    expect(texts).toContain("14:30~16:30");
    expect(texts.join("|")).not.toContain("06:30~");
  });

  it("同名教練以 #id 區分", async () => {
    await generate([
      row({ coachId: 11, coachName: "同名" }),
      row({ coachId: 12, coachName: "同名" }),
    ]);
    const joined = texts.join("|");
    expect(joined).toContain("同名（#11）");
    expect(joined).toContain("同名（#12）");
  });

  it("已刪除的教練有標示", async () => {
    await generate([row({ coachDeleted: true })]);
    expect(texts.join("|")).toContain("（已刪除）");
  });

  it("名稱過長時截斷並加上「…」", async () => {
    const name = "長".repeat(40);
    await generate([row({ coachName: name })]);
    expect(texts.some((t) => t.includes(`${"長".repeat(24)}…`))).toBe(true);
    expect(texts.some((t) => t.includes("長".repeat(25)))).toBe(false);
  });

  it("超過一頁的明細", async () => {
    const rows = Array.from({ length: 80 }, () => row());
    const buffer = await generate(rows);
    const pages = (buffer.toString("latin1").match(/\/Type \/Page\b/g) ?? [])
      .length;
    expect(pages).toBeGreaterThan(2);
  });

  it("只有未到：不列入，沒有任何教練明細頁", async () => {
    const buffer = await generate([noShow(), noShow()]);
    const pages = (buffer.toString("latin1").match(/\/Type \/Page\b/g) ?? [])
      .length;
    expect(pages).toBe(1);
    expect(texts.join("|")).not.toContain("未到");
  });

  it("總覽表沒有「臨時」欄與說明", async () => {
    await generate([row(), noShow()]);
    expect(texts.join("|")).not.toContain("臨時");
  });

  it("同名且名稱過長：先截斷名稱，再附上（#id）與（已刪除），後綴不會被截掉", async () => {
    const name = "長".repeat(40);
    await generate([
      row({ coachId: 11, coachName: name, coachDeleted: true }),
      row({ coachId: 12, coachName: name }),
    ]);
    const joined = texts.join("|");
    expect(joined).toContain(`${"長".repeat(24)}…（#11）`);
    expect(joined).toContain(`${"長".repeat(24)}…（#12）`);
    expect(joined).toContain("（已刪除）");
  });

  it("只有尚未簽到、也未逾時的 Reserved：沒有任何教練明細頁", async () => {
    const buffer = await generate([
      row({
        status: VenueRentalStatus.Reserved,
        isNoShow: false,
        checkedInAt: null,
      }),
    ]);
    const pages = (buffer.toString("latin1").match(/\/Type \/Page\b/g) ?? [])
      .length;
    expect(pages).toBe(1);
    expect(texts).toContain("自由教練場租統計");
  });

  it("名稱含 4-byte emoji 時，截斷不產生孤立的代理對", async () => {
    await generate([row({ coachName: "\u{1F600}".repeat(30) })]);
    const truncated = texts.find((t) => t.includes("…"));
    expect(truncated).toBeDefined();
    expect(truncated).toContain(`${"\u{1F600}".repeat(24)}…`);

    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(truncated)).toBe(false);
  });
});
