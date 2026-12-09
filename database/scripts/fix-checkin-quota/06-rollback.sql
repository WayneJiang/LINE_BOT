-- 簽到額度防護：一次性資料修正（只在正式環境部署完成、確認舊版沒有流量之後，於離峰時段手動執行一次）
-- 執行方式：psql -v ON_ERROR_STOP=1 -f <檔案>（連線資訊用 PG* 環境變數或 ~/.pgpass，不要寫在指令裡）
-- 順序：01 → 02 → 03（盤點，唯讀）→ 確認明細 → 備份 → 04（修正）→ 01 再盤點應全為 0
-- 回滾：05（前置檢查）→ 06（還原軟刪除並重算）；07 為純重算（後端回滾後重新上線時使用）
-- 06：回滾：還原 04 軟刪除的紀錄，並在同一交易內重算 start／end（2a）

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';
SET LOCAL idle_in_transaction_session_timeout = '60s';
SELECT id FROM "TrainingPlan"
WHERE id IN (SELECT plan_id FROM "zz_fix_checkin_quota_202612") ORDER BY id FOR UPDATE;

-- 1. 還原這次修正軟刪除的紀錄（只還原 deletedDate 仍然等於修正時寫入值的紀錄）
UPDATE "TrainingRecord" r SET "deletedDate" = NULL
FROM "zz_fix_checkin_quota_202612" z
WHERE z.kind = 'record' AND z.id = r.id AND r."deletedDate" = z.new_deleted;

-- 2a.（建議）在同一個交易內接著執行 9.6 的純重算 UPDATE（不含 BEGIN、COMMIT）
-- 2b.（只有在上面的前置檢查三個數字都是 0 時才能使用）把 start／end 寫回修正前的值
--     （注意：寫回的是舊的錯誤值）
-- UPDATE "TrainingPlan" p SET "start" = z.old_start, "end" = z.old_end
-- FROM "zz_fix_checkin_quota_202612" z WHERE z.kind = 'plan' AND z.id = p.id;

WITH k AS (
  SELECT r."trainingPlan" AS plan_id, r."createdDate",
         ROW_NUMBER() OVER (PARTITION BY r."trainingPlan" ORDER BY r."createdDate", r.id) AS rn
  FROM "TrainingRecord" r WHERE r."deletedDate" IS NULL
),
e AS (
  SELECT p.id,
         MIN(k."createdDate") FILTER (WHERE k.rn = 1)       AS expected_start,
         MIN(k."createdDate") FILTER (WHERE k.rn = p.quota) AS expected_end
  FROM "TrainingPlan" p LEFT JOIN k ON k.plan_id = p.id
  WHERE p."deletedDate" IS NULL
  GROUP BY p.id, p.quota
)
UPDATE "TrainingPlan" p SET "start" = e.expected_start, "end" = e.expected_end
FROM e
WHERE p.id = e.id AND p."deletedDate" IS NULL
  AND (p.start IS DISTINCT FROM e.expected_start OR p."end" IS DISTINCT FROM e.expected_end);


COMMIT;
