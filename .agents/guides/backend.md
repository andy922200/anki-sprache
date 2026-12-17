# 後端（server/）指引

> 用途：修改 `server/`（路由、service、Prisma、FSRS、BullMQ、LLM、TTS 音檔、快取）前閱讀。
>
> 相關：[generation.md](./generation.md)（每日單字生成）、[security.md](./security.md)（含 Rate Limit 數值）、[code-style.md](./code-style.md)、[architecture.md](./architecture.md)

## Fastify 後端

- 路由一律使用 `fastify-type-provider-zod` v6，每個路由有 `schema: { body/params/query/response }`。
- 例外交給 global `errorHandler`（`shared/plugins/errorHandler.ts`），回應一律為 `{ error, message, issues? }`。
  - 請求 schema 失敗：`hasZodFastifySchemaValidationErrors(error)` → 400 + `issues`（從 `error.validation` 讀）
  - 回應 schema 失敗：`isResponseSerializationError(error)` → 500 + log
  - v5+ 不再丟 `ZodError`，請**不要**自行 `instanceof ZodError` 判斷
- HTTP 錯誤使用 `app.httpErrors.*`（來自 `@fastify/sensible`）。
- 不要用 `.catch(() => {})` 或把任何錯誤都轉成預期的 4xx：只接住預期的那一種，其餘往外拋成 5xx（例：`InvalidRefreshTokenError`；「沒有資料也算成功」的刪除用 `deleteMany` / `updateMany`）。記錄第三方驗證錯誤前先確認訊息沒夾帶 token。
- 每個回應都帶 `x-request-id`（UUID，不採用呼叫端傳來的值），日誌的 `reqId` 是同一個值，查單一請求的失敗用它搜。
- Prisma 交易使用 `prisma.$transaction(async (tx) => { ... })`；跨步驟的寫入請放交易內。

## 新增功能的既定路徑

- **新增後端路由**：於 `server/src/modules/<domain>/` 建立 `*.routes.ts` + `*.service.ts` + `*.schema.ts`（Zod），並在 `server/src/app.ts` 統一註冊；務必附 response schema 以讓 `/docs` 自動生成正確。`/docs` 預設每個路由都要帶 Bearer token，不需驗證的路由要在 schema 加 `security: []`。需要登入的路由把 `app.authenticate` 掛在 `onRequest`（不要掛 `preHandler`）：那樣未登入的請求在解析與驗證內容之前就回 401。
- **後端模組定義**：`server/src/modules/<name>/` 是一個領域模組，對應 `app.ts` 註冊的**一組路由前綴**；前綴只在 `app.ts` 設定，模組內部路由寫相對路徑。
  - 模組檔案：`*.routes.ts`（HTTP + Zod）、`*.service.ts`（不依賴 HTTP 的邏輯，供路由與 worker 共用）、必要時 `*.schema.ts`。
  - 模組之間不互相 import，沒有例外；跨模組共用的邏輯放 `shared/`（例如 `cards`、`generation` 共用的 `shared/audio/pruneExamples.ts`）。
  - 列舉 schema 一律從 `shared/schemas/enums.ts` 匯入；數值型限制放 `config/limits.config.ts` 與 `config/rate-limit.config.ts`。
- **新增 Prisma 模型**：`schema.prisma` 改完跑 `pnpm db:migrate`（dev 會 `prisma migrate dev`），勿手改 `migrations/*.sql`；種子改動請同步 `prisma/seed.ts`。Prisma 7 的 client 產物路徑由 schema 的 `generator` block 指定（`../src/generated/prisma`），若需改輸出位置記得同步調整所有 import（目前統一走 `@/generated/prisma/client.js`）。

## 既有工具必用

