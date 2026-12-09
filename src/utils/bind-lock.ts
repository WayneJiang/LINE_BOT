import type { EntityManager } from "typeorm";
import { LOCK_TIMEOUT } from "./overlap";

/**
 * 以 LINE socialId 為 key 的 advisory lock namespace（int4）。
 * 不可與 FREELANCE_RENTAL_LOCK_NS（7301，以自由教練 id 為 key）等其他功能重複。
 * 用途：Coach 綁定、自由教練綁定、學員註冊在檢查「身分互斥」與寫入之間序列化。
 */
export const SOCIAL_ID_BIND_LOCK_NS = 7302;

/**
 * 「變更 Founder 名單」的 advisory lock namespace（key 固定為 0）。
 * 用途：兩位 Founder 同時降級對方時，計數與條件式 UPDATE 必須序列化，避免最後剩 0 位。
 */
export const FOUNDER_CHANGE_LOCK_NS = 7303;
const FOUNDER_CHANGE_LOCK_KEY = 0;

/**
 * 參數化設定 lock_timeout（第三個參數 true = 只在目前交易內有效，等同 SET LOCAL）。
 * 必須以交易內的 manager 呼叫，而且是交易的第一個查詢。
 */
export async function setLockTimeout(
  manager: EntityManager,
  timeout: string = LOCK_TIMEOUT,
): Promise<void> {
  await manager.query("SELECT set_config('lock_timeout', $1, true)", [timeout]);
}

/** 在交易內取得「變更 Founder 名單」的鎖（交易結束時自動釋放） */
export async function lockFounderChange(manager: EntityManager): Promise<void> {
  await setLockTimeout(manager);
  await manager.query("SELECT pg_advisory_xact_lock($1, $2)", [
    FOUNDER_CHANGE_LOCK_NS,
    FOUNDER_CHANGE_LOCK_KEY,
  ]);
}

/**
 * 在交易內取得 socialId 的 advisory lock（交易結束時自動釋放）。
 * 只接受交易的 EntityManager：鎖必須與後續的互斥檢查、寫入在同一個連線 / 交易上。
 * 拿不到鎖時 PostgreSQL 會丟出 55P03（由呼叫端以 isLockTimeout 判斷）。
 */
export async function lockSocialId(
  manager: EntityManager,
  socialId: string,
): Promise<void> {
  await setLockTimeout(manager);
  await manager.query("SELECT pg_advisory_xact_lock($1, hashtext($2))", [
    SOCIAL_ID_BIND_LOCK_NS,
    socialId,
  ]);
}
