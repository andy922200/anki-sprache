import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { PrismaClient } from '@/generated/prisma/client.js'
import { ADMIN_URL, createMigrationSandbox } from '../../../shared/__tests__/migrationSandbox.js'

// 實際連 Postgres：沒有詞性的單字卡以前不受唯一鍵限制，可能同一個字有好幾張。
// 驗證 migration 把它們併成一張、使用者的學習紀錄不遺失，之後擋得住重複。
// 預設跳過，用 `pnpm test:migration` 執行（方式見 genderMigration.live.test.ts）。
const TARGET_SUFFIX = '_unique_cards_without_pos'

describe.skipIf(!ADMIN_URL)('unique cards without part of speech (live Postgres)', () => {
  const sandbox = createMigrationSandbox()
  beforeAll(() => sandbox.setup())
  afterAll(() => sandbox.teardown())

  const run = async (db: PrismaClient, statements: string[]) => {
    for (const sql of statements) await db.$executeRawUnsafe(sql)
  }
  const rows = <T>(db: PrismaClient, sql: string) => db.$queryRawUnsafe<T[]>(sql)

  const card = (id: string, lemma: string, pos: string | null, createdAt: string) =>
    `INSERT INTO "VocabularyCard"
       (id, "languageCode", lemma, "partOfSpeech", "cefrLevel", "createdAt", "updatedAt")
     VALUES ('${id}', 'de', '${lemma}', ${pos ? `'${pos}'` : 'NULL'}, 'A1', '${createdAt}', now())`
  const translation = (id: string, cardId: string, lang: string, text: string) =>
    `INSERT INTO "CardTranslation" (id, "cardId", "nativeLanguageCode", translation)
     VALUES ('${id}', '${cardId}', '${lang}', '${text}')`
  const example = (id: string, cardId: string, cefr: string) =>
    `INSERT INTO "ExampleSentence" (id, "cardId", "cefrLevel", text)
     VALUES ('${id}', '${cardId}', '${cefr}', '${id}')`
  const state = (id: string, userId: string, cardId: string, reps: number) =>
    `INSERT INTO "UserCardState" (id, "userId", "cardId", due, reps, "updatedAt")
     VALUES ('${id}', '${userId}', '${cardId}', now(), ${reps}, now())`
  const review = (id: string, userId: string, cardId: string, stateId: string) =>
    `INSERT INTO "ReviewLog" (id, "userId", "cardId", "userCardStateId", rating, mode,
       "stabilityBefore", "stabilityAfter", "difficultyBefore", "difficultyAfter",
       "stateBefore", "stateAfter")
     VALUES ('${id}', '${userId}', '${cardId}', '${stateId}', 'GOOD', 'FLIP',
       0, 1, 0, 1, 'NEW', 'LEARNING')`

  const seed = [
    `INSERT INTO "Language" (code, name, "nativeName") VALUES
       ('de', 'German', 'Deutsch'), ('en', 'English', 'English'), ('zh', 'Chinese', '中文')
     ON CONFLICT (code) DO NOTHING`,
    ...['u1', 'u2'].map(
      (id) =>
        `INSERT INTO "User" (id, email, "displayName", "updatedAt")
         VALUES ('${id}', '${id}@test.local', '${id}', now())`,
    ),
    card('keep', 'ach', null, '2026-01-01'),
    card('dup1', 'ach', null, '2026-01-02'),
    card('dup2', 'ach', null, '2026-01-03'),
    card('noun', 'ach', 'NOUN', '2026-01-04'),
    card('other', 'oh', null, '2026-01-05'),
    translation('t-keep-en', 'keep', 'en', 'oh'),
    translation('t-dup1-en', 'dup1', 'en', 'ah'),
    translation('t-dup1-zh', 'dup1', 'zh', '啊'),
    translation('t-dup2-zh', 'dup2', 'zh', '喔'),
    example('ex-keep-a1', 'keep', 'A1'),
    example('ex-dup1-a1', 'dup1', 'A1'),
    example('ex-dup1-b1', 'dup1', 'B1'),
    example('ex-dup2-b1', 'dup2', 'B1'),
    // u1 studied two of the copies; the more reviewed one is on a duplicate.
    state('s-u1-keep', 'u1', 'keep', 1),
    state('s-u1-dup1', 'u1', 'dup1', 5),
    // u2 only ever had a duplicate.
    state('s-u2-dup2', 'u2', 'dup2', 2),
    review('r1', 'u1', 'keep', 's-u1-keep'),
    review('r2', 'u1', 'dup1', 's-u1-dup1'),
    review('r3', 'u2', 'dup2', 's-u2-dup2'),
    `INSERT INTO "DailyGenerationLog"
       (id, "userId", "generationDate", "languageCode", "cefrLevel", "cardIds")
     VALUES ('log1', 'u1', '2026-01-02', 'de', 'A1', ARRAY['other', 'dup1', 'keep', 'noun'])`,
  ]

  it('merges existing duplicates without losing study records', { timeout: 180000 }, async () => {
    const { db, deployBefore, deployBefore: deployThroughHistory } = await sandbox.createDatabase()
    deployBefore(TARGET_SUFFIX)
    await run(db, seed)

    deployThroughHistory('_region_language_codes')

    expect(await rows(db, `SELECT id FROM "VocabularyCard" ORDER BY id`)).toEqual([
      { id: 'keep' },
      { id: 'noun' },
      { id: 'other' },
    ])
    expect(
      await rows(db, `SELECT id, "cardId" FROM "CardTranslation" ORDER BY "nativeLanguageCode"`),
    ).toEqual([
      { id: 't-keep-en', cardId: 'keep' },
      { id: 't-dup1-zh', cardId: 'keep' },
    ])
    expect(await rows(db, `SELECT id, "cardId" FROM "ExampleSentence" ORDER BY id`)).toEqual([
      { id: 'ex-dup1-b1', cardId: 'keep' },
      { id: 'ex-keep-a1', cardId: 'keep' },
    ])
    expect(await rows(db, `SELECT id, "cardId", reps FROM "UserCardState" ORDER BY id`)).toEqual([
      { id: 's-u1-dup1', cardId: 'keep', reps: 5 },
      { id: 's-u2-dup2', cardId: 'keep', reps: 2 },
    ])
    expect(
      await rows(db, `SELECT id, "cardId", "userCardStateId" FROM "ReviewLog" ORDER BY id`),
    ).toEqual([
      { id: 'r1', cardId: 'keep', userCardStateId: 's-u1-dup1' },
      { id: 'r2', cardId: 'keep', userCardStateId: 's-u1-dup1' },
      { id: 'r3', cardId: 'keep', userCardStateId: 's-u2-dup2' },
    ])
    expect(await rows(db, `SELECT "cardIds" FROM "DailyGenerationLog"`)).toEqual([
      { cardIds: ['other', 'keep', 'noun'] },
    ])
  })

  it('rejects a second card for the same word without part of speech', {
    timeout: 180000,
  }, async () => {
    const { db, deployBefore: deployThroughHistory } = await sandbox.createDatabase()
    deployThroughHistory('_region_language_codes')
    await run(db, [seed[0] ?? '', card('first', 'ach', null, '2026-01-01')])

    await expect(
      db.vocabularyCard.create({
        data: { languageCode: 'de', lemma: 'ach', partOfSpeech: null, cefrLevel: 'A1' },
      }),
    ).rejects.toMatchObject({ code: 'P2002' })
  })
})
