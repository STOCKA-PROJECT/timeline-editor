<script setup lang="ts">
import type { PortResponseDto } from '~/types/api'
import { movingHeadProfile } from '~/types/catalog'
import type { MotorDirection } from '~/stores/portTest'
import { hasPosition, positionNames, positionsOf, type HeadPosition } from '~/utils/headPositions'
import { audioLabel, hexToRgb, portTestBlock, portTestBlockText, rgbToHex, type PortTestParams } from '~/utils/pi/portTest'

// Tests one port on the device chosen in the toolbar, from the piece that uses it: switch a relay,
// light a strip or segment in a live colour, turn a motor while its button is held, play a sound, move
// a head with sliders, send it to a saved position and save where it points as a new position of its
// Stocka port (which every clip of every piece on that head can then name). One control per kind:
// a new kind of output adds one branch here.

const props = defineProps<{ port: PortResponseDto }>()

const pi = usePiStore()
const tests = usePortTestStore()
const catalog = useCatalogStore()
const connectivity = useConnectivityStore()

const name = computed(() => props.port.name)
const on = computed(() => tests.isOn(name.value))
const deviceName = computed(() => (pi.connected ? pi.entry?.name ?? pi.info?.device.name ?? null : null))
const block = computed(() => portTestBlock(props.port, { connected: pi.connected, pinVerified: !!pi.pin && pi.pinVerified, status: pi.status }))
const blockText = computed(() => (block.value ? portTestBlockText(block.value, name.value, deviceName.value) : null))
const error = computed(() => tests.errors[name.value] ?? null)

// ---- lights (strip, segment, head): a colour that follows live while the port is on ----
const color = ref('#ff8c32')

function lightParams(): PortTestParams {
  return props.port.kind === 'moving_head' ? headParams() : { color: hexToRgb(color.value) }
}

function onColor(event: Event) {
  color.value = (event.target as HTMLInputElement).value
  if (on.value) tests.live(name.value, lightParams())
}

function toggle() {
  if (on.value) void tests.off(name.value)
  else if (props.port.kind === 'relay') void tests.on(name.value, { on: true })
  else if (props.port.kind === 'audio') void tests.on(name.value, { audio_name: sound.value })
  else void tests.on(name.value, lightParams())
}

// ---- audio ----
const chosenSound = ref('')
const sounds = computed(() => tests.audioFiles ?? [])
const sound = computed(() => (sounds.value.includes(chosenSound.value) ? chosenSound.value : sounds.value[0] ?? ''))
watch(() => [props.port.kind, pi.connected] as const, ([kind, connected]) => {
  if (kind === 'audio' && connected) void tests.loadAudioFiles()
}, { immediate: true })

// ---- motor: turns only while a button is held ----
const DIRECTIONS: MotorDirection[] = ['reverse', 'forward']
const motor = computed(() => pi.status?.motors?.[name.value] ?? null)

function holding(direction: MotorDirection): boolean {
  return tests.heldMotor?.name === name.value && tests.heldMotor.direction === direction
}

function hold(direction: MotorDirection, event: PointerEvent) {
  event.preventDefault()
  ;(event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId)
  tests.motorHold(name.value, direction)
}

function holdKey(direction: MotorDirection, event: KeyboardEvent) {
  if (event.repeat || (event.key !== ' ' && event.key !== 'Enter')) return
  event.preventDefault()
  tests.motorHold(name.value, direction)
}

function release() {
  if (tests.heldMotor?.name === name.value) tests.motorRelease()
}

// Whatever happens to the pointer, the window or this control, a held motor stops.
onMounted(() => {
  window.addEventListener('pointerup', release)
  window.addEventListener('blur', release)
})
onBeforeUnmount(() => {
  window.removeEventListener('pointerup', release)
  window.removeEventListener('blur', release)
  release()
})

