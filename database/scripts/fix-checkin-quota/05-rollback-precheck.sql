-- 簽到額度防護：一次性資料修正（只在正式環境部署完成、確認舊版沒有流量之後，於離峰時段手動執行一次）
-- 執行方式：psql -v ON_ERROR_STOP=1 -f <檔案>（連線資訊用 PG* 環境變數或 ~/.pgpass，不要寫在指令裡）
-- 順序：01 → 02 → 03（盤點，唯讀）→ 確認明細 → 備份 → 04（修正）→ 01 再盤點應全為 0
-- 回滾：05（前置檢查）→ 06（還原軟刪除並重算）；07 為純重算（後端回滾後重新上線時使用）
-- 05：回滾前置檢查（唯讀）。三個數字都是 0，06 裡的 2b 才可以使用

BEGIN READ ONLY;
SET LOCAL statement_timeout = '30s';
SELECT
  (SELECT COUNT(*) FROM "zz_fix_checkin_quota_202612" z
     JOIN "TrainingPlan" p ON p.id = z.id
   WHERE z.kind = 'plan'
     AND (p.start IS DISTINCT FROM z.new_start OR p."end" IS DISTINCT FROM z.new_end
          OR p."updatedDate" > z.fixed_at))                                       AS plans_changed,
  (SELECT COUNT(*) FROM "zz_fix_checkin_quota_202612" z
     JOIN "TrainingRecord" r ON r.id = z.id
   WHERE z.kind = 'record' AND r."deletedDate" IS DISTINCT FROM z.new_deleted)    AS records_changed,
  (SELECT COUNT(*) FROM "TrainingRecord" r
   WHERE r."trainingPlan" IN (SELECT plan_id FROM "zz_fix_checkin_quota_202612")
     AND r."updatedDate" > (SELECT MIN(fixed_at) FROM "zz_fix_checkin_quota_202612")) AS records_touched_after;
ROLLBACK;
