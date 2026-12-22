# 前端（app/）指引

> 用途：修改 `app/`（頁面、元件、Pinia store、i18n、Tailwind、路由）前閱讀。
>
> 相關：[code-style.md](./code-style.md)、[backend.md](./backend.md)、[security.md](./security.md)
>
> 通用 Vue 規範由 `vue-typescript-frontend` skill 提供，本專案的例外見 [AGENTS.md](../../AGENTS.md)「前端規範與專案例外」；本檔只寫專案專屬慣例。

## Vue 元件

- 僅使用 `<script setup lang="ts">`；禁用 Options API。
- props / emits 以泛型 `defineProps<T>()` / `defineEmits<T>()` 宣告。
- 樣式採 Tailwind utility-first；`<style scoped>` 只用於動畫 / transition、3D 翻牌與偽元素。
- 圖示統一使用 Unicode emoji / 符號（目前無引入 icon library）。
- 純函式放 `app/src/utils/`，依領域命名（例：`googleIdentity.ts`）。

## Tailwind 響應式斷點

- **禁用 `sm:`（≥640px）前綴。** 640px 太接近大型手機 landscape 寬度，作為 mobile / desktop 切換點容易讓人誤判：明明還是手機卻已跳成桌面版。
- 桌面 / 平板分界一律用 `md:`（≥768px，平板 portrait 起跳）；確需更細層次再用 `lg:`（≥1024px）/ `xl:`（≥1280px）。
- 例外：元件內部 size prop 名稱（如 `<AppButton size="sm">`、`AudioButton` 的 `sizeClass.sm`）的 `'sm'` 字串是設計系統尺寸命名（small / medium / large），與 RWD 斷點無關，不在此規範內。
- 不需要動 `tailwind.config` 移除 `sm` 斷點定義 — 規範以 review 為主，斷點本身保留以免外部 plugin 用到。

## i18n

- 新增 UI 字串必須同時更新 `app/src/i18n/locales/en.json` 與 `zh-TW.json`，保持鍵結構一致。
- 元件內以 `const { t } = useI18n()` 後的鍵取值，不硬寫字串（硬性禁令見 [AGENTS.md](../../AGENTS.md)）。
- 介面語系固定為 `zh-TW`（`i18n/index.ts` 直接設定，不讀 `localStorage` 或瀏覽器語言，也不隨設定 API 切換）。`en.json` 與 `fallbackLocale` 保留，避免未來開放英文介面時重建翻譯，目前不提供選擇。

## 冠詞

單字前的冠詞由後端決定：卡片 DTO 的 `article`（例：`die`、`a`、`le`、`l'`），前端直接顯示；冠詞與單字併成一行時用 `utils/article.ts` 的 `articlePrefix()`（`l'` 後不加空格），**不要**自行從 `gender` 推算，（`Gender` 是各語言共用的語法性別：`MASCULINE` / `FEMININE` / `NEUTER`，同一個值在不同語言對應不同冠詞）。新增語言的冠詞見 [backend.md](./backend.md)「啟用與新增語言」，前端不用改。

## 新增功能的既定路徑

- **新增前端頁面**：在 `app/src/pages/` 建立 `*.vue`，在 `router/index.ts` 加入路由；需要導航時同步更新 `components/layout/AppHeader.vue`。
- **頁面專屬元件**：`app/src/components/` 只放跨頁共用的元件。只有某一頁用的元件放在該頁的資料夾：`pages/<頁面>/<頁面名>.vue`（例：`Dashboard.vue`，不用 `Index.vue`，除錯與打包檔名才分得出來）與 `pages/<頁面>/components/`，測試放 `pages/<頁面>/__tests__/`；範例見 `pages/dashboard/`。其他既有頁面與元件維持原位，不為此回頭搬移。
- **新增 Pinia Store**：命名 `*.store.ts`，放 `app/src/stores/`，採 **Options Store** 風格 `defineStore('id', { state: () => ({ ... }), getters: { ... }, actions: { ... } })`：
  - `state`、actions 名稱沿用 camelCase；**`getters` 一律 UPPER_SNAKE_CASE**（如 `IS_AUTHENTICATED`、`CURRENT`），便於與 state / actions 一眼區分。
  - getter 用箭頭函式接 `state`：`IS_AUTHENTICATED: (state): boolean => !!state.accessToken`；需要交叉引用其他 getter 時才改用 `function () { return this.OTHER_GETTER }`。
  - action 內以 `this.foo` 存取 state、`this.BAR` 存取 getter；箭頭函式（如 `setTimeout` 回呼）會自動繼承外層 `this`。
  - 不得用 closure 宣告私有變數；如需「不暴露給 reactive 系統的可變值」（例如 `hydrationPromise`、`nextToastId`），請放在**模組層級**（`defineStore` 之外）。
  - 修改 store 暴露面（renaming getter / action）時，務必同步更新 `app/src/router/`、`composables/`、`pages/`、`components/` 中所有 callsite。

