<script setup lang="ts">
import type { SceneClip } from '~/types/editor'
import { formatTimeInput, parseTimeInput } from '~/utils/playRange'
import { crossingNotice, planShift } from '~/utils/shiftClips'

// Adds time in the middle of the show (everything from a point on goes later) or removes a stretch
// of it (everything after comes earlier). The point starts at the playhead. Nothing is written until
// «Aplica»: the summary under the fields is the same plan the store then applies.

const emit = defineEmits<{ close: [] }>()
const scene = useSceneStore()
const selection = useSelectionStore()
const catalog = useCatalogStore()
const playback = usePlaybackStore()

type Mode = 'add' | 'remove'
const mode = ref<Mode>('add')
const atText = ref(formatTimeInput(playback.currentMs))
const amountText = ref('')
const onlySelectedLayers = ref(false)

const atMs = computed(() => parseTimeInput(atText.value))
const amountMs = computed(() => parseTimeInput(amountText.value))

const selectedLayerNames = computed(() =>
  selection.selectedLayerIds.map(id => scene.layerById(id)?.name).filter((n): n is string => !!n))
/** Tracks the change is limited to; null = every track of the show. */
const trackIds = computed<string[] | null>(() => {
  if (!onlySelectedLayers.value || !selection.selectedLayerIds.length) return null
  return scene.tracks
    .filter(t => selection.selectedLayerIds.includes(scene.itemById(t.itemId)?.layerId ?? ''))
    .map(t => t.id)
})

const inputProblem = computed(() => {
  if (atMs.value === undefined || atMs.value === null) return 'Escriu el punt com a 1:23 o en segons.'
  if (amountText.value.trim() === '') return null
  if (amountMs.value === undefined || amountMs.value === null || amountMs.value <= 0) return 'Escriu quant temps com a 0:05 o en segons, més gran que zero.'
  return null
})
const ready = computed(() => !inputProblem.value && typeof amountMs.value === 'number' && amountMs.value > 0)

/** Removing takes out the stretch that starts at the point: what comes after it is pulled back. */
const shift = computed(() => {
  const at = atMs.value as number
  const amount = amountMs.value as number
  return mode.value === 'add' ? { fromMs: at, deltaMs: amount } : { fromMs: at + amount, deltaMs: -amount }
})
const plan = computed(() => (ready.value ? planShift(scene.clips, shift.value.fromMs, shift.value.deltaMs, trackIds.value) : null))

function clipName(id: string): string {
  const clip = scene.clipById(id) as SceneClip | undefined
  const track = clip ? scene.trackById(clip.trackId) : undefined
  const item = track ? scene.itemById(track.itemId) : undefined
  const piece = item ? catalog.pieceById(item.pieceId)?.name ?? `#${item.pieceId}` : 'clip'
  return clip ? `«${piece}» a ${formatTimeInput(clip.startMs)}` : piece
}
function names(ids: string[]): string {
  const shown = ids.slice(0, 3).map(clipName).join(', ')
  return ids.length > 3 ? `${shown} i ${ids.length - 3} més` : shown
}

const summary = computed(() => {
  const p = plan.value
  if (!p || !p.ok) return null
  if (!p.movedIds.length) return 'No hi ha cap clip a partir d’aquest punt: no canviaria res.'
  const n = p.movedIds.length
  const amount = formatTimeInput(amountMs.value as number)
  return mode.value === 'add'
    ? `${n} ${n === 1 ? 'clip començarà' : 'clips començaran'} ${amount} més tard.`
    : `${n} ${n === 1 ? 'clip començarà' : 'clips començaran'} ${amount} abans.`
})
const refusal = computed(() => {
  const p = plan.value
  if (!p || p.ok) return null
  if (p.reason === 'before_start') return 'No es pot treure més temps del que hi ha.'
  if (p.reason === 'gap_occupied') return `Dins del tram que es vol treure hi comença ${names(p.clipIds)}: mou-lo o esborra’l abans.`
  return `El que ve darrere quedaria a sobre de ${names(p.clipIds)} a la mateixa pista: treu menys temps o mou-lo abans.`
})
const canApply = computed(() => !!plan.value && plan.value.ok && plan.value.movedIds.length > 0)

function apply() {
  if (!canApply.value) return
  const result = scene.shiftClips(shift.value.fromMs, shift.value.deltaMs, trackIds.value)
  if (result.ok && result.crossingIds.length) scene.notify(crossingNotice(result.crossingIds.length))
  emit('close')
}

