import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import axios, { AxiosError } from 'axios'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { h } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'

const page = { render: () => h('div', 'page') }

const makeRouter = () =>
  createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/login', name: 'login', component: page, meta: { public: true } },
      { path: '/logbook', name: 'logbook', component: page },
    ],
  })

const user = { id: 'u1', email: '', displayName: '', avatarUrl: null, timezone: 'UTC' }

// hydrate() remembers its result for the life of the page, so each test loads the app fresh.
async function mountApp(path: string) {
  vi.resetModules()
  const { default: App } = await import('@/App.vue')
  const { i18n } = await import('@/i18n')
  const { useAuthStore } = await import('@/stores/auth.store')
  i18n.global.locale.value = 'en'
  const pinia = createPinia()
  setActivePinia(pinia)
  const router = makeRouter()
  await router.push(path)
  const wrapper = mount(App, {
    global: {
      plugins: [pinia, i18n, router],
      stubs: { AppHeader: true, AppToast: true, GlobalBusyOverlay: true },
    },
  })
  await flushPromises()
  return { wrapper, router, auth: useAuthStore() }
}

enableAutoUnmount(afterEach)

beforeEach(() => {
  vi.spyOn(axios, 'post').mockResolvedValue({ data: { accessToken: 'token-1' } })
  vi.spyOn(axios, 'get').mockResolvedValue({ data: user })
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('when the session ends while a page is open', () => {
  it('sends the user to the login page and remembers where they were', async () => {
    const { router, auth } = await mountApp('/logbook')
    expect(router.currentRoute.value.fullPath).toBe('/logbook')

    auth.expire()
    await flushPromises()

    expect(router.currentRoute.value.name).toBe('login')
    expect(router.currentRoute.value.query.redirect).toBe('/logbook')
  })

  it('does not step in when the user signs out themselves', async () => {
    const { router, auth } = await mountApp('/logbook')

    auth.clear()
    await flushPromises()

    expect(router.currentRoute.value.fullPath).toBe('/logbook')
  })

  it('goes to the login page again the next time the session ends', async () => {
    const { router, auth } = await mountApp('/logbook')
    auth.expire()
    await flushPromises()
    await router.push('/logbook')
    auth.setUser(user)
    await flushPromises()

    auth.expire()
    await flushPromises()

    expect(router.currentRoute.value.name).toBe('login')
  })

  it('leaves the login page alone', async () => {
    vi.spyOn(axios, 'post').mockRejectedValue(
      new AxiosError('failed', '401', undefined, undefined, {
        status: 401,
        statusText: '',
        data: {},
        headers: {},
        config: { headers: undefined as never },
      }),
    )
    const { router } = await mountApp('/login')

    expect(router.currentRoute.value.fullPath).toBe('/login')
  })
})

describe('when the sign-in check could not be completed', () => {
  const serverDown = () => new AxiosError('Network Error', AxiosError.ERR_NETWORK)

  it('offers a retry instead of showing the page', async () => {
    vi.spyOn(axios, 'post').mockRejectedValue(serverDown())

    const { wrapper } = await mountApp('/logbook')

    expect(wrapper.text()).toContain('Retry')
    expect(wrapper.text()).not.toContain('page')
  })

  it('shows the page once a retry gets through', async () => {
    vi.spyOn(axios, 'post').mockRejectedValueOnce(serverDown())
    const { wrapper, router, auth } = await mountApp('/logbook')

    await wrapper.get('button').trigger('click')
    await flushPromises()

    expect(auth.IS_AUTHENTICATED).toBe(true)
    expect(wrapper.text()).not.toContain('Retry')
    expect(wrapper.text()).toContain('page')
    expect(router.currentRoute.value.fullPath).toBe('/logbook')
  })
})
