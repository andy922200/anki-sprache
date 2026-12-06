import { describe, expect, it } from 'vitest'
import { retryAfterMinutes } from '../retryAfter'

describe('retryAfterMinutes', () => {
  it.each([
    ['1500', 25],
    ['3600', 60],
    ['61', 2],
    ['1', 1],
    [90, 2],
  ])('turns Retry-After %j seconds into %i minutes, rounding up', (header, minutes) => {
    expect(retryAfterMinutes(header)).toBe(minutes)
  })

  it.each([[undefined], [null], [''], ['soon'], ['0'], ['-5'], [Number.NaN]])(
    'gives no time for %j, so the caller falls back to a plain message',
    (header) => {
      expect(retryAfterMinutes(header)).toBeNull()
    },
  )
})
