# 部署規則（Lightsail + Cloudflare）

> 用途：修改 `deploy/`、Dockerfile、CI workflow、正式環境 env 或 Cookie / CORS 部署設定前閱讀。
>
> 部署拓樸、元件對照、VM 與 Pages 設定步驟、GitHub Actions 一次性設定、備份還原與 Postgres 18 volume 等注意事項都在 [README](../../README.md) 的部署章節，本檔只記錄**改動時要守的規則**，不重複。
>
> 相關：[security.md](./security.md)（Cookie 策略）、[architecture.md](./architecture.md)

## 規則

- 對外流量只經 Cloudflare Tunnel；`deploy/compose.yml` **不得**新增 `ports:`。
- `deploy.yml` 的 `build` 必須 `needs: check`；`check` 呼叫 `server-check.yml`（後端型別檢查、lint、格式、測試，PR 時也跑），要加檢查就加在那裡，勿在 `deploy.yml` 另寫一份。`check` 紅燈時修原因，勿移除步驟或加 `continue-on-error`。前端由 Cloudflare Pages 部署，不經這道關卡；`pages.yml` 只等 Pages 的 check run、不佈署，也不要讓它與後端佈署互相等待。
- 前端的 lint、格式、測試與型別 / build 檢查在 `app-check.yml`（PR 與推到 `master` 時，限前端相關檔案）。它擋不住 Cloudflare Pages 佈署，紅燈要在合併前處理；勿併進 `deploy.yml`，否則前端失敗會連帶擋住後端佈署。
- 版號與 Release 由 `release.yml` 在合併到 `master` 後處理（規則見 README「自動發版」）：勿手動改 `package.json` 版號或打 tag。它靠 workflow 名稱 `pages` 判斷其他 workflow 都已列出、並排除自己的 `release`，改名時要同步 `wait-workflows.sh`。推回 `master` 必須用 `GITHUB_TOKEN`（換成其他 token 會再觸發部署）。
- `server` / `worker` 映像以非 root 的 `node` 使用者執行（`dockerfile.test.ts` 把關）；程式檔案為 root 所有、執行時唯讀，執行期要寫檔只能寫 `/tmp`。
- Redis 必須維持 `noeviction`（BullMQ 要求，否則排隊中的 job 可能無聲消失）。
- `Dockerfile.server` / `Dockerfile.worker` 的 `prisma generate` 需帶佔位的 `DATABASE_URL`（`prisma.config.ts` 載入時就要求該變數），否則在沒有注入環境變數的建置環境會失敗。
- `server` 容器啟動時會自動跑 `prisma migrate deploy` 與 `prisma/seed.ts`；seed 對內建的七個 `Language` 代碼執行 upsert，只新增缺漏列，保留既有設定。所以新增或停用語言不能只改 seed，既有資料庫需要另寫 migration。
- 一般自動部署由 `deploy/rollout.sh` 停止舊 Server 與 Worker、備份、拉取當次建置的映像。備份失敗時停止，維護人員核對後再恢復服務。
- Actions 使用 `deploy` concurrency group，遠端以 `flock` 保護 Compose 同步、停寫及重建。每次 SSH 傳至獨立暫存目錄。鎖可阻擋 SSH 中斷後尚未結束的遠端 rollout。Ubuntu 主機需提供 `flock` 和 `timeout`。
- SHA 標籤供查找，部署取用同次 build 輸出的兩個 registry digest，另驗 OCI revision label 和正在執行的 image ID。Server 的 Migration 連線設有 5 秒 lock timeout 與 60 秒 statement timeout。Migration 與 seed 都成功後才有內部 `/health`。Worker 在 Server 就緒後啟動，等待兩個 BullMQ consumer 就緒。指令只重建應用程式服務，保留 PostgreSQL、Redis、cloudflared 與具名 volume。失敗或取消時停止應用程式容器，先檢查 DB、映像、佇列及已完成工作。
- `compose.yml`、`backup.sh` 與遠端 rollout 程式以 repo 為準。同步腳本應列入 workflow paths。正式 `.env`、`app.env`、`backup.env` 留在 VM。前端及後端 workflows 繼續獨立。

