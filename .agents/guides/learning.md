# 學習規則（目前已實作）

> 用途：了解產品目前服務誰、用什麼語言解釋，以及這些規則在程式的哪裡落實。只寫已實作且能由程式或測試驗證的內容；為什麼這樣決定見 [`docs/design-decisions.md`](../../docs/design-decisions.md)。

## 產品範圍

- 服務繁體中文學習者：解釋（翻譯）語言固定為繁體中文，介面語系固定為繁體中文。
- 資料層與 i18n 架構仍保留多語能力：`Language`、`CardTranslation`、`ExampleSentenceTranslation`、vue-i18n 與 `en.json` 都還在，只是產品入口不提供切換（DD-001）。

## 母語與介面語系

| 項目 | 固定值 | 落實處 |
|---|---|---|
| 母語 `UserSettings.nativeLanguageCode` | `zh-TW` | 新帳號 `auth.service.ts`；schema default；`PATCH /me/settings` 只接受 `zh-TW` |
| 後端介面語系 `UserSettings.uiLanguage` | `ZH_TW` | 同上，只接受 `ZH_TW`；enum 仍保留 `EN` 值供舊資料使用 |
| 前端 locale | `zh-TW` | `app/src/i18n/index.ts` 固定；不讀 `localStorage`、不隨設定切換 |

- 舊帳號的兩個欄位可能仍存 `en` / `EN`：`GET /me/settings` 照實回傳，前端不再依它切語系，也不再送出這兩欄。
- 目標語言不可為 `zh-TW`；目標與母語不可相同。規則細節見 [`backend.md`](./backend.md)。
- 葡萄牙文只教歐洲葡語：語言代碼 `pt` 即指歐葡，介面名稱標示「歐葡」，提示詞、TTS（`pt-PT`）與 IPA 都依此（變體規則見 [`generation.md`](./generation.md)）。繁中已是 `zh-TW`；其餘語言代碼改為帶地區的形式（`pt-PT`、`de-DE`、`en-US`…）已排入 v1.5.1，尚未實作，見 DD-002（Proposed）。目標語言代碼格式為 `xx` 或 `xx-YY`。
- 翻譯一律依母語欄位挑選，不可假設 `en`（規範見 [`AGENTS.md`](../../AGENTS.md)）。

## 複習

- 排程為 FSRS（`server/src/shared/fsrs/scheduler.ts`），模式有 FLIP 與選擇題，另有不計入 FSRS 的 Practice。使用者可見的說明見 [`README.md`](../../README.md)，API 見 [`backend.md`](./backend.md)。
