import { ReportTimeoutError, withTimeout } from "./with-timeout";

describe("withTimeout", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it("時限內完成 → 回傳結果並清除計時器", async () => {
    await expect(withTimeout(Promise.resolve(7), 1000)).resolves.toBe(7);
    expect(jest.getTimerCount()).toBe(0);
  });

  it("工作自己失敗 → 原樣拋出並清除計時器", async () => {
    const boom = new Error("boom");
    await expect(withTimeout(Promise.reject(boom), 1000)).rejects.toBe(boom);
    expect(jest.getTimerCount()).toBe(0);
  });

  it("逾時 → ReportTimeoutError", async () => {
    const p = withTimeout(new Promise<never>(() => undefined), 1000);
    const assertion = expect(p).rejects.toBeInstanceOf(ReportTimeoutError);
    await jest.advanceTimersByTimeAsync(1000);
    await assertion;
    expect(jest.getTimerCount()).toBe(0);
  });

  it("逾時後工作才失敗，不會產生 unhandled rejection", async () => {
    let rejectLate: (e: Error) => void = () => undefined;
    const work = new Promise<never>((_, rej) => (rejectLate = rej));
    const p = withTimeout(work, 10);
    const assertion = expect(p).rejects.toBeInstanceOf(ReportTimeoutError);
    await jest.advanceTimersByTimeAsync(10);
    await assertion;
    rejectLate(new Error("late"));
    await Promise.resolve();
  });

  it("多個同時執行：各自計時、互不干擾", async () => {
    const never = () => new Promise<never>(() => undefined);
    const results: string[] = [];
    const short = withTimeout(never(), 100).catch(() => results.push("short"));
    const long = withTimeout(never(), 300).catch(() => results.push("long"));
    let release: (v: string) => void = () => undefined;
    const fast = withTimeout(
      new Promise<string>((r) => (release = r)),
      1000,
    ).then((v) => results.push(v));

    await jest.advanceTimersByTimeAsync(100);
    expect(results).toEqual(["short"]);
    release("fast");
    await jest.advanceTimersByTimeAsync(0);
    expect(results).toEqual(["short", "fast"]);
    await jest.advanceTimersByTimeAsync(200);
    await Promise.all([short, long, fast]);
    expect(results).toEqual(["short", "fast", "long"]);
    expect(jest.getTimerCount()).toBe(0);
  });
});
