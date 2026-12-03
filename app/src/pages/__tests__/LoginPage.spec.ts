import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useTheme } from '@/composables/useTheme'
import { i18n } from '@/i18n'
import { type ThemePref, useUiStore } from '@/stores/ui.store'

vi.mock('vue-router', () => ({
  useRoute: () => ({ query: {} }),
  useRouter: () => ({ push: vi.fn() }),
}))
vi.mock('@/api/auth.api', () => ({ googleLogin: vi.fn() }))

import LoginPage from '../LoginPage.vue'

const initialize = vi.fn()
const renderButton = vi.fn()
// Script tags are captured instead of inserted, so nothing is fetched from Google.
let scripts: HTMLScriptElement[] = []

const defineGoogle = () =>
  vi.stubGlobal('google', { accounts: { id: { initialize, renderButton } } })

const mountLogin = () => mount(LoginPage, { global: { plugins: [i18n] } })

const errorToasts = () => useUiStore().toasts.filter((toast) => toast.kind === 'error')

const renderedThemes = () => renderButton.mock.calls.map(([, options]) => options.theme)

async function setTheme(pref: ThemePref) {
  useUiStore().setTheme(pref)
  await flushPromises()
}

async function finishScript(outcome: 'load' | 'error') {
  if (outcome === 'load') defineGoogle()
  scripts.at(-1)?.dispatchEvent(new Event(outcome))
  await flushPromises()
}

// A page left mounted would keep redrawing its button when a later test switches theme.
enableAutoUnmount(afterEach)

describe('LoginPage Google button', () => {
  beforeEach(async () => {
    localStorage.clear()
    setActivePinia(createPinia())
    // App.vue does this in the real app: it keeps the page in step with the theme preference.
    useTheme()
    await setTheme('LIGHT')
    vi.clearAllMocks()
    i18n.global.locale.value = 'en'
    scripts = []
    vi.spyOn(document.head, 'append').mockImplementation((...nodes) => {
      for (const node of nodes) if (node instanceof HTMLScriptElement) scripts.push(node)
    })
    // Stops the toast auto-dismiss timer from running on after the test.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('renders the button when the Google script is already there', async () => {
    defineGoogle()
    mountLogin()
    await flushPromises()

    expect(renderButton).toHaveBeenCalledTimes(1)
    expect(errorToasts()).toHaveLength(0)
  })

  it('renders the button once a slow Google script arrives', async () => {
    mountLogin()
    await flushPromises()
    expect(errorToasts()).toHaveLength(0)

    await finishScript('load')

    expect(initialize).toHaveBeenCalledTimes(1)
    expect(renderButton).toHaveBeenCalledTimes(1)
    expect(errorToasts()).toHaveLength(0)
  })

  it('reports an error when the Google script fails to load', async () => {
    mountLogin()
    await finishScript('error')

    expect(renderButton).not.toHaveBeenCalled()
    expect(errorToasts().map((toast) => toast.message)).toEqual(['Google login script not loaded'])
  })

  it('tries the script again on the next visit after a failure', async () => {
    const first = mountLogin()
    await finishScript('error')
    first.unmount()

    mountLogin()
    await finishScript('load')

    expect(scripts).toHaveLength(2)
    expect(renderButton).toHaveBeenCalledTimes(1)
  })

  it('does nothing if the page is left while the script is loading', async () => {
    const wrapper = mountLogin()
    wrapper.unmount()

    await finishScript('load')

    expect(initialize).not.toHaveBeenCalled()
    expect(renderButton).not.toHaveBeenCalled()
    expect(errorToasts()).toHaveLength(0)
  })

  it('draws the light button in light mode', async () => {
    defineGoogle()
    mountLogin()
    await flushPromises()

    expect(renderedThemes()).toEqual(['outline'])
  })

  it('draws the dark button in dark mode', async () => {
    await setTheme('DARK')
    defineGoogle()
    mountLogin()
    await flushPromises()

    expect(renderedThemes()).toEqual(['outline_dark'])
  })

  it('redraws the button when the theme is switched on the page', async () => {
    defineGoogle()
    mountLogin()
    await flushPromises()

    await setTheme('DARK')
    await setTheme('LIGHT')

    expect(renderedThemes()).toEqual(['outline', 'outline_dark', 'outline'])
    expect(initialize).toHaveBeenCalledTimes(1)
  })

  it('uses the theme picked while the script was loading', async () => {
    mountLogin()
    await setTheme('DARK')
    expect(renderButton).not.toHaveBeenCalled()

    await finishScript('load')

    expect(renderedThemes()).toEqual(['outline_dark'])
  })

  // A dark page puts an opaque white backdrop behind Google's light-scheme iframe.
  it('keeps the button container on the light color scheme', async () => {
    defineGoogle()
    mountLogin()
    await flushPromises()

    const [container] = renderButton.mock.calls[0] ?? []
    expect(container?.classList).toContain('scheme-light')
  })
})
