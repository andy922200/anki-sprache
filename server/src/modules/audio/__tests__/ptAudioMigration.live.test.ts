import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ADMIN_URL, createMigrationSandbox } from '../../../shared/__tests__/migrationSandbox.js'

// 實際連 Postgres：葡文語音從巴西換成葡萄牙後，前端仍會直接播已存的 audioUrl。
// 驗證 migration 只清掉葡文的網址，其他語言保留。
// 預設跳過，用 `pnpm test:migration` 執行（方式見 genderMigration.live.test.ts）。
const TARGET_SUFFIX = '_resynth_portuguese_audio'

describe.skipIf(!ADMIN_URL)('Portuguese audio reset (live Postgres)', () => {
  const sandbox = createMigrationSandbox()
  beforeAll(() => sandbox.setup())
  afterAll(() => sandbox.teardown())

  const card = (id: string, lang: string) =>
    `INSERT INTO "VocabularyCard"
       (id, "languageCode", lemma, "cefrLevel", "audioUrl", "updatedAt")
     VALUES ('${id}', '${lang}', '${id}', 'A1', 'https://a.test/${id}.mp3', now())`
  const example = (id: string, cardId: string) =>
    `INSERT INTO "ExampleSentence" (id, "cardId", "cefrLevel", text, "audioUrl")
     VALUES ('${id}', '${cardId}', 'A1', '${id}', 'https://a.test/${id}.mp3')`

  it('clears the stored audio of Portuguese only', { timeout: 180000 }, async () => {
    const { db, deployBefore, deployBefore: deployThroughHistory } = await sandbox.createDatabase()
    deployBefore(TARGET_SUFFIX)
    for (const sql of [
      `INSERT INTO "Language" (code, name, "nativeName") VALUES
         ('pt', 'Portuguese', 'Português'), ('de', 'German', 'Deutsch')
       ON CONFLICT (code) DO NOTHING`,
      card('gato', 'pt'),
      card('katze', 'de'),
      example('ex-pt', 'gato'),
      example('ex-de', 'katze'),
    ])
      await db.$executeRawUnsafe(sql)

    deployThroughHistory('_region_language_codes')

    const audio = (table: string) =>
      db.$queryRawUnsafe(`SELECT id, "audioUrl" FROM "${table}" ORDER BY id`)
    expect(await audio('VocabularyCard')).toEqual([
      { id: 'gato', audioUrl: null },
      { id: 'katze', audioUrl: 'https://a.test/katze.mp3' },
    ])
    expect(await audio('ExampleSentence')).toEqual([
      { id: 'ex-de', audioUrl: 'https://a.test/ex-de.mp3' },
      { id: 'ex-pt', audioUrl: null },
    ])
  })
})
