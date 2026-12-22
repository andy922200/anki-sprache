# 測試指南

> 用途：撰寫測試，或修改 API / 頁面 / FSRS / 生成流程後進行驗證、宣告完成前閱讀。
>
> 相關：[setup-and-commands.md](./setup-and-commands.md)、[frontend.md](./frontend.md)、[backend.md](./backend.md)

## 框架與環境

| Workspace | 框架 | 環境 | 設定 |
|---|---|---|---|
| `app` | Vitest 5 | `happy-dom` 21 | `app/vite.config.ts` 的 `test` 區塊，`globals: true` |
| `server` | Vitest 5 | Node.js（預設） | `server/vitest.config.ts`，只設 `@` → `./src` 的 alias |

## 指令

`pnpm test` 的總覽見 [setup-and-commands.md](./setup-and-commands.md)，單一 workspace 與 watch：

```bash
pnpm --filter ./app test               # 前端
pnpm --filter ./server test            # 後端
pnpm --filter ./server test:watch      # 後端 watch 模式
pnpm --filter ./server test:r2         # 實際連 R2（需 server/.env；見下方說明）
pnpm --filter ./server test:migration  # 實際連 Postgres 驗證 migration（需 MIGRATION_TEST_URL；見下方說明）
```

`test:r2` 跑 `r2.live.test.ts`：在 `server/.env` 指向的 bucket 寫入一個 `verify/` 開頭的物件後刪除，bucket 名稱不是 `-dev` 結尾就拒絕執行。`pnpm test` 會略過它。升級 `@aws-sdk/client-s3` 或改 `r2.ts` 後要跑。

`test:migration` 跑所有 `*Migration.live.test.ts`（`genderMigration`、`cardUniqueMigration`、`ptAudioMigration`、`ptCardCleanupMigration`、`languageFoundationMigration`、`regionLanguageMigration`、`byokMigration`）：需要一個本機的拋棄式 Postgres（例：`docker run --rm -e POSTGRES_PASSWORD=test -p 5433:5432 postgres:18-alpine`），以 `MIGRATION_TEST_URL=postgresql://postgres:test@127.0.0.1:5433/postgres` 指定。測試會在其中建立 `migration_test_` 開頭的臨時資料庫，先套用目標 migration 之前的 migration、塞入舊資料，再套用完整的 migrations 並驗證轉換結果，結束後刪除；連線主機不是本機就拒絕執行，`pnpm test` 會略過它。新增會轉換既有資料或改預設值的 migration 時，比照這個做法補測試，臨時資料庫的工具在 `server/src/shared/__tests__/migrationSandbox.ts`。

## 現況

