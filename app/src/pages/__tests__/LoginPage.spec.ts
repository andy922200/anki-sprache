import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { i18n } from '@/i18n'
import { useUiStore } from '@/stores/ui.store'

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

async function finishScript(outcome: 'load' | 'error') {
  if (outcome === 'load') defineGoogle()
  scripts.at(-1)?.dispatchEvent(new Event(outcome))
  await flushPromises()
}

describe('LoginPage Google button', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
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
})
