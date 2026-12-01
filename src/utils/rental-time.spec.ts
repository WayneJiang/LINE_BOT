import {
  CLOSE_TIME,
  LATE_CREATE_GRACE_MINUTES,
  MAX_ADVANCE_DAYS,
  OPEN_TIME,
  SLOT_MINUTES,
  closeOf,
  currentMonth,
  endOfTaipeiDay,
  formatClock,
  formatCompact,
  formatPickerDatetime,
  RENTAL_MINUTES,
  CHECKIN_WINDOW_MINUTES,
  assertGraceInvariant,
  checkInDeadline,
  earliestReservableStart,
  hasReservableCurrentSlot,
  isAfterCheckInDeadline,
  isCheckInOpen,
  isInCheckInWindow,
  isNotStarted,
  lastStartOf,
  latestReservableStart,
  monthRange,
  nextReservableStart,
  nextSlot,
  openOf,
  parseCompact,
  parsePickerDatetime,
  rentalEnd,
  validateReservation,
} from "./rental-time";

/** 台北牆上時間 → UTC Date（含秒與毫秒） */
const tp = (value: string): Date => {
  const [datePart, timePart] = value.split("T");
  const [hm, rest = "0"] = [timePart.slice(0, 5), timePart.slice(6)];
  const base = parsePickerDatetime(`${datePart}T${hm}`);
  const [sec, ms = "0"] = rest.split(".");
  return new Date(base.getTime() + Number(sec) * 1000 + Number(ms));
};
const code = (r: { ok: boolean; code?: string }): string =>
  r.ok ? "OK" : r.code;

describe("rental-time 常數", () => {
  const minutesOf = (hm: string): number => {
    const [h, m] = hm.split(":").map(Number);
    return h * 60 + m;
  };

  it("OPEN_TIME / CLOSE_TIME 對齊半小時，且 OPEN < CLOSE", () => {
    expect(minutesOf(OPEN_TIME) % SLOT_MINUTES).toBe(0);
    expect(minutesOf(CLOSE_TIME) % SLOT_MINUTES).toBe(0);
    expect(minutesOf(OPEN_TIME)).toBeLessThan(minutesOf(CLOSE_TIME));
  });
});

describe("時區 round-trip", () => {
  it("台北 14:30 → 06:30Z → 14:30", () => {
    const date = parsePickerDatetime("2026-11-26T14:30");
    expect(date.toISOString()).toBe("2026-11-26T06:30:00.000Z");
    expect(formatPickerDatetime(date)).toBe("2026-11-26T14:30");
    expect(formatClock(date)).toBe("14:30");
  });

  it("緊湊格式往返一致", () => {
    const date = parseCompact("202611261430");
    expect(date.toISOString()).toBe("2026-11-26T06:30:00.000Z");
    expect(formatCompact(date)).toBe("202611261430");
  });

  it.each([
    "2026-02-30T10:00",
    "2026-13-01T10:00",
    "2026-11-26T24:00",
    "2026-11-26 10:00",
    "2026-11-26T10:00:00",
    "",
    "abc",
  ])("格式或日期不合法：%s", (value) => {
    expect(parsePickerDatetime(value)).toBeNull();
  });

  it.each(["", "20261126143", "2026112614300", "202602301000", "abcdefghijkl"])(
    "緊湊格式不合法：%s",
    (value) => {
      expect(parseCompact(value)).toBeNull();
    },
  );

  it("非字串輸入回傳 null", () => {
    expect(parsePickerDatetime(undefined)).toBeNull();
    expect(parseCompact(123456789012)).toBeNull();
  });

  it("monthRange / currentMonth 以台北時間計算（跨月、跨年）", () => {
    const range = monthRange("2026-12") as { from: Date; to: Date };
    expect(range.from.toISOString()).toBe("2026-11-30T16:00:00.000Z");
    expect(range.to.toISOString()).toBe("2026-12-31T16:00:00.000Z");
    expect(monthRange("2026-13")).toBeNull();
    // 台北已進入隔年，UTC 仍是上一年
    expect(currentMonth(new Date("2026-12-31T16:30:00.000Z"))).toBe("2027-01");
  });

  it("endOfTaipeiDay 是台北隔天 00:00", () => {
    expect(endOfTaipeiDay(tp("2026-11-26T14:00")).toISOString()).toBe(
      "2026-11-26T16:00:00.000Z",
    );
  });
});

