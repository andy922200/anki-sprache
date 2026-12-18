import { env } from '@/config/env.config.js'
import { buildAdapter, type LlmAdapter } from './llmClient.js'

import { ManagedLlmError } from './errors.js'

export { ManagedLlmError } from './errors.js'

let adapter: LlmAdapter | undefined

export function getManagedLlmAdapter(): LlmAdapter {
  if (adapter) return adapter

  const config = env.managedLlm
  if (!config) throw new ManagedLlmError('MANAGED_LLM_NOT_CONFIGURED')

  try {
    adapter = buildAdapter(config.provider, config.apiKey, config.model, async () => {
      const { authorizeManagedAttempt } = await import('./managed-request-limit.js')
      await authorizeManagedAttempt(config.dailyRequestLimit)
    })
  } catch {
    // An SDK initialization error can include credentials in its details.
    throw new ManagedLlmError('MANAGED_LLM_INITIALIZATION_FAILED')
  }
  return adapter
}
