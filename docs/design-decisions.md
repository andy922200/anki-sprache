# 設計決策紀錄

> 精簡 ADR：記錄跨版本的設計理由、替代方案與 DB 影響。歷史決策保留，只更新狀態或新增取代它的決策，不改寫當時的理由。現況規範見 [`.agents/guides/`](../.agents/guides/)。

## DD-001 — 語言基礎：母語與介面語系固定為繁體中文

- 狀態：Accepted（2026-12-17 完成發版前唯讀稽核，摘要見 [PR #26](https://github.com/andy922200/anki-sprache/pull/26)；發版 PR 已合併，部署後複查紀錄待補）
- 日期與版本：2026-12-16；目標 v1.5.0（規劃標籤，實際版號由發版流程決定）
- Context：初期只服務繁體中文學習者。實作前母語與介面語系可由使用者自選：新帳號在 `server/src/modules/auth/auth.service.ts` 被寫成 `en`、schema default 為 `en` / `EN`；`PATCH /me/settings` 只檢查語言存在；後端沒有「目標語言不得等於母語」的檢查（繁中語言列在 seed 為啟用，可被選為目標）。
- Decision：後端固定母語 `zh-TW`（`Language.code`，原為 `zh`，一併改成帶地區的形式，理由見 DD-002）、介面語系 `ZH_TW`，前端固定 `zh-TW`。`PATCH /me/settings` 對這兩欄只接受固定值（同值相容）；目標語言不可變更為 `zh-TW`，且變更後目標不得等於母語。前端移除母語與介面語系的選項，也不再送出這兩欄。保留 `Language`、兩張翻譯表、vue-i18n 與 `en.json`。
- Rationale：降低素材與設定的複雜度，同時不拆掉日後開放英文介面或多母語所需的資料模型。
- Alternatives：
  - 刪除 `en.json` 或翻譯表：不可逆，且日後要重做；不採用。
  - 以 feature flag 切換：沒有第二種需求，違反專案「不為未存在需求加開關」的規則；不採用。
  - 加 CHECK constraint：既有 `en` 資料列會使其失敗；`NOT VALID` 又會讓舊帳號更新任何欄位都被擋；本期以 default 加服務端檢查為主；不採用。
  - 只靠前端隱藏選項：直接呼叫 API 即可繞過；不採用。
- Consequences：
  - 英文使用者不能再自選母語或介面；新增 UI 字串仍須同步維護 `en.json`。
  - 舊帳號若仍存 `en` / `EN`，介面會變成繁中、翻譯可能缺漏（畫面空白，由使用者自己的 LLM 設定補齊）；`GET` 不會因此失敗。
  - app（Cloudflare Pages）與 server（deploy workflow）分開部署，瀏覽器也可能快取舊頁面，存在下列組合：

    | 組合 | 行為 |
    |---|---|
    | 新 app + 舊 server | 安全：前端不送這兩欄，舊 server 本來就接受缺欄位 |
    | 舊 app + 新 server，資料未更新（`en` / `EN` 帳號） | 每次儲存設定都被拒絕（舊頁面整包送出）；舊頁面仍會把介面切成英文 |
    | 舊 app + 新 server，資料已是 `zh-TW` / `ZH_TW` | 儲存成功 |
    | 新 app + 新 server，資料未更新 | 不會被拒絕，但介面變繁中、翻譯仍是英文 |

    因此發版前提是稽核確認沒有非 `zh` 或 `zh-TW` 與 `ZH_TW` 的帳號。
- DB Impact：一支 migration（[`20261216160124_zh_tw_language_code`](../server/prisma/migrations/20261216160124_zh_tw_language_code/migration.sql)），做兩件事：(1) 把 `Language` 的 `zh` 列改名為 `zh-TW`（沒有 `zh` 或已有 `zh-TW` 時不動）。`Language.code` 的外鍵本來就是 `ON UPDATE CASCADE`，所以 `UserSettings`（目標與母語）、`VocabularyCard`、兩張翻譯表會一起更新，沒有列被刪除或重建；(2) 把 `UserSettings.nativeLanguageCode` 與 `uiLanguage` 的 default 改為 `zh-TW` / `ZH_TW`。第 (1) 項讓這支 migration 會改動既有資料，所以正式環境必須先備份（deploy workflow 已規定備份失敗即中止），並在拋棄式 Postgres 驗證過才可發版。`DailyGenerationLog` 只存目標語言，不含 `zh`，不受影響。只有 `zh` 列被改名；其他語言代碼不動。`prisma migrate deploy` 在 server 容器啟動時自動執行，無法 dry-run 或逐群批准；若稽核發現需要改使用者設定（例如 `en` 帳號），另寫經批准的腳本（預設 dry-run）。回退：以新的反向 migration 把 `zh-TW` 改回 `zh`、default 改回，不改歷史 migration；僅回滾 server 映像而不回滾 migration 時，舊程式會找不到 `zh` 列而失敗，必須連同反向 migration 一起回退。
- Validation：
  - 已執行：server 與 app 的 typecheck、lint、format、單元測試；對本機拋棄式 Postgres 執行 `test:migration`（`zh` 改名後設定與兩種翻譯都跟著搬、其他列不變、已有 `zh-TW` 時不動、新列取得新預設、外鍵保留）。
  - 瀏覽器：登入頁在殘留 `localStorage.uiLanguage='en'` 時仍為繁中、`<html lang>` 為 `zh-TW`（該瀏覽器本身為 `zh-TW`，英文瀏覽器只有單元測試涵蓋）。
  - 後續：2026-12-17 的發版前唯讀稽核結果與登入後瀏覽器驗證見 [PR #26](https://github.com/andy922200/anki-sprache/pull/26)；部署後複查紀錄未在該 PR 中列出。
  - 稽核 SQL 在本機拋棄式 Postgres 以合成資料驗證過，遷移前（資料為 `zh`）與遷移後（`zh-TW`）各跑一次皆成功，因此稽核與部署後複查可用同一份；另有一項檢查確認 `Language` 在遷移前沒有 `zh-TW`，否則改名會被跳過。
  - 合併發版 PR 前須有當日的稽核結果與使用者明確同意，發版後立即重跑一次使用者分布查詢（舊程式在發版前仍會建立 `en` / `EN` 帳號）。
- Revisit：決定開放英文介面或其他母語時；屆時以新的 DD 取代本項。
- References：[`learning.md`](../.agents/guides/learning.md)、[`backend.md`](../.agents/guides/backend.md)、[`frontend.md`](../.agents/guides/frontend.md)。

## DD-002 — 語言代碼改為帶地區的 BCP 47 形式

> 編號說明：規劃文件預留的 DD-002（Managed LLM）順延，按實際已有內容調整。

- 狀態：Accepted（程式與 migration 已實作；正式環境稽核、部署及遷移另需逐次授權）
- 日期與版本：2026-12-16；目標 v1.5.1（規劃標籤，接在 v1.5.0 之後）。實際版號由發版流程決定：只有 `refactor` / `chore` 的 commit 不會觸發發版，需至少一個 `fix` / `perf` / `feat` 標題
- Context：`Language.code` 原本是兩碼（`de en ja pt zh fr es`），同時是 6 張表的外鍵。葡萄牙文實際只教歐葡（`varieties.ts` 的提示詞、TTS `pt-PT`、IPA），但代碼 `pt` 表達不出來；使用者預計新增 `pt-BR`、`en-US`／`en-GB`、`de-DE`／`de-AT`／`de-CH` 等變體。`zh` 已隨 v1.5.0 改為 `zh-TW`（見 DD-001），其餘代碼留待 v1.5.1。
- Decision：把 `Language.code` 改為 `語言-地區` 形式，現有代碼一次對應過去，之後新增變體不再需要重新命名。對照（使用者已決定）：`pt`→`pt-PT`、`de`→`de-DE`、`en`→`en-US`、`ja`→`ja-JP`、`fr`→`fr-FR`、`es`→`es-ES`；`zh`→`zh-TW` 已併入 v1.5.0。`ja`、`fr`、`es` 目前停用、沒有資料，成本最低。
- Rationale：現在只有 5 個語言列、使用者少，改名成本最低；等加了變體之後再改，要同時處理更多列與外部參照。
- Alternatives：
  - 維持兩碼，把變體另立代碼放旁邊（`pt` 與 `pt-BR` 並存）：可行，不必遷移；但裸代碼究竟指哪個變體並不明確，`de` 與 `de-AT` 並存也一樣；不採用。
  - 另加 `variant` 欄位並把複合鍵擴到 6 張表：改動遠大於改代碼本身；不採用。
- Consequences（改動範圍，已逐項查證）：
  - **DB**：`Language` 的外鍵本來就是 `ON UPDATE CASCADE`，逐筆 `UPDATE "Language" SET code=…` 會連帶更新 `VocabularyCard`、`UserSettings`（目標與母語）、`CardTranslation`、`ExampleSentenceTranslation`。`DailyGenerationLog.languageCode` 存的是目標語言、沒有外鍵，須另外更新（否則改名當天可能重複生成）。其餘字串欄位已確認沒有語言代碼。
  - **程式**：以語言代碼為 key 的對照表與字面值——`dailyWords.ts`、`articles.ts`、`ipa.ts`、`genderForms.ts`、`varieties.ts`、`nativeWriting.ts`、TTS `google.ts`、`r2.ts`、`backfill-pt-gender.ts`、`seed.ts`；`settings.routes.ts` 的目標語言格式已在 v1.5.0 放寬為 `xx` 或 `xx-YY`，不必再改；前端兩份 i18n 的 `languages.*` key 要改名（連字號 key 可用，見 Validation）。Redis 的 due 快取 key 含語言代碼，舊 key 會自然過期，實作前再確認。
  - **音檔**：`ensureAudio` 發現已存的 URL 對應的檔案還在就直接沿用，既有音檔不會重新合成、不花 TTS 費用；新音檔改放 `audio/*/<新代碼>/`，`VOICE_FOLDERS` 的 `pt` 項目可移除。舊檔仍在 `audio/*/pt/pt-PT/`，`audit:audio` 與 `prune:audio:lang` 要留意前綴。
  - **測試**：約 16 個測試檔含舊代碼；4 支 migration live test 會套用完整 migrations，結果會隨改名 migration 改變，要逐一調整。
  - **舊頁面**：瀏覽器若還開著舊版頁面，送出的目標語言是舊代碼，會被拒絕，重新整理即可（不為此加舊代碼別名，專案規定不加相容 shim）。
- DB Impact：一支 migration，在同一交易內對照表逐筆更新 `Language.code`、更新 `DailyGenerationLog.languageCode`，（母語 default 已在 v1.5.0 設為 `zh-TW`，不必再改）。對照表是一對一的，所以回退用反向對照即可，**前提是回退前尚未新增任何新變體列**（例如 `de-AT`）。回退步驟見下方「回退」。正式環境比照 DD-001：先唯讀稽核（確認 `Language` 實際有哪些列、各語言使用者與卡片數、是否有未預期的代碼）、備份加還原演練、migration sandbox 用合成資料驗證外鍵與筆數、由你逐次批准。`prisma migrate deploy` 在 server 容器啟動時自動執行，無法 dry-run，故資料正確性要在沙盒先證明。
- Validation：
  - 已查證：以 repo 內 vue-i18n 11.4.25 實測，`t('languages.pt-PT')` 與 `t('languages.zh-TW')` 都能解析，退回英文與找不到 key 的行為正常，所以連字號 key 可直接用。v1.5.0 已用 `languages.zh-TW` 上線。
  - 已查證：BullMQ 任務資料只有 `userId`、`generationDate`、`replace`／`mode`／`count`（`generation.routes.ts`、`worker.ts`），不含語言代碼；每日 fan-out 排程只記錄名稱，所以改名前不必排空佇列。
  - 正式環境稽核與遷移尚未執行。
  - 已在拋棄式 Postgres 實測（2026-12-17）：(1) 舊映像（migrations 目錄沒有本 migration）對已套用本 migration 的資料庫執行 `prisma migrate deploy`，回報 `No pending migrations to apply` 而**不會失敗**，所以只回滾映像會正常起動、到執行期才因找不到舊代碼出錯，必須連同下方回退 SQL；(2) 回退 SQL 能把代碼與 `DailyGenerationLog` 還原；(3) 新舊碼同時存在時整體回滾、資料不變；(4) 回退後以新映像再跑 `migrate deploy` 會重新套用本 migration。

  **切換（佈署）注意**：`deploy.yml` 的 `docker compose up -d` 對 server 與 worker 是各自重建、彼此不等待，行為與「停止舊程序並等作業結束」不同：
  - server：舊容器先停（收到 SIGTERM 後停止接請求），新容器啟動時才跑 migration，所以舊版 API 不會在 migration 後寫入。
  - worker：舊容器收到 SIGTERM 後最多等 8 秒（`SHUTDOWN_DEADLINE_MS`）就結束，不會等長達數十秒的 LLM 生成；被切斷的任務由 BullMQ 當 stalled 以新程式重跑。新 worker 只依賴 postgres／redis，不等 server 的 migration，可能在 migration 完成前數秒啟動；舊 worker 也可能在 migration 後仍存活數秒。
  - 佇列中等待（waiting／delayed）的任務只有 `userId` 與日期，與語言代碼無關，不必清空；但**執行中（active）的任務**會在上述視窗內被切斷或以舊／新代碼錯配執行。
  - 因此合併發版 PR 前（需你同意）：確認 BullMQ 各佇列 active 為 0、waiting／delayed 沒有即將到點的任務，並避開使用者當地 04:00 的每日生成時段；備份成功（workflow 已擋）。不為此修改 `compose.yml` 加 worker 對 server 的依賴（server 目前沒有 healthcheck，屬額外變更），除非稽核發現視窗內確實有任務。

  **回退**（沒有現成的反向 migration 檔；不放進 `prisma/migrations/`，否則下次佈署會被當成待套用 migration）：先停 server 與 worker，在同一交易以手動 SQL 反向對照，並刪除 `_prisma_migrations` 中本 migration 的紀錄（讓日後可重新套用），再切回舊映像：

  ```sql
  BEGIN;
  DO $$
  DECLARE mapping RECORD;
  BEGIN
    FOR mapping IN SELECT * FROM (VALUES
      ('pt-PT', 'pt'), ('de-DE', 'de'), ('en-US', 'en'),
      ('ja-JP', 'ja'), ('fr-FR', 'fr'), ('es-ES', 'es')
    ) AS codes(new_code, old_code)
    LOOP
      IF EXISTS (SELECT 1 FROM "Language" WHERE code = mapping.new_code)
         AND EXISTS (SELECT 1 FROM "Language" WHERE code = mapping.old_code) THEN
        RAISE EXCEPTION 'Both old and new language codes exist: %, %', mapping.new_code, mapping.old_code;
      END IF;
      UPDATE "Language" SET code = mapping.old_code WHERE code = mapping.new_code;
      UPDATE "DailyGenerationLog" SET "languageCode" = mapping.old_code
        WHERE "languageCode" = mapping.new_code;
    END LOOP;
  END $$;
  DELETE FROM "_prisma_migrations" WHERE migration_name = '20261217120000_region_language_codes';
  COMMIT;
  ```

  回退後新增過的變體列（`de-AT` 等）不在對照內，會留在表中，需先另行處理；回退只還原代碼，不還原回退前使用者在新版產生的資料。
- Revisit：新增第一個變體語言（例如 `pt-BR`）之前必須完成；若決定改採 `variant` 欄位則取代本項。
- References：DD-001、[`learning.md`](../.agents/guides/learning.md)、`server/src/shared/languages/varieties.ts`。
