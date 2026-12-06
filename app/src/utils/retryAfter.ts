const SECONDS_PER_MINUTE = 60

// Minutes to wait from a Retry-After header given in seconds, rounded up; null when it has no usable time.
export function retryAfterMinutes(header: unknown): number | null {
  const seconds = typeof header === 'number' ? header : Number.parseInt(String(header ?? ''), 10)
  if (!Number.isFinite(seconds) || seconds <= 0) return null
  return Math.ceil(seconds / SECONDS_PER_MINUTE)
}
