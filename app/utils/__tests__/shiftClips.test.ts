import { describe, expect, it } from 'vitest'
import { maxShiftBackMs, planShift, rippleResize, type ShiftableClip } from '~/utils/shiftClips'

function clip(id: string, trackId: string, startMs: number, durationMs: number): ShiftableClip {
  return { id, trackId, startMs, durationMs }
}

// Two tracks: a light sequence on t1 and a long background audio on t2.
const a = clip('a', 't1', 0, 2000)
const b = clip('b', 't1', 4000, 2000)
const c = clip('c', 't1', 8000, 1000)
const audio = clip('audio', 't2', 1000, 6000)
const late = clip('late', 't2', 9000, 500)
const scene = [a, b, c, audio, late]

const starts = (clips: readonly ShiftableClip[]) => Object.fromEntries(clips.map(x => [x.id, x.startMs]))

function applied<T>(result: { ok: boolean }): T {
  expect(result.ok).toBe(true)
  return result as T
}
function refused(result: { ok: boolean }) {
  expect(result.ok).toBe(false)
  return result as { ok: false, reason: string, clipIds: string[], maxBackMs: number }
}

describe('planShift, adding time', () => {
  it('moves every clip starting at or after the point, in every track', () => {
    const r = applied<{ clips: ShiftableClip[], movedIds: string[] }>(planShift(scene, 4000, 1500))
    expect(starts(r.clips)).toEqual({ a: 0, b: 5500, c: 9500, audio: 1000, late: 10500 })
    expect(r.movedIds).toEqual(['b', 'c', 'late'])
  })

  it('keeps the lengths, the order of the array and the untouched objects', () => {
    const r = applied<{ clips: ShiftableClip[] }>(planShift(scene, 4000, 1500))
    expect(r.clips.map(x => x.id)).toEqual(scene.map(x => x.id))
    expect(r.clips.map(x => x.durationMs)).toEqual(scene.map(x => x.durationMs))
    expect(r.clips[0]).toBe(a)
    expect(r.clips[1]).not.toBe(b)
    expect(b.startMs).toBe(4000)
  })

  it('keeps the other fields of the clips it moves', () => {
    const rich = [{ ...b, pieceTypeActionId: 7, paramValues: { color: 'red' }, label: 'x' }]
    const r = applied<{ clips: typeof rich }>(planShift(rich, 0, 250))
    expect(r.clips[0]).toEqual({ ...rich[0], startMs: 4250 })
  })

  it('a clip starting exactly at the point moves; one ending exactly there neither moves nor crosses', () => {
    const r = applied<{ clips: ShiftableClip[], movedIds: string[], crossingIds: string[] }>(planShift([a, clip('n', 't1', 2000, 500)], 2000, 1000))
    expect(r.movedIds).toEqual(['n'])
    expect(r.crossingIds).toEqual([])
  })

  it('reports the clips that stay across the point', () => {
    const r = applied<{ crossingIds: string[] }>(planShift(scene, 4000, 1500))
    expect(r.crossingIds).toEqual(['audio'])
  })

  it('reports nothing across the point when nothing moves', () => {
    const r = applied<{ movedIds: string[], crossingIds: string[], clips: ShiftableClip[] }>(planShift(scene, 20_000, 1000))
    expect(r.movedIds).toEqual([])
    expect(r.crossingIds).toEqual([])
    expect(r.clips).toEqual(scene)
  })

  it('a zero shift changes nothing', () => {
    const r = applied<{ movedIds: string[], crossingIds: string[], clips: ShiftableClip[] }>(planShift(scene, 4000, 0))
    expect(r.movedIds).toEqual([])
    expect(r.crossingIds).toEqual([])
    expect(r.clips).toEqual(scene)
  })

  it('limits the shift to the tracks given', () => {
    const r = applied<{ clips: ShiftableClip[], movedIds: string[], crossingIds: string[] }>(planShift(scene, 4000, 1500, ['t1']))
    expect(starts(r.clips)).toEqual({ a: 0, b: 5500, c: 9500, audio: 1000, late: 9000 })
    expect(r.movedIds).toEqual(['b', 'c'])
    // The audio is on a track left alone: it does not count as crossing.
    expect(r.crossingIds).toEqual([])
  })

  it('an empty list of tracks moves nothing, null means every track', () => {
    expect(applied<{ movedIds: string[] }>(planShift(scene, 0, 1000, [])).movedIds).toEqual([])
    expect(applied<{ movedIds: string[] }>(planShift(scene, 0, 1000, null)).movedIds).toHaveLength(5)
  })

  it('rounds the point and the amount to whole milliseconds and treats a negative point as 0', () => {
    const r = applied<{ clips: ShiftableClip[] }>(planShift(scene, 3999.6, 100.4))
    expect(starts(r.clips)).toMatchObject({ b: 4100, c: 8100 })
    expect(applied<{ movedIds: string[] }>(planShift(scene, -50, 10)).movedIds).toHaveLength(5)
  })

  it('works on an empty scene', () => {
    expect(planShift([], 1000, 1000)).toEqual({ ok: true, clips: [], movedIds: [], crossingIds: [] })
  })
})

