-- 簽到額度防護：一次性資料修正（只在正式環境部署完成、確認舊版沒有流量之後，於離峰時段手動執行一次）
-- 執行方式：psql -v ON_ERROR_STOP=1 -f <檔案>（連線資訊用 PG* 環境變數或 ~/.pgpass，不要寫在指令裡）
-- 順序：01 → 02 → 03（盤點，唯讀）→ 確認明細 → 備份 → 04（修正）→ 01 再盤點應全為 0
-- 回滾：05（前置檢查）→ 06（還原軟刪除並重算）；07 為純重算（後端回滾後重新上線時使用）
-- 03：補充盤點（唯讀）

BEGIN READ ONLY;
SET LOCAL statement_timeout = '30s';

-- (C) quota <= 0 但有有效紀錄的計畫：不刪紀錄，只重算 start／end
SELECT p.id AS plan_id, p.quota, COUNT(r.id) AS used
FROM "TrainingPlan" p
JOIN "TrainingRecord" r ON r."trainingPlan" = p.id AND r."deletedDate" IS NULL
WHERE p."deletedDate" IS NULL AND p.quota <= 0
GROUP BY p.id, p.quota ORDER BY p.id;

-- (D) 沒有超額、但有疑似連點重複的計畫（只供參考，不處理）
SELECT r."trainingPlan" AS plan_id, COUNT(*) AS suspected_dups
FROM (
  SELECT r.*, LAG(r."createdDate") OVER (PARTITION BY r."trainingPlan" ORDER BY r."createdDate", r.id) AS prev_at
  FROM "TrainingRecord" r
  JOIN "TrainingPlan" p ON p.id = r."trainingPlan" AND p."deletedDate" IS NULL
  WHERE r."deletedDate" IS NULL
) r
WHERE r.editor IS NULL AND r.prev_at IS NOT NULL AND r."createdDate" - r.prev_at < interval '60 seconds'
GROUP BY r."trainingPlan" ORDER BY r."trainingPlan";
-- 結果中屬於 over_plans 的計畫會被 a1 處理，其餘不動

-- (E) quota > 1000 的計畫（與 DTO 的 @Max 有關）
SELECT id AS plan_id, quota FROM "TrainingPlan" WHERE "deletedDate" IS NULL AND quota > 1000;

ROLLBACK;