// ---- moving head: sliders, saved positions, «save as position» ----
type HeadKey = 'pan' | 'tilt' | 'zoom' | 'intensity' | 'white'
const HEAD_KEYS: HeadKey[] = ['pan', 'tilt', 'zoom', 'intensity', 'white']
const HEAD_LABEL: Record<HeadKey, string> = { pan: 'Pan', tilt: 'Tilt', zoom: 'Zoom', intensity: 'Intensitat', white: 'Blanc' }
type SaveGroup = 'aim' | 'zoom' | 'intensity' | 'color'
const SAVE_GROUPS: Array<{ id: SaveGroup, label: string }> = [
  { id: 'aim', label: 'On apunta' }, { id: 'zoom', label: 'Zoom' }, { id: 'intensity', label: 'Intensitat' }, { id: 'color', label: 'Color' }
]

/** Slider bounds: the fixture profile for pan, tilt and zoom; the `set` action for intensity and white. */
const bounds = computed<Record<HeadKey, { min: number, max: number, step: number, unit: string }>>(() => {
  const profile = movingHeadProfile(props.port.config?.profile)
  return {
    pan: { min: 0, max: profile?.pan.max ?? 540, step: 0.5, unit: '°' },
    tilt: { min: 0, max: profile?.tilt.max ?? 270, step: 0.5, unit: '°' },
    zoom: { min: profile?.zoom.min ?? 0, max: profile?.zoom.max ?? 100, step: 0.5, unit: '°' },
    intensity: { min: 0, max: 100, step: 1, unit: '%' },
    white: { min: 0, max: 255, step: 1, unit: '' }
  }
})
/** Where the sliders stand; starts centred, closed and at full intensity. */
const head = reactive<Record<HeadKey, number>>({
  pan: Math.round(bounds.value.pan.max / 2), tilt: Math.round(bounds.value.tilt.max / 2), zoom: bounds.value.zoom.min, intensity: 100, white: 0
})
const positions = computed(() => positionsOf(props.port))

function headParams(): PortTestParams {
  return { ...head, color: hexToRgb(color.value) }
}

function onHead(key: HeadKey, event: Event) {
  const raw = Number((event.target as HTMLInputElement).value)
  if (!Number.isFinite(raw)) return
  head[key] = raw
  if (on.value) tests.live(name.value, headParams())
}

function headValue(key: HeadKey): string {
  const value = head[key]
  return `${Number.isInteger(value) ? value : value.toFixed(1)}${bounds.value[key].unit}`
}

/** Sends the head to a saved position: the sliders take its values (the rest stay) and the head moves, switching on if needed. */
function goTo(position: HeadPosition) {
  for (const key of HEAD_KEYS) {
    const value = position[key]
    if (typeof value === 'number') head[key] = value
  }
  if (position.color) color.value = rgbToHex(position.color)
  if (on.value) tests.live(name.value, headParams())
  else void tests.on(name.value, headParams())
}

const saving = reactive({ open: false, name: '', include: { aim: true, zoom: true, intensity: true, color: true } as Record<SaveGroup, boolean>, busy: false })
const saveNote = ref<{ ok: boolean, text: string } | null>(null)
const replaces = computed(() => hasPosition(positionNames(props.port), saving.name))
const canSave = computed(() => !saving.busy && saving.name.trim() !== '' && SAVE_GROUPS.some(g => saving.include[g.id]))

function saveErrorText(e: unknown): string {
  const failure = e as { response?: { status?: number }, data?: { detail?: unknown } } | null
  if (failure?.response?.status === 403) return 'No tens permís per desar posicions al port (cal ser propietari o gestor de l’organització).'
  if (typeof failure?.data?.detail === 'string') return failure.data.detail
  return 'No s’ha pogut desar la posició a Stocka. Comprova la connexió.'
}

