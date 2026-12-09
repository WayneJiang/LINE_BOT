-- 簽到額度防護：一次性資料修正（只在正式環境部署完成、確認舊版沒有流量之後，於離峰時段手動執行一次）
-- 執行方式：psql -v ON_ERROR_STOP=1 -f <檔案>（連線資訊用 PG* 環境變數或 ~/.pgpass，不要寫在指令裡）
-- 順序：01 → 02 → 03（盤點，唯讀）→ 確認明細 → 備份 → 04（修正）→ 01 再盤點應全為 0
-- 回滾：05（前置檢查）→ 06（還原軟刪除並重算）；07 為純重算（後端回滾後重新上線時使用）
-- 04：修正腳本（單一交易）。數字不符會 RAISE EXCEPTION 整筆回滾；全部相符才 COMMIT
-- 執行前：填入 01 的四個數字、確認 02 的明細、緊接著再做一次全庫備份

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';
SET LOCAL idle_in_transaction_session_timeout = '60s';

-- 0. 鎖住並固定這次要處理的計畫（id 由小到大）。後續步驟只處理這一批計畫；之後新建的計畫不受影響。
--    這些計畫被鎖住期間，任何新增、移動、刪除紀錄的操作都會因為 FK 的 KEY SHARE 或明確的鎖而等待。
CREATE TEMP TABLE fix_plans (id integer PRIMARY KEY) ON COMMIT DROP;
INSERT INTO fix_plans
SELECT id FROM "TrainingPlan" WHERE "deletedDate" IS NULL ORDER BY id FOR UPDATE;

-- 1. 備份表（確認期結束後，由使用者手動 DROP）
CREATE TABLE "zz_fix_checkin_quota_202612" (
  kind        text      NOT NULL CHECK (kind IN ('record', 'plan')),
  id          integer   NOT NULL,
  plan_id     integer   NOT NULL,
  reason      text,                 -- record：'a1_dup' | 'a2_over'
  fixed_at    timestamp NOT NULL,   -- 本次修正的時間（UTC）
  new_deleted timestamp,            -- record：本次寫入的 deletedDate
  old_start   timestamp,            -- plan：修正前後的值
  old_end     timestamp,
  new_start   timestamp,
  new_end     timestamp,
  PRIMARY KEY (kind, id)
);

DO $$
DECLARE
  -- ↓↓↓ 填入 9.2 (A) 的結果 ↓↓↓
  exp_over_plans CONSTANT int := -1;
  exp_a1         CONSTANT int := -1;
  exp_a2         CONSTANT int := -1;
  exp_b          CONSTANT int := -1;
  -- ↑↑↑
  dup_window CONSTANT interval := interval '60 seconds';
  fix_ts     CONSTANT timestamp := (now() AT TIME ZONE 'UTC');
  n int;