## 資料遷移與回退

- 會轉換既有資料的 migration，部署前先依 [security.md](./security.md) 的規範取得逐次授權並做正式環境唯讀稽核；確認備份與還原可行，並用合成資料在拋棄式資料庫驗證資料筆數及外鍵。`server` 啟動時自動執行 migration，不能把正式環境部署當成 dry-run。
- 破壞性 Migration 需要獨立維護窗口。API 維護規則只覆蓋 API hostname，驗證 SSH hostname 仍可操作。舊 Server 排空並停止後，暫停歷史及新版的業務佇列，含 `user-generation`、`daily-fanout` 與 `refresh-token-cleanup`。確認 active 歸零，再停止舊 Worker。核對其他 writer 與舊程序的重啟來源。應用程式 Worker 的 shutdown deadline 是 8 秒，單純延長 Docker timeout 仍不能保證排空。
- 回退時先確認舊程式與目前資料及 schema 是否相容；舊映像即使啟動成功，也可能到執行期才因資料格式不相容而失敗。須事先規劃資料回退或備份還原及新資料的處理，不修改歷史 migration，也不要把一次性反向 SQL 放入 `prisma/migrations/` 以免後續部署自動套用。
- 繁中母語及地區語言代碼遷移的歷史切換條件與回退限制，包含後者的反向 SQL，保存在 [Git 歷史](https://github.com/andy922200/anki-sprache/commit/0be879147fd5af25fff47df8449a449e7f9eba51)。兩次遷移均不能只回退映像；地區代碼的反向對照前須處理新增變體，且不會還原新版期間產生的資料。操作前仍須重新評估適用性並取得授權。
- 繁中母語遷移的部署後使用者分布複查紀錄尚未找到；發版前稽核見 [PR #26](https://github.com/andy922200/anki-sprache/pull/26)，後續若需確認，依 [正式 DB 唯讀稽核](./security.md#正式-db-唯讀稽核)逐次取得授權並記錄結果。

## 映像保護與清理

`rollout.sh` 在部署成功後才清理，只清 dangling 映像，不增加排程或額外服務。

- **受控 Tag**：每個服務在本機只有 `anki-local/<server|worker>:running`（目前執行中）與 `:previous`（上一個成功部署）。腳本在變更任何服務前，先把目前執行的映像補上 `:running`。成功後才把先前的 `:running` 移到 `:previous`，再把新映像標成 `:running`；重新部署相同映像時保留原本的 `:previous`。失敗的部署不動這兩個 Tag，下一次仍以最後一次成功的映像為回退對象。
- **清理條件**：兩個服務的 `:running`、`:previous` 都寫入並回讀相符後，才執行 `docker image prune --force`。保護失敗時跳過清理並顯示 `WARNING: rollback images are not protected`；清理指令失敗時顯示 `WARNING: dangling image cleanup failed`。兩者都不會讓已就緒的服務退出或回退。失敗、取消與逾時的部署都不清理。
- **併發**：清理在 rollout 同一把遠端 `flock` 內執行，不會與另一次部署交錯。
- **禁止**：腳本與人工維護都不使用 `docker image prune -a`、`docker system prune`、`docker volume prune` 或其他擴大範圍的清理；人工只可對已核對的單一 Tag 使用 `docker rmi`（見下方）。PostgreSQL、Redis 與具名 volume 不在清理範圍。
- **重大 Migration 的回退映像**：切換前在 VM 的 `~/deploy` 釘選目前正在執行的映像。釘選 Tag 為 `anki-local/<server|worker>:pinned-YYYYMMDD`，`rollout.sh` 不會建立、移動或移除，所以不受後續一般部署影響。14 天保護期從服務實際恢復的時間起算（記錄在維護紀錄），不看映像建立時間，也不能只依 Tag 名稱的日期。Tag 日期只是辨識用，同一次切換只保留一組釘選。

  ```bash
  cd ~/deploy
  d=$(date -u +%Y%m%d)
  for s in server worker; do
    docker tag "$(docker inspect --format '{{.Image}}' "$(docker compose ps --quiet "$s")")" "anki-local/$s:pinned-$d"
  done
  docker image ls 'anki-local/*'
  ```

- **磁碟空間檢查**：部署與維護窗口前用唯讀指令檢查 `df -h /var/lib/docker /tmp` 與 `docker system df`。可用空間至少要容納兩個新映像，加上備份的暫存檔（`backup.sh` 先寫入 `/tmp`，大小參考最近一次備份）。空間不足時先停下來，依下列規範人工處理，不要在部署途中臨時清理。
- **人工清理**：只移除自己確認過的 Tag，並先用 `docker image ls 'anki-local/*'` 與 `docker ps` 核對。釘選 Tag 須自服務實際恢復時間起滿 14 天（不得只依 Tag 日期提前清理）、確認已通過 Post-audit 與部署後驗證，且另經核准，才可用 `docker rmi anki-local/<服務>:pinned-YYYYMMDD` 移除該 Tag。舊流程遺留的 `ghcr.io/andy922200/anki-*:latest` 與 SHA Tag 只在新流程已成功部署，且不再需要作為回退映像時，才逐一以 `docker rmi <完整名稱:Tag>` 移除。

## 環境變數

- `server` 與 `worker` 必填（Zod 校驗，缺任一個會啟動失敗）：`DATABASE_URL`、`REDIS_URL`、`JWT_ACCESS_SECRET`、`JWT_REFRESH_SECRET`、`GOOGLE_CLIENT_ID`、`R2_ACCOUNT_ID`、`R2_ACCESS_KEY_ID`、`R2_SECRET_ACCESS_KEY`、`R2_BUCKET`、`R2_PUBLIC_URL`、`GOOGLE_TTS_API_KEY`。正式環境另需 `CORS_ORIGIN`、`COOKIE_DOMAIN`、`COOKIE_SECURE=true`。
- Managed LLM 的 `LLM_PROVIDER`、`LLM_MODEL`、`LLM_API_KEY`、`LLM_DAILY_REQUEST_LIMIT` 為選填，須一起填妥或全部留白。`server` 與 `worker` 共用 `app.env`，更新後須重建兩個容器，讓新程序讀取新設定。真實金鑰只在執行期注入，CI 與 Docker Build 無須提供。
- `deploy/.env`（compose 內插用）：`POSTGRES_PASSWORD`、`TUNNEL_TOKEN`。
- 新增或移除環境變數時，同步更新 `config/env.config.ts`、`server/.env.example`、`deploy/app.env.example`，以及 README 的安裝步驟。
- `CORS_ORIGIN` 精確列出前端 URL（無結尾 `/`）— `credentials: true` 跟 wildcard `*` 不能共存。
- `COOKIE_SAMESITE`、`COOKIE_DOMAIN` 依前後端是否同站選擇，規則與原因見 [security.md](./security.md)「Cookie 策略」。
- `app` 的 build-time env 為 `VITE_API_BASE_URL`、`VITE_GOOGLE_CLIENT_ID`（設定位置見 README 的 Pages 表）。


## 自動生成退役與 Managed LLM 啟用

1. 首次切換安排維護窗口。先停止舊 Server 接收生成工作，再優雅停止舊 Worker。已派送的呼叫可能完成。若逾停止期限，記下 active 工作並核對已提交的卡組。確認舊 Worker 不會重新啟動註冊 fan-out，再啟動新程序。
2. 新 Worker 以 `removeJobScheduler('daily-fanout')` 移除同名 Queue 的舊 Scheduler。歷史 BullMQ 5.81.6 曾註冊 `daily-fanout-cron` Repeatable Job。若仍存在，由操作者使用相容版在該 Queue 用 `getRepeatableJobs()` 核對 `fanOutDaily`、每小時週期及歷史 key，再用 `removeRepeatableByKey(key)` 精準移除並重新列舉。BullMQ 6 已移除此 API。
3. 保留 `user-generation` 的手動與追加工作。新版在執行前終止 `automatic: true` 的工作，適用於等待、延遲、退避及 stalled 重送。更早且缺少來源的每日工作保留 Redis 紀錄並停止執行。舊 Force／追加曾執行且缺少卡組快照時，先核對卡組再從頁面重送。切換只處理已辨識的排程與工作，勿清空 Queue 或 Redis。
4. 確認獨立的 `refresh-token-cleanup` 每小時執行。Server 和 Worker 共用 `app.env` 與 Redis。更換模型或上限時一起重建兩個程序，保留當日計數。回退舊 Worker 會重新註冊 fan-out。
5. 發版前須完成 [Redis 原子性與 PostgreSQL 複習紀錄保護測試](./testing.md#phase-2-發版前整合驗收)。

### Redis 計數持久化

計數採 Redis 的 UTC 日界，於次日零時到期。使用現有 AOF、具名 `redisdata` volume 與 `noeviction`。確認 AOF 與磁碟狀態，部署保留現有 volume。Redis 斷線、逾時或結果不確定時停止付費派送。AOF 尚未同步、volume 遺失或還原仍可能回退當日計數。確認計數遺失時，將四項設定同時留白、重建 Server 與 Worker，待 UTC 換日或核對安全恢復後啟用。Redis 記獲准嘗試，`LlmUsageLog` 記應用層結果，實際費用依供應商帳單。


## BYOK 退役切換

1. 核對正式使用中的 Pages commit、兩個映像 digest、正式唯讀稽核與回復演練。停寫後做 Pre-audit 與一致性備份，再授權 Release PR 合併。預先確認七個內建語言均存在，讓新版 seed 無需寫入。備份使用獨立 R2 物件，留存成功還原證據、物件完整性、映像 digest 及受控的舊 `MASTER_KEY` 至恢復後至少 14 天。依「映像保護與清理」釘選目前正在執行的 Server／Worker 映像，作為回退映像。
2. 維護窗口暫停新版使用的兩條佇列，包含原本不存在的 `refresh-token-cleanup`。暫停會在 Redis 保留，新 Worker 可完成連線及排程設定，舊工作與 Token 清理均不會寫入。逐一核對 queue 暫停、active 狀態及其他 writer，並維持一般 API 封鎖。完成 [Post-audit](./security.md#byok-退役稽核) 與前後比較前，只允許 live health／唯讀稽核，登入、複習、生成、設定及其他會寫入的 smoke 都等到稽核通過。
3. 依上方排程規則處理舊工作。核對新版 Pages 已發布及重新載入取得新版 bundle。若正式舊版首頁會呼叫退役的金鑰 API，維護公告使用「如果你在更新前已開啟頁面，請重新整理以恢復首頁的複習入口」。稽核通過後恢復原先應運作的新版 Queue，驗證前後端，再恢復 API 一般流量。
4. 先採 Forward Fix。Migration 失敗、Post-audit 不符或 writer 狀態未知時維持停機。Migration 因鎖逾時等原因失敗時，`_prisma_migrations` 會留下未完成的紀錄，之後每次 `migrate deploy` 都以 P3009 拒絕套用，Server 不會就緒，需另經核准才能處置該紀錄（已在隔離 PostgreSQL 重現，結構維持原狀）。回退映像前先核對現行 Schema。已套用退役 DDL 時，以受控隔離環境還原及核對新增學習資料，經另外核准才處置資料或 migration history。14 天後另經核准處理舊金鑰及備份清理。
