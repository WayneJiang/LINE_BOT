# LINE_BOT

LINE Bot 後端，負責教練／學員資料、訓練計畫與簽到紀錄，並產生月報 PDF。部署在 Vercel，正式資料庫為 Neon（PostgreSQL）。
前端管理介面在另一個 repo：[`Managment_Web`](../Managment_Web/README.md)（Vue 3 + Vite）。

## 技術架構

- **後端框架**：NestJS 11（`@nestjs/common`、`@nestjs/core`）
- **資料庫**：PostgreSQL 14+，透過 TypeORM 0.3（`pg` 驅動）存取，schema 只經由 migration 變更（`synchronize: false`）
- **LINE**：`@line/bot-sdk`（Messaging API、webhook 簽章驗證）
- **PDF**：`pdfkit`，字型為 `fonts/NotoSansTC-*.ttf`
- **檔案儲存**：`@vercel/blob`
- **驗證 / 工具**：`class-validator`、`class-transformer`、`dayjs`
- **部署**：Vercel（`vercel.json`；每月 1 日 00:00 由 Vercel Cron 觸發月報產生，以 `CRON_SECRET` 驗證）

## 目錄結構

```
src/
├── config/        # LINE Messaging 環境變數讀取（新舊名稱相容）
├── controllers/   # HTTP 路由（line、data、auth、report、freelance-coach、coach-invite）
├── middleware/    # LINE webhook 簽章驗證
├── auth/          # AuthPolicy 標記、PUBLIC_ROUTES、路由盤點測試
├── guards/        # UserSessionGuard（預設拒絕，APP_GUARD）、AdminGuard（管理員 token）、CronGuard
├── services/      # line.service、line-login.service、data.service、trainee-line-name.service、pdf.service
├── entities/      # TypeORM entity（Coach、Trainee、TrainingPlan、TrainingRecord…）
├── dto/           # 請求資料驗證
├── enums/         # 常數（方案類型等）
├── tools/         # CSV 匯入匯出、上傳 LINE 選單、建立自由教練 RichMenu 等小工具
└── app.module.ts  # 模組、ConfigModule、TypeORM、LINE middleware
database/
├── ormconfig.ts   # TypeORM CLI 用的 DataSource
└── migrations/    # migration 檔
fonts/             # PDF 用的 Noto Sans TC
scripts/           # pull-prod-db.sh、backup-prod-db.sh 等
```

---

## 本機開發

### 架構

| 服務 | 位置 | 說明 |
|---|---|---|
| PostgreSQL 16 | Docker `linebot-dev-db`，`localhost:5432` | 本機資料庫 |
| Adminer | Docker `linebot-dev-adminer`，http://localhost:8080 | 網頁版資料庫管理介面 |
| 後端（本 repo） | http://localhost:8000 | `npm run start:dev` |
| 前端（Managment_Web） | http://localhost:5173 | `npm run dev` |

### 環境設定檔

| 檔案 | 用途 | 進 git？ |
|---|---|---|
| `LINE_BOT/.env` | 正式環境設定（Neon、正式 LINE channel） | 是 |
| `LINE_BOT/.env.local` | 本機設定，**優先於 `.env`** | 否 |
| `Managment_Web/.env` | 前端正式設定 | 否 |
| `Managment_Web/.env.development.local` | 只在 `npm run dev` 時生效，讓前端連本機後端 | 否 |

- 後端：`src/app.module.ts`（ConfigModule）和 `database/ormconfig.ts`（migration 用）都會先讀 `.env.local` 再讀 `.env`。
- `DB_SSL=false` 關閉 SSL（本機 Postgres 沒有 SSL）；沒設定時維持原本的 SSL 行為，Vercel 不受影響。
- 前端刻意用 `.env.development.local` 而不是 `.env.local`：Vite 在 `npm run build` 時也會讀 `.env.local`，會把 `localhost` 寫死進正式打包檔。

`LINE_BOT/.env.local` 內容範例：

```
LOCAL_PORT=8000
DB_SSL=false
DB_HOST=postgres://dev:dev@localhost:5432/linebot_dev
POSTGRES_HOST=localhost
POSTGRES_PORT=5432
POSTGRES_USER=dev
POSTGRES_PASSWORD=dev
POSTGRES_DATABASE=linebot_dev
LINE_MESSAGE_CHANNEL_SECRET=（建議用測試用 Messaging API channel）
LINE_MESSAGE_CHANNEL_ACCESS_TOKEN=（同上）
LINE_LOGIN_CHANNEL_ID=（測試用 LINE Login channel ID）
LINE_LOGIN_SECRET=（同上）
LINE_LOGIN_REDIRECT_URIS=http://localhost:5173/line-callback
NODE_ENV=development
```

`NODE_ENV=development` 只放在本機的 `.env.local`，正式環境不得設定（`development` / `test` 才允許 `localhost` 回呼網址）。

`Managment_Web/.env.development.local`：

```
VITE_API_URL=http://localhost:8000
```

### 第一次建置

需要：Docker Desktop、Node.js。

```bash
cd LINE_BOT
docker compose up -d          # 啟動 Postgres + Adminer
npm run typeorm:run           # 建立資料表（執行所有 migration）
./scripts/pull-prod-db.sh     # （可選）複製正式資料到本機
npm run start:dev             # 後端 http://localhost:8000

cd ../Managment_Web
npm run dev                   # 前端 http://localhost:5173
```

`docker compose up -d` 可以重複執行：已在跑且設定沒變的容器不會重啟，只會補上新的服務。

### 本機時區（`TZ=UTC`）

- `npm run start:dev` / `start:debug` 已內建 `TZ=UTC`；jest 透過 `globalSetup` 固定為 UTC，不需另外設定。
- `src/tools/` 中會寫入時間的腳本（例如 `importCsvToTable.ts`）要手動加上 `TZ=UTC`，例如 `TZ=UTC npx ts-node src/tools/importCsvToTable.ts`。
- `TZ=` 前綴只適用於 macOS / Linux。Windows 不支援此寫法，需另外評估 `cross-env`（目前尚未加入相依）。
- 以台北時區建立的舊本機資料，時間會偏移 8 小時，可用 `./scripts/pull-prod-db.sh` 重新覆蓋。
- 正式環境（Vercel）**不得**設定 `TZ`。啟動時若時區不是 UTC，log 會出現 warning。

### 從正式環境同步資料

```bash
./scripts/pull-prod-db.sh
```

1. 讀 `.env` 的 `DB_HOST`，用臨時的 `postgres:17` 容器跑 `pg_dump`（只匯出資料、排除 `migrations` 表）。**對正式資料庫唯讀**。
2. 自動把 Neon 的 `-pooler` 端點換成直連端點（pg_dump 不適合走 pooler）。
3. 清空本機所有資料表（保留 `migrations`）後匯入，最後列出各表筆數。
4. 可重複執行，本機資料改壞了就再跑一次。

匯出檔存在 `.tmp/prod-data.sql`（已 gitignore），**內含學員個資，勿分享**。

若出現 `server version mismatch`（Neon 版本比 17 新）：

```bash
PG_IMAGE=postgres:18 ./scripts/pull-prod-db.sh
```

### 備份正式資料庫到本機 Docker

```bash
./scripts/backup-prod-db.sh
```

1. 讀 `.env` 的 `DB_HOST`（改走直連端點），在新的 Postgres 容器裡用 `pg_dump` 完整複製正式資料庫（結構、`migrations` 表與全部資料）。**對正式資料庫唯讀**。
2. 每次執行都會建立一組新的容器與 volume，名稱為 `linebot-prod-backup-<時間戳記>`；不開放任何 port，完成後容器會停止。不會動到 `linebot-dev-db`。
3. 最後比對正式庫與備份庫各資料表的筆數；備份期間如果有新的寫入，筆數可能不同，請在離峰時重跑。失敗時會自動移除這次建立的容器與 volume。

```bash
docker ps -a --filter name=linebot-prod-backup-                     # 列出備份
docker start <名稱> && docker exec -it <名稱> psql -U postgres -d prod_backup
docker exec <名稱> pg_dump -U postgres -d prod_backup --format=custom > ~/db-backups/<名稱>.dump
docker rm -f <名稱> && docker volume rm <名稱>                       # 確認期結束後刪除
```

- 正式 DB 版本比 17 新時：`PG_IMAGE=postgres:18 ./scripts/backup-prod-db.sh`。
- 備份只存在這台電腦的 Docker 裡，**內含學員個資**；Docker Desktop 的 Clean / Purge data 或 `docker system prune --volumes` 會把它刪掉。重要操作前請另外在 Neon 建立 branch。
- 需要還原時，先匯出成檔案還原到新的 Neon branch 確認，不要直接覆蓋正式資料庫（會遺失備份之後的寫入）。

### 查看 / 操作資料庫

連線資訊：

| 欄位 | 值 |
|---|---|
| Host | `localhost`（Adminer 裡填 `db`） |
| Port | `5432` |
| User / Password | `dev` / `dev` |
| Database | `linebot_dev` |
| SSL | 關閉 |

連線字串：`postgres://dev:dev@localhost:5432/linebot_dev`

**網頁：Adminer** — http://localhost:8080，系統選 **PostgreSQL**（預設是 MySQL），伺服器 `db`。按「儲存」會直接寫入，沒有二次確認。

**桌面 App**：TablePlus（`brew install --cask tableplus`，改完按 ⌘S 才寫入）、Postico 2、DBeaver Community。
**VS Code**：Database Client 或 SQLTools + PostgreSQL driver。

原則：

- 本機資料隨便改，壞了重跑 `pull-prod-db.sh`。
- **資料表結構不要在 GUI 手動改**：改 entity → `npm run typeorm:generate --name=XXX` → `npm run typeorm:run`。
- 若在同一個工具也連正式 DB（Neon），把該連線標成紅色 / Production，並設成唯讀（TablePlus：Safe mode = Read-only；DBeaver：Read-only connection）。

### LINE 相關