describe("簽到時間窗（開始 14:00）", () => {
  const start = tp("2026-11-26T14:00");

  it.each(["13:44:59", "13:44:59.999", "14:15:00.001", "14:15:01"])(
    "拒絕 %s",
    (time) => {
      expect(isInCheckInWindow(start, tp(`2026-11-26T${time}`))).toBe(false);
    },
  );

  it.each(["13:45:00.000", "14:00:00", "14:15:00.000"])("允許 %s", (time) => {
    expect(isInCheckInWindow(start, tp(`2026-11-26T${time}`))).toBe(true);
  });

  it("06:00 開始的預約：05:45:00 允許，05:44:59 拒絕", () => {
    const six = tp("2026-11-26T06:00");
    expect(isInCheckInWindow(six, tp("2026-11-26T05:45:00"))).toBe(true);
    expect(isInCheckInWindow(six, tp("2026-11-26T05:44:59"))).toBe(false);
  });
});

describe("營業時間與固定時長", () => {
  it("RENTAL_MINUTES = 60；rentalEnd：09:30 → 10:30、21:00 → 22:00", () => {
    expect(RENTAL_MINUTES).toBe(60);
    expect(formatClock(rentalEnd(tp("2026-11-26T09:30")))).toBe("10:30");
    expect(formatClock(rentalEnd(tp("2026-11-26T21:00")))).toBe("22:00");
  });

  it("openOf / closeOf 取同一個台北日期", () => {
    expect(formatPickerDatetime(openOf(tp("2026-11-26T23:00")))).toBe(
      "2026-11-26T06:00",
    );
    expect(formatPickerDatetime(closeOf(tp("2026-11-26T01:00")))).toBe(
      "2026-11-26T22:00",
    );
  });

  it("lastStartOf = CLOSE − RENTAL_MINUTES（21:00）", () => {
    expect(formatClock(lastStartOf(tp("2026-11-26T10:00")))).toBe("21:00");
    expect(
      closeOf(tp("2026-11-26T10:00")).getTime() -
        lastStartOf(tp("2026-11-26T10:00")).getTime(),
    ).toBe(RENTAL_MINUTES * 60_000);
  });
});

