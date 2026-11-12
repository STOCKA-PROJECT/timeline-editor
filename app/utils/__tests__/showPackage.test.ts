import { describe, expect, it } from 'vitest'
import type { ShowPackage } from '~/types/show'
import { assembleShowPackage, buildShowPackage, serializeShowPackage, showHash, showHashInput } from '~/utils/showPackage'
import sample from './fixtures/belen-2026.show.json'
import * as fx from './fixtures/belen2026'
import type { PieceListItemDto, PieceTypeActionResponseDto, PortResponseDto } from '~/types/api'
import type { SceneClip, SceneDocument, SceneTrack } from '~/types/editor'
import type { CatalogLookups } from '~/utils/exportBundle'
import { commonPositionNames, findPosition, positionNames, positionsOf, resolvePosition, upsertPosition } from '~/utils/headPositions'

const expected = sample as ShowPackage

function input(overrides: Partial<Parameters<typeof buildShowPackage>[0]> = {}) {
  return { doc: fx.document(), catalog: fx.catalogLookups, orgPorts: fx.ports, ...fx.META, ...overrides }
}

function codes(issues: { code: string }[]) {
  return issues.map(i => i.code)
}

describe('buildShowPackage', () => {
  it('exports the 2026 slice exactly as the shared sample, hash included', async () => {
    const { pkg, errors, warnings } = await buildShowPackage(input())
    expect(errors).toEqual([])
    expect(codes(warnings)).toEqual([])
    expect(pkg).toEqual(expected)
  })

  it('computes the same hash as rpi4-system/tools/show_hash.py', async () => {
    const { meta, ...body } = expected
    expect(await showHash(body)).toBe(meta.hash)
  })

  it('the hash ignores meta and changes with content', async () => {
    const { pkg } = await buildShowPackage(input())
    const { pkg: renamed } = await buildShowPackage(input({ timelineName: 'Altre nom', now: () => '2030-01-01T00:00:00.000Z' }))
    expect(renamed!.meta.hash).toBe(pkg!.meta.hash)
    const doc = fx.document()
    doc.clips[6]!.startMs = 7500
    const { pkg: changed } = await buildShowPackage(input({ doc }))
    expect(changed!.meta.hash).not.toBe(pkg!.meta.hash)
  })

  it('hash input is canonical: sorted keys, no whitespace, integral numbers without decimals', () => {
    const { meta, ...body } = expected
    const text = showHashInput(body)
    expect(text.startsWith('{"assets":{"audio":["nature.mp3"]},"board":"rpi4b"')).toBe(true)
    // No whitespace outside string values ("Pulsador Belen" keeps its space).
    expect(text.replace(/"[^"]*"/g, '')).not.toMatch(/\s/)
    expect(text).toContain('"duration":10,')
  })

  it('emits one event per port of the item that belongs to the action\'s piece type, in port order', () => {
    const doc = fx.document()
    const casa = doc.items.find(i => i.id === 'i-casasimple')!
    casa.ports = [8, 9] // CasaSimple i CasaDoble, both segments of SEGMENT_TYPE
    const { body, issues } = assembleShowPackage(input({ doc }))
    expect(issues.filter(i => i.level === 'error')).toEqual([])
    // CasaSimple's clip drives both of its ports; CasaDoble's own clip still drives CasaDoble.
    const fills = body.timeline.filter(e => e.t === 0 && e.action === 'fill' && (e.target === 'CasaSimple' || e.target === 'CasaDoble'))
    expect(fills.map(e => e.target)).toEqual(['CasaSimple', 'CasaDoble', 'CasaDoble'])
    expect(fills[0]!.params).toEqual(fills[1]!.params)
  })

  it('refuses a port playing a type the piece lacks and fails when no port plays the action\'s type', () => {
    const doc = fx.document()
    const focos = doc.items.find(i => i.id === 'i-focos')!
    focos.ports = [1, 6] // a relay of RELAY_TYPE and a segment of SEGMENT_TYPE, which Focos does not have
    const mixed = assembleShowPackage(input({ doc }))
    expect(mixed.body.timeline.filter(e => e.target === 'Fondo1' && e.action === 'turn_on')).toEqual([])
    expect(codes(mixed.issues.filter(i => i.level === 'error'))).toEqual(['E_PORT_TYPE_MISMATCH'])
    expect(mixed.issues[0]!.message).toContain('«Fondo1»')
    expect(mixed.issues[0]!.message).toContain('«Focos»')

    focos.ports = [6]
    const { issues } = assembleShowPackage(input({ doc }))
    expect(codes(issues.filter(i => i.level === 'error'))).toContain('E_NO_PORT')
    const noPort = issues.find(i => i.code === 'E_NO_PORT')!.message
    expect(noPort).toContain('«Tipus 1»')
    expect(noPort).toContain('«Encendre»')
  })

  it('drives one port per type of the piece according to portTypes', () => {
    // Focos gets a second relay type (TIMED_RELAY_TYPE) and two relays of the organization: port 1
    // keeps playing its own type, port 2 (Sembra's, of RELAY_TYPE) plays the timed type.
    const focosPiece = { ...fx.pieces[0]!, pieceTypes: [{ id: fx.RELAY_TYPE, name: 'Relé', kind: 'relay' as const }, { id: fx.TIMED_RELAY_TYPE, name: 'Llum', kind: 'relay' as const }] }
    const lookups = { ...fx.catalogLookups, pieceById: (id: number) => (id === 1 ? focosPiece : fx.catalogLookups.pieceById(id)) }
    const doc = fx.document()
    const focos = doc.items.find(i => i.id === 'i-focos')!
    focos.ports = [1, 2]
    focos.portTypes = { 2: fx.TIMED_RELAY_TYPE }
    doc.items = doc.items.filter(i => i.id !== 'i-sembra')
    doc.clips = [
      { id: 'k1', trackId: 't-i-focos', pieceTypeActionId: 13, startMs: 0, durationMs: 1000, paramValues: {} }, // turn_on of RELAY_TYPE
      { id: 'k2', trackId: 't-i-focos', pieceTypeActionId: 41, startMs: 500, durationMs: 2000, paramValues: {} } // turn_on of TIMED_RELAY_TYPE
    ]
    const { body, issues, pieces } = assembleShowPackage(input({ doc, catalog: lookups }))
    expect(issues.filter(i => i.level === 'error')).toEqual([])
    expect(body.timeline.map(e => [e.t, e.target, e.action])).toEqual([[0, 'Focos', 'turn_on'], [500, 'Sembra', 'turn_on']])
    expect(body.timeline[1]!.params).toEqual({ time: 2 })
    // The ports of the piece play different types: meta.pieces tells them apart by type.
    expect(pieces).toMatchObject({ Focos: ['Focos · Relé'], Sembra: ['Focos · Llum'] })

    // A port playing both types names both; ports of a single type keep the plain piece name.
    focos.portTypes = { 2: [fx.RELAY_TYPE, fx.TIMED_RELAY_TYPE] }
    expect(assembleShowPackage(input({ doc, catalog: lookups })).pieces).toMatchObject({ Focos: ['Focos · Relé'], Sembra: ['Focos · Relé / Llum'] })
    focos.portTypes = { 2: fx.RELAY_TYPE }
    expect(assembleShowPackage(input({ doc, catalog: lookups })).pieces).toMatchObject({ Focos: ['Focos'], Sembra: ['Focos'] })
    focos.portTypes = { 2: fx.TIMED_RELAY_TYPE }

    // A role of another kind is refused like the backend does.
    focos.portTypes = { 2: fx.TIMED_RELAY_TYPE, 1: fx.SEGMENT_TYPE }
    focosPiece.pieceTypes.push({ id: fx.SEGMENT_TYPE, name: 'Segment', kind: 'led_segment' as never })
    const bad = assembleShowPackage(input({ doc, catalog: lookups }))
    expect(codes(bad.issues.filter(i => i.level === 'error'))).toContain('E_PORT_KIND_MISMATCH')
  })

  it('a port playing two types of the piece receives the steps of both, with a warning', () => {
    const focosPiece = { ...fx.pieces[0]!, pieceTypes: [{ id: fx.RELAY_TYPE, name: 'Relé', kind: 'relay' as const }, { id: fx.TIMED_RELAY_TYPE, name: 'Llum', kind: 'relay' as const }] }
    const lookups = { ...fx.catalogLookups, pieceById: (id: number) => (id === 1 ? focosPiece : fx.catalogLookups.pieceById(id)) }
    const doc = fx.document()
    const focos = doc.items.find(i => i.id === 'i-focos')!
    focos.ports = [1]
    focos.portTypes = { 1: [fx.RELAY_TYPE, fx.TIMED_RELAY_TYPE] }
    doc.clips = [
      { id: 'k1', trackId: 't-i-focos', pieceTypeActionId: 13, startMs: 0, durationMs: 1000, paramValues: {} },
      { id: 'k2', trackId: 't-i-focos', pieceTypeActionId: 41, startMs: 500, durationMs: 2000, paramValues: {} }
    ]
    const { body, issues, pieces } = assembleShowPackage(input({ doc, catalog: lookups }))
    expect(issues.filter(i => i.level === 'error')).toEqual([])
    expect(body.timeline.filter(e => e.target === 'Focos').map(e => [e.t, e.action])).toEqual([[0, 'turn_on'], [500, 'turn_on']])
    const shared = issues.filter(i => i.code === 'W_PORT_SHARED_ROLES')
    expect(shared).toHaveLength(1)
    expect(shared[0]!.message).toContain('«Relé»')
    expect(shared[0]!.message).toContain('«Llum»')
    expect(shared[0]!.message).toContain('Focos')
    expect(pieces.Focos).toEqual(['Focos'])
  })

  it('two ports playing the same type both receive a clip of the general track, with one W_PORTS_TOGETHER', () => {
    const doc = fx.document()
    const focos = doc.items.find(i => i.id === 'i-focos')!
    focos.ports = [1, 2]
    focos.portTypes = { 2: fx.RELAY_TYPE }
    doc.items = doc.items.filter(i => i.id !== 'i-sembra')
    const { body, issues } = assembleShowPackage(input({ doc }))
    expect(body.timeline.filter(e => e.t === 0 && e.action === 'turn_on' && e.target !== 'LlumsE').map(e => e.target)).toEqual(['Focos', 'Sembra'])
    const together = issues.filter(i => i.code === 'W_PORTS_TOGETHER')
    expect(together).toHaveLength(1)
    expect(together[0]!.message).toContain('2 ports')
    expect(together[0]!.message).toContain('Focos, Sembra')
    expect(together[0]!.message).toContain('pista per port')
    expect(issues.filter(i => i.code === 'W_PORT_SHARED_ROLES')).toEqual([])
    // Without a clip of that type on the general track there is nothing to warn about.
    doc.clips = doc.clips.filter(c => c.trackId !== 't-i-focos')
    expect(assembleShowPackage(input({ doc })).issues.filter(i => i.code === 'W_PORTS_TOGETHER')).toEqual([])
  })

  describe('track ports (a track driving one port of the item)', () => {
    function twoRelays(roles: Record<string, number | number[]>) {
      const doc = fx.document()
      const focos = doc.items.find(i => i.id === 'i-focos')!
      focos.ports = [1, 2]
      focos.portTypes = roles
      doc.items = doc.items.filter(i => i.id !== 'i-sembra')
      doc.tracks = [...doc.tracks, { id: 'tp1', itemId: 'i-focos', name: 'Focos', portId: 1 }, { id: 'tp2', itemId: 'i-focos', name: 'Sembra', portId: 2 }]
      return doc
    }

    it('a step of a track driving one port reaches only that port; the general track reaches both and warns once', () => {
      const doc = twoRelays({ 2: fx.RELAY_TYPE })
      doc.clips = [
        { id: 'k1', trackId: 'tp1', pieceTypeActionId: 13, startMs: 0, durationMs: 1000, paramValues: {} },
        { id: 'k2', trackId: 'tp2', pieceTypeActionId: 13, startMs: 500, durationMs: 1000, paramValues: {} },
        { id: 'k3', trackId: 't-i-focos', pieceTypeActionId: 14, startMs: 1000, durationMs: 1000, paramValues: {} }
      ]
      const { body, issues, pieces } = assembleShowPackage(input({ doc }))
      expect(issues.filter(i => i.level === 'error')).toEqual([])
      expect(body.timeline.map(e => `${e.t} ${e.target}.${e.action}`)).toEqual(['0 Focos.turn_on', '500 Sembra.turn_on', '1000 Focos.turn_off', '1000 Sembra.turn_off'])
      expect(issues.filter(i => i.code === 'W_PORTS_TOGETHER')).toHaveLength(1)
      expect(pieces).toMatchObject({ Focos: ['Focos'], Sembra: ['Focos'] })
    })

    it('with every clip on a port track nothing warns, and the hash equals the same events from two items', async () => {
      const doc = twoRelays({ 2: fx.RELAY_TYPE })
      doc.clips = [
        { id: 'k1', trackId: 'tp1', pieceTypeActionId: 13, startMs: 0, durationMs: 1000, paramValues: {} },
        { id: 'k2', trackId: 'tp2', pieceTypeActionId: 13, startMs: 500, durationMs: 1000, paramValues: {} }
      ]
      const pinned = await buildShowPackage(input({ doc }))
      expect([...pinned.errors, ...pinned.warnings].filter(i => i.code === 'W_PORTS_TOGETHER' || i.level === 'error')).toEqual([])
      const twoItems = fx.document()
      twoItems.clips = [
        { id: 'k1', trackId: 't-i-focos', pieceTypeActionId: 13, startMs: 0, durationMs: 1000, paramValues: {} },
        { id: 'k2', trackId: 't-i-sembra', pieceTypeActionId: 13, startMs: 500, durationMs: 1000, paramValues: {} }
      ]
      const plain = await buildShowPackage(input({ doc: twoItems }))
      expect(pinned.pkg!.meta.hash).toBe(plain.pkg!.meta.hash)
      // The execution plan carries the track's port on the step, and only there.
      const plan = (await import('~/utils/exportBundle')).buildExecutionPlan(doc, fx.catalogLookups)
      expect(plan.schedule.map(s => s.portId)).toEqual([1, 2])
      expect('portId' in (await import('~/utils/exportBundle')).buildExecutionPlan(twoItems, fx.catalogLookups).schedule[0]!).toBe(false)
    })

    it('a clip whose type the track\'s port does not play is E_TRACK_PORT_MISMATCH and emits nothing', () => {
      const focosPiece = { ...fx.pieces[0]!, pieceTypes: [{ id: fx.RELAY_TYPE, name: 'Relé', kind: 'relay' as const }, { id: fx.TIMED_RELAY_TYPE, name: 'Llum', kind: 'relay' as const }] }
      const lookups = { ...fx.catalogLookups, pieceById: (id: number) => (id === 1 ? focosPiece : fx.catalogLookups.pieceById(id)) }
      const doc = twoRelays({ 2: fx.TIMED_RELAY_TYPE })
      doc.clips = [{ id: 'k1', trackId: 'tp2', pieceTypeActionId: 13, startMs: 0, durationMs: 1000, paramValues: {} }]
      const { body, issues } = assembleShowPackage(input({ doc, catalog: lookups }))
      expect(codes(issues.filter(i => i.level === 'error'))).toEqual(['E_TRACK_PORT_MISMATCH'])
      expect(issues[0]!.clipId).toBe('k1')
      expect(issues[0]!.port).toBe('Sembra')
      expect(issues[0]!.message).toContain('«Relé»')
      expect(body.timeline).toEqual([])
    })

    it('a track driving a port the item is not bound to is E_TRACK_PORT_UNBOUND on its clips', () => {
      const doc = twoRelays({ 2: fx.RELAY_TYPE })
      doc.tracks.push({ id: 'tp3', itemId: 'i-focos', name: 'LlumsE', portId: 3 })
      doc.clips = [{ id: 'k1', trackId: 'tp3', pieceTypeActionId: 13, startMs: 0, durationMs: 1000, paramValues: {} }]
      const { body, issues } = assembleShowPackage(input({ doc }))
      expect(codes(issues.filter(i => i.level === 'error'))).toEqual(['E_TRACK_PORT_UNBOUND'])
      expect(issues.find(i => i.code === 'E_TRACK_PORT_UNBOUND')!.clipId).toBe('k1')
      expect(body.timeline).toEqual([])
    })
  })

  it('returns no package while there are errors', async () => {
    const doc = fx.document()
    doc.items.find(i => i.id === 'i-focos')!.ports = []
    const { pkg, errors } = await buildShowPackage(input({ doc }))
    expect(pkg).toBeNull()
    // Focos has three clips: one error per clip, each naming the piece.
    expect(codes(errors)).toEqual(['E_NO_PORT', 'E_NO_PORT', 'E_NO_PORT'])
    expect(errors.every(e => e.message.includes('Focos'))).toBe(true)
  })

  it('sorts by t and keeps clip order on ties', () => {
    const doc = fx.document()
    doc.clips.reverse()
    const { body } = assembleShowPackage(input({ doc }))
    expect(body.timeline.map(e => e.t)).toEqual([...body.timeline.map(e => e.t)].sort((a, b) => a - b))
    const atEnd = body.timeline.filter(e => e.t === 118000).map(e => `${e.target}.${e.action}`)
    expect(atEnd[0]).toBe('Fondo2.animate')
    expect(atEnd.at(-1)).toBe('Sembra.turn_off')
  })

  it('maps the clip length to the catalog duration parameter in seconds', () => {
    const { body } = assembleShowPackage(input())
    expect(body.timeline.find(e => e.target === 'LlumsE')!.params).toEqual({ time: 21 })
    expect(body.timeline.find(e => e.target === 'Fondo1' && e.t === 25000)!.params.duration).toBe(10)
    expect(body.timeline.find(e => e.target === 'Sembra' && e.t === 7000)!.params).toEqual({})
  })

  it('coerces colours from every notation and omits blank optionals', () => {
    const doc = fx.document()
    const c12 = doc.clips.find(c => c.id === 'c12')!
    c12.paramValues = { color: '#0a003c', from_color: '' }
    const { body, issues } = assembleShowPackage(input({ doc }))
    const ev = body.timeline.find(e => e.target === 'Fondo1' && e.t === 25000)!
    expect(ev.params).toEqual({ animation_type: 'fade', color: [10, 0, 60], duration: 10 })
    expect(codes(issues)).toContain('W_FADE_FROM_BLACK')
  })

  it('reports a missing required parameter and a wrong type with the clip name', () => {
    const doc = fx.document()
    doc.clips.find(c => c.id === 'c02')!.paramValues = {}
    doc.clips.find(c => c.id === 'c03')!.paramValues = { color: 'vermell' }
    const { issues } = assembleShowPackage(input({ doc }))
    const errors = issues.filter(i => i.level === 'error')
    expect(codes(errors)).toEqual(['E_PARAM_REQUIRED', 'E_PARAM_TYPE'])
    expect(errors[1]!.message).toContain('color')
    expect(errors[1]!.clipId).toBe('c03')
  })

  it('ignores unset or leftover parameters of other animations and rejects an unknown parameter', () => {
    const doc = fx.document()
    // A type that declares the parameters of several animations on one `animate` action.
    const withIntensity = { ...fx.actionsByType[fx.SEGMENT_TYPE]![1]!, parameters: [...fx.actionsByType[fx.SEGMENT_TYPE]![1]!.parameters, { name: 'intensity', displayName: 'I', type: 'DECIMAL' as const, required: false, dynamic: true }] }
    const lookups = { ...fx.catalogLookups, actionsForPiece: (p: any) => fx.catalogLookups.actionsForPiece(p).map(a => (a.id === 22 ? withIntensity : a)) }
    // A fade clip that never filled `intensity` (fire's) exports clean.
    doc.clips.find(c => c.id === 'c12')!.paramValues = { color: '[1,2,3]', from_color: '[0,0,0]' }
    const clean = assembleShowPackage(input({ doc, catalog: lookups }))
    expect(clean.issues.filter(i => i.level === 'error')).toEqual([])
    expect(clean.body.timeline.find(e => e.t === 25000 && e.target === 'Fondo1')!.params).not.toHaveProperty('intensity')
    // A leftover value for another animation is dropped with a warning, not an error.
    doc.clips.find(c => c.id === 'c12')!.paramValues = { color: '[1,2,3]', from_color: '[0,0,0]', intensity: 0.5 }
    const leftover = assembleShowPackage(input({ doc, catalog: lookups }))
    expect(leftover.issues.filter(i => i.level === 'error')).toEqual([])
    expect(codes(leftover.issues.filter(i => i.level === 'warning'))).toContain('W_ANIMATION_PARAM_IGNORED')
    expect(leftover.body.timeline.find(e => e.t === 25000 && e.target === 'Fondo1')!.params).not.toHaveProperty('intensity')

    const withVolume = { ...fx.actionsByType[fx.AUDIO_TYPE]![0]!, parameters: [...fx.actionsByType[fx.AUDIO_TYPE]![0]!.parameters, { name: 'volume', displayName: 'V', type: 'INTEGER' as const, required: false, dynamic: true }] }
    const lookups2 = { ...fx.catalogLookups, actionsForPiece: (p: any) => fx.catalogLookups.actionsForPiece(p).map(a => (a.id === 31 ? withVolume : a)) }
    const doc2 = fx.document()
    doc2.clips.find(c => c.id === 'c06')!.paramValues = { audio_name: 'nature.mp3', volume: 3 }
    const { issues: issues2 } = assembleShowPackage(input({ doc: doc2, catalog: lookups2 }))
    expect(codes(issues2.filter(i => i.level === 'error'))).toContain('E_PARAM_UNKNOWN')
  })

  it('collects audio assets without duplicates', () => {
    const doc = fx.document()
    doc.clips.push({ id: 'c99', trackId: 't-i-audio', pieceTypeActionId: 31, startMs: 60000, durationMs: 1000, paramValues: { audio_name: 'nature.mp3' } })
    doc.clips.push({ id: 'c98', trackId: 't-i-audio', pieceTypeActionId: 31, startMs: 61000, durationMs: 1000, paramValues: { audio_name: 'night.mp3' } })
    const { body } = assembleShowPackage(input({ doc }))
    expect(body.assets).toEqual({ audio: ['nature.mp3', 'night.mp3'] })
  })

  it('fails on a stale port and a clip after the end, warns on unused piece ports', () => {
    const doc = fx.document()
    doc.items.find(i => i.id === 'i-sembra')!.ports = [2, 999]
    doc.clips.find(c => c.id === 'c07')!.startMs = 130000
    const { issues } = assembleShowPackage(input({ doc, orgPorts: [...fx.ports, { ...fx.ports[0]!, id: 50, name: 'Pastoret', pin: 22 }] }))
    const errorCodes = codes(issues.filter(i => i.level === 'error'))
    expect(errorCodes).toContain('E_PORT_STALE')
    expect(errorCodes).toContain('E_T_AFTER_END')
    expect(codes(issues.filter(i => i.level === 'warning'))).toContain('W_PORT_UNUSED')
  })

  it('warns when continuous animations overlap on the same target', () => {
    const doc = fx.document()
    doc.clips.find(c => c.id === 'c12')!.durationMs = 100000
    const { issues } = assembleShowPackage(input({ doc }))
    expect(issues.filter(i => i.code === 'W_OVERLAP_CONTINUOUS').map(i => i.port)).toEqual(['Fondo1'])
  })

  it('uses the default mode and board and serializes to re-parseable JSON', async () => {
    const { pkg } = await buildShowPackage(input())
    expect(pkg!.mode).toEqual({ on: 'once', cycles: 1 })
    expect(pkg!.board).toBe('rpi4b')
    expect(JSON.parse(serializeShowPackage(pkg!))).toEqual(pkg)
    const { pkg: pulse } = await buildShowPackage(input({ mode: { on: 'pulse', cycles: 3 } }))
    expect(pulse!.mode).toEqual({ on: 'pulse', cycles: 3 })
    expect(pulse!.meta.hash).not.toBe(pkg!.meta.hash)
  })

  it('keeps a clip without action or with an unresolved action as warnings only', () => {
    const doc = fx.document()
    doc.clips.find(c => c.id === 'c08')!.pieceTypeActionId = null
    doc.clips.find(c => c.id === 'c09')!.pieceTypeActionId = 777
    const { issues } = assembleShowPackage(input({ doc }))
    expect(issues.filter(i => i.level === 'error')).toEqual([])
    expect(codes(issues)).toEqual(expect.arrayContaining(['W_CLIP_NO_ACTION', 'W_ACTION_UNRESOLVED']))
  })

  it('deduplicates repeated issues', async () => {
    const doc = fx.document()
    doc.items.find(i => i.id === 'i-fondo1')!.ports = []
    const { errors } = await buildShowPackage(input({ doc }))
    // Fondo1 has three clips; the same message is reported once per clip id, not per port.
    expect(errors.filter(e => e.code === 'E_NO_PORT')).toHaveLength(3)
  })
})

describe('audio assets', () => {
  const AUDIO_PLAY = fx.actionsByType[fx.AUDIO_TYPE]![0]!
  const withTrim = {
    ...AUDIO_PLAY,
    parameters: [
      ...AUDIO_PLAY.parameters,
      { name: 'start', displayName: 'Inici', type: 'DECIMAL' as const, required: false, dynamic: true },
      { name: 'time', displayName: 'Temps', type: 'DECIMAL' as const, required: false, dynamic: true, isDuration: true }
    ]
  }
  const trimLookups = { ...fx.catalogLookups, actionsForPiece: (p: any) => fx.catalogLookups.actionsForPiece(p).map(a => (a.id === 31 ? withTrim : a)) }
  const nature = { id: 12, kind: 'AUDIO' as const, originalFilename: 'nature.mp3', mimeType: 'audio/mpeg', sizeBytes: 2048, durationMs: 61000, createdAt: '' }

  it('exports start and the clip length as time, in seconds', () => {
    const doc = fx.document()
    const c06 = doc.clips.find(c => c.id === 'c06')!
    c06.paramValues = { audio_name: '12-nature.mp3', start: 2.5 }
    c06.durationMs = 12500
    const { body, issues } = assembleShowPackage(input({ doc, catalog: trimLookups }))
    expect(issues.filter(i => i.level === 'error')).toEqual([])
    const ev = body.timeline.find(e => e.target === 'Audio' && e.action === 'play')!
    expect(ev.params).toEqual({ audio_name: '12-nature.mp3', start: 2.5, time: 12.5 })
    expect(body.assets.audio).toEqual(['12-nature.mp3'])
  })

  it('lists where each file comes from in meta.assets when the files are known', async () => {
    const doc = fx.document()
    doc.clips.find(c => c.id === 'c06')!.paramValues = { audio_name: '12-nature.mp3' }
    const { pkg, errors } = await buildShowPackage(input({ doc, audioByPiece: { 8: [nature] } }))
    expect(errors).toEqual([])
    expect(pkg!.meta.assets).toEqual([
      { name: '12-nature.mp3', kind: 'audio', pieceId: 8, attachmentId: 12, mimeType: 'audio/mpeg', sizeBytes: 2048, durationMs: 61000 }
    ])
    // Same show, same hash: meta is outside it.
    const { pkg: plain } = await buildShowPackage(input({ doc }))
    expect(plain!.meta.assets).toBeUndefined()
    expect(plain!.meta.hash).toBe(pkg!.meta.hash)
  })

  it('refuses a file that is not among the piece\'s audios once they are loaded, and ignores unloaded pieces', () => {
    const doc = fx.document()
    doc.clips.find(c => c.id === 'c06')!.paramValues = { audio_name: '99-gone.mp3' }
    const loaded = assembleShowPackage(input({ doc, audioByPiece: { 8: [nature] } }))
    expect(codes(loaded.issues.filter(i => i.level === 'error'))).toContain('E_ASSET_MISSING')
    expect(loaded.body.timeline.some(e => e.action === 'play')).toBe(false)
    const notLoaded = assembleShowPackage(input({ doc, audioByPiece: {} }))
    expect(codes(notLoaded.issues.filter(i => i.level === 'error'))).not.toContain('E_ASSET_MISSING')
    expect(notLoaded.assetRefs).toEqual([])
  })

  it('warns when the clip runs past the end of the file', () => {
    const doc = fx.document()
    const c06 = doc.clips.find(c => c.id === 'c06')!
    c06.paramValues = { audio_name: '12-nature.mp3', start: 50 }
    c06.durationMs = 20000
    const { issues } = assembleShowPackage(input({ doc, catalog: trimLookups, audioByPiece: { 8: [nature] } }))
    const w = issues.find(i => i.code === 'W_AUDIO_BEYOND_END')
    expect(w?.level).toBe('warning')
    expect(w?.message).toContain('9.0 s')
    c06.durationMs = 11000
    expect(codes(assembleShowPackage(input({ doc, catalog: trimLookups, audioByPiece: { 8: [nature] } })).issues)).not.toContain('W_AUDIO_BEYOND_END')
  })

  it('a negative start is rejected by the catalog minimum', () => {
    const doc = fx.document()
    doc.clips.find(c => c.id === 'c06')!.paramValues = { audio_name: '12-nature.mp3', start: -1 }
    const { issues } = assembleShowPackage(input({ doc, catalog: trimLookups }))
    expect(codes(issues.filter(i => i.level === 'error'))).toContain('E_PARAM_RANGE')
  })
})

describe('relay double pulse', () => {
  const doublePulse = (gap: string) => ({ id: 13, name: 'double_pulse', displayName: 'Doble pulsació', position: 0, parameters: [
    { name: 'first_press', displayName: '1a pulsació (s)', type: 'DECIMAL' as const, required: true, dynamic: false, staticValue: '0.3' },
    { name: 'gap', displayName: 'Pausa (s)', type: 'DECIMAL' as const, required: true, dynamic: false, staticValue: gap },
    { name: 'second_press', displayName: '2a pulsació (s)', type: 'DECIMAL' as const, required: true, dynamic: false, staticValue: '5' }
  ] })
  function lookups(gap: string) {
    return {
      ...fx.catalogLookups,
      actionsForPiece: (p: any) => fx.catalogLookups.actionsForPiece(p).map(a => (a.id === 13 ? doublePulse(gap) : a))
    }
  }

  it('exports the three static durations as numbers, ignoring the clip length', () => {
    const { body, issues } = assembleShowPackage(input({ catalog: lookups('0.2') }))
    expect(issues.filter(i => i.level === 'error')).toEqual([])
    const event = body.timeline.find(e => e.target === 'Sembra' && e.t === 7000)!
    expect(event.action).toBe('double_pulse')
    expect(event.params).toEqual({ first_press: 0.3, gap: 0.2, second_press: 5 })
    expect(Object.keys(event.params)).toEqual(['first_press', 'gap', 'second_press'])
  })

  it('a missing static value is E_PARAM_REQUIRED', () => {
    const { issues } = assembleShowPackage(input({ catalog: lookups('') }))
    const errors = issues.filter(i => i.level === 'error')
    expect(codes(errors)).toContain('E_PARAM_REQUIRED')
    expect(errors.some(i => i.message.includes('«gap»'))).toBe(true)
  })
})

describe('pieces sharing a LED strip', () => {
  const STRIP_TYPE = 5
  const stripActions = [
    { id: 51, name: 'fill', displayName: 'Omplir', position: 1, parameters: [
      { name: 'color', displayName: 'Color', type: 'TEXT' as const, required: true, dynamic: true },
      { name: 'first', displayName: 'Primer', type: 'INTEGER' as const, required: false, dynamic: true },
      { name: 'last', displayName: 'Últim', type: 'INTEGER' as const, required: false, dynamic: true }
    ] },
    { id: 52, name: 'animate', displayName: 'Animació', position: 2, parameters: [
      { name: 'animation_type', displayName: 'Animació', type: 'SELECT' as const, required: true, dynamic: true, validators: { options: ['fire', 'stars'] } },
      { name: 'duration', displayName: 'Durada', type: 'DECIMAL' as const, required: false, dynamic: true, isDuration: true }
    ] },
    { id: 53, name: 'clear', displayName: 'Apagar', position: 3, parameters: [] },
    { id: 54, name: 'setBrightness', displayName: 'Brillantor', position: 4, parameters: [
      { name: 'brightness', displayName: 'Brillantor', type: 'INTEGER' as const, required: true, dynamic: false, staticValue: '120' }
    ] }
  ]
  const strip = { id: 12, name: 'Tira 1', kind: 'led_strip' as const, pieceTypeId: STRIP_TYPE, pieceTypeName: 'Tira Led', pin: 12, config: { dma: 5, channel: 0, length: 44 }, position: 12, parameters: [] }
  const houses = [
    { id: 9, name: 'Casa simple', pieceTypes: [{ id: STRIP_TYPE, name: 'Tira Led', kind: 'led_strip' as const }], status: 'ACTIVE' as const, createdAt: '', updatedAt: '' },
    { id: 10, name: 'Casa doble', pieceTypes: [{ id: STRIP_TYPE, name: 'Tira Led', kind: 'led_strip' as const }], status: 'ACTIVE' as const, createdAt: '', updatedAt: '' }
  ]
  const lengths: Record<number, number | null> = { 9: 16, 10: 28 }
  const lookups = {
    pieceById: (id: number) => houses.find(p => p.id === id) ?? fx.catalogLookups.pieceById(id),
    portById: (id: number) => (id === 12 ? strip : fx.catalogLookups.portById(id)),
    actionsForPiece: (p: any) => (p && p.pieceTypes.some((t: any) => t.id === STRIP_TYPE) ? stripActions : fx.catalogLookups.actionsForPiece(p)),
    typeIdOfAction: (id: number) => (stripActions.some(a => a.id === id) ? STRIP_TYPE : fx.catalogLookups.typeIdOfAction(id)),
    ledLengthOf: (id: number) => lengths[id] ?? null
  }
  function stripDoc(clips: Array<{ id: string, item: string, action: number, t: number, params?: Record<string, unknown> }>, stripOrder?: Record<string, string[]>) {
    const doc = fx.document({ clips: [], tracks: [], items: [] })
    doc.items = [
      { id: 'i-casa1', pieceId: 9, layerId: 'layer-1', x: 0, y: 0, width: 10, height: 10, rotation: 0, ports: [12] },
      { id: 'i-casa2', pieceId: 10, layerId: 'layer-1', x: 0, y: 0, width: 10, height: 10, rotation: 0, ports: [12] }
    ]
    doc.tracks = doc.items.map(i => ({ id: `t-${i.id}`, itemId: i.id, name: i.id }))
    doc.clips = clips.map(c => ({ id: c.id, trackId: `t-${c.item}`, pieceTypeActionId: c.action, startMs: c.t, durationMs: 1000, paramValues: c.params ?? {} }))
    if (stripOrder) doc.stripOrder = stripOrder
    return doc
  }
  const ports = [...fx.ports, strip]

  it('turns every piece on the strip into a segment, in order, and targets it with piece-relative LEDs', () => {
    const doc = stripDoc([
      { id: 'k1', item: 'i-casa1', action: 51, t: 0, params: { color: '#ff0000', first: 0, last: 3 } },
      { id: 'k2', item: 'i-casa2', action: 52, t: 0, params: { animation_type: 'fire' } },
      { id: 'k3', item: 'i-casa1', action: 53, t: 5000 },
      { id: 'k4', item: 'i-casa2', action: 54, t: 6000 }
    ])
    const { body, issues } = assembleShowPackage(input({ doc, catalog: lookups, orgPorts: ports }))
    expect(issues.filter(i => i.level === 'error')).toEqual([])
    expect(body.hardware['Casa simple']).toEqual({ kind: 'led_segment', strip: 'Tira 1', first: 0, last: 15 })
    expect(body.hardware['Casa doble']).toEqual({ kind: 'led_segment', strip: 'Tira 1', first: 16, last: 43 })
    expect(body.timeline.map(e => [e.target, e.action])).toEqual([
      ['Casa simple', 'fill'], ['Casa doble', 'animate'], ['Casa simple', 'clear'], ['Tira 1', 'setBrightness']
    ])
    expect(body.timeline[0]!.params).toEqual({ color: [255, 0, 0], first: 0, last: 3 })
    // Both pieces animate at once on the same strip without an overlap warning: different targets.
    expect(codes(issues)).not.toContain('W_OVERLAP_CONTINUOUS')
  })

  it('lists every piece on the strip and each one on its own segment in meta.pieces', () => {
    const doc = stripDoc([{ id: 'k1', item: 'i-casa1', action: 53, t: 0 }])
    const { pieces } = assembleShowPackage(input({ doc, catalog: lookups, orgPorts: ports }))
    expect(pieces['Tira 1']).toEqual(['Casa simple', 'Casa doble'])
    expect(pieces['Casa simple']).toEqual(['Casa simple'])
    expect(pieces['Casa doble']).toEqual(['Casa doble'])
  })

  it('follows the saved strip order and the sample still exports unchanged', async () => {
    const doc = stripDoc([{ id: 'k1', item: 'i-casa1', action: 53, t: 0 }], { 12: ['i-casa2', 'i-casa1'] })
    const { body } = assembleShowPackage(input({ doc, catalog: lookups, orgPorts: ports }))
    expect(body.hardware['Casa doble']).toMatchObject({ first: 0, last: 27 })
    expect(body.hardware['Casa simple']).toMatchObject({ first: 28, last: 43 })
    const { pkg } = await buildShowPackage(input())
    expect(pkg).toEqual(expected)
  })

  it('a piece without length takes the rest of the strip only when it is the last one', () => {
    const noLength = { ...lookups, ledLengthOf: (id: number) => (id === 10 ? null : lengths[id] ?? null) }
    const last = assembleShowPackage(input({ doc: stripDoc([{ id: 'k1', item: 'i-casa2', action: 53, t: 0 }]), catalog: noLength, orgPorts: ports }))
    expect(last.issues.filter(i => i.level === 'error')).toEqual([])
    expect(last.body.hardware['Casa doble']).toMatchObject({ first: 16, last: 43 })
    const notLast = assembleShowPackage(input({ doc: stripDoc([{ id: 'k1', item: 'i-casa2', action: 53, t: 0 }], { 12: ['i-casa2', 'i-casa1'] }), catalog: noLength, orgPorts: ports }))
    expect(codes(notLast.issues.filter(i => i.level === 'error'))).toContain('E_LED_LENGTH')
  })

  it('reports LEDs beyond the piece or pieces beyond the strip', () => {
    const outOfPiece = assembleShowPackage(input({ doc: stripDoc([{ id: 'k1', item: 'i-casa1', action: 51, t: 0, params: { color: '#fff', first: 0, last: 20 } }]), catalog: lookups, orgPorts: ports }))
    const range = outOfPiece.issues.find(i => i.code === 'E_SEGMENT_RANGE')
    expect(range?.message).toContain('Casa simple')
    expect(range?.message).toContain('0–15')
    const tooLong = { ...lookups, ledLengthOf: (id: number) => (id === 10 ? 40 : lengths[id] ?? null) }
    const overflow = assembleShowPackage(input({ doc: stripDoc([{ id: 'k1', item: 'i-casa2', action: 53, t: 0 }]), catalog: tooLong, orgPorts: ports }))
    expect(codes(overflow.issues.filter(i => i.level === 'error'))).toContain('E_SEGMENT_RANGE')
  })

  it('keeps segment names unique against ports and other pieces', () => {
    const clash = { ...lookups, pieceById: (id: number) => (id === 9 ? { ...houses[0]!, name: 'Focos' } : lookups.pieceById(id)) }
    const { body } = assembleShowPackage(input({ doc: stripDoc([{ id: 'k1', item: 'i-casa1', action: 53, t: 0 }]), catalog: clash, orgPorts: ports }))
    expect(body.hardware['Focos']).toMatchObject({ kind: 'relay' })
    expect(body.hardware['Focos #2']).toMatchObject({ kind: 'led_segment', first: 0, last: 15 })
    expect(body.timeline[0]!.target).toBe('Focos #2')
  })
})

describe('button schedule', () => {
  const schedule = { rule: 'allow' as const, windows: [{ days: ['fri' as const, 'sat' as const], from: '17:00', to: '21:00' }] }

  it('goes from the scene to mode.schedule and into the hash, the same as the Pi and the backend', async () => {
    const { pkg: plain } = await buildShowPackage(input())
    const { pkg, errors, warnings } = await buildShowPackage(input({ doc: { ...fx.document(), schedule } }))
    expect(errors).toEqual([])
    expect(codes(warnings)).toEqual([])
    expect(pkg!.mode).toEqual({ on: 'once', cycles: 1, schedule })
    expect(pkg!.meta.hash).not.toBe(plain!.meta.hash)
    // same value in rpi4-system tests/test_show_hash.py and backend ShowPackageBuilderTest
    expect(pkg!.meta.hash).toBe('sha256:e5dba297bdd5ca75d6b85d3f51a6b19b2cb4d0c43a4dd0d6ec7a04da1d809df2')
  })

  it('leaves mode without the key when the scene has no schedule', async () => {
    const { pkg } = await buildShowPackage(input())
    expect(pkg!.mode).not.toHaveProperty('schedule')
    expect(showHashInput(pkg!)).not.toContain('schedule')
  })

  it('a schedule given in the mode wins over the scene one', async () => {
    const explicit = { rule: 'block' as const, windows: [{ days: ['sun' as const], from: '13:00', to: '16:00' }] }
    const { pkg } = await buildShowPackage(input({ doc: { ...fx.document(), schedule }, mode: { on: 'pulse', cycles: 2, schedule: explicit } }))
    expect(pkg!.mode.schedule).toEqual(explicit)
  })

  it('an empty window blocks the export', async () => {
    const empty = { rule: 'allow' as const, windows: [{ days: ['mon' as const], from: '17:00', to: '17:00' }] }
    const { pkg, errors } = await buildShowPackage(input({ doc: { ...fx.document(), schedule: empty } }))
    expect(pkg).toBeNull()
    expect(codes(errors)).toEqual(['E_SCHEDULE_INVALID'])
  })
})

describe('pieces by port (meta.pieces)', () => {
  function item(id: string, pieceId: number, ports: number[]) {
    return { id, pieceId, layerId: 'layer-1', x: 0, y: 0, width: 100, height: 100, rotation: 0, ports }
  }

  it('the sample names one piece per port, in scene order', async () => {
    const { pkg } = await buildShowPackage(input())
    expect(Object.entries(pkg!.meta.pieces!)).toEqual([
      ['Focos', ['Focos']], ['Sembra', ['Sembra']], ['LlumsE', ['LlumsE']], ['Fondo1', ['Fondo1']],
      ['Fondo2', ['Fondo2']], ['CasaSimple', ['CasaSimple']], ['CasaDoble', ['CasaDoble']], ['Audio', ['Audio']]
    ])
  })

  it('a port driving several pieces lists all of them once, and a piece with several ports appears on each', () => {
    const doc = fx.document()
    doc.items.find(i => i.id === 'i-sembra')!.ports = [1, 2]
    doc.items.push(item('i-focos-bis', 1, [1]))
    const { pieces } = assembleShowPackage(input({ doc }))
    expect(pieces.Focos).toEqual(['Focos', 'Sembra'])
    expect(pieces.Sembra).toEqual(['Sembra'])
  })

  it('skips items without ports and pieces missing from the catalog', () => {
    const doc = fx.document()
    doc.items.find(i => i.id === 'i-audio')!.ports = []
    doc.items.push(item('i-ghost', 999, [2]))
    const { pieces } = assembleShowPackage(input({ doc }))
    expect(pieces).not.toHaveProperty('Audio')
    expect(pieces.Sembra).toEqual(['Sembra'])
  })

  it('is omitted when no piece has a port, and never changes the hash', async () => {
    const { pkg } = await buildShowPackage(input())
    const unbound = fx.document({ clips: [] })
    unbound.items.forEach(i => { i.ports = [] })
    expect(assembleShowPackage(input({ doc: unbound })).pieces).toEqual({})
    const { pkg: none } = await buildShowPackage(input({ doc: unbound }))
    expect(none!.meta).not.toHaveProperty('pieces')
    const extra = fx.document()
    extra.items.push(item('i-sembra-bis', 2, [1]))
    const { pkg: more } = await buildShowPackage(input({ doc: extra }))
    expect(more!.meta.pieces).not.toEqual(pkg!.meta.pieces)
    expect(more!.meta.hash).toBe(pkg!.meta.hash)
  })
})

describe('head positions (set with position)', () => {
  const HEAD_TYPE = 7
  const SET = 70
  const heads: PortResponseDto[] = [
    { id: 60, name: 'Cap1', kind: 'moving_head', pieceTypeId: HEAD_TYPE, pieceTypeName: 'Cabezal', pin: null, position: 60, parameters: [],
      config: { profile: 'varytec-hero-wash-712z', address: 1, positions: [
        { name: 'Portal', pan: 212, tilt: 48, zoom: 12, intensity: 80, color: [255, 200, 120] },
        { name: 'Estrella', pan: 300, tilt: 150 }] } },
    { id: 61, name: 'Cap2', kind: 'moving_head', pieceTypeId: HEAD_TYPE, pieceTypeName: 'Cabezal', pin: null, position: 61, parameters: [],
      config: { profile: 'varytec-hero-wash-712z', address: 16, positions: [{ name: 'portal', pan: 100, tilt: 20, white: 40 }] } }
  ]
  const cap: PieceListItemDto = { id: 50, name: 'Cap', pieceTypes: [{ id: HEAD_TYPE, name: 'Cabezal', kind: 'moving_head' }], status: 'ACTIVE', createdAt: '', updatedAt: '' }
  const setAction: PieceTypeActionResponseDto = { id: SET, name: 'set', displayName: 'Posició', position: 1, parameters: [
    { name: 'position', displayName: 'Posició', type: 'TEXT', required: false, dynamic: true },
    { name: 'from_position', displayName: 'Des de', type: 'TEXT', required: false, dynamic: true },
    { name: 'intensity', displayName: 'Intensitat', type: 'DECIMAL', required: false, dynamic: true },
    { name: 'time', displayName: 'Temps', type: 'DECIMAL', required: false, dynamic: true, isDuration: true }
  ] }
  const lookups: CatalogLookups = {
    pieceById: id => (id === 50 ? cap : undefined),
    portById: id => heads.find(p => p.id === id),
    actionsForPiece: piece => (piece?.id === 50 ? [setAction] : []),
    typeIdOfAction: id => (id === SET ? HEAD_TYPE : undefined)
  }
  function headDoc(extraTracks: SceneTrack[], clips: SceneClip[]): SceneDocument {
    const doc = fx.document()
    doc.items = [{ id: 'i-cap', pieceId: 50, layerId: 'layer-1', x: 0, y: 0, width: 100, height: 100, rotation: 0, ports: [60, 61] }]
    doc.tracks = [{ id: 't-cap', itemId: 'i-cap', name: 'Cap' }, ...extraTracks]
    doc.clips = clips
    return doc
  }

  it('each head goes to its own position, the clip values win and the name never reaches the show', () => {
    const doc = headDoc([], [
      { id: 'k1', trackId: 't-cap', pieceTypeActionId: SET, startMs: 0, durationMs: 3000, paramValues: { position: ' Portal ' } },
      { id: 'k2', trackId: 't-cap', pieceTypeActionId: SET, startMs: 5000, durationMs: 1000, paramValues: { position: 'Portal', intensity: 50 } }
    ])
    const { body, issues } = assembleShowPackage(input({ doc, catalog: lookups, orgPorts: heads }))
    expect(issues.filter(i => i.level === 'error')).toEqual([])
    expect(codes(issues)).toEqual(['W_PORTS_TOGETHER'])
    const at = (target: string, t: number) => body.timeline.find(e => e.target === target && e.t === t)!
    expect(at('Cap1', 0)).toEqual({ t: 0, target: 'Cap1', action: 'set', params: { pan: 212, tilt: 48, zoom: 12, intensity: 80, color: [255, 200, 120], time: 3 } })
    expect(at('Cap2', 0).params).toEqual({ pan: 100, tilt: 20, white: 40, time: 3 })
    expect(at('Cap1', 5000).params).toMatchObject({ pan: 212, intensity: 50 })
    expect(body.timeline.every(e => !('position' in e.params))).toBe(true)
    expect(body.hardware.Cap1).toHaveProperty('positions')
  })

  it('a head without the position is E_POSITION_UNKNOWN naming the port; a blank position is no position', () => {
    const doc = headDoc([{ id: 'tp', itemId: 'i-cap', name: 'Cap2', portId: 61 }], [
      { id: 'k1', trackId: 't-cap', pieceTypeActionId: SET, startMs: 0, durationMs: 1000, paramValues: { position: 'Estrella' } },
      { id: 'k2', trackId: 'tp', pieceTypeActionId: SET, startMs: 2000, durationMs: 1000, paramValues: { position: 'Nada' } },
      { id: 'k3', trackId: 't-cap', pieceTypeActionId: SET, startMs: 4000, durationMs: 1000, paramValues: { position: '', intensity: 10 } }
    ])
    const { body, issues } = assembleShowPackage(input({ doc, catalog: lookups, orgPorts: heads }))
    const errors = issues.filter(i => i.level === 'error')
    expect(codes(errors)).toEqual(['E_POSITION_UNKNOWN', 'E_POSITION_UNKNOWN'])
    expect(errors[0]).toMatchObject({ clipId: 'k1', port: 'Cap2' })
    expect(errors[0]!.message).toContain('Cap2')
    expect(errors[0]!.message).toContain('Estrella')
    expect(errors[0]!.message).toContain('portal')
    expect(errors[1]).toMatchObject({ clipId: 'k2', port: 'Cap2' })
    expect(body.timeline.find(e => e.target === 'Cap1' && e.t === 0)!.params).toEqual({ pan: 300, tilt: 150, time: 1 })
    expect(body.timeline.find(e => e.target === 'Cap1' && e.t === 4000)!.params).toEqual({ intensity: 10, time: 1 })
    expect(body.timeline.filter(e => e.target === 'Cap2')).toHaveLength(1)
  })

  it('from_position becomes an immediate cue to the start position right before the move, per head', () => {
    const doc = headDoc([], [
      { id: 'k1', trackId: 't-cap', pieceTypeActionId: SET, startMs: 1000, durationMs: 4000, paramValues: { from_position: 'portal', position: 'Estrella' } },
      { id: 'k2', trackId: 't-cap', pieceTypeActionId: SET, startMs: 9000, durationMs: 1000, paramValues: { from_position: 'Estrella', intensity: 0 } }
    ])
    const { body, issues } = assembleShowPackage(input({ doc, catalog: lookups, orgPorts: heads }))
    const errors = issues.filter(i => i.level === 'error')
    expect(codes(errors)).toEqual(['E_POSITION_UNKNOWN', 'E_POSITION_UNKNOWN'])
    expect(errors.every(e => e.port === 'Cap2')).toBe(true)
    const cap1 = body.timeline.filter(e => e.target === 'Cap1')
    expect(cap1.map(e => [e.t, e.params])).toEqual([
      [1000, { pan: 212, tilt: 48, zoom: 12, intensity: 80, color: [255, 200, 120] }],
      [1000, { pan: 300, tilt: 150, time: 4 }],
      [9000, { pan: 300, tilt: 150 }],
      [9000, { intensity: 0, time: 1 }]
    ])
    expect(body.timeline.filter(e => e.target === 'Cap2')).toEqual([])
  })

  it('helpers: names, lookup, common names and the merge rule', () => {
    expect(positionNames(heads[0])).toEqual(['Portal', 'Estrella'])
    expect(findPosition(heads[1], ' PORTAL ')?.pan).toBe(100)
    expect(findPosition(heads[1], 'Estrella')).toBeUndefined()
    expect(commonPositionNames(heads)).toEqual(['Portal'])
    expect(commonPositionNames([])).toEqual([])
    expect(positionsOf({ config: { positions: [{ name: '' }, 'x', { name: 'A', pan: 1 }] } })).toEqual([{ name: 'A', pan: 1 }])
    expect(resolvePosition({ position: 'P', intensity: '', tilt: 5, time: 2 }, { name: 'P', pan: 1, intensity: 80 }))
      .toEqual({ pan: 1, intensity: 80, tilt: 5, time: 2 })
  })

  it('upsertPosition appends a new name and replaces the same name in place, without touching the list', () => {
    const saved = [{ name: 'Portal', pan: 1 }, { name: 'Estrella', pan: 2 }]
    expect(upsertPosition([], { name: 'Portal', pan: 9 })).toEqual([{ name: 'Portal', pan: 9 }])
    expect(upsertPosition(saved, { name: 'Pastors', tilt: 3 })).toEqual([...saved, { name: 'Pastors', tilt: 3 }])
    expect(upsertPosition(saved, { name: ' portal ', tilt: 3 })).toEqual([{ name: ' portal ', tilt: 3 }, { name: 'Estrella', pan: 2 }])
    expect(saved).toEqual([{ name: 'Portal', pan: 1 }, { name: 'Estrella', pan: 2 }])
  })
})