- **Webhook（`POST /webhook`）**：LINE 連不到 localhost，用 `ngrok http 8000`，把 `https://xxxx.ngrok-free.app/webhook` 填到測試 Messaging channel 的 Webhook URL。
  - 本機驗證：執行 `npm run start:dev` 啟動後端，在 LINE Developers 按 **Verify**，結果應為 Success。
  - Verify 失敗時，先確認 `.env.local` 的 `LINE_MESSAGE_CHANNEL_SECRET`（或舊名稱 `CHANNEL_SECRET`）與該 channel 的 secret 一致。
- **LINE Login**：前端 redirect URI 是 `${window.location.origin}/line-callback`，需在 LINE Login channel 的 Callback URL 與 `.env.local` 的 `LINE_LOGIN_REDIRECT_URIS` 同時加上 `http://localhost:5173/line-callback`。
- 建議另開**測試用**的 Messaging API channel 與 LINE Login channel，避免改 webhook 時影響正式 Bot。

---

## 環境變數

只列名稱與用途，實際值請放在 `.env` / `.env.local`，**不要提交到 git**。

| 變數 | 用途 |
|---|---|
| `LOCAL_PORT` | 本機啟動的 port（`src/main.ts`，預設 3000） |
| `POSTGRES_HOST` / `POSTGRES_PORT` / `POSTGRES_USER` / `POSTGRES_PASSWORD` / `POSTGRES_DATABASE` | TypeORM 連線設定（`src/app.module.ts`） |
| `DB_HOST` | migration CLI 用的連線字串（`database/ormconfig.ts`） |
| `DB_SSL` | 設為 `false` 關閉 SSL（本機用） |
| `NODE_ENV` | 本機設為 `development`（或 `test`）才允許 `http://localhost` 作為 LINE Login 回呼網址；正式環境不得設定 |
| `LINE_MESSAGE_CHANNEL_SECRET` | Messaging API channel secret，webhook 簽章驗證（`src/middleware/line-signature.middleware.ts`）。未設定時退回 `CHANNEL_SECRET` |
| `LINE_MESSAGE_CHANNEL_ACCESS_TOKEN` | Messaging API 呼叫用 token（`line.service.ts`、`src/tools/upload_menu.ts`）。未設定時退回 `CHANNEL_ACCESS_TOKEN` |
| `CHANNEL_SECRET` / `CHANNEL_ACCESS_TOKEN` | 舊名稱，僅作為相容用的備用，新名稱存在時不會使用 |
| `LINE_LOGIN_CHANNEL_ID` | LINE Login channel ID，`POST /auth/line-login` 向 LINE 驗證時使用 |
| `LINE_LOGIN_SECRET` | LINE Login channel secret，只存在後端；不會退回 Messaging 的 secret |
| `LINE_LOGIN_REDIRECT_URIS` | LINE Login 回呼網址白名單，以逗號分隔，完全比對。每筆必須是 `https://`（本機 `development` / `test` 可用 `http://localhost`） |
| `MONTHLY_SUMMARY_TARGET_SOCIAL_ID` | 月度 cron 產生報表後，接收 LINE 通知的帳號（`data.controller.ts`） |
| `BLOB_READ_WRITE_TOKEN` | Vercel Blob 存取 token，月報 PDF 上傳時使用（`@vercel/blob` 預設讀取） |
| `ADMIN_TOKEN_SECRET` | 管理員 token（HMAC-SHA256）的簽章金鑰，**至少 32 bytes**，前後不得有空白。Production、Preview、本機各自使用不同的值。不合格時啟動會記 warning，管理 API 回 500（`admin-token.service.ts`） |
| `CRON_SECRET` | Vercel Cron 呼叫 `GET /cron/monthlySummary` 的 Bearer 金鑰，**至少 16 bytes**，前後不得有空白。未設定或不合格時回 500（`guards/cron.guard.ts`） |
| `USER_SESSION_SECRET` | user session（HMAC-SHA256）的簽章金鑰，**至少 32 bytes**，前後不得有空白，**不得與** `ADMIN_TOKEN_SECRET`、`CRON_SECRET`、`LINE_LOGIN_SECRET`、Messaging channel secret（`LINE_MESSAGE_CHANNEL_SECRET` 或舊名 `CHANNEL_SECRET`）相同。不合格或與其他 secret 相同時啟動會記 warning，需要 user session 的端點（含 `POST /auth/line-login`、`POST /coach/bind`）回 500（fail closed）。各環境使用不同值（`src/services/user-session.service.ts`） |
| `WEB_APP_URL` | 前端網址，必須是 `https://` 的**純 origin**（不含路徑、結尾斜線、query、hash 與帳密）。不合格或未設定時啟動記 warning，並退回程式內建的正式網址；LINE 訊息中的連結以此產生（`src/config/web-app-url.config.ts`） |
| `CORS_ALLOWED_ORIGINS` | 允許的前端來源，以逗號分隔，完全比對。每筆必須是純 origin（`https://網域`，不含路徑或結尾斜線），不合格的項目會被丟棄並記 warning。非 `production` 時另外允許本機 `http://localhost:5173`。正式環境只填前端網域（`src/main.ts`） |
| `LINE_FREELANCE_RICH_MENU_ID` | 自由教練 RichMenu 的 ID，格式為 `richmenu-` 加上 32 位小寫十六進位字元，以 Messaging API 手動建立 RichMenu 後取得（見「RichMenu 建立」）。不符合時啟動記 warning（`freelance-rich-menu.service.ts`） |

---

## 常用指令

| 指令 | 說明 |
|---|---|
| `npm run start:dev` | 開發模式（watch，已內建 `TZ=UTC`） |
| `npm run start:debug` | 除錯模式（watch，已內建 `TZ=UTC`） |
| `npm run start:prod` | 執行編譯後的 `dist/main` |
| `npm run build` | `nest build` |
| `npm run format` | Prettier 格式化 `src/`、`test/` |
| `npm run lint` | ESLint，會以 `--fix` 自動修改 `src/`、`apps/`、`libs/`、`test/` |
| `npm test` / `npm run test:watch` / `npm run test:cov` | Jest 單元測試 |
| `npm test -- src/middleware src/config src/services/line-login.service.spec.ts src/dto src/controllers/auth.controller.spec.ts` | 只跑 LINE 相關的單元測試（`npm test` 即 `jest`，後面的路徑直接傳給 Jest） |
| `npm run test:e2e` | Jest e2e 測試 |
| `npm run typeorm:show` | 列出 migration 執行狀態 |
| `npm run typeorm:generate --name=XXX` | 依 entity 差異產生新 migration（`database/migrations/XXX-*.ts`） |
| `npm run typeorm:run` | 執行待跑的 migration |
| `npm run typeorm:revert` | 回復最後一支 migration |

> `npm start` 指向 `src/index.ts`，目前專案中沒有此檔案，請改用 `npm run start:dev` 或 `npm run start:prod`。

---

## 主要功能

