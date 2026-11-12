import type { PieceAttachmentResponseDto, PortResponseDto } from '~/types/api'
import {
  actionParams,
  catalog as defaultCatalog,
  DEFAULT_BOARD,
  requiredParams,
  type OutputCatalog
} from '~/types/catalog'
import type { SceneDocument } from '~/types/editor'
import {
  issue,
  SHOW_FORMAT,
  SHOW_VERSION,
  type ShowAssetRef,
  type ShowEvent,
  type ShowIssue,
  type ShowMode,
  type ShowPackage
} from '~/types/show'
import { audioFileWindow, findAudioByAssetName, formatClock } from '~/utils/audioAssets'
import { canonicalJson, sha256Hex } from '~/utils/canonicalJson'
import { buildExecutionPlan, type CatalogLookups, type ExecutionItem } from '~/utils/exportBundle'
import { FROM_POSITION_PARAM, POSITION_PARAM, POSITION_VALUE_KEYS, findPosition, positionNames, resolvePosition, type HeadPosition } from '~/utils/headPositions'
import { coerceParam } from '~/utils/showCoerce'
import { buildHardware } from '~/utils/showHardware'
import { validateShowPackage } from '~/utils/showValidate'
import { layoutStrip, orderItems, uniqueName } from '~/utils/stripLayout'

// Builds the `stocka-show` v3 package from the editor document. The execution plan resolves
// clips into steps per board item; here each step becomes one event per port of the item that
// belongs to the piece type owning the action, with parameters coerced to the catalog types.

export const DEFAULT_MODE: ShowMode = { on: 'once', cycles: 1 }

export interface BuildShowInput {
  doc: SceneDocument
  catalog: CatalogLookups
  /** Every port of the organization: all of them go to `hardware`, assigned or not. */
  orgPorts: PortResponseDto[]
  /**
   * AUDIO attachments per piece id, for the pieces whose files have been loaded. When given, every
   * audio asset must be one of its piece's files (an error otherwise) and `meta.assets` lists where
   * each file comes from. Pieces absent from the map are not checked.
   */
  audioByPiece?: Record<number, PieceAttachmentResponseDto[]>
  timelineName: string
  timelineId: number | null
  board?: string
  mode?: ShowMode
  /** Clock for `meta.exportedAt`; injectable for deterministic tests. */
  now?: () => string
  outputCatalog?: OutputCatalog
}

export interface BuildShowResult {
  /** The package, or `null` when there is at least one error. */
  pkg: ShowPackage | null
  errors: ShowIssue[]
  warnings: ShowIssue[]
}

/** The part of the package the hash covers: everything but `meta`. */
export function showHashInput(pkg: Omit<ShowPackage, 'meta'>): string {
  const { board, mode, hardware, timeline, durationMs, assets } = pkg
  return canonicalJson({ board, mode, hardware, timeline, durationMs, assets })
}

export async function showHash(pkg: Omit<ShowPackage, 'meta'>): Promise<string> {
  return `sha256:${await sha256Hex(showHashInput(pkg))}`
}

