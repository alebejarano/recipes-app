import { onlineManager } from '@tanstack/react-query'

const runners = new Set<{ reset: () => void; pause: () => void }>()
type SyncScope = 'recipes' | 'notes' | 'folders' | 'shopping-list'
const listeners = new Set<(scope: SyncScope) => void>()
let active = true

export function subscribeSyncCompletion(listener: (scope: SyncScope) => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

// The bootstrap owns lifecycle and connectivity. A reconnect or foreground
// transition is a fresh opportunity, so it needn't wait for an old backoff.
export function setSyncActive(value: boolean) {
  active = value
  if (!value) for (const runner of runners) runner.pause()
}

export function resetSyncBackoff() {
  for (const runner of runners) runner.reset()
}

export function createSyncRunner(run: () => Promise<void>, onError: (error: unknown) => void, scope: SyncScope) {
  let inFlight: Promise<void> | null = null
  let requested = false
  let failures = 0
  let nextAttemptAt = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  // Prevent a request started before a lifecycle reset from scheduling a stale retry.
  let generation = 0

  function clearTimer() {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
  }

  runners.add({
    pause: () => { generation += 1; clearTimer() },
    reset: () => { generation += 1; failures = 0; nextAttemptAt = 0; clearTimer() },
  })

  function trigger(options?: { force?: boolean }): Promise<void> {
    if (!active || !onlineManager.isOnline()) return Promise.resolve()
    if (options?.force) {
      failures = 0
      nextAttemptAt = 0
      clearTimer()
    }
    if (inFlight) {
      requested = true
      return inFlight
    }
    if (Date.now() < nextAttemptAt) return Promise.resolve()
    clearTimer()
    const startedGeneration = generation
    inFlight = (async () => {
      try {
        do {
          requested = false
          if (!active || !onlineManager.isOnline()) break
          await run()
          failures = 0
          nextAttemptAt = 0
          for (const listener of listeners) listener(scope)
        } while (requested)
      } catch (error) {
        onError(error)
        requested = false
        if (generation === startedGeneration && active && onlineManager.isOnline()) {
          failures += 1
          // 5 seconds to 5 minutes, with jitter so devices don't retry together.
          const delay = Math.ceil(Math.min(300_000, 5_000 * 2 ** Math.min(failures - 1, 6) * (0.8 + Math.random() * 0.4)))
          nextAttemptAt = Date.now() + delay
          timer = setTimeout(() => { timer = undefined; void trigger() }, delay)
        } else if (active && onlineManager.isOnline()) {
          // Reconnected while the old request was still failing. Honor the
          // fresh request after this promise releases its in-flight lock.
          timer = setTimeout(() => { timer = undefined; void trigger() }, 0)
        }
      } finally {
        inFlight = null
      }
    })()
    return inFlight
  }

  return trigger
}
