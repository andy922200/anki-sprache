# 每日單字生成

> 用途：修改 `generation.service.ts`、生成相關 worker / 路由（`/generate/*`）、補足上限或相關 Redis key 前閱讀。
>
> 相關：[backend.md](./backend.md)、[security.md](./security.md)（Rate Limit）

改動時守住以下順序與不變量：

- 每日排程只處理目標語言已啟用（`Language.enabled`）的使用者；停用語言的處理見 [backend.md](./backend.md)「啟用與新增語言」。
- 日期：`DailyGenerationLog.generationDate` 是**使用者時區**的日曆日期（以 UTC 零時儲存）。讀寫該欄位、傳 job 的 `generationDate`、組 `gen:top-ups` key 一律用 `shared/time/localDay.ts` 的 `generationDateFor` / `localDateFor`，勿用 `toISOString().slice(0, 10)` 取「今天」。
- 順序：今天已有 `DailyGenerationLog` 就直接回傳 → 先 `pickRandomCards` 從全站詞庫挑（排除使用者已有的卡，且須已有其母語翻譯與例句；上限為 `dailyNewCount`，追加則為 `count`）→ 不足才呼叫 LLM（`fillFromLlm`，最多兩輪）。
- LLM 產字分兩步（每輪最多兩次請求）：先只要單字與詞性的候選清單（`MIN_CANDIDATE_WORDS` 個，需要的字多時為每字 `CANDIDATE_WORDS_PER_NEW_WORD` 個），用資料庫濾掉使用者已有的，再只替挑中的字要翻譯、音標與例句。勿改回一次只要所需字數：模型常不理避開清單，一次要幾個字會全是已學過的。
- LLM 的回覆讀不出來（壞 JSON 或形狀不對，丟 `SyntaxError`）時，`requestJson` 立刻再問一次；兩次都記 `LlmUsageLog`。請求本身失敗（網路、金鑰、額度）不在這裡重試。
- LLM 提的字只在「使用者自己已有」時才被拒；全站已有但使用者沒有的字會沿用並補翻譯 / 例句（`backfillCard`）。prompt 不帶詞庫，靠事後比對。
- 不值得做成卡的候選字在程式裡濾掉（prompt 也要求過，但模型不一定照做）：冠詞（`pos` 為 `ARTICLE`）直接跳過、不算被拒；葡、西文的形容詞與感嘆詞，使用者已有另一個性別的字形（`obrigado` / `obrigada`）視為已學過。規則在 `shared/languages/genderForms.ts`，只看 -o / -a，名詞不套用。
- 目標語言的變體（葡文只教葡萄牙的葡語）：prompt 的 `varietyLine` 會列出不能用的巴西詞與進行式寫法，但模型不一定照做，所以回覆解析時再用 `shared/languages/varieties.ts` 的 `isOffVariety` 濾一次——候選字與單字詞條是巴西詞就整筆丟掉，例句含巴西詞或 `estar` + 現在分詞就丟掉該句，單字剩不到一句也丟掉；補例句（`ensureCardExamples`）同樣濾掉，濾完沒有就回 `LLM_INVALID_RESPONSE`。要新增禁用詞請改 `BRAZILIAN_WORDS` 並補測試。IPA 在 prompt 中要求用里斯本的發音；回覆解析時再經 `shared/languages/ipa.ts` 的 `refineIpa`（葡語）：`ɣ`/半形 `g` 統一成 `ɡ`、`ɫ` 成 `l`、去音節點，並檢查 IPA 的輔音符號在拼寫裡有對應字母（例如 `comboio` 不能有 `l`），不符就把該詞條的 `ipa` 設成 `null`（詞條其餘照存）。母音錯誤抓不到；要新增語言的規則就在 `IPA_RULES` 加一項並補測試。
- 母語的寫法（中文翻譯要是台灣的正體中文，不是粵語）：模型偶爾會把翻譯寫成粵語（「你住喺邊度？」），回覆解析時用 `shared/languages/nativeWriting.ts` 的 `isOffNativeWriting` 濾一次——含粵語專用字（`喺嘅咗冇哋啲佢` 等、`幾多`、非「關係」的 `係`）的例句翻譯就丟掉該句，單字詞條的翻譯是粵語或沒剩例句就整筆丟掉；補例句（`ensureCardExamples`）同樣濾掉，濾完沒有就回 `LLM_INVALID_RESPONSE`。只擋粵語專用字，不認得的亂字（如 `Ondeetas`）抓不到。
- 一張都湊不到須丟 `NoNewWordsError` 且**不寫空的今日記錄**（否則今天會被誤判為已完成）；worker 以 `UnrecoverableError` 不自動重試。
- 避開清單：候選清單那次請求的 `Avoid these lemmas` 帶最近被拒的字（Redis，最多 `MAX_REJECTED_WORDS_TO_AVOID`）與使用者在目標語言已有的字（最新的優先，最多 `MAX_LEARNED_WORDS_TO_AVOID`）。它只用來減少浪費的候選字，把關靠資料庫比對。
- 回報給頁面的被拒字最多 `MAX_LEARNED_WORDS_SHOWN` 個（確認框會全部列出），Redis 仍記全部。
- 每小時的 fan-out 用 BullMQ Job Scheduler `daily-fanout` 註冊（`scheduleDailyFanout()`）。排程存在 Redis、跨部署保留，所以 worker 啟動時會移掉該佇列上的其他排程；改排程 id 不必另外清理。
- 每日自動排程（fan-out）排的工作帶 `automatic: true`，並有 3 次重試、指數退避（5 分鐘起）。自動工作遇到「LLM 只回已有的字」時，前幾次直接重試；只有最後一次失敗才記連續湊不滿與 `gen:no-new-words`。使用者按鈕觸發的工作不這樣重試（`isAutomaticRetryPending()`），由頁面詢問。
- 佇列選項（重試、清理完成的工作）集中在 `bullmq.plugin.ts` 的 `JOB_DEFAULTS`，API 與 worker 建立同名佇列時都要用，否則 worker 排的工作沒有重試、完成的也不清（Redis 為 noeviction）。
- 強制重新產生（`POST /generate/today?force=true`）：路由**不刪任何東西**，只排帶 `replace: true` 的工作；worker 在新卡組寫入成功的同一個 transaction 裡，才刪舊的 NEW 狀態與舊 log（已複習過的卡片保留），舊卡組的卡片不會被重新挑到。所以生成失敗時舊卡組原封不動。代價：重新產生期間 `/generate/status` 仍回舊卡組的 `done: true`，前端要等到出現不在舊卡組裡的卡片才算完成（`useDailyGeneration`）；失敗時 `/generate/status` 在「已有卡組、沒有工作在跑」下也會帶最近一小時的失敗原因（`lastError`），前端才能顯示錯誤而不是一直轉。
- 湊不滿的補足：前端確認後走 `POST /generate/more` 帶 `fillShortfall: true`，每天最多 `MAX_DAILY_TOP_UPS` 次（`limits.config.ts`），超過回 409 `TOP_UP_LIMIT`；一般的「追加」不計入。名額要**先佔再放行**（`spendQuota()` 原子遞增），之後沒排入工作就 `decr` 退回，不要改回先讀剩餘次數再遞增。
- 同時執行：追加工作要在**取得鎖之後**才讀今日記錄，否則會用舊的 `cardIds` 蓋掉前一個工作加的卡；單字卡全站共用，建立時撞唯一鍵（`P2002`）代表別人的工作剛建好，重查後沿用，不要讓整個工作失敗。唯一鍵 `(languageCode, lemma, partOfSpeech)` 在資料庫是 `NULLS NOT DISTINCT`（沒有詞性的字也唯一）；Prisma schema 表達不了，重建這個索引的 migration 要自己補上。
- Redis key（皆為短期暫存）：`gen:no-new-words:<userId>`（1 小時，供 UI 詢問重試，每次請求前清除）、`gen:recent-rejected-lemmas:<userId>`（24 小時，被拒的字，以被拒時間為分數的 sorted set；下次請求把最新的 `MAX_REJECTED_WORDS_TO_AVOID` 個帶入 prompt 避開）、`gen:top-ups:<userId>:<date>`（補足次數，`<date>` 為使用者當地日期）、`gen:short-streak:<userId>`（連續湊不滿次數，達 `SHORT_STREAK_HINT_THRESHOLD` 時 `/generate/status` 回 `suggestHigherLevel`，Dashboard 提示調高 CEFR）。
