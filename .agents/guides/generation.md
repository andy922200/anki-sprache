# 每日單字生成

> 用途：修改 `generation.service.ts`、生成相關 worker / 路由（`/generate/*`）、補足上限或相關 Redis key 前閱讀。
>
> 相關：[backend.md](./backend.md)、[security.md](./security.md)（Rate Limit）

改動時守住以下順序與不變量：

- 首頁的「今日新字」按鈕送出 `POST /generate/today`。登入、首頁載入、到期複習、Practice 與狀態輪詢只查既有資料。
- 日期：`DailyGenerationLog.generationDate` 是**使用者時區**的日曆日期（以 UTC 零時儲存）。讀寫該欄位、傳 job 的 `generationDate`、組 `gen:top-ups` key 一律用 `shared/time/localDay.ts` 的 `generationDateFor` / `localDateFor`，勿用 `toISOString().slice(0, 10)` 取「今天」。
- 今日已有卡組就回傳。新工作先從共用詞庫挑有母語翻譯與例句的未學卡，缺額才取得 Managed Adapter，最多兩輪。LLM 或素材不足時配發已驗證的卡並標記 `short`。零張時不建立生成紀錄，資料庫錯誤照常失敗。
- LLM 產字分兩步（每輪最多兩次請求）：先只要單字與詞性的候選清單（`MIN_CANDIDATE_WORDS` 個，需要的字多時為每字 `CANDIDATE_WORDS_PER_NEW_WORD` 個），用資料庫濾掉使用者已有的，再只替挑中的字要翻譯、音標與例句。勿改回一次只要所需字數：模型常不理避開清單，一次要幾個字會全是已學過的。
- JSON 語法與既有的外層格式錯誤最多重問一次。個別詞條無效時略過。截斷及安全閥拒絕在解析前結束。
- LLM 提的字只在「使用者自己已有」時才被拒；全站已有但使用者沒有的字會沿用並補翻譯 / 例句（`backfillCard`）。prompt 不帶詞庫，靠事後比對。
- 不值得做成卡的候選字在程式裡濾掉（prompt 也要求過，但模型不一定照做）：冠詞（`pos` 為 `ARTICLE`）直接跳過、不算被拒；葡、西文的形容詞與感嘆詞，使用者已有另一個性別的字形（`obrigado` / `obrigada`）視為已學過。規則在 `shared/languages/genderForms.ts`，只看 -o / -a，名詞不套用。
- 目標語言的變體（葡文只教葡萄牙的葡語）：prompt 的 `varietyLine` 會列出不能用的巴西詞與進行式寫法，但模型不一定照做，所以回覆解析時再用 `shared/languages/varieties.ts` 的 `isOffVariety` 濾一次——候選字與單字詞條是巴西詞就整筆丟掉，例句含巴西詞或 `estar` + 現在分詞就丟掉該句，單字剩不到一句也丟掉；補例句（`ensureCardExamples`）同樣濾掉，濾完沒有就回 `LLM_INVALID_RESPONSE`。要新增禁用詞請改 `BRAZILIAN_WORDS` 並補測試。IPA 在 prompt 中要求用里斯本的發音；回覆解析時再經 `shared/languages/ipa.ts` 的 `refineIpa`（葡語）：`ɣ`/半形 `g` 統一成 `ɡ`、`ɫ` 成 `l`、去音節點，並檢查 IPA 的輔音符號在拼寫裡有對應字母（例如 `comboio` 不能有 `l`），不符就把該詞條的 `ipa` 設成 `null`（詞條其餘照存）。母音錯誤抓不到；要新增語言的規則就在 `IPA_RULES` 加一項並補測試。
- 母語的寫法（中文翻譯要是台灣的正體中文，不是粵語）：模型偶爾會把翻譯寫成粵語（「你住喺邊度？」），回覆解析時用 `shared/languages/nativeWriting.ts` 的 `isOffNativeWriting` 濾一次——含粵語專用字（`喺嘅咗冇哋啲佢` 等、`幾多`、非「關係」的 `係`）的例句翻譯就丟掉該句，單字詞條的翻譯是粵語或沒剩例句就整筆丟掉；補例句（`ensureCardExamples`）同樣濾掉，濾完沒有就回 `LLM_INVALID_RESPONSE`。只擋粵語專用字，不認得的亂字（如 `Ondeetas`）抓不到。
- 完全無可用素材時以安全 LLM 錯誤或 `NoNewWordsError` 結束工作，避免留下空卡組或排入自動重試。
- 避開清單：候選清單那次請求的 `Avoid these lemmas` 帶最近被拒的字（Redis，最多 `MAX_REJECTED_WORDS_TO_AVOID`）與使用者在目標語言已有的字（最新的優先，最多 `MAX_LEARNED_WORDS_TO_AVOID`）。它只用來減少浪費的候選字，把關靠資料庫比對。
- 回報給頁面的被拒字最多 `MAX_LEARNED_WORDS_SHOWN` 個（確認框會全部列出），Redis 仍記全部。
- Force 只有新卡組達到每日目標且至少和原卡組一樣多時才替換。以舊 log ID 和卡片陣列做交易條件。移除舊卡狀態須同時符合 NEW、無學習進度及無複習紀錄，交由 PostgreSQL 在寫入時檢查。
- 補足帶 `fillShortfall: true`，每天最多三次。一般追加與補足各自去重。已確認未排入時退回同一視窗的配額，結果不確定時保留預扣。
- 每日、Force、追加及補足共用使用者鎖。Job 保存日期、語言與卡組快照，先查已提交的結果才決定是否再次生成。共用詞庫保留資料庫唯一鍵與 P2002 衝突後重查。
- Redis key（皆為短期暫存）：`gen:no-new-words:<userId>`（1 小時，供 UI 詢問重試，每次請求前清除）、`gen:recent-rejected-lemmas:<userId>`（24 小時，被拒的字，以被拒時間為分數的 sorted set；下次請求把最新的 `MAX_REJECTED_WORDS_TO_AVOID` 個帶入 prompt 避開）、`gen:top-ups:<userId>:<date>`（補足次數，`<date>` 為使用者當地日期）、`gen:short-streak:<userId>`（連續湊不滿次數，達 `SHORT_STREAK_HINT_THRESHOLD` 時 `/generate/status` 回 `suggestHigherLevel`，Dashboard 提示調高 CEFR）。

`GET /generate/status?jobId=…` 只回傳當前登入者的工作結果。收到無工作 ID 的 `409 GENERATION_IN_PROGRESS` 時，前端輪詢並更新卡組，以中性提示說明已有工作，避免把另一個工作的結果顯示為本次成功或接續補足確認。舊排程切換見 [部署指南](./deployment.md)。
