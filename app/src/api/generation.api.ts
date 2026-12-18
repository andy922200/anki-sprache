import { useAxios, type ApiRequestConfig } from '@/composables/useAxios'
import type { GenerationStatusDto } from '@/types/domain'

export async function generateToday(
  opts: { force?: boolean; deckVersion?: string } = {},
): Promise<
  { jobId: string; status: 'queued' } | { jobId: null; status: 'already-done'; cardIds: string[] }
> {
  const axios = useAxios()
  return (
    await axios.post(
      '/generate/today',
      {}, // empty object so axios sends Content-Type: application/json
      { params: { force: opts.force ? 'true' : undefined, deckVersion: opts.deckVersion } },
    )
  ).data
}

export async function getStatus(
  config?: ApiRequestConfig,
  jobId?: string,
): Promise<GenerationStatusDto> {
  const axios = useAxios()
  return (
    await axios.get<GenerationStatusDto>('/generate/status', {
      ...config,
      params: jobId ? { jobId } : undefined,
    })
  ).data
}

export async function generateMore(
  count = 5,
  fillShortfall = false,
  deckVersion?: string,
): Promise<{ jobId: string; status: 'queued' }> {
  const axios = useAxios()
  return (await axios.post('/generate/more', { count, fillShortfall, deckVersion })).data
}
