import { MAX_REVIEW_DURATION_MS } from '@/config/limits.config.js'
import { RATE_LIMITS } from '@/config/rate-limit.config.js'
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod'
import { z } from 'zod'
import { invalidateDueCards } from '@/shared/cache/dueCards.js'
import { scheduleReview } from '@/shared/fsrs/scheduler.js'
import { fsrsRatingSchema, fsrsStateSchema, reviewModeSchema } from '@/shared/schemas/enums.js'

const stateDto = z.object({
  due: z.string(),
  stability: z.number(),
  difficulty: z.number(),
  state: fsrsStateSchema,
  reps: z.number().int(),
  lapses: z.number().int(),
  lastReview: z.string(),
})

const reviewResponseDto = z.object({
  state: stateDto,
  nextDueInMinutes: z.number().int(),
})

const logEntryDto = z.object({
  id: z.string(),
  cardId: z.string(),
  lemma: z.string(),
  translation: z.string(),
  rating: fsrsRatingSchema,
  mode: reviewModeSchema,
  durationMs: z.number().int().nullable(),
  reviewedAt: z.string(),
  stateBefore: fsrsStateSchema,
  stateAfter: fsrsStateSchema,
})

/**
 * Whether a rating was given to a state the card has already left: it was saved from another tab,
 * or by the first try of a request that timed out. Once the card is due again, rating it is a new
 * review even from a page that has not heard of the last one.
 */
function isRepeatedReview(
  current: { reps: number; due: Date },
  seenReps: number | undefined,
): boolean {
  return seenReps !== undefined && current.reps !== seenReps && current.due > new Date()
}

export const reviewsRoutes: FastifyPluginAsyncZod = async (app) => {
  app.addHook('onRequest', app.authenticate)

  app.post(
    '/',
    {
      config: { rateLimit: RATE_LIMITS.reviews },
      schema: {
        body: z.object({
          cardId: z.string(),
          /** The card's review count as the client showed it; pages loaded before it send none. */
          reps: z.number().int().min(0).optional(),
          rating: fsrsRatingSchema,
          mode: reviewModeSchema,
          durationMs: z.number().int().min(0).max(MAX_REVIEW_DURATION_MS).nullable(),
        }),
        response: { 200: reviewResponseDto },
      },
    },
    async (req) => {
      const userId = req.user!.userId
      const { cardId, reps, rating, mode, durationMs } = req.body

      const card = await app.prisma.vocabularyCard.findUnique({ where: { id: cardId } })
      if (!card) throw app.httpErrors.notFound('Card not found')

      const current = await app.prisma.userCardState.findUnique({
        where: { userId_cardId: { userId, cardId } },
      })

      const { nextState, snapshot } = scheduleReview(cardId, current, rating)

      const saved = await app.prisma.$transaction(async (tx) => {
        // A repeat writes nothing and is answered like the review that was saved.
        if (current && isRepeatedReview(current, reps)) return current
        // Written only while the card is still as it was read: of two requests for the same card
        // at once, one counts and the other changes nothing and answers with what was saved.
        const { count } = current
          ? await tx.userCardState.updateMany({
              where: { id: current.id, reps: current.reps },
              data: { ...nextState },
            })
          : await tx.userCardState.createMany({
              data: { userId, cardId, ...nextState },
              skipDuplicates: true,
            })
        const state = await tx.userCardState.findUniqueOrThrow({
          where: { userId_cardId: { userId, cardId } },
        })
        if (count === 0) return state
        await tx.reviewLog.create({
          data: {
            userId,
            cardId,
            userCardStateId: state.id,
            rating,
            mode,
            durationMs,
            stabilityBefore: snapshot.stabilityBefore,
            stabilityAfter: snapshot.stabilityAfter,
            difficultyBefore: snapshot.difficultyBefore,
            difficultyAfter: snapshot.difficultyAfter,
            stateBefore: snapshot.stateBefore,
            stateAfter: snapshot.stateAfter,
          },
        })
        return state
      })

      await invalidateDueCards(app.redis, userId)

      const nextDueInMinutes = Math.max(0, Math.round((saved.due.getTime() - Date.now()) / 60000))

      return {
        state: {
          due: saved.due.toISOString(),
          stability: saved.stability,
          difficulty: saved.difficulty,
          state: saved.state,
          reps: saved.reps,
          lapses: saved.lapses,
          lastReview: (saved.lastReview ?? new Date()).toISOString(),
        },
        nextDueInMinutes,
      }
    },
  )

  app.get(
    '/logbook',
    {
      schema: {
        querystring: z.object({
          limit: z.coerce.number().int().min(1).max(100).default(50),
          cursor: z.string().optional(),
          rating: fsrsRatingSchema.optional(),
          mode: reviewModeSchema.optional(),
        }),
        response: {
          200: z.object({
            entries: z.array(logEntryDto),
            nextCursor: z.string().nullable(),
          }),
        },
      },
    },
    async (req) => {
      const userId = req.user!.userId
      const { limit, cursor, rating, mode } = req.query

      const userSettings = await app.prisma.userSettings.findUniqueOrThrow({
        where: { userId },
        select: { nativeLanguageCode: true },
      })
      const logs = await app.prisma.reviewLog.findMany({
        where: {
          userId,
          ...(rating ? { rating } : {}),
          ...(mode ? { mode } : {}),
        },
        orderBy: [{ reviewedAt: 'desc' }, { id: 'desc' }],
        take: limit + 1,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
        include: {
          card: {
            include: {
              translations: { where: { nativeLanguageCode: userSettings.nativeLanguageCode } },
            },
          },
        },
      })

      const hasMore = logs.length > limit
      const entries = logs.slice(0, limit).map((l) => ({
        id: l.id,
        cardId: l.cardId,
        lemma: l.card.lemma,
        translation: l.card.translations[0]?.translation ?? '',
        rating: l.rating,
        mode: l.mode,
        durationMs: l.durationMs,
        reviewedAt: l.reviewedAt.toISOString(),
        stateBefore: l.stateBefore,
        stateAfter: l.stateAfter,
      }))

      return { entries, nextCursor: hasMore ? entries[entries.length - 1]!.id : null }
    },
  )
}
