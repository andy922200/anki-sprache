import { DefaultScheduler, Rating, State } from 'ts-fsrs'
import type { FsrsRating, FsrsState, UserCardState } from '@/generated/prisma/client.js'

// `version` is explicit: the default model is FSRS-7, but stored stability and difficulty
// come from FSRS-6, so changing the model needs its own migration.
const scheduler = await DefaultScheduler({
  version: 'FSRS-6',
  enableFuzz: true,
  maximumInterval: 36500,
})

type FsrsCard = ReturnType<typeof scheduler.newCard>
type FsrsStateValue = FsrsCard['state']

const RATING_MAP = {
  AGAIN: Rating.Again,
  HARD: Rating.Hard,
  GOOD: Rating.Good,
  EASY: Rating.Easy,
} as const satisfies Record<FsrsRating, number>

const STATE_TO_PRISMA: Record<FsrsStateValue, FsrsState> = {
  [State.New]: 'NEW',
  [State.Learning]: 'LEARNING',
  [State.Review]: 'REVIEW',
  [State.Relearning]: 'RELEARNING',
}

const PRISMA_TO_STATE: Record<FsrsState, FsrsStateValue> = {
  NEW: State.New,
  LEARNING: State.Learning,
  REVIEW: State.Review,
  RELEARNING: State.Relearning,
}

const SCHEDULE_STATUS: Record<FsrsState, FsrsCard['scheduleStatus']> = {
  NEW: 'new',
  LEARNING: 'learning',
  REVIEW: 'review',
  RELEARNING: 'learning',
}

export interface ScheduleResult {
  nextState: {
    due: Date
    stability: number
    difficulty: number
    scheduledDays: number
    learningSteps: number
    reps: number
    lapses: number
    state: FsrsState
    lastReview: Date
  }
  snapshot: {
    stabilityBefore: number
    stabilityAfter: number
    difficultyBefore: number
    difficultyAfter: number
    stateBefore: FsrsState
    stateAfter: FsrsState
  }
}

/**
 * `cardId` seeds the fuzz together with the review count: one id for every card would give all
 * cards at the same stage the same interval, so pass the real card id.
 */
export function scheduleReview(
  cardId: string,
  current: Pick<
    UserCardState,
    | 'due'
    | 'stability'
    | 'difficulty'
    | 'scheduledDays'
    | 'learningSteps'
    | 'reps'
    | 'lapses'
    | 'state'
    | 'lastReview'
  > | null,
  rating: FsrsRating,
  now: Date = new Date(),
): ScheduleResult {
  const baseCard: FsrsCard = current
    ? {
        cardId,
        dueAt: current.due,
        stability: current.stability,
        difficulty: current.difficulty,
        scheduledDays: current.scheduledDays,
        learningStep: current.learningSteps,
        reps: current.reps,
        lapses: current.lapses,
        state: PRISMA_TO_STATE[current.state],
        scheduleStatus: SCHEDULE_STATUS[current.state],
        lastReviewAt: current.lastReview,
      }
    : scheduler.newCard({ now, cardId })

  const { card } = scheduler.review({ card: baseCard, now, grade: RATING_MAP[rating] })

  return {
    nextState: {
      due: card.dueAt,
      stability: card.stability,
      difficulty: card.difficulty,
      scheduledDays: card.scheduledDays,
      learningSteps: card.learningStep,
      reps: card.reps,
      lapses: card.lapses,
      state: STATE_TO_PRISMA[card.state],
      lastReview: card.lastReviewAt ?? now,
    },
    snapshot: {
      stabilityBefore: baseCard.stability,
      stabilityAfter: card.stability,
      difficultyBefore: baseCard.difficulty,
      difficultyAfter: card.difficulty,
      stateBefore: STATE_TO_PRISMA[baseCard.state],
      stateAfter: STATE_TO_PRISMA[card.state],
    },
  }
}