describe("validateReservation(start, now)", () => {
  const now = tp("2026-11-26T05:00");
  const check = (s: string, at: Date = now) =>
    code(validateReservation(tp(s), at));

  it.each([
    ["05:30", "OUTSIDE_HOURS"],
    ["06:00", "OK"],
    ["21:00", "OK"],
    ["21:30", "OUTSIDE_HOURS"],
    ["22:00", "OUTSIDE_HOURS"],
    ["09:15", "NOT_ALIGNED"],
  ])("開始 %s → %s", (time, expected) => {
    expect(check(`2026-11-26T${time}`)).toBe(expected);
  });

  it("秒或毫秒不為 0 視為未對齊", () => {
    expect(check("2026-11-26T14:00:30")).toBe("NOT_ALIGNED");
  });

  it("年份範圍與無效日期", () => {
    expect(check("2101-01-01T10:00")).toBe("YEAR_OUT_OF_RANGE");
    expect(check("2024-01-01T10:00")).toBe("YEAR_OUT_OF_RANGE");
    expect(code(validateReservation(new Date("x"), now))).toBe(
      "INVALID_FORMAT",
    );
  });

  describe("開始時間下限：now <= start + 簽到時間窗", () => {
    const start = "2026-11-26T14:00";
    const MIN = 60_000;
    const at = (offsetMs: number) => new Date(tp(start).getTime() + offsetMs);

    it("尚未開始 OK；now = start OK；now = start + 窗 OK；+1ms 起 START_IN_PAST", () => {
      expect(check(start, at(-30 * MIN))).toBe("OK");
      expect(check(start, at(0))).toBe("OK");
      expect(check(start, at(1))).toBe("OK");
      expect(check(start, at(CHECKIN_WINDOW_MINUTES * MIN))).toBe("OK");
      expect(check(start, at(CHECKIN_WINDOW_MINUTES * MIN + 1))).toBe(
        "START_IN_PAST",
      );
    });

    it("前一個時段不會被放寬（now = start + 30 分）", () => {
      expect(check(start, at(30 * MIN))).toBe("START_IN_PAST");
    });

    it("21:00 在 21:10 OK；21:30 OUTSIDE_HOURS（優先於時間窗）", () => {
      const late = tp("2026-11-26T21:10");
      expect(check("2026-11-26T21:00", late)).toBe("OK");
      expect(check("2026-11-26T21:30", late)).toBe("OUTSIDE_HOURS");
    });
  });

  describe("30 天上限", () => {
    const at = tp("2026-11-30T10:00");
    it("12/30 21:00 OK、21:30 OUTSIDE_HOURS、12/31 06:00 TOO_FAR", () => {
      expect(check("2026-12-30T21:00", at)).toBe("OK");
      expect(check("2026-12-30T21:30", at)).toBe("OUTSIDE_HOURS");
      expect(check("2026-12-31T06:00", at)).toBe("TOO_FAR");
    });
  });

  describe("檢查順序：checkStart 的錯誤優先於 START_IN_PAST / TOO_FAR", () => {
    const at = tp("2026-11-30T10:00");
    it.each([
      ["2026-11-29T21:30", "OUTSIDE_HOURS"],
      ["2026-11-29T09:15", "NOT_ALIGNED"],
      ["2026-12-31T21:30", "OUTSIDE_HOURS"],
      ["2026-12-31T09:15", "NOT_ALIGNED"],
      ["2026-11-29T10:00", "START_IN_PAST"],
    ])("%s → %s", (s, expected) => {
      expect(check(s, at)).toBe(expected);
    });
  });

  it("年份依台北時間判斷：UTC 2024-12-31T16:00Z 已是台北 2025 年", () => {
    const start = new Date("2024-12-31T22:00:00.000Z"); // 台北 2025-01-01 06:00
    const nowUtc = new Date("2024-12-31T16:00:00.000Z");
    expect(validateReservation(start, nowUtc).ok).toBe(true);
    const before = new Date("2024-12-31T05:00:00.000Z"); // 台北 2024-12-31 13:00
    expect(validateReservation(before, nowUtc)).toEqual({
      ok: false,
      code: "YEAR_OUT_OF_RANGE",
    });
  });
});