/** Assembles the package without hashing: synchronous, so tests can inspect every step. */
export function assembleShowPackage(input: BuildShowInput): { body: Omit<ShowPackage, 'meta'>, issues: ShowIssue[], assetRefs: ShowAssetRef[], pieces: Record<string, string[]> } {
  const outputCatalog = input.outputCatalog ?? defaultCatalog
  const kinds = outputCatalog.kinds
  const issues: ShowIssue[] = []

  const plan = buildExecutionPlan(input.doc, input.catalog)
  issues.push(...plan.issues)

  const built = buildHardware(input.orgPorts, outputCatalog)
  issues.push(...built.issues)
  const hardware = built.hardware

  // Pieces on a LED strip become segments of it: laid out in the scene's strip order, each as
  // long as its length attribute (the last one may take the rest). Their clips then target the
  // segment with first/last relative to the piece, exactly like a segment port would.
  const segmentOf = new Map<string, Map<number, string>>()
  const taken = new Set(Object.keys(hardware))
  for (const port of input.orgPorts) {
    if (port.kind !== 'led_strip') continue
    const onPort = plan.items.filter(i => i.ports.some(p => p.id === port.id))
    if (onPort.length === 0) continue
    const ordered = orderItems(onPort.map(i => i.itemId), input.doc.stripOrder?.[String(port.id)])
    const stripLength = typeof port.config?.length === 'number' ? port.config.length : null
    const layout = layoutStrip(ordered, id => input.catalog.ledLengthOf?.(onPort.find(i => i.itemId === id)!.pieceId) ?? null, stripLength)
    ordered.forEach((itemId, index) => {
      const item = onPort.find(i => i.itemId === itemId)!
      const slot = layout.get(itemId)!
      const pieceName = item.pieceName ?? itemId
      if (!slot.explicit && index < ordered.length - 1) {
        issues.push(issue('error', 'E_LED_LENGTH',
          `«${pieceName}» no té atribut de longitud (LED) i no és l'última peça de «${port.name}»: posa-li la longitud o mou-la al final.`))
        return
      }
      if (slot.length <= 0) {
        issues.push(issue('error', 'E_LED_LENGTH',
          `«${pieceName}» no té cap LED a «${port.name}»: les peces anteriors ja omplen la tira${slot.explicit ? '' : ' i no té atribut de longitud'}.`))
        return
      }
      const name = uniqueName(pieceName, taken)
      hardware[name] = { kind: 'led_segment', strip: port.name, first: slot.offset, last: slot.offset + slot.length - 1 }
      if (!segmentOf.has(itemId)) segmentOf.set(itemId, new Map())
      segmentOf.get(itemId)!.set(port.id, name)
    })
  }

  const assets = { audio: new Set<string>() }
  const assetRefs = new Map<string, ShowAssetRef>()
  const events: ShowEvent[] = []
  const itemById = new Map(plan.items.map(i => [i.itemId, i]))

  for (const step of plan.schedule) {
    if (!step.action) continue
    const item = itemById.get(step.itemId)
    if (!item) continue
    const label = step.label ?? step.action.displayName
    // Each port plays one or more types of the piece (its `portTypes` roles, else its own type): the
    // action reaches the ports playing the action's type, so a piece with two relay types drives one
    // relay per type. A step of a track driving one port reaches only that port.
    const targets = item.ports.filter(p => p.pieceTypeId === step.action!.pieceTypeId && (step.portId == null || p.id === step.portId))
    if (targets.length === 0 && step.portId != null) {
      const trackPort = item.ports.find(p => p.id === step.portId)
      const typeName = input.catalog.pieceById(item.pieceId)?.pieceTypes.find(t => t.id === step.action!.pieceTypeId)?.name
      if (!trackPort) {
        issues.push(issue('error', 'E_TRACK_PORT_UNBOUND',
          `La pista del clip «${label}» (${step.startMs} ms) va a un port que «${item.pieceName ?? item.itemId}» ja no té: torna a lligar-lo o treu-lo de la pista.`,
          { clipId: step.clipId }))
      } else {
        issues.push(issue('error', 'E_TRACK_PORT_MISMATCH',
          `El port «${trackPort.name}» de la pista del clip «${label}» (${step.startMs} ms) no fa de «${typeName ?? 'el tipus de l\'acció'}»: mou el clip a la pista general o a la d'un port que en faci.`,
          { clipId: step.clipId, port: trackPort.name }))
      }
      continue
    }
    if (targets.length === 0) {
      const typeName = input.catalog.pieceById(item.pieceId)?.pieceTypes.find(t => t.id === step.action!.pieceTypeId)?.name
      issues.push(issue('error', 'E_NO_PORT',
        typeName
          ? `La peça «${item.pieceName ?? item.itemId}» no té cap port que faci de «${typeName}» per a l'acció «${step.action.displayName}» (clip «${label}», ${step.startMs} ms).`
          : `La peça «${item.pieceName ?? item.itemId}» no té cap port del tipus de peça de l'acció «${step.action.displayName}» (clip «${label}», ${step.startMs} ms).`,
        { clipId: step.clipId }))
      continue
    }
    for (const port of targets) {
      // A piece on a strip drives its own segment, unless the action is strip-wide (setBrightness).
      const segment = segmentOf.get(item.itemId)?.get(port.id)
      const useSegment = segment != null && step.action.name in kinds.led_segment.actions
      const targetName = useSegment ? segment : port.name
      const spec = kinds[useSegment ? 'led_segment' : port.kind]
      const action = spec?.actions[step.action.name]
      if (!spec || !action) {
        issues.push(issue('error', 'E_ACTION_UNKNOWN',
          `L'acció «${step.action.name}» no existeix per a sortides ${port.kind} (port «${port.name}», clip «${label}»).`,
          { clipId: step.clipId, port: port.name }))
        continue
      }
      const rawAnimation = step.params.animation_type
      const animation = action.animations && typeof rawAnimation === 'string' ? rawAnimation : null
      const allowed = actionParams(action, animation)
      let stepParams = step.params
      /** The position a clip parameter names on this port, or null after an E_POSITION_UNKNOWN. */
      const positionOf = (raw: string): HeadPosition | null => {
        const saved = findPosition(port, raw)
        if (saved) return saved
        const names = positionNames(port)
        issues.push(issue('error', 'E_POSITION_UNKNOWN',
          `El port «${port.name}» no té cap posició «${raw.trim()}» (clip «${label}», ${step.startMs} ms)${names.length ? `; en té: ${names.join(', ')}.` : ': desa-la des de la pàgina del dispositiu.'}`,
          { clipId: step.clipId, port: port.name }))
        return null
      }
      // A saved position of this port fills the parameters the clip does not give (the clip's own
      // win); the show carries the resolved values, never the name.
      const positionName = stepParams[POSITION_PARAM]
      if (POSITION_PARAM in allowed && typeof positionName === 'string' && positionName.trim() !== '') {
        const saved = positionOf(positionName)
        if (!saved) continue
        stepParams = resolvePosition(stepParams, saved)
      }
      // The position the head starts from: an immediate cue to it right before this one.
      let snapTo: ShowEvent | null = null
      const fromName = stepParams[FROM_POSITION_PARAM]
      if (FROM_POSITION_PARAM in allowed && typeof fromName === 'string' && fromName.trim() !== '') {
        const from = positionOf(fromName)
        if (!from) continue
        const fromParams: Record<string, unknown> = {}
        for (const key of POSITION_VALUE_KEYS) {
          const pspec = allowed[key]
          if (from[key] === undefined || from[key] === null || !pspec) continue
          const res = coerceParam(from[key], pspec)
          if (res.ok && !res.omitted) fromParams[key] = res.value
        }
        snapTo = { t: step.startMs, target: targetName, action: step.action.name, params: fromParams }
        const { [FROM_POSITION_PARAM]: _dropped, ...rest } = stepParams
        stepParams = rest
      }
      const params: Record<string, unknown> = {}
      let valid = true
      for (const [name, raw] of Object.entries(stepParams)) {
        const pspec = allowed[name]
        if (!pspec) {
          // A type may declare the parameters of every animation at once: the ones the clip does
          // not fill never reach the package, and a value left over from another animation is
          // dropped with a warning. Only a name no animation knows is an error.
          if (raw === null || raw === undefined || raw === '') continue
          const ofOtherAnimation = !!action.animations && Object.values(action.animations).some(a => name in a.params)
          if (animation && ofOtherAnimation) {
            issues.push(issue('warning', 'W_ANIMATION_PARAM_IGNORED',
              `El paràmetre «${name}» no s'aplica a l'animació «${animation}» i no s'exporta (clip «${label}», ${step.startMs} ms).`,
              { clipId: step.clipId, port: port.name }))
            continue
          }
          valid = false
          const code = animation ? 'E_ANIMATION_PARAM' : 'E_PARAM_UNKNOWN'
          issues.push(issue('error', code,
            `El paràmetre «${name}» no existeix a ${port.kind}.${step.action.name}${animation ? ` per a l'animació «${animation}»` : ''} (clip «${label}»).`,
            { clipId: step.clipId, port: port.name }))
          continue
        }
        const res = coerceParam(raw, pspec)
        if (!res.ok) {
          valid = false
          const code = res.reason === 'required' ? 'E_PARAM_REQUIRED' : res.reason === 'range' ? 'E_PARAM_RANGE' : res.reason === 'enum' ? 'E_PARAM_ENUM' : 'E_PARAM_TYPE'
          const text = res.reason === 'required'
            ? `Falta el paràmetre obligatori «${name}» al clip «${label}» (${step.startMs} ms).`
            : `El paràmetre «${name}» del clip «${label}» ha de ser ${res.expected} (valor: ${JSON.stringify(raw)}).`
          issues.push(issue('error', code, text, { clipId: step.clipId, port: port.name }))
          continue
        }
        if (res.omitted) continue
        params[name] = res.value
        if (pspec.asset && typeof res.value === 'string') {
          assets.audio.add(res.value)
          if (pspec.asset === 'audio' && input.audioByPiece && item.pieceId in input.audioByPiece) {
            const files = input.audioByPiece[item.pieceId] ?? []
            const att = findAudioByAssetName(files, res.value)
            if (!att) {
              valid = false
              issues.push(issue('error', 'E_ASSET_MISSING',
                `El fitxer «${res.value}» del clip «${label}» no és entre els àudios de «${item.pieceName ?? item.itemId}»: tria'n un altre.`,
                { clipId: step.clipId, port: port.name }))
            } else {
              assetRefs.set(res.value, { name: res.value, kind: 'audio', pieceId: item.pieceId, attachmentId: att.id, mimeType: att.mimeType, sizeBytes: att.sizeBytes, durationMs: att.durationMs ?? null })
              const start = typeof step.params.start === 'number' ? step.params.start : 0
              const time = typeof step.params.time === 'number' ? step.params.time : null
              const window = audioFileWindow({ startSec: start, durationSec: time }, att.durationMs)
              if (window.beyondEndSec > 0.05) {
                issues.push(issue('warning', 'W_AUDIO_BEYOND_END',
                  `El clip «${label}» (${step.startMs} ms) s'allarga ${window.beyondEndSec.toFixed(1)} s més enllà del final de «${att.originalFilename}» (${formatClock(att.durationMs)}): aquesta part no sonarà.`,
                  { clipId: step.clipId, port: port.name }))
              }
            }
          }
        }
      }
      for (const name of requiredParams(action, animation)) {
        if (!(name in params) && !(name in stepParams)) {
          valid = false
          issues.push(issue('error', 'E_PARAM_REQUIRED', `Falta el paràmetre obligatori «${name}» al clip «${label}» (${step.startMs} ms).`, { clipId: step.clipId, port: port.name }))
        }
      }
      if (!valid) continue
      if (snapTo) events.push(snapTo)
      events.push({ t: step.startMs, target: targetName, action: step.action.name, params })
    }
  }

  // Stable sort by time: ties keep clip order, then the item's port order.
  const timeline = events.map((e, i) => [e, i] as const).sort((a, b) => a[0].t - b[0].t || a[1] - b[1]).map(([e]) => e)

  const body: Omit<ShowPackage, 'meta'> = {
    format: SHOW_FORMAT,
    version: SHOW_VERSION,
    board: input.board ?? DEFAULT_BOARD,
    mode: modeOf(input),
    hardware,
    timeline,
    durationMs: input.doc.durationMs,
    assets: { audio: [...assets.audio] }
  }
  issues.push(...validateShowPackage({ ...body, meta: { name: '', timelineId: null, exportedAt: '', hash: '' } }, outputCatalog))
  return { body, issues, assetRefs: [...assetRefs.values()], pieces: piecesByPort(plan.items, segmentOf, hardware,
    (pieceId, typeId) => input.catalog.pieceById(pieceId)?.pieceTypes.find(t => t.id === typeId)?.name) }
}

