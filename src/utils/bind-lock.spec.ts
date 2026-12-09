import {
  FOUNDER_CHANGE_LOCK_NS,
  SOCIAL_ID_BIND_LOCK_NS,
  lockFounderChange,
  lockSocialId,
  setLockTimeout,
} from "./bind-lock";
import { FREELANCE_RENTAL_LOCK_NS } from "./overlap";

describe("lockSocialId", () => {
  it("先設定 lock_timeout，再以 (namespace, hashtext(socialId)) 取得交易層級的 advisory lock", async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const manager = {
      query: jest.fn((sql: string, params?: unknown[]) => {
        calls.push({ sql, params });
        return Promise.resolve([]);
      }),
    };
    await lockSocialId(manager as never, "U" + "a".repeat(32));
    expect(calls).toHaveLength(2);
    // 參數化：只在目前交易內有效（set_config 的第三個參數 true）
    expect(calls[0].sql).toBe("SELECT set_config('lock_timeout', $1, true)");
    expect(calls[0].params).toEqual(["3s"]);
    expect(calls[1].sql).toBe("SELECT pg_advisory_xact_lock($1, hashtext($2))");
    expect(calls[1].params).toEqual([
      SOCIAL_ID_BIND_LOCK_NS,
      "U" + "a".repeat(32),
    ]);
  });

  it("namespace 為 7302，且不與自由教練的鎖重複", () => {
    expect(SOCIAL_ID_BIND_LOCK_NS).toBe(7302);
    expect(SOCIAL_ID_BIND_LOCK_NS).not.toBe(FREELANCE_RENTAL_LOCK_NS);
  });

  it("lockFounderChange：參數化 lock_timeout，再以固定 key 取得 7303 鎖", async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const manager = {
      query: jest.fn((sql: string, params?: unknown[]) => {
        calls.push({ sql, params });
        return Promise.resolve([]);
      }),
    };
    await lockFounderChange(manager as never);
    expect(calls[0].sql).toContain("set_config('lock_timeout', $1, true)");
    expect(calls[1].sql).toBe("SELECT pg_advisory_xact_lock($1, $2)");
    expect(calls[1].params).toEqual([FOUNDER_CHANGE_LOCK_NS, 0]);
    expect(FOUNDER_CHANGE_LOCK_NS).toBe(7303);
    expect(FOUNDER_CHANGE_LOCK_NS).not.toBe(SOCIAL_ID_BIND_LOCK_NS);
    expect(FOUNDER_CHANGE_LOCK_NS).not.toBe(FREELANCE_RENTAL_LOCK_NS);
  });

  it("鎖的錯誤原樣傳出（由呼叫端判斷 55P03）", async () => {
    const error = Object.assign(new Error("x"), { code: "55P03" });
    const manager = {
      query: jest.fn().mockResolvedValueOnce([]).mockRejectedValueOnce(error),
    };
    await expect(lockSocialId(manager as never, "U1")).rejects.toBe(error);
  });
});

describe("setLockTimeout", () => {
  it("預設 3s，可指定逾時，一律參數化", async () => {
    const manager = { query: jest.fn().mockResolvedValue([]) };
    await setLockTimeout(manager as never);
    await setLockTimeout(manager as never, "1500ms");
    expect(manager.query).toHaveBeenNthCalledWith(
      1,
      "SELECT set_config('lock_timeout', $1, true)",
      ["3s"],
    );
    expect(manager.query).toHaveBeenNthCalledWith(
      2,
      "SELECT set_config('lock_timeout', $1, true)",
      ["1500ms"],
    );
  });
});
