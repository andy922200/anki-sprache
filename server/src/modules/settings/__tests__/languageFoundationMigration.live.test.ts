import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { PrismaClient } from '@/generated/prisma/client.js'
import {
  ADMIN_URL,
  createMigrationSandbox,
  findMigration,
} from '../../../shared/__tests__/migrationSandbox.js'

// 實際連 Postgres：繁中語言代碼 `zh` 改為 `zh-TW`（含既有資料的外鍵連動），新帳號預設改為繁中。
// 預設跳過，用 `pnpm test:migration` 執行（方式見 genderMigration.live.test.ts）。
const TARGET_SUFFIX = '_zh_tw_language_code'

interface SettingsRow {
  userId: string
  targetLanguageCode: string
  nativeLanguageCode: string
  uiLanguage: string
  updatedAt: Date
}

describe.skipIf(!ADMIN_URL)('Traditional Chinese language code (live Postgres)', () => {
  const sandbox = createMigrationSandbox()
  beforeAll(() => sandbox.setup())
  afterAll(() => sandbox.teardown())

  async function seedUser(
    db: PrismaClient,
    id: string,
    settings: { native: string; ui: string; target: string },
  ): Promise<void> {
    await db.$executeRawUnsafe(
      `INSERT INTO "User" (id, email, "displayName", "updatedAt")
       VALUES ($1, $2, 'n', now())`,
      id,
      `${id}@example.test`,
    )
    await db.$executeRawUnsafe(
      `INSERT INTO "UserSettings" ("userId", "targetLanguageCode", "nativeLanguageCode", "uiLanguage", "updatedAt")
       VALUES ($1, $2, $3, $4::"UiLanguage", now())`,
      id,
      settings.target,
      settings.native,
      settings.ui,
    )
  }

  const settingsOf = (db: PrismaClient) =>
    db.$queryRawUnsafe<SettingsRow[]>(
      `SELECT "userId", "targetLanguageCode", "nativeLanguageCode", "uiLanguage"::text AS "uiLanguage", "updatedAt"
       FROM "UserSettings" ORDER BY "userId"`,
    )

  async function prepare() {
    const target = findMigration(TARGET_SUFFIX)
    expect(target, `找不到以 ${TARGET_SUFFIX} 結尾的 migration`).toBeDefined()

    const scratch = await sandbox.createDatabase()
    scratch.deployBefore(TARGET_SUFFIX)
    await scratch.db.$executeRawUnsafe(
      `INSERT INTO "Language" (code, name, "nativeName") VALUES
         ('de', 'German', 'Deutsch'), ('en', 'English', 'English'), ('zh', 'Chinese', '中文')
       ON CONFLICT (code) DO NOTHING`,
    )
    return scratch
  }

  it('moves accounts on the old code to zh-TW and touches nothing else', async () => {
    const { db, deployBefore: deployThroughHistory } = await prepare()
    await seedUser(db, 'u-en', { native: 'en', ui: 'EN', target: 'de' })
    await seedUser(db, 'u-zh-en', { native: 'zh', ui: 'EN', target: 'de' })
    await seedUser(db, 'u-zh', { native: 'zh', ui: 'ZH_TW', target: 'en' })
    const before = await settingsOf(db)

    deployThroughHistory('_region_language_codes')

    const renamed = (row: SettingsRow): SettingsRow =>
      row.nativeLanguageCode === 'zh' ? { ...row, nativeLanguageCode: 'zh-TW' } : row
    expect(await settingsOf(db)).toEqual(before.map(renamed))
  })

  it('moves translations of both kinds to zh-TW and keeps every row', async () => {
    const { db, deployBefore: deployThroughHistory } = await prepare()
    await db.$executeRawUnsafe(
      `INSERT INTO "VocabularyCard" (id, "languageCode", lemma, "partOfSpeech", "cefrLevel", "updatedAt")
       VALUES ('c1', 'de', 'Haus', 'NOUN'::"PartOfSpeech", 'A1', now())`,
    )
    await db.$executeRawUnsafe(
      `INSERT INTO "CardTranslation" (id, "cardId", "nativeLanguageCode", translation)
       VALUES ('t-zh', 'c1', 'zh', '房子'), ('t-en', 'c1', 'en', 'house')`,
    )
    await db.$executeRawUnsafe(
      `INSERT INTO "ExampleSentence" (id, "cardId", "cefrLevel", text) VALUES ('e1', 'c1', 'A1', 'Das Haus.')`,
    )
    await db.$executeRawUnsafe(
      `INSERT INTO "ExampleSentenceTranslation" (id, "exampleId", "nativeLanguageCode", translation)
       VALUES ('et-zh', 'e1', 'zh', '這房子。'), ('et-en', 'e1', 'en', 'The house.')`,
    )

    deployThroughHistory('_region_language_codes')

    const cardTranslations = await db.$queryRawUnsafe<{ id: string; code: string }[]>(
      `SELECT id, "nativeLanguageCode" AS code FROM "CardTranslation" ORDER BY id`,
    )
    expect(cardTranslations).toEqual([
      { id: 't-en', code: 'en' },
      { id: 't-zh', code: 'zh-TW' },
    ])
    const exampleTranslations = await db.$queryRawUnsafe<{ id: string; code: string }[]>(
      `SELECT id, "nativeLanguageCode" AS code FROM "ExampleSentenceTranslation" ORDER BY id`,
    )
    expect(exampleTranslations).toEqual([
      { id: 'et-en', code: 'en' },
      { id: 'et-zh', code: 'zh-TW' },
    ])
  })

  it('renames the language row, keeps the others, and keeps the foreign key', async () => {
    const { db, deployBefore: deployThroughHistory } = await prepare()
    deployThroughHistory('_region_language_codes')

    const languages = await db.$queryRawUnsafe<{ code: string }[]>(
      `SELECT code FROM "Language" ORDER BY code`,
    )
    expect(languages.map((l) => l.code)).toEqual(['de', 'en', 'pt', 'zh-TW'])
    await seedUser(db, 'u-ok', { native: 'zh-TW', ui: 'ZH_TW', target: 'de' })
    await expect(
      seedUser(db, 'u-old', { native: 'zh', ui: 'ZH_TW', target: 'de' }),
    ).rejects.toThrow()
  })

  it('does nothing to the language rows when zh-TW already exists', async () => {
    const { db, deployBefore: deployThroughHistory } = await prepare()
    await db.$executeRawUnsafe(
      `INSERT INTO "Language" (code, name, "nativeName") VALUES ('zh-TW', 'Chinese (Traditional)', '繁體中文')`,
    )

    deployThroughHistory('_region_language_codes')

    const languages = await db.$queryRawUnsafe<{ code: string }[]>(
      `SELECT code FROM "Language" ORDER BY code`,
    )
    expect(languages.map((l) => l.code)).toEqual(['de', 'en', 'pt', 'zh', 'zh-TW'])
  })

  it('gives a new account the Traditional Chinese defaults', async () => {
    const { db, deployBefore: deployThroughHistory } = await prepare()
    deployThroughHistory('_region_language_codes')

    await db.$executeRawUnsafe(
      `INSERT INTO "User" (id, email, "displayName", "updatedAt") VALUES ('u-new', 'new@example.test', 'n', now())`,
    )
    await db.$executeRawUnsafe(
      `INSERT INTO "UserSettings" ("userId", "targetLanguageCode", "updatedAt") VALUES ('u-new', 'de', now())`,
    )

    const [row] = await settingsOf(db)
    expect(row).toMatchObject({ nativeLanguageCode: 'zh-TW', uiLanguage: 'ZH_TW' })
  })

  it('changes only the two column defaults', async () => {
    const { db, deployBefore: deployThroughHistory } = await prepare()
    const defaults = () =>
      db.$queryRawUnsafe<{ column_name: string; column_default: string | null }[]>(
        `SELECT column_name, column_default FROM information_schema.columns
         WHERE table_name = 'UserSettings' ORDER BY column_name`,
      )
    const before = await defaults()
    expect(before.find((c) => c.column_name === 'nativeLanguageCode')?.column_default).toBe(
      "'en'::text",
    )

    deployThroughHistory('_region_language_codes')
    const after = await defaults()

    expect(after.filter((c, i) => c.column_default !== before[i]?.column_default)).toEqual([
      { column_name: 'nativeLanguageCode', column_default: "'zh-TW'::text" },
      { column_name: 'uiLanguage', column_default: `'ZH_TW'::"UiLanguage"` },
    ])
  })
})
