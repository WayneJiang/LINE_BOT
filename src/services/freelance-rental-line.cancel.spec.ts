import { Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { VenueRentalStatus } from "../enums/enum-constant";
import { parsePickerDatetime } from "../utils/rental-time";
import { FreelanceRentalLineService } from "./freelance-rental-line.service";

const USER = `U${"a".repeat(32)}`;
const tp = (value: string): Date => parsePickerDatetime(value);

const ALL_TIMERS = [
  "nextTick",
  "setImmediate",
  "clearImmediate",
  "setInterval",
  "clearInterval",
  "setTimeout",
  "clearTimeout",
  "queueMicrotask",
  "performance",
  "hrtime",
] as const;

interface Action {
  type: string;
  label?: string;
  data?: string;
  initial?: string;
  min?: string;
  max?: string;
}
interface Bubble {
  footer?: { contents: { action: Action }[] };
}
type Msg = {
  type: string;
  text?: string;
  altText?: string;
  contents?: Bubble & { type?: string; contents?: Bubble[] };
};

const actionsOf = (messages: Msg[]): Action[] =>
  messages.flatMap(
    (m) => m.contents?.footer?.contents.map((c) => c.action) ?? [],
  );
const dump = (messages: Msg[]): string => JSON.stringify(messages);
const bubblesOf = (messages: Msg[]): Bubble[] =>
  messages[0]?.contents?.contents ?? [];
const labelsOf = (b: Bubble): string[] =>
  b.footer?.contents.map((c) => c.action.label) ?? [];

interface Row {
  id: number;
  startAt: Date;
  endAt: Date;
  status: VenueRentalStatus;
  deletedDate: Date | null;
  createdDate: Date;
}

function build(opts: { isCoach?: boolean; coach?: object | null } = {}) {
  const order: string[] = [];
  const replies: Msg[][] = [];
  const queries: { sql: string; params?: unknown[] }[] = [];
  let listRows: unknown[] = [];
  let selectRow: Row | null = null;
  let updateResult: unknown = [[], 0];
  let tryLock = true;
  let queryError: unknown = null;
  let onLock: (() => void) | null = null;
  let overlapRow: unknown = null;
  let identityConflict: "Coach" | "Trainee" | null = null;
  const inserts: Record<string, unknown>[] = [];
  const coach = opts.coach === undefined ? { id: 7, name: "小明" } : opts.coach;

  const manager = {
    query: jest.fn((sql: string, params?: unknown[]) => {
      queries.push({ sql, params });
      if (sql.startsWith("SET LOCAL")) {
        order.push("timeout");
        onLock?.();
        return Promise.resolve([]);
      }
      if (sql.includes("pg_try_advisory_xact_lock")) {
        order.push("try-lock");
        return Promise.resolve([{ locked: tryLock }]);
      }
      if (sql.includes("pg_advisory_xact_lock")) {
        order.push("lock");
        return Promise.resolve([]);
      }
      if (sql.includes('FROM "Coach"')) {
        return Promise.resolve(identityConflict === "Coach" ? [{}] : []);
      }
      if (sql.includes('FROM "Trainee"')) {
        return Promise.resolve(identityConflict === "Trainee" ? [{}] : []);
      }
      if (sql.includes('FROM "FreelanceCoach"')) {
        order.push("exists");
        return Promise.resolve([{ id: 7 }]);
      }
      if (sql.includes('UPDATE "VenueRental"')) {
        order.push("update");
        if (queryError) return Promise.reject(queryError as Error);
        return Promise.resolve(updateResult);
      }
      if (sql.includes("make_interval")) {
        order.push("overlap");
        return Promise.resolve(overlapRow ? [overlapRow] : []);
      }
      order.push("select");
      return Promise.resolve(selectRow ? [selectRow] : []);
    }),
    getRepository: jest.fn().mockReturnValue({
      insert: jest.fn().mockImplementation((row: Record<string, unknown>) => {
        inserts.push(row);
        order.push("insert");
        return Promise.resolve({ identifiers: [{ id: 99 }] });
      }),
    }),
  };
  const dataSource = {
    transaction: jest.fn((fn: (m: unknown) => Promise<unknown>) => fn(manager)),
    query: jest.fn((sql: string, params?: unknown[]) => {
      queries.push({ sql, params });
      if (sql.includes('"deletedDate", "createdDate" FROM "VenueRental"')) {
        return Promise.resolve(selectRow ? [selectRow] : []);
      }
      return Promise.resolve(listRows);
    }),
  };
  const richMenu = { link: jest.fn(), unlink: jest.fn() };
  const client = {
    replyMessage: jest.fn().mockImplementation((r: { messages: Msg[] }) => {
      replies.push(r.messages);
      return Promise.resolve({});
    }),
    showLoadingAnimation: jest.fn(),
    getProfile: jest.fn(),
  };
  const service = new FreelanceRentalLineService(
    new ConfigService({ LINE_MESSAGE_CHANNEL_ACCESS_TOKEN: "test" }),
    { exists: jest.fn().mockResolvedValue(!!opts.isCoach) } as never,
    { exists: jest.fn().mockResolvedValue(false) } as never,
    {
      findOne: jest.fn().mockResolvedValue(coach),
      exists: jest.fn().mockResolvedValue(true),
      update: jest.fn(),
    } as never,
    dataSource as never,
    richMenu as never,
  );
  (service as unknown as { client: unknown }).client = client;

  const send = async (
    data: string,
    datetime?: string,
    source: object = { type: "user", userId: USER },
  ): Promise<Msg[]> => {
    replies.length = 0;
    await service.handlePostback({
      type: "postback",
      replyToken: "rt",
      source,
      postback: { data, params: datetime ? { datetime } : undefined },
    } as never);
    return replies[0] ?? [];
  };
  const sendText = async (text: string): Promise<Msg[]> => {
    replies.length = 0;
    await service.handleText({
      type: "message",
      replyToken: "rt",
      source: { type: "user", userId: USER },
      message: { type: "text", text },
    } as never);
    return replies[0] ?? [];
  };

  return {
    service,
    order,
    queries,
    inserts,
    setOverlap: (value: unknown) => {
      overlapRow = value;
    },
    setIdentityConflict: (value: "Coach" | "Trainee" | null) => {
      identityConflict = value;
    },
    setOnLock: (fn: () => void) => {
      onLock = fn;
    },
    manager,
    dataSource,
    richMenu,
    send,
    sendText,
    setList: (rows: unknown[]) => {
      listRows = rows;
    },
    setRow: (row: Row | null) => {
      selectRow = row;
    },
    setUpdate: (value: unknown) => {
      updateResult = value;
    },
    setTryLock: (value: boolean) => {
      tryLock = value;
    },
    setQueryError: (error: unknown) => {
      queryError = error;
    },
    rentalQueries: () => queries.filter((q) => q.sql.includes('"VenueRental"')),
  };
}

const at = (value: string) => {
  jest.useFakeTimers({
    now: tp(value.slice(0, 16)).getTime(),
    doNotFake: [...ALL_TIMERS],
  });
};

const listRow = (id: number, start: string, end: string) => ({
  id,
  startAt: tp(start),
  endAt: tp(end),
});
const row = (
  over: Partial<Row> & { start?: string; end?: string } = {},
): Row => ({
  id: 5,
  startAt: tp(over.start ?? "2026-11-26T14:00"),
  endAt: tp(over.end ?? "2026-11-26T15:00"),
  status: over.status ?? VenueRentalStatus.Reserved,
  deletedDate: over.deletedDate ?? null,
  // 預設：前一天建立（窗外建立，簽到截止等同 start + 時間窗）
  createdDate:
    over.createdDate ??
    new Date(tp(over.start ?? "2026-11-26T14:00").getTime() - 86_400_000),
});

describe("FreelanceRentalLineService：我的預約與取消", () => {
  let log: jest.SpyInstance;
  const logLines = (): string[] =>
    (log.mock.calls as string[][]).map((c) => c[0]);
  beforeEach(() => {
    jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    log = jest
      .spyOn(Logger.prototype, "log")
      .mockImplementation(() => undefined);
    at("2026-11-26T09:00");
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  describe("前置檢查", () => {
    it.each(["group", "room"])(
      "%s 來源只回 MSG_GROUP，沒有 VenueRental 查詢",
      async (type) => {
        const t = build();
        const messages = await t.send("fcr:my", undefined, {
          type,
          groupId: "G1",
          roomId: "R1",
          userId: USER,
        });
        expect(messages[0].text).toBe("請於一對一聊天中使用此功能");
        expect(t.rentalQueries()).toEqual([]);
      },
    );

    it("非自由教練 / 已被軟刪除 → 僅限自由教練；文字指令不 unlink", async () => {
      const t = build({ coach: null });
      expect((await t.sendText("我的場租"))[0].text).toBe(
        "此功能僅限已綁定的自由教練使用",
      );
      expect(t.richMenu.unlink).not.toHaveBeenCalled();
      expect(t.rentalQueries()).toEqual([]);
    });

    it("文字「我的場租」等同 fcr:my", async () => {
      const t = build();
      const messages = await t.sendText("我的場租");
      expect(dump(messages)).toContain("目前沒有尚未開始的預約");
    });
  });

  describe("列表 fcr:my", () => {
    const rows = (n: number) =>
      Array.from({ length: n }, (_, i) =>
        listRow(
          100 + i,
          `2026-11-27T${String(6 + i).padStart(2, "0")}:00`,
          `2026-11-27T${String(6 + i).padStart(2, "0")}:30`,
        ),
      );

    it("0 筆：目前沒有尚未開始的預約 + 預約場租", async () => {
      const t = build();
      const messages = await t.send("fcr:my");
      expect(dump(messages)).toContain("目前沒有尚未開始的預約");
      expect(actionsOf(messages).map((a) => a.data)).toEqual(["fcr:rsv"]);
      expect(messages[0].altText).toBe("我的預約");
    });

    it("1 筆：一個 bubble，沒有「更多」；已預約只有取消按鈕", async () => {
      const t = build();
      t.setList(rows(1));
      const messages = await t.send("fcr:my");
      const bubbles = bubblesOf(messages);
      expect(bubbles).toHaveLength(1);
      expect(labelsOf(bubbles[0])).toEqual(["取消預約"]);
      expect(dump(messages)).toContain("11/27（週五） 06:00~06:30");
      expect(dump(messages)).toContain("fcr:cxl|r=100");
      expect(messages[0].altText).toBe("我的預約");
    });

    it.each([
      [10, 10],
      [11, 11],
      [23, 11],
    ])("%i 筆資料 → 第一頁 bubble 總數 %i", async (n, expected) => {
      const t = build();
      t.setList(rows(n));
      const bubbles = bubblesOf(await t.send("fcr:my"));
      expect(bubbles).toHaveLength(expected);
      // 查詢帶 PAGE_SIZE + 1
      expect(t.rentalQueries()[0].params?.[2]).toBe(11);
    });

    it("有下一頁時「更多」帶上一頁最後一筆的游標", async () => {
      const t = build();
      t.setList(rows(11));
      const messages = await t.send("fcr:my");
      expect(dump(messages)).toContain(`fcr:my|a=202611271500|i=109`);
    });

    it("下一頁：keyset 參數；0 筆 → 沒有更多預約 + 返回我的預約", async () => {
      const t = build();
      const messages = await t.send("fcr:my|a=202611271500|i=109");
      const q = t.rentalQueries()[0];
      expect(q.sql).toContain(`("startAt", "id") > ($4::timestamp, $5::int)`);
      expect(q.params?.[3]).toEqual(tp("2026-11-27T15:00"));
      expect(q.params?.[4]).toBe(109);
      expect(dump(messages)).toContain("已經沒有更多預約");
      expect(actionsOf(messages)).toEqual([
        expect.objectContaining({ label: "返回我的預約", data: "fcr:my" }),
      ]);
    });

    it("簽到時間窗內的預約：狀態可簽到，場租簽到排在取消預約之前", async () => {
      at("2026-11-26T13:50");
      const t = build();
      t.setList([listRow(5, "2026-11-26T14:00", "2026-11-26T15:00")]);
      const bubbles = bubblesOf(await t.send("fcr:my"));
      expect(labelsOf(bubbles[0])).toEqual(["場租簽到", "取消預約"]);
    });

    it("查詢條件排除已簽到與已開始（startAt > now）", async () => {
      const t = build();
      await t.send("fcr:my");
      const sql = t.rentalQueries()[0].sql;
      expect(sql).toContain(`"status" = 'Reserved'`);
      expect(sql).toContain(`"startAt" > $2::timestamp`);
      expect(t.rentalQueries()[0].params?.[1]).toEqual(new Date());
    });
  });

  describe("取消確認 fcr:cxl", () => {
    it("可取消 → 確認畫面", async () => {
      const t = build();
      t.setRow(row({ start: "2026-11-26T14:00", end: "2026-11-26T15:00" }));
      const messages = await t.send("fcr:cxl|r=5");
      expect(dump(messages)).toContain(
        "確定要取消 11/26 14:00~15:00 的預約嗎？",
      );
      expect(actionsOf(messages).map((a) => a.data)).toEqual([
        "fcr:cxl-ok|r=5",
        "fcr:my",
      ]);
      expect(messages[0].altText).toBe("確認取消場租預約");
      expect(t.rentalQueries()[0].params).toEqual([5, 7]);
    });

    it.each([
      ["查無", null, "找不到此預約"],
      ["已取消", row({ deletedDate: new Date() }), "此預約已取消"],
      [
        "已簽到",
        row({ status: VenueRentalStatus.CheckedIn }),
        "此預約已簽到，無法取消",
      ],
      [
        "已開始",
        row({ start: "2026-11-26T08:50", end: "2026-11-26T09:30" }),
        "預約已開始，無法取消",
      ],
      [
        "未到",
        row({ start: "2026-11-26T08:30", end: "2026-11-26T09:30" }),
        "此預約已超過簽到時間，無法取消",
      ],
    ])("%s → 診斷文案，沒有確認按鈕", async (_n, r, text) => {
      const t = build();
      t.setRow(r);
      const messages = await t.send("fcr:cxl|r=5");
      expect(dump(messages)).toContain(text);
      expect(dump(messages)).not.toContain("fcr:cxl-ok");
      expect(messages[0].altText).toBe("場租預約通知");
    });
  });

  describe("取消 fcr:cxl-ok", () => {
    it("鎖內順序：try-lock → 教練仍有效 → SELECT → 條件式 UPDATE；成功寫稽核 log", async () => {
      const t = build();
      t.setRow(row());
      t.setUpdate([
        [
          {
            id: 5,
            startAt: tp("2026-11-26T14:00"),
            endAt: tp("2026-11-26T15:00"),
          },
        ],
        1,
      ]);
      const messages = await t.send("fcr:cxl-ok|r=5");
      expect(t.order).toEqual([
        "timeout",
        "try-lock",
        "exists",
        "select",
        "update",
      ]);
      expect(dump(messages)).toContain("已取消：11/26 14:00~15:00");
      expect(messages[0].altText).toBe("場租預約已取消");
      expect(actionsOf(messages).map((a) => a.data)).toEqual([
        "fcr:my",
        "fcr:rsv",
      ]);
      const update = t.queries.find((q) => q.sql.includes("UPDATE"));
      expect(update?.params?.slice(0, 2)).toEqual([5, 7]);
      expect(update?.params?.[2]).toEqual(new Date());
      expect(log).toHaveBeenCalledTimes(1);
      const line = logLines()[0];
      expect(line).toBe(
        "freelance-rental:audit action=cancel actor=coach adminCoachId=- coachId=7 rentalId=5 range=2026-11-26T06:00:00.000Z~2026-11-26T07:00:00.000Z",
      );
      expect(line).not.toContain(USER);
    });

    it("拿不到鎖 → 處理中，沒有 SELECT / UPDATE", async () => {
      const t = build();
      t.setTryLock(false);
      const messages = await t.send("fcr:cxl-ok|r=5");
      expect(messages[0].text).toBe("處理中，請勿重複點擊");
      expect(t.order).not.toContain("update");
      expect(t.order).not.toContain("select");
    });

    it("55P03 → 系統忙碌", async () => {
      const t = build();
      t.setRow(row());
      t.setQueryError({ code: "55P03" });
      const messages = await t.send("fcr:cxl-ok|r=5");
      expect(messages[0].text).toBe("系統忙碌，請稍後再試");
      expect(log).not.toHaveBeenCalled();
    });

    it.each([
      ["重按 → 已取消", row({ deletedDate: new Date() }), "此預約已取消"],
      [
        "已簽到",
        row({ status: VenueRentalStatus.CheckedIn }),
        "此預約已簽到，無法取消",
      ],
      [
        "已開始",
        row({ start: "2026-11-26T08:55", end: "2026-11-26T09:30" }),
        "預約已開始，無法取消",
      ],
      [
        "未到",
        row({ start: "2026-11-26T08:00", end: "2026-11-26T08:30" }),
        "此預約已超過簽到時間，無法取消",
      ],
      ["別人的 id / 查無", null, "找不到此預約"],
    ])("%s", async (_n, r, text) => {
      const t = build();
      t.setRow(r);
      const messages = await t.send("fcr:cxl-ok|r=5");
      expect(dump(messages)).toContain(text);
      expect(t.order).not.toContain("update");
      expect(log).not.toHaveBeenCalled();
    });

    it("鎖內 lockedNow 跨過開始時間 → STARTED（以 lockedNow 判斷，不是事件時間）", async () => {
      at("2026-11-26T13:59");
      const t = build();
      t.setRow(row({ start: "2026-11-26T14:00", end: "2026-11-26T15:00" }));
      // 事件進來後、取得鎖之前，時間跨過 14:00
      jest.setSystemTime(tp("2026-11-26T14:00").getTime());
      const messages = await t.send("fcr:cxl-ok|r=5");
      expect(dump(messages)).toContain("預約已開始，無法取消");
      expect(t.order).not.toContain("update");
    });

    it("UPDATE 0 列 → 操作已失效，沒有稽核 log", async () => {
      const t = build();
      t.setRow(row());
      t.setUpdate([[], 0]);
      const messages = await t.send("fcr:cxl-ok|r=5");
      expect(dump(messages)).toContain("操作已失效");
      expect(actionsOf(messages).map((a) => a.data)).toEqual(["fcr:my"]);
      expect(log).not.toHaveBeenCalled();
    });
  });

  describe("當下時段預約的取消規則", () => {
    it("已簽到 → cxl 回 CHECKED_IN；當下已開始的 Reserved → cxl 回 STARTED", async () => {
      at("2026-11-26T14:05");
      const t = build();
      t.setRow(row({ status: VenueRentalStatus.CheckedIn }));
      expect(dump(await t.send("fcr:cxl|r=5"))).toContain(
        "此預約已簽到，無法取消",
      );
      t.setRow(row());
      expect(dump(await t.send("fcr:cxl|r=5"))).toContain(
        "預約已開始，無法取消",
      );
    });

    it("13:50 預約的 14:00（選了「先不要」）→ 13:55 仍可取消", async () => {
      at("2026-11-26T13:55");
      const t = build();
      t.setRow(row());
      const messages = await t.send("fcr:cxl|r=5");
      expect(actionsOf(messages).map((a) => a.data)).toContain(
        "fcr:cxl-ok|r=5",
      );
    });
  });

  describe("30 天上限", () => {
    it("開始 picker 有 max（12/26 21:00），initial / min <= max", async () => {
      for (const now of [
        "2026-11-26T09:00",
        "2026-11-26T21:40",
        "2026-11-26T23:59",
      ]) {
        at(now);
        const t = build();
        const picker = actionsOf(await t.send("fcr:rsv")).find(
          (a) => a.type === "datetimepicker",
        );
        expect(picker?.max).toBe("2026-12-26T21:00");
        expect(picker?.min <= picker?.max).toBe(true);
        expect(picker?.initial <= picker?.max).toBe(true);
      }
    });

    it("rsv-start 選 31 天後 → TOO_FAR 文案，附開始 picker", async () => {
      const t = build();
      const messages = await t.send("fcr:rsv-start", "2026-12-27T06:00");
      expect(messages[0].text).toBe(
        "最遠只能預約 30 天後（至 12/26），請重新選擇",
      );
      expect(actionsOf(messages).map((a) => a.data)).toEqual(["fcr:rsv-start"]);
    });

    it("rsv-ok 超過上限 → TOO_FAR，附開始 picker", async () => {
      const t = build();
      const ok = await t.send("fcr:rsv-ok|s=202612271000");
      expect(ok[0].text).toContain("最遠只能預約 30 天後");
      expect(actionsOf(ok).map((a) => a.data)).toEqual(["fcr:rsv-start"]);
      expect(t.order).not.toContain("insert");
    });

    it("上限當天 21:00 仍可預約；21:30 為營業時間外", async () => {
      const t = build();
      const messages = await t.send("fcr:rsv-start", "2026-12-26T21:00");
      expect(dump(messages)).not.toContain("最遠只能預約");
      const late = await t.send("fcr:rsv-start", "2026-12-26T21:30");
      expect(late[0].text).toContain("開始時間須在");
    });
  });

  describe("稽核 log", () => {
    it("rsv-ok 成功寫一行 create（一般與當下時段都是 create）；不含 userId", async () => {
      const t = build();
      await t.send("fcr:rsv-ok|s=202611261000");
      at("2026-11-26T10:05");
      await t.send("fcr:rsv-ok|s=202611261000|w=1");
      const lines = logLines();
      expect(lines).toHaveLength(2);
      expect(lines[0]).toContain(
        "action=create actor=coach adminCoachId=- coachId=7 rentalId=99",
      );
      expect(lines[1]).toContain("action=create actor=coach");
      for (const line of lines) {
        expect(line).not.toContain(USER);
        expect(line).not.toContain("walkin");
      }
    });

    it("失敗時不寫", async () => {
      const t = build();
      await t.send("fcr:rsv-ok|s=202611250600"); // 過去
      expect(log).not.toHaveBeenCalled();
    });
  });

  describe("入口按鈕", () => {
    it("reservationIntro、home、homeButton、場租簽到（沒有可簽到的預約）都有「我的預約」", async () => {
      const t = build();
      expect(actionsOf(await t.send("fcr:rsv")).map((a) => a.data)).toContain(
        "fcr:my",
      );
      expect(actionsOf(await t.send("fcr:home")).map((a) => a.data)).toEqual([
        "fcr:rsv",
        "fcr:my",
        "fcr:ci",
      ]);
      expect(actionsOf(await t.send("fcr:garbage")).map((a) => a.data)).toEqual(
        ["fcr:rsv", "fcr:my", "fcr:ci"],
      );
      at("2026-11-26T21:46");
      const intro = await t.send("fcr:ci");
      expect(intro[0].type).toBe("flex");
      expect(intro[0].altText).toBe("場租簽到");
      expect(actionsOf(intro).map((a) => a.data)).toEqual([
        "fcr:rsv",
        "fcr:my",
      ]);
    });
  });

  describe("鎖內以 lockedNow 重新驗證", () => {
    const jumpTo = (value: string) => () =>
      jest.setSystemTime(tp(value).getTime());

    it("coachStillActive 同時比對 socialId", async () => {
      const t = build();
      t.setRow(row());
      await t.send("fcr:cxl-ok|r=5");
      const q = t.queries.find((x) => x.sql.includes('FROM "FreelanceCoach"'));
      expect(q?.sql).toContain(`"socialId" = $2`);
      expect(q?.params).toEqual([7, USER]);
    });

    it("rsv-ok：等鎖期間跨過開始時間 + 簽到時間窗 → 此時段已超過可預約的時間，不寫入，附開始 picker", async () => {
      at("2026-11-26T09:10");
      const t = build();
      t.setOnLock(jumpTo("2026-11-26T09:16"));
      const messages = await t.send("fcr:rsv-ok|s=202611260900|w=1");
      expect(dump(messages)).toContain("此時段已超過可預約的時間");
      expect(actionsOf(messages).map((a) => a.data)).toEqual(["fcr:rsv-start"]);
      expect(t.order).not.toContain("insert");
      expect(log).not.toHaveBeenCalled();
    });

    it("rsv-ok：等鎖期間跨過開始時間（仍在時間窗內）且未帶 w → 不寫入，回帶 w=1 的重新確認卡片", async () => {
      at("2026-11-26T09:59");
      const t = build();
      t.setOnLock(jumpTo("2026-11-26T10:01"));
      const messages = await t.send("fcr:rsv-ok|s=202611261000");
      expect(t.order).not.toContain("insert");
      expect(dump(messages)).toContain("請再次確認");
      expect(actionsOf(messages)[0].data).toBe("fcr:rsv-ok|s=202611261000|w=1");
    });

    it("當下時段預約：insert 不帶 source、不是 CheckedIn（沒有直接寫入 CheckedIn 的路徑）", async () => {
      at("2026-11-26T10:05");
      const t = build();
      await t.send("fcr:rsv-ok|s=202611261000|w=1");
      expect(t.inserts).toHaveLength(1);
      expect(t.inserts[0].status).toBe("Reserved");
      expect(Object.keys(t.inserts[0])).not.toContain("source");
      expect(Object.keys(t.inserts[0])).not.toContain("checkedInAt");
    });

    it("ci-ok：已簽到先於重疊檢查；尚未到時間窗 → early，不重疊檢查也不 UPDATE", async () => {
      at("2026-11-26T09:00");
      const t = build();
      t.setRow(row({ status: VenueRentalStatus.CheckedIn }));
      expect(dump(await t.send("fcr:ci-ok|r=5"))).toContain("已簽到");
      expect(t.order).not.toContain("overlap");
      t.order.length = 0;
      t.setRow(row({ start: "2026-11-26T10:00", end: "2026-11-26T11:00" }));
      expect(dump(await t.send("fcr:ci-ok|r=5"))).toContain("尚未到簽到時間");
      expect(t.order).not.toContain("overlap");
      expect(t.order).not.toContain("update");
    });

    it("ci-ok：等鎖期間逾時 → late；成功時 checkedInAt 使用 lockedNow", async () => {
      at("2026-11-26T09:50");
      const t = build();
      t.setRow(row({ start: "2026-11-26T10:00", end: "2026-11-26T11:00" }));
      t.setOnLock(jumpTo("2026-11-26T10:16"));
      expect(dump(await t.send("fcr:ci-ok|r=5"))).toContain("已超過簽到時間");
      expect(t.order).not.toContain("update");

      at("2026-11-26T09:50");
      const t2 = build();
      t2.setRow(row({ start: "2026-11-26T10:00", end: "2026-11-26T11:00" }));
      t2.setUpdate([[{ id: 5 }], 1]);
      t2.setOnLock(jumpTo("2026-11-26T09:55"));
      await t2.send("fcr:ci-ok|r=5");
      const update = t2.queries.find((q) => q.sql.includes("UPDATE"));
      expect(update?.params?.[2]).toEqual(tp("2026-11-26T09:55"));
    });
  });

  describe("鎖內身分重驗與重疊引導", () => {
    it.each(["Coach", "Trainee"] as const)(
      "同一個 LINE 帳號變成 %s → cxl-ok / ci-ok / rsv-ok 都回身分衝突，且不寫入",
      async (kind) => {
        at("2026-11-26T09:00");
        const t = build();
        t.setRow(row());
        t.setIdentityConflict(kind);
        const conflict = "無法使用自由教練場租功能";
        expect(dump(await t.send("fcr:cxl-ok|r=5"))).toContain(conflict);
        expect(dump(await t.send("fcr:ci-ok|r=5"))).toContain(conflict);
        expect(dump(await t.send("fcr:rsv-ok|s=202611261000"))).toContain(
          conflict,
        );
        expect(t.order).not.toContain("update");
        expect(t.order).not.toContain("insert");
      },
    );

    it("重疊對象在簽到時間窗內且尚未簽到：即使時段完全相同也引導場租簽到", async () => {
      at("2026-11-26T10:00");
      const t = build();
      // 當下時段預約 10:00~11:00 撞到 Founder 代建的同時段預約
      t.setOverlap({
        id: 9,
        startAt: tp("2026-11-26T10:00"),
        endAt: tp("2026-11-26T11:00"),
        status: "Reserved",
      });
      const messages = await t.send("fcr:rsv-ok|s=202611261000|w=1");
      expect(actionsOf(messages).map((a) => a.data)).toEqual(["fcr:ci"]);
      expect(t.order).not.toContain("insert");
    });

    it("重疊對象不在簽到時間窗內且完全相同 → 此時段已登記過", async () => {
      at("2026-11-26T09:00");
      const t = build();
      t.setOverlap({
        id: 9,
        startAt: tp("2026-11-26T14:00"),
        endAt: tp("2026-11-26T15:00"),
        status: "Reserved",
      });
      const messages = await t.send("fcr:rsv-ok|s=202611261400");
      expect(dump(messages)).toContain("此時段已登記過");
    });

    it("ci-ok 成功寫一行 checkin 稽核 log（不含 userId）", async () => {
      at("2026-11-26T10:00");
      const t = build();
      t.setRow(row({ start: "2026-11-26T10:00", end: "2026-11-26T11:00" }));
      t.setUpdate([[{ id: 5 }], 1]);
      await t.send("fcr:ci-ok|r=5");
      const lines = logLines();
      expect(lines).toEqual([
        "freelance-rental:audit action=checkin actor=coach adminCoachId=- coachId=7 rentalId=5 range=2026-11-26T02:00:00.000Z~2026-11-26T03:00:00.000Z",
      ]);
    });
  });

  describe("併發交錯（ci-ok 與 cxl-ok）", () => {
    it("ci-ok 先成功（狀態變 CheckedIn）→ cxl-ok 拒絕", async () => {
      const t = build();
      t.setRow(row({ status: VenueRentalStatus.CheckedIn }));
      const messages = await t.send("fcr:cxl-ok|r=5");
      expect(dump(messages)).toContain("此預約已簽到，無法取消");
    });

    it("cxl-ok 先成功（已軟刪除）→ ci-ok 回覆找不到此預約", async () => {
      const t = build();
      // ci-ok 的 SELECT 過濾 deletedDate IS NULL：已取消的列查不到
      t.setRow(null);
      const messages = await t.send("fcr:ci-ok|r=5");
      expect(dump(messages)).toContain("找不到此預約");
    });
  });
});
