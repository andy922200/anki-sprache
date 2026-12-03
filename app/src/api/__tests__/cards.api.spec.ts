import type { InternalAxiosRequestConfig } from 'axios'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it } from 'vitest'
import { useAxios } from '@/composables/useAxios'
import { ensureExamples, getCard } from '../cards.api'

const sent: InternalAxiosRequestConfig[] = []

describe('cards API timeouts', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    sent.length = 0
    // Only the transport is replaced, so the timeout is the one the shared instance would apply.
    useAxios().defaults.adapter = async (config) => {
      sent.push(config)
      return { data: {}, status: 200, statusText: 'OK', headers: {}, config }
    }
  })

  it('gives example generation longer than the server holds a duplicate request', async () => {
    await ensureExamples('a')

    expect(sent[0]?.timeout).toBe(30 * 1000)
  })

  it('leaves other requests on the shared timeout', async () => {
    await getCard('a')

    expect(sent[0]?.timeout).toBe(15 * 1000)
  })
})
