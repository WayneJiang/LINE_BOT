-- 簽到額度防護：一次性資料修正（只在正式環境部署完成、確認舊版沒有流量之後，於離峰時段手動執行一次）
-- 執行方式：psql -v ON_ERROR_STOP=1 -f <檔案>（連線資訊用 PG* 環境變數或 ~/.pgpass，不要寫在指令裡）
-- 順序：01 → 02 → 03（盤點，唯讀）→ 確認明細 → 備份 → 04（修正）→ 01 再盤點應全為 0
-- 回滾：05（前置檢查）→ 06（還原軟刪除並重算）；07 為純重算（後端回滾後重新上線時使用）
-- 01：盤點摘要（唯讀）。把四個數字填進 04-fix.sql 的 exp_* 常數

BEGIN READ ONLY;
SET LOCAL statement_timeout = '30s';

-- 共用 CTE（(A)(B)(C) 都在同一個 WITH 底下執行；請把 SELECT 換成要看的那一段）
WITH base AS (
  SELECT r.id, r."trainingPlan" AS plan_id, r.editor, r.trainee, r."openingCourse",
         r."createdDate", p.quota, p.coach AS plan_coach,
         LAG(r."createdDate") OVER w AS prev_at
  FROM "TrainingRecord" r
  JOIN "TrainingPlan" p ON p.id = r."trainingPlan" AND p."deletedDate" IS NULL
  WHERE r."deletedDate" IS NULL
  WINDOW w AS (PARTITION BY r."trainingPlan" ORDER BY r."createdDate", r.id)
),
used AS (SELECT plan_id, COUNT(*) AS n FROM base GROUP BY plan_id),
over_plans AS (
  SELECT u.plan_id FROM used u JOIN "TrainingPlan" p ON p.id = u.plan_id
  WHERE p.quota > 0 AND u.n > p.quota
),
a1 AS (
  SELECT b.id, b.plan_id FROM base b JOIN over_plans o USING (plan_id)
  WHERE b.editor IS NULL AND b.prev_at IS NOT NULL
    AND b."createdDate" - b.prev_at < interval '60 seconds'
),
after_a1 AS (
  SELECT b.*, ROW_NUMBER() OVER (PARTITION BY b.plan_id ORDER BY b."createdDate", b.id) AS rn
  FROM base b WHERE NOT EXISTS (SELECT 1 FROM a1 WHERE a1.id = b.id)
),
a2 AS (SELECT id, plan_id FROM after_a1 WHERE quota > 0 AND rn > quota),
kept AS (SELECT * FROM after_a1 WHERE NOT (quota > 0 AND rn > quota)),
expected AS (
  SELECT p.id, p.start, p."end",
         MIN(k."createdDate") FILTER (WHERE k.rn = 1)       AS expected_start,
         MIN(k."createdDate") FILTER (WHERE k.rn = p.quota) AS expected_end
  FROM "TrainingPlan" p LEFT JOIN kept k ON k.plan_id = p.id
  WHERE p."deletedDate" IS NULL
  GROUP BY p.id, p.start, p."end", p.quota
)
-- (A) 摘要：把這些數字填進 9.4 腳本的預期值
SELECT
  (SELECT COUNT(*) FROM over_plans)                                  AS over_quota_plans,
  (SELECT COUNT(*) FROM a1)                                          AS exp_a1_records,
  (SELECT COUNT(*) FROM a2)                                          AS exp_a2_records,
  (SELECT COUNT(*) FROM expected
     WHERE start IS DISTINCT FROM expected_start
        OR "end" IS DISTINCT FROM expected_end)                      AS exp_b_plans;

ROLLBACK;
