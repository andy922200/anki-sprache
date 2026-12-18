# 安全性考量

> 用途：修改認證、JWT、代管金鑰、Cookie、Rate Limit、CORS 等安全相關程式前閱讀。
>
> 相關：[backend.md](./backend.md)、[deployment.md](./deployment.md)、[generation.md](./generation.md)

## 認證流程

1. 前端透過 GIS（`https://accounts.google.com/gsi/client`）取得 ID Token；腳本由登入頁掛載時經 `app/src/utils/googleIdentity.ts` 動態載入，不寫在 `index.html`。
2. `POST /auth/google` 帶 idToken → 後端 `google-auth-library` 以 `audience: GOOGLE_CLIENT_ID` 驗簽，並檢查 `payload.email_verified === true`。
3. 首次登入於交易內建立 `User` + `OAuthAccount` + `UserSettings`。
4. 簽發 access token（Authorization header）+ refresh token（httpOnly cookie）。

## JWT Rotation

| Token | 存放位置 | 預設 TTL | 來源 env | 備註 |
|---|---|---|---|---|
| Access | Pinia 記憶體（**不**存 localStorage） | `ACCESS_TOKEN_TTL`（預設 15m） | `JWT_ACCESS_SECRET`（≥ 32 字元，Zod 強制） | `Authorization: Bearer <token>` |
| Refresh | httpOnly cookie `refresh_token` | `REFRESH_TOKEN_TTL`（預設 30d） | `JWT_REFRESH_SECRET`（≥ 32 字元） | DB 只存 SHA-256 hash，輪替時舊 token 標記 `revokedAt` |

過期的 refresh token 由 worker 的 `refresh-token-cleanup` 每小時排程刪除；只撤銷但未過期的保留到過期。

驗證路徑：`server/src/modules/auth/auth.service.ts`、`server/src/shared/plugins/auth.plugin.ts`。

前端在收到 401 時由 `composables/useAxios.ts` 透過單一共享的 `refreshPromise` 呼叫 `/auth/refresh`，避免並發重複輪替。實際請求在 `auth.refresh()`（有 15 秒逾時），並用 Web Locks（`navigator.locks`）讓多個分頁輪流換 token，避免後到的分頁拿已撤銷的舊 token 而被登出；只有 refresh 回 401 才清除登入狀態，5xx、429、斷線則保留並提示。

## 代管 LLM 金鑰

代管金鑰 `LLM_API_KEY` 由兩個後端程序共用的執行期環境注入。錯誤、初始化失敗及使用紀錄只保留安全欄位。

## Cookie 策略

實際實作在 `server/src/modules/auth/auth.routes.ts` 的 `refreshCookieAttributes()`，設定與清除 cookie 共用同一組屬性（刪除 cookie 時 name / domain / path 必須一致）：

```ts
{
  httpOnly: true,
  // production 自動 true；sameSite='none' 也會強制升 Secure（瀏覽器強制要求兩者並用）
  secure: env.COOKIE_SECURE || isProd || env.COOKIE_SAMESITE === 'none',
  sameSite: env.COOKIE_SAMESITE,  // 'lax' | 'strict' | 'none'，預設 'lax'
  path: '/',
  // COOKIE_DOMAIN 預設 'localhost'；等於 'localhost' 時不設 domain（host-only），其餘才設
  ...(env.COOKIE_DOMAIN === 'localhost' ? {} : { domain: env.COOKIE_DOMAIN }),
}
```

**`COOKIE_SAMESITE` 怎麼選**：

