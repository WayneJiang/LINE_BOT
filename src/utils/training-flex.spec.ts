import type { messagingApi } from "@line/bot-sdk";
import { Logger } from "@nestjs/common";
import {
  COACH_FALLBACK,
  checkInDoneMessage,
  checkInFailedMessage,
  duplicateCheckInMessage,
  monthlySummaryBubble,
  noProfileMessage,
  noTrainingPlanMessage,
  notTodayCourseMessage,
  openPageMessage,
  staleCheckInConfirmMessage,
  trainingPlanBubble,
  trainingPlanMessages,
} from "./training-flex";
import {
  FLEX_BUBBLE_MAX_BYTES,
  FLEX_CAROUSEL_MAX_BYTES,
  flexBytes,
  flexMessage,
} from "./line-flex";
import {
  assertValidFlex,
  bulletsOf,
  headerTitleOf,
  textsOf,
} from "./flex-test-helpers";

type Flex = { altText: string; contents: messagingApi.FlexBubble };
const asFlex = (m: messagingApi.Message) => m as unknown as Flex;
const buttons = (b: messagingApi.FlexBubble) =>
  (b.footer?.contents ?? []) as Array<{
    style: string;
    color: string;
    action: unknown;
  }>;

describe("training-flex", () => {
  it("trainingPlanBubble：標題、教練、剩餘、postback 不變", () => {
    const b = trainingPlanBubble({
      title: "團體課程 19:00~20:00",
      coach: "王教練",
      remainingQuota: 5,
      postbackData: "/debut/3/9",
    });
    expect(headerTitleOf(b)).toBe("團體課程 19:00~20:00");
    expect(bulletsOf(b)).toEqual(["教練：王教練", "剩餘：5 堂"]);
    expect(buttons(b)).toEqual([
      expect.objectContaining({ style: "primary", color: "#D32F2F" }),
    ]);
    expect(buttons(b)[0].action).toEqual({
      type: "postback",
      label: "訓練簽到",
      data: "/debut/3/9",
    });
  });

  it("trainingPlanBubble：coach 為 null → 教練：未指定", () => {
    const b = trainingPlanBubble({
      title: "個人教練",
      coach: null,
      remainingQuota: "3",
      postbackData: "/debut/1/0",
    });
    expect(bulletsOf(b)[0]).toBe(`教練：${COACH_FALLBACK}`);
    expect(bulletsOf(b)[0]).toBe("教練：未指定");
    expect(bulletsOf(b)[1]).toBe("剩餘：3 堂");
  });

  it.each([
    ["空字串", ""],
    ["空白", "  "],
    ["undefined", undefined],
  ])("trainingPlanBubble：coach 為 %s → 未指定", (_n, coach) => {
    const b = trainingPlanBubble({
      title: "t",
      coach,
      remainingQuota: 1,
      postbackData: "/debut/1/0",
    });
    expect(bulletsOf(b)[0]).toBe("教練：未指定");
  });

  it.each([
    [0, "剩餘：0 堂"],
    ["0", "剩餘：0 堂"],
  ])("trainingPlanBubble：remainingQuota 為 %p", (q, expected) => {
    const b = trainingPlanBubble({
      title: "t",
      coach: "c",
      remainingQuota: q,
      postbackData: "/debut/1/0",
    });
    expect(bulletsOf(b)[1]).toBe(expected);
  });

  describe("trainingPlanMessages（分則回覆，D5）", () => {
    const plan = (i: number, titlePad = 0) =>
      trainingPlanBubble({
        title: `t${i}` + "x".repeat(titlePad),
        coach: "c",
        remainingQuota: 1,
        postbackData: `/debut/${i}/0`,
      });
    const plans = (n: number) => Array.from({ length: n }, (_, i) => plan(i));
    /** 序列化後剛好 target 位元組的計畫卡（標題以 ASCII 補長） */
    const sized = (target: number) =>
      plan(0, Math.max(0, target - flexBytes(plan(0))));

    const cardsOf = (m: messagingApi.Message): messagingApi.FlexBubble[] =>
      (m as unknown as { contents: { contents: messagingApi.FlexBubble[] } })
        .contents.contents;
    const isNotice = (b: messagingApi.FlexBubble) =>
      textsOf(b).some((t) => t.includes("個訓練計畫未顯示"));
    const planCards = (m: messagingApi.Message) =>
      cardsOf(m).filter((b) => !isNotice(b));
    const noticeOf = (msgs: messagingApi.Message[]) =>
      msgs.flatMap((m) => cardsOf(m).filter(isNotice));
    const alt = (m: messagingApi.Message) => (m as { altText: string }).altText;
    const noticeText = (msgs: messagingApi.Message[]) =>
      textsOf(noticeOf(msgs)[0]).find((t) => t.includes("個訓練計畫未顯示"));
    const validateAll = (msgs: messagingApi.Message[]) => {
      expect(msgs.length).toBeLessThanOrEqual(5);
      for (const m of msgs) {
        assertValidFlex(m);
        const msg = m as unknown as { contents: unknown };
        expect(flexBytes(msg.contents)).toBeLessThanOrEqual(
          FLEX_CAROUSEL_MAX_BYTES,
        );
        for (const b of cardsOf(m)) {
          expect(flexBytes(b)).toBeLessThanOrEqual(FLEX_BUBBLE_MAX_BYTES);
        }
      }
    };

    let warn: jest.SpyInstance;
    beforeEach(() => {
      warn = jest.spyOn(Logger.prototype, "warn").mockImplementation();
    });
    afterEach(() => warn.mockRestore());

    it("1 張：1 則，altText 為「訓練簽到」", () => {
      const msgs = trainingPlanMessages(plans(1), false);
      expect(msgs).toHaveLength(1);
      expect(alt(msgs[0])).toBe("訓練簽到");
      validateAll(msgs);
    });

    it("12 張：1 則 12 張", () => {
      const msgs = trainingPlanMessages(plans(12), false);
      expect(msgs).toHaveLength(1);
      expect(cardsOf(msgs[0])).toHaveLength(12);
      validateAll(msgs);
    });

    it("13 張：2 則（12＋1），altText 帶第幾則", () => {
      const msgs = trainingPlanMessages(plans(13), false);
      expect(msgs.map((m) => cardsOf(m).length)).toEqual([12, 1]);
      expect(msgs.map(alt)).toEqual([
        "訓練簽到（第 1 則／共 2 則）",
        "訓練簽到（第 2 則／共 2 則）",
      ]);
      validateAll(msgs);
    });

    it("24 張：2 則（12＋12）", () => {
      const msgs = trainingPlanMessages(plans(24), false);
      expect(msgs.map((m) => cardsOf(m).length)).toEqual([12, 12]);
    });

    it("60 張：5 則，每則 12 張，沒有提示卡", () => {
      const msgs = trainingPlanMessages(plans(60), false);
      expect(msgs.map((m) => cardsOf(m).length)).toEqual([12, 12, 12, 12, 12]);
      expect(noticeOf(msgs)).toHaveLength(0);
      validateAll(msgs);
    });

    it("61 張：5 則，最後一則為 11 張計畫卡加提示卡（還有 2 個）", () => {
      const msgs = trainingPlanMessages(plans(61), false);
      expect(msgs).toHaveLength(5);
      expect(planCards(msgs[4])).toHaveLength(11);
      expect(cardsOf(msgs[4])).toHaveLength(12);
      expect(isNotice(cardsOf(msgs[4])[11])).toBe(true);
      expect(noticeText(msgs)).toBe(
        "還有 2 個訓練計畫未顯示，請洽教練協助簽到",
      );
      validateAll(msgs);
    });

    it("61 張且 capped：文案為「還有至少 2 個」", () => {
      const msgs = trainingPlanMessages(plans(61), true);
      expect(noticeText(msgs)).toBe(
        "還有至少 2 個訓練計畫未顯示，請洽教練協助簽到",
      );
      validateAll(msgs);
    });

    it("12 張且 capped：2 則（第 2 則只有提示卡），N 為 1「至少 1 個」", () => {
      const msgs = trainingPlanMessages(plans(12), true);
      expect(msgs).toHaveLength(2);
      expect(cardsOf(msgs[0])).toHaveLength(12);
      expect(cardsOf(msgs[1])).toHaveLength(1);
      expect(isNotice(cardsOf(msgs[1])[0])).toBe(true);
      expect(noticeText(msgs)).toBe(
        "還有至少 1 個訓練計畫未顯示，請洽教練協助簽到",
      );
      validateAll(msgs);
    });

    it("含 1 張超過 30KB 的 bubble（共 5 張）：4 張計畫卡加提示卡，N=1，只記數量的 warning", () => {
      const input = [
        plan(0),
        plan(1),
        sized(FLEX_BUBBLE_MAX_BYTES + 1),
        plan(3),
        plan(4),
      ];
      const msgs = trainingPlanMessages(input, false);
      expect(msgs).toHaveLength(1);
      expect(planCards(msgs[0])).toHaveLength(4);
      expect(noticeText(msgs)).toBe(
        "還有 1 個訓練計畫未顯示，請洽教練協助簽到",
      );
      validateAll(msgs);
      expect(warn).toHaveBeenCalledWith("line-flex:bubble-oversize count=1");
    });

    it("全部都超過 30KB：1 則，只有單張提示卡，不拋錯", () => {
      const big = sized(FLEX_BUBBLE_MAX_BYTES + 1);
      const msgs = trainingPlanMessages([big, big, big], false);
      expect(msgs).toHaveLength(1);
      expect(cardsOf(msgs[0])).toHaveLength(1);
      expect(noticeText(msgs)).toBe(
        "還有 3 個訓練計畫未顯示，請洽教練協助簽到",
      );
      validateAll(msgs);
    });

    it("大型 bubble（12 張合計超過 50KB）：自動拆成更多則", () => {
      const big = sized(8 * 1024);
      const msgs = trainingPlanMessages(Array(24).fill(big), false);
      expect(msgs.length).toBeGreaterThan(2);
      expect(msgs.reduce((n, m) => n + cardsOf(m).length, 0)).toBe(24);
      validateAll(msgs);
    });

    it("第 5 則放入提示卡後超過 50KB：再彈出計畫卡並累加 N，提示卡不計入 N", () => {
      // 找出「11 張剛好放得下、再加提示卡就超過 50KB」的卡片大小
      let size = 4000;
      const fit = (n: number, s: number) =>
        flexBytes({ type: "carousel", contents: Array(n).fill(sized(s)) });
      while (fit(11, size + 1) <= FLEX_CAROUSEL_MAX_BYTES - 100) size++;
      expect(fit(12, size)).toBeGreaterThan(FLEX_CAROUSEL_MAX_BYTES);
      const msgs = trainingPlanMessages(Array(61).fill(sized(size)), false);
      expect(msgs).toHaveLength(5);
      const shown = msgs.reduce((n, m) => n + planCards(m).length, 0);
      // 前 4 則各 11 張；第 5 則 11 張放不下提示卡，彈出 1 張
      expect(shown).toBe(54);
      expect(noticeText(msgs)).toBe(
        `還有 ${61 - shown} 個訓練計畫未顯示，請洽教練協助簽到`,
      );
      expect(noticeOf(msgs)).toHaveLength(1);
      validateAll(msgs);
    });

    it("bubble 剛好 30KB 保留、多 1 byte 剔除", () => {
      const exact = trainingPlanMessages([sized(FLEX_BUBBLE_MAX_BYTES)], false);
      expect(exact).toHaveLength(1);
      expect(noticeOf(exact)).toHaveLength(0);
      expect(planCards(exact[0])).toHaveLength(1);
      expect(flexBytes(cardsOf(exact[0])[0])).toBe(FLEX_BUBBLE_MAX_BYTES);

      const over = trainingPlanMessages(
        [plan(1), sized(FLEX_BUBBLE_MAX_BYTES + 1)],
        false,
      );
      expect(planCards(over[0])).toHaveLength(1);
      expect(noticeText(over)).toBe(
        "還有 1 個訓練計畫未顯示，請洽教練協助簽到",
      );
    });

    it("carousel 剛好 50KB 不拆、多 1 byte 就拆", () => {
      const a = sized(25000);
      const carouselBytes = (b: messagingApi.FlexBubble) =>
        flexBytes({ type: "carousel", contents: [a, b] });
      const filler = 2000;
      const b = sized(
        filler + (FLEX_CAROUSEL_MAX_BYTES - carouselBytes(sized(filler))),
      );
      expect(carouselBytes(b)).toBe(FLEX_CAROUSEL_MAX_BYTES);
      expect(flexBytes(b)).toBeLessThanOrEqual(FLEX_BUBBLE_MAX_BYTES);
      const exact = trainingPlanMessages([a, b], false);
      expect(exact).toHaveLength(1);
      expect(planCards(exact[0])).toHaveLength(2);
      expect(noticeOf(exact)).toHaveLength(0);

      const b1 = sized(flexBytes(b) + 1);
      expect(carouselBytes(b1)).toBe(FLEX_CAROUSEL_MAX_BYTES + 1);
      const split = trainingPlanMessages([a, b1], false);
      expect(split).toHaveLength(2);
      expect(split.map((m) => planCards(m).length)).toEqual([1, 1]);
      validateAll(split);
    });

    it("中文多位元組：字數很少但 bytes 超過上限也會被剔除／拆開", () => {
      // bubble：以 UTF-16 長度計未超過 30KB，但 UTF-8 位元組超過
      const wide = plan(0, 0);
      const heavy = trainingPlanBubble({
        title: "中".repeat(10300),
        coach: "c",
        remainingQuota: 1,
        postbackData: "/debut/9/0",
      });
      expect(JSON.stringify(heavy).length).toBeLessThan(FLEX_BUBBLE_MAX_BYTES);
      expect(flexBytes(heavy)).toBeGreaterThan(FLEX_BUBBLE_MAX_BYTES);
      const dropped = trainingPlanMessages([wide, heavy], false);
      expect(planCards(dropped[0])).toHaveLength(1);
      expect(noticeText(dropped)).toBe(
        "還有 1 個訓練計畫未顯示，請洽教練協助簽到",
      );

      // carousel：3 張各約 19.5KB（合計字元數 < 50K，bytes > 50KB）→ 拆成多則
      const mid = trainingPlanBubble({
        title: "中".repeat(6500),
        coach: "c",
        remainingQuota: 1,
        postbackData: "/debut/8/0",
      });
      const three = [mid, mid, mid];
      expect(
        JSON.stringify({ type: "carousel", contents: three }).length,
      ).toBeLessThan(FLEX_CAROUSEL_MAX_BYTES);
      const split = trainingPlanMessages(three, false);
      expect(split.length).toBeGreaterThan(1);
      validateAll(split);
    });

    it("提示卡沒有任何 action，也沒有網址", () => {
      const notice = noticeOf(trainingPlanMessages(plans(61), false))[0];
      expect(notice.footer).toBeUndefined();
      expect(JSON.stringify(notice)).not.toMatch(/"action"|https?:/);
    });

    it("沒有 bubble 時丟 RangeError（由呼叫端回 noTrainingPlanMessage）", () => {
      expect(() => trainingPlanMessages([], false)).toThrow(RangeError);
    });

    it("每一則都不帶 allowOverflow：超過 12 張由 carouselMessage 擋下", () => {
      const msgs = trainingPlanMessages(plans(37), false);
      for (const m of msgs) expect(cardsOf(m).length).toBeLessThanOrEqual(12);
    });
  });

  it("noTrainingPlanMessage：第 2 行為 muted、沒有按鈕", () => {
    const m = asFlex(noTrainingPlanMessage());
    expect(m.altText).toBe("訓練簽到");
    expect(headerTitleOf(m.contents)).toBe("查無訓練計畫");
    expect(bulletsOf(m.contents)).toEqual([
      "您這個時段沒有任何訓練計畫",
      "可洽詢教練安排其他訓練計畫",
    ]);
    const rows = m.contents.body?.contents as unknown as Array<{
      contents: Array<{ color: string }>;
    }>;
    expect(rows[1].contents[1].color).toBe("#888888");
    expect(rows[1].contents[0].color).toBe("#999999");
    expect(m.contents.footer).toBeUndefined();
    assertValidFlex(noTrainingPlanMessage());
  });

  it("noProfileMessage：uri 完全相等，開啟為 primary", () => {
    const uri = "https://example.test/?socialId=Uabc";
    const m = asFlex(noProfileMessage(uri));
    expect(m.altText).toBe("訓練簽到");
    expect(headerTitleOf(m.contents)).toBe("沒有您的資料");
    expect(bulletsOf(m.contents)).toEqual(["請點擊下方開始建立您的個人資料"]);
    expect(buttons(m.contents)[0]).toEqual(
      expect.objectContaining({ style: "primary", color: "#D32F2F" }),
    );
    expect(buttons(m.contents)[0].action).toEqual({
      type: "uri",
      label: "開啟",
      uri,
    });
    assertValidFlex(noProfileMessage(uri));
  });

  it.each(["個人資訊", "管理頁面"] as const)(
    "openPageMessage(%s)：header＋說明行，開啟為 primary",
    (kind) => {
      const uri = "https://example.test/?socialId=Uabc";
      const msg = openPageMessage(kind, uri);
      const m = asFlex(msg);
      expect(m.altText).toBe(kind);
      expect(headerTitleOf(m.contents)).toBe(kind);
      expect(bulletsOf(m.contents)).toEqual(["點選下方「開啟」進入頁面"]);
      expect(buttons(m.contents)).toEqual([
        expect.objectContaining({ style: "primary", color: "#D32F2F" }),
      ]);
      expect(buttons(m.contents)[0].action).toEqual({
        type: "uri",
        label: "開啟",
        uri,
      });
      assertValidFlex(msg);
    },
  );

  it("notTodayCourseMessage：條列、確定簽到 primary、重新選課 secondary", () => {
    const msg = notTodayCourseMessage("瑜珈 週一 19:00~20:00", "/otherDay/3/9");
    const m = asFlex(msg);
    expect(m.altText).toBe("非今日課程");
    expect(headerTitleOf(m.contents)).toBe("提醒");
    expect(bulletsOf(m.contents)).toEqual([
      "這不是今天的課程",
      "瑜珈 週一 19:00~20:00",
      "確定要簽到這堂課嗎？",
    ]);
    const bs = buttons(m.contents);
    expect(bs.map((b) => b.action)).toEqual([
      { type: "postback", label: "確定簽到", data: "/otherDay/3/9" },
      { type: "message", label: "重新選課", text: "訓練簽到" },
    ]);
    expect(bs[0]).toEqual(
      expect.objectContaining({ style: "primary", color: "#D32F2F" }),
    );
    expect(bs[1]).toEqual(
      expect.objectContaining({ style: "secondary", color: "#EEEEEE" }),
    );
    assertValidFlex(msg);
  });

  it("duplicateCheckInMessage：再簽到一次為 danger、沒事了為 secondary", () => {
    const msg = duplicateCheckInMessage("/again/3/9");
    const m = asFlex(msg);
    expect(m.altText).toBe("重複簽到");
    expect(headerTitleOf(m.contents)).toBe("提醒");
    expect(bulletsOf(m.contents)).toEqual([
      "此課程今天已經簽到",
      "重複簽到會減少額度",
    ]);
    const bs = buttons(m.contents);
    expect(bs.map((b) => b.action)).toEqual([
      { type: "postback", label: "了解，再簽到一次", data: "/again/3/9" },
      { type: "message", label: "沒事了", text: "沒事了" },
    ]);
    expect(bs[0]).toEqual(
      expect.objectContaining({ style: "primary", color: "#B71C1C" }),
    );
    expect(bs[1]).toEqual(
      expect.objectContaining({ style: "secondary", color: "#EEEEEE" }),
    );
    assertValidFlex(msg);
  });

  it("checkInDoneMessage", () => {
    const msg = checkInDoneMessage("2026/12/01 10:00:00");
    const m = asFlex(msg);
    expect(m.altText).toBe("簽到完成");
    expect(headerTitleOf(m.contents)).toBe("簽到完成");
    expect(bulletsOf(m.contents)).toEqual(["簽到時間：2026/12/01 10:00:00"]);
    expect(m.contents.footer).toBeUndefined();
    assertValidFlex(msg);
  });

  it("staleCheckInConfirmMessage", () => {
    const msg = staleCheckInConfirmMessage();
    const m = asFlex(msg);
    expect(m.altText).toBe("簽到確認已失效");
    expect(headerTitleOf(m.contents)).toBe("提醒");
    expect(bulletsOf(m.contents)).toEqual([
      "這個確認已失效",
      "可能剛剛已經完成簽到",
      "如需再次簽到，請重新點選「訓練簽到」",
    ]);
    const bs = buttons(m.contents);
    expect(bs.map((b) => b.action)).toEqual([
      { type: "message", label: "訓練簽到", text: "訓練簽到" },
    ]);
    expect(bs[0]).toEqual(expect.objectContaining({ style: "secondary" }));
    assertValidFlex(msg);
  });

  it.each([
    "找不到可用的訓練計畫",
    "找不到你的資料",
    "此訓練計畫的額度已用完，請洽詢教練",
    "系統忙碌，請稍後再試",
    "找不到這堂課程，請重新點選「訓練簽到」",
  ] as const)("checkInFailedMessage(%s)", (reason) => {
    const msg = checkInFailedMessage(reason);
    const m = asFlex(msg);
    expect(m.altText).toBe("簽到失敗");
    expect(headerTitleOf(m.contents)).toBe("簽到失敗");
    expect(bulletsOf(m.contents)).toEqual([reason]);
    assertValidFlex(msg);
  });

  describe("monthlySummaryBubble", () => {
    const uploads = [
      { label: "教練報表", url: "https://example.test/a.pdf" },
      { label: "學員報表", url: "https://example.test/b.pdf" },
    ];

    it("全部成功：只有月份一行；每份 uploads 一顆 primary 按鈕", () => {
      const b = monthlySummaryBubble("2026-11", uploads);
      expect(headerTitleOf(b)).toBe("月度簽到統計");
      expect(bulletsOf(b)).toEqual(["2026-11 月份"]);
      expect(buttons(b).map((x) => x.action)).toEqual([
        { type: "uri", label: "下載教練報表", uri: uploads[0].url },
        { type: "uri", label: "下載學員報表", uri: uploads[1].url },
      ]);
      expect(buttons(b).every((x) => x.color === "#D32F2F")).toBe(true);
      assertValidFlex(flexMessage("2026-11 簽到統計", b));
    });

    it("failedText 為空白時被濾掉", () => {
      const b = monthlySummaryBubble("2026-11", uploads, "   ");
      expect(bulletsOf(b)).toEqual(["2026-11 月份"]);
    });

    it("有 failedText：最後一行為 danger、圓點為灰色", () => {
      const failedText = "以下報表產生失敗，請稍後再試：學員報表";
      const b = monthlySummaryBubble(
        "2026-11",
        uploads.slice(0, 1),
        failedText,
      );
      expect(bulletsOf(b)).toEqual(["2026-11 月份", failedText]);
      const rows = b.body?.contents as unknown as Array<{
        contents: Array<{ color: string }>;
      }>;
      expect(rows[1].contents[1].color).toBe("#B71C1C");
      expect(rows[1].contents[0].color).toBe("#999999");
      assertValidFlex(flexMessage("alt", b));
    });
  });
});
