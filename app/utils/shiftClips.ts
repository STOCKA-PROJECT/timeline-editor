// Adding or removing time in the middle of a show: every clip that starts at or after a point moves
// by the same amount, so making one action longer does not mean moving by hand all that come after.
// The backend's `shift_clips` operation (`SceneEditor.shiftClips`) follows the same rules.

/** The part of a clip that matters when time is added or removed. */
export interface ShiftableClip {
  id: string
  trackId: string
  startMs: number
  durationMs: number
}

/**
 * Why time cannot be removed:
 * - `before_start`: more time than there is before the point;
 * - `gap_occupied`: a clip that stays starts inside the stretch being removed;
 * - `overlap`: a clip would land on top of one of its track that stays.
 */
export type ShiftRefusal = 'before_start' | 'gap_occupied' | 'overlap'

export interface ShiftApplied<T> {
  ok: true
  /** Every clip of the scene, the moved ones with their new start. */
  clips: T[]
  movedIds: string[]
  /**
   * Clips that stay and reach past the point (a background audio…): what comes after them no longer
   * falls on the same moment of theirs.
   */
  crossingIds: string[]
}

export interface ShiftRefused {
  ok: false
  reason: ShiftRefusal
  /** The clips in the way (none for `before_start`). */
  clipIds: string[]
  /** How much time could be removed at that point instead (ms, ≥ 0). */
  maxBackMs: number
}

export type ShiftResult<T> = ShiftApplied<T> | ShiftRefused

const end = (c: ShiftableClip) => c.startMs + c.durationMs

function scopeOf(trackIds?: readonly string[] | null): (c: ShiftableClip) => boolean {
  if (!trackIds) return () => true
  const set = new Set(trackIds)
  return c => set.has(c.trackId)
}

/**
 * How much time can be removed right before `fromMs` (ms, ≥ 0): no more than there is, never past
 * the start of a clip that stays, and never pushing a clip onto one of its own track that ended
 * before it. Clips outside `trackIds` (every track when omitted) do not count.
 */
export function maxShiftBackMs(clips: readonly ShiftableClip[], fromMs: number, trackIds?: readonly string[] | null): number {
  const inScope = scopeOf(trackIds)
  const from = Math.max(0, Math.round(fromMs))
  const scoped = clips.filter(inScope)
  const staying = scoped.filter(c => c.startMs < from)
  const moving = scoped.filter(c => c.startMs >= from)
  let max = from
  for (const s of staying) max = Math.min(max, from - s.startMs)
  for (const m of moving) {
    for (const s of staying) {
      if (s.trackId === m.trackId && end(s) <= m.startMs) max = Math.min(max, m.startMs - end(s))
    }
  }
  return Math.max(0, max)
}

/**
 * Moves every clip starting at or after `fromMs` by `deltaMs` (positive adds time there, negative
 * removes the stretch right before it), in the tracks given or in all of them. Adding always works;
 * removing is refused, changing nothing, when it would go before the start of the show, when a clip
 * that stays starts inside the removed stretch, or when a clip would land on one of its track.
 */
export function planShift<T extends ShiftableClip>(
  clips: readonly T[],
  fromMs: number,
  deltaMs: number,
  trackIds?: readonly string[] | null
): ShiftResult<T> {
  const inScope = scopeOf(trackIds)
  const from = Math.max(0, Math.round(fromMs))
  const delta = Math.round(deltaMs)
  const scoped = clips.filter(inScope)
  const staying = scoped.filter(c => c.startMs < from)
  const moving = scoped.filter(c => c.startMs >= from)

  if (delta < 0) {
    const refused = (reason: ShiftRefusal, clipIds: string[]): ShiftRefused =>
      ({ ok: false, reason, clipIds, maxBackMs: maxShiftBackMs(clips, from, trackIds) })
    if (from + delta < 0) return refused('before_start', [])
    const inGap = staying.filter(s => s.startMs > from + delta)
    if (inGap.length) return refused('gap_occupied', inGap.map(c => c.id))
    const hit = new Set<string>()
    for (const m of moving) {
      for (const s of staying) {
        if (s.trackId === m.trackId && end(s) <= m.startMs && end(s) > m.startMs + delta) hit.add(s.id)
      }
    }
    if (hit.size) return refused('overlap', [...hit])
  }

  const movedIds = delta === 0 ? [] : moving.map(c => c.id)
  const moved = new Set(movedIds)
  const reach = from + Math.min(delta, 0)
  return {
    ok: true,
    clips: clips.map(c => (moved.has(c.id) ? { ...c, startMs: c.startMs + delta } : c)),
    movedIds,
    crossingIds: movedIds.length ? staying.filter(s => end(s) > reach).map(c => c.id) : []
  }
}

export interface RippleResize<T> {
  /** Every clip of the scene: the resized one and the ones pushed or pulled after it. */
  clips: T[]
  /** The length the clip got (a shorter one may be held back by what cannot move). */
  durationMs: number
  movedIds: string[]
  crossingIds: string[]
}

/**
 * Resizes a clip from its right edge taking along everything that starts at or after its old end,
 * in every track. Shortening stops where the clips behind can no longer come closer (see
 * {@link maxShiftBackMs}); the clip itself never gets shorter than `minMs`.
 */
export function rippleResize<T extends ShiftableClip>(clips: readonly T[], clipId: string, desiredDurationMs: number, minMs = 100): RippleResize<T> {
  const clip = clips.find(c => c.id === clipId)
  if (!clip) return { clips: [...clips], durationMs: 0, movedIds: [], crossingIds: [] }
  const oldEnd = end(clip)
  const others = clips.filter(c => c.id !== clipId)
  const shortest = Math.max(minMs, clip.durationMs - maxShiftBackMs(others, oldEnd))
  const durationMs = Math.max(Math.min(shortest, clip.durationMs), Math.round(desiredDurationMs))
  const plan = planShift(others, oldEnd, durationMs - clip.durationMs)
  if (!plan.ok) return { clips: [...clips], durationMs: clip.durationMs, movedIds: [], crossingIds: [] }
  const byId = new Map(plan.clips.map(c => [c.id, c]))
  return {
    clips: clips.map(c => (c.id === clipId ? { ...c, durationMs } : byId.get(c.id)!)),
    durationMs,
    movedIds: plan.movedIds,
    crossingIds: plan.crossingIds
  }
}

/** What to tell the user when clips stay across the point where time was added or removed. */
export function crossingNotice(count: number): string {
  return count === 1
    ? 'Un clip comença abans d’aquest punt i hi passa per sobre: no s’ha mogut, i el que ve darrere ja no coincideix amb el mateix moment d’aquest clip.'
    : `${count} clips comencen abans d’aquest punt i hi passen per sobre: no s’han mogut, i el que ve darrere ja no coincideix amb el mateix moment d’aquests clips.`
}
