import { createHash } from 'node:crypto'
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod'
import { z } from 'zod'
import { RATE_LIMITS } from '@/config/rate-limit.config.js'
import type { CEFR as CefrLevel, Prisma } from '@/generated/prisma/client.js'
import { ensureCardExamples } from './cards.service.js'
import { dueCardsCacheKey } from '@/shared/cache/dueCards.js'
import { genderArticle } from '@/shared/languages/articles.js'
import { generationDateFor, localDayRange } from '@/shared/time/localDay.js'
import {
  cefrSchema,
  fsrsStateSchema,
  genderSchema,
  partOfSpeechSchema,
} from '@/shared/schemas/enums.js'

const exampleDto = z.object({
  id: z.string(),
  text: z.string(),
  translation: z.string(),
  audioUrl: z.url().nullable(),
  orderIndex: z.number(),
})

const cardDto = z.object({
  id: z.string(),
  languageCode: z.string(),
  lemma: z.string(),
  surfaceForm: z.string().nullable(),
  partOfSpeech: partOfSpeechSchema.nullable(),
  gender: genderSchema.nullable(),
  article: z.string().nullable(),
  ipa: z.string().nullable(),
  translation: z.string(),
  cefrLevel: cefrSchema,
  audioUrl: z.url().nullable(),
  examples: z.array(exampleDto),
  state: z
    .object({
      due: z.string(),
      state: fsrsStateSchema,
      reps: z.number(),
      lapses: z.number(),
    })
    .nullable(),
})

const DUE_CACHE_TTL = 60

const cardInclude = (native: string, cefrLevel: CefrLevel) =>
  ({
    translations: { where: { nativeLanguageCode: native } },
    examples: {
      where: { cefrLevel },
      orderBy: { orderIndex: 'asc' },
      include: { translations: { where: { nativeLanguageCode: native } } },
    },
  }) satisfies Prisma.VocabularyCardInclude

type CardWithRelations = Prisma.VocabularyCardGetPayload<{
  include: ReturnType<typeof cardInclude>
}>

interface CardStateRow {
  due: Date
  state: z.infer<typeof fsrsStateSchema>
  reps: number
  lapses: number
}

function toCardDto(card: CardWithRelations, state: CardStateRow | null): z.infer<typeof cardDto> {
  return {
    id: card.id,
    languageCode: card.languageCode,
    lemma: card.lemma,
    surfaceForm: card.surfaceForm,
    partOfSpeech: card.partOfSpeech,
    gender: card.gender,
    article: genderArticle(card.languageCode, card.gender, card.lemma),
    ipa: card.ipa,
    translation: card.translations[0]?.translation ?? '',
    cefrLevel: card.cefrLevel,
    audioUrl: card.audioUrl,
    examples: card.examples.map((e) => ({
      id: e.id,
      text: e.text,
      translation: e.translations[0]?.translation ?? '',
      audioUrl: e.audioUrl,
      orderIndex: e.orderIndex,
    })),
    state: state
      ? { due: state.due.toISOString(), state: state.state, reps: state.reps, lapses: state.lapses }
      : null,
  }
}

