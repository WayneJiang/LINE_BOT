-- 簽到額度防護：一次性資料修正（只在正式環境部署完成、確認舊版沒有流量之後，於離峰時段手動執行一次）
-- 執行方式：psql -v ON_ERROR_STOP=1 -f <檔案>（連線資訊用 PG* 環境變數或 ~/.pgpass，不要寫在指令裡）
-- 順序：01 → 02 → 03（盤點，唯讀）→ 確認明細 → 備份 → 04（修正）→ 01 再盤點應全為 0
-- 回滾：05（前置檢查）→ 06（還原軟刪除並重算）；07 為純重算（後端回滾後重新上線時使用）
-- 07：純重算 start／end（不寫備份；可重複執行）

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';
SET LOCAL idle_in_transaction_session_timeout = '60s';
SELECT id FROM "TrainingPlan" WHERE "deletedDate" IS NULL ORDER BY id FOR UPDATE;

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