/** Saves where the sliders stand (the chosen groups) as a position of the Stocka port. */
async function savePosition() {
  if (!canSave.value) return
  const position: HeadPosition = { name: saving.name.trim() }
  if (saving.include.aim) {
    position.pan = head.pan
    position.tilt = head.tilt
  }
  if (saving.include.zoom) position.zoom = head.zoom
  if (saving.include.intensity) position.intensity = head.intensity
  if (saving.include.color) {
    position.color = hexToRgb(color.value)
    position.white = head.white
  }
  saving.busy = true
  saveNote.value = null
  try {
    const replaced = await catalog.savePortPosition(props.port.id, position)
    saveNote.value = { ok: true, text: `«${position.name}» ${replaced ? 'actualitzada' : 'desada'} a «${name.value}»: ja la pots triar als clips.` }
    saving.open = false
    saving.name = ''
  } catch (e) {
    saveNote.value = { ok: false, text: saveErrorText(e) }
  } finally {
    saving.busy = false
  }
}
</script>

<template>
  <div class="flex flex-col gap-1.5 rounded-[6px] border border-line bg-bg-soft p-2" :class="on ? '!border-ok' : ''">
    <p v-if="blockText" class="text-[11.5px] leading-4 text-ink-muted">{{ blockText }}</p>

    <template v-else>
      <!-- Motor: one button per direction, turning while it is held -->
      <template v-if="port.kind === 'motor'">
        <div class="flex gap-1.5">
          <button
            v-for="direction in DIRECTIONS" :key="direction"
            type="button"
            class="btn hold-btn !h-7 flex-1 !px-2 !text-[11.5px]"
            :class="holding(direction) ? 'btn-primary' : ''"
            :aria-pressed="holding(direction)"
            :disabled="motor?.locked"
            @pointerdown="hold(direction, $event)"
            @pointerup="release"
            @pointercancel="release"
            @lostpointercapture="release"
            @keydown="holdKey(direction, $event)"
            @keyup="release"
            @contextmenu.prevent>
            {{ direction === 'reverse' ? '◀ Gira invertit' : 'Gira ▶' }}
          </button>
        </div>
        <p class="text-[11px] leading-4 text-ink-muted">
          {{ motor?.locked ? 'Motor bloquejat per temps màxim: desbloqueja’l des del panell del dispositiu.' : 'Mantén premut per fer-lo girar.' }}
        </p>
      </template>

      <!-- Audio: a sound of the device -->
      <div v-else-if="port.kind === 'audio'" class="flex items-center gap-1.5">
        <select
          v-if="sounds.length"
          class="field min-w-0 flex-1" :aria-label="`So per provar ${name}`"
          :value="sound" :disabled="on"
          @change="chosenSound = ($event.target as HTMLSelectElement).value">
          <option v-for="file in sounds" :key="file" :value="file">{{ audioLabel(file) }}</option>
        </select>
        <span v-else class="min-w-0 flex-1 text-[11.5px] text-ink-muted">{{ tests.audioFiles === null ? 'Carregant els sons…' : 'El dispositiu no té cap so: prem «Prova» perquè els rebi.' }}</span>
        <button
          type="button" class="btn !h-7 flex-shrink-0 !px-2 !text-[11.5px]" :class="on ? '' : 'btn-primary'"
          :disabled="!sounds.length" :aria-pressed="on" @click="toggle()">
          {{ on ? '■ Atura' : '▶ Sona' }}
        </button>
      </div>

      <!-- Relay, LEDs and head: on until switched off; lights take a live colour -->
      <template v-else>
        <div class="flex items-center gap-1.5">
          <input
            v-if="port.kind !== 'relay'"
            type="color" class="swatch" :value="color" :aria-label="`Color per provar ${name}`"
            @input="onColor($event)">
          <button
            type="button" class="btn !h-7 flex-1 !px-2 !text-[11.5px]" :class="on ? 'is-on' : 'btn-primary'"
            :aria-pressed="on" @click="toggle()">
            {{ on ? 'Apaga' : 'Encén' }}
          </button>
        </div>

        <template v-if="port.kind === 'moving_head'">
          <label v-for="key in HEAD_KEYS" :key="key" class="flex flex-col">
            <span class="flex items-baseline justify-between text-[11px] leading-4">
              <span class="text-ink-muted">{{ HEAD_LABEL[key] }}</span>
              <span class="font-mono text-ink">{{ headValue(key) }}</span>
            </span>
            <input
              type="range" class="range"
              :min="bounds[key].min" :max="bounds[key].max" :step="bounds[key].step" :value="head[key]"
              :aria-label="`${HEAD_LABEL[key]} de ${name}`"
              @input="onHead(key, $event)">
          </label>

          <div class="flex flex-wrap items-center gap-1">
            <span class="text-[11px] text-ink-muted">Posicions</span>
            <button
              v-for="position in positions" :key="position.name"
              type="button" class="btn !h-6 !px-1.5 !text-[11px]"
              :title="`Envia el cap a «${position.name}»`" @click="goTo(position)">
              ◎ {{ position.name }}
            </button>
            <span v-if="!positions.length" class="text-[11px] text-ink-muted">encara cap</span>
            <button
              type="button" class="btn !h-6 ml-auto !px-1.5 !text-[11px]" :class="saving.open ? '' : 'btn-primary'"
              :aria-expanded="saving.open" @click="saving.open = !saving.open; saveNote = null">
              {{ saving.open ? 'Cancel·la' : 'Desa com a posició' }}
            </button>
          </div>

          <form v-if="saving.open" class="flex flex-col gap-1.5 rounded-[6px] border border-dashed border-line-strong p-2" @submit.prevent="savePosition()">
            <p class="text-[11px] leading-4 text-ink-muted">
              {{ connectivity.online ? `Es desa al port «${name}» de Stocka: qualsevol peça que el faci servir la podrà triar als seus clips.` : 'Cal connexió amb Stocka per desar la posició.' }}
            </p>
            <div class="flex items-center gap-1.5">
              <input
                v-model="saving.name" type="text" class="field min-w-0 flex-1" maxlength="80"
                placeholder="Nom (Portal, Estrella…)" aria-label="Nom de la posició" :list="`positions-${port.id}`">
              <datalist :id="`positions-${port.id}`">
                <option v-for="position in positions" :key="position.name" :value="position.name" />
              </datalist>
              <button type="submit" class="btn btn-primary !h-7 flex-shrink-0 !px-2 !text-[11.5px]" :disabled="!canSave">
                {{ saving.busy ? 'Desant…' : replaces ? 'Substitueix' : 'Desa' }}
              </button>
            </div>
            <div class="flex flex-wrap gap-x-3 gap-y-0.5">
              <label v-for="g in SAVE_GROUPS" :key="g.id" class="flex items-center gap-1 text-[11.5px] text-ink">
                <input v-model="saving.include[g.id]" type="checkbox" class="h-3.5 w-3.5 accent-[var(--c-accent)]">
                {{ g.label }}
              </label>
            </div>
          </form>
          <p v-if="saveNote" class="text-[11px] leading-4" :class="saveNote.ok ? 'text-ok' : 'text-danger'" :role="saveNote.ok ? 'status' : 'alert'">{{ saveNote.text }}</p>
        </template>
      </template>
    </template>

    <p v-if="error" class="text-[11px] leading-4 text-danger" role="alert">{{ error }}</p>
  </div>
</template>

<style scoped>
.swatch { width: 40px; height: 28px; flex: none; padding: 2px; border-radius: 6px; border: 1px solid var(--c-line-strong); background: var(--c-bg-card); cursor: pointer; }
.range { width: 100%; height: 18px; margin: 0; accent-color: var(--c-accent); cursor: pointer; }
.btn.is-on { border-color: var(--c-ok); background: var(--c-ok-soft); color: var(--c-ok); }
.hold-btn { touch-action: none; user-select: none; -webkit-user-select: none; -webkit-touch-callout: none; }
</style>
