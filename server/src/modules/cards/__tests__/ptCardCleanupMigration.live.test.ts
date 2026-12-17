import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { PrismaClient } from '@/generated/prisma/client.js'
import {
  ADMIN_URL,
  createMigrationSandbox,
  findMigration,
  MIGRATIONS_DIR,
} from '../../../shared/__tests__/migrationSandbox.js'

// 實際連 Postgres：葡文卡片清理 migration（刪巴西重複卡、IPA 更正與統一寫法、中文翻譯用詞）。
// 預設跳過，用 `pnpm test:migration` 執行（方式見 genderMigration.live.test.ts）。
const TARGET_SUFFIX = '_pt_card_cleanup'

type Card = { id: string; lemma: string; pos: string; ipa: string | null; zh: string }

const PT_CARDS: Card[] = [
  { id: 'autocarro', lemma: 'autocarro', pos: 'NOUN', ipa: '/ˌaw.toˈka.ʁu/', zh: '公共汽車' },
  { id: 'onibus', lemma: 'ônibus', pos: 'NOUN', ipa: "/'onibus/", zh: '公車' },
  { id: 'mau', lemma: 'mau', pos: 'ADJECTIVE', ipa: '/ˈmaw/', zh: '壞的，不好' },
  { id: 'ruim', lemma: 'ruim', pos: 'ADJECTIVE', ipa: '/ʁuˈĩ/', zh: '壞的' },
  { id: 'banheiro', lemma: 'banheiro', pos: 'NOUN', ipa: '/bɐˈɲejɾu/', zh: '浴室；洗手間' },
  { id: 'bom', lemma: 'bom', pos: 'ADJECTIVE', ipa: '/bɔ̃/', zh: '好的' },
  { id: 'muito', lemma: 'muito', pos: 'ADVERB', ipa: "/'muɪ̯.tu/", zh: '非常，很多' },
  { id: 'casa', lemma: 'casa', pos: 'NOUN', ipa: "/'kazɐ/", zh: '房子' },
  { id: 'facil', lemma: 'fácil', pos: 'ADJECTIVE', ipa: '/ˈfasiɫ/', zh: '容易的' },
  { id: 'verde', lemma: 'verde', pos: 'ADJECTIVE', ipa: '/ˈveʁ.d͡ʒi/', zh: '綠色的' },
  { id: 'handmade', lemma: 'gato', pos: 'NOUN', ipa: '/ˈɡa.tu/', zh: '貓' },
  { id: 'lavar', lemma: 'lavar', pos: 'VERB', ipa: '/lɐˈvaɾ/', zh: '洗 (xǐ)' },
  { id: 'fazer', lemma: 'fazer', pos: 'VERB', ipa: '/fɐˈzeɾ/', zh: '做, 製作' },
  {
    id: 'ser',
    lemma: 'ser',
    pos: 'VERB',
    ipa: '/seɾ/',
    zh: '是 (to be, permanent characteristics)',
  },
]