/**
 * Which pieces each hardware port drives, for the player to show next to the port (`meta.pieces`).
 * Items without a known piece are skipped; a piece on a strip names the strip and its own segment. A piece
 * whose ports play different types is told apart on each one by the type the port plays («Ferrer · Llum»,
 * «Ferrer · Moviment»; «A / B» when the port plays several); with a single port, or ports of one type,
 * the piece name is enough (as the backend's `ShowPackageBuilder.piecesByPort`).
 */
export function piecesByPort(items: ExecutionItem[], segmentOf: Map<string, Map<number, string>>,
  hardware: Record<string, unknown>, typeNameOf: (pieceId: number, typeId: number) => string | undefined = () => undefined): Record<string, string[]> {
  const byPort = new Map<string, Set<string>>()
  const add = (port: string, label: string) => {
    if (!byPort.has(port)) byPort.set(port, new Set())
    byPort.get(port)!.add(label)
  }
  for (const item of items) {
    if (item.pieceName === null) continue
    // The item lists a port once per type it plays: gather the types of each port.
    const rolesByPort = new Map<string, Set<string>>()
    for (const port of item.ports) {
      if (!(port.name in hardware)) continue
      if (!rolesByPort.has(port.name)) rolesByPort.set(port.name, new Set())
      const typeName = port.pieceTypeId === null ? undefined : typeNameOf(item.pieceId, port.pieceTypeId)
      if (typeName) rolesByPort.get(port.name)!.add(typeName)
    }
    // The type only tells ports apart when the piece has several ports and they play different types.
    const allRoles = new Set([...rolesByPort.values()].flatMap(roles => [...roles]))
    const tellApart = rolesByPort.size > 1 && allRoles.size > 1
    for (const [port, roles] of rolesByPort) {
      add(port, tellApart && roles.size > 0 ? `${item.pieceName} · ${[...roles].join(' / ')}` : item.pieceName)
    }
    for (const segment of segmentOf.get(item.itemId)?.values() ?? []) {
      if (segment in hardware) add(segment, item.pieceName)
    }
  }
  return Object.fromEntries([...byPort].map(([port, names]) => [port, [...names]]))
}

