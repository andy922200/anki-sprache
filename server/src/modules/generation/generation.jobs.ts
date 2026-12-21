import { createHash } from 'node:crypto'
import type { DeckSnapshot, GenerationContext } from './generation.service.js'

export interface GenerationJobData {
  userId: string
  generationDate: string
  automatic?: boolean
  mode?: 'DAILY' | 'ADDITIONAL'
  count?: number
  replace?: boolean
  fillShortfall?: boolean
  context?: GenerationContext
}

export const GENERATION_ACTIONS = ['daily', 'force', 'additional', 'shortfall'] as const
export type GenerationAction = (typeof GENERATION_ACTIONS)[number]

export function deckVersion(deck: DeckSnapshot | null): string {
  return createHash('sha256')
    .update(JSON.stringify(deck && [deck.id, deck.cardIds]))
    .digest('hex')
}
