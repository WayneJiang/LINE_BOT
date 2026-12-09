#!/usr/bin/env bash
# 把正式資料庫（.env 的 DB_HOST）完整備份到本機 Docker：結構、migrations 表與全部資料。
# 每次執行都會建立一組新的容器與 volume（名稱相同，帶時間戳記），不會動到 linebot-dev-db。
# 對正式資料庫只做讀取（pg_dump），不會修改它。
#
# 用法：./scripts/backup-prod-db.sh
#       PG_IMAGE=postgres:18 ./scripts/backup-prod-db.sh   # 正式 DB 版本比 17 新時
#
# 之後：
#   列出備份    docker ps -a --filter name=linebot-prod-backup-
#   查詢        docker start <名稱> && docker exec -it <名稱> psql -U postgres -d prod_backup
#   匯出成檔案  docker exec <名稱> pg_dump -U postgres -d prod_backup --format=custom > ~/db-backups/<名稱>.dump
#   刪除        docker rm -f <名稱> && docker volume rm <名稱>
#
# 注意：備份只存在這台電腦的 Docker 裡（內含學員個資）。Docker Desktop 的 Clean / Purge data
# 或 docker system prune --volumes 會把它刪掉；重要操作前請另外在 Neon 建立 branch。
set -euo pipefail
cd "$(dirname "$0")/.."

PG_IMAGE=${PG_IMAGE:-postgres:17}   # 版本需 >= 正式 DB 版本
NAME=linebot-prod-backup-$(date +%Y%m%d%H%M%S)
DB=prod_backup

# postgres:18 起資料目錄改為 /var/lib/postgresql/<major>/docker，volume 要掛在上一層
MAJOR=$(echo "${PG_IMAGE##*:}" | grep -oE '^[0-9]+' || true)
if [ -n "$MAJOR" ] && [ "$MAJOR" -ge 18 ]; then
  DATA_DIR=/var/lib/postgresql
else
  DATA_DIR=/var/lib/postgresql/data
fi

PROD_URL=$(grep -E '^DB_HOST=' .env | head -1 | cut -d= -f2- | sed -e "s/^['\"]//" -e "s/['\"]$//")
[ -n "$PROD_URL" ] || { echo "❌ .env 裡找不到 DB_HOST"; exit 1; }
# Neon 建議 pg_dump 走直連端點，不要走 pooler
PROD_URL=${PROD_URL/-pooler./.}
# 只透過環境變數傳給容器（docker -e 只寫變數名稱），連線字串不會出現在指令列
export PROD_URL

# 失敗時移除這次建立的容器與 volume，避免留下不完整的備份
done_ok=0
cleanup() {
  if [ "$done_ok" -ne 1 ]; then
    echo "🧹 失敗，移除這次建立的 ${NAME}..."
    docker rm -f "$NAME" >/dev/null 2>&1 || true
    docker volume rm "$NAME" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

echo "🐘 建立備份用的 Postgres（${PG_IMAGE}，不開放 port）：${NAME}"
docker run -d --name "$NAME" -v "$NAME:$DATA_DIR" \
  -e POSTGRES_PASSWORD="$(openssl rand -hex 16)" -e POSTGRES_DB="$DB" \
  "$PG_IMAGE" >/dev/null
# 官方映像初始化時會先啟動一次暫時的伺服器再重啟，連續兩次就緒才算完成
ready=0
for _ in $(seq 1 60); do
  if docker exec "$NAME" pg_isready -U postgres -d "$DB" >/dev/null 2>&1; then
    ready=$((ready + 1))
    [ "$ready" -ge 2 ] && break
  else
    ready=0
  fi
  sleep 1
done
[ "$ready" -ge 2 ] || { echo "❌ 備份用的 Postgres 沒有啟動"; exit 1; }

echo "⬇️  從正式資料庫匯出並匯入備份庫（唯讀）..."
# Neon 專屬的角色、extension 可能產生錯誤訊息，不影響資料；完整性以下面的筆數比對為準
docker exec -e PROD_URL "$NAME" bash -c \
  "set -o pipefail; pg_dump \"\$PROD_URL\" --no-owner --no-privileges | psql -q -U postgres -d $DB >/dev/null"

COUNT_SQL="SELECT table_name, (xpath('/row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM %I', table_name), false, true, '')))[1]::text::int FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1"
export COUNT_SQL

echo "🔍 比對各資料表筆數..."
prod_counts=$(docker exec -e PROD_URL -e COUNT_SQL "$NAME" bash -c 'psql "$PROD_URL" -At -F " " -c "$COUNT_SQL"')
backup_counts=$(docker exec -e COUNT_SQL "$NAME" bash -c "psql -U postgres -d $DB -At -F ' ' -c \"\$COUNT_SQL\"")
unset PROD_URL COUNT_SQL
[ -n "$prod_counts" ] && [ -n "$backup_counts" ] || { echo "❌ 無法取得筆數"; exit 1; }

docker stop "$NAME" >/dev/null
done_ok=1

if [ "$prod_counts" != "$backup_counts" ]; then
  echo "⚠️  筆數不同（備份期間可能有新的寫入）。備份已保留為 ${NAME}，請確認或在離峰時重跑："
  diff <(echo "$prod_counts") <(echo "$backup_counts") || true
  exit 1
fi

echo "✅ 完成，備份容器與 volume：${NAME}（已停止）"
echo "$backup_counts" | awk '{ printf "   %-18s %s\n", $1, $2 }'
