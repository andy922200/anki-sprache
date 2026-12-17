import { env } from '@/config/env.config.js'
import { buildAdapter, type LlmAdapter } from './llmClient.js'

export class ManagedLlmError extends Error {
  constructor(readonly code: 'MANAGED_LLM_NOT_CONFIGURED' | 'MANAGED_LLM_INITIALIZATION_FAILED') {
    super(code)
    this.name = 'ManagedLlmError'
  }
}

let adapter: LlmAdapter | undefined

export function getManagedLlmAdapter(): LlmAdapter {
  if (adapter) return adapter

  const config = env.managedLlm
  if (!config) throw new ManagedLlmError('MANAGED_LLM_NOT_CONFIGURED')

  try {
    adapter = buildAdapter(config.provider, config.apiKey, config.model)
  } catch {
    // An SDK initialization error can include credentials in its details.
    throw new ManagedLlmError('MANAGED_LLM_INITIALIZATION_FAILED')
  }
  return adapter
}
