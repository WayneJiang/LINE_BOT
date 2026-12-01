import { Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { VenueRentalStatus } from "../enums/enum-constant";
import {
  CHECKED_IN_NOW_SQL,
  CHECKIN_ELIGIBLE_SQL,
} from "../utils/rental-cancel";
import { CHECKIN_DEADLINE_SQL } from "../utils/rental-status";
import { RENTAL_DURATION_TEXT } from "../utils/rental-messages";
import {
  CHECKIN_WINDOW_MINUTES,
  CLOSE_TIME,
  MAX_RENTAL_MINUTES,
  OPEN_TIME,
  endOfTaipeiDay,
  formatClock,
  formatTaipei,
  lastStartOf,
  latestReservableStart,
  nextReservableStart,
  parsePickerDatetime,
  rentalEnd,
} from "../utils/rental-time";
import { OVERLAP_SQL } from "../utils/overlap";
import { FreelanceRentalLineService } from "./freelance-rental-line.service";

const USER = `U${"a".repeat(32)}`;

/** 台北牆上時間（可帶秒）→ 毫秒 */
const ms = (value: string): number => {
  const [date, time] = value.split("T");
  const base = parsePickerDatetime(`${date}T${time.slice(0, 5)}`);
  const seconds = time.length > 5 ? Number(time.slice(6)) : 0;
  return base.getTime() + seconds * 1000;
};
const tp = (value: string): Date => new Date(ms(value));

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
type Msg = {
  type: string;
  text?: string;
  contents?: { footer?: { contents: { action: Action }[] } };
};

const actionsOf = (messages: Msg[]): Action[] =>
  messages.flatMap(
    (m) => m.contents?.footer?.contents.map((c) => c.action) ?? [],
  );
const dump = (messages: Msg[]): string => JSON.stringify(messages);

function build(
  opts: {
    isCoach?: boolean;
    isTrainee?: boolean;
    coach?: { id: number; name: string } | null;
  } = {},
) {
  const order: string[] = [];
  const replies: Msg[][] = [];
  const queries: { sql: string; params?: unknown[] }[] = [];
  let managerImpl: (sql: string, params?: unknown[]) => unknown = () => [];
  let dataSourceImpl: (sql: string, params?: unknown[]) => unknown = () => [];
  let coachActive = true;

  const coach = opts.coach === undefined ? { id: 7, name: "小明" } : opts.coach;

  const coachRepo = {
    exists: jest.fn().mockResolvedValue(!!opts.isCoach),
  };
  const traineeRepo = {
    exists: jest.fn().mockResolvedValue(!!opts.isTrainee),
  };
  const freelanceRepo = {
    findOne: jest.fn().mockResolvedValue(coach),
    // link 之後確認教練仍有效（預設有效）
    exists: jest.fn().mockResolvedValue(true),
    update: jest.fn().mockImplementation(() => {
      order.push("update");
      return Promise.resolve(undefined);
    }),
  };

  const insert = jest.fn().mockImplementation(() => {
    order.push("insert");
    return Promise.resolve(undefined);
  });
  const manager = {
    query: jest.fn((sql: string, params?: unknown[]) => {
      queries.push({ sql, params });
      if (sql.startsWith("SET LOCAL")) {
        order.push("timeout");
        return Promise.resolve([]);
      }
      if (sql.includes("pg_advisory_xact_lock")) {
        order.push("lock");
        return Promise.resolve([]);
      }
      if (sql.includes('FROM "Coach"') || sql.includes('FROM "Trainee"')) {
        return Promise.resolve([]);
      }
      if (sql.includes('FROM "FreelanceCoach"')) {
        order.push("exists");
        return Promise.resolve(coachActive ? [{ id: 7 }] : []);
      }
      if (
        sql.includes('FROM "VenueRental"') &&
        sql.includes("make_interval(mins => $5)")
      ) {
        order.push("overlap");
      } else if (sql.includes('UPDATE "VenueRental"')) {
        order.push("checkin-update");
      } else {
        order.push("select");
      }
      return Promise.resolve(managerImpl(sql, params));
    }),
    getRepository: jest.fn().mockReturnValue({ insert }),
  };
  const dataSource = {
    transaction: jest.fn((fn: (m: unknown) => Promise<unknown>) => fn(manager)),
    query: jest.fn((sql: string, params?: unknown[]) => {
      queries.push({ sql, params });
      return Promise.resolve(dataSourceImpl(sql, params));
    }),
  };
  const richMenu = {
    link: jest.fn().mockImplementation(() => {
      order.push("link");
      return Promise.resolve("ok");
    }),
    unlink: jest.fn().mockImplementation(() => {
      order.push("unlink");
      return Promise.resolve("ok");
    }),
  };
  const client = {
    replyMessage: jest.fn().mockImplementation((r: { messages: Msg[] }) => {
      order.push("reply");
      replies.push(r.messages);
      return Promise.resolve({});
    }),
    showLoadingAnimation: jest.fn(),
    getProfile: jest.fn(),
  };

  const service = new FreelanceRentalLineService(
    new ConfigService({ LINE_MESSAGE_CHANNEL_ACCESS_TOKEN: "test" }),
    coachRepo as never,
    traineeRepo as never,
    freelanceRepo as never,
    dataSource as never,
    richMenu as never,
  );
  (service as unknown as { client: unknown }).client = client;

  const post = async (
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

  return {
    service,
    order,
    replies,
    queries,
    coachRepo,
    traineeRepo,
    freelanceRepo,
    manager,
    insert,
    dataSource,
    richMenu,
    client,
    post,
    setCoachActive: (value: boolean) => {
      coachActive = value;
    },
    setManager: (fn: typeof managerImpl) => {
      managerImpl = fn;
    },
    setDataSource: (fn: typeof dataSourceImpl) => {
      dataSourceImpl = fn;
    },
  };
}

const at = (value: string) => {
  jest.useFakeTimers({ now: ms(value), doNotFake: [...ALL_TIMERS] });
};

describe("FreelanceRentalLineService", () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    at("2026-11-26T09:00");
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  /* ---------------------------------------------------------------- *
   * 5.2 前置檢查
   * ---------------------------------------------------------------- */
  describe("身分檢查（5.2）", () => {
    it("同時是 Coach 與有效自由教練：回覆衝突，絕不 link 或 unlink", async () => {
      const t = build({ isCoach: true });
      const messages = await t.post("fcr:home");
      expect(dump(messages)).toContain("無法使用自由教練場租功能");
      expect(t.richMenu.link).not.toHaveBeenCalled();
      expect(t.richMenu.unlink).not.toHaveBeenCalled();
      expect(t.freelanceRepo.update).not.toHaveBeenCalled();
    });

    it("同時是 Trainee 與有效自由教練：同樣被擋下", async () => {
      const t = build({ isTrainee: true });
      await t.post("fcr:rsv");
      expect(t.richMenu.link).not.toHaveBeenCalled();
      expect(t.richMenu.unlink).not.toHaveBeenCalled();
    });

    it.each([
      ["Trainee", { isTrainee: true }],
      ["Coach", { isCoach: true }],
    ])(
      "%s 誤送 fcr:* postback：回覆「僅限自由教練」，不呼叫任何選單 API（Q31）",
      async (_n, o) => {
        const t = build({ ...o, coach: null });
        const messages = await t.post("fcr:ci");
        expect(messages[0].text).toBe("此功能僅限已綁定的自由教練使用");
        expect(t.richMenu.link).not.toHaveBeenCalled();
        expect(t.richMenu.unlink).not.toHaveBeenCalled();
      },
    );

    it("非自由教練、也不是 Coach / Trainee 送出 fcr:* postback：reply 之後 unlink 一次（不帶任何選項）", async () => {
      const t = build({ coach: null });
      const messages = await t.post("fcr:ci");
      expect(messages[0].text).toBe("此功能僅限已綁定的自由教練使用");
      expect(t.richMenu.unlink).toHaveBeenCalledTimes(1);
      expect(t.richMenu.unlink).toHaveBeenCalledWith(USER);
      expect(t.order.indexOf("reply")).toBeLessThan(t.order.indexOf("unlink"));
      expect(t.richMenu.link).not.toHaveBeenCalled();
      expect(t.freelanceRepo.update).not.toHaveBeenCalled();
    });

    it("非自由教練的 unlink 失敗（或被保護入口擋下）：不拋出、不寫 DB", async () => {
      for (const result of ["failed", "skipped-conflict"]) {
        const t = build({ coach: null });
        t.richMenu.unlink.mockResolvedValue(result);
        await expect(t.post("fcr:ci")).resolves.toBeDefined();
        expect(t.richMenu.unlink).toHaveBeenCalledTimes(1);
        expect(t.freelanceRepo.update).not.toHaveBeenCalled();
      }
    });

    it("非自由教練：文字指令不觸發 unlink（只有 fcr:* postback 才補救）", async () => {
      const t = build({ coach: null });
      await t.service.handleText({
        type: "message",
        replyToken: "rt",
        source: { type: "user", userId: USER },
        message: { type: "text", text: "場租" },
      } as never);
      expect(t.richMenu.unlink).not.toHaveBeenCalled();
    });

    it("有效的自由教練繼續流程；不呼叫 showLoadingAnimation / getProfile", async () => {
      const t = build();
      const messages = await t.post("fcr:home");
      expect(actionsOf(messages).map((a) => a.data)).toEqual([
        "fcr:rsv",
        "fcr:my",
        "fcr:ci",
      ]);
      expect(t.client.showLoadingAnimation).not.toHaveBeenCalled();
      expect(t.client.getProfile).not.toHaveBeenCalled();
    });

    it.each(["fcr:home", "fcr:rsv", "fcr:ci", "fcr:garbage"])(
      "有效的自由教練送出 %s：postback 不補 link、不 unlink、不寫 DB",
      async (data) => {
        const t = build();
        await t.post(data);
        expect(t.richMenu.link).not.toHaveBeenCalled();
        expect(t.richMenu.unlink).not.toHaveBeenCalled();
        expect(t.freelanceRepo.update).not.toHaveBeenCalled();
      },
    );

    it("群組 / 非 user 來源 → 拒絕；userId 格式錯誤 → 結束", async () => {
      const t = build();
      const group = await t.post("fcr:home", undefined, {
        type: "group",
        groupId: "G1",
        userId: USER,
      });
      expect(group[0].text).toBe("請於一對一聊天中使用此功能");
      const bad = await t.post("fcr:home", undefined, {
        type: "user",
        userId: "bad",
      });
      expect(bad).toEqual([]);
      expect(t.coachRepo.exists).toHaveBeenCalledTimes(0);
    });
  });

  /* ---------------------------------------------------------------- *
   * 預約
   * ---------------------------------------------------------------- */
  describe("預約流程", () => {
    it("開始 picker：min = earliestReservableStart、initial = nextReservableStart", async () => {
      at("2026-11-26T09:10");
      const t = build();
      let picker = actionsOf(await t.post("fcr:rsv"))[0];
      expect(picker.type).toBe("datetimepicker");
      expect(picker.data).toBe("fcr:rsv-start");
      // 09:00 已開始但仍在簽到時間窗內
      expect(picker.min).toBe("2026-11-26T09:00");
      expect(picker.initial).toBe("2026-11-26T09:30");

      at("2026-11-26T14:05");
      picker = actionsOf(await t.post("fcr:rsv"))[0];
      expect(picker.min).toBe("2026-11-26T14:00");
      expect(picker.initial).toBe("2026-11-26T14:30");

      at("2026-11-26T21:10");
      picker = actionsOf(await t.post("fcr:rsv"))[0];
      expect(picker.min).toBe("2026-11-26T21:00");
      expect(picker.initial).toBe("2026-11-27T06:00");

      at("2026-11-26T21:40");
      picker = actionsOf(await t.post("fcr:rsv"))[0];
      expect(picker.min).toBe("2026-11-27T06:00");
      expect(picker.initial).toBe("2026-11-27T06:00");

      at("2026-11-26T04:10");
      picker = actionsOf(await t.post("fcr:rsv"))[0];
      expect(picker.min).toBe("2026-11-26T06:00");
    });

    it("說明文字：固定時長、營業時間、最晚開始、當下時段、連續預約（數字以常數組出）", async () => {
      const t = build();
      const text = dump(await t.post("fcr:rsv"));
      expect(text).toContain(`每筆預約固定 ${RENTAL_DURATION_TEXT}`);
      expect(text).toContain(
        `可預約時間：每日 ${OPEN_TIME}–${CLOSE_TIME}（最晚 ${formatClock(lastStartOf(tp("2026-11-26T09:00")))} 開始）`,
      );
      expect(text).toContain(`開始後 ${CHECKIN_WINDOW_MINUTES} 分鐘內`);
      expect(text).toContain("連續預約相鄰的時段");
    });

    it.each([["2026-11-27T05:30"], ["2026-11-27T22:00"], ["2026-11-27T21:30"]])(
      "rsv-start 選 %s → OUTSIDE_HOURS，並附上 picker",
      async (value) => {
        const t = build();
        const messages = await t.post("fcr:rsv-start", value);
        expect(messages[0].text).toMatch(/開始時間須在 06:00–21:00/);
        expect(actionsOf(messages)[0].data).toBe("fcr:rsv-start");
      },
    );

    it("rsv-start 選已超過簽到時間窗的時段 → START_IN_PAST（文案不含「場租簽到」）", async () => {
      const t = build();
      const messages = await t.post("fcr:rsv-start", "2026-11-26T08:00");
      expect(messages[0].text).toContain("此時段已超過可預約的時間");
      expect(messages[0].text).not.toContain("場租簽到");
      expect(actionsOf(messages)[0].type).toBe("datetimepicker");
    });

    it("rsv-start 選 14:15 → 未對齊；格式錯誤 → 重新選擇", async () => {
      const t = build();
      expect(
        (await t.post("fcr:rsv-start", "2026-11-27T14:15"))[0].text,
      ).toContain("整點或半點");
      expect((await t.post("fcr:rsv-start", "garbage"))[0].text).toContain(
        "格式不正確",
      );
      expect((await t.post("fcr:rsv-start"))[0].text).toContain("格式不正確");
    });

    it("rsv-start 合法 → 不加鎖預查重疊，直接確認；沒有結束 picker、按鈕不帶 w", async () => {
      const t = build();
      const messages = await t.post("fcr:rsv-start", "2026-11-27T14:00");
      const actions = actionsOf(messages);
      expect(actions[0]).toMatchObject({
        type: "postback",
        data: "fcr:rsv-ok|s=202611271400",
      });
      expect(actions.some((a) => a.data?.startsWith("fcr:rsv-end"))).toBe(
        false,
      );
      expect(dump(messages)).toContain("11/27 14:00~15:00");
      expect(dump(messages)).toContain("共 1 小時");
      expect(dump(messages)).not.toContain("無法取消");
      expect(t.dataSource.query).toHaveBeenCalledTimes(1);
      expect(t.dataSource.transaction).not.toHaveBeenCalled();
    });

    it("rsv-start 選 21:00 → 結束 22:00", async () => {
      const t = build();
      const messages = await t.post("fcr:rsv-start", "2026-11-27T21:00");
      expect(dump(messages)).toContain("11/27 21:00~22:00");
    });

    it("rsv-start 預查發現重疊 → 回覆重疊訊息，不提供確認按鈕", async () => {
      const t = build();
      t.setDataSource(() => [
        {
          id: 1,
          startAt: tp("2026-11-27T14:30"),
          endAt: tp("2026-11-27T15:30"),
          status: VenueRentalStatus.CheckedIn,
        },
      ]);
      const messages = await t.post("fcr:rsv-start", "2026-11-27T14:00");
      expect(messages[0].text).toMatch(/重疊/);
      expect(
        actionsOf(messages).filter((a) => a.data?.includes("rsv-ok")),
      ).toEqual([]);
    });

    it("rsv-ok（一般時段）：依序執行 lock_timeout、鎖、重疊檢查、insert；固定 60 分、UTC、不含 source", async () => {
      const t = build();
      const messages = await t.post("fcr:rsv-ok|s=202611271430");
      expect(t.order.slice(0, 5)).toEqual([
        "timeout",
        "lock",
        "exists",
        "overlap",
        "insert",
      ]);
      expect(dump(messages)).toContain("預約完成");
      expect(dump(messages)).toMatch(/請於 14:15~14:45 使用「場租簽到」/);
      const values = (t.insert.mock.calls as unknown[][])[0][0] as {
        freelanceCoach: { id: number };
        startAt: Date;
        endAt: Date;
        status: string;
      };
      expect(values.freelanceCoach).toEqual({ id: 7 });
      expect(values.startAt.toISOString()).toBe("2026-11-27T06:30:00.000Z");
      expect(values.endAt.toISOString()).toBe("2026-11-27T07:30:00.000Z");
      expect(values.status).toBe("Reserved");
      expect(Object.keys(values)).not.toContain("source");
      // 沒有簽到確認，也沒有「接著預約」（任何以 fcr:rsv-ok 開頭的按鈕）
      const data = actionsOf(messages).map((a) => a.data);
      expect(data.some((d) => d?.startsWith("fcr:ci-ok"))).toBe(false);
      expect(data).not.toContain("fcr:ci-later");
      expect(data.some((d) => d?.startsWith("fcr:rsv-ok"))).toBe(false);
      const lock = t.queries.find((q) =>
        q.sql.includes("pg_advisory_xact_lock"),
      );
      expect(lock?.params?.[1]).toBe(7);
    });

    it("rsv-ok 重新驗證：營業時間外、過去、未對齊都被拒絕，不進入鎖", async () => {
      const t = build();
      for (const data of [
        "fcr:rsv-ok|s=202611270530",
        "fcr:rsv-ok|s=202611272130",
        "fcr:rsv-ok|s=202611260800",
        "fcr:rsv-ok|s=202611271415",
      ]) {
        await t.post(data);
      }
      expect(t.dataSource.transaction).not.toHaveBeenCalled();
      expect(t.insert).not.toHaveBeenCalled();
    });

    describe("當下時段（已開始、仍在簽到時間窗內）", () => {
      const withId = (t: ReturnType<typeof build>) =>
        t.insert.mockImplementation(() => {
          t.order.push("insert");
          return Promise.resolve({ identifiers: [{ id: 55 }] });
        });

      it("確認畫面含「已開始，無法取消」警告，按鈕帶 w=1", async () => {
        at("2026-11-26T14:05");
        const t = build();
        const messages = await t.post("fcr:rsv-start", "2026-11-26T14:00");
        expect(dump(messages)).toContain(
          `此時段已開始，預約後無法取消，請於 14:15 前簽到`,
        );
        expect(actionsOf(messages)[0].data).toBe(
          "fcr:rsv-ok|s=202611261400|w=1",
        );
      });

      it("now == start 也算已開始（警告與 w=1）", async () => {
        at("2026-11-26T14:00");
        const t = build();
        const messages = await t.post("fcr:rsv-start", "2026-11-26T14:00");
        expect(dump(messages)).toContain("此時段已開始");
        expect(actionsOf(messages)[0].data).toContain("|w=1");
      });

      it("13:50 選 14:00（尚未開始）→ 沒有警告、不帶 w", async () => {
        at("2026-11-26T13:50");
        const t = build();
        const messages = await t.post("fcr:rsv-start", "2026-11-26T14:00");
        expect(dump(messages)).not.toContain("無法取消");
        expect(actionsOf(messages)[0].data).toBe("fcr:rsv-ok|s=202611261400");
      });

      it("按下確認 → insert Reserved，再跳出「是否現在簽到」（簽到沿用 ci-ok、先不要為 ci-later），稽核 action=create", async () => {
        at("2026-11-26T14:05");
        const t = build();
        withId(t);
        const log = jest
          .spyOn(Logger.prototype, "log")
          .mockImplementation(() => undefined);
        const messages = await t.post("fcr:rsv-ok|s=202611261400|w=1");
        expect(t.insert).toHaveBeenCalledTimes(1);
        const values = (t.insert.mock.calls as unknown[][])[0][0] as {
          status: string;
        };
        expect(values.status).toBe("Reserved");
        expect((messages[0] as unknown as { altText: string }).altText).toBe(
          "預約完成，是否現在簽到",
        );
        expect(actionsOf(messages).map((a) => a.data)).toEqual([
          "fcr:ci-ok|r=55",
          "fcr:ci-later",
        ]);
        expect(actionsOf(messages).map((a) => a.label)).toEqual([
          "簽到",
          "先不要",
        ]);
        expect(dump(messages)).toContain("是否現在簽到");
        expect(dump(messages)).toContain("請於 14:15 前簽到");
        expect(dump(messages)).toContain("此時段已開始，無法取消");
        const lines = (log.mock.calls as string[][]).map((c) => c[0]);
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain("action=create actor=coach");
        expect(lines[0]).toContain("rentalId=55");
      });

      it("rentalId 取不到（null）→ 「簽到」改為「場租簽到」fcr:ci", async () => {
        at("2026-11-26T14:05");
        const t = build();
        const messages = await t.post("fcr:rsv-ok|s=202611261400|w=1");
        expect(actionsOf(messages).map((a) => a.data)).toEqual([
          "fcr:ci",
          "fcr:ci-later",
        ]);
      });

      it("13:51 預約 14:00（尚未開始、在時間窗內）→ 跳出簽到確認，但沒有「無法取消」字樣", async () => {
        at("2026-11-26T13:51");
        const t = build();
        withId(t);
        const messages = await t.post("fcr:rsv-ok|s=202611261400");
        expect(actionsOf(messages).map((a) => a.data)).toEqual([
          "fcr:ci-ok|r=55",
          "fcr:ci-later",
        ]);
        expect(dump(messages)).not.toContain("無法取消");
      });

      it("接著送 ci-ok → checkInConfirm 完成（UPDATE 參數含本人 id 與 lockedNow），回覆簽到完成", async () => {
        at("2026-11-26T14:05");
        const t = build();
        withId(t);
        await t.post("fcr:rsv-ok|s=202611261400|w=1");
        t.setManager((sql) => {
          if (sql.includes("make_interval(mins => $5)")) return [];
          if (sql.includes('UPDATE "VenueRental"')) return [[{ id: 55 }], 1];
          return [
            {
              id: 55,
              startAt: tp("2026-11-26T14:00"),
              endAt: tp("2026-11-26T15:00"),
              status: VenueRentalStatus.Reserved,
              createdDate: tp("2026-11-26T14:05"),
            },
          ];
        });
        const messages = await t.post("fcr:ci-ok|r=55");
        expect(dump(messages)).toContain("簽到完成");
        const update = t.queries.find((q) =>
          q.sql.includes('UPDATE "VenueRental"'),
        );
        expect(update?.params?.slice(0, 2)).toEqual([55, 7]);
        expect(update?.params?.[2]).toEqual(tp("2026-11-26T14:05"));
      });

      it("14:16 選 14:00 → START_IN_PAST；選 14:30 → 成功並跳出簽到確認", async () => {
        at("2026-11-26T14:16");
        const t = build();
        withId(t);
        const past = await t.post("fcr:rsv-start", "2026-11-26T14:00");
        expect(past[0].text).toContain("此時段已超過可預約的時間");
        const next = await t.post("fcr:rsv-start", "2026-11-26T14:30");
        expect(actionsOf(next)[0].data).toBe("fcr:rsv-ok|s=202611261430");
        const done = await t.post("fcr:rsv-ok|s=202611261430");
        expect(actionsOf(done).map((a) => a.data)).toEqual([
          "fcr:ci-ok|r=55",
          "fcr:ci-later",
        ]);
      });

      it("連點 rsv-ok（當下時段）：第二次引導簽到（不是「已登記過」），只 insert 一次", async () => {
        at("2026-11-26T14:05");
        const t = build();
        withId(t);
        await t.post("fcr:rsv-ok|s=202611261400|w=1");
        t.setManager((sql) =>
          sql.includes("make_interval(mins => $5)")
            ? [
                {
                  id: 55,
                  startAt: tp("2026-11-26T14:00"),
                  endAt: tp("2026-11-26T15:00"),
                  status: VenueRentalStatus.Reserved,
                },
              ]
            : [],
        );
        const second = await t.post("fcr:rsv-ok|s=202611261400|w=1");
        expect(dump(second)).toContain("若已到場，請改為簽到該預約");
        expect(dump(second)).not.toContain("此時段已登記過");
        expect(actionsOf(second).map((a) => a.data)).toContain("fcr:ci");
        expect(t.insert).toHaveBeenCalledTimes(1);
      });

      it("連點 rsv-ok（一般時段）：第二次「此時段已登記過」，只 insert 一次", async () => {
        at("2026-11-26T14:05");
        const t = build();
        await t.post("fcr:rsv-ok|s=202611261600");
        t.setManager((sql) =>
          sql.includes("make_interval(mins => $5)")
            ? [
                {
                  id: 56,
                  startAt: tp("2026-11-26T16:00"),
                  endAt: tp("2026-11-26T17:00"),
                  status: VenueRentalStatus.Reserved,
                },
              ]
            : [],
        );
        const second = await t.post("fcr:rsv-ok|s=202611261600");
        expect(second[0].text).toBe("此時段已登記過，不會重複建立");
        expect(t.insert).toHaveBeenCalledTimes(1);
      });
    });

    describe("「確認預約」跨過開始時間（w=1 旗標）", () => {
      it("13:58 產生的卡片（無 w），14:01 才按 → 不取鎖、不 insert，回更新後含警告與 w=1 的卡片", async () => {
        at("2026-11-26T14:01");
        const t = build();
        const messages = await t.post("fcr:rsv-ok|s=202611261400");
        expect(t.dataSource.transaction).not.toHaveBeenCalled();
        expect(t.insert).not.toHaveBeenCalled();
        expect(dump(messages)).toContain("此時段已在您確認前開始，請再次確認");
        expect(dump(messages)).toContain("此時段已開始，預約後無法取消");
        expect(actionsOf(messages)[0].data).toBe(
          "fcr:rsv-ok|s=202611261400|w=1",
        );
      });

      it("同上但鎖外重疊預查有重疊 → 回重疊訊息，不 insert、不取鎖", async () => {
        at("2026-11-26T14:01");
        const t = build();
        t.setDataSource(() => [
          {
            id: 1,
            startAt: tp("2026-11-26T14:30"),
            endAt: tp("2026-11-26T15:30"),
            status: VenueRentalStatus.CheckedIn,
          },
        ]);
        const messages = await t.post("fcr:rsv-ok|s=202611261400");
        expect(messages[0].text).toMatch(/重疊/);
        expect(t.dataSource.transaction).not.toHaveBeenCalled();
        expect(t.insert).not.toHaveBeenCalled();
      });

      it("13:59:59.900 送出、等鎖到 14:00:00.100 → 鎖內不 insert，回以 lockedAt 產生、帶 w=1 的卡片", async () => {
        at("2026-11-26T13:59");
        jest.setSystemTime(tp("2026-11-26T13:59").getTime() + 59_900);
        const t = build();
        t.manager.query.mockImplementationOnce(() => {
          jest.setSystemTime(tp("2026-11-26T14:00").getTime() + 100);
          return Promise.resolve([]);
        });
        const messages = await t.post("fcr:rsv-ok|s=202611261400");
        expect(t.insert).not.toHaveBeenCalled();
        expect(dump(messages)).toContain("此時段已在您確認前開始，請再次確認");
        expect(actionsOf(messages)[0].data).toBe(
          "fcr:rsv-ok|s=202611261400|w=1",
        );
      });

      it("14:05 送 w=1 → 建立", async () => {
        at("2026-11-26T14:05");
        const t = build();
        await t.post("fcr:rsv-ok|s=202611261400|w=1");
        expect(t.insert).toHaveBeenCalledTimes(1);
      });

      it("13:51 送 w=1（尚未開始，旗標無作用）→ 正常建立", async () => {
        at("2026-11-26T13:51");
        const t = build();
        await t.post("fcr:rsv-ok|s=202611261400|w=1");
        expect(t.insert).toHaveBeenCalledTimes(1);
      });

      it("14:16 送 w=1 → START_IN_PAST + 重新選擇，不取鎖、不 insert（旗標不能放寬時間窗）", async () => {
        at("2026-11-26T14:16");
        const t = build();
        const messages = await t.post("fcr:rsv-ok|s=202611261400|w=1");
        expect(messages[0].text).toContain("此時段已超過可預約的時間");
        expect(actionsOf(messages)[0].type).toBe("datetimepicker");
        expect(t.dataSource.transaction).not.toHaveBeenCalled();
        expect(t.insert).not.toHaveBeenCalled();
      });

      it("14:16 送無 w → START_IN_PAST（先於重新確認）", async () => {
        at("2026-11-26T14:16");
        const t = build();
        const messages = await t.post("fcr:rsv-ok|s=202611261400");
        expect(messages[0].text).toContain("此時段已超過可預約的時間");
        expect(t.insert).not.toHaveBeenCalled();
      });

      it("14:14:59 送 w=1、鎖內 lockedNow = 14:15:00.200 → START_IN_PAST + retryStart，不 insert", async () => {
        at("2026-11-26T14:14");
        jest.setSystemTime(tp("2026-11-26T14:14").getTime() + 59_000);
        const t = build();
        t.manager.query.mockImplementationOnce(() => {
          jest.setSystemTime(tp("2026-11-26T14:15").getTime() + 200);
          return Promise.resolve([]);
        });
        const messages = await t.post("fcr:rsv-ok|s=202611261400|w=1");
        expect(messages[0].text).toContain("此時段已超過可預約的時間");
        expect(actionsOf(messages)[0].type).toBe("datetimepicker");
        expect(t.insert).not.toHaveBeenCalled();
      });

      it("14:15:00.000 送 w=1、lockedNow 仍為 14:15:00.000 → 成功；14:15:00.001 才按 ci-ok → late 文案與「預約場租」", async () => {
        at("2026-11-26T14:15");
        const t = build();
        await t.post("fcr:rsv-ok|s=202611261400|w=1");
        expect(t.insert).toHaveBeenCalledTimes(1);

        jest.setSystemTime(tp("2026-11-26T14:15").getTime() + 1);
        t.setManager((sql) =>
          sql.includes("make_interval(mins => $5)") || sql.includes("UPDATE")
            ? []
            : [
                {
                  id: 5,
                  startAt: tp("2026-11-26T14:00"),
                  endAt: tp("2026-11-26T15:00"),
                  status: VenueRentalStatus.Reserved,
                },
              ],
        );
        const late = await t.post("fcr:ci-ok|r=5");
        expect(dump(late)).toContain("已超過簽到時間");
        expect(actionsOf(late).map((a) => a.data)).toEqual(["fcr:rsv"]);
        expect(t.order).not.toContain("checkin-update");
      });
    });

    describe("重疊的回覆（4.5）", () => {
      const overlapWith = (row: object) => {
        const t = build();
        t.setManager((sql) =>
          sql.includes("make_interval(mins => $5)") ? [{ id: 9, ...row }] : [],
        );
        return t;
      };

      it("時段完全相同 → 不會重複建立", async () => {
        const t = overlapWith({
          startAt: tp("2026-11-27T14:00"),
          endAt: tp("2026-11-27T15:00"),
          status: VenueRentalStatus.Reserved,
        });
        const messages = await t.post("fcr:rsv-ok|s=202611271400");
        expect(messages[0].text).toBe("此時段已登記過，不會重複建立");
        expect(t.insert).not.toHaveBeenCalled();
      });

      it("與時間窗開放中的預約重疊 → 引導改為簽到（附上 fcr:ci）", async () => {
        at("2026-11-27T14:05");
        const t = overlapWith({
          startAt: tp("2026-11-27T14:00"),
          endAt: tp("2026-11-27T16:00"),
          status: VenueRentalStatus.Reserved,
        });
        const messages = await t.post("fcr:rsv-ok|s=202611271430");
        expect(dump(messages)).toContain("若已到場，請改為簽到該預約");
        expect(actionsOf(messages).map((a) => a.data)).toContain("fcr:ci");
        expect(t.insert).not.toHaveBeenCalled();
      });

      it("其他重疊 → 請重新選擇", async () => {
        const t = overlapWith({
          startAt: tp("2026-11-27T14:00"),
          endAt: tp("2026-11-27T16:00"),
          status: VenueRentalStatus.CheckedIn,
        });
        const messages = await t.post("fcr:rsv-ok|s=202611271500");
        expect(messages[0].text).toMatch(/的場租重疊，請重新選擇/);
      });

      it("23505 → 不會重複建立；55P03 → 系統忙碌；其他 → 固定訊息", async () => {
        const t = build();
        t.insert.mockRejectedValueOnce(
          Object.assign(new Error("d"), { code: "23505" }),
        );
        expect((await t.post("fcr:rsv-ok|s=202611271400"))[0].text).toBe(
          "此時段已登記過，不會重複建立",
        );

        t.manager.query.mockImplementationOnce(() =>
          Promise.reject(Object.assign(new Error("l"), { code: "55P03" })),
        );
        expect((await t.post("fcr:rsv-ok|s=202611271400"))[0].text).toBe(
          "系統忙碌，請稍後再試",
        );

        t.insert.mockRejectedValueOnce(new Error("boom"));
        expect((await t.post("fcr:rsv-ok|s=202611271400"))[0].text).toBe(
          "系統發生錯誤，請稍後再試",
        );
      });
    });
  });

  /* ---------------------------------------------------------------- *
   * 簽到
   * ---------------------------------------------------------------- */
  describe("簽到流程", () => {
    const row = (id: number, start: string, end: string) => ({
      id,
      startAt: tp(start),
      endAt: tp(end),
    });

    it("06:00 的預約在 05:45 可以簽到", async () => {
      at("2026-11-27T05:45");
      const t = build();
      t.setDataSource(() => [row(5, "2026-11-27T06:00", "2026-11-27T08:00")]);
      const messages = await t.post("fcr:ci");
      expect(actionsOf(messages)[0]).toMatchObject({
        type: "postback",
        data: "fcr:ci-ok|r=5",
      });
      const params = t.queries[0].params;
      expect(params[0]).toBe(7);
      expect((params[1] as Date).toISOString()).toBe(
        tp("2026-11-27T05:45").toISOString(),
      );
    });

    it("1 筆：確認簽到；2 筆：逐筆列出；11 筆：最多 10 筆", async () => {
      at("2026-11-27T14:00");
      const t = build();
      t.setDataSource(() => [row(1, "2026-11-27T14:00", "2026-11-27T15:00")]);
      expect(actionsOf(await t.post("fcr:ci")).map((a) => a.data)).toEqual([
        "fcr:ci-ok|r=1",
      ]);

      t.setDataSource(() => [
        row(1, "2026-11-27T13:50", "2026-11-27T14:30"),
        row(2, "2026-11-27T14:10", "2026-11-27T15:00"),
      ]);
      expect(actionsOf(await t.post("fcr:ci")).map((a) => a.data)).toEqual([
        "fcr:ci-ok|r=1",
        "fcr:ci-ok|r=2",
      ]);

      t.setDataSource(() =>
        Array.from({ length: 11 }, (_, i) =>
          row(i + 1, "2026-11-27T14:00", "2026-11-27T15:00"),
        ),
      );
      expect(actionsOf(await t.post("fcr:ci"))).toHaveLength(10);
    });

    describe("ci-ok", () => {
      const reserved = {
        id: 5,
        startAt: tp("2026-11-27T14:00"),
        endAt: tp("2026-11-27T16:00"),
        status: VenueRentalStatus.Reserved,
        // 窗外建立：簽到截止等同 start + 時間窗
        createdDate: tp("2026-11-20T10:00"),
      };
      const setup = (
        over: Partial<{
          select: unknown[];
          overlap: unknown[];
          updated: unknown;
        }> = {},
      ) => {
        const t = build();
        t.setManager((sql) => {
          if (sql.includes("make_interval(mins => $5)"))
            return over.overlap ?? [];
          if (sql.includes('UPDATE "VenueRental"'))
            return over.updated ?? [[], 0];
          return over.select ?? [reserved];
        });
        return t;
      };

      it("在鎖內執行：鎖 → 讀取 → 重疊檢查 → 條件式 UPDATE，成功回覆簽到完成", async () => {
        at("2026-11-27T14:00");
        const t = setup({ updated: [[{ id: 5 }], 1] });
        const messages = await t.post("fcr:ci-ok|r=5");
        expect(t.order.slice(0, 6)).toEqual([
          "timeout",
          "lock",
          "exists",
          "select",
          "overlap",
          "checkin-update",
        ]);
        expect(dump(messages)).toContain("簽到完成");
        const update = t.queries.find((q) =>
          q.sql.includes('UPDATE "VenueRental"'),
        );
        expect(update?.sql).toContain(`"status" = 'Reserved'`);
        expect(update?.sql).not.toContain("BETWEEN");
        expect(update?.sql).toContain(
          `"startAt" - make_interval(mins => ${CHECKIN_WINDOW_MINUTES})`,
        );
        expect(update?.sql).toContain(`<= ${CHECKIN_DEADLINE_SQL}`);
        expect(update?.sql).not.toContain("INTERVAL '15 minutes'");
        // 鎖內 SELECT 取得 createdDate
        const select = t.queries.find((q) => q.sql.includes("SELECT id"));
        expect(select?.sql).toContain('"createdDate"');
        expect(update?.params?.slice(0, 2)).toEqual([5, 7]);
      });

      it("重疊檢查只看 CheckedIn，並排除自己", async () => {
        at("2026-11-27T14:00");
        const t = setup({ updated: [[{ id: 5 }], 1] });
        await t.post("fcr:ci-ok|r=5");
        const overlap = t.queries.find((q) =>
          q.sql.includes("make_interval(mins => $5)"),
        );
        // $6 includeReserved = false、$7 excludeId = 自己
        expect(overlap?.params?.[5]).toBe(false);
        expect(overlap?.params?.[6]).toBe(5);
      });

      it("與已簽到的紀錄重疊 → 拒絕，且不執行 UPDATE", async () => {
        at("2026-11-27T14:00");
        const t = setup({
          overlap: [
            {
              id: 6,
              startAt: tp("2026-11-27T14:30"),
              endAt: tp("2026-11-27T15:30"),
              status: VenueRentalStatus.CheckedIn,
            },
          ],
        });
        const messages = await t.post("fcr:ci-ok|r=5");
        expect(messages[0].text).toMatch(/與您已簽到的 .* 重疊，無法簽到/);
        expect(t.order).not.toContain("checkin-update");
      });

      it("W / C 交錯的反例：另一筆 W 已簽到時，簽到確認 C 在同一把鎖內看到 W 而被拒絕", async () => {
        at("2026-11-27T14:14");
        const t = setup({
          overlap: [
            {
              id: 99,
              startAt: tp("2026-11-27T14:30"),
              endAt: tp("2026-11-27T15:30"),
              status: VenueRentalStatus.CheckedIn,
            },
          ],
        });
        const messages = await t.post("fcr:ci-ok|r=5");
        expect(messages[0].text).toContain("重疊");
        expect(t.order.filter((o) => o === "checkin-update")).toEqual([]);
      });

      it.each([
        ["已簽到", "2026-11-27T14:00", VenueRentalStatus.CheckedIn, /已簽到/],
        [
          "尚未到簽到時間",
          "2026-11-27T13:40",
          VenueRentalStatus.Reserved,
          /尚未到簽到時間/,
        ],
      ])("影響 0 列：%s", async (_n, now, status, re) => {
        at(now);
        const t = setup({ select: [{ ...reserved, status }] });
        const messages = await t.post("fcr:ci-ok|r=5");
        expect(messages[0].text).toMatch(re);
      });

      it("影響 0 列：已超過簽到時間 → Flex（altText「場租簽到」）、文案插值、按鈕「預約場租」，沒有「臨時」", async () => {
        at("2026-11-27T14:20");
        const t = setup();
        const messages = await t.post("fcr:ci-ok|r=5");
        expect(dump(messages)).toContain("已超過簽到時間");
        expect(dump(messages)).toContain(
          "此預約的簽到截止為 14:15，已超過，視為未到",
        );
        expect(dump(messages)).not.toContain("臨時");
        expect((messages[0] as unknown as { altText: string }).altText).toBe(
          "場租簽到",
        );
        expect(actionsOf(messages).map((a) => a.data)).toEqual(["fcr:rsv"]);
        expect(t.order).not.toContain("checkin-update");
      });

      it("尚未到簽到時間的文案插值簽到時間窗分鐘數", async () => {
        at("2026-11-27T13:40");
        const t = setup();
        const messages = await t.post("fcr:ci-ok|r=5");
        expect(messages[0].text).toBe(
          `尚未到簽到時間（開始前 ${CHECKIN_WINDOW_MINUTES} 分鐘起可簽到）`,
        );
      });

      it("查不到（竄改 r 或已刪除）→ 找不到此預約，不執行 UPDATE", async () => {
        const t = setup({ select: [] });
        expect((await t.post("fcr:ci-ok|r=5"))[0].text).toBe("找不到此預約");
        const select = t.queries.find((q) => q.sql.includes("SELECT id"));
        // 以 freelanceCoach = $2 限制，竄改 r 查不到別人的紀錄
        expect(select?.sql).toContain(`"freelanceCoach" = $2`);
        expect(select?.params).toEqual([5, 7]);
      });

      it("冪等：重按時 UPDATE 只會成功一次（第二次回覆已簽到）", async () => {
        at("2026-11-27T14:00");
        const t = setup({ updated: [[{ id: 5 }], 1] });
        expect(dump(await t.post("fcr:ci-ok|r=5"))).toContain("簽到完成");
        t.setManager((sql) => {
          if (sql.includes("make_interval(mins => $5)")) return [];
          if (sql.includes('UPDATE "VenueRental"')) return [[], 0];
          return [{ ...reserved, status: VenueRentalStatus.CheckedIn }];
        });
        expect((await t.post("fcr:ci-ok|r=5"))[0].text).toMatch(/已簽到/);
      });

      it("拿不到鎖 → 系統忙碌", async () => {
        const t = setup();
        t.manager.query.mockImplementationOnce(() =>
          Promise.reject(Object.assign(new Error("l"), { code: "55P03" })),
        );
        expect((await t.post("fcr:ci-ok|r=5"))[0].text).toBe(
          "系統忙碌，請稍後再試",
        );
      });
    });
  });

  describe("場租簽到：沒有可簽到的預約", () => {
    const isDone = (sql: string) => sql === CHECKED_IN_NOW_SQL;
    const isHint = (sql: string) => sql.includes('"startAt" > $2::timestamp');

    it("都沒有 → 「目前沒有可簽到的預約」+「預約場租」「我的預約」；沒有任何 insert、鎖、時段按鈕", async () => {
      at("2026-11-27T14:30");
      const t = build();
      const messages = await t.post("fcr:ci");
      expect(dump(messages)).toContain("目前沒有可簽到的預約");
      expect(dump(messages)).toContain(
        `開始後 ${CHECKIN_WINDOW_MINUTES} 分鐘內仍可預約`,
      );
      expect((messages[0] as unknown as { altText: string }).altText).toBe(
        "場租簽到",
      );
      expect(actionsOf(messages).map((a) => a.data)).toEqual([
        "fcr:rsv",
        "fcr:my",
      ]);
      expect(t.insert).not.toHaveBeenCalled();
      expect(t.dataSource.transaction).not.toHaveBeenCalled();
      expect(dump(messages)).not.toContain("rci-ok");
      expect(dump(messages)).not.toContain("臨時");
    });

    it("有稍晚的預約時附提示；提示的下界為 now + 簽到時間窗", async () => {
      at("2026-11-27T05:30");
      const t = build();
      t.setDataSource((sql) =>
        isHint(sql) ? [{ startAt: tp("2026-11-27T16:00") }] : [],
      );
      const messages = await t.post("fcr:ci");
      expect(dump(messages)).toContain(
        "您今天 16:00 有預約，簽到時間為 15:45~16:15",
      );
      const hint = t.queries.find((q) => isHint(q.sql));
      expect(hint?.params?.[0]).toBe(7);
      expect(hint?.params?.[1]).toEqual(
        new Date(
          tp("2026-11-27T05:30").getTime() + CHECKIN_WINDOW_MINUTES * 60_000,
        ),
      );
    });

    it("提示查詢失敗 → 仍回「目前沒有可簽到的預約」，只記分類代碼", async () => {
      at("2026-11-27T14:30");
      const t = build();
      t.setDataSource((sql) => {
        if (isHint(sql)) {
          throw Object.assign(new Error("secret-detail"), { code: "XX000" });
        }
        return [];
      });
      const messages = await t.post("fcr:ci");
      expect(dump(messages)).toContain("目前沒有可簽到的預約");
      const logged = JSON.stringify(
        (Logger.prototype.error as jest.Mock).mock.calls,
      );
      expect(logged).toContain("later-hint-failed code=XX000");
      expect(logged).not.toContain("secret-detail");
    });

    it("已簽到：14:00–15:00 已簽到、14:30 按 → 「您已簽到」+「預約場租」「我的預約」；altText 不含時段；不取鎖、不寫入", async () => {
      at("2026-11-27T14:30");
      const t = build();
      t.setDataSource((sql) =>
        isDone(sql)
          ? [
              {
                id: 5,
                startAt: tp("2026-11-27T14:00"),
                endAt: tp("2026-11-27T15:00"),
              },
            ]
          : [],
      );
      const messages = await t.post("fcr:ci");
      expect(dump(messages)).toContain("您已簽到 11/27 14:00~15:00");
      expect(actionsOf(messages).map((a) => a.data)).toEqual([
        "fcr:rsv",
        "fcr:my",
      ]);
      const alt = (messages[0] as unknown as { altText: string }).altText;
      expect(alt).toBe("場租簽到");
      expect(alt).not.toContain("14:00");
      expect(t.insert).not.toHaveBeenCalled();
      expect(t.dataSource.transaction).not.toHaveBeenCalled();
      const done = t.queries.find((q) => isDone(q.sql));
      expect(done?.params).toEqual([
        7,
        tp("2026-11-27T14:30"),
        MAX_RENTAL_MINUTES,
        CHECKIN_WINDOW_MINUTES,
      ]);
    });

    it("跨教練隔離：CHECKED_IN_NOW_SQL 的 $1 是本人 id（mock 依 $1 回傳），B 的紀錄不會出現在 A 的回覆", async () => {
      at("2026-11-27T14:30");
      const t = build();
      t.setDataSource((sql, params) =>
        isDone(sql) && params?.[0] === 8
          ? [
              {
                id: 9,
                startAt: tp("2026-11-27T14:00"),
                endAt: tp("2026-11-27T15:00"),
              },
            ]
          : [],
      );
      const messages = await t.post("fcr:ci");
      expect(dump(messages)).toContain("目前沒有可簽到的預約");
      expect(dump(messages)).not.toContain("14:00~15:00");
      expect(t.queries.find((q) => isDone(q.sql))?.params?.[0]).toBe(7);
    });

    it("14:50：14:00 已簽到、15:00 的 Reserved 已進入時間窗 → 先引導簽到 15:00（先查 Reserved）", async () => {
      at("2026-11-27T14:50");
      const t = build();
      t.setDataSource((sql) =>
        isDone(sql)
          ? [
              {
                id: 5,
                startAt: tp("2026-11-27T14:00"),
                endAt: tp("2026-11-27T15:00"),
              },
            ]
          : [
              {
                id: 6,
                startAt: tp("2026-11-27T15:00"),
                endAt: tp("2026-11-27T16:00"),
              },
            ],
      );
      const messages = await t.post("fcr:ci");
      expect(actionsOf(messages).map((a) => a.data)).toEqual(["fcr:ci-ok|r=6"]);
    });

    it("時間窗內有 Reserved（包含已開始的當下時段）→ 確認簽到，不取鎖、不 insert", async () => {
      at("2026-11-27T14:05");
      const t = build();
      t.setDataSource(() => [
        {
          id: 5,
          startAt: tp("2026-11-27T14:00"),
          endAt: tp("2026-11-27T15:00"),
        },
      ]);
      const messages = await t.post("fcr:ci");
      expect(actionsOf(messages).map((a) => a.data)).toEqual(["fcr:ci-ok|r=5"]);
      expect(t.insert).not.toHaveBeenCalled();
      expect(t.dataSource.transaction).not.toHaveBeenCalled();
    });
  });

  describe("簽到完成訊息：下一筆預約提示（Q7 = (a)）", () => {
    const reserved = {
      id: 5,
      startAt: tp("2026-11-27T14:00"),
      endAt: tp("2026-11-27T15:00"),
      status: VenueRentalStatus.Reserved,
    };
    const setup = (row = reserved) => {
      const t = build();
      t.setManager((sql) => {
        if (sql.includes("make_interval(mins => $5)")) return [];
        if (sql.includes('UPDATE "VenueRental"')) return [[{ id: 5 }], 1];
        return [row];
      });
      return t;
    };
    const isHint = (sql: string) => sql.includes('"startAt" > $2::timestamp');

    it("14:00 簽到且今天 15:00 有 Reserved → 附「您今天 15:00 有預約，簽到時間為 14:45~15:15」；下界為剛簽到那筆的 startAt", async () => {
      at("2026-11-27T14:00");
      const t = setup();
      t.setDataSource((sql) =>
        isHint(sql) ? [{ startAt: tp("2026-11-27T15:00") }] : [],
      );
      const messages = await t.post("fcr:ci-ok|r=5");
      expect(dump(messages)).toContain("簽到完成：11/27 14:00~15:00");
      expect(dump(messages)).toContain(
        "您今天 15:00 有預約，簽到時間為 14:45~15:15",
      );
      const hint = t.queries.find((q) => isHint(q.sql));
      expect(hint?.params?.[0]).toBe(7);
      expect(hint?.params?.[1]).toEqual(tp("2026-11-27T14:00"));
    });

    it("既有 30 分鐘連續預約：14:00–14:30 於 14:15 簽到、14:30 有 Reserved → 提示 14:30（下界 = 14:00）", async () => {
      at("2026-11-27T14:15");
      const t = setup({
        ...reserved,
        endAt: tp("2026-11-27T14:30"),
      });
      t.setDataSource((sql) =>
        isHint(sql) ? [{ startAt: tp("2026-11-27T14:30") }] : [],
      );
      const messages = await t.post("fcr:ci-ok|r=5");
      expect(dump(messages)).toContain(
        "您今天 14:30 有預約，簽到時間為 14:15~14:45",
      );
      expect(t.queries.find((q) => isHint(q.sql))?.params?.[1]).toEqual(
        tp("2026-11-27T14:00"),
      );
    });

    it("沒有下一筆 → 不附提示", async () => {
      at("2026-11-27T14:00");
      const t = setup();
      const messages = await t.post("fcr:ci-ok|r=5");
      expect(dump(messages)).toContain("簽到完成");
      expect(dump(messages)).not.toContain("您今天");
    });

    it("提示查詢失敗（UPDATE 成功後）→ 仍回「簽到完成」與入口按鈕；log 只有分類代碼", async () => {
      at("2026-11-27T14:00");
      const t = setup();
      t.setDataSource((sql) => {
        if (isHint(sql)) {
          throw Object.assign(new Error("secret-detail"), { code: "57014" });
        }
        return [];
      });
      const messages = await t.post("fcr:ci-ok|r=5");
      expect(dump(messages)).toContain("簽到完成");
      expect(actionsOf(messages).map((a) => a.data)).toEqual([
        "fcr:rsv",
        "fcr:my",
        "fcr:ci",
      ]);
      const logged = JSON.stringify(
        (Logger.prototype.error as jest.Mock).mock.calls,
      );
      expect(logged).toContain("later-hint-failed code=57014");
      expect(logged).not.toContain("secret-detail");
    });
  });

  describe("homeButtonMessage 多行拆版（Q3）", () => {
    type FlexMsg = {
      type: string;
      altText: string;
      contents: {
        header?: { contents: { text: string }[] };
        body: { contents: unknown[] };
      };
    };
    const headerOf = (m: FlexMsg) => m.contents.header?.contents[0].text;
    const bulletTexts = (m: FlexMsg) =>
      (m.contents.body.contents as { contents: { text: string }[] }[]).map(
        (row) => row.contents[1].text,
      );
    const ENTRY = ["fcr:rsv", "fcr:my", "fcr:ci"];

    const setupCheckIn = (hintAt: string | null) => {
      at("2026-11-27T14:00");
      const t = build();
      t.setManager((sql) => {
        if (sql.includes("make_interval(mins => $5)")) return [];
        if (sql.includes('UPDATE "VenueRental"')) return [[{ id: 5 }], 1];
        return [
          {
            id: 5,
            startAt: tp("2026-11-27T14:00"),
            endAt: tp("2026-11-27T15:00"),
            status: VenueRentalStatus.Reserved,
          },
        ];
      });
      t.setDataSource((sql) =>
        hintAt && sql.includes('"startAt" > $2::timestamp')
          ? [{ startAt: tp(hintAt) }]
          : [],
      );
      return t;
    };

    describe("homeButtonMessage 拆行處理", () => {
      const run = (text: string) => {
        const t = build();
        return (
          t.service as unknown as {
            homeButtonMessage: (x: string) => FlexMsg;
          }
        ).homeButtonMessage(text);
      };

      it.each([
        ["開頭 \\n", "\nA\nB", "A", ["B"]],
        ["結尾 \\n", "A\nB\n", "A", ["B"]],
        ["中間空行", "A\n\n \nB", "A", ["B"]],
        ["\\r\\n", "A\r\nB\r\n", "A", ["B"]],
      ])("%s", (_n, text, title, bullets) => {
        const m = run(text);
        expect(headerOf(m)).toBe(title);
        expect(bulletTexts(m)).toEqual(bullets);
      });

      it("拆完只剩一行 → 通知樣式（無 header）", () => {
        const m = run("\nA\n");
        expect(headerOf(m)).toBeUndefined();
        expect(JSON.stringify(m.contents.body)).toContain('"text":"A"');
      });

      it("全空白 → 不丟錯，以「自由教練場租」當通知標題", () => {
        expect(() => run("  \n ")).not.toThrow();
        const m = run("\n\n");
        expect(m.contents.header).toBeUndefined();
        expect(m.altText).toBe("自由教練場租");
      });

      it("altText 不切半 surrogate pair（100 個 UTF-16 單位內）", () => {
        const m = run("a".repeat(99) + "😀" + "tail");
        expect(m.altText).toBe("a".repeat(99));
        expect(run("😀".repeat(80)).altText).toBe("😀".repeat(50));
      });
    });

    it("簽到完成且有提示：header 為「簽到完成：{range}」，條列為提示；altText 為完整字串前 100 字", async () => {
      const t = setupCheckIn("2026-11-27T15:00");
      const messages = await t.post("fcr:ci-ok|r=5");
      const m = messages[0] as unknown as FlexMsg;
      const hint = "您今天 15:00 有預約，簽到時間為 14:45~15:15";
      expect(headerOf(m)).toBe("簽到完成：11/27 14:00~15:00");
      expect(bulletTexts(m)).toEqual([hint]);
      expect(m.altText).toBe(
        `簽到完成：11/27 14:00~15:00\n${hint}`.slice(0, 100),
      );
      expect(actionsOf(messages).map((a) => a.data)).toEqual(ENTRY);
    });

    it("簽到完成且無提示：沒有 header，body 標題為「簽到完成：{range}」", async () => {
      const t = setupCheckIn(null);
      const messages = await t.post("fcr:ci-ok|r=5");
      const m = messages[0] as unknown as FlexMsg;
      expect(headerOf(m)).toBeUndefined();
      expect(JSON.stringify(m.contents.body)).toContain(
        "簽到完成：11/27 14:00~15:00",
      );
      expect(m.altText).toBe("簽到完成：11/27 14:00~15:00");
      expect(actionsOf(messages).map((a) => a.data)).toEqual(ENTRY);
    });

    it("預約完成（非當下時段）：header＋1 行條列「請於 … 使用「場租簽到」」", async () => {
      const t = build();
      const messages = await t.post("fcr:rsv-ok|s=202611271430");
      const m = messages[0] as unknown as FlexMsg;
      expect(headerOf(m)).toMatch(/^預約完成：/);
      expect(bulletTexts(m)).toEqual(["請於 14:15~14:45 使用「場租簽到」"]);
      expect(m.altText).toBe(
        `${headerOf(m)}\n請於 14:15~14:45 使用「場租簽到」`.slice(0, 100),
      );
      expect(actionsOf(messages).map((a) => a.data)).toEqual(ENTRY);
    });
  });

  describe("ci-later（先不要）", () => {
    const FIXED =
      "好的，預約已保留。請於簽到時間內使用「場租簽到」；尚未開始的預約可於「我的預約」取消";

    it("有效的自由教練 → 固定中性文案 + 入口按鈕；經過 resolveCaller，但沒有 VenueRental 查詢、沒有取鎖、沒有寫入", async () => {
      const t = build();
      const messages = await t.post("fcr:ci-later");
      expect(dump(messages)).toContain(FIXED);
      expect(actionsOf(messages).map((a) => a.data)).toEqual([
        "fcr:rsv",
        "fcr:my",
        "fcr:ci",
      ]);
      expect(t.coachRepo.exists).toHaveBeenCalled();
      expect(t.traineeRepo.exists).toHaveBeenCalled();
      expect(t.freelanceRepo.findOne).toHaveBeenCalled();
      expect(t.queries).toEqual([]);
      expect(t.dataSource.transaction).not.toHaveBeenCalled();
      expect(t.insert).not.toHaveBeenCalled();
    });

    it("已簽到後再按舊卡片的「先不要」→ 同一段文案，資料不變", async () => {
      at("2026-11-27T14:30");
      const t = build();
      t.setDataSource(() => [
        {
          id: 5,
          startAt: tp("2026-11-27T14:00"),
          endAt: tp("2026-11-27T15:00"),
        },
      ]);
      const messages = await t.post("fcr:ci-later");
      expect(dump(messages)).toContain(FIXED);
      expect(t.queries).toEqual([]);
      expect(t.insert).not.toHaveBeenCalled();
    });

    it("非自由教練 / 群組 → 拒絕；不查 VenueRental", async () => {
      const stranger = build({ coach: null });
      const reply = await stranger.post("fcr:ci-later");
      expect(reply[0].text).toBe("此功能僅限已綁定的自由教練使用");
      expect(stranger.queries).toEqual([]);

      const group = build();
      const groupReply = await group.post("fcr:ci-later", undefined, {
        type: "group",
        groupId: "G1",
        userId: USER,
      });
      expect(groupReply[0].text).toBe("請於一對一聊天中使用此功能");
      expect(group.coachRepo.exists).not.toHaveBeenCalled();
      expect(group.queries).toEqual([]);
    });
  });

  describe("完整流程（mock DB）", () => {
    it("ci（0 筆）→「預約場租」→ rsv-start（當下已開始時段）→ rsv-ok|w=1 →「簽到」→ CheckedIn", async () => {
      at("2026-11-27T14:05");
      const t = build();
      t.insert.mockImplementation(() => {
        t.order.push("insert");
        return Promise.resolve({ identifiers: [{ id: 77 }] });
      });
      const empty = await t.post("fcr:ci");
      expect(actionsOf(empty).map((a) => a.data)).toContain("fcr:rsv");
      const intro = await t.post("fcr:rsv");
      expect(actionsOf(intro)[0].min).toBe("2026-11-27T14:00");
      const summary = await t.post("fcr:rsv-start", "2026-11-27T14:00");
      expect(actionsOf(summary)[0].data).toBe("fcr:rsv-ok|s=202611271400|w=1");
      const done = await t.post("fcr:rsv-ok|s=202611271400|w=1");
      expect(actionsOf(done)[0].data).toBe("fcr:ci-ok|r=77");

      t.setManager((sql) => {
        if (sql.includes("make_interval(mins => $5)")) return [];
        if (sql.includes('UPDATE "VenueRental"')) return [[{ id: 77 }], 1];
        return [
          {
            id: 77,
            startAt: tp("2026-11-27T14:00"),
            endAt: tp("2026-11-27T15:00"),
            status: VenueRentalStatus.Reserved,
          },
        ];
      });
      const checked = await t.post("fcr:ci-ok|r=77");
      expect(dump(checked)).toContain("簽到完成");
      expect(t.order).toContain("checkin-update");
    });

    it("一般流程：rsv → rsv-start（稍晚時段）→ rsv-ok → 時間窗內 ci → ci-ok", async () => {
      at("2026-11-27T09:00");
      const t = build();
      await t.post("fcr:rsv-start", "2026-11-27T14:00");
      await t.post("fcr:rsv-ok|s=202611271400");
      expect(t.insert).toHaveBeenCalledTimes(1);
      at("2026-11-27T13:50");
      t.setDataSource(() => [
        {
          id: 5,
          startAt: tp("2026-11-27T14:00"),
          endAt: tp("2026-11-27T15:00"),
        },
      ]);
      const ci = await t.post("fcr:ci");
      expect(actionsOf(ci).map((a) => a.data)).toEqual(["fcr:ci-ok|r=5"]);
    });
  });

  describe("舊按鈕與失效格式", () => {
    it.each([
      "fcr:wi-end|s=202611271400",
      "fcr:wi-ok|s=202611271400|e=202611271530",
      "fcr:rsv-end|s=202611271400",
      "fcr:rsv-ok|s=202611271400|e=202611271600",
      "fcr:rci-ok|s=202611271400",
    ])("%s → 操作已失效，沒有 DB 寫入或鎖", async (data) => {
      const t = build();
      expect(dump(await t.post(data))).toContain("操作已失效");
      expect(t.insert).not.toHaveBeenCalled();
      expect(t.dataSource.transaction).not.toHaveBeenCalled();
      expect(t.queries).toEqual([]);
    });
  });

  /* ---------------------------------------------------------------- *
   * 入口與錯誤處理
   * ---------------------------------------------------------------- */
  describe("入口與錯誤處理", () => {
    it("文字指令等同入口 postback；其他文字不處理", async () => {
      const t = build();
      const send = (text: string) =>
        t.service.handleText({
          type: "message",
          replyToken: "rt",
          source: { type: "user", userId: USER },
          message: { type: "text", text },
        } as never);
      await send("場租");
      expect(actionsOf(t.replies[0]).map((a) => a.data)).toEqual([
        "fcr:rsv",
        "fcr:my",
        "fcr:ci",
      ]);
      t.replies.length = 0;
      await send("預約場租");
      expect(actionsOf(t.replies[0])[0].data).toBe("fcr:rsv-start");
      t.replies.length = 0;
      await send("場租簽到");
      expect(t.replies).toHaveLength(1);
      t.replies.length = 0;
      await send("訓練簽到");
      await send("constructor");
      expect(t.replies).toEqual([]);
    });

    it("postback 格式錯誤 → 操作已失效；非 fcr: 不處理（/debut/1/0 不會被誤判）", async () => {
      const t = build();
      expect(dump(await t.post("fcr:rsv-ok|s=abc"))).toContain("操作已失效");
      t.coachRepo.exists.mockClear();
      expect(await t.post("/debut/1/0")).toEqual([]);
      expect(t.coachRepo.exists).not.toHaveBeenCalled();
    });

    it("格式錯誤的 fcr: postback 也要先通過身分檢查：非自由教練 / 群組不會收到首頁按鈕", async () => {
      const stranger = build({ coach: null });
      const strangerReply = await stranger.post("fcr:rsv-ok|s=abc");
      expect(strangerReply[0].text).toBe("此功能僅限已綁定的自由教練使用");
      expect(actionsOf(strangerReply)).toEqual([]);

      const group = build();
      const groupReply = await group.post("fcr:rsv-ok|s=abc", undefined, {
        type: "group",
        groupId: "G1",
        userId: USER,
      });
      expect(groupReply[0].text).toBe("請於一對一聊天中使用此功能");
    });

    it("例外不往外拋：查詢失敗時回覆固定訊息", async () => {
      const t = build();
      t.setDataSource(() => {
        throw new Error("secret-detail");
      });
      const messages = await t.post("fcr:ci");
      expect(messages[0].text).toBe("系統發生錯誤，請稍後再試");
      const logged = JSON.stringify(
        (Logger.prototype.error as jest.Mock).mock.calls,
      );
      expect(logged).not.toContain("secret-detail");
    });

    it("身分查詢失敗、reply 失敗都不往外拋", async () => {
      const t = build();
      t.coachRepo.exists.mockRejectedValue(new Error("db"));
      await expect(t.post("fcr:home")).resolves.toEqual([]);

      const t2 = build();
      t2.client.replyMessage.mockRejectedValue(new Error("line"));
      await expect(t2.post("fcr:home")).resolves.toEqual([]);
    });

    describe("follow", () => {
      const follow = (t: ReturnType<typeof build>, userId = USER) =>
        t.service.handleFollow({
          type: "follow",
          replyToken: "rt",
          source: { type: "user", userId },
        } as never);

      it("有效的自由教練一律 link（冪等），不寫 DB", async () => {
        const t = build();
        await follow(t);
        await follow(t);
        expect(t.richMenu.link).toHaveBeenCalledTimes(2);
        expect(t.richMenu.link).toHaveBeenCalledWith(USER);
        expect(t.richMenu.unlink).not.toHaveBeenCalled();
        expect(t.freelanceRepo.update).not.toHaveBeenCalled();
      });

      it("不是自由教練、格式錯誤 → 不呼叫 link", async () => {
        const stranger = build({ coach: null });
        await follow(stranger);
        const bad = build();
        await follow(bad, "bad");
        expect(stranger.richMenu.link).not.toHaveBeenCalled();
        expect(bad.richMenu.link).not.toHaveBeenCalled();
      });

      it("link 被保護入口擋下（衝突）時不 unlink；例外不往外拋", async () => {
        const t = build();
        t.richMenu.link.mockResolvedValue("skipped-conflict");
        await follow(t);
        expect(t.richMenu.unlink).not.toHaveBeenCalled();
        expect(t.freelanceRepo.update).not.toHaveBeenCalled();

        t.freelanceRepo.findOne.mockRejectedValue(new Error("db"));
        await expect(follow(t)).resolves.toBeUndefined();
      });

      it("link 期間教練被刪除而 link 成功 → 只 unlink 一次（allowTraineeConflict）", async () => {
        const t = build();
        t.freelanceRepo.exists.mockResolvedValue(false);
        await follow(t);
        expect(t.richMenu.unlink).toHaveBeenCalledTimes(1);
        expect(t.richMenu.unlink).toHaveBeenCalledWith(USER, {
          allowTraineeConflict: true,
        });
      });

      it("link 期間教練被刪除但 link 失敗 → 不需要 unlink", async () => {
        const t = build();
        t.richMenu.link.mockResolvedValue("failed");
        t.freelanceRepo.exists.mockResolvedValue(false);
        await follow(t);
        expect(t.richMenu.unlink).not.toHaveBeenCalled();
      });
    });
  });

  describe("併發與刪除的競態", () => {
    it("鎖內發現教練已被刪除：預約寫入一律中止並回覆僅限自由教練", async () => {
      at("2026-11-27T14:05");
      const rsv = build();
      rsv.setCoachActive(false);
      expect((await rsv.post("fcr:rsv-ok|s=202611271430"))[0].text).toBe(
        "此功能僅限已綁定的自由教練使用",
      );
      expect(rsv.insert).not.toHaveBeenCalled();
      expect(rsv.order).not.toContain("overlap");
    });

    it("鎖內發現教練已被刪除：簽到確認不讀取也不更新", async () => {
      at("2026-11-27T14:00");
      const t = build();
      t.setCoachActive(false);
      const messages = await t.post("fcr:ci-ok|r=5");
      expect(messages[0].text).toBe("此功能僅限已綁定的自由教練使用");
      expect(t.order).toEqual(["timeout", "lock", "exists", "reply"]);
    });
  });

  /* ---------------------------------------------------------------- *
   * 簽到截止延長（寬限）、checkInEmpty 文案、「您已簽到」、picker
   * ---------------------------------------------------------------- */
  describe("簽到截止（寬限）", () => {
    const withId = (t: ReturnType<typeof build>) =>
      t.insert.mockImplementation(() => {
        t.order.push("insert");
        return Promise.resolve({ identifiers: [{ id: 55 }] });
      });
    const atMs = (value: number) => {
      jest.useFakeTimers({ now: value, doNotFake: [...ALL_TIMERS] });
    };
    const reservedRow = (start: string, created: string) => ({
      id: 55,
      startAt: tp(start),
      endAt: new Date(tp(start).getTime() + 3_600_000),
      status: VenueRentalStatus.Reserved,
      createdDate: tp(created),
    });
    /** ci-ok：select 回傳指定的列，overlap 無，UPDATE 成功 */
    const confirmWith = (t: ReturnType<typeof build>, row: unknown) =>
      t.setManager((sql) => {
        if (sql.includes("make_interval(mins => $5)")) return [];
        if (sql.includes('UPDATE "VenueRental"')) return [[{ id: 55 }], 1];
        return [row];
      });
    let logSpy: jest.SpyInstance;
    let warnSpy: jest.SpyInstance;
    beforeEach(() => {
      warnSpy = jest
        .spyOn(Logger.prototype, "warn")
        .mockImplementation(() => undefined);
      logSpy = jest
        .spyOn(Logger.prototype, "log")
        .mockImplementation(() => undefined);
    });
    const logLines = (): string[] =>
      (logSpy.mock.calls as string[][]).map((c) => c[0]);

    it("14:14:58 預約 14:00：createdDate = lockedNow、回覆「請於 14:19 前簽到」；之後 14:19:58.000 前可簽到、14:19:58.001 為 late", async () => {
      at("2026-11-26T14:14:58");
      const t = build();
      withId(t);
      const messages = await t.post("fcr:rsv-ok|s=202611261400|w=1");
      const values = (t.insert.mock.calls as unknown[][])[0][0] as {
        createdDate: Date;
      };
      expect(values.createdDate).toEqual(tp("2026-11-26T14:14:58"));
      expect(dump(messages)).toContain("請於 14:19 前簽到");

      const row = reservedRow("2026-11-26T14:00", "2026-11-26T14:14:58");
      for (const [time, ok] of [
        [ms("2026-11-26T14:19:58") - 1, true],
        [ms("2026-11-26T14:19:58"), true],
        [ms("2026-11-26T14:19:58") + 1, false],
      ] as [number, boolean][]) {
        atMs(time);
        const c = build();
        confirmWith(c, row);
        const reply = await c.post("fcr:ci-ok|r=55");
        if (ok) {
          expect(dump(reply)).toContain("簽到完成");
        } else {
          expect(dump(reply)).toContain("簽到截止為 14:19");
          expect(c.order).not.toContain("checkin-update");
        }
      }
    });

    it("14:15:00.000 建立 → 「請於 14:20 前簽到」；14:20:00.000 簽到成功、14:20:00.001 late", async () => {
      at("2026-11-26T14:15:00");
      const t = build();
      withId(t);
      expect(dump(await t.post("fcr:rsv-ok|s=202611261400|w=1"))).toContain(
        "請於 14:20 前簽到",
      );
      const row = reservedRow("2026-11-26T14:00", "2026-11-26T14:15:00");
      atMs(ms("2026-11-26T14:20:00"));
      const ok = build();
      confirmWith(ok, row);
      expect(dump(await ok.post("fcr:ci-ok|r=55"))).toContain("簽到完成");
      atMs(ms("2026-11-26T14:20:00") + 1);
      const late = build();
      confirmWith(late, row);
      expect(dump(await late.post("fcr:ci-ok|r=55"))).toContain(
        "簽到截止為 14:20",
      );
    });

    it("窗外建立（13:00 建 14:00）→ 14:15:00.000 簽到成功、14:15:00.001 late（回歸）", async () => {
      const row = reservedRow("2026-11-26T14:00", "2026-11-26T13:00");
      atMs(ms("2026-11-26T14:15:00"));
      const ok = build();
      confirmWith(ok, row);
      expect(dump(await ok.post("fcr:ci-ok|r=55"))).toContain("簽到完成");
      atMs(ms("2026-11-26T14:15:00") + 1);
      const late = build();
      confirmWith(late, row);
      expect(dump(await late.post("fcr:ci-ok|r=55"))).toContain(
        "簽到截止為 14:15",
      );
    });

    it("14:08 建立（已開始，createdAt + 寬限 < start + 時間窗）→ 「請於 14:15 前簽到」", async () => {
      at("2026-11-26T14:08");
      const t = build();
      withId(t);
      expect(dump(await t.post("fcr:rsv-ok|s=202611261400|w=1"))).toContain(
        "請於 14:15 前簽到",
      );
    });

    it("reservationSummary：14:14:58 顯示「請於 14:19 前簽到」；14:05 顯示「請於 14:15 前簽到」", async () => {
      at("2026-11-26T14:14:58");
      expect(
        dump(await build().post("fcr:rsv-start", "2026-11-26T14:00")),
      ).toContain("請於 14:19 前簽到");
      at("2026-11-26T14:05");
      expect(
        dump(await build().post("fcr:rsv-start", "2026-11-26T14:00")),
      ).toContain("請於 14:15 前簽到");
    });

    it("checkIn 使用 CHECKIN_ELIGIBLE_SQL，參數為 [coachId, now]；寬限中的列於 14:17 → 「確認簽到」", async () => {
      at("2026-11-26T14:17");
      const t = build();
      t.setDataSource(() => [
        reservedRow("2026-11-26T14:00", "2026-11-26T14:14:58"),
      ]);
      const messages = await t.post("fcr:ci");
      expect(actionsOf(messages)[0].data).toBe("fcr:ci-ok|r=55");
      expect(t.queries[0].sql).toBe(CHECKIN_ELIGIBLE_SQL);
      expect(t.queries[0].params).toEqual([7, tp("2026-11-26T14:17")]);
    });

    it("UPDATE 影響 0 列 → 「簽到未完成」+「場租簽到」按鈕；不含「簽到完成」、不寫 action=checkin、不查下一筆提示", async () => {
      at("2026-11-26T14:00");
      const t = build();
      t.setManager((sql) => {
        if (sql.includes("make_interval(mins => $5)")) return [];
        if (sql.includes('UPDATE "VenueRental"')) return [[], 0];
        return [reservedRow("2026-11-26T14:00", "2026-11-20T10:00")];
      });
      const messages = await t.post("fcr:ci-ok|r=55");
      expect(dump(messages)).toContain("簽到未完成，請重新按「場租簽到」確認");
      expect(dump(messages)).not.toContain("簽到完成");
      expect(actionsOf(messages).map((a) => a.data)).toEqual(["fcr:ci"]);
      expect(logLines().some((l) => l.includes("action=checkin"))).toBe(false);
      expect(
        t.queries.some((q) => q.sql.includes('"startAt" > $2::timestamp')),
      ).toBe(false);
      expect(warnSpy).toHaveBeenCalledWith(
        "freelance-rental:checkin-update-unchanged rentalId=55",
      );
    });

    it("late 文案：14:16 → 引導預約目前的時段；21:21 → 改為預約其他時段；altText 為「場租簽到」", async () => {
      atMs(ms("2026-11-26T14:16"));
      const a = build();
      confirmWith(a, reservedRow("2026-11-26T14:00", "2026-11-26T13:00"));
      const early = await a.post("fcr:ci-ok|r=55");
      expect(dump(early)).toContain("若已到場，請按「預約場租」預約目前的時段");
      expect((early[0] as unknown as { altText: string }).altText).toBe(
        "場租簽到",
      );
      expect(actionsOf(early).map((x) => x.data)).toEqual(["fcr:rsv"]);

      atMs(ms("2026-11-26T21:21"));
      const b = build();
      confirmWith(b, reservedRow("2026-11-26T21:00", "2026-11-26T20:00"));
      const lateReply = await b.post("fcr:ci-ok|r=55");
      expect(dump(lateReply)).not.toContain("預約目前的時段");
      expect(dump(lateReply)).toContain("可按「預約場租」預約其他時段");
      expect(actionsOf(lateReply).map((x) => x.data)).toEqual(["fcr:rsv"]);
    });

    it("overlapMessages：14:17 重疊列（14:14:58 建立）→ 引導簽到；14:21 → 不再引導", async () => {
      const overlapRow = {
        id: 55,
        startAt: tp("2026-11-26T14:00"),
        endAt: tp("2026-11-26T15:00"),
        status: VenueRentalStatus.Reserved,
        createdDate: tp("2026-11-26T14:14:58"),
      };
      at("2026-11-26T14:17");
      const t = build();
      t.setDataSource(() => [overlapRow]);
      const guided = await t.post("fcr:rsv-start", "2026-11-26T14:30");
      expect(dump(guided)).toContain("若已到場，請改為簽到該預約");
      expect(actionsOf(guided).map((a) => a.data)).toEqual(["fcr:ci"]);

      at("2026-11-26T14:21");
      const t2 = build();
      t2.setDataSource(() => [overlapRow]);
      const later = await t2.post("fcr:rsv-start", "2026-11-26T14:30");
      expect(dump(later)).not.toContain("若已到場，請改為簽到該預約");
    });

    it("R24：14:14:58 建立後、14:15:01 再送同一張卡片 → START_IN_PAST + 重新選擇，不取鎖、不 insert", async () => {
      at("2026-11-26T14:15:01");
      const t = build();
      const messages = await t.post("fcr:rsv-ok|s=202611261400|w=1");
      expect(messages[0].text).toContain("此時段已超過可預約的時間");
      expect(t.dataSource.transaction).not.toHaveBeenCalled();
      expect(t.insert).not.toHaveBeenCalled();
    });

    describe("checkInEmpty 文案（hasReservableCurrentSlot）", () => {
      const run = async (now: number) => {
        atMs(now);
        const t = build();
        const messages = await t.post("fcr:ci");
        return { messages, text: dump(messages) };
      };
      const guide = "若已到場，請按「預約場租」預約目前的時段";

      it.each([
        ["2026-11-26T14:05", 0, true],
        ["2026-11-26T05:45:00", 0, true],
        ["2026-11-26T05:50", 0, true],
        ["2026-11-26T05:44:59", 999, false],
        ["2026-11-26T05:30", 0, false],
        ["2026-11-26T21:15:00", 0, true],
        ["2026-11-26T21:15:00", 1, false],
        ["2026-11-26T21:20", 0, false],
        ["2026-11-26T23:00", 0, false],
      ])(
        "now %s +%dms → 引導預約目前的時段：%s",
        async (when, extra, shown) => {
          const now = ms(when) + extra;
          const { messages, text } = await run(now);
          expect(text.includes(guide)).toBe(shown);
          expect(actionsOf(messages).map((a) => a.data)).toEqual([
            "fcr:rsv",
            "fcr:my",
          ]);
          if (!shown) {
            const date = new Date(now);
            expect(text).toContain(
              `目前沒有可立即簽到的時段（每日 ${OPEN_TIME}–${CLOSE_TIME}，最晚 ${formatClock(lastStartOf(date))} 開始）`,
            );
            expect(text).toContain(
              `下一個可預約的時段為 ${formatTaipei(nextReservableStart(date), "MM/DD HH:mm")}，可以先用「預約場租」預約，開始前 ${CHECKIN_WINDOW_MINUTES} 分鐘起可簽到`,
            );
          }
        },
      );
    });

    describe("「您已簽到」的後續引導", () => {
      const isDone = (sql: string) => sql === CHECKED_IN_NOW_SQL;
      const isHint = (sql: string) => sql.includes('"startAt" > $2::timestamp');
      const doneRow = (start: string, end: string) => ({
        id: 5,
        startAt: tp(start),
        endAt: tp(end),
      });
      const later = (start: string) => ({
        id: 9,
        startAt: tp(start),
        endAt: new Date(tp(start).getTime() + 3_600_000),
        status: VenueRentalStatus.Reserved,
        createdDate: tp("2026-11-20T10:00"),
      });
      const next = "若要接著使用下一個時段，請按「預約場租」";

      it("11:00 已有預約 → 只顯示提示，不含「接著使用下一個時段」", async () => {
        at("2026-11-26T10:44");
        const t = build();
        t.setDataSource((sql) =>
          isDone(sql)
            ? [doneRow("2026-11-26T10:00", "2026-11-26T11:00")]
            : isHint(sql)
              ? [later("2026-11-26T11:00")]
              : [],
        );
        const text = dump(await t.post("fcr:ci"));
        expect(text).toContain("您今天 11:00 有預約");
        expect(text).not.toContain(next);
      });

      it("沒有 11:00、但 14:00 有預約 → 提示 14:00 且含「接著使用下一個時段」", async () => {
        at("2026-11-26T10:44");
        const t = build();
        t.setDataSource((sql) =>
          isDone(sql)
            ? [doneRow("2026-11-26T10:00", "2026-11-26T11:00")]
            : isHint(sql)
              ? [later("2026-11-26T14:00")]
              : [],
        );
        const text = dump(await t.post("fcr:ci"));
        expect(text).toContain("您今天 14:00 有預約");
        expect(text).toContain(next);
      });

      it("完全沒有其他預約 → 含「接著使用下一個時段」", async () => {
        at("2026-11-26T10:44");
        const t = build();
        t.setDataSource((sql) =>
          isDone(sql) ? [doneRow("2026-11-26T10:00", "2026-11-26T11:00")] : [],
        );
        expect(dump(await t.post("fcr:ci"))).toContain(next);
      });

      it("laterReservations 失敗 → 不含提示、也不含「接著使用下一個時段」，仍有「預約場租」按鈕", async () => {
        at("2026-11-26T10:44");
        const t = build();
        t.setDataSource((sql) => {
          if (isDone(sql))
            return [doneRow("2026-11-26T10:00", "2026-11-26T11:00")];
          if (isHint(sql))
            throw Object.assign(new Error("x"), { code: "XX000" });
          return [];
        });
        const messages = await t.post("fcr:ci");
        expect(dump(messages)).not.toContain(next);
        expect(dump(messages)).not.toContain("您今天");
        expect(actionsOf(messages).map((a) => a.data)).toContain("fcr:rsv");
      });

      const isOverlap = (sql: string) => sql === OVERLAP_SQL;
      const ovRow = (
        start: string,
        end: string,
        status: VenueRentalStatus,
      ) => ({
        id: 11,
        startAt: tp(start),
        endAt: tp(end),
        status,
        createdDate: tp("2026-11-20T10:00"),
      });
      const overlapCase = (
        title: string,
        respond: () => unknown[],
        expectNext: boolean,
      ) =>
        it(title, async () => {
          at("2026-11-26T10:44");
          const t = build();
          t.setDataSource((sql) => {
            if (isDone(sql))
              return [doneRow("2026-11-26T10:00", "2026-11-26T11:00")];
            if (isOverlap(sql)) return respond();
            return [];
          });
          const messages = await t.post("fcr:ci");
          expect(dump(messages).includes(next)).toBe(expectNext);
          expect(dump(messages)).toContain("您已簽到");
          expect(actionsOf(messages).map((a) => a.data)).toContain("fcr:rsv");
        });

      overlapCase(
        "下一段已被提前簽到（CheckedIn）→ 不含「接著使用下一個時段」",
        () => [
          ovRow(
            "2026-11-26T11:00",
            "2026-11-26T12:00",
            VenueRentalStatus.CheckedIn,
          ),
        ],
        false,
      );
      overlapCase(
        "部分重疊的預約（11:30–12:30）→ 不含「接著使用下一個時段」",
        () => [
          ovRow(
            "2026-11-26T11:30",
            "2026-11-26T12:30",
            VenueRentalStatus.Reserved,
          ),
        ],
        false,
      );
      overlapCase("下一段無重疊 → 含「接著使用下一個時段」", () => [], true);
      overlapCase(
        "重疊查詢失敗 → 不含「接著使用下一個時段」，仍回覆已簽到",
        () => {
          throw Object.assign(new Error("x"), { code: "57014" });
        },
        false,
      );

      it("下一段重疊查詢的區間為 [doneEnd, rentalEnd(doneEnd))，且含 Reserved", async () => {
        at("2026-11-26T10:44");
        const t = build();
        t.setDataSource((sql) =>
          isDone(sql) ? [doneRow("2026-11-26T10:00", "2026-11-26T11:00")] : [],
        );
        await t.post("fcr:ci");
        const q = t.queries.find((x) => isOverlap(x.sql));
        expect(q?.params?.[1]).toEqual(tp("2026-11-26T11:00"));
        expect(q?.params?.[2]).toEqual(rentalEnd(tp("2026-11-26T11:00")));
        expect(q?.params?.[5]).toBe(true);
      });

      it("21:00–22:00 已簽到、21:50 → 22:00 不是合法開始時間，不含「接著使用下一個時段」", async () => {
        at("2026-11-26T21:50");
        const t = build();
        t.setDataSource((sql) =>
          isDone(sql) ? [doneRow("2026-11-26T21:00", "2026-11-26T22:00")] : [],
        );
        const text = dump(await t.post("fcr:ci"));
        expect(text).toContain("您已簽到");
        expect(text).not.toContain(next);
      });

      it("laterReservations 的 SELECT 含 createdDate；23:50 呼叫時 $3 為隔天 00:00，不提示隔天的預約", async () => {
        const now = ms("2026-11-26T23:50");
        atMs(now);
        const t = build();
        const rows = [] as unknown[];
        t.setDataSource((sql) => (isHint(sql) ? rows : []));
        const messages = await t.post("fcr:ci");
        const hint = t.queries.find((q) => isHint(q.sql));
        expect(hint?.sql).toContain('"createdDate"');
        expect(hint?.params?.[2]).toEqual(endOfTaipeiDay(new Date(now)));
        expect(dump(messages)).not.toContain("您今天");
      });
    });

    it("startPicker：21:10 → min 今天 21:00、initial 隔天 06:00、max 30 天後；14:00:00.000 → initial 14:30、min 14:00", async () => {
      at("2026-11-26T21:10");
      const a = actionsOf(await build().post("fcr:rsv"))[0];
      const max = latestReservableStart(new Date(ms("2026-11-26T21:10")));
      expect(a.min).toBe("2026-11-26T21:00");
      expect(a.initial).toBe("2026-11-27T06:00");
      expect(a.max).toBe(formatTaipei(max, "YYYY-MM-DDTHH:mm"));
      expect(a.min <= a.initial && a.initial <= a.max).toBe(true);

      at("2026-11-26T14:00:00");
      const b = actionsOf(await build().post("fcr:rsv"))[0];
      expect(b.initial).toBe("2026-11-26T14:30");
      expect(b.min).toBe("2026-11-26T14:00");
    });

    it.each([
      ["start − 時間窗 − 1ms", -15 * 60_000 - 1, "normal"],
      ["start − 時間窗", -15 * 60_000, "confirm"],
      ["start", 0, "started"],
      ["start + 時間窗", 15 * 60_000, "started"],
    ])("完成訊息分流：lockedAt = %s", async (_n, offset, kind) => {
      atMs(tp("2026-11-26T14:00").getTime() + offset);
      const t = build();
      withId(t);
      const messages = await t.post("fcr:rsv-ok|s=202611261400|w=1");
      const text = dump(messages);
      if (kind === "normal") {
        expect(text).toContain("使用「場租簽到」");
        expect(actionsOf(messages).map((a) => a.data)).not.toContain(
          "fcr:ci-later",
        );
      } else {
        expect(actionsOf(messages).map((a) => a.data)).toEqual([
          "fcr:ci-ok|r=55",
          "fcr:ci-later",
        ]);
        expect(text.includes("此時段已開始，無法取消")).toBe(
          kind === "started",
        );
      }
    });

    it("稽核：建立成功的 log 含 started、createdAt、checkInDeadline", async () => {
      at("2026-11-26T14:05");
      const a = build();
      withId(a);
      await a.post("fcr:rsv-ok|s=202611261400|w=1");
      expect(logLines()[0]).toContain(
        `action=create actor=coach adminCoachId=- coachId=7 rentalId=55 range=2026-11-26T06:00:00.000Z~2026-11-26T07:00:00.000Z started=true createdAt=${tp("2026-11-26T14:05").toISOString()} checkInDeadline=${tp("2026-11-26T14:15").toISOString()}`,
      );
      logSpy.mockClear();
      at("2026-11-26T13:00");
      const b = build();
      withId(b);
      await b.post("fcr:rsv-ok|s=202611261400");
      expect(logLines()[0]).toContain(" started=false createdAt=");
    });

    it("「我的預約」：以 createdDate: null 推導，結果與先前相同（尚未開始 → 已預約；簽到時間窗內 → 可簽到）", async () => {
      at("2026-11-26T14:10");
      const t = build();
      t.setDataSource(() => [
        {
          id: 1,
          startAt: tp("2026-11-26T14:20"),
          endAt: tp("2026-11-26T15:20"),
        },
        {
          id: 2,
          startAt: tp("2026-11-26T16:00"),
          endAt: tp("2026-11-26T17:00"),
        },
      ]);
      const text = dump(await t.post("fcr:my"));
      expect(text).toContain("狀態：可簽到");
      expect(text).toContain("狀態：已預約");
    });
  });
});
