import { LlmRequestError } from '../errors.js'
import { getManagedLlmAdapter } from '../managed-llm.js'
import { closeManagedRequestLimit } from '../managed-request-limit.js'

process.on('disconnect', () => {
  closeManagedRequestLimit()
  process.exitCode = 0
})

process.on('message', async (count: unknown) => {
  if (typeof count !== 'number' || !Number.isInteger(count) || count < 1 || count > 10) return
  const adapter = getManagedLlmAdapter()
  const results = await Promise.all(
    Array.from({ length: count }, async () => {
      try {
        await adapter.complete({ system: 'Synthetic test', user: 'Return JSON', attempts: 2 })
        return 'ok'
      } catch (err) {
        return err instanceof LlmRequestError ? err.code : 'unexpected'
      }
    }),
  )
  process.send?.(results)
})
process.send?.('ready')
