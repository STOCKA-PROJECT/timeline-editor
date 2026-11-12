import { PiApiError, type PiStatus } from '~/utils/pi/piClient'

// Testing one port of the chosen device by hand from the editor (`POST /api/test/set`): what can be
// tested, why a port cannot be tested right now, and what the Pi's refusals mean. The Pi tests a port
// of the show it has loaded; every show carries all the ports of the organization, so any show of this
// organization knows the port unless it was created or renamed afterwards.

/** Kinds with a manual test on the Pi. */
export const TESTABLE_KINDS: readonly string[] = ['relay', 'led_strip', 'led_segment', 'motor', 'audio', 'moving_head']

/** Parameters of a test order, by kind: `{on}`, `{color}`, `{direction}`, `{audio_name}`, head values… */
export type PortTestParams = Record<string, unknown>

/** The Pi drops a test order after a minute: the ones still on are renewed well before. */
export const TEST_RENEW_MS = 20_000
/** The Pi stops a motor half a second after its last order: it is repeated while the button is held. */
export const MOTOR_REFRESH_MS = 250
/** At most one live value per port in this time while dragging a colour or a slider. */
export const TEST_LIVE_MS = 150
/** A just-sent order may not be in the status yet: only after this long does its absence mean the Pi dropped it. */
export const TEST_GRACE_MS = 3000

export type PortTestBlock = 'not_testable' | 'no_device' | 'no_pin' | 'playing' | 'unknown_port' | 'cut'

export interface PortTestContext {
  /** A device is chosen and answers. */
  connected: boolean
  /** Its PIN is known and the Pi accepted it. */
  pinVerified: boolean
  /** Live status of the device; null until the first one arrives. */
  status: Pick<PiStatus, 'state' | 'hardware'> | null
}

/** Why `port` cannot be tested now, or null when it can. The first reason that applies, most basic first. */
export function portTestBlock(port: { name: string, kind: string }, context: PortTestContext): PortTestBlock | null {
  if (!TESTABLE_KINDS.includes(port.kind)) return 'not_testable'
  if (!context.connected) return 'no_device'
  if (!context.pinVerified) return 'no_pin'
  if (context.status?.state === 'PLAYING') return 'playing'
  const known = context.status?.hardware.find(h => h.name === port.name)
  if (!known) return 'unknown_port'
  if (known.off) return 'cut'
  return null
}

/** {@link portTestBlock} as a line for the inspector. */
export function portTestBlockText(block: PortTestBlock, portName: string, deviceName: string | null): string {
  const device = deviceName ? `«${deviceName}»` : 'El dispositiu'
  switch (block) {
    case 'not_testable': return 'Aquest tipus de port no es pot provar a mà.'
    case 'no_device': return 'Tria un dispositiu a dalt a la dreta per provar el port.'
    case 'no_pin': return `Falta el PIN de ${deviceName ? `«${deviceName}»` : 'el dispositiu'}: obre’l des de «Dispositius».`
    case 'playing': return `${device} està tocant: atura’l per provar el port.`
    case 'unknown_port': return `${device} encara no coneix «${portName}»: prem «Prova» o envia-li el show.`
    case 'cut': return `«${portName}» està tallat a ${deviceName ? `«${deviceName}»` : 'el dispositiu'}: restableix-lo per provar-lo.`
  }
}

/** What went wrong with a test order, in words; the Pi's own message when there is nothing better. */
export function portTestErrorText(error: unknown, portName: string): string {
  if (error instanceof PiApiError) {
    if (error.code === 'not_connected') return 'Tria un dispositiu a dalt a la dreta.'
    if (error.unreachable) return 'El dispositiu no respon.'
    switch (error.code) {
      case 'pin_required':
      case 'pin_invalid': return 'El dispositiu no accepta el PIN: obre’l des de «Dispositius».'
      case 'unknown_target':
      case 'no_show': return `El dispositiu encara no coneix «${portName}»: prem «Prova» o envia-li el show.`
      case 'target_off': return `«${portName}» està tallat al dispositiu: restableix-lo per provar-lo.`
      case 'rehearsal':
      case 'invalid_state':
      case 'playing': return 'El dispositiu està tocant: atura’l per provar el port.'
    }
  }
  return error instanceof Error && error.message ? error.message : `No s’ha pogut provar «${portName}».`
}

/** `#ff8c32` → `[255, 140, 50]`; anything unreadable is black. */
export function hexToRgb(hex: string): [number, number, number] {
  const match = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex.trim())
  if (!match) return [0, 0, 0]
  return [parseInt(match[1]!, 16), parseInt(match[2]!, 16), parseInt(match[3]!, 16)]
}

/** `[255, 140, 50]` → `#ff8c32`, clamping each channel to 0–255. */
export function rgbToHex(rgb: readonly [number, number, number]): string {
  return '#' + rgb.map(c => Math.max(0, Math.min(255, Math.round(c))).toString(16).padStart(2, '0')).join('')
}

/** `12-campanes.mp3` → `campanes.mp3`: the attachment id the editor prefixes is noise for a person. */
export function audioLabel(file: string): string {
  return file.replace(/^\d+-/, '')
}