describe('planShift, removing time', () => {
  it('pulls back what starts at or after the point when the stretch is free', () => {
    const r = applied<{ clips: ShiftableClip[], movedIds: string[] }>(planShift([a, b, c], 4000, -2000))
    expect(starts(r.clips)).toEqual({ a: 0, b: 2000, c: 6000 })
    expect(r.movedIds).toEqual(['b', 'c'])
  })

  it('lets a clip land right at the end of the previous one of its track, not inside it', () => {
    expect(planShift([a, b], 4000, -2000).ok).toBe(true)
    const r = refused(planShift([a, b], 4000, -2001))
    expect(r.reason).toBe('overlap')
    expect(r.clipIds).toEqual(['a'])
    expect(r.maxBackMs).toBe(2000)
  })

  it('refuses to go before the start of the show', () => {
    const r = refused(planShift([b], 1000, -1001))
    expect(r.reason).toBe('before_start')
    expect(r.clipIds).toEqual([])
    expect(r.maxBackMs).toBe(1000)
    expect(planShift([b], 1000, -1000).ok).toBe(true)
  })

  it('refuses when a clip that stays starts inside the removed stretch, in any track', () => {
    const r = refused(planShift(scene, 4000, -3500))
    expect(r.reason).toBe('gap_occupied')
    expect(r.clipIds).toEqual(['audio'])
    expect(r.maxBackMs).toBe(2000)
  })

  it('a clip starting right where the removed stretch begins is not in the way', () => {
    // Removing [1000, 4000): the audio starts at 1000 and stays, a (same track as b) ends at 2000.
    const r = refused(planShift(scene, 4000, -3000))
    expect(r.reason).toBe('overlap')
    const free = applied<{ clips: ShiftableClip[] }>(planShift([audio, late, b], 4000, -3000, ['t1']))
    expect(starts(free.clips)).toMatchObject({ b: 1000, audio: 1000, late: 9000 })
  })

  it('does not mind clips that already overlapped before', () => {
    const under = clip('under', 't1', 3000, 4000) // already under b (4000–6000)
    const r = applied<{ clips: ShiftableClip[] }>(planShift([under, b], 4000, -500))
    expect(starts(r.clips)).toEqual({ under: 3000, b: 3500 })
  })

  it('reports as crossing the clips that end inside the removed stretch or after it', () => {
    const r = applied<{ crossingIds: string[] }>(planShift([clip('s', 't2', 0, 3000), b], 4000, -2000))
    expect(r.crossingIds).toEqual(['s'])
    const none = applied<{ crossingIds: string[] }>(planShift([clip('s', 't2', 0, 2000), b], 4000, -2000))
    expect(none.crossingIds).toEqual([])
  })

  it('ignores the clips of other tracks when the tracks are given', () => {
    // On every track the audio (starts at 1000) is inside the removed stretch [500, 4000).
    expect(refused(planShift([b, audio], 4000, -3500)).reason).toBe('gap_occupied')
    expect(planShift([b, audio], 4000, -3500, ['t1']).ok).toBe(true)
  })

  it('changes nothing when refused', () => {
    const before = JSON.stringify(scene)
    planShift(scene, 4000, -3500)
    expect(JSON.stringify(scene)).toBe(before)
  })
})

