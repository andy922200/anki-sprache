import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent } from 'vue'
import { i18n } from '@/i18n'
import { type AppUser, useAuthStore } from '@/stores/auth.store'
import { useUiStore } from '@/stores/ui.store'

const mocks = vi.hoisted(() => ({ patchMe: vi.fn(), browserTimezone: vi.fn() }))
vi.mock('@/api/users.api', () => ({ patchMe: mocks.patchMe }))
vi.mock('@/utils/browserTimezone', () => ({ browserTimezone: mocks.browserTimezone }))

import { useTimezoneHint } from '../useTimezoneHint'

const user = (timezone: string): AppUser => ({
  id: 'u1',
  email: 'a@example.com',
  displayName: 'Andy',
  avatarUrl: null,
  timezone,
})

function mountHint() {
  let hint!: ReturnType<typeof useTimezoneHint>
  const Harness = defineComponent({
    setup() {
      hint = useTimezoneHint()
      return () => null
    },
  })
  mount(Harness, { global: { plugins: [i18n] } })
  return hint
}

function setup(opts: { stored: string; browser: string | undefined }) {
  mocks.browserTimezone.mockReturnValue(opts.browser)
  useAuthStore().setUser(user(opts.stored))
  return mountHint()
}

describe('useTimezoneHint', () => {
  beforeEach(() => {
    localStorage.clear()
    setActivePinia(createPinia())
    vi.clearAllMocks()
    i18n.global.locale.value = 'en'
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  })
  afterEach(() => vi.useRealTimers())

  describe('when it is suggested', () => {
    it('suggests the browser zone to an account still on UTC', () => {
      const hint = setup({ stored: 'UTC', browser: 'Asia/Taipei' })

      expect(hint.suggestedTimezone.value).toBe('Asia/Taipei')
      expect(hint.suggestedLabel.value).toContain('Taipei')
    })

    it.each([
      ['an account that already chose a zone', 'Europe/Berlin', 'Asia/Taipei'],
      ['a browser that is also on UTC', 'UTC', 'UTC'],
      ['a browser that reports Etc/UTC', 'UTC', 'Etc/UTC'],
      ['a browser that reports nothing', 'UTC', undefined],
      ['a browser zone the server would reject', 'UTC', 'Etc/GMT-8'],
    ])('stays quiet for %s', (_label, stored, browser) => {
      const hint = setup({ stored, browser })

      expect(hint.suggestedTimezone.value).toBeNull()
    })

    it('stays quiet when nobody is signed in', () => {
      mocks.browserTimezone.mockReturnValue('Asia/Taipei')
      const hint = mountHint()

      expect(hint.suggestedTimezone.value).toBeNull()
    })
  })

  describe('accept', () => {
    it('saves the browser zone and updates the signed-in user', async () => {
      mocks.patchMe.mockResolvedValue(user('Asia/Taipei'))
      const hint = setup({ stored: 'UTC', browser: 'Asia/Taipei' })

      const saved = await hint.accept()

      expect(saved).toBe(true)
      expect(mocks.patchMe).toHaveBeenCalledWith({ timezone: 'Asia/Taipei' })
      expect(useAuthStore().user?.timezone).toBe('Asia/Taipei')
      expect(hint.suggestedTimezone.value).toBeNull()
      expect(useUiStore().toasts.map((t) => t.kind)).toEqual(['success'])
    })

    it('keeps UTC and says so when saving fails', async () => {
      mocks.patchMe.mockRejectedValue(new Error('network'))
      const hint = setup({ stored: 'UTC', browser: 'Asia/Taipei' })

      const saved = await hint.accept()

      expect(saved).toBe(false)
      expect(useAuthStore().user?.timezone).toBe('UTC')
      expect(hint.suggestedTimezone.value).toBe('Asia/Taipei')
      expect(hint.saving.value).toBe(false)
      expect(useUiStore().toasts.map((t) => t.kind)).toEqual(['error'])
    })

    it('ignores a second click while the first is still saving', async () => {
      let finish!: (u: AppUser) => void
      mocks.patchMe.mockReturnValue(new Promise<AppUser>((resolve) => (finish = resolve)))
      const hint = setup({ stored: 'UTC', browser: 'Asia/Taipei' })

      const first = hint.accept()
      const second = await hint.accept()
      finish(user('Asia/Taipei'))
      await first

      expect(second).toBe(false)
      expect(mocks.patchMe).toHaveBeenCalledTimes(1)
    })
  })

  describe('dismiss', () => {
    it('hides the suggestion without changing the account', () => {
      const hint = setup({ stored: 'UTC', browser: 'Asia/Taipei' })

      hint.dismiss()

      expect(hint.suggestedTimezone.value).toBeNull()
      expect(mocks.patchMe).not.toHaveBeenCalled()
      expect(useAuthStore().user?.timezone).toBe('UTC')
    })

    it('stays hidden on the next visit', () => {
      setup({ stored: 'UTC', browser: 'Asia/Taipei' }).dismiss()

      const next = setup({ stored: 'UTC', browser: 'Asia/Taipei' })

      expect(next.suggestedTimezone.value).toBeNull()
    })

    it('stores only a flag, no zone or user data', () => {
      setup({ stored: 'UTC', browser: 'Asia/Taipei' }).dismiss()

      expect(Object.values({ ...localStorage })).toEqual(['true'])
    })
  })
})