- **FSRS 排程**：一切 `UserCardState` 更新必經 `server/src/shared/fsrs/scheduler.ts`；前端**不得**自行計算下次到期日。排程器用 `DefaultScheduler`，**明確指定 `version: 'FSRS-6'`**（它的預設模型是 FSRS-7，已存的 stability／difficulty 來自 FSRS-6，換模型要另做遷移）；fuzz 以「卡片 id＋複習次數」為種子，所以 `scheduleReview` 要傳真實的 `cardId`，傳同一個 id 會讓同階段的卡片全部排到同一天。ts-fsrs 6 已移除 `elapsed_days`，不需要這個欄位，**不要**新增對應的 Prisma 欄位。
- **複習寫入**：`POST /reviews` 對 `UserCardState` 一律有條件寫入（`updateMany` 帶讀到的 `reps`，新卡用 `createMany({ skipDuplicates: true })`），寫入筆數為 0 表示另一個請求先到：不寫 `ReviewLog`，回 200 與已存的狀態。晚到的重複請求靠前端送的 `reps`（它顯示該卡時的複習次數）：和資料庫不同**且卡片尚未到期**就同樣不寫入；已到期代表是新的一次複習，照常寫。`reps` 為選填，舊版頁面不送時照舊處理。
- **BullMQ Queue**：新增佇列於 `shared/plugins/bullmq.plugin.ts` 註冊；生成類任務必搭 Redis 鎖避免同 `userId + date` 重複執行，一律用 `shared/lock/redisLock.ts` 的 `acquireLock()`，不要直接 `SET ... NX` 再 `DEL`：它以隨機 token 當值、工作進行中每 TTL 的三分之一續期（所以 TTL 不必涵蓋 LLM 的最壞耗時，行程當掉後最多一個 TTL 就釋放），`release()` 只刪自己持有的鎖。worker 收到停止訊號後最多等 `SHUTDOWN_DEADLINE_MS`（`shared/process/shutdown.ts`）就結束：Redis 連不上時 BullMQ 的 `close()` 永遠不會完成。超過時間的工作由 BullMQ 當作 stalled 重跑。
- **LLM 呼叫**：統一透過 `shared/llm/llmClient.ts` 工廠 + `retry.ts` 指數退避，prompt 放 `shared/llm/prompts/`；每次呼叫都必須寫入 `LlmUsageLog`（成功 / 失敗皆是）。回覆已收到卻讀不出來時，失敗紀錄也要帶上該次的 token（供應商照樣計費）；請求本身失敗才沒有 token。
- **Managed LLM**：內部入口 `shared/llm/managed-llm.ts` 的 `getManagedLlmAdapter()` 使用環境變數指定的單一 Provider、Model 與 API Key，重用既有工廠。每個 Node.js 程序在第一次取用時才建立並共用 Adapter，啟動時僅驗證本地設定。現有路由與 Worker 繼續使用 BYOK。
- **回覆格式限制**：`LlmCompletionInput.jsonSchema` 只有 Google 轉接層會送（`responseJsonSchema`），OpenAI / Anthropic 仍靠 prompt。schema 手寫在各 prompt 檔（`CANDIDATE_WORDS_JSON_SCHEMA`、`WORD_ENTRIES_JSON_SCHEMA`、`CARD_ADJUSTMENT_JSON_SCHEMA`），只用 Gemini 文件列出的關鍵字（沒有 `minLength`、`maxLength`），長度與清理仍交給 Zod；解析器視為選填的欄位不放進 `required`。`gender` 要寫成 `type: ['string', 'null']` 並把 `null` 放進 `enum`：用 gemini-2.5-flash 實測，單純的字串 enum 會讓動詞、副詞也被填上性別（`anyOf` 加 `null` 型別也擋不住）。改 Zod schema 時要同步這裡，測試會檢查 enum 與必填欄位。
- **逾時與重試**：每個轉接層只留一層重試，`attempts` 就是總嘗試次數（預設 3；互動式呼叫傳 1）。OpenAI / Anthropic 關掉 SDK 內建重試（`maxRetries: 0`），改在每次請求依 `attempts` 設定；Google 的 SDK 本身不重試，仍走 `retry.ts`。每次嘗試預設最多 45 秒（`shared/llm/limits.ts`），呼叫端可用 `timeoutMs` 縮短（例句補齊 25 秒，要小於前端等待的 30 秒）。每日生成依要的字數放大：`dailyWordsBudget(count)`（`prompts/dailyWords.ts`）同時給回覆上限（`maxTokens`，每字 250 token）與每次嘗試的時間（每字多 2 秒），因為單字越多，回覆越長、也越久。Anthropic 的 API 一定要設 `max_tokens`，預設 2048，回覆被它截斷（`stop_reason: 'max_tokens'`）時 adapter 丟 `LlmOutputTruncatedError`，對外是 424 `LLM_INVALID_RESPONSE`，不把半截 JSON 往下傳。TTS 每次請求 8 秒。新增呼叫外部服務的程式要設逾時，且不要在 SDK 內建重試之上再疊一層。
- **Prisma Client 實例化**：Prisma 7 強制使用 driver adapter。**所有** `new PrismaClient()` 呼叫（`prisma.plugin.ts`、`worker.ts`、`prisma/seed.ts`，以及 `scripts/audit-audio.ts`、`scripts/backfill-pt-gender.ts`）都必須傳入 `new PrismaPg({ connectionString: ... })`，且 `DATABASE_URL` 來源是 `prisma.config.ts`（migrate / seed）或 `env.DATABASE_URL`（runtime / 腳本）。
- **每日單字生成**：改動 `generation.service.ts` 前先讀 [generation.md](./generation.md)，守住其中的順序與不變量。
- **TTS 音檔**：一律經 `modules/audio/audio.service.ts` 的 `ensureAudio()`，不要直接呼叫 TTS 或 R2。
  - 流程：讀到 `audioUrl` 先以 `objectExists` 驗證 R2 上真的有（被外部刪掉就清掉欄位重做）→ Redis 鎖 `tts:lock:<kind>:<id>`（TTL 30 秒、持續續期，拿不到就輪詢等對手結果，最多 20 秒）→ 以 `buildAudioKey(kind, languageCode, text)` 算 content-addressed key，R2 已有就只回寫 URL，沒有才呼叫 `shared/tts` 合成並 `uploadAudio`。
  - key 為 `audio/<kind>/<語言代碼>/<hash>.mp3`，不含語音版本。音檔快取一年，同一個 key 換了內容瀏覽器仍播舊的，且 `ensureAudio` 見 R2 已有同 key 就只回寫 URL、不會重新合成，所以只改 `google.ts` 的 `VOICE_MAP`（或只清 `audioUrl`）換不掉既有音檔。
  - 換某語言的語音時，要讓新音檔落在新的 key（目前只有改語言代碼會做到，例如 `pt` → `pt-PT`），再搭配一個清掉該語言 `audioUrl` 的 migration（前端拿到已存的網址會直接播，不會再問後端）。同一代碼換語音所需的 key 區隔機制尚未實作，遇到時再於 `r2.ts` 設計並更新本條，不要預先加。
  - 代碼改名後，舊 key（例如 `audio/lemma/pt/pt-PT/`）仍被既有卡片引用，`audit:audio` 與 `prune:audio:lang` 對舊代碼的前綴要先確認沒有卡片引用再清。
  - 單字音檔唸的是「冠詞 + 單字」（如 `die Stadt`、`a palavra`），冠詞來自 `shared/languages/articles.ts` 的 `genderArticle()`，與卡片 DTO 的 `article` 是同一份。
  - 例句會被 LLM 重新生成，其音檔不會去重；刪音檔或換語言時用 [setup-and-commands.md](./setup-and-commands.md) 的維護腳本清孤兒。
  - 本機 dev 與正式環境用不同 R2 bucket（設在各自的 `.env`），避免 dev 播放產生的例句音檔污染正式桶。