describe('maxShiftBackMs', () => {
  it('is the whole time before the point when nothing is in the way', () => {
    expect(maxShiftBackMs([b], 4000)).toBe(4000)
    expect(maxShiftBackMs([], 2500)).toBe(2500)
  })

  it('stops at the start of the last clip that stays', () => {
    expect(maxShiftBackMs([audio, clip('x', 't3', 9000, 500)], 9000)).toBe(8000)
  })

  it('stops at the end of the previous clip of the same track', () => {
    expect(maxShiftBackMs([a, b], 4000)).toBe(2000)
    // The limit is the room before the clip, wherever the point is put inside it.
    expect(maxShiftBackMs([a, b], 3000)).toBe(2000)
  })

  it('is 0 when a clip already touches the previous one', () => {
    expect(maxShiftBackMs([a, clip('n', 't1', 2000, 500)], 2000)).toBe(0)
  })

  it('takes the tightest limit over all tracks and only counts the tracks given', () => {
    expect(maxShiftBackMs(scene, 8000)).toBe(2000)
    expect(maxShiftBackMs(scene, 9000, ['t2'])).toBe(2000)
    expect(maxShiftBackMs(scene, 9000, ['t1'])).toBe(1000)
  })

  it('agrees with planShift: that much is accepted, one millisecond more is not', () => {
    for (const from of [0, 2000, 4000, 8000, 9000, 12_000]) {
      const max = maxShiftBackMs(scene, from)
      if (max > 0) expect(planShift(scene, from, -max).ok).toBe(true)
      expect(planShift(scene, from, -(max + 1)).ok).toBe(false)
    }
  })
})

describe('rippleResize', () => {
  it('lengthening a clip pushes everything from its old end on, in every track', () => {
    const r = rippleResize(scene, 'b', 3500)
    expect(r.durationMs).toBe(3500)
    expect(starts(r.clips)).toEqual({ a: 0, b: 4000, c: 9500, audio: 1000, late: 10500 })
    expect(r.clips.find(x => x.id === 'b')!.durationMs).toBe(3500)
    expect(r.movedIds).toEqual(['c', 'late'])
    expect(r.crossingIds).toEqual(['audio'])
  })

  it('a clip starting right at the old end is pushed too', () => {
    const next = clip('n', 't1', 2000, 500)
    const r = rippleResize([a, next], 'a', 3000)
    expect(starts(r.clips)).toEqual({ a: 0, n: 3000 })
  })

  it('shortening pulls back what comes behind', () => {
    const r = rippleResize([a, b, c], 'b', 1000)
    expect(r.durationMs).toBe(1000)
    expect(starts(r.clips)).toEqual({ a: 0, b: 4000, c: 7000 })
  })

  it('shortening stops where a clip that stays starts', () => {
    // late (9000) would be pulled before audio2, which starts at 5000 and stays.
    const audio2 = clip('audio2', 't2', 5000, 500)
    const r = rippleResize([b, audio2, late], 'b', 200)
    expect(r.durationMs).toBe(1000)
    expect(starts(r.clips)).toEqual({ b: 4000, audio2: 5000, late: 8000 })
  })

  it('shortening stops when a clip behind reaches the previous one of its track', () => {
    const before = clip('before', 't2', 0, 5500)
    const r = rippleResize([b, before, clip('after', 't2', 6000, 500)], 'b', 500)
    expect(r.durationMs).toBe(1500)
    expect(starts(r.clips)).toMatchObject({ after: 5500 })
  })

  it('never makes the clip shorter than the minimum', () => {
    expect(rippleResize([b, c], 'b', 0).durationMs).toBe(100)
    expect(rippleResize([b, c], 'b', -500, 250).durationMs).toBe(250)
  })

  it('leaves a clip already shorter than the minimum as it is when asked to shrink', () => {
    const tiny = clip('tiny', 't1', 0, 40)
    expect(rippleResize([tiny, b], 'tiny', 10).durationMs).toBe(40)
  })

  it('the same length changes nothing', () => {
    const r = rippleResize(scene, 'b', 2000)
    expect(r.clips).toEqual(scene)
    expect(r.movedIds).toEqual([])
  })

  it('an unknown clip changes nothing', () => {
    const r = rippleResize(scene, 'nope', 5000)
    expect(r.clips).toEqual(scene)
    expect(r.durationMs).toBe(0)
  })

  it('does not touch the clips it is given', () => {
    const before = JSON.stringify(scene)
    rippleResize(scene, 'b', 9000)
    expect(JSON.stringify(scene)).toBe(before)
  })
})