describe.skipIf(!ADMIN_URL)('Portuguese card cleanup (live Postgres)', () => {
  const sandbox = createMigrationSandbox()
  beforeAll(() => sandbox.setup())
  afterAll(() => sandbox.teardown())

  async function seed(db: PrismaClient, cards: Card[]): Promise<void> {
    await db.$executeRawUnsafe(
      `INSERT INTO "Language" (code, name, "nativeName") VALUES
         ('pt', 'Portuguese', 'Português'), ('de', 'German', 'Deutsch'),
         ('zh', 'Chinese', '中文'), ('en', 'English', 'English')
       ON CONFLICT (code) DO NOTHING`,
    )
    for (const c of cards) {
      await db.$executeRawUnsafe(
        `INSERT INTO "VocabularyCard"
           (id, "languageCode", lemma, "partOfSpeech", ipa, "cefrLevel", "updatedAt")
         VALUES ($1, 'pt', $2, $3::"PartOfSpeech", $4, 'A1', now())`,
        c.id,
        c.lemma,
        c.pos,
        c.ipa,
      )
      await db.$executeRawUnsafe(
        `INSERT INTO "CardTranslation" (id, "cardId", "nativeLanguageCode", translation)
         VALUES ($1, $2, 'zh', $3), ($4, $2, 'en', $5)`,
        `zh-${c.id}`,
        c.id,
        c.zh,
        `en-${c.id}`,
        `en ${c.zh}`,
      )
    }
  }

  const cardRows = (db: PrismaClient) =>
    db.$queryRawUnsafe<{ id: string; ipa: string | null }[]>(
      `SELECT id, ipa FROM "VocabularyCard" ORDER BY id`,
    )
  const zhRows = (db: PrismaClient) =>
    db.$queryRawUnsafe<{ cardId: string; translation: string }[]>(
      `SELECT "cardId", translation FROM "CardTranslation" WHERE "nativeLanguageCode" = 'zh-TW' ORDER BY "cardId"`,
    )

  it('cleans the Portuguese cards and leaves the rest alone', { timeout: 180000 }, async () => {
    const { db, deployBefore, deployBefore: deployThroughHistory } = await sandbox.createDatabase()
    deployBefore(TARGET_SUFFIX)
    await seed(db, PT_CARDS)
    // A German card sharing a lemma with a Brazilian one must stay, and so must its examples.
    await db.$executeRawUnsafe(
      `INSERT INTO "VocabularyCard" (id, "languageCode", lemma, "partOfSpeech", ipa, "cefrLevel", "updatedAt")
       VALUES ('de-ruim', 'de', 'ruim', 'ADJECTIVE', '/bɔ̃/', 'A1', now())`,
    )
    await db.$executeRawUnsafe(
      `INSERT INTO "ExampleSentence" (id, "cardId", "cefrLevel", text) VALUES
         ('ex-onibus', 'onibus', 'A1', 'O ônibus para.'), ('ex-bom', 'bom', 'A1', 'Bom dia.'),
         ('ex-banheiro', 'banheiro', 'A1', 'O banheiro está ocupado agora.')`,
    )
    // Brazilian wording on cards that stay; one has audio stored for the old text.
    await seed(db, [
      { id: 'esperar', lemma: 'esperar', pos: 'VERB', ipa: null, zh: '等待' },
      { id: 'ficar', lemma: 'ficar', pos: 'VERB', ipa: null, zh: '位於' },
    ])
    await db.$executeRawUnsafe(
      `INSERT INTO "ExampleSentence" (id, "cardId", "cefrLevel", text, "audioUrl") VALUES
         ('ex-esperar', 'esperar', 'A1', 'Eu espero o ônibus aqui.', 'https://a.test/old.mp3'),
         ('ex-ficar', 'ficar', 'A1', 'Onde fica o banheiro?', NULL),
         ('ex-ficar-own', 'ficar', 'A1', 'A casa fica longe.', 'https://a.test/keep.mp3')`,
    )

    deployThroughHistory('_region_language_codes')

    expect(await cardRows(db)).toEqual([
      { id: 'autocarro', ipa: '/ˌawtɔˈkaʁu/' },
      { id: 'bom', ipa: '/bõ/' },
      { id: 'casa', ipa: '/ˈkazɐ/' },
      { id: 'de-ruim', ipa: '/bɔ̃/' },
      { id: 'esperar', ipa: null },
      { id: 'facil', ipa: '/ˈfasil/' },
      { id: 'fazer', ipa: '/fɐˈzeɾ/' },
      { id: 'ficar', ipa: null },
      { id: 'handmade', ipa: '/ˈɡatu/' },
      { id: 'lavar', ipa: '/lɐˈvaɾ/' },
      { id: 'mau', ipa: '/ˈmaw/' },
      { id: 'muito', ipa: '/ˈmũj̃tu/' },
      { id: 'ser', ipa: '/seɾ/' },
      { id: 'verde', ipa: '/ˈveɾdɨ/' },
    ])
    // The removed Brazilian cards take their examples with them; the other cards' wording is fixed.
    expect(
      await db.$queryRawUnsafe(`SELECT id, text, "audioUrl" FROM "ExampleSentence" ORDER BY id`),
    ).toEqual([
      { id: 'ex-bom', text: 'Bom dia.', audioUrl: null },
      { id: 'ex-esperar', text: 'Eu espero o autocarro aqui.', audioUrl: null },
      { id: 'ex-ficar', text: 'Onde fica a casa de banho?', audioUrl: null },
      { id: 'ex-ficar-own', text: 'A casa fica longe.', audioUrl: 'https://a.test/keep.mp3' },
    ])
    expect(await zhRows(db)).toEqual([
      { cardId: 'autocarro', translation: '公車' },
      { cardId: 'bom', translation: '好的' },
      { cardId: 'casa', translation: '房子' },
      { cardId: 'esperar', translation: '等待' },
      { cardId: 'facil', translation: '容易的' },
      { cardId: 'fazer', translation: '做，製作' },
      { cardId: 'ficar', translation: '位於' },
      { cardId: 'handmade', translation: '貓' },
      { cardId: 'lavar', translation: '洗' },
      { cardId: 'mau', translation: '壞的，不好' },
      { cardId: 'muito', translation: '非常，很多' },
      { cardId: 'ser', translation: '是（表示本質、身分）' },
      { cardId: 'verde', translation: '綠色的' },
    ])
    // Other native languages are not touched.
    expect(
      await db.$queryRawUnsafe(`SELECT translation FROM "CardTranslation" WHERE id = 'en-lavar'`),
    ).toEqual([{ translation: 'en 洗 (xǐ)' }])
  })

  it('keeps a Brazilian card while no European one exists, and skips edited IPA', async () => {
    const { db, deployBefore, deployBefore: deployThroughHistory } = await sandbox.createDatabase()
    deployBefore(TARGET_SUFFIX)
    await seed(
      db,
      PT_CARDS.filter((c) => !['autocarro', 'mau'].includes(c.id)).map((c) =>
        c.id === 'bom' ? { ...c, ipa: '/bõ̞/' } : c,
      ),
    )

    deployThroughHistory('_region_language_codes')

    const ids = (await cardRows(db)).map((r) => r.id)
    expect(ids).toContain('onibus')
    expect(ids).toContain('ruim')
    // No European counterpart is needed for banheiro to go.
    expect(ids).not.toContain('banheiro')
    // Edited by hand since: the old value no longer matches, so the row is left as it is.
    expect((await cardRows(db)).find((r) => r.id === 'bom')?.ipa).toBe('/bõ̞/')
  })

  it('changes nothing when it runs a second time', { timeout: 180000 }, async () => {
    const { db, deployBefore, deployBefore: deployThroughHistory } = await sandbox.createDatabase()
    deployBefore(TARGET_SUFFIX)
    await seed(db, PT_CARDS)
    deployThroughHistory('_region_language_codes')
    const before = { cards: await cardRows(db), zh: await zhRows(db) }

    const name = findMigration(TARGET_SUFFIX)
    const sql = readFileSync(join(MIGRATIONS_DIR, name ?? '', 'migration.sql'), 'utf8')
    const statements = sql
      .split('\n')
      .filter((line) => !line.startsWith('--'))
      .join('\n')
      .split(/;\s*\n/)
      .map((s) => s.trim())
      .filter(Boolean)
    for (const statement of statements) await db.$executeRawUnsafe(statement)

    expect({ cards: await cardRows(db), zh: await zhRows(db) }).toEqual(before)
  })
})