## 路由守衛規則

- 所有路由定義於 `app/src/router/index.ts`，`beforeEach` guard 會先 `auth.hydrate()`。
- 未標記 `meta.public: true` 的路由皆需登入；未登入會被導向 `/login?redirect=<原目標>`。
- 已登入者訪問 `/login` 會被導去 `/`。
- `hydrate()` 只有在 refresh 回 401 時才視為未登入；5xx、429、斷線會設 `auth.hydrateFailed`，guard 放行，`App.vue` 顯示「重試」畫面而不導去登入頁。
- 登入中途被伺服器判定失效（refresh 回 401）時，`auth.expire()` 會讓 `App.vue` 導向 `/login?redirect=<目前頁>`；使用者主動登出走 `auth.clear()`，不會觸發。
- 本專案**無角色分級**：所有登入使用者權限相同，無 admin 專區；資源隔離透過 `userId` 綁定完成。

## 前端頁面與子頁面

| 路徑 | 元件 | 公開 / 需登入 | 子頁面 | 主要功能 | Query / Params |
|---|---|---|---|---|---|
| `/login` | `LoginPage.vue` | 公開（`meta.public`） | — | Google Sign-In；成功後導向 `redirect` 或 `/` | `?redirect=<path>` |
| `/` | `dashboard/Dashboard.vue` | 需登入 | — | 首次載入完成前以卡片內 spinner 佔位，載入失敗顯示重試；到期卡超過單次上限時同時顯示總數與本次張數（總數讀不到時只顯示本次張數）；每日生成狀態（每 1.5 秒輪詢、最多 10 次，約 15 秒後請使用者重新整理）、按需生成按鈕、今日目標與實際產生字數、今日卡片預覽、Flip / 選擇題 / 練習模式入口、時區提示（帳號仍是 `UTC` 而瀏覽器在別的時區時，讓使用者改用瀏覽器時區或維持 UTC；選擇「維持 UTC」只在該瀏覽器的 `localStorage` 記一個旗標） | — |
| `/review` | `ReviewPage.vue` | 需登入 | — | 複習介面；支援 FSRS 正式複習與 Practice 模式；選擇題只拿有翻譯的卡當干擾選項（每題從佇列中隨機抽 3 張，作答後一律標出正解），不足 3 張時使用翻牌。正式複習只補目前顯示的卡，例句補充失敗時仍顯示既有素材；快速鍵 1–4 評分、Space / Enter 翻面（焦點在其他按鈕上時交給該按鈕）；翻牌卡背面的例句區塊點了不翻面，拖曳選字也不翻面；P 播放單字發音 | `mode=FLIP\|choice`、`practice=true` |
| `/logbook` | `LogbookPage.vue` | 需登入 | — | 複習紀錄分頁（每頁 50 筆），可按評分與模式篩選 | — |
| `/settings` | `SettingsPage.vue` | 需登入 | `/settings/api-keys` | 個人資料、目標語言（不含繁體中文）、CEFR、每日新詞數、偏好 LLM Provider + Model；母語與介面語系固定，不在此頁選擇，儲存時也不送出（主題不在此頁，由頁首與登入頁的 `ThemeToggle` 切換） | — |
| `/:pathMatch(.*)*` | `NotFoundPage.vue` | 公開 | — | 404 Fallback | — |

合計 **7 個路由**，其中 `/settings/api-keys` 為 `/settings` 的子頁面。
