import type { Redis } from 'ioredis'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { PrismaClient } from '@/generated/prisma/client.js'

const mocks = vi.hoisted(() => ({
  synthesize: vi.fn(async (_input: { text: string; languageCode: string }) => Buffer.from('mp3')),
  uploadAudio: vi.fn(async (key: string) => `https://audio.test/${key}`),
  objectExists: vi.fn(async () => false),
}))

vi.mock('@/shared/tts/ttsClient.js', () => ({
  buildTtsAdapter: () => ({ synthesize: mocks.synthesize }),
}))
vi.mock('@/shared/storage/r2.js', () => ({
  buildAudioKey: (kind: string, languageCode: string, text: string) =>
    `audio/${kind}/${languageCode}/${text}.mp3`,
  extractKeyFromUrl: () => null,
  objectExists: mocks.objectExists,
  publicUrlFor: (key: string) => `https://audio.test/${key}`,
  uploadAudio: mocks.uploadAudio,
}))

const { ensureAudio } = await import('../audio.service.js')

interface CardRow {
  languageCode: string
  lemma: string
  gender: string | null
}

function spokenTextOf(card: CardRow): Promise<string | undefined> {
  const prisma = {
    vocabularyCard: {
      findUnique: vi.fn(async () => ({ id: 'c1', audioUrl: null, ...card })),
      update: vi.fn(async () => ({})),
    },
  }
  const redis = { set: vi.fn(async () => 'OK'), eval: vi.fn(async () => 1) }

  return ensureAudio(
    prisma as unknown as PrismaClient,
    redis as unknown as Redis,
    'lemma',
    'c1',
  ).then(() => mocks.synthesize.mock.calls[0]?.[0].text)
}

describe('lemma audio text', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it.each([
    [{ languageCode: 'de-DE', lemma: 'Zug', gender: 'MASCULINE' }, 'der Zug'],
    [{ languageCode: 'de-DE', lemma: 'Kind', gender: 'NEUTER' }, 'das Kind'],
    [{ languageCode: 'pt-PT', lemma: 'livro', gender: 'MASCULINE' }, 'o livro'],
    [{ languageCode: 'fr-FR', lemma: 'maison', gender: 'FEMININE' }, 'la maison'],
    [{ languageCode: 'fr-FR', lemma: 'eau', gender: 'FEMININE' }, "l'eau"],
    [{ languageCode: 'fr-FR', lemma: 'ami', gender: 'MASCULINE' }, "l'ami"],
    [{ languageCode: 'fr-FR', lemma: 'haricot', gender: 'MASCULINE' }, 'le haricot'],
    [{ languageCode: 'es-ES', lemma: 'casa', gender: 'FEMININE' }, 'la casa'],
  ])('speaks the article with the lemma for %j', async (card, expected) => {
    expect(await spokenTextOf(card)).toBe(expected)
  })

  it('speaks only the lemma when the card has no gender', async () => {
    expect(await spokenTextOf({ languageCode: 'fr-FR', lemma: 'manger', gender: null })).toBe(
      'manger',
    )
  })
})