| 部署形態 | 設定 | 說明 |
|---|---|---|
| localhost dev | `lax`（預設） | 同站不同 port 仍是 same-site，cookie 正常往返 |
| 同根域 prod（`app.example.com` ↔ `api.example.com`） | `lax`（預設） | 兩個 subdomain 同 eTLD+1，same-site；`COOKIE_DOMAIN` 設為 API 主機名稱（目前正式環境做法，見 `deploy/app.env.example`），或 `.example.com` 讓子網域共用 |
| 跨根域或公共後綴（`anki-sprache.zeabur.app` ↔ `api-anki-sprache.zeabur.app`） | **`none`** | `*.zeabur.app` 在 [public suffix list](https://publicsuffix.org/) 上 → 兩個 subdomain 被瀏覽器視為跨站，`lax` 不會在 XHR 上送 cookie。`none` 必須搭配 `secure=true`（程式碼會自動強制） |

`COOKIE_DOMAIN` 在 PSL 上的子網域**不能**設成根域（如 `zeabur.app`）— 瀏覽器會拒收。改設成 host-only（從 env 移除或設成 `localhost` 觸發 host-only 分支）。

## Rate Limit（Redis 後端）

`@fastify/rate-limit` 於 `preHandler` hook 執行（`server/src/app.ts`），確保 `req.user` 與路由 decorator 已填入後才算 key。

用 IP 當 key 的前提是 `req.ip` 不能由用戶端偽造：`trustProxy` 只信任私有網段（`'uniquelocal'`，即 compose 內網的 `cloudflared`），`req.ip` 取 Cloudflare 附加在 `X-Forwarded-For` 右側的訪客位址。勿改成 `true` 或跳數（跳數在較新的 Fastify 已停用）；API 前方若換成公網位址的反向代理，需把它的網段加進來。

| 範圍 | 限制 | Key |
|---|---|---|
| 全域（預設） | 300 req/min | `userId` 或 IP |
| `POST /auth/google` | 10 req/min | IP（未登入） |
| `POST /auth/refresh` | 60 req/min | IP（未登入） |
| `POST /reviews` | 120 req/min | `userId` |
| `POST /generate/today` | prod 5/hr、dev 60/hr（額度，見下） | `userId` |
| `POST /generate/more` | prod 10/hr、dev 60/hr（額度，見下） | `userId` |
| `POST /cards/:id/examples/ensure` | prod 30/hr、dev 120/hr | `userId`（預設 key） |
| `POST /audio/lemma/:cardId`、`POST /audio/examples/:exampleId` | prod 60/hr、dev 200/hr | `userId`（預設 key） |

> 「補足」（`POST /generate/more` 帶 `fillShortfall: true`）有每日次數上限，不屬於 `@fastify/rate-limit`，說明見 [generation.md](./generation.md)。

> `/generate/today`、`/generate/more` 的上限不走 `@fastify/rate-limit`（它在請求進來時就計數），而是 `spendQuota()`（`shared/quota/quota.ts`）：路由在**真的要排入工作之前**才扣一次，所以語言停用、卡組或工作已存在這類被提早拒絕的請求不耗額度。超過時回 429 並帶 `Retry-After`（秒）；跨網域的前端要讀得到，所以 CORS 的 `exposedHeaders` 有 `retry-after`。數值在 `rate-limit.config.ts` 的 `LLM_QUOTAS`。

> 其餘各列的數值集中在 `server/src/config/rate-limit.config.ts` 的 `RATE_LIMITS`；產品限制（每日新字上限、待複習上限、例句數等）在 `limits.config.ts`。調整時只改這兩個檔案，並同步本表。

> 舊 Provider／Model 計數依原 TTL 到期。升級後的使用者 key 會有一次小時用量重置。

Managed SDK 錯誤在 Adapter 邊界轉成固定代碼，Fastify、Worker、BullMQ 與 Usage Log 使用安全欄位。狀態查詢驗證 Job 所有者，並將歷史錯誤映射為通用提示。

## 其他防護

- **API 文件**：`/docs` 只在 `NODE_ENV` 不是 `production` 時註冊（`app.ts`），正式環境回 404。
- **Helmet**：啟用預設安全標頭；CSP 目前未開啟（為允許 GIS 腳本與 LLM SDK XHR），需加強時請同步調整前端 `index.html` 與 cookie 設定。
- **CORS**：`CORS_ORIGIN` 逗號分隔多來源、`credentials: true`，預設 `http://localhost:5173`。
- **輸入驗證**：所有路由皆以 Zod schema 驗證；違反回 400 + issues 陣列。
- **秘密管理**：
  - `.env`、`server/.env`、`app/.env` 皆在 `.gitignore`；**不得** commit。
  - 範例值請一律使用 `change-me-*` 占位。
  - `JWT_*_SECRET` 請以 `openssl` / `crypto.randomBytes(32)` 產生。
- **前端存儲**：`localStorage` 只寫入主題偏好（key: `theme`）；介面語系固定，不再寫入（舊版留下的 `uiLanguage` 不會被讀取）；任何 token 或 PII 都**不得**寫入。

## 正式 DB 唯讀稽核

AI 協作者連正式 DB 只限於唯讀稽核，並逐次取得使用者同意；同意只涵蓋當次列出的查詢與連線指令，不延用到下一次。

1. **連線方式**：SSH 到主機，再 `docker compose exec` 進 postgres 容器執行 `psql`（正式 DB 沒有對外 port）。**不下載正式 DB 備份**，也不用備份還原到本機代查。
2. **專用唯讀帳號**：不用具寫入權限的帳號。沒有現成唯讀帳號時，先把建立與刪除的 SQL 提給使用者核准，**核准前不得自行建立帳號或調整正式 DB 權限**。帳號設計：
   - `LOGIN` 但不給 `SUPERUSER`、`CREATEDB`、`CREATEROLE`，無密碼（只能在容器內經本機 socket 登入），`CONNECTION LIMIT 1`。
   - `ALTER ROLE ... SET default_transaction_read_only = on`，並設定 `statement_timeout`、`lock_timeout`。
   - 只授權 `CONNECT`、`USAGE ON SCHEMA public`，以及**欄位層級**的 `SELECT`（只含該次查詢用到的欄位；`email`、`displayName`、API Key、token 等欄位不授權）。
   - 稽核結束後 `REVOKE CONNECT`、`DROP OWNED BY`、`DROP ROLE` 移除；移除同樣先取得核准。
3. **查詢**：事先把完整 SQL 與要執行的 SSH 指令列給使用者確認。每個查詢各自在 `BEGIN READ ONLY` 交易內執行，並 `SET LOCAL statement_timeout`、`lock_timeout`，結尾 `ROLLBACK`；單一大交易遇逾時會整批中止，不得合併。SQL 以 stdin 傳入（`ssh ... < file.sql`），不拼在指令列。
4. **輸出**：只輸出統計數字，不輸出 email、名稱、userId、憑證、API Key 或完整環境變數；人數很少的分組（≤3）回報時視為可指認個人，合併或標示「<4」。
5. **異常即停**：資料異常、權限不足、查詢逾時或連線錯誤時立即停止並回報，不自行修正、不重試加大權限。
6. **收尾**：稽核完成後關閉連線；稽核不執行 migration，migration 只由合併 `master` 後的部署流程執行。
7. **時效**：稽核結果只在當日有效；之後新增的帳號不在結果內，發版前須重跑。


### BYOK 退役稽核

本次切換的 DBA 操作採 [欄位權限 SQL](../../deploy/byok-audit-role.sql) 及 [唯讀 SQL](../../deploy/byok-audit.sql)。角色建立、每次稽核及收尾都需取得獨立授權。先核對 `pg_hba.conf` 的規則順序。容器本機 socket 必須允許專用無密碼角色，TCP 對其必須拒絕。若一般信任規則在前方，另案核准後將 `host all phase3_audit 0.0.0.0/0 reject` 與 `host all phase3_audit ::/0 reject` 放在會匹配該角色的通用規則前，再驗證 socket 成功、TCP 失敗。既有角色與應用程式連線須保持原策略。

腳本以實際權限判斷，包括 `PUBLIC`、成員角色、table-level 寫入、schema/database CREATE 及欄位授權的越界。PostgreSQL 預設的 `PUBLIC TEMPORARY` 旗標會顯示於輸出，唯讀交易限定在腳本查詢。若業務表的生效 SELECT 或寫入權限高於授權清單，停止稽核。核准後可在 socket 用 `psql -X -w` 配合 `EXPLAIN SELECT "email" FROM public."User"`、`EXPLAIN SELECT "tokenHash" FROM public."RefreshToken"` 及 `EXPLAIN SELECT "encryptedKey", iv, "authTag", "keyFingerprint" FROM public."LlmApiKey"` 驗證拒絕。這些探測只產生查詢計畫或權限錯誤。

批准執行時，從 repo 根目錄以 stdin 傳入 SQL。先用 `umask 077` 建立兩個受控結果路徑並設定 `pre_result` 和 `post_result`。以下 catalog 摘要來自隔離 PostgreSQL 18 的歷史及新版 Schema。正式若有差異，先停止並審查。Post-audit 仍維持所有 writer 暫停。只有已審查的歷史 rollback 筆數可以傳入 `reviewed_rolled_back`。

```bash
set -euo pipefail

audit() {
  local args
  printf -v args ' %q' "$@"
  ssh anki-deploy "cd ~/deploy && docker compose exec -T postgres psql -Xq -w -U phase3_audit -d anki_sprache$args" < deploy/byok-audit.sql
}

# 停寫後，Migration 前
audit -v pre_audit=true -v reference=false -v reviewed_rolled_back=0 \
  -v key_tables=1 -v settings_columns=2 -v migration_count=20 \
  -v migration_manifest=2ac452f5e07cc4a8e48bfdc26b80251f \
  -v expected_dependencies=377e0325498bc277d80c6e3a656d7777 \
  -v expected_schema=008d35d2ce877ebb644a622cb10fb160 > "$pre_result"
```

Pre-audit 通過後依部署指南執行備份及 Migration。新版 Server 完成 Migration、維護與停寫仍有效時，在同一個 shell 執行 Post-audit。

```bash
# Migration 後，業務程序仍停寫
audit -v pre_audit=false -v reference=false -v reviewed_rolled_back=0 \
  -v key_tables=0 -v settings_columns=0 -v migration_count=21 \
  -v migration_manifest=172da6f938f6bb70f9972de10ca8e5a1 \
  -v expected_dependencies=d41d8cd98f00b204e9800998ecf8427e \
  -v expected_schema=5fabf29144420fb1c6baa05fc36ee3ab > "$post_result"

awk '/^Q7[ab]$/{print; getline; print}' "$pre_result" > "$pre_result.q7"
awk '/^Q7[ab]$/{print; getline; print}' "$post_result" > "$post_result.q7"
test "$(wc -l < "$pre_result.q7")" -eq 4
test "$(wc -l < "$post_result.q7")" -eq 4
diff -u "$pre_result.q7" "$post_result.q7"
```

每個階段的 SSH 必須以 0 結束才可進入下個階段。SQL 對比對失敗會主動回非零，`ON_ERROR_STOP` 負責中止 psql。若消失物件、History、checksum、FK、內建語言、寫入底線或 Q7 聚合不符，維持停寫再調查。小樣本遵守遮蔽規則。關閉連線後，角色撤銷與清理另經核准，以 `REVOKE CONNECT`、`DROP OWNED BY`、`DROP ROLE` 收尾。
