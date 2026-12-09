// Re-reading the actions of the piece types right before a show is built. The catalog keeps them in
// memory for the whole session, so a static value changed in Stocka meanwhile (the seconds of a
// `double_pulse`, for instance) would otherwise not reach a rehearsal or a send until the page is
// reloaded.

/** How long building a show may wait for the fresh actions before going on with the ones it has. */
export const ACTIONS_REFRESH_TIMEOUT_MS = 3000

export interface RefreshActionsOptions {
  /** Upper bound of the wait in ms; late answers are still applied. */
  timeoutMs?: number
}

/**
 * Fetches the actions of every type in `typeIds` (deduplicated) and hands each answer to `apply`.
 * A type whose request fails keeps what it had (`apply` is not called). Resolves when every request
 * has settled or after `timeoutMs`, whichever comes first; an answer arriving after the timeout is
 * still applied, so the next build sees it.
 *
 * @returns the type ids applied before it resolved
 */
export async function refreshActionLists<T>(
  typeIds: readonly number[],
  fetchActions: (typeId: number) => Promise<T>,
  apply: (typeId: number, actions: T) => void,
  options: RefreshActionsOptions = {}
): Promise<number[]> {
  const ids = [...new Set(typeIds)]
  if (ids.length === 0) return []
  const timeoutMs = options.timeoutMs ?? ACTIONS_REFRESH_TIMEOUT_MS
  const applied: number[] = []
  let settled = false
  const all = Promise.all(ids.map(async (typeId) => {
    try {
      const actions = await fetchActions(typeId)
      apply(typeId, actions)
      if (!settled) applied.push(typeId)
    } catch {
      // Unreachable or refused: the list already in memory stays.
    }
  }))
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs)
  })
  await Promise.race([all, timeout])
  settled = true
  if (timer !== undefined) clearTimeout(timer)
  return [...applied]
}
