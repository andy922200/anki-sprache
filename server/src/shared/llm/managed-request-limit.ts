import { Redis } from 'ioredis'
import { env } from '@/config/env.config.js'
import { ManagedLlmError } from './errors.js'

const KEY = 'managed-llm:requests'
const CHECK_AND_INCREMENT = `
local now = tonumber(redis.call('TIME')[1])
local day = math.floor(now / 86400)
local stored = redis.call('GET', KEYS[1])
local used = 0
if stored then
  local storedDay, count = string.match(stored, '^(%d+):(%d+)$')
  if not count or tonumber(storedDay) > day then return -1 end
  if tonumber(storedDay) == day then used = tonumber(count) end
end
if used >= tonumber(ARGV[1]) then return 0 end
redis.call('SET', KEYS[1], day .. ':' .. (used + 1), 'EXAT', (day + 1) * 86400)
return 1
`

let connection: Redis | undefined
// One in-flight or finished first connection per process, so simultaneous callers share it
// instead of racing the connect. A failed attempt clears it so the next caller can try again.
let opening: Promise<Redis> | undefined

async function openConnection(): Promise<Redis> {
  const client = new Redis(env.REDIS_URL, {
    commandTimeout: 2000,
    connectTimeout: 2000,
    maxRetriesPerRequest: 0,
    enableOfflineQueue: false,
    autoResendUnfulfilledCommands: false,
    lazyConnect: true,
  }).on('error', () => {
    // Each rejected authorization is reported as a fixed error by its caller.
  })
  connection = client
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      client.connect(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('MANAGED_LLM_SAFETY_TIMEOUT')), 2000)
      }),
    ])
    return client
  } catch (err) {
    client.disconnect()
    if (connection === client) connection = undefined
    throw err
  } finally {
    clearTimeout(timer)
  }
}

function sharedConnection(): Promise<Redis> {
  if (!opening) {
    const attempt = openConnection()
    opening = attempt
    attempt.catch(() => {
      if (opening === attempt) opening = undefined
    })
  }
  return opening
}

export async function authorizeManagedAttempt(
  max: number,
  redis?: { eval(script: string, keyCount: number, key: string, max: number): Promise<unknown> },
): Promise<void> {
  let result: unknown
  try {
    result = await (redis ?? (await sharedConnection())).eval(CHECK_AND_INCREMENT, 1, KEY, max)
  } catch {
    throw new ManagedLlmError('MANAGED_LLM_SAFETY_UNAVAILABLE')
  }
  if (result === 0) throw new ManagedLlmError('MANAGED_LLM_DAILY_LIMIT_REACHED')
  if (result !== 1) throw new ManagedLlmError('MANAGED_LLM_SAFETY_UNAVAILABLE')
}

export function closeManagedRequestLimit(): void {
  connection?.disconnect()
  connection = undefined
  opening = undefined
}