export const cardsRoutes: FastifyPluginAsyncZod = async (app) => {
  app.addHook('onRequest', app.authenticate)

  // Everything the learner touched today, regardless of FSRS due date: today's
  // generated deck plus any card already reviewed today (e.g. older due cards).
  // Used by "practice again" mode, which never writes reviews.
  app.get(
    '/today',
    {
      schema: { response: { 200: z.array(cardDto) } },
    },
    async (req) => {
      const userId = req.user!.userId
      const [userSettings, user] = await Promise.all([
        app.prisma.userSettings.findUniqueOrThrow({
          where: { userId },
          select: { cefrLevel: true, nativeLanguageCode: true, targetLanguageCode: true },
        }),
        app.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { timezone: true } }),
      ])
      const native = userSettings.nativeLanguageCode
      const target = userSettings.targetLanguageCode

      const now = new Date()
      const log = await app.prisma.dailyGenerationLog.findUnique({
        where: {
          userId_generationDate_languageCode: {
            userId,
            generationDate: generationDateFor(user.timezone, now),
            languageCode: target,
          },
        },
      })
      const { start, end } = localDayRange(user.timezone, now)
      const reviewed = await app.prisma.reviewLog.findMany({
        where: { userId, reviewedAt: { gte: start, lt: end } },
        orderBy: { reviewedAt: 'asc' },
        distinct: ['cardId'],
        select: { cardId: true },
      })

      const cardIds = [...new Set([...(log?.cardIds ?? []), ...reviewed.map((r) => r.cardId)])]
      if (cardIds.length === 0) return []

      const states = await app.prisma.userCardState.findMany({
        where: { userId, cardId: { in: cardIds }, card: { is: { languageCode: target } } },
        include: { card: { include: cardInclude(native, userSettings.cefrLevel) } },
      })
      const order = new Map(cardIds.map((id, i) => [id, i]))
      states.sort((a, b) => (order.get(a.cardId) ?? 0) - (order.get(b.cardId) ?? 0))

      return states.map((s) => toCardDto(s.card, s))
    },
  )

  app.get(
    '/due',
    {
      schema: {
        response: { 200: z.array(cardDto) },
      },
    },
    async (req, reply) => {
      const userId = req.user!.userId
      const userSettings = await app.prisma.userSettings.findUniqueOrThrow({
        where: { userId },
        select: {
          cefrLevel: true,
          nativeLanguageCode: true,
          targetLanguageCode: true,
          maxDueCards: true,
        },
      })
      const native = userSettings.nativeLanguageCode
      const target = userSettings.targetLanguageCode
      const variant = `${target}:${userSettings.cefrLevel}:${native}:${userSettings.maxDueCards}`
      const cacheKey = await dueCardsCacheKey(app.redis, userId, variant)
      const cached = await app.redis.get(cacheKey)
      if (cached) {
        reply.header('X-Cache', 'HIT')
        return JSON.parse(cached)
      }

      const now = new Date()
      const states = await app.prisma.userCardState.findMany({
        where: { userId, due: { lte: now }, card: { is: { languageCode: target } } },
        orderBy: [{ due: 'asc' }],
        take: userSettings.maxDueCards,
        include: { card: { include: cardInclude(native, userSettings.cefrLevel) } },
      })

      const result = states.map((s) => toCardDto(s.card, s))

      await app.redis.setex(cacheKey, DUE_CACHE_TTL, JSON.stringify(result))
      reply.header('X-Cache', 'MISS')
      return result
    },
  )

  // `/due` stops at maxDueCards, so the size of the backlog has to be asked for separately.
  app.get(
    '/due/count',
    {
      schema: {
        response: { 200: z.object({ total: z.number().int() }) },
      },
    },
    async (req) => {
      const userId = req.user!.userId
      const { targetLanguageCode } = await app.prisma.userSettings.findUniqueOrThrow({
        where: { userId },
        select: { targetLanguageCode: true },
      })
      const total = await app.prisma.userCardState.count({
        where: {
          userId,
          due: { lte: new Date() },
          card: { is: { languageCode: targetLanguageCode } },
        },
      })
      return { total }
    },
  )

  app.get(
    '/:id',
    {
      schema: {
        params: z.object({ id: z.string() }),
        response: { 200: cardDto, 304: z.null() },
      },
    },
    async (req, reply) => {
      const userId = req.user!.userId
      const userSettings = await app.prisma.userSettings.findUniqueOrThrow({
        where: { userId },
        select: { cefrLevel: true, nativeLanguageCode: true },
      })
      const native = userSettings.nativeLanguageCode

      const card = await app.prisma.vocabularyCard.findUnique({
        where: { id: req.params.id },
        include: cardInclude(native, userSettings.cefrLevel),
      })
      if (!card) throw app.httpErrors.notFound('Card not found')

      const state = await app.prisma.userCardState.findUnique({
        where: { userId_cardId: { userId, cardId: card.id } },
      })

      // Hashed from the body: examples, translations and audio change without touching the card row.
      const dto = toCardDto(card, state)
      const etag = `"${createHash('sha1').update(JSON.stringify(dto)).digest('base64url')}"`
      if (req.headers['if-none-match'] === etag) {
        return reply.code(304).send(null)
      }
      reply.header('etag', etag)

      return dto
    },
  )

  app.post(
    '/:id/examples/ensure',
    {
      config: { rateLimit: RATE_LIMITS.examplesEnsure },
      schema: {
        params: z.object({ id: z.string() }),
        response: { 200: cardDto },
      },
    },
    async (req) => {
      const userId = req.user!.userId
      const settings = await app.prisma.userSettings.findUniqueOrThrow({
        where: { userId },
        select: { cefrLevel: true, nativeLanguageCode: true, targetLanguageCode: true },
      })
      const card = await app.prisma.vocabularyCard.findUnique({
        where: { id: req.params.id },
        select: { languageCode: true },
      })
      if (!card) throw app.httpErrors.notFound('Card not found')
      if (card.languageCode !== settings.targetLanguageCode) {
        throw app.httpErrors.badRequest('Card is not in your target language')
      }

      await ensureCardExamples(app.prisma, app.redis, userId, req.params.id)

      const fresh = await app.prisma.vocabularyCard.findUniqueOrThrow({
        where: { id: req.params.id },
        include: cardInclude(settings.nativeLanguageCode, settings.cefrLevel),
      })
      const state = await app.prisma.userCardState.findUnique({
        where: { userId_cardId: { userId, cardId: fresh.id } },
      })
      return toCardDto(fresh, state)
    },
  )
}
