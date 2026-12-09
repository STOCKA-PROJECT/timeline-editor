import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ACTIONS_REFRESH_TIMEOUT_MS, refreshActionLists } from '~/utils/refreshActions'

describe('refreshActionLists', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('applies the fresh actions of every type', async () => {
    const store: Record<number, string[]> = { 8: ['old'] }
    const applied = await refreshActionLists(
      [8, 9],
      async id => [`fresh-${id}`],
      (id, actions) => { store[id] = actions }
    )
    expect(applied.sort()).toEqual([8, 9])
    expect(store).toEqual({ 8: ['fresh-8'], 9: ['fresh-9'] })
  })

  it('asks once per type even when the id is repeated', async () => {
    const fetchActions = vi.fn(async (id: number) => [id])
    await refreshActionLists([8, 8, 9, 8], fetchActions, () => undefined)
    expect(fetchActions.mock.calls.map(c => c[0])).toEqual([8, 9])
  })

  it('does nothing without types', async () => {
    const fetchActions = vi.fn(async () => [])
    expect(await refreshActionLists([], fetchActions, () => undefined)).toEqual([])
    expect(fetchActions).not.toHaveBeenCalled()
  })

  it('keeps what a type had when its request fails, and still applies the others', async () => {
    const store: Record<number, string[]> = { 8: ['old-8'], 9: ['old-9'] }
    const applied = await refreshActionLists(
      [8, 9],
      async (id) => {
        if (id === 8) throw new TypeError('Failed to fetch')
        return ['fresh-9']
      },
      (id, actions) => { store[id] = actions }
    )
    expect(applied).toEqual([9])
    expect(store).toEqual({ 8: ['old-8'], 9: ['fresh-9'] })
  })

  it('resolves after the timeout when a request hangs, without the hanging type', async () => {
    const store: Record<number, string[]> = { 8: ['old-8'] }
    const promise = refreshActionLists(
      [8, 9],
      id => id === 8 ? new Promise<string[]>(() => undefined) : Promise.resolve(['fresh-9']),
      (id, actions) => { store[id] = actions },
      { timeoutMs: 500 }
    )
    await vi.advanceTimersByTimeAsync(500)
    expect(await promise).toEqual([9])
    expect(store).toEqual({ 8: ['old-8'], 9: ['fresh-9'] })
  })

  it('does not wait for the timeout when every request answers', async () => {
    const promise = refreshActionLists([8], async () => ['fresh'], () => undefined, { timeoutMs: 60_000 })
    await expect(promise).resolves.toEqual([8])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('still applies an answer that arrives after the timeout', async () => {
    const store: Record<number, string[]> = { 8: ['old'] }
    let release: (actions: string[]) => void = () => undefined
    const promise = refreshActionLists(
      [8],
      () => new Promise<string[]>((resolve) => { release = resolve }),
      (id, actions) => { store[id] = actions },
      { timeoutMs: 100 }
    )
    await vi.advanceTimersByTimeAsync(100)
    expect(await promise).toEqual([])
    release(['late'])
    await vi.advanceTimersByTimeAsync(0)
    expect(store[8]).toEqual(['late'])
  })

  it('waits the default time when none is given', async () => {
    let done = false
    const promise = refreshActionLists([8], () => new Promise<string[]>(() => undefined), () => undefined)
      .then(() => { done = true })
    await vi.advanceTimersByTimeAsync(ACTIONS_REFRESH_TIMEOUT_MS - 1)
    expect(done).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await promise
    expect(done).toBe(true)
  })
})