function onKey(e: KeyboardEvent) {
  if (e.key === 'Escape') emit('close')
}
onMounted(() => window.addEventListener('keydown', onKey))
onBeforeUnmount(() => window.removeEventListener('keydown', onKey))

const MODES: { value: Mode, title: string, help: string }[] = [
  { value: 'add', title: 'Afegeix temps', help: 'Tot el que comença a partir del punt passa més tard.' },
  { value: 'remove', title: 'Treu temps', help: 'Es treu el tram que comença al punt: el que ve darrere passa abans.' }
]
</script>

<template>
  <Teleport to="body">
    <div class="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-6" @click="emit('close')">
      <form
        class="panel flex max-h-[85vh] w-[520px] max-w-full flex-col shadow-overlay"
        role="dialog"
        aria-modal="true"
        aria-labelledby="insert-time-title"
        @click.stop
        @submit.prevent="apply()">
        <header class="border-b border-line-strong px-4 py-3">
          <h2 id="insert-time-title" class="font-display text-[15px] font-semibold leading-5 text-ink">Afegeix o treu temps</h2>
          <p class="mt-1 text-[13px] leading-[18px] text-ink-soft">
            Obre un forat al mig del show, o el tanca, sense haver de moure un per un els clips que venen darrere. Els
            clips que ja havien començat abans del punt no es toquen.
          </p>
        </header>

        <div class="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-3">
          <div class="grid grid-cols-2 gap-2" role="radiogroup" aria-label="Què es vol fer">
            <label
              v-for="m in MODES" :key="m.value"
              class="cursor-pointer rounded-[6px] border px-2 py-1.5 text-[12.5px] leading-[17px]"
              :class="mode === m.value ? 'border-accent bg-accent-soft' : 'border-line'">
              <input v-model="mode" type="radio" :value="m.value" class="sr-only">
              <span class="block font-medium text-ink">{{ m.title }}</span>
              <span class="text-ink-soft">{{ m.help }}</span>
            </label>
          </div>

          <div class="flex items-end gap-3">
            <label class="flex flex-1 flex-col gap-1 text-[12px] leading-4 text-ink-soft">
              Punt (per defecte, el cursor)
              <input v-model="atText" type="text" inputmode="decimal" class="field field-sm field-code" placeholder="1:23">
            </label>
            <label class="flex flex-1 flex-col gap-1 text-[12px] leading-4 text-ink-soft">
              {{ mode === 'add' ? 'Temps que s’afegeix' : 'Temps que es treu' }}
              <input v-model="amountText" type="text" inputmode="decimal" class="field field-sm field-code" placeholder="0:05" autofocus>
            </label>
          </div>

          <label v-if="selectedLayerNames.length" class="flex items-start gap-1.5 text-[12.5px] leading-[17px] text-ink">
            <input v-model="onlySelectedLayers" type="checkbox" class="mt-0.5">
            <span>
              Només les capes seleccionades ({{ selectedLayerNames.join(', ') }})
              <span class="block text-ink-muted">La resta de capes es queda on és i deixarà de coincidir amb aquestes.</span>
            </span>
          </label>

          <p v-if="inputProblem" class="text-[13px] leading-[18px] text-danger" role="alert">{{ inputProblem }}</p>
          <p v-else-if="refusal" class="text-[13px] leading-[18px] text-danger" role="alert">{{ refusal }}</p>
          <template v-else-if="summary">
            <p class="text-[13px] leading-[18px] text-ink">{{ summary }}</p>
            <p v-if="plan?.ok && plan.crossingIds.length" class="text-[13px] leading-[18px] text-warn">
              {{ plan.crossingIds.length === 1 ? 'Passa per sobre del punt i no es mou' : 'Passen per sobre del punt i no es mouen' }}:
              {{ names(plan.crossingIds) }}. El que ve darrere ja no hi coincidirà al mateix moment.
            </p>
          </template>
        </div>

        <footer class="flex items-center gap-2 border-t border-line-strong bg-bg-alt px-4 py-2">
          <span class="text-[12px] leading-4 text-ink-muted">Es pot desfer amb Ctrl+Z.</span>
          <button type="button" class="btn btn-sm btn-quiet ml-auto" @click="emit('close')">Cancel·la</button>
          <button type="submit" class="btn btn-sm btn-primary" :disabled="!canApply">Aplica</button>
        </footer>
      </form>
    </div>
  </Teleport>
</template>
