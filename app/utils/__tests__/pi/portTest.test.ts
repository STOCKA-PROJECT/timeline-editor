import { describe, expect, it } from 'vitest'
import { PiApiError } from '~/utils/pi/piClient'
import { audioLabel, hexToRgb, portTestBlock, portTestBlockText, portTestErrorText, rgbToHex, TESTABLE_KINDS, type PortTestContext } from '~/utils/pi/portTest'

const relay = { name: 'Sortida 1', kind: 'relay' }
const context = (over: Partial<PortTestContext> = {}): PortTestContext => ({
  connected: true,
  pinVerified: true,
  status: { state: 'IDLE', hardware: [{ name: 'Sortida 1', kind: 'relay', off: false }] },
  ...over
})

describe('portTestBlock', () => {
  it('lets a known port of a testable kind through while the device is at rest', () => {
    expect(portTestBlock(relay, context())).toBeNull()
  })

  it.each(TESTABLE_KINDS)('accepts the kind %s', (kind) => {
    const port = { name: 'P', kind }
    expect(portTestBlock(port, context({ status: { state: 'IDLE', hardware: [{ name: 'P', kind, off: false }] } }))).toBeNull()
  })

  it.each(['sensor', 'gpio_expander', 'laser'])('refuses the kind %s whatever the device says', (kind) => {
    expect(portTestBlock({ name: 'Sortida 1', kind }, context())).toBe('not_testable')
    expect(portTestBlock({ name: 'Sortida 1', kind }, context({ connected: false }))).toBe('not_testable')
  })

  it('asks for a device, then for its PIN', () => {
    expect(portTestBlock(relay, context({ connected: false, pinVerified: false, status: null }))).toBe('no_device')
    expect(portTestBlock(relay, context({ pinVerified: false }))).toBe('no_pin')
  })

  it('waits while the device plays a show or a rehearsal', () => {
    expect(portTestBlock(relay, context({ status: { state: 'PLAYING', hardware: [{ name: 'Sortida 1', kind: 'relay', off: false }] } }))).toBe('playing')
  })

  it.each(['IDLE', 'TEST', 'SAFE'] as const)('tests in state %s', (state) => {
    expect(portTestBlock(relay, context({ status: { state, hardware: [{ name: 'Sortida 1', kind: 'relay', off: false }] } }))).toBeNull()
  })

  it('reports a port the device does not know: no status yet, no show, or another name', () => {
    expect(portTestBlock(relay, context({ status: null }))).toBe('unknown_port')
    expect(portTestBlock(relay, context({ status: { state: 'SAFE', hardware: [] } }))).toBe('unknown_port')
    expect(portTestBlock(relay, context({ status: { state: 'IDLE', hardware: [{ name: 'Sortida 2', kind: 'relay', off: false }] } }))).toBe('unknown_port')
  })

  it('reports a cut port', () => {
    expect(portTestBlock(relay, context({ status: { state: 'IDLE', hardware: [{ name: 'Sortida 1', kind: 'relay', off: true }] } }))).toBe('cut')
  })
})

describe('portTestBlockText', () => {
  it.each(['not_testable', 'no_device', 'no_pin', 'playing', 'unknown_port', 'cut'] as const)('has a line for %s with and without a device name', (block) => {
    expect(portTestBlockText(block, 'Sortida 1', 'RPI4b')).not.toBe('')
    expect(portTestBlockText(block, 'Sortida 1', null)).not.toBe('')
  })

  it('names the device and the port where they matter', () => {
    expect(portTestBlockText('unknown_port', 'Sortida 1', 'RPI4b')).toBe('«RPI4b» encara no coneix «Sortida 1»: prem «Prova» o envia-li el show.')
    expect(portTestBlockText('playing', 'Sortida 1', null)).toBe('El dispositiu està tocant: atura’l per provar el port.')
  })
})

describe('portTestErrorText', () => {
  it.each([
    ['unknown_target', 'encara no coneix «Sortida 1»'],
    ['no_show', 'encara no coneix «Sortida 1»'],
    ['target_off', 'està tallat'],
    ['rehearsal', 'està tocant'],
    ['invalid_state', 'està tocant'],
    ['pin_invalid', 'PIN'],
    ['pin_required', 'PIN'],
    ['not_connected', 'Tria un dispositiu']
  ])('explains the code %s', (code, text) => {
    expect(portTestErrorText(new PiApiError(code === 'not_connected' ? 0 : 409, code, 'raw'), 'Sortida 1')).toContain(text)
  })

  it('says the device does not answer on a network failure', () => {
    expect(portTestErrorText(new PiApiError(0, 'network', 'fetch failed'), 'Sortida 1')).toBe('El dispositiu no respon.')
  })

  it('falls back to the message of the error, then to a generic line', () => {
    expect(portTestErrorText(new PiApiError(400, 'bad_request', 'audio_name desconegut'), 'Sortida 1')).toBe('audio_name desconegut')
    expect(portTestErrorText('boom', 'Sortida 1')).toBe('No s’ha pogut provar «Sortida 1».')
  })
})

describe('colours and labels', () => {
  it('converts hex to rgb and back', () => {
    expect(hexToRgb('#ff8c32')).toEqual([255, 140, 50])
    expect(hexToRgb('FF8C32')).toEqual([255, 140, 50])
    expect(rgbToHex([255, 140, 50])).toBe('#ff8c32')
  })

  it.each(['', '#fff', 'red', '#gggggg'])('reads %j as black', (hex) => {
    expect(hexToRgb(hex)).toEqual([0, 0, 0])
  })

  it('clamps and rounds channels', () => {
    expect(rgbToHex([300, -5, 127.6])).toBe('#ff0080')
  })

  it('drops the attachment id from an audio file name', () => {
    expect(audioLabel('12-campanes.mp3')).toBe('campanes.mp3')
    expect(audioLabel('campanes.mp3')).toBe('campanes.mp3')
    expect(audioLabel('2026-nadal.mp3')).toBe('nadal.mp3')
  })
})
