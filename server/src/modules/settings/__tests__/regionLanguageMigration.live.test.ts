import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ADMIN_URL, createMigrationSandbox } from '../../../shared/__tests__/migrationSandbox.js'

const SUFFIX = '_region_language_codes'

describe.skipIf(!ADMIN_URL)('region language migration (live Postgres)', () => {
  const sandbox = createMigrationSandbox()
  beforeAll(() => sandbox.setup())
  afterAll(() => sandbox.teardown())

  it('renames languages and all references without changing identities or audio', async () => {
    const { db, deployBefore, deployAll } = await sandbox.createDatabase()
    deployBefore(SUFFIX)
    await db.$executeRawUnsafe(`INSERT INTO "Language" (code, name, "nativeName") VALUES
      ('de', 'German', 'Deutsch'), ('en', 'English', 'English'),
      ('ja', 'Japanese', '日本語'), ('fr', 'French', 'Français'), ('es', 'Spanish', 'Español'),
      ('zh-TW', 'Chinese', '繁體中文')
      ON CONFLICT (code) DO NOTHING`)
    await db.$executeRawUnsafe(`INSERT INTO "User" (id, email, "displayName", "updatedAt") VALUES
      ('u1', 'u1@example.test', 'Test', now())`)
    await db.$executeRawUnsafe(`INSERT INTO "UserSettings" ("userId", "targetLanguageCode", "nativeLanguageCode", "updatedAt")
      VALUES ('u1', 'pt', 'en', now())`)
    await db.$executeRawUnsafe(`INSERT INTO "VocabularyCard" (id, "languageCode", lemma, "cefrLevel", "audioUrl", "updatedAt")
      VALUES ('c1', 'pt', 'casa', 'A1', 'https://example.test/audio/lemma/pt/pt-PT/old.mp3', now())`)
    await db.$executeRawUnsafe(`INSERT INTO "CardTranslation" (id, "cardId", "nativeLanguageCode", translation)
      VALUES ('t1', 'c1', 'en', 'house')`)
    await db.$executeRawUnsafe(
      `INSERT INTO "ExampleSentence" (id, "cardId", text) VALUES ('e1', 'c1', 'Casa.')`,
    )
    await db.$executeRawUnsafe(`INSERT INTO "ExampleSentenceTranslation" (id, "exampleId", "nativeLanguageCode", translation)
      VALUES ('et1', 'e1', 'en', 'House.')`)
    await db.$executeRawUnsafe(`INSERT INTO "DailyGenerationLog" (id, "userId", "generationDate", "languageCode", "cefrLevel", "cardIds")
      VALUES ('g1', 'u1', '2026-12-17', 'pt', 'A1', ARRAY['c1'])`)
    deployAll()
    expect(await db.$queryRawUnsafe(`SELECT code FROM "Language" ORDER BY code`)).toEqual(
      ['de-DE', 'en-US', 'es-ES', 'fr-FR', 'ja-JP', 'pt-PT', 'zh-TW'].map((code) => ({ code })),
    )
    expect(
      await db.$queryRawUnsafe(
        `SELECT "targetLanguageCode", "nativeLanguageCode" FROM "UserSettings"`,
      ),
    ).toEqual([{ targetLanguageCode: 'pt-PT', nativeLanguageCode: 'en-US' }])
    expect(
      await db.$queryRawUnsafe(`SELECT id, "languageCode", "audioUrl" FROM "VocabularyCard"`),
    ).toEqual([
      {
        id: 'c1',
        languageCode: 'pt-PT',
        audioUrl: 'https://example.test/audio/lemma/pt/pt-PT/old.mp3',
      },
    ])
    for (const table of ['CardTranslation', 'ExampleSentenceTranslation']) {
      expect(await db.$queryRawUnsafe(`SELECT "nativeLanguageCode" FROM "${table}"`)).toEqual([
        { nativeLanguageCode: 'en-US' },
      ])
    }
    expect(
      await db.$queryRawUnsafe(`SELECT id, "languageCode", "cardIds" FROM "DailyGenerationLog"`),
    ).toEqual([{ id: 'g1', languageCode: 'pt-PT', cardIds: ['c1'] }])
  })

  it('rolls back a log uniqueness conflict even after a language update', async () => {
    const { db, deployBefore, deployAll } = await sandbox.createDatabase()
    deployBefore(SUFFIX)
    await db.$executeRawUnsafe(`INSERT INTO "User" (id, email, "displayName", "updatedAt") VALUES
      ('u1', 'u1@example.test', 'Test', now())`)
    await db.$executeRawUnsafe(`INSERT INTO "DailyGenerationLog" (id, "userId", "generationDate", "languageCode", "cefrLevel", "cardIds") VALUES
      ('g1', 'u1', '2026-12-17', 'pt', 'A1', ARRAY[]::text[]),
      ('g2', 'u1', '2026-12-17', 'pt-PT', 'A1', ARRAY[]::text[])`)
    expect(() => deployAll()).toThrow()
    expect(
      await db.$queryRawUnsafe(`SELECT code FROM "Language" WHERE code IN ('pt', 'pt-PT')`),
    ).toEqual([{ code: 'pt' }])
    expect(
      await db.$queryRawUnsafe(`SELECT "languageCode" FROM "DailyGenerationLog" ORDER BY id`),
    ).toEqual([{ languageCode: 'pt' }, { languageCode: 'pt-PT' }])
  })

  it('leaves rows alone when only the new codes exist', async () => {
    const { db, deployBefore, deployAll } = await sandbox.createDatabase()
    deployBefore(SUFFIX)
    await db.$executeRawUnsafe(`UPDATE "Language" SET code = 'pt-PT' WHERE code = 'pt'`)
    await db.$executeRawUnsafe(`INSERT INTO "Language" (code, name, "nativeName") VALUES
      ('de-DE', 'German', 'Deutsch') ON CONFLICT (code) DO NOTHING`)
    await db.$executeRawUnsafe(`INSERT INTO "User" (id, email, "displayName", "updatedAt") VALUES
      ('u1', 'u1@example.test', 'Test', now())`)
    await db.$executeRawUnsafe(`INSERT INTO "DailyGenerationLog" (id, "userId", "generationDate", "languageCode", "cefrLevel", "cardIds")
      VALUES ('g1', 'u1', '2026-12-17', 'pt-PT', 'A1', ARRAY[]::text[])`)
    deployAll()
    expect(await db.$queryRawUnsafe(`SELECT code FROM "Language" ORDER BY code`)).toEqual(
      ['de-DE', 'pt-PT'].map((code) => ({ code })),
    )
    expect(await db.$queryRawUnsafe(`SELECT "languageCode" FROM "DailyGenerationLog"`)).toEqual([
      { languageCode: 'pt-PT' },
    ])
  })

  it('rolls back all updates when both old and new codes exist', async () => {
    const { db, deployBefore, deployAll } = await sandbox.createDatabase()
    deployBefore(SUFFIX)
    await db.$executeRawUnsafe(`INSERT INTO "Language" (code, name, "nativeName") VALUES
      ('de', 'German', 'Deutsch'), ('de-DE', 'German', 'Deutsch') ON CONFLICT (code) DO NOTHING`)
    expect(() => deployAll()).toThrow()
    expect(
      await db.$queryRawUnsafe(
        `SELECT code FROM "Language" WHERE code IN ('pt', 'pt-PT', 'de', 'de-DE') ORDER BY code`,
      ),
    ).toEqual([{ code: 'de' }, { code: 'de-DE' }, { code: 'pt' }])
  })
})