describe("nextReservableStart / earliestReservableStart", () => {
  // [now, earliest(picker min), next(picker initial)]
  it.each([
    ["2026-11-26T05:30", "2026-11-26T06:00", "2026-11-26T06:00"],
    ["2026-11-26T05:50", "2026-11-26T06:00", "2026-11-26T06:00"],
    ["2026-11-26T05:59:59.999", "2026-11-26T06:00", "2026-11-26T06:00"],
    ["2026-11-26T06:00:00.000", "2026-11-26T06:00", "2026-11-26T06:30"],
    ["2026-11-26T06:10", "2026-11-26T06:00", "2026-11-26T06:30"],
    ["2026-11-26T14:00:00.000", "2026-11-26T14:00", "2026-11-26T14:30"],
    ["2026-11-26T14:05", "2026-11-26T14:00", "2026-11-26T14:30"],
    ["2026-11-26T14:15:00.000", "2026-11-26T14:00", "2026-11-26T14:30"],
    ["2026-11-26T14:15:00.001", "2026-11-26T14:30", "2026-11-26T14:30"],
    ["2026-11-26T14:40", "2026-11-26T14:30", "2026-11-26T15:00"],
    ["2026-11-26T20:40", "2026-11-26T20:30", "2026-11-26T21:00"],
    ["2026-11-26T20:59:59.999", "2026-11-26T21:00", "2026-11-26T21:00"],
    ["2026-11-26T21:00:00.000", "2026-11-26T21:00", "2026-11-27T06:00"],
    ["2026-11-26T21:00:00.001", "2026-11-26T21:00", "2026-11-27T06:00"],
    ["2026-11-26T21:10", "2026-11-26T21:00", "2026-11-27T06:00"],
    ["2026-11-26T21:15:00.000", "2026-11-26T21:00", "2026-11-27T06:00"],
    ["2026-11-26T21:15:00.001", "2026-11-27T06:00", "2026-11-27T06:00"],
    ["2026-11-26T21:40", "2026-11-27T06:00", "2026-11-27T06:00"],
    ["2026-11-26T23:50", "2026-11-27T06:00", "2026-11-27T06:00"],
    ["2026-11-26T04:10", "2026-11-26T06:00", "2026-11-26T06:00"],
    ["2026-11-27T00:00:00.000", "2026-11-27T06:00", "2026-11-27T06:00"],
    ["2026-11-27T00:05", "2026-11-27T06:00", "2026-11-27T06:00"],
    ["2026-11-27T00:15:00.000", "2026-11-27T06:00", "2026-11-27T06:00"],
  ])("now %s → min %s、initial %s", (n, earliest, next) => {
    const at = tp(n);
    expect(formatPickerDatetime(earliestReservableStart(at))).toBe(earliest);
    expect(formatPickerDatetime(nextReservableStart(at))).toBe(next);
  });

  it("性質：每個 now 的 earliest 都通過 validateReservation，且前一個時段不通過（或早於營業時間）", () => {
    const base = tp("2026-11-26T00:00").getTime();
    const MIN = 60_000;
    const samples: number[] = [];
    for (let m = 0; m < 24 * 60; m += 1) samples.push(base + m * MIN);
    for (let m = 0; m < 24 * 60; m += 15) {
      samples.push(base + m * MIN - 1, base + m * MIN + 1);
    }
    for (const t of samples) {
      const now = new Date(t);
      const result = earliestReservableStart(now);
      expect(validateReservation(result, now).ok).toBe(true);
      const prev = new Date(result.getTime() - SLOT_MINUTES * MIN);
      const prevResult = validateReservation(prev, now);
      expect(prevResult.ok).toBe(false);
    }
  });

  it("nextSlot 不早於 now", () => {
    expect(formatClock(nextSlot(tp("2026-11-26T14:00")))).toBe("14:00");
    expect(formatClock(nextSlot(tp("2026-11-26T14:00:01")))).toBe("14:30");
  });
});