- **教練 / 學員管理**：教練與學員資料，以 LINE `socialId` 綁定身分。
- **訓練計畫**：方案類型、額度、訓練時段，並記錄開始／結束時間。
- **簽到紀錄**：學員簽到會扣除計畫額度；額度用完後不可再簽到，詳見下方「[簽到額度規則](#簽到額度規則)」。
- **LINE 訓練簽到**：回覆最多 **5 則** carousel，每則最多 **12 張**、不超過 **50KB**。放不下時最後加一張純文字提示卡「還有（至少）N 個訓練計畫未顯示，請洽教練協助簽到」。今日已結束的團體課排在後面；兩類計畫各最多查 **62 筆**。
- **開課課程**：團體課程排程（`OpeningCourse`）。
- **月報 PDF**：個人計畫簽到統計與團體課程簽到統計。每月 1 日由 Vercel Cron 自動產生並推送（見 `vercel.json`），亦可由 LINE 傳送「產生報表」取得。
- **LINE 指令「產生報表」**：只限**有效的 Founder**（已綁定 `socialId`、未軟刪除），且必須在與官方帳號的**一對一聊天**中使用；其他身分或聊天室會收到提示訊息，不會產生報表。
  - 同一個 instance 內有單飛鎖（不跨 instance）：執行中再傳會回「報表產生中，請稍候」。
  - 產生有 **120 秒**逾時，逾時回「報表產生失敗，請稍後再試」；逾時後背景工作可能仍在執行。
  - 先以 reply 回覆；只有 reply token 被拒（已逾時）時才 push 給 Founder。reply 與 push 之前都會重新確認仍是有效的 Founder。
  - 查詢、產生或組訊息出錯時回固定的失敗訊息；log 只記分類代碼，不含 `userId` 與錯誤內容。
- **Webhook 簽章驗證**：`POST /webhook` 會驗證 LINE 簽章。簽章缺少或不正確時回 401；後端簽章設定缺失時回 500。
- **LINE 登入**：前端把授權碼交給後端 `POST /auth/line-login`，後端換取身分（並本地比對 `nonce`、`aud`、`iss`、`exp`）後簽發 user session（4 小時），回傳 `session`、`me`；Founder 另回傳 `admin`。前端以一次性的隨機 `state` / `nonce` 防止登入 CSRF，並在回呼時驗證。詳見「[身分驗證與授權](#身分驗證與授權)」。
- **自由教練場租**：Founder 管理自由教練並查看場租紀錄；教練以邀請連結綁定後，可在 LINE 預約與簽到場租。詳見下方「[自由教練場租](#自由教練場租)」。

### 簽到額度規則

- **額度用完後擋下**：LINE 簽到與管理端新增、移動紀錄都會被擋下。LINE 回「此訓練計畫的額度已用完，請洽詢教練」；管理端回 400。
- **額度下限**：修改額度時，不可調到比已簽到的有效堂數少（管理端回 400「額度不可少於已簽到的 N 堂」）。計畫已超額時，額度不變就可以編輯其他欄位。
- **額度範圍**：`quota` 為 1～1000 的整數。
- **`start` 與 `end`**：只看有效計畫底下的有效紀錄，依 `createdDate`（同時間以 id）排序，在新增、移動、刪除紀錄或修改額度時重算。
  - `start`：第一筆有效紀錄的 `createdDate`；沒有紀錄時為空。
  - `end`：有效紀錄數達到 `quota` 時，為第 `quota` 筆的 `createdDate`；還沒用完時為空（`quota` ≤ 0 時也為空）。
  - 已軟刪除的計畫不維護這兩個欄位。
- **`/again` 確認的有效條件**：同時符合以下三項才會寫入，否則回「簽到確認已失效」：
  1. 確認卡上的已簽到堂數與目前相同。
  2. 日期是今天（台灣時間）。
  3. 今天已有這個計畫的紀錄。

  舊格式的 `/again` 一律不寫入。
- **鎖與逾時**：簽到與管理端紀錄變更都在交易內先以 `pessimistic_write` 鎖計畫列。取鎖順序為 計畫（id 由小到大）→ 紀錄 → 開課。等待逾時（LINE 1.5 秒、管理端 3 秒）或死結時，LINE 回「系統忙碌，請稍後再試」，管理端回 503。

### 訓練計畫備註（`note`）

- 教練可在 Managment_Web 的計畫編輯表單填寫備註（新增與編輯皆可），**最多 100 字**。
- 允許換行與 Tab 以及 ZWJ（組合 emoji 用），其餘控制字元與隱形字元（零寬字元、BiDi 控制字元、行／段落分隔符號等）會被拒絕（HTTP 400）。字串在 DTO 中會做 NFC 正規化、統一換行並 `trim()`。
- 備註會出現在「個人計畫簽到統計」月報的「備註」欄：
  - 同一列（同學員、同教練、同方案、同額度、同月）多段備註會合併，以「• 」分行，並自動去除重複內容。
  - 單一儲存格最多 **12 行**，超過會截斷並加上「…」。
  - 不會出現在「團體課程簽到統計」月報，也不會出現在學員端畫面。
- 重新產生月報時使用**當下**的備註，不保留歷史版本。
- PDF 字型不含 emoji，emoji 會顯示為空白或方框。

---

## 身分驗證與授權

### 使用者 session

- 身分只來自 LINE Login。`POST /auth/line-login`（AU1）與 `POST /coach/bind`（C4）由後端以授權碼換取 LINE userId，並簽發 user session：`v1.<payload>.<signature>`（HMAC-SHA256，以 `USER_SESSION_SECRET` 簽章），效期 **4 小時**，不提供 refresh，不存資料庫。
- payload 只含 `aud`、`sub`（LINE userId）、`iat`、`exp`；**角色不寫進 token**。每次請求都依 `sub` 即時查 DB 解析角色（`PrincipalService`，單一查詢）。
- `GET /me` 回傳 `{ role, coachId?, traineeId?, coachType?, name? }`。`POST /trainee/me` 讓 `pending` 註冊成學員（取代 D10）。兩者的身分都只取自 token，回應不含 `socialId`。
- 角色：`founder`、`coach`（Partner／Team）、`trainee`、`freelanceCoach`（網頁沒有資料權限）、`pending`（尚未綁定）。
- 同一個 `sub` 命中多筆有效資料（同表或跨表）時**一律拒絕，不自動選擇**：登入回 409（帳號需要管理員確認），已簽發的請求回 401，並記 `principal:conflict`（只含表名與 id）。
- 已停用（只剩軟刪除的 Coach 或 Trainee）：登入回 403，不簽發任何 token。
- **預期邊界（決策 Q20）**：已停用的教練或學員不能登入，也不能自行註冊成學員。但管理員發出的教練或自由教練邀請可以讓已停用者重新綁定，綁定後以新的有效身分登入。
- **AU1 寫入 LINE 顯示名稱（`Trainee.lineDisplayName`）**：學員（`trainee`）登入成功後，後端更新本人有效資料列的 `lineDisplayName`；名稱沒變時不寫入（不更新 `updatedDate`）。交易內 `SET LOCAL statement_timeout = '2s'`、`lock_timeout = '1s'`。寫入失敗或逾時只記錄事件名稱與錯誤碼（`trainee_line_name_update_failed`），**登入照常成功**。名稱清理後為空則保留舊值。

### 預設拒絕與授權政策

- 每個 handler 都必須標記 `@AuthPolicy.*`：`public`、`lineWebhook`、`admin`、`cron`、`user(...roles)`。沒有標記的路由由全域 `UserSessionGuard`（`APP_GUARD`）回 403。
- `PUBLIC_ROUTES`（`src/auth/public-routes.ts`）必須與標記為 `public` 的路由完全相同。路由盤點測試（`src/auth/route-inventory.spec.ts`）會在新增未標記的路由時失敗。

### 授權矩陣

符號：O 允許；S 只限本人；Sc 為教練可見範圍（見下節）；X 拒絕。沒有有效 token 回 401；角色或範圍不符回 403，且一律回相同訊息「無權限存取此資料」（不區分「無權限」與「不存在」）。

| 端點 | 匿名 | pending | trainee | freelanceCoach | coach | founder |
|---|---|---|---|---|---|---|
| `GET /me` | X | O | O | O | O | O |
| `POST /trainee/me` | X | O | 409 | 409 | 409 | 409 |
| D3 教練資料 | X | X | X | X | S | O |
| D4 學員資料 | X | X | S | X | Sc（讀） | O |
| D7 年度統計 | X | X | X | X | S | O |
| D8 學員列表 | X | X | X | X | Sc（後端過濾） | O |
| D9 教練列表 | X | X | X | X | O（精簡欄位） | O |
| D11 更新學員 | X | X | S | X | Sc（寫，見下節） | O |
| D14 簽到紀錄 | X | X | S | X | Sc（讀，查詢層過濾） | O |
| D12–D13、D15–D18、D20、D22（計畫、紀錄、開課寫入） | X | X | X | X | X | O |
| D19 開課列表 | X | X | X | X | O | O |

- 其他路由：公開（`public`）為 D1、AU1、C3、C4、A8、A9；LINE webhook（L1）以簽章檢查；cron（D23）以 `CRON_SECRET`；管理端（D5、D6、D21、D24、D25、R1、C1、C2、A1–A7、A10–A12）以 `AdminGuard`。
- **第 3 階段（已實作，尚未部署）**：資料端點皆為 `user(...)`，沒有或格式錯誤的 `Authorization: Bearer` 一律 401，不再有無 token 的舊行為與 `legacy-request` log。D2（`GET /view/:socialId`）與 D10（`POST /trainee/info/:socialId`）已刪除，請求回 404。

### Sc（教練可見範圍）與寫入規則

- **Sc**：學員有一筆未刪除、非團課的訓練計畫由本人負責；或有一筆未刪除的簽到紀錄依下列歸屬規則屬於本人（即本人授課的團課開課）。
- **紀錄歸屬**：團課計畫掛有未刪除的開課時，歸屬開課教練；否則歸屬計畫教練。計畫已刪除的紀錄不歸屬任何一般教練。
- **讀取**：D8、D14 在查詢層過濾後才分頁，教練只看得到歸屬於自己的紀錄，看不到學員在其他教練名下的私教明細。團課計畫以「外殼」回傳（計畫基本欄位，紀錄只含 `{ id }`，供計算剩餘額度）。
- **寫入（Q1b）**：只有「有本人計畫」的學員可以由該教練寫入（D11）；只因團課進入範圍的學員，該教練只能讀。
- **學員個資（Q21）**：只因團課進入範圍的教練，可以讀取該學員的完整個資（`phone`、`birthday`、`height`、`weight`、`note`），**不能修改**。學員看得到由誰編輯（`editor: { id, name }`，不含 `socialId`）。
- **LINE 名稱與 `canEdit`**：D4、D8 的 `note`、`lineDisplayName` 只給 coach／founder；學員本人的 D4 不含這兩欄。`lineDisplayName` 尚未取得時為 `null`。D4 另對 coach／founder 回傳 `canEdit`，判斷與 D11 相同（`canWriteTrainee`）。
- **寫入規則（trainee-form-redesign）**：D11 學員帶 `note`（含 `null`）→ 403，整筆不寫入；任何角色帶 `lineDisplayName` → 400（只由 AU1 寫入）；註冊（`POST /trainee/me`）帶 `note` 或 `lineDisplayName` → 400，註冊不寫入備註。`traineeId` 不是正整數一律 403。
- **關聯一致性**：D15 的 `trainee` 必須是計畫所屬學員；D16 不得把紀錄改掛到其他學員的計畫；非團課不得帶開課。違反時回 400。

### 輸入與回應

- 所有 ID 與外鍵為 `1`–`2147483647` 的整數；路徑與 query 先檢查格式再轉換。
- 學員 `name`、`phone` 會去除不可見字元與填充字元；`note` 同樣清理但保留換行。只處理字串，其他值交給驗證器。
- 字串欄位上限（`@MaxLength`）：學員姓名與備註、計畫備註、開課名稱 100；開課備註 500；時段起訖 20；教練姓名 50 字（以字元計）。**部署前須以第 0 階段的清查確認不會擋掉現有資料。**
- 驗證失敗回 400，`message` 為中文陣列：每個欄位最多 1 則、總計最多 10 則，不含輸入值。
  - 系統類 DTO（登入、邀請 token、ID 路徑參數等，見 `src/utils/app-validation-pipe.ts` 的 `SYSTEM_DTOS`）一律回「請求參數無效」。
  - 頂層為陣列、`null` 或原始型別的 body 回 400。
  - JSON body 上限 **100kb**，超過回 413。
  - JSON 格式錯誤回 400，訊息固定為 `Bad Request`，不回傳解析錯誤的原文（原文會帶出請求內容片段）。
  - `trainingTimeSlot` 最多 **50 筆**。PrivateTraining、SemiPrivate、GroupFitness 至少 1 筆；其他計畫類型只要有帶，就一律驗證。
- 回應採欄位白名單，不含 `socialId`、`inviteToken`（建立邀請的 C2、A2、A5 只在建立時回傳一次）。

### 安全標頭與錯誤

- 全域 middleware 對所有回應（含 Guard 拒絕與 `@Res()` 端點）設定 `Cache-Control: no-store, private`、`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`。
- 全域 exception filter：`HttpException` 維持 Nest 預設格式；其他錯誤只回 `500 Internal server error`，log 只記錯誤類別與 DB 錯誤代碼，不含參數與 `socialId`。
- log 不得出現 `socialId`、token、`code`、`nonce`、`inviteToken` 或 LINE profile。

## 管理員驗證與 API

### 管理員 token

- Founder 以 LINE 登入（`POST /auth/line-login`）時，回應會附上 `admin: { token, expiresAt, coachId, name }`。只有**有效（未軟刪除）的 Founder** 會取得；其他身分不會有此欄位。
- `token` 為 HMAC-SHA256 簽章的 bearer token（格式 `v1.<payload>.<signature>`），**效期 4 小時**，以 `ADMIN_TOKEN_SECRET` 簽章，不存資料庫。
- 每次請求都會重新查詢教練：若已不是有效 Founder、已軟刪除，或 `socialId` 被改動，token 即失效（403）。
- 前端把 token 存在 `sessionStorage`，以 `Authorization: Bearer <token>` 送出。log 中不得出現 token。

| Guard | 套用於 | 未通過時 |
|---|---|---|
| `AdminGuard` | 自由教練 A1–A7、A10–A12、教練邀請 C1 / C2、`GET /reports`、`GET /regenerateReport`、`GET /monthlySummary/privateTraining`、`GET /monthlySummary/groupFitness`、`POST /coach`、`PATCH /coach/:id` | 缺少或無效 token → 401；非有效 Founder → 403；`ADMIN_TOKEN_SECRET` 不合格 → 500 |
| `CronGuard` | `GET /cron/monthlySummary` | `Authorization: Bearer <CRON_SECRET>` 不符 → 401；`CRON_SECRET` 不合格 → 500 |

### 端點變更

| 端點 | 說明 |
|---|---|
| `GET /reports`（AdminGuard） | 列出報表 PDF，取代前端的 `api/blobs.js`。`displayName` 會去除隨機後綴 |
| `GET /regenerateReport`、`GET /monthlySummary/privateTraining`、`GET /monthlySummary/groupFitness` | 加上 AdminGuard；錯誤回應改為固定訊息 |
| `GET /monthlySummary`（iframe 頁面） | **已移除** |
| `GET /cron/monthlySummary` | 由 CronGuard 保護 |
| `POST /coach` | AdminGuard；`coachType` 為 `Founder` 回 400（Founder 須先以 Team 建立、本人綁定後再升級） |
| `PATCH /coach/:id` | **改為 AdminGuard**（沒有 token → 401），不再接受 `socialId`；升級為 Founder 需已綁定（否則 409），升級時一併清除邀請。`OptionalAdminGuard` 與舊的「單純綁定」路徑已移除 |
| `POST /auth/line-login` | 回應為 `{ session, me, admin? }`（`admin` 只有 Founder；不含 `displayName`）。學員登入時寫入 `lineDisplayName`，逾時或失敗不影響登入。多筆命中回 409、已停用回 403，兩者都不簽發任何 token。第 3 階段移除 `userId`、`freelanceCoach`（已實作，尚未部署） |
| `GET /me` | 新增，回傳目前身分（見「身分驗證與授權」） |
| `POST /trainee/me` | 新增，取代 D10。只有 `pending` 可以註冊，其他角色回 409；socialId 只取自 token；回傳 `{ me }` |
| `POST /trainee/info/:socialId`、`GET /view/:socialId`（D10、D2） | 第 3 階段已刪除（已實作，尚未部署），請求回 404 |
| `GET /coaches`（D9） | 第 3 階段只回 `{ id, name, coachType, bound }`，不再含 `socialId`（已實作，尚未部署） |
| `POST /trainingPlan`、`PATCH /trainingPlan/:id`、`POST /trainingRecord`、`PATCH /trainingRecord/:id` | 只允許 Founder；`editor` 一律取自登入者，body 帶的 `editor` 會被靜默移除（已實作，尚未部署） |

所有回應皆帶 `Cache-Control: no-store, private`（全域 middleware），且不包含 `socialId` 或 `inviteToken`（欄位內容為邀請 token 的 SHA-256，不存明文）。

### 一般教練邀請綁定 API

一般教練（Team / Partner）的 LINE 綁定改為一次性邀請 token，LINE `userId` 由後端以授權碼交換取得，不再信任前端傳入的 `socialId`。欄位 `Coach.inviteToken` 只存 SHA-256（`select: false`，不出現在 `GET /coaches` 等回應）。

| # | 端點 | Guard | 說明 |
|---|---|---|---|
| C1 | `GET /coaches/invites` | Admin | `[{ id, inviteActive }]`（DB 層投影，不取回 hash） |
| C2 | `POST /coach/:id/invite` | Admin | 產生 / 重新產生邀請，回傳 `{ inviteToken }`（明文只出現一次）；Founder 或已綁定回 409 |
| C3 | `POST /coach/invite/preview` | 公開 | 以邀請 token 取得教練名稱；失效回 410 |
| C4 | `POST /coach/bind` | 公開 | `{ code, redirectUri, nonce, inviteToken }`；先預檢（失效回 410，不呼叫 LINE），再於交易內取 socialId 鎖、檢查 Coach / Trainee / 自由教練互斥（409）後綁定，回傳 `{ coachId, name }`，身分解析為單一教練時另回 `session` 與 `me`（否則省略，前端顯示「綁定完成，請重新登入」） |

- 沒有「解除綁定」API。綁錯或教練換 LINE 帳號時，以 SQL 處理後再重新產生邀請：`UPDATE "Coach" SET "socialId" = '', "inviteToken" = NULL WHERE id = ...`。
- 邀請沒有期限、只能使用一次；懷疑外流時使用「重新產生邀請」（C2），舊連結會立即失效。連結為 `<前端網域>/bind#token=<token>`。
- 同一個 LINE 帳號最多是一位有效教練（`UQ_Coach_socialId_active`）。Coach 綁定、自由教練綁定、學員註冊共用 advisory lock namespace `7302`（以 socialId 為 key）。
- `Coach.socialId` 的 DEFAULT 改為 `''`（未綁定）。`exportTablesToCsv` 匯出時排除 `inviteToken`。
- Migration `1795700000000-AddInviteTokenToCoach`：新增 `inviteToken`、兩個唯一索引、改 DEFAULT。**上線前**需先確認沒有重複的有效 `socialId`：

  ```sql
  SELECT "socialId", count(*) FROM "Coach"
   WHERE "socialId" <> '' AND "deletedDate" IS NULL
   GROUP BY "socialId" HAVING count(*) > 1;
  ```

- 後端部署後，舊的 `/bind?coachId=` 流程（`PATCH /coach/:id` 不帶 token）立即回 401。請建議 Vercel Firewall 對 `POST /coach/bind`（每 IP 每分鐘 5 次）與 `POST /coach/invite/preview`（每 IP 每分鐘 10 次）設定速率限制。部署後請逐一向本人確認既有的教練綁定，無法確認者以 SQL 解除（`UPDATE "Coach" SET "socialId" = '', "inviteToken" = NULL WHERE id = ...`）後重新邀請。

### 自由教練 API

| # | 端點 | 驗證 | 說明 |
|---|---|---|---|
| A1 | `GET /freelanceCoaches` | Admin | 列出自由教練 |
| A2 | `POST /freelanceCoach` | Admin | 新增，回傳 `{ coach, inviteToken }`（明文只出現一次） |
| A3 | `PATCH /freelanceCoach/:id` | Admin | 編輯 `name`、`note` |
| A4 | `DELETE /freelanceCoach/:id` | Admin | 軟刪除，並取消未簽到的預約（回傳 `cancelledReservations`、`richMenuUnlinked`）；軟刪除的同一個 UPDATE 就把 `socialId` 清成 NULL（舊值取回後在 commit 之後 unlink 一次） |
| A5 | `POST /freelanceCoach/:id/invite` | Admin | 重新產生邀請，舊連結立即失效；已綁定時回 409 |
| A6 | `POST /freelanceCoach/:id/richMenu` | Admin | 重新連結 RichMenu，回傳 `{ linked: boolean }`；尚未綁定或身分衝突時回 409（管理頁已不提供此按鈕，API 保留） |
| A7 | `GET /freelanceCoach/:id/rentals?month=YYYY-MM` | Admin | 當月場租統計與明細（不再含 `walkIn` 統計與 `source` 欄位） |
| A8 | `POST /freelanceCoach/invite/preview` | 公開 | 以邀請 token 取得教練名稱；失效回 410 |
| A9 | `POST /freelanceCoach/bind` | 公開 | 以 LINE 授權碼與邀請 token 完成綁定；Coach / Trainee / 其他自由教練回 409，邀請失效回 410 |
| A10 | `GET /freelanceRentals?month=YYYY-MM[&after=<游標>]` | Admin | 每月預約總覽：第一頁含整月統計（`stats`，與明細同一個唯讀快照）與明細；明細以 keyset 分頁（每頁 2000 筆，`nextCursor`），前端自動載完。不含已取消的預約。不再含 `walkIn` 統計與 `source` 欄位 |
| A11 | `POST /freelanceRental` | Admin | Founder 代教練新增**一筆** 1 小時的預約，body `{ coachId, startAt, endAt?, confirmStarted? }`（台北牆上時間 `YYYY-MM-DDTHH:mm`）。`endAt` 選填，有傳則須等於 `startAt + 60 分`（格式錯誤 400 `INVALID_FORMAT`，時長不符 400 `DURATION_FIXED`）。`startAt` 已開始（`<=` 現在）時須帶 `confirmStarted: true`，否則回 **428** `STARTED_CONFIRM_REQUIRED`（不建立，body 含 `checkInDeadline`）。規則與 LINE 預約相同（含 30 天上限），教練須已綁定且無身分衝突（否則 409）；回傳 `{ rental, checkInDeadline }`（建立時已在簽到時間窗內才有值，否則 `null`），**不推播通知教練**。稽核 log（`action=create`）含 `started`、`createdAt`、`checkInDeadline` |
| A12 | `DELETE /freelanceRental/:id` | Admin | Founder 取消（軟刪除）尚未開始的已預約紀錄，回傳 `{ deleted, id }`；已取消 / 已簽到 / 已開始 / 未到回 409；**不推播通知教練** |

> A11 / A12 與教練自己的操作使用同一把教練鎖；DB 沒有欄位區分「Founder 代建」，只有 log 的 `freelance-rental:audit` 行（`action`、`actor`、`adminCoachId`、`coachId`、`rentalId`、`range`）可供查閱，Vercel runtime log 保存期間很短。

## 自由教練場租

### 流程

1. Founder 在 Managment_Web 的 `/freelance-coach` 新增自由教練，取得邀請連結 `<前端網域>/freelance/bind#token=<token>`。
   - 邀請**沒有期限、只能使用一次**，只在後端保存雜湊。建議只以私訊傳送；懷疑外流時使用「重新產生邀請」（C2 / A5），舊連結會立即失效。
   - `#token=` 位於 fragment，不會送到伺服器，頁面讀取後會立即清除網址。
2. 教練開啟連結，以 LINE 登入綁定（A9）。後端寫入 `socialId`，並把 LINE 顯示名稱寫入 `note`（格式 `Line 顯示名稱：<名稱>`，會覆蓋原有內容）。
3. 綁定後，後端以 Messaging API 把使用者連結到自由教練 RichMenu（兩個按鈕：預約場租、場租簽到）。選單為無狀態處理，不記錄連結結果：綁定成功後 link 一次（失敗只記 log）；follow 事件對有效自由教練一律 link（冪等）；postback 不補 link。刪除自由教練時，軟刪除的同時清除 `socialId`，commit 之後 unlink 一次（階段二只 unlink 與記 log，不寫 DB）；若 unlink 失敗，只有對方之後按下場租選單（非自由教練、也不是 Coach / Trainee 送出 `fcr:*` postback）時才會補 unlink 一次。Coach / Trainee 一律不 unlink。
4. **預約**：台北時間 **06:00–22:00** 營業。每筆固定 **1 小時**，開始時間為 `:00` / `:30`，最晚 **21:00** 開始；不選結束時間，需要多個小時時請連續預約（每筆各自簽到）。可預約到開始後 **15 分鐘**內的當下時段；已開始的時段預約後**無法取消**，LINE 端會先顯示含「無法取消」警告的確認卡片。同一教練的有效時段不可重疊，不同教練之間不檢查。
5. **簽到**：開始前 15 分鐘起可簽到。簽到截止為開始後 **15 分鐘**；在簽到時間內建立的預約，截止為建立後 **5 分鐘**，取較晚者（最多開始後 20 分鐘）。超過截止仍未簽到的預約，查詢時顯示為「未到」（不使用排程）。簽到完成時會提示今天下一筆預約的簽到時間。
6. **沒有預約就到場**：「場租簽到」找不到可簽到的預約時，只回覆「目前沒有可簽到的預約」與「預約場租」按鈕，不會自動建立紀錄。預約當下時段後，系統會詢問「是否現在簽到」。已無臨時簽到（WalkIn）與來源標記。
7. **月報**：產生「自由教練場租統計」PDF，與既有兩份月報分開。只計算已簽到的場租，另列未到；月份以開始時間（台北時間）歸屬。
8. LINE 文字指令：「預約場租」、「場租簽到」、「我的場租」、「場租」（開啟選單）。學員／管理者選單另有「訓練簽到」、「個人資訊」、「管理頁面」、「產生報表」四個指令，文字與 RichMenu postback（`menu:*`）等效（見「RichMenu 建立」）。
9. **我的預約與取消**：回覆訊息中的「我的預約」按鈕或文字「我的場租」，列出尚未開始的已預約紀錄（每頁 10 筆，可翻頁），每一筆都可以取消（軟刪除，需再按一次確認）。已簽到、已開始的預約不可取消；取消後同一時段可重新預約。教練自行取消不推播。
10. **最遠可預約 30 天**：以台北日期計，開始日期不晚於今天加 30 天（當天 21:00 前開始都可以）；LINE 的開始時間 picker 與 Founder 新增都適用。已存在、超過 30 天的預約不受影響。
11. 已綁定的自由教練無法註冊為學員（`POST /trainee/me` 回 409），首頁登入時會顯示提示。

### RichMenu 建立

三個選單（學員、管理者、自由教練）都需透過 Messaging API 手動建立（**不可**在 LINE Official Account Manager 建立，那裡的選單沒有 API 可用的 `richMenuId`）。測試與正式 channel 各建立一次。

共通規則：

- postback **不設 `displayText` 與 `text`**（否則聊天室會出現使用者送出的文字）。
- 每個 area 的 action 都設 `"inputOption":"closeRichMenu"`，點擊後收起選單。
- 右側 area 的 `x` 為 `1250`（`x + width` 不可超過 2500）。
- `richMenuId` 屬於設定值，請勿貼到外部、不寫進 README 或程式碼；新舊 ID 與盤點清單只放在已 gitignore 的 `.tmp/`，完成後刪除。
- 選單定義的程式版本在 `src/tools/rich-menu-definitions.ts`（測試以它驗證 data 與 bounds）。

#### Token 傳遞方式（所有範例都套用）

```bash
read -rs TOKEN            # 貼上 Messaging API channel access token 後按 Enter，不會回顯
[[ "$TOKEN" =~ ^[A-Za-z0-9+/=._-]+$ ]] || { unset TOKEN; echo "Invalid token format" >&2; }
auth() { printf 'header = "Authorization: Bearer %s"\n' "$TOKEN"; }

# 範例：建立選單（JSON 不含 secret，可放在 .tmp/）
auth | curl -s --config - -X POST https://api.line.me/v2/bot/richmenu \
  -H 'Content-Type: application/json' -d @.tmp/menu-trainee.json

unset TOKEN; unset -f auth
```

- 不使用 `-H "Authorization: Bearer $TOKEN"`（會出現在 process argv）；不在指令中寫 token 字面值（會進 shell history）。
- admin token 同樣以 `read -rs ADMIN_TOKEN` 讀入，並比照加上格式檢查（`[[ "$ADMIN_TOKEN" =~ ^[A-Za-z0-9+/=._-]+$ ]] || { unset ADMIN_TOKEN; echo "Invalid token format" >&2; }`）；從瀏覽器複製後立即 `pbcopy < /dev/null` 清空剪貼簿。

#### 學員選單（`menu:checkin`／`menu:profile`）

```json
{"size":{"width":2500,"height":843},"selected":true,"name":"menu-trainee","chatBarText":"選單",
 "areas":[
  {"bounds":{"x":0,"y":0,"width":1250,"height":843},"action":{"type":"postback","label":"訓練簽到","data":"menu:checkin","inputOption":"closeRichMenu"}},
  {"bounds":{"x":1250,"y":0,"width":1250,"height":843},"action":{"type":"postback","label":"個人資訊","data":"menu:profile","inputOption":"closeRichMenu"}}]}
```

建立並上傳圖片後，`POST /v2/bot/user/all/richmenu/<richMenuId>` 設為預設選單。

#### 管理者選單（`menu:admin`／`menu:report`）

```json
{"size":{"width":2500,"height":843},"selected":true,"name":"menu-admin","chatBarText":"選單",
 "areas":[
  {"bounds":{"x":0,"y":0,"width":1250,"height":843},"action":{"type":"postback","label":"管理頁面","data":"menu:admin","inputOption":"closeRichMenu"}},
  {"bounds":{"x":1250,"y":0,"width":1250,"height":843},"action":{"type":"postback","label":"產生報表","data":"menu:report","inputOption":"closeRichMenu"}}]}
```

以 `POST /v2/bot/user/<userId>/richmenu/<richMenuId>` link 給**有效 Founder**。只有「產生報表」（`menu:report`）在後端以 `source.userId` 查 DB 檢查 Founder 權限；「管理頁面」「個人資訊」只回同一個網頁入口連結，權限由網頁端的登入與 API 授權控管。選單本身不是權限邊界。降級或刪除 Founder 時不會自動 unlink，請手動 `DELETE /v2/bot/user/<userId>/richmenu`。

#### 自由教練選單（`fcr:rsv`／`fcr:ci`）

```json
{"size":{"width":2500,"height":843},"selected":true,"name":"menu-freelance","chatBarText":"選單",
 "areas":[
  {"bounds":{"x":0,"y":0,"width":1250,"height":843},"action":{"type":"postback","label":"預約場租","data":"fcr:rsv","inputOption":"closeRichMenu"}},
  {"bounds":{"x":1250,"y":0,"width":1250,"height":843},"action":{"type":"postback","label":"場租簽到","data":"fcr:ci","inputOption":"closeRichMenu"}}]}
```

把回傳的 `richMenuId` 設定到 `LINE_FREELANCE_RICH_MENU_ID` 並**重新部署**，**不要**設為預設選單。新綁定的自由教練會自動套用；更換選單 ID 時，已綁定者（若有）需逐一呼叫 A6 re-link。

#### 上傳圖片（2500x843，jpg 或 png，不超過 1 MB）

```bash
auth | curl -s --config - -X POST https://api-data.line.me/v2/bot/richmenu/<richMenuId>/content \
  -H 'Content-Type: image/jpeg' -T <圖片路徑>   # Content-Type 依圖檔格式填 image/png 或 image/jpeg
```

使用既有的原始圖片。備案：圖片遺失時，可在舊選單刪除**之前**以 `GET https://api-data.line.me/v2/bot/richmenu/<舊 richMenuId>/content` 下載到 `.tmp/`。

#### postback data 一覽

| 指令 | 文字（仍可使用） | postback data | 所在選單 |
|---|---|---|---|
| 訓練簽到 | `訓練簽到` | `menu:checkin` | 學員（預設） |
| 個人資訊 | `個人資訊` | `menu:profile` | 學員（預設） |
| 管理頁面 | `管理頁面` | `menu:admin` | 管理者 |
| 產生報表 | `產生報表` | `menu:report` | 管理者 |

文字與 postback 走同一個處理流程（載入動畫、權限、回覆內容一致）。只有上表四個指令會顯示載入動畫，非指令文字不會；載入動畫失敗只記 warn log `line:loading failed`，指令照常回覆。`menu:` 開頭但不在表內的 data 會被靜默忽略（只記 warn log `line:menu ignored-unknown`）。

#### 簽到 postback（`src/utils/checkin-postback.ts`）

學員訓練簽到卡片的按鈕 data，由 `parseCheckInPostback` 嚴格解析；段數或格式不符時不回覆，只記固定字串 warn log。群組與聊天室中的 postback 一律忽略。

| 動作 | 格式 | 說明 |
|---|---|---|
| `debut` | `/debut/{planId}/{openingCourseId}` | 簽到列表卡片的按鈕。私教計畫的 `openingCourseId` 為 `0` |
| `otherDay` | `/otherDay/{planId}/{openingCourseId}` | 非今日團課的「確定簽到」按鈕 |
| `again` | `/again/{planId}/{openingCourseId}/{expectedUsed}/{yyyymmdd}` | 重複簽到確認按鈕（新格式）。`expectedUsed` 為產生按鈕當下的已簽到堂數，`yyyymmdd` 為台灣日期 |

- `openingCourseId` 為 `0` 或正整數；只有團課計畫的簽到可以帶開課。`planId` 與 `openingCourseId` 為 1～2147483647 的整數（`0` 只用於 `openingCourseId`）。
- `expectedUsed` 必須是正整數（不接受 `0`）。
- **舊格式相容**：
  - `debut`、`otherDay` 的 3 段式（`/debut/{planId}`）視為 `openingCourseId = 0`。
  - `again` 的舊格式（`/again/{planId}/{openingCourseId}` 或 `/again/{planId}`）一律不寫入：今天已有紀錄時回新格式的確認，否則回「簽到確認已失效」。

#### 切換為 postback 選單的上線順序

1. 部署後端（同時支援文字與 `menu:` postback，舊選單照常運作）。
2. 建立三個新選單並上傳圖片。
3. 更新 `LINE_FREELANCE_RICH_MENU_ID` 並重新部署。
4. 學員選單設為預設；管理者選單只 link 給有效 Founder（盤點所有 Coach，含非 Founder 與軟刪除者，持有舊管理者選單但非有效 Founder 者一律 unlink）；自由教練先查 DB 是否有已綁定者，有才逐一呼叫 A6 re-link，沒有就跳過。
5. 實機驗證：點擊後聊天室無文字、選單收起、回覆正確；手動輸入四個文字指令仍有效。
6. 刪除三個舊選單（先處理指向舊選單的 alias；確認 `LINE_FREELANCE_RICH_MENU_ID` 已換新並部署）。

先在測試 channel 完成整套再對正式 channel 執行；第 5 步失敗就停止，不進入第 6 步。

#### 回滾

先回滾選單，再回滾後端（否則 `menu:*` postback 會落入舊版 `handlePostBack`）。舊選單刪除後只能以下列 message action 範本重建（不含任何 ID），再把學員選單設為預設、管理者選單 link 給有效 Founder。自由教練不需 legacy 範本（`fcr:` data 新舊後端都支援，沿用新版選單即可）。

```json
{"size":{"width":2500,"height":843},"selected":true,"name":"menu-trainee-legacy","chatBarText":"選單",
 "areas":[
  {"bounds":{"x":0,"y":0,"width":1250,"height":843},"action":{"type":"message","text":"訓練簽到"}},
  {"bounds":{"x":1250,"y":0,"width":1250,"height":843},"action":{"type":"message","text":"個人資訊"}}]}
```

```json
{"size":{"width":2500,"height":843},"selected":true,"name":"menu-admin-legacy","chatBarText":"選單",
 "areas":[
  {"bounds":{"x":0,"y":0,"width":1250,"height":843},"action":{"type":"message","text":"管理頁面"}},
  {"bounds":{"x":1250,"y":0,"width":1250,"height":843},"action":{"type":"message","text":"產生報表"}}]}
```

**不要**從 git 歷史還原舊版 `upload_menu.ts` 來執行（舊版有一行會實際執行、針對硬編 userId 的 unlink）。

#### `upload_menu.ts`

`src/tools/upload_menu.ts` 是輔助腳本，讀 repo 根目錄 `.env`，執行前確認 `.env` 指向要操作的 channel。預設只列出 alias；其他操作需取消註解並填入檔案開頭的佔位常數，用完改回註解與佔位字串，實際 ID 不要 commit。

### 上線順序

- **前置**：正式 DB 的 `SHOW TimeZone` 必須為 `UTC`、`GMT` 或 `Etc/UTC`；Vercel 不得設定 `TZ`；log 中不得有時區 warning。
- 第一階段（安全加固，無 migration）：先在 Vercel 設定 `ADMIN_TOKEN_SECRET`、`CRON_SECRET`、`CORS_ALLOWED_ORIGINS`，再部署後端，最後部署前端。
- 第二階段（自由教練場租）：**migration → 後端 → 前端**。
  1. 建議先在測試 DB 執行 `typeorm:run` → `typeorm:revert` → `typeorm:run`，再對正式 DB 執行（步驟見「對正式 DB 執行 Migration」）。
  2. 設定 `LINE_FREELANCE_RICH_MENU_ID` 後部署後端。
  3. 部署前端。
- 移除 `VenueRental.source`（migration `1795800000000-RemoveVenueRentalSource`）的順序與上面不同，見「[部署順序](#部署順序)」。
- 回滾：後端回到第一階段後，場租資料表仍保留但不影響運作。`typeorm:revert` 會刪除所有場租資料，只在確定要移除時使用。已連結的 RichMenu 需要手動解除。

## 資料庫 Migration 與部署

### Migration

`database/migrations/` 的清單（依時間順序，新增或移除時請與目錄內容核對）：

- `1761836394915-GenerateTables.ts`：建立初始資料表與 enum（`OpeningCourse`、`Coach`、`TrainingRecord`、`Trainee`、`TrainingPlan`、`TrainingTimeSlot`）
- `1767580884460-AddOpeningCourseToTrainingRecord.ts`：`TrainingRecord` 新增 `openingCourse`（FK 指向 `OpeningCourse`），並調整 `Trainee.birthday` 的 DEFAULT
- `1768148542300-AddFlexiblePersonalPlanType.ts`：`TrainingPlan_plantype_enum` 新增 `FlexiblePersonal`
- `1785680974622-RefactorPlanTypes.ts`：`PlanType` 一次調整：移除 `Block`、新增 `SemiPrivate`，並將 `Personal`、`FlexiblePersonal`、`Sequential` 重命名為 `PrivateTraining`、`FlexPrivate`、`GroupFitness`（仍有資料使用 `Block` 時會中止）
- `1795499810842-AddNoteToTrainingPlan.ts`：`TrainingPlan` 新增 `note` 欄位（`varchar NOT NULL DEFAULT ''`，既有資料自動為空字串）
- `1795600000000-AddFreelanceCoachAndVenueRental.ts`：新增 `FreelanceCoach`、`VenueRental` 兩張表，以及相關的 enum、索引、CHECK 與 FK。**需要 PostgreSQL 14+**（CHECK 使用 `EXTRACT(EPOCH ...)`）。`down()` 會**永久刪除所有場租資料**，執行前請確認。
- `1795700000000-AddInviteTokenToCoach.ts`：`Coach` 新增 `inviteToken`（SHA-256，nullable）；新增 `UQ_Coach_inviteToken`、`UQ_Coach_socialId_active` 兩個部分唯一索引；`socialId` 的 DEFAULT 改為 `''`，不修改既有資料列。**上線前**需先檢查是否有重複的有效 `socialId`（見上方檢查查詢）。
- `1795800000000-RemoveVenueRentalSource.ts`：移除 `VenueRental.source` 欄位、`VenueRental_source_enum` 型別與 `CHK_VenueRental_walkin_checked`。既有的 WalkIn 紀錄保留為已簽到（`CheckedIn`）；`down()` 無法還原 WalkIn 標記，全部回到 `Reservation`。
- `1795900000000-AddLineDisplayNameToTrainee.ts`：`Trainee` 新增 `lineDisplayName`（`varchar(100)`，可為 NULL、沒有 DEFAULT）。舊資料不搬移，學員下次 LINE 登入才會填入。`down()` 會**永久刪除**已取得的 LINE 名稱（下次登入可重新取得）。
- `1796000000000-AddActiveRecordIndexToTrainingRecord.ts`：`TrainingRecord` 新增部分索引 `IDX_TrainingRecord_plan_active`（`trainingPlan`、`createdDate`、`id`，只含未軟刪除的列），供額度計數使用。不使用 `CONCURRENTLY`，建立索引時會短暫阻擋寫入。`down()` 只會 `DROP INDEX`，不影響資料。

- 不要修改已存在的 migration；新變更請用 `npm run typeorm:generate` 或手寫新檔。
- `down()` 會**永久刪除** `note` 欄位與所有備註資料。

**新增 migration 流程（本機）**

1. 修改 entity（`src/entities/*.entity.ts`）。
2. `npm run typeorm:generate --name=AddXxxToYyy`，產生 `database/migrations/<timestamp>-AddXxxToYyy.ts`。
3. 檢查產生的檔案：只應包含預期的變更，且 `down()` 能正確還原。
4. `npm run typeorm:run`，再以 `npm run start:dev` 測試功能。
5. 測試 `npm run typeorm:revert`，再執行一次 `npm run typeorm:run`，確認可來回執行。
6. migration 與 entity 變更一起 commit。

變更原則：

- **同一版只做加法**：只新增欄位或表格，不直接 drop 或 rename。從 migration 到後端部署之間，舊程式仍在運作，直接刪除或改名會讓舊程式失敗。刪除欄位請放到之後的版本，等程式不再使用該欄位後再做。
- 新增的欄位必須有 `DEFAULT` 或允許 `NULL`，否則對有資料的表格執行 `ADD COLUMN` 會失敗。

### 部署順序

**migration → 後端 → 前端**（一般順序，與 Managment_Web 相同；學員資料改版 `trainee-form-redesign` 為例外，見下）

- 先部署前端、後部署後端：前端送出的 `note` 會被後端 `whitelist` **靜默移除**，請求仍顯示成功，但備註不會儲存。
- migration 未跑就部署後端：讀取計畫的 API、月報、月度 cron 與「產生報表」都會因欄位不存在而失敗。
- **學員資料改版（`trainee-form-redesign`，migration `1795900000000`）**：順序為 **migration → 前端 → 後端**，前後端在同一時段內連續部署。
  - migration 必須先於新後端：新後端以 repository 讀取學員（D4、D8 等）會選取 `lineDisplayName`，欄位不存在時得到 `42703`。
  - 空窗期（新前端＋舊後端）：教練看不到「編輯」，LINE 名稱不顯示或顯示「尚未取得」；學員本人的資料、儲存、註冊與預覽正常；AU1 多出的 `displayName` 會被新前端忽略。
  - 未重新整理的舊分頁（舊前端＋新後端）：學員儲存回 403、註冊回 400，重新整理後恢復；不會寫入錯誤資料。
  - 回滾：先前端、再後端。migration 通常保留（舊後端與可為 NULL 的欄位相容）。
- **移除 `VenueRental.source`（`1795800000000`）**：這是例外，違反上方「同一版只做加法」原則，須依下列順序：
  - 首次上線（`typeorm:show` 顯示 `1795600000000`、`1795700000000`、`1795800000000` 皆待執行）：與自由教練功能一起部署，migration 最先執行，之後部署後端與前端。
  - 分階段（只剩 `1795800000000` 待執行，且舊版後端仍在運行）：先部署後端，確認舊版本不再接流量後盡速部署前端，最後等舊版 serverless 函數執行完畢才執行 migration。舊後端在欄位刪除後會得到 `42703`；新後端與仍有欄位的 DB 相容。
  - 部署前在正式 DB 以 `npm run typeorm:show` 確認待跑的 migration（見下節）。
  - 執行後確認 `"VenueRental"` 已無 `source` 欄位與 `CHK_VenueRental_walkin_checked`。

### 身分驗證改版的部署順序

身分驗證改版（`api-auth-hardening`）不需要 migration，資料表結構不變。

| 階段 | 執行者 | 內容 | 狀態 |
|---|---|---|---|
| 0 | 使用者 | 重新發行 LINE Login channel secret 並更新 Production 的 `LINE_LOGIN_SECRET`（**第 1 階段前的阻斷條件**，見「LINE 登入與 Webhook 部署」第 4 步）；刪除舊的 Vercel 部署（含 Preview）或開啟 Deployment Protection；設定 `USER_SESSION_SECRET`、`WEB_APP_URL`；唯讀資料清查 | — |
| 1 | 後端 | user session、guard、政策標記、`/me`、`POST /trainee/me`、查詢層過濾、欄位白名單、輸入驗證、安全標頭、exception filter、log 清理、AU1／C4 回傳 session、LINE 登入本地比對 | 已實作 |
| 2 | 前端（Managment_Web） | `userSession`、路由守衛、`entry=line`、網址參數剝除、`vercel.json` 安全標頭 | 已實作 |
| 3 | 後端 | 改為 `user(...)`；移除 D2、D10、`optionalUser` 與過渡視圖；D9 不再回傳 `socialId`；LINE 連結改為 `?entry=line` | **已實作，尚未部署**，需第 2 階段前端已上線後才部署 |

- **連續上線**：第 1、2、3 階段應依序連續部署，每階段驗證後再進行下一階段，盡量縮短匿名請求仍可讀寫資料的時間。
- **第 3 階段上線前**：確認第 2 階段前端已上線，並通過 `Managment_Web` 的 `docs/plans/api-auth-hardening.md` 第 10.2 節手動檢查清單。第 1–2 階段的 `legacy-request` log 已隨第 3 階段移除，無法再用來判斷舊前端是否淡出；仍送舊請求的前端在第 3 階段後端上線後會全部 401、登入失敗。
- **LINE 連結**：第 3 階段起 LINE 訊息連結為 `?entry=line`，不含任何身分；第 1–2 階段已送出的舊訊息仍可能含 `?socialId=`，前端會剝除且不作為身分依據。
- **回滾**：第 3 階段出問題，退回第 1 階段後端；第 2 階段出問題，退回前端；第 1 階段出問題，回滾後端。資料不變。
- **第 0 階段資料清查**（唯讀，只看筆數與雜湊，不要把原值貼到終端機或對話）：
  - `socialId` 為空字串或 `NULL` 的筆數（`Coach`、`Trainee`、`FreelanceCoach`）；
  - 帶舊預設 ID 的筆數（以雜湊比對，含軟刪除）；
  - 依 socialId 分組，同表或跨表有多筆有效資料的組數（登入會被拒絕）；
  - 只剩軟刪除資料的組數（登入會被停用）；
  - 各字串欄位的最大長度（作為 `@MaxLength` 的下限參考）。
  - 有異常時先停下，由管理員決定如何處理。

### 簽到額度防護的部署順序

依序進行，每一步確認後再進行下一步：

1. **備份**正式 DB：`./scripts/backup-prod-db.sh`（見「備份正式資料庫到本機 Docker」），並在 Neon 建立 branch。
2. **索引 migration**：依下方「對正式 DB 執行 Migration」的前綴寫法執行 `typeorm:run`，再以 `typeorm:show` 確認 `1796000000000` 為 `[X]`。
3. **部署後端**。
4. **部署前端**（Managment_Web）。
5. **確認正式流量已全部切到新的 deployment**：
   - Vercel Production 頁面確認正式網域已指向新 deployment，且沒有啟用 Instant Rollback。
   - LINE Developers 的 webhook URL 是正式網域，不是某個 deployment 專屬的網址。
   - 必要時停用或刪除舊的 deployment，等待超過函式的 `maxDuration`，讓舊的 in-flight 請求結束。
6. **資料修正（離峰時段）**：
   腳本在 `database/scripts/fix-checkin-quota/`，每個檔案都用 `psql -v ON_ERROR_STOP=1 -f <檔案>` 執行：

   | 檔案 | 用途 |
   |---|---|
   | `01-inventory-summary.sql` | 盤點摘要（唯讀），四個數字填進 `04-fix.sql` 的 `exp_*` |
   | `02-inventory-detail.sql` | 超額計畫明細（唯讀），只有 id、時間與間隔秒數 |
   | `03-inventory-extra.sql` | quota ≤ 0、疑似連點、quota > 1000（唯讀，只供參考） |
   | `04-fix.sql` | 修正（單一交易）：建立備份表 `zz_fix_checkin_quota_202612` → 軟刪除連點重複（a1）與超出額度（a2）→ 重算 `start`／`end` |
   | `05-rollback-precheck.sql` | 回滾前置檢查（唯讀） |
   | `06-rollback.sql` | 還原 `04` 軟刪除的紀錄並重算 `start`／`end` |
   | `07-recompute.sql` | 純重算 `start`／`end`（可重複執行；後端回退後重新上線時使用） |

   步驟：
   - 執行 `01`、`02`，**明細交給使用者確認後才可執行修正**。
   - 執行前緊接著再備份一次（`./scripts/backup-prod-db.sh` 與 Neon branch）。
   - 執行 `04`；腳本會自動比對筆數，不符時整體回滾。
   - 修正後再執行 `01`，四個數字應全為 0。

**資料修正注意事項**

- **備份**：在 `umask 077` 下備份，備份檔 `chmod 600`，放在專案目錄之外（不放在 repo 內，也不同步雲端）。不要把密碼寫在指令中，連線資訊以環境變數或 `~/.pgpass` 提供。確認期結束後刪除備份檔。
- **修正前**：確認盤點明細已取得使用者同意，尤其是會被軟刪除的紀錄。
- **影響**：被軟刪除的紀錄會從簽到紀錄、月報與教練年度統計中消失；已產出的 PDF 不會改變，但重新產出時數字會不同。
- **回滾限制**：
  - 回退到舊版後端後，舊的 `start`／`end` 邏輯會再次寫錯資料，並且額度檢查與併發保護會一起失效。重新上線新版後，需以純重算 SQL 修正 `start`／`end`。
  - 修正後的回滾只能還原被軟刪除的紀錄。把 `start`／`end` 寫回修正前的值，只有在修正後沒有新異動時才可使用，而且寫回的是舊的錯誤值。
  - 備份表在確認期結束後，由人工 `DROP`；在 DROP 之前不要執行 `typeorm:generate`。
- 索引 migration 的 `typeorm:revert` 只會移除索引，一般情況不需要回滾。

### 對正式 DB 執行 Migration

> **警告**：`npm run typeorm:*` 會因 `.env.local` 優先生效而連到**本機** Docker DB。直接執行 `npm run typeorm:show` 看到的 `[X]`，**不代表正式 DB 的狀態**。

- **不要**把正式 DB 連線字串寫進 `.env` 或 `.env.local`。忘記還原時，之後的 dev、test 或 revert 會打到正式庫；密碼也會留在磁碟上，有被 commit 的風險。
- 只改 `.env` 沒有效果，因為 `.env.local` 會優先生效。
- 正式 DB 的指令請用環境變數前綴臨時覆寫；shell 已設定的變數不會被 dotenv 覆蓋。

1. **先備份**：使用 DB 服務商的 snapshot，或 `pg_dump`。
2. **確認待跑的 migration**（連線字串可從 Vercel 的 `DB_HOST` 環境變數或 DB 服務商後台複製）：

   ```bash
   read -s "PROD_DB?Prod DB URL: "; echo
   DB_HOST="$PROD_DB" DB_SSL=true npm run typeorm:show
   ```

   - bash 請改用 `read -s -p "Prod DB URL: " PROD_DB; echo`。
   - `DB_SSL=true` 必要，因為 `.env.local` 通常設為 `DB_SSL=false`。
   - 未勾選的 `[ ]` 應該剛好是這次版本新增的 migration。若有其他未勾選的項目，請先停下來查明原因。
3. **執行 migration**：`DB_HOST="$PROD_DB" DB_SSL=true npm run typeorm:run`
4. **再次確認**：同樣加上前綴執行 `npm run typeorm:show`，確認全部為 `[X]`。
5. **部署**：依「部署順序」先部署後端，再部署前端。
6. **驗證**：

   ```bash
   read -s -p "Founder session token: " TOKEN; echo
   curl -s -o /dev/null -w "%{http_code}\n" -H "Authorization: Bearer $TOKEN" https://line-bot-seven-blue.vercel.app/trainee/info/999999
   unset TOKEN
   ```

   - 第 3 階段起資料端點都需要 user session：以 Founder 登入網頁後，從瀏覽器 sessionStorage 的 user session 取出 `token`。不帶 token 會回 `401`，無法用來判斷欄位檢查。
   - 以 Founder token 應回傳 `200`（Founder 不做所有權檢查，會實際執行查詢）。查詢不存在的 id 仍會經過 TrainingPlan 的 join，因此可觸發欄位檢查，且不會回傳個人資料；若欄位不存在，會變成 `500`。
   - token 只用於這次檢查：不要貼進對話、終端機歷史或 log。
   - 到 Vercel Runtime Logs 確認沒有 `QueryFailedError`。

- 若 `typeorm:show` 全部 `[X]`，但正式環境 log 仍回報欄位不存在：Vercel 的 `DB_HOST` 可能指向另一個 DB，與你輸入的不同，請重新核對。
- 貼出輸出時，務必移除連線字串（含密碼）。
- 對正式 DB 執行 revert 的前綴寫法相同，但請先閱讀「回退（Rollback）」的警告。

### 部署前檢查

1. **Migration 已在正式 DB 完成**：有新 migration 時，先依「對正式 DB 執行 Migration」完成，再部署後端。
2. **教練 `socialId` 檢查**：在正式 DB 以**唯讀**查詢在職教練，確認是否有異常的綁定：

   ```sql
   SELECT id, name, "socialId"
   FROM "Coach"
   WHERE "deletedDate" IS NULL
     AND (
       "socialId" = '<coach.entity.ts 中 socialId 的預設值>'
       OR "socialId" = ''
       OR "socialId" !~ '^U[0-9a-f]{32}$'
     );
   ```

   - 若結果是 `coach.entity.ts` 中的預設值：確認該 LINE 帳號確實應擁有此教練身分，否則先修正 `socialId`。
   - 空值或格式不符的教練：部署後無法使用「產生報表」，需先綁定正確的 LINE ID。
   - 查詢結果含 LINE ID（個人識別資料），只在本機檢視，不要貼到外部服務。
   - `coach.entity.ts` 的 `socialId` default 已由 migration `1795700000000-AddInviteTokenToCoach` 改為 `''`；migration 只改 DEFAULT，**不會**修改任何既有列。
   - **上線前稽核（只讀，不要自動修改資料）**：計算 `socialId` 等於「舊 entity 預設值」的教練數量。舊預設值是當時寫死在 `coach.entity.ts` 的 LINE userId（請從 git 歷史的舊版 entity 取得，不要把它貼進文件或 issue），以佔位文字表示：

     ```sql
     SELECT count(*) AS legacy_default_bound
     FROM "Coach"
     WHERE "deletedDate" IS NULL
       AND "socialId" = '<舊 entity 預設值>';
     ```

     數量不是 0 時，列出對應的教練並**由你向本人確認**這是否為合法綁定；確認不是本人者，部署後以 SQL（`UPDATE "Coach" SET "socialId" = '', "inviteToken" = NULL WHERE id = ...`）解除綁定，再重新發邀請。
3. **通知教練**：
   - 備註會出現在「個人計畫簽到統計」月報，**不會**出現在團體課程月報。
   - 重新產生月報時使用當下的備註。
   - 月報可能被轉傳，請**勿填寫醫療或敏感個人資料**。
   - 「產生報表」只限有效的 Founder（已綁定 `socialId`、未軟刪除），且須在與官方帳號的一對一聊天中使用，Founder 的 LINE 帳號必須已綁定（`Coach.socialId`）。
4. **Messaging secret 一致**：正式環境實際生效的 `LINE_MESSAGE_CHANNEL_SECRET`（或舊名稱 `CHANNEL_SECRET`）必須與 LINE Console 中 Messaging API channel 的 secret **完全一致**。Vercel 有設定時以 Vercel 為準，否則是被追蹤的 `.env` 中的值。不一致時 webhook 會全部被拒絕。
5. **LINE Login 白名單**：`LINE_LOGIN_REDIRECT_URIS` 列出所有正式入口的 `/line-callback` 網址（例如 `https://<正式網域>/line-callback`），且不含 `localhost` 或 `127.0.0.1`。
6. **明確設定 LINE 變數**：Vercel 未設定的變數會退回被追蹤的 `.env`，因此 Production 與 Preview 的 LINE 相關變數都要在 Vercel 明確設定。
7. **`USER_SESSION_SECRET`**：合格（至少 32 bytes、無前後空白）且與其他 secret 不同。啟動 log 出現 `user-session secret` warning 時，登入與需要 session 的端點會回 500。
8. **`WEB_APP_URL`**：必須是 `https://` 純 origin。啟動 log 出現 `WEB_APP_URL` warning 時，LINE 訊息中的連結會退回程式內建的網址，請先修正再部署。
9. **`trainingTimeSlot` 上限（阻斷條件）**：上線 `@ArrayMaxSize(50)` 之前，先在正式 DB 以**唯讀**查詢時段超過 50 筆的訓練計畫數。結果不是 `0` 時，必須先人工整理資料，不可直接上線：

   ```sql
   SELECT count(*) AS plans_over_50 FROM (
     SELECT "trainingPlan" FROM "TrainingTimeSlot"
     WHERE "deletedDate" IS NULL
     GROUP BY "trainingPlan" HAVING count(*) > 50
   ) t;
   ```

10. **「產生報表」的執行時間上限**：確認 Vercel 函式的執行時間上限大於 **120 秒**（對應程式內的逾時）。`vercel.json` 使用舊式 `builds`，無法與 `functions.maxDuration` 並用，因此改在 Vercel 專案設定：已開啟 Fluid compute（2026-12-07），函式預設與上限皆為 300 秒。若關閉 Fluid compute，預設會降為 10～15 秒，報表會在產生途中被中止且沒有任何回覆。

### 回退（Rollback）

- **預設做法**：回退前端與後端，**保留 DB 欄位**。舊版程式會忽略該欄位，備註資料保留。
- 已上傳的月報 PDF 不會因回退而自動更新或移除。
- 快取中的新版前端若送出 `note`，舊後端會丟棄該欄位，請先回退前端並重新整理。
- `npm run typeorm:revert` 會**永久刪除所有備註資料**，只在確定要移除此功能時使用。執行前請先以 JSON 格式備份（`umask 077` 下使用 `psql -At -c "SELECT COALESCE(json_agg(json_build_object('id', id, 'note', note) ORDER BY id), '[]') FROM \"TrainingPlan\" WHERE note <> ''" -o <路徑>`），備份放在專案目錄外且未同步雲端的位置，用完即刪。

### LINE 登入與 Webhook 部署

依下列順序進行（前端與後端的 LINE 變數都必須先完成「部署前檢查」）：

1. **Webhook 簽章驗證**（後端）：部署後**立即**在正式 channel 按 **Verify**，需為 Success，再傳一則測試訊息確認正常回應。失敗時使用 Vercel Instant Rollback。
2. **LINE Login 後端**（`POST /auth/line-login`）：在 Vercel Production 設定 `LINE_LOGIN_CHANNEL_ID`、`LINE_LOGIN_SECRET`、`LINE_LOGIN_REDIRECT_URIS`，部署後以 curl 確認不合法的請求會被拒絕。
3. **Managment_Web 前端**：先從所有 Vercel 環境（Production、Preview、Development）刪除 `VITE_LINE_CHANNEL_SECRET`，再以**不使用 build cache** 的方式部署，並測試登入與教練綁定。
4. **輪替 LINE Login secret**（由使用者手動執行，建議離峰時段）：
   - LINE Developers → LINE Login channel → **Basic settings** → **Channel secret** → **Issue**。
   - 從 Issue 到第 5 步完成之間，LINE 登入會失敗。
   - 在 Vercel 把 Production 的 `LINE_LOGIN_SECRET` 更新為新值，然後重新部署後端（env 變更需要重新部署才會生效）。
   - 完成一次正式環境登入，確認恢復正常。
   - 刪除輪替前建置、含有舊 secret 的前端部署（包含 Preview）。

回滾限制：

- 完成第 3 步之後，前端不得回退到仍含 `VITE_LINE_CHANNEL_SECRET` 的版本。
- 後端可回退到第 1 步之後的任一版本，不得回退到 webhook 簽章驗證修正之前的版本。
- Vercel Preview 無法使用 LINE 登入，因為 Preview 網址不在 `LINE_LOGIN_REDIRECT_URIS` 中。

## 相關專案

- 前端管理介面：[`Managment_Web`](../Managment_Web/README.md)
