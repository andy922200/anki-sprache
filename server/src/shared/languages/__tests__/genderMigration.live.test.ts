import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { PrismaClient } from '@/generated/prisma/client.js'
import {
  ADMIN_URL,
  createMigrationSandbox,
  findMigration,
  MIGRATIONS_DIR,
} from '../../__tests__/migrationSandbox.js'

// 實際連 Postgres：在一個全新的臨時資料庫上，用 Prisma 自己的 `migrate deploy` 套用 migration，
// 驗證 Gender 列舉從 DER/DIE/DAS/MASCULINE/FEMININE 統一成 MASCULINE/FEMININE/NEUTER 時，
// 既有資料被正確轉換。預設跳過，用 `pnpm test:migration` 執行。
//
//   MIGRATION_TEST_URL=postgresql://postgres:test@127.0.0.1:5433/postgres pnpm test:migration
//
// 連線字串只用來建立與刪除臨時資料庫（名稱以 migration_test_ 開頭），不會動到其他資料庫。
const TARGET_SUFFIX = '_unify_gender_enum'

type Fixture = {
  lemma: string
  languageCode: string
  partOfSpeech: 'NOUN' | 'VERB'
  gender: string | null
  audioUrl: string | null
}

const FIXTURES: Fixture[] = [
  {
    lemma: 'Zug',
    languageCode: 'de',
    partOfSpeech: 'NOUN',
    gender: 'DER',
    audioUrl: 'https://audio.test/zug.mp3',
  },
  { lemma: 'Stadt', languageCode: 'de', partOfSpeech: 'NOUN', gender: 'DIE', audioUrl: null },
  { lemma: 'Kind', languageCode: 'de', partOfSpeech: 'NOUN', gender: 'DAS', audioUrl: null },
  { lemma: 'kaufen', languageCode: 'de', partOfSpeech: 'VERB', gender: null, audioUrl: null },
  { lemma: 'livro', languageCode: 'pt', partOfSpeech: 'NOUN', gender: 'MASCULINE', audioUrl: null },
  { lemma: 'casa', languageCode: 'pt', partOfSpeech: 'NOUN', gender: 'FEMININE', audioUrl: null },
]

describe.skipIf(!ADMIN_URL)('Gender enum migration (live Postgres)', () => {
  const sandbox = createMigrationSandbox()

  async function enumLabels(db: PrismaClient): Promise<string[]> {
    const rows = await db.$queryRawUnsafe<{ label: string }[]>(
      `SELECT e.enumlabel AS label FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
       WHERE t.typname = 'Gender' ORDER BY e.enumsortorder`,
    )
    return rows.map((r) => r.label)
  }

  async function insertFixtures(db: PrismaClient): Promise<void> {
    await db.$executeRawUnsafe(
      `INSERT INTO "Language" (code, name, "nativeName", enabled) VALUES
         ('de', 'German', 'Deutsch', true), ('pt', 'Portuguese', 'Português', true)
       ON CONFLICT (code) DO NOTHING`,
    )
    for (const [index, f] of FIXTURES.entries()) {
      await db.$executeRawUnsafe(
        `INSERT INTO "VocabularyCard"
           (id, "languageCode", lemma, "partOfSpeech", gender, "cefrLevel", "audioUrl", "updatedAt")
         VALUES ($1, $2, $3, $4::"PartOfSpeech", $5::"Gender", 'A1'::"CEFR", $6, now())`,
        `fixture-${index}`,
        f.languageCode,
        f.lemma,
        f.partOfSpeech,
        f.gender,
        f.audioUrl,
      )
    }
  }

  beforeAll(() => sandbox.setup())
  afterAll(() => sandbox.teardown())

  it('ships the migration this test exercises', () => {
    const name = findMigration(TARGET_SUFFIX)
    expect(name, `找不到以 ${TARGET_SUFFIX} 結尾的 migration`).toBeDefined()
    expect(existsSync(join(MIGRATIONS_DIR, name ?? '', 'migration.sql'))).toBe(true)
  })

  it('converts existing rows and replaces the enum', { timeout: 180000 }, async () => {
    const { db, deployBefore, deployBefore: deployThroughHistory } = await sandbox.createDatabase()

    deployBefore(TARGET_SUFFIX)
    // 前置條件：套用前真的是舊的混合列舉，否則這個測試證明不了任何事
    expect(await enumLabels(db)).toEqual(['DER', 'DIE', 'DAS', 'MASCULINE', 'FEMININE'])
    await insertFixtures(db)

    deployThroughHistory('_region_language_codes')

    expect(await enumLabels(db)).toEqual(['MASCULINE', 'FEMININE', 'NEUTER'])
    const rows = await db.$queryRawUnsafe<
      { lemma: string; languageCode: string; gender: string | null; audioUrl: string | null }[]
    >(
      `SELECT lemma, "languageCode", gender::text AS gender, "audioUrl"
         FROM "VocabularyCard" ORDER BY id`,
    )
    expect(rows).toEqual([
      {
        lemma: 'Zug',
        languageCode: 'de',
        gender: 'MASCULINE',
        audioUrl: 'https://audio.test/zug.mp3',
      },
      { lemma: 'Stadt', languageCode: 'de', gender: 'FEMININE', audioUrl: null },
      { lemma: 'Kind', languageCode: 'de', gender: 'NEUTER', audioUrl: null },
      { lemma: 'kaufen', languageCode: 'de', gender: null, audioUrl: null },
      { lemma: 'livro', languageCode: 'pt', gender: 'MASCULINE', audioUrl: null },
      { lemma: 'casa', languageCode: 'pt', gender: 'FEMININE', audioUrl: null },
    ])
  })

  it('leaves a single Gender type and rejects the old German values', {
    timeout: 180000,
  }, async () => {
    const { db, deployBefore: deployThroughHistory } = await sandbox.createDatabase()

    deployThroughHistory('_region_language_codes')

    const types = await db.$queryRawUnsafe<{ typname: string }[]>(
      `SELECT typname FROM pg_type WHERE typname LIKE 'Gender%' ORDER BY typname`,
    )
    expect(types.map((t) => t.typname)).toEqual(['Gender'])

    await db.$executeRawUnsafe(
      `INSERT INTO "Language" (code, name, "nativeName", enabled)
         VALUES ('de', 'German', 'Deutsch', true) ON CONFLICT (code) DO NOTHING`,
    )
    await expect(
      db.$executeRawUnsafe(
        `INSERT INTO "VocabularyCard" (id, "languageCode", lemma, gender, "cefrLevel", "updatedAt")
           VALUES ('old-value', 'de', 'Zug', 'DER'::"Gender", 'A1'::"CEFR", now())`,
      ),
    ).rejects.toThrow(/invalid input value for enum/i)
  })
})