BEGIN
  IF exp_over_plans < 0 OR exp_a1 < 0 OR exp_a2 < 0 OR exp_b < 0 THEN
    RAISE EXCEPTION '尚未填入預期筆數';
  END IF;

  SELECT COUNT(*) INTO n FROM (
    SELECT r."trainingPlan" FROM "TrainingRecord" r
    JOIN fix_plans f ON f.id = r."trainingPlan"
    JOIN "TrainingPlan" p ON p.id = r."trainingPlan"
    WHERE r."deletedDate" IS NULL AND p.quota > 0
    GROUP BY r."trainingPlan", p.quota HAVING COUNT(*) > p.quota
  ) t;
  IF n <> exp_over_plans THEN RAISE EXCEPTION 'over_plans 不符：預期 %，實際 %', exp_over_plans, n; END IF;

  -- (a1) 連點重複
  INSERT INTO "zz_fix_checkin_quota_202612" (kind, id, plan_id, reason, fixed_at, new_deleted)
  SELECT 'record', b.id, b.plan_id, 'a1_dup', fix_ts, fix_ts
  FROM (
    SELECT r.id, r."trainingPlan" AS plan_id, r.editor, r."createdDate",
           LAG(r."createdDate") OVER (PARTITION BY r."trainingPlan" ORDER BY r."createdDate", r.id) AS prev_at
    FROM "TrainingRecord" r JOIN fix_plans f ON f.id = r."trainingPlan"
    WHERE r."deletedDate" IS NULL
  ) b
  JOIN (
    SELECT r."trainingPlan" AS plan_id FROM "TrainingRecord" r
    JOIN fix_plans f ON f.id = r."trainingPlan"
    JOIN "TrainingPlan" p ON p.id = r."trainingPlan"
    WHERE r."deletedDate" IS NULL AND p.quota > 0
    GROUP BY r."trainingPlan", p.quota HAVING COUNT(*) > p.quota
  ) o USING (plan_id)
  WHERE b.editor IS NULL AND b.prev_at IS NOT NULL AND b."createdDate" - b.prev_at < dup_window;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> exp_a1 THEN RAISE EXCEPTION 'a1 不符：預期 %，實際 %', exp_a1, n; END IF;

  UPDATE "TrainingRecord" r SET "deletedDate" = z.new_deleted
  FROM "zz_fix_checkin_quota_202612" z
  WHERE z.kind = 'record' AND z.reason = 'a1_dup' AND z.id = r.id AND r."deletedDate" IS NULL;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> exp_a1 THEN RAISE EXCEPTION 'a1 更新筆數不符：%', n; END IF;

  -- (a2) 重新盤點之後，仍然超額的部分只保留最早 quota 筆
  INSERT INTO "zz_fix_checkin_quota_202612" (kind, id, plan_id, reason, fixed_at, new_deleted)
  SELECT 'record', x.id, x.plan_id, 'a2_over', fix_ts, fix_ts
  FROM (
    SELECT r.id, r."trainingPlan" AS plan_id, p.quota,
           ROW_NUMBER() OVER (PARTITION BY r."trainingPlan" ORDER BY r."createdDate", r.id) AS rn
    FROM "TrainingRecord" r
    JOIN fix_plans f ON f.id = r."trainingPlan"
    JOIN "TrainingPlan" p ON p.id = r."trainingPlan"
    WHERE r."deletedDate" IS NULL
  ) x
  WHERE x.quota > 0 AND x.rn > x.quota;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> exp_a2 THEN RAISE EXCEPTION 'a2 不符：預期 %，實際 %', exp_a2, n; END IF;

  UPDATE "TrainingRecord" r SET "deletedDate" = z.new_deleted
  FROM "zz_fix_checkin_quota_202612" z
  WHERE z.kind = 'record' AND z.reason = 'a2_over' AND z.id = r.id AND r."deletedDate" IS NULL;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> exp_a2 THEN RAISE EXCEPTION 'a2 更新筆數不符：%', n; END IF;

  -- (b) 依不變量重算這一批計畫的 start／end（先寫入備份，再更新）
  INSERT INTO "zz_fix_checkin_quota_202612"
    (kind, id, plan_id, fixed_at, old_start, old_end, new_start, new_end)
  SELECT 'plan', e.id, e.id, fix_ts, e.start, e."end", e.expected_start, e.expected_end
  FROM (
    SELECT p.id, p.start, p."end",
           MIN(k."createdDate") FILTER (WHERE k.rn = 1)       AS expected_start,
           MIN(k."createdDate") FILTER (WHERE k.rn = p.quota) AS expected_end
    FROM "TrainingPlan" p
    JOIN fix_plans f ON f.id = p.id
    LEFT JOIN (
      SELECT r."trainingPlan" AS plan_id, r."createdDate",
             ROW_NUMBER() OVER (PARTITION BY r."trainingPlan" ORDER BY r."createdDate", r.id) AS rn
      FROM "TrainingRecord" r WHERE r."deletedDate" IS NULL
    ) k ON k.plan_id = p.id
    GROUP BY p.id, p.start, p."end", p.quota
  ) e
  WHERE e.start IS DISTINCT FROM e.expected_start OR e."end" IS DISTINCT FROM e.expected_end;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> exp_b THEN RAISE EXCEPTION 'b 不符：預期 %，實際 %', exp_b, n; END IF;

  UPDATE "TrainingPlan" p SET "start" = z.new_start, "end" = z.new_end
  FROM "zz_fix_checkin_quota_202612" z
  WHERE z.kind = 'plan' AND z.id = p.id;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> exp_b THEN RAISE EXCEPTION 'b 更新筆數不符：%', n; END IF;

  -- 驗證：這一批計畫中殘留的異常都必須是 0
  SELECT COUNT(*) INTO n FROM (
    SELECT r."trainingPlan" FROM "TrainingRecord" r
    JOIN fix_plans f ON f.id = r."trainingPlan"
    JOIN "TrainingPlan" p ON p.id = r."trainingPlan"
    WHERE r."deletedDate" IS NULL AND p.quota > 0
    GROUP BY r."trainingPlan", p.quota HAVING COUNT(*) > p.quota
  ) t;
  IF n <> 0 THEN RAISE EXCEPTION '修正後仍有 % 個超額計畫', n; END IF;

  SELECT COUNT(*) INTO n FROM (
    SELECT p.id, p.start, p."end",
           MIN(k."createdDate") FILTER (WHERE k.rn = 1)       AS es,
           MIN(k."createdDate") FILTER (WHERE k.rn = p.quota) AS ee
    FROM "TrainingPlan" p JOIN fix_plans f ON f.id = p.id
    LEFT JOIN (
      SELECT r."trainingPlan" AS plan_id, r."createdDate",
             ROW_NUMBER() OVER (PARTITION BY r."trainingPlan" ORDER BY r."createdDate", r.id) AS rn
      FROM "TrainingRecord" r WHERE r."deletedDate" IS NULL
    ) k ON k.plan_id = p.id
    GROUP BY p.id, p.start, p."end", p.quota
  ) v WHERE v.start IS DISTINCT FROM v.es OR v."end" IS DISTINCT FROM v.ee;
  IF n <> 0 THEN RAISE EXCEPTION '修正後仍有 % 個計畫不符合不變量', n; END IF;

  RAISE NOTICE '完成：a1=%, a2=%, b=%', exp_a1, exp_a2, exp_b;
END $$;

COMMIT;
