import { readFileSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { PrismaClient } from '@/generated/prisma/client.js'
import { ADMIN_URL, createMigrationSandbox } from '@/shared/__tests__/migrationSandbox.js'

const suffix = '_retire_byok'
const fixture = readFileSync(new URL('byokMigration.fixture.sql', import.meta.url), 'utf8')
const keep = [
  'User',
  'OAuthAccount',
  'RefreshToken',
  'UserSettings',
  'Language',
  'VocabularyCard',
  'CardTranslation',
  'ExampleSentence',
  'ExampleSentenceTranslation',
  'UserCardState',
  'ReviewLog',
  'DailyGenerationLog',
  'LlmUsageLog',
]

async function snapshot(db: PrismaClient) {
  return Promise.all(
    keep.map((table) =>
      db.$queryRawUnsafe<{ row: string }[]>(
        `SELECT row FROM (
           SELECT (to_jsonb(t) - ARRAY['preferredLlmProvider', 'preferredLlmModel'])::text AS row
           FROM "${table}" t
         ) AS retained ORDER BY row COLLATE "C"`,
      ),
    ),
  )
}

async function catalog(db: PrismaClient) {
  return db.$queryRaw<{ object: string }[]>`
    SELECT object FROM (
      SELECT concat_ws('|', 'index', indexdef) AS object
      FROM pg_indexes WHERE schemaname='public' AND tablename <> 'LlmApiKey'
      UNION ALL
      SELECT concat_ws('|', 'constraint', r.relname, c.conname, pg_get_constraintdef(c.oid), c.convalidated)
      FROM pg_constraint c JOIN pg_class r ON r.oid=c.conrelid
      WHERE r.relnamespace='public'::regnamespace AND r.relname <> 'LlmApiKey'
      UNION ALL
      SELECT concat_ws('|', 'enum', t.typname, e.enumsortorder, e.enumlabel)
      FROM pg_enum e JOIN pg_type t ON t.oid=e.enumtypid WHERE t.typnamespace='public'::regnamespace
    ) AS retained ORDER BY object COLLATE "C"
  `
}

async function removed(db: PrismaClient) {
  return db.$queryRaw<
    { keyTable: boolean; provider: boolean; model: boolean; foreignKey: boolean }[]
  >`
    SELECT to_regclass('public."LlmApiKey"') IS NULL AS "keyTable",
           NOT EXISTS (SELECT FROM pg_attribute WHERE attrelid='public."UserSettings"'::regclass
             AND attname='preferredLlmProvider' AND NOT attisdropped) AS provider,
           NOT EXISTS (SELECT FROM pg_attribute WHERE attrelid='public."UserSettings"'::regclass
             AND attname='preferredLlmModel' AND NOT attisdropped) AS model,
           NOT EXISTS (SELECT FROM pg_constraint WHERE conname='LlmApiKey_userId_fkey') AS "foreignKey"
  `
}

describe.skipIf(!ADMIN_URL)('BYOK retirement (live PostgreSQL)', () => {
  const sandbox = createMigrationSandbox()
  beforeAll(sandbox.setup)
  afterAll(sandbox.teardown)

  it('applies to an empty database and reruns without changing migration history', async () => {
    const { db, deployAll } = await sandbox.createDatabase()
    deployAll()
    const readHistory = () =>
      db.$queryRaw`SELECT * FROM "_prisma_migrations" ORDER BY migration_name`
    const history = await readHistory()
    expect(history).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          migration_name: expect.stringMatching(/_retire_byok$/),
          finished_at: expect.any(Date),
        }),
      ]),
    )
    deployAll()
    expect(await readHistory()).toEqual(history)
    expect(await removed(db)).toEqual([
      { keyTable: true, provider: true, model: true, foreignKey: true },
    ])
  })

  it('preserves every retained row value, foreign key, index and enum on upgrade', async () => {
    const { db, deployBefore, deployAll } = await sandbox.createDatabase()
    deployBefore(suffix)
    for (const statement of fixture
      .split(';')
      .map((sql) => sql.trim())
      .filter(Boolean)) {
      await db.$executeRawUnsafe(statement)
    }
    expect(await db.$queryRaw`SELECT count(*)::int AS n FROM "LlmApiKey"`).toEqual([{ n: 2 }])
    const rows = await snapshot(db)
    const schema = await catalog(db)
    expect(rows.every((table) => table.length > 0)).toBe(true)
    deployAll()
    expect(await snapshot(db)).toEqual(rows)
    expect(await catalog(db)).toEqual(schema)
    expect(await removed(db)).toEqual([
      { keyTable: true, provider: true, model: true, foreignKey: true },
    ])
    expect(await db.userSettings.findUniqueOrThrow({ where: { userId: 'user' } })).toMatchObject({
      targetLanguageCode: 'de-DE',
      dailyNewCount: 7,
      maxDueCards: 45,
    })
  })

  it('rolls back the first DDL when a dependency blocks the second', async () => {
    const { db, deployBefore, deployAll } = await sandbox.createDatabase()
    deployBefore(suffix)
    await db.$executeRaw`CREATE VIEW "Phase3Blocker" AS SELECT "preferredLlmModel" FROM "UserSettings"`
    expect(deployAll).toThrow()
    expect(await removed(db)).toEqual([
      { keyTable: false, provider: false, model: false, foreignKey: false },
    ])
    expect(
      await db.$queryRaw`
      SELECT count(*)::int AS n FROM "_prisma_migrations"
      WHERE migration_name LIKE '%retire_byok' AND finished_at IS NULL AND rolled_back_at IS NULL
    `,
    ).toEqual([{ n: 1 }])
  })
})