- **快取**：`/cards/due` 有 60 秒 Redis 快取、`/cards/:id` 用 ETag；任何會改變到期清單的寫入（`POST /reviews`、生成、補例句、改語言或待複習上限）成功後，要呼叫 `shared/cache/dueCards.ts` 的 `invalidateDueCards()`：它只把該使用者的版本號加一，舊快取靠 TTL 過期，不要用 `redis.keys` 找出來刪。讀寫快取的 key 一律用 `dueCardsCacheKey()`，且要在查資料庫**之前**取得。

## 啟用與新增語言

- `Language.code` 是多張資料表的外鍵；更名時須同時處理未設外鍵的 `DailyGenerationLog.languageCode`，避免每日生成紀錄與實際語言代碼不一致。語言代碼與變體規則見 [learning.md](./learning.md)。
- **開關在資料庫**：`Language.enabled`。啟用或停用只要改這個欄位（例：`UPDATE "Language" SET enabled = true WHERE code = 'fr';`），不用改程式碼或重新部署。`prisma/seed.ts` 每次啟動只補缺的語言，**不會**覆蓋既有列的 `enabled`。
- **停用的效果**：目標語言被停用的使用者，每日排程會跳過他們；`POST /generate/today`、`POST /generate/more` 回 400 `TARGET_LANGUAGE_DISABLED`；`GET /generate/status` 的 `targetLanguageEnabled` 為 `false`，Dashboard 據此提示並停用生成按鈕。既有卡片仍可複習。設定頁會保留使用者目前的選項並標示「未開放」；只有「改變」目標語言時才要求該語言已啟用。
- **`Gender` 是語法性別，不是冠詞**：所有語言共用 `MASCULINE` / `FEMININE` / `NEUTER`（德文 `der` / `die` / `das` 對應這三個值），冠詞由 `shared/languages/articles.ts` 依「語言＋性別」查表。
- **新增一個語言要補**：`shared/llm/prompts/dailyWords.ts` 的 `LEMMA_CONVENTIONS`（去冠詞與性別對應、prompt 規則）、`shared/languages/articles.ts`（顯示與發音的冠詞）、`shared/tts/adapters/google.ts` 的 `VOICE_MAP`，以及 `Language` 資料列。有多種變體的語言要在 `shared/languages/varieties.ts` 指定教哪一種，和語音一致（`pt-PT` 是葡萄牙的葡語）。目前 `de-DE`、`pt-PT`、`fr-FR`、`es-ES` 有冠詞規則；`ja-JP`、`zh-TW`、`en-US` 沒有，也不需要。
- 法文名詞以母音或不送氣的 h 開頭時，冠詞是 `l'`（`l'eau`、`l'homme`），送氣 h（`le haricot`）則保留 `le` / `la`；規則與送氣 h 清單在 `articles.ts`，冠詞與單字的組合（`l'` 後不加空格）用同一份的 `withArticle()`，音檔文字也走它。`l'` 開頭的詞條存進資料庫時沒有性別，陰陽性由 LLM 的 `gender` 欄位決定。西班牙文用 `el` 的陰性名詞（`agua`）目前仍顯示 `la`。

