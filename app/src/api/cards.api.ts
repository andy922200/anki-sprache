import { useAxios, type ApiRequestConfig } from '@/composables/useAxios'
import type { CardDto } from '@/types/domain'

export async function getDue(config?: ApiRequestConfig): Promise<CardDto[]> {
  const axios = useAxios()
  return (await axios.get<CardDto[]>('/cards/due', config)).data
}

export async function ensureExamples(cardId: string): Promise<CardDto> {
  const axios = useAxios()
  // Slow enough to outlive the page that asked; the cards store reports the failures.
  const config: ApiRequestConfig = { skipErrorToast: true }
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