describe("rental-time 補充", () => {
  it("簽到窗 ±15 分鐘與 ±1 毫秒", () => {
    const start = tp("2026-11-26T14:00");
    const at = (offsetMs: number) => new Date(start.getTime() + offsetMs);
    const MIN = 60_000;
    expect(isInCheckInWindow(start, at(-15 * MIN))).toBe(true);
    expect(isInCheckInWindow(start, at(-15 * MIN - 1))).toBe(false);
    expect(isInCheckInWindow(start, at(15 * MIN))).toBe(true);
    expect(isInCheckInWindow(start, at(15 * MIN + 1))).toBe(false);
  });

  it("不依賴 Node 的本地時區：TZ 為 America/New_York 時結果相同", () => {
    const original = process.env.TZ;
    process.env.TZ = "America/New_York";
    try {
      expect(
        formatPickerDatetime(parsePickerDatetime("2026-11-26T14:30")),
      ).toBe("2026-11-26T14:30");
      expect(parsePickerDatetime("2026-11-26T14:30").toISOString()).toBe(
        "2026-11-26T06:30:00.000Z",
      );
      expect(formatClock(openOf(tp("2026-11-26T23:00")))).toBe("06:00");
      expect(formatClock(closeOf(tp("2026-11-26T01:00")))).toBe("22:00");
      expect(monthRange("2026-12")?.from.toISOString()).toBe(
        "2026-11-30T16:00:00.000Z",
      );
      expect(endOfTaipeiDay(tp("2026-11-26T14:00")).toISOString()).toBe(
        "2026-11-26T16:00:00.000Z",
      );
      expect(formatClock(earliestReservableStart(tp("2026-11-26T14:05")))).toBe(
        "14:00",
      );
    } finally {
      if (original === undefined) delete process.env.TZ;
      else process.env.TZ = original;
    }
  });

  it("平年 02-29、04-31、24:00 被拒絕", () => {
    for (const v of [
      "2027-02-29T10:00",
      "2026-04-31T10:00",
      "2026-11-26T24:00",
    ]) {
      expect(parsePickerDatetime(v)).toBeNull();
    }
    expect(parsePickerDatetime("2028-02-29T10:00")).not.toBeNull();
    expect(monthRange("2028-02")?.to.getTime()).toBe(
      monthRange("2028-02")?.from.getTime() + 29 * 86_400_000,
    );
  });

  it("monthRange 的年份限制 2000–2100", () => {
    expect(monthRange("0000-01")).toBeNull();
    expect(monthRange("1999-12")).toBeNull();
    expect(monthRange("2101-01")).toBeNull();
    expect(monthRange("2000-01")).not.toBeNull();
    expect(monthRange("2100-12")).not.toBeNull();
  });
});

describe("30 天預約上限與 isNotStarted", () => {
  it("isNotStarted：開始 14:00，13:59:59.999 → true；14:00:00.000 → false", () => {
    const start = tp("2026-11-30T14:00");
    expect(isNotStarted(start, tp("2026-11-30T13:59:59.999"))).toBe(true);
    expect(isNotStarted(start, tp("2026-11-30T14:00:00.000"))).toBe(false);
    expect(isNotStarted(start, tp("2026-11-30T14:00:00.001"))).toBe(false);
  });

  it("MAX_ADVANCE_DAYS 為 30", () => {
    expect(MAX_ADVANCE_DAYS).toBe(30);
  });

  it.each([
    ["2026-11-30T10:00", "2026-12-30T21:00"],
    ["2026-11-30T23:59", "2026-12-30T21:00"],
    ["2026-12-01T00:00", "2026-12-31T21:00"],
    ["2026-12-15T09:00", "2027-01-14T21:00"],
  ])("latestReservableStart：now %s → %s", (now, expected) => {
    expect(formatPickerDatetime(latestReservableStart(tp(now)))).toBe(expected);
  });
});

