import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PrismaPg } from '@prisma/adapter-pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PrismaClient } from '@/generated/prisma/client.js'

// 實際連 Postgres：在一個全新的臨時資料庫上，用 Prisma 自己的 `migrate deploy` 套用 migration，
// 驗證 Gender 列舉從 DER/DIE/DAS/MASCULINE/FEMININE 統一成 MASCULINE/FEMININE/NEUTER 時，
// 既有資料被正確轉換。預設跳過，用 `pnpm test:migration` 執行。
//
//   MIGRATION_TEST_URL=postgresql://postgres:test@127.0.0.1:5433/postgres pnpm test:migration
//
// 連線字串只用來建立與刪除臨時資料庫（名稱以 gender_migration_test_ 開頭），不會動到其他資料庫。
const ADMIN_URL = process.env.MIGRATION_TEST_URL
const TARGET_SUFFIX = '_unify_gender_enum'
const SCRATCH_PREFIX = 'gender_migration_test_'

const SERVER_DIR = fileURLToPath(new URL('../../../../', import.meta.url))
const MIGRATIONS_DIR = join(SERVER_DIR, 'prisma/migrations')
const SCHEMA_PATH = join(SERVER_DIR, 'prisma/schema.prisma')
const PRISMA_BIN = join(SERVER_DIR, 'node_modules/.bin/prisma')

function urlForDatabase(adminUrl: string, database: string): string {
  const url = new URL(adminUrl)
  url.pathname = `/${database}`
  return url.toString()
}

function targetMigration(): string | undefined {
  return readdirSync(MIGRATIONS_DIR).find((name) => name.endsWith(TARGET_SUFFIX))
}

// 以指定的 migrations 目錄與資料庫，跑一次 `prisma migrate deploy`。
function deploy(options: { migrationsDir: string; databaseUrl: string; workDir: string }): void {
  const config = join(options.workDir, `prisma.config.${randomBytes(4).toString('hex')}.mjs`)
  writeFileSync(
    config,
    `export default ${JSON.stringify({
      schema: SCHEMA_PATH,
      migrations: { path: options.migrationsDir },
      datasource: { url: options.databaseUrl },
    })}\n`,
  )
  execFileSync(PRISMA_BIN, ['migrate', 'deploy', '--config', config], {
    cwd: SERVER_DIR,
    stdio: 'pipe',
  })
}

// 複製「目標 migration 之前」的所有 migration，模擬尚未套用新 migration 的資料庫。
function migrationsBeforeTarget(workDir: string): string {
  const dir = join(workDir, 'before')
  mkdirSync(dir)
  for (const name of readdirSync(MIGRATIONS_DIR)) {
    if (name.endsWith(TARGET_SUFFIX)) continue
    cpSync(join(MIGRATIONS_DIR, name), join(dir, name), { recursive: true })
  }
  return dir
}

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
  let admin: PrismaClient
  let workDir: string
  const created: string[] = []

  function clientFor(database: string): PrismaClient {
    return new PrismaClient({
      adapter: new PrismaPg({ connectionString: urlForDatabase(ADMIN_URL ?? '', database) }),
    })
  }

  async function createScratchDatabase(): Promise<string> {
    const name = `${SCRATCH_PREFIX}${randomBytes(6).toString('hex')}`
    await admin.$executeRawUnsafe(`CREATE DATABASE "${name}"`)
    created.push(name)
    return name
  }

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

  beforeAll(async () => {
    const host = new URL(ADMIN_URL ?? '').hostname
    // 只對本機的拋棄式資料庫執行，寧可拒絕也不連到共用或正式環境
    if (!['localhost', '127.0.0.1', '[::1]'].includes(host)) {
      throw new Error(`MIGRATION_TEST_URL 必須指向本機資料庫，收到 ${host}，拒絕執行`)
    }
    admin = clientFor('postgres')
    workDir = mkdtempSync(join(tmpdir(), 'gender-migration-'))
  })

  afterAll(async () => {
    for (const name of created) {
      await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`)
    }
    await admin.$disconnect()
    rmSync(workDir, { recursive: true, force: true })
  })

  it('ships the migration this test exercises', () => {
    const name = targetMigration()
    expect(name, `找不到以 ${TARGET_SUFFIX} 結尾的 migration`).toBeDefined()
    expect(existsSync(join(MIGRATIONS_DIR, name ?? '', 'migration.sql'))).toBe(true)
  })

  it('converts existing rows and replaces the enum', { timeout: 180000 }, async () => {
    const database = await createScratchDatabase()
    const databaseUrl = urlForDatabase(ADMIN_URL ?? '', database)
    const db = clientFor(database)

    try {
      deploy({ migrationsDir: migrationsBeforeTarget(workDir), databaseUrl, workDir })
      // 前置條件：套用前真的是舊的混合列舉，否則這個測試證明不了任何事
      expect(await enumLabels(db)).toEqual(['DER', 'DIE', 'DAS', 'MASCULINE', 'FEMININE'])
      await insertFixtures(db)

      deploy({ migrationsDir: MIGRATIONS_DIR, databaseUrl, workDir })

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
    } finally {
      await db.$disconnect()
    }
  })

  it('leaves a single Gender type and rejects the old German values', {
    timeout: 180000,
  }, async () => {
    const database = await createScratchDatabase()
    const databaseUrl = urlForDatabase(ADMIN_URL ?? '', database)
    const db = clientFor(database)

    try {
      deploy({ migrationsDir: MIGRATIONS_DIR, databaseUrl, workDir })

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
    } finally {
      await db.$disconnect()
    }
  })
})
