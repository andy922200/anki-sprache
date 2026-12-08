import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from '@/generated/prisma/client.js'

// `*.live.test.ts` 的共用工具：在本機拋棄式 Postgres 上建臨時資料庫，用 Prisma 自己的
// `migrate deploy` 套用 migration。MIGRATION_TEST_URL 只用來建立與刪除臨時資料庫。
export const ADMIN_URL = process.env.MIGRATION_TEST_URL
const SCRATCH_PREFIX = 'migration_test_'

const SERVER_DIR = fileURLToPath(new URL('../../../', import.meta.url))
export const MIGRATIONS_DIR = join(SERVER_DIR, 'prisma/migrations')
const SCHEMA_PATH = join(SERVER_DIR, 'prisma/schema.prisma')
const PRISMA_BIN = join(SERVER_DIR, 'node_modules/.bin/prisma')

export function findMigration(suffix: string): string | undefined {
  return readdirSync(MIGRATIONS_DIR).find((name) => name.endsWith(suffix))
}

function urlForDatabase(database: string): string {
  const url = new URL(ADMIN_URL ?? '')
  url.pathname = `/${database}`
  return url.toString()
}

function clientFor(database: string): PrismaClient {
  return new PrismaClient({
    adapter: new PrismaPg({ connectionString: urlForDatabase(database) }),
  })
}

export interface ScratchDatabase {
  db: PrismaClient
  /** Applies the migrations older than the one ending in `suffix`. */
  deployBefore(suffix: string): void
  deployAll(): void
}

export function createMigrationSandbox() {
  let admin: PrismaClient
  let workDir: string
  const created: { name: string; db: PrismaClient }[] = []

  function deploy(migrationsDir: string, databaseUrl: string): void {
    const config = join(workDir, `prisma.config.${randomBytes(4).toString('hex')}.mjs`)
    writeFileSync(
      config,
      `export default ${JSON.stringify({
        schema: SCHEMA_PATH,
        migrations: { path: migrationsDir },
        datasource: { url: databaseUrl },
      })}\n`,
    )
    execFileSync(PRISMA_BIN, ['migrate', 'deploy', '--config', config], {
      cwd: SERVER_DIR,
      stdio: 'pipe',
    })
  }

  // 模擬尚未套用目標 migration 的資料庫：目標與它之後的 migration 都不複製。
  function migrationsBefore(suffix: string): string {
    const target = findMigration(suffix)
    if (!target) throw new Error(`找不到以 ${suffix} 結尾的 migration`)
    const dir = join(workDir, `before-${randomBytes(4).toString('hex')}`)
    mkdirSync(dir)
    for (const name of readdirSync(MIGRATIONS_DIR)) {
      if (/^\d/.test(name) && name >= target) continue
      cpSync(join(MIGRATIONS_DIR, name), join(dir, name), { recursive: true })
    }
    return dir
  }

  return {
    setup(): void {
      const host = new URL(ADMIN_URL ?? '').hostname
      // 只對本機的拋棄式資料庫執行，寧可拒絕也不連到共用或正式環境
      if (!['localhost', '127.0.0.1', '[::1]'].includes(host)) {
        throw new Error(`MIGRATION_TEST_URL 必須指向本機資料庫，收到 ${host}，拒絕執行`)
      }
      admin = clientFor('postgres')
      workDir = mkdtempSync(join(tmpdir(), 'migration-test-'))
    },

    async createDatabase(): Promise<ScratchDatabase> {
      const name = `${SCRATCH_PREFIX}${randomBytes(6).toString('hex')}`
      await admin.$executeRawUnsafe(`CREATE DATABASE "${name}"`)
      const db = clientFor(name)
      created.push({ name, db })
      return {
        db,
        deployBefore: (suffix) => deploy(migrationsBefore(suffix), urlForDatabase(name)),
        deployAll: () => deploy(MIGRATIONS_DIR, urlForDatabase(name)),
      }
    },

    async teardown(): Promise<void> {
      for (const { name, db } of created) {
        await db.$disconnect()
        await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`)
      }
      await admin.$disconnect()
      rmSync(workDir, { recursive: true, force: true })
    },
  }
}