describe("簽到截止 checkInDeadline（寬限）", () => {
  const W = CHECKIN_WINDOW_MINUTES;
  const G = LATE_CREATE_GRACE_MINUTES;
  const MIN = 60_000;
  const start = tp("2026-11-26T14:00");
  const at = (offsetMs: number) => new Date(start.getTime() + offsetMs);
  const base = start.getTime() + W * MIN;

  it.each([
    ["null", null, base],
    ["Invalid Date", new Date("x"), base],
    ["前一天 20:00", tp("2026-11-25T20:00"), base],
    ["13:44:59.999", tp("2026-11-26T13:44:59.999"), base],
    ["13:50:00.000", tp("2026-11-26T13:50"), base],
    ["14:00:00.000", tp("2026-11-26T14:00"), base],
    ["14:10:00.000（邊界）", tp("2026-11-26T14:10"), base],
    ["14:10:00.001", tp("2026-11-26T14:10:00.001"), base + 1],
    [
      "14:14:58.000",
      tp("2026-11-26T14:14:58"),
      tp("2026-11-26T14:19:58").getTime(),
    ],
    ["14:15:00.000", tp("2026-11-26T14:15"), base + G * MIN],
    ["14:15:00.001", tp("2026-11-26T14:15:00.001"), base + G * MIN],
    ["16:00", tp("2026-11-26T16:00"), base + G * MIN],
    ["隔天", tp("2026-11-27T14:00"), base + G * MIN],
  ])("createdAt %s", (_label, createdAt, expected) => {
    expect(checkInDeadline(start, createdAt).getTime()).toBe(expected);
  });

  it("型別：createdAt 只接受 Date | null（字串無法通過型別檢查）", () => {
    // @ts-expect-error 字串不是 Date
    checkInDeadline(start, "2026-11-26T06:14:58.000Z");
    // @ts-expect-error 字串不是 Date
    checkInDeadline(start, "2026-11-26 06:14:58");
    // @ts-expect-error 字串不是 Date
    isAfterCheckInDeadline(start, "2026-11-26 06:14:58", start);
    // @ts-expect-error 字串不是 Date
    isCheckInOpen(start, "2026-11-26 06:14:58", start);
  });

  it("isAfterCheckInDeadline：14:14:58 建立", () => {
    const created = tp("2026-11-26T14:14:58");
    const deadline = tp("2026-11-26T14:19:58");
    expect(
      isAfterCheckInDeadline(start, created, new Date(deadline.getTime() - 1)),
    ).toBe(false);
    expect(isAfterCheckInDeadline(start, created, deadline)).toBe(false);
    expect(
      isAfterCheckInDeadline(start, created, new Date(deadline.getTime() + 1)),
    ).toBe(true);
  });

  it("isAfterCheckInDeadline：13:00 建立（回歸）", () => {
    const created = tp("2026-11-26T13:00");
    expect(isAfterCheckInDeadline(start, created, at(W * MIN))).toBe(false);
    expect(isAfterCheckInDeadline(start, created, at(W * MIN + 1))).toBe(true);
  });

  it("isCheckInOpen：太早不受寬限影響；14:14:58 建立的截止端點", () => {
    const created = tp("2026-11-26T14:14:58");
    expect(isCheckInOpen(start, created, at(-W * MIN - 1))).toBe(false);
    expect(isCheckInOpen(start, created, at(-W * MIN))).toBe(true);
    const deadline = tp("2026-11-26T14:19:58");
    expect(isCheckInOpen(start, created, deadline)).toBe(true);
    expect(
      isCheckInOpen(start, created, new Date(deadline.getTime() + 1)),
    ).toBe(false);
  });

  it("跨 21:00：21:00 時段、21:14:30 建立 → 21:19:30；預約期限不變", () => {
    const s21 = tp("2026-11-26T21:00");
    const created = tp("2026-11-26T21:14:30");
    expect(checkInDeadline(s21, created).getTime()).toBe(
      tp("2026-11-26T21:19:30").getTime(),
    );
    expect(isCheckInOpen(s21, created, tp("2026-11-26T21:19"))).toBe(true);
    expect(validateReservation(s21, tp("2026-11-26T21:15:00.001"))).toEqual({
      ok: false,
      code: "START_IN_PAST",
    });
    // 既有 21:30 的舊資料
    const s2130 = tp("2026-11-26T21:30");
    expect(checkInDeadline(s2130, tp("2026-11-26T21:44")).getTime()).toBe(
      tp("2026-11-26T21:49").getTime(),
    );
  });

  it("跨日 / 時區：只用 epoch 毫秒（台北 07:30 = UTC 前一天 23:30）", () => {
    const s = tp("2026-11-26T07:30");
    expect(s.toISOString()).toBe("2026-11-25T23:30:00.000Z");
    const created = tp("2026-11-26T07:44:59");
    const deadline = checkInDeadline(s, created);
    expect(deadline.toISOString()).toBe("2026-11-25T23:49:59.000Z");
    expect(formatClock(deadline)).toBe("07:49");
    expect(isAfterCheckInDeadline(s, created, tp("2026-11-27T10:00"))).toBe(
      true,
    );
  });

  it("等價性：createdAt <= start + (W − G) 時等於 start + W", () => {
    const from = tp("2026-11-25T14:00").getTime();
    const to = start.getTime() + (W - G) * MIN;
    for (let t = from; t <= to; t += MIN) {
      expect(checkInDeadline(start, new Date(t)).getTime()).toBe(base);
    }
  });

  it("常數不變量與 assertGraceInvariant", () => {
    expect(Number.isInteger(LATE_CREATE_GRACE_MINUTES)).toBe(true);
    expect(LATE_CREATE_GRACE_MINUTES).toBeGreaterThan(0);
    expect(LATE_CREATE_GRACE_MINUTES).toBeLessThanOrEqual(W);
    expect(W + LATE_CREATE_GRACE_MINUTES).toBeLessThan(SLOT_MINUTES);
    expect(() => assertGraceInvariant(15, 5, 30)).not.toThrow();
    for (const [w, g] of [
      [15, 15],
      [15, 0],
      [15, 2.5],
      [15, 16],
    ]) {
      expect(() => assertGraceInvariant(w, g, 30)).toThrow();
    }
    // w、slot 必須為正整數
    for (const [w, g, slot] of [
      [0, 5, 30],
      [-15, 5, 30],
      [15.5, 5, 30],
      [15, 5, 0],
      [15, 5, -30],
      [15, 5, 30.5],
      [NaN, 5, 30],
    ]) {
      expect(() => assertGraceInvariant(w, g, slot)).toThrow();
    }
  });
});

