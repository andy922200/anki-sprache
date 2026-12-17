import { describe, expect, it } from 'vitest'
import { scheduleReview } from '../scheduler.js'

const NOW = new Date('2026-03-10T08:00:00.000Z')
const CARD_ID = 'card-1'
const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE

type Current = NonNullable<Parameters<typeof scheduleReview>[1]>

const ago = (ms: number) => new Date(NOW.getTime() - ms)
const minutesUntil = (due: Date) => (due.getTime() - NOW.getTime()) / MINUTE
const daysUntil = (due: Date) => (due.getTime() - NOW.getTime()) / DAY

/** A card in long-term review, due today after a 10-day interval. */
function reviewCard(overrides: Partial<Current> = {}): Current {
  return {
    due: NOW,
    stability: 10,
    difficulty: 5,
    scheduledDays: 10,
    learningSteps: 0,
    reps: 4,
    lapses: 1,
    state: 'REVIEW',
    lastReview: ago(10 * DAY),
    ...overrides,
  }
}

describe('first review of a card', () => {
  it.each([
    ['AGAIN', 1],
    ['HARD', 5.5],
    ['GOOD', 10],
  ] as const)('%s keeps it in learning, back in %s minutes', (rating, minutes) => {
    const { nextState, snapshot } = scheduleReview(CARD_ID, null, rating, NOW)

    expect(nextState).toMatchObject({
      state: 'LEARNING',
      reps: 1,
      lapses: 0,
      scheduledDays: 0,
      lastReview: NOW,
    })
    expect(minutesUntil(nextState.due)).toBe(minutes)
    expect(snapshot).toEqual({
      stateBefore: 'NEW',
      stateAfter: 'LEARNING',
      stabilityBefore: 0,
      stabilityAfter: nextState.stability,
      difficultyBefore: 0,
      difficultyAfter: nextState.difficulty,
    })
  })

  it('EASY graduates it straight to review, days ahead', () => {
    const { nextState } = scheduleReview(CARD_ID, null, 'EASY', NOW)

    expect(nextState.state).toBe('REVIEW')
    expect(nextState.scheduledDays).toBeGreaterThanOrEqual(1)
    expect(daysUntil(nextState.due)).toBe(nextState.scheduledDays)
  })
})

describe('later reviews', () => {
  // The step a learning card is on is stored between reviews; losing it would repeat steps.
  it('graduates on the second GOOD, using the stored learning step', () => {
    const first = scheduleReview(CARD_ID, null, 'GOOD', NOW).nextState

    const second = scheduleReview(CARD_ID, first, 'GOOD', first.due).nextState

    expect(first.learningSteps).toBe(1)
    expect(second).toMatchObject({ state: 'REVIEW', reps: 2 })
    expect(second.scheduledDays).toBeGreaterThanOrEqual(1)
  })

  it('counts a lapse and relearns a forgotten review card', () => {
    const { nextState, snapshot } = scheduleReview(CARD_ID, reviewCard(), 'AGAIN', NOW)

    expect(nextState).toMatchObject({ state: 'RELEARNING', reps: 5, lapses: 2 })
    expect(minutesUntil(nextState.due)).toBe(10)
    expect(nextState.stability).toBeLessThan(10)
    expect(snapshot).toMatchObject({
      stateBefore: 'REVIEW',
      stateAfter: 'RELEARNING',
      stabilityBefore: 10,
      difficultyBefore: 5,
    })
  })

  it('spaces the card further the easier it was', () => {
    const [hard, good, easy] = (['HARD', 'GOOD', 'EASY'] as const).map(
      (rating) => scheduleReview(CARD_ID, reviewCard(), rating, NOW).nextState,
    )

    expect(hard!.scheduledDays).toBeLessThan(good!.scheduledDays)
    expect(good!.scheduledDays).toBeLessThan(easy!.scheduledDays)
    expect(good!.scheduledDays).toBeGreaterThan(10)
    expect(good!.state).toBe('REVIEW')
  })

  it('rewards remembering after a longer gap with more stability', () => {
    const soon = scheduleReview(CARD_ID, reviewCard({ lastReview: ago(DAY) }), 'GOOD', NOW)
    const late = scheduleReview(CARD_ID, reviewCard({ lastReview: ago(30 * DAY) }), 'GOOD', NOW)

    expect(late.nextState.stability).toBeGreaterThan(soon.nextState.stability)
  })

  it('never schedules past the 100-year cap', () => {
    const card = reviewCard({ stability: 1_000_000, scheduledDays: 36500 })

    const { nextState } = scheduleReview(CARD_ID, card, 'EASY', NOW)

    expect(nextState.scheduledDays).toBeLessThanOrEqual(36500)
  })

  it('leaves the stored card it was given unchanged', () => {
    const card = reviewCard()

    scheduleReview(CARD_ID, card, 'AGAIN', NOW)

    expect(card).toEqual(reviewCard())
  })
})

describe('interval fuzz', () => {
  const intervalFor = (cardId: string) =>
    scheduleReview(cardId, reviewCard({ stability: 30, scheduledDays: 30 }), 'GOOD', NOW).nextState
      .scheduledDays

  it('gives the same card and review the same interval every time', () => {
    expect(intervalFor('card-a')).toBe(intervalFor('card-a'))
  })

  // The fuzz is seeded by the card id; one id for every card would undo the spreading.
  it('spreads different cards at the same stage over different days', () => {
    const days = new Set(Array.from({ length: 50 }, (_, i) => intervalFor(`card-${i}`)))

    expect(days.size).toBeGreaterThan(3)
  })
})
