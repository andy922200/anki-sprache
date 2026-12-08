/** Docker kills a container 10 seconds after SIGTERM, so closing gets a little less than that. */
export const SHUTDOWN_DEADLINE_MS = 8000

/**
 * Runs `close` for at most `deadlineMs` and returns the exit code. BullMQ's `close()` never
 * settles while Redis is unreachable, which would otherwise leave the process running for good.
 */
export async function closeWithin(
  close: () => Promise<void>,
  deadlineMs: number,
  onFailure: (err: unknown) => void,
): Promise<number> {
  let timer: NodeJS.Timeout | undefined
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`Still closing after ${deadlineMs} ms`)), deadlineMs)
  })
  try {
    await Promise.race([close(), deadline])
    return 0
  } catch (err) {
    onFailure(err)
    return 1
  } finally {
    clearTimeout(timer)
  }
}
