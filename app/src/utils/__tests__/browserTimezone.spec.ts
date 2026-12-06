import { afterEach, describe, expect, it, vi } from 'vitest'
import { browserTimezone } from '../browserTimezone'

const stubZone = (timeZone: string | undefined) =>
  vi
    .spyOn(Intl, 'DateTimeFormat')
    .mockImplementation(
      () => ({ resolvedOptions: () => ({ timeZone }) }) as unknown as Intl.DateTimeFormat,
    )

describe('browserTimezone', () => {
  afterEach(() => vi.restoreAllMocks())

  it('returns the zone the browser reports', () => {
    stubZone('Asia/Taipei')

    expect(browserTimezone()).toBe('Asia/Taipei')
  })

  it('returns undefined when the browser reports nothing usable', () => {
    stubZone('')

    expect(browserTimezone()).toBeUndefined()
  })
})