describe("hasReservableCurrentSlot 與不變量", () => {
  const MIN = 60_000;
  const day = tp("2026-11-26T00:00").getTime();

  it.each([
    ["2026-11-26T05:30", false],
    ["2026-11-26T05:44:59.999", false],
    ["2026-11-26T05:45:00.000", true],
    ["2026-11-26T05:50", true],
    ["2026-11-26T14:15:00.001", true],
    ["2026-11-26T21:15:00.000", true],
    ["2026-11-26T21:15:00.001", false],
    ["2026-11-26T23:00", false],
  ])("now %s → %s", (n, expected) => {
    expect(hasReservableCurrentSlot(tp(n))).toBe(expected);
  });

  it("性質：等於 earliestReservableStart(now) − W <= now", () => {
    for (let m = 0; m < 24 * 60; m += 1) {
      const now = new Date(day + m * MIN);
      const earliest = earliestReservableStart(now);
      expect(hasReservableCurrentSlot(now)).toBe(
        earliest.getTime() - CHECKIN_WINDOW_MINUTES * MIN <= now.getTime(),
      );
    }
  });

  it("不變量：earliest / next 皆通過 validateReservation，next 嚴格晚於 now", () => {
    const samples: number[] = [];
    for (let m = 0; m <= 24 * 60; m += 1) samples.push(day + m * MIN);
    for (let m = 0; m <= 24 * 60; m += 15) {
      samples.push(day + m * MIN - 1, day + m * MIN + 1);
    }
    samples.push(tp("2026-11-26T23:50").getTime());
    for (const t of samples) {
      const now = new Date(t);
      const earliest = earliestReservableStart(now);
      const next = nextReservableStart(now);
      expect(validateReservation(earliest, now).ok).toBe(true);
      expect(validateReservation(next, now).ok).toBe(true);
      expect(next.getTime()).toBeGreaterThan(now.getTime());
      expect(earliest.getTime()).toBeLessThanOrEqual(next.getTime());
    }
  });

  it("跨午夜 23:50 → 新的一天 06:00（不是再隔一天）", () => {
    const now = tp("2026-11-26T23:50");
    expect(formatPickerDatetime(earliestReservableStart(now))).toBe(
      "2026-11-27T06:00",
    );
    expect(formatPickerDatetime(nextReservableStart(now))).toBe(
      "2026-11-27T06:00",
    );
  });
});