/** The input's mode with the scene's button schedule, unless the mode already carries one (as the backend). */
export function modeOf(input: Pick<BuildShowInput, 'mode' | 'doc'>): ShowMode {
  const mode = input.mode ?? DEFAULT_MODE
  return !mode.schedule && input.doc.schedule ? { ...mode, schedule: input.doc.schedule } : mode
}

export async function buildShowPackage(input: BuildShowInput): Promise<BuildShowResult> {
  const { body, issues, assetRefs, pieces } = assembleShowPackage(input)
  const errors = dedupe(issues.filter(i => i.level === 'error'))
  const warnings = dedupe(issues.filter(i => i.level === 'warning'))
  if (errors.length > 0) return { pkg: null, errors, warnings }
  const hash = await showHash(body)
  const pkg: ShowPackage = {
    format: body.format,
    version: body.version,
    meta: {
      name: input.timelineName || 'Show',
      timelineId: input.timelineId,
      exportedAt: (input.now ?? (() => new Date().toISOString()))(),
      hash,
      // Where each file comes from, when the editor knows (outside the hash: the show is the same).
      ...(input.audioByPiece ? { assets: assetRefs } : {}),
      // Which pieces each port drives, for the player's port list (outside the hash too).
      ...(Object.keys(pieces).length > 0 ? { pieces } : {})
    },
    board: body.board,
    mode: body.mode,
    hardware: body.hardware,
    timeline: body.timeline,
    durationMs: body.durationMs,
    assets: body.assets
  }
  return { pkg, errors, warnings }
}

/** Serializes a package for download (pretty-printed; the hash does not depend on formatting). */
export function serializeShowPackage(pkg: ShowPackage): string {
  return JSON.stringify(pkg, null, 2)
}

function dedupe(issues: ShowIssue[]): ShowIssue[] {
  const seen = new Set<string>()
  return issues.filter((i) => {
    const key = `${i.code}|${i.message}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}
