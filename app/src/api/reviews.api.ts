import { useAxios } from '@/composables/useAxios'
import type { FsrsRating, ReviewMode, LogbookPage } from '@/types/domain'

export interface SubmitReviewInput {
  cardId: string
  /** The card's review count as shown, so the server can tell a resent rating from a new one. */
  reps: number
  rating: FsrsRating
  mode: ReviewMode
  /** null when the duration is not trustworthy (e.g. card left idle). */
  durationMs: number | null
}

export async function postReview(input: SubmitReviewInput) {
  const axios = useAxios()
  return (
    await axios.post<{
      state: { due: string; stability: number; difficulty: number; state: string }
      nextDueInMinutes: number
    }>('/reviews', input)
  ).data
}

export async function getLogbook(opts: {
  limit?: number
  cursor?: string
  rating?: FsrsRating
  mode?: ReviewMode
}): Promise<LogbookPage> {
  const axios = useAxios()
  return (await axios.get<LogbookPage>('/reviews/logbook', { params: opts })).data
}