- 後端已有測試（都放在受測檔旁的 `__tests__/`）：`app.test.ts`（以替身 plugin 啟動真正的 `buildApp()`，驗證訪客 IP、登入限流、API 文件頁與 OpenAPI 欄位、OpenAPI 的驗證標示、正式環境不提供 `/docs`、驗證錯誤格式、啟動時無棄用選項）、`cards.service.test.ts`、`cards.routes.test.ts`、`generation.service.test.ts`、`generation.routes.test.ts`、`redisLock.test.ts`（以會模擬過期與 compare-and-delete 的替身驗證續期與只刪自己的鎖；另已對本機 Redis 實測過兩個 Lua 腳本）、`auth.service.test.ts`、`auth.routes.test.ts`、`reviews.routes.test.ts`、`users.routes.test.ts`、`dailyWords.test.ts`、`anthropic.test.ts` / `openai.test.ts` / `google.test.ts`（真正的 SDK 配假的 `fetch`，涵蓋逾時、總嘗試次數與 Anthropic 回覆被截斷，用假計時器推進時間）、TTS 的 `google.test.ts`（`AbortSignal.timeout` 不受假計時器控制，改以替身訊號手動中止）、`localDay.test.ts`、`timezone.test.ts`、`r2.test.ts`（真正的 AWS SDK 配假的網路層，涵蓋 R2 回應的 XML 解析與上傳、刪除請求）、`scheduler.test.ts`（固定 `now`，驗證各評分的狀態轉換與欄位有帶進 ts-fsrs；有開 fuzz，天數只比大小不比定值）、`bullmq.plugin.test.ts`（佇列連線錯誤會寫日誌）、`dockerfile.test.ts`（映像不以 root 執行）、`dueCardsCache.test.ts`、`cardExamples.test.ts`（補例句的 prompt 指定葡萄牙葡語）、`shutdown.test.ts`（停止時超過期限仍結束）、`deployWorkflow.test.ts`（部署腳本順序、映像不符、失敗、逾時與取消的停止條件）。`env.config.test.ts`（Managed LLM 四個變數全有全無、去除空白、錯誤訊息不含金鑰）、`managed-llm.test.ts`（第一次取用才建立並共用 Adapter、初始化失敗後可重試且不外洩金鑰、不載入 Prisma／Redis ）、`worker.test.ts`（舊自動工作在生成前結束，Refresh Token 清理獨立執行）。
- 前端已有測試：`stores/__tests__/cards.store.spec.ts`（Pinia store，以 `vi.hoisted` + `vi.mock` 替換 `@/api/*`）、`composables/__tests__/useTimezoneOptions.spec.ts`（composable，直接以 `i18n.global.locale` 切語系）、`composables/__tests__/useTimezoneHint.spec.ts`（用到 `useI18n` 的 composable，掛在一個空元件裡測）、`pages/dashboard/__tests__/Dashboard.spec.ts`（以 `@vue/test-utils` 的 `mount` 掛整頁，stub 子元件、mock `vue-router` 與 API）、`pages/__tests__/SettingsPage.spec.ts`（同樣掛整頁，`global.plugins` 掛 `i18n`，並用假計時器擋掉 toast 的 `setTimeout`）。前端元件測試把 `i18n.global.locale` 設為 `en`，以固定英文文案查按鈕。
- 後端的慣例是**不連 DB / Redis**：以 `vi.fn()` 手寫 Prisma / Redis 替身。路由測試用 `Fastify()` 搭配 `fastify-type-provider-zod` 的編譯器與 `@fastify/sensible`，再以 `inject` 發請求；會載入 `env.config.ts` 或 BullMQ plugin 的模組要先 `vi.mock`（例：`vi.mock('@/config/env.config.js', () => ({ isDev: true, env: {} }))`），否則 Zod 環境變數校驗會在匯入時失敗。新增後端測試請沿用這個模式。
- 尚未引入 Playwright / Supertest / Testing Library；如需 E2E 或 API integration test，請先與 owner 討論方向。
- 尚未設定覆蓋率（未來可用 `vitest --coverage` 搭配 v8 provider）。

## 新增測試放置位置

- 前端：與受測檔同層的 `*.spec.ts`，或 `app/src/**/__tests__/` 目錄下。
- 後端：受測檔旁的 `__tests__/*.test.ts`（build 時由 `tsconfig.build.json` 自動排除）。

## 手動端到端驗證流程

修改 API / 頁面 / FSRS / 生成流程後，至少跑過一次下列路徑再宣告完成（改 UI 時要實際在瀏覽器操作，規則見 [AGENTS.md](../../AGENTS.md)）：

1. `pnpm docker:up`
2. `pnpm db:migrate && pnpm db:seed`
3. 三個終端機分別 `pnpm dev:server`、`pnpm dev:worker`、`pnpm dev:app`（或直接 `pnpm up:all`）
4. 瀏覽器走：`/login` → Google 登入 → `/` Dashboard 觸發生成 → `/review?mode=FLIP` → `/review?mode=choice` → `/logbook` → `/settings`
5. 開啟 `http://localhost:3000/docs` 核對 Swagger Schema 是否仍合法


## Phase 2 發版前整合驗收

使用全新拋棄式 Redis 7 和 PostgreSQL 18 容器，只綁 loopback，使用測試帳密及暫存資料。將既有 migrations 套到測試庫，設定 `PHASE2_DATABASE_TEST_URL` 及 `PHASE2_REDIS_TEST_URL` 後執行：

```sh
pnpm --filter ./server test phase2Redis phase2Database
```

驗收包含 Redis 多連線原子限額、日界及配額回退、安全閥預設連線的併發首次請求與初始化失敗後恢復、舊 Scheduler 精準移除，以及 PostgreSQL 提交後回報失敗的 Job 重跑（含必須呼叫 LLM 的情境，重跑不得增加上游請求）與 Force／複習同時寫入的紀錄保護。沒有測試 URL 時，這兩組測試由一般測試略過。瀏覽器應確認首頁載入無生成請求、按今日新字才排入工作、例句失敗仍可複習既有素材。

以隔離 Redis 的 logical DB 3 設定 `PHASE3_REDIS_TEST_URL`，可執行 `pnpm --filter ./server test managedProcesses.live`。測試從獨立 Node 程序使用真實 OpenAI Adapter 與 loopback 假供應商，驗證同日共用計數、併發首次連線、重啟、重試及 Redis 回應不確定時的 fail closed。