## 後端 API 權限矩陣

限流數值集中在 `config/rate-limit.config.ts`，對照表見 [security.md](./security.md)，此處不重複。

| Method | 路徑 | 需登入 | 備註 |
|---|---|---|---|
| POST | `/auth/google` | ❌ | Google ID Token 登入；可帶 `timezone`，僅新帳號建立時採用（無效值忽略） |
| POST | `/auth/refresh` | ❌（需 cookie） | Refresh rotation |
| POST | `/auth/logout` | ✅ | 撤銷 refresh token |
| GET | `/me` | ✅ | 個人資料 |
| PATCH | `/me` | ✅ | `displayName`、`timezone` |
| GET | `/me/settings` | ✅ | 學習偏好 |
| PATCH | `/me/settings` | ✅ | 目標語言、CEFR、每日新詞數、待複習上限、LLM 偏好、主題；`nativeLanguageCode` 與 `uiLanguage` 只接受固定值 `zh-TW` / `ZH_TW`（其他值回 400，同值相容）。目標語言不可**變更為** `zh-TW`，且變更目標或母語後兩者不得相同（400）；只檢查有變更的欄位，所以已在學中文的舊帳號仍可儲存其他設定。`GET` 的回應不收緊，舊帳號可能仍是 `en-US` / `EN` |
| GET | `/me/llm-keys` | ✅ | 回傳 masked 指紋 |
| PUT | `/me/llm-keys/:provider` | ✅ | `provider` ∈ {OPENAI, ANTHROPIC, GOOGLE} |
| DELETE | `/me/llm-keys/:provider` | ✅ | — |
| GET | `/languages` | ✅ | 全部語言，已啟用的排前面（`enabled` 欄位區分） |
| GET | `/cards/today` | ✅ | 今日碰過的卡（當日生成卡組 ∪ 使用者時區當天已複習的卡，無論是否到期）；練習模式用 |
| GET | `/cards/due` | ✅ | 到期卡，上限為 `UserSettings.maxDueCards`；60 秒 Redis 快取 |
| GET | `/cards/:id` | ✅ | 單卡，支援 ETag 304 |
| POST | `/cards/:id/examples/ensure` | ✅ | 即時補齊該卡在使用者 CEFR + 母語下缺的例句／翻譯；用請求者自己的 BYOK；同一張卡同時請求回 409 `EXAMPLES_GENERATION_IN_PROGRESS`（Redis 鎖，TTL 60 秒、持續續期），LLM 失敗回 424（`LLM_RATE_LIMITED`、`LLM_INVALID_RESPONSE` 等） |
| POST | `/audio/lemma/:cardId` | ✅ | 確保單字音檔存在並回傳 `audioUrl`，必要時合成 |
| POST | `/audio/examples/:exampleId` | ✅ | 同上，對象為例句 |
| POST | `/reviews` | ✅ | 寫入後失效快取 |
| GET | `/reviews/logbook` | ✅ | Cursor 分頁（預設 50、上限 100），支援 rating / mode 篩選 |
| POST | `/generate/today` | ✅ | 202 Accepted 或 200（已完成）；目標語言已停用回 400 `TARGET_LANGUAGE_DISABLED` |
| POST | `/generate/more` | ✅ | 追加 N 張卡；`fillShortfall: true` 為補足，見 [generation.md](./generation.md) |
| GET | `/generate/status` | ✅ | 生成狀態 + 近期錯誤 + `targetLanguageEnabled` |
| GET | `/health` | ❌ | 健康檢查 |
| GET | `/docs` | ❌ | Swagger UI（正式環境不提供） |
