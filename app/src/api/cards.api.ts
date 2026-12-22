import { useAxios, type ApiRequestConfig } from '@/composables/useAxios'
import type { CardDto } from '@/types/domain'

// The server holds a second request for the same card for up to LOCK_WAIT_TIMEOUT_MS (20s, in
// server/src/modules/cards/cards.service.ts), so this must stay longer than that.
const ENSURE_EXAMPLES_TIMEOUT_MS = 30 * 1000

export async function getDue(config?: ApiRequestConfig): Promise<CardDto[]> {
  const axios = useAxios()
  return (await axios.get<CardDto[]>('/cards/due', config)).data
}

export async function getDueCount(config?: ApiRequestConfig): Promise<number> {
  const axios = useAxios()
  return (await axios.get<{ total: number }>('/cards/due/count', config)).data.total
}

export async function ensureExamples(cardId: string): Promise<CardDto> {
  const axios = useAxios()
  // Slow enough to outlive the page that asked; the cards store reports the failures.
  const config: ApiRequestConfig = { skipErrorToast: true, timeout: ENSURE_EXAMPLES_TIMEOUT_MS }
  return (await axios.post<CardDto>(`/cards/${cardId}/examples/ensure`, {}, config)).data
}

export async function getCard(id: string): Promise<CardDto> {
  const axios = useAxios()
  return (await axios.get<CardDto>(`/cards/${id}`)).data
}

export async function getToday(config?: ApiRequestConfig): Promise<CardDto[]> {
  const axios = useAxios()
  return (await axios.get<CardDto[]>('/cards/today', config)).data
}

export async function fetchLemmaAudio(cardId: string): Promise<string> {
  const axios = useAxios()
  const res = await axios.post<{ audioUrl: string }>(`/audio/lemma/${cardId}`)
  return res.data.audioUrl
}

export async function fetchExampleAudio(exampleId: string): Promise<string> {
  const axios = useAxios()
  const res = await axios.post<{ audioUrl: string }>(`/audio/examples/${exampleId}`)
  return res.data.audioUrl
}
