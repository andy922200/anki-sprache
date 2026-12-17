import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from '../src/generated/prisma/client.js'

const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL! })
const prisma = new PrismaClient({ adapter })

const LANGUAGES = [
  { code: 'de-DE', name: 'German', nativeName: 'Deutsch', enabled: true },
  { code: 'en-US', name: 'English', nativeName: 'English', enabled: true },
  { code: 'ja-JP', name: 'Japanese', nativeName: '日本語', enabled: false },
  { code: 'pt-PT', name: 'Portuguese', nativeName: 'Português', enabled: true },
  { code: 'zh-TW', name: 'Chinese (Traditional)', nativeName: '繁體中文', enabled: true },
  { code: 'fr-FR', name: 'French', nativeName: 'Français', enabled: false },
  { code: 'es-ES', name: 'Spanish', nativeName: 'Español', enabled: false },
]

async function main() {
  // Runs on every container start, after migrations. Existing rows stay as they are: a migration
  // may have created some (`pt`) and `enabled` may have been changed by hand in production.
  for (const lang of LANGUAGES) {
    await prisma.language.upsert({ where: { code: lang.code }, update: {}, create: lang })
  }
  console.log(`Ensured ${LANGUAGES.length} languages exist`)
}

main()
  .catch((err) => {
    console.error(err)
    process.exit(1)
  })
  .finally(async () => {
    await prisma.$disconnect()
  })
