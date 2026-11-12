import { defineStore } from 'pinia'
import type { PiTestStatus } from '~/utils/pi/piClient'
import { MOTOR_REFRESH_MS, portTestErrorText, TEST_GRACE_MS, TEST_LIVE_MS, TEST_RENEW_MS, type PortTestParams } from '~/utils/pi/portTest'

export type MotorDirection = 'forward' | 'reverse'

interface TestOrder {
  params: PortTestParams
  /** When it was last sent: an order just sent may not be in the status yet. */
  sentAt: number
}

/**
 * Manual tests of single ports on the device chosen in the toolbar (`usePiStore`), by port name:
 * switching a port on until it is switched off (the order is renewed, the Pi drops it after a
 * minute), live values while a colour or a slider moves, and a motor that turns only while its
 * button is held. Orders the Pi drops on its own (a rehearsal starts, panic, the port is cut, another
 * device is chosen) are forgotten here too.
 */
export const usePortTestStore = defineStore('portTest', () => {
  const pi = usePiStore()
  const orders = reactive<Record<string, TestOrder>>({})
  const heldMotor = ref<{ name: string, direction: MotorDirection } | null>(null)
  /** Last failure by port name, shown under that port. */
  const errors = reactive<Record<string, string>>({})
  /** Audio files the device has, for the audio test; null until asked. */
  const audioFiles = ref<string[] | null>(null)

  const livePending = new Map<string, PortTestParams>()
  let liveTimer: ReturnType<typeof setTimeout> | null = null
  let renewTimer: ReturnType<typeof setInterval> | null = null
  let motorTimer: ReturnType<typeof setInterval> | null = null

  function isOn(name: string): boolean {
    return name in orders
  }

  /** Puts the test state the Pi answered into the live status at once, without waiting for the stream. */
  function applyTest(test: PiTestStatus) {
    const s = pi.status
    if (!s) return
    pi.status = { ...s, test, state: test.active ? 'TEST' : s.state === 'TEST' ? 'IDLE' : s.state }
  }

  async function send(name: string, params: PortTestParams): Promise<boolean> {
    try {
      applyTest(await pi.call(c => c.testSet(name, params)))
      Reflect.deleteProperty(errors, name)
      return true
    } catch (e) {
      errors[name] = portTestErrorText(e, name)
      return false
    }
  }

  function stopMotorTimer() {
    if (motorTimer) clearInterval(motorTimer)
    motorTimer = null
    heldMotor.value = null
  }

  function forget(name: string) {
    Reflect.deleteProperty(orders, name)
    livePending.delete(name)
    if (heldMotor.value?.name === name) stopMotorTimer()
    if (Object.keys(orders).length === 0 && renewTimer) {
      clearInterval(renewTimer)
      renewTimer = null
    }
  }

  function forgetAll() {
    for (const name of Object.keys(orders)) forget(name)
    for (const name of Object.keys(errors)) Reflect.deleteProperty(errors, name)
    livePending.clear()
    stopMotorTimer()
    audioFiles.value = null
  }

  /** Switches a port on (relay `{on}`, LEDs or head `{color…}`, audio `{audio_name}`) until {@link off}. */
  async function on(name: string, params: PortTestParams): Promise<boolean> {
    if (!(await send(name, params))) {
      forget(name)
      return false
    }
    orders[name] = { params, sentAt: Date.now() }
    renewTimer ??= setInterval(() => void renew(), TEST_RENEW_MS)
    return true
  }

  async function off(name: string) {
    forget(name)
    try {
      applyTest(await pi.call(c => c.testRelease(name)))
    } catch (e) {
      errors[name] = portTestErrorText(e, name)
    }
  }

  /** A live change (dragging a colour or a slider): the latest params of each port at most every {@link TEST_LIVE_MS}. */
  function live(name: string, params: PortTestParams) {
    livePending.set(name, params)
    if (!liveTimer) flushLive()
  }

  function flushLive() {
    const batch = [...livePending]
    livePending.clear()
    if (batch.length === 0) {
      liveTimer = null
      return
    }
    for (const [name, params] of batch) void on(name, params)
    liveTimer = setTimeout(flushLive, TEST_LIVE_MS)
  }

  async function renew() {
    dropForgotten() // never switch back on what the Pi dropped on purpose
    for (const [name, order] of Object.entries(orders)) {
      if (!(await send(name, order.params))) forget(name)
    }
  }

  /** Turns a motor while its button is held; one hold is one run, still cut by its limit switch and `maxTime`. */
  function motorHold(name: string, direction: MotorDirection) {
    if (heldMotor.value) motorRelease()
    heldMotor.value = { name, direction }
    const turn = async () => {
      if (!(await send(name, { direction })) && heldMotor.value?.name === name) stopMotorTimer()
    }
    void turn()
    motorTimer = setInterval(() => void turn(), MOTOR_REFRESH_MS)
  }

  /** The motor button was let go: stop at once instead of waiting for the order to expire. */
  function motorRelease() {
    const held = heldMotor.value
    if (!held) return
    stopMotorTimer()
    void pi.call(c => c.testRelease(held.name)).then(applyTest).catch(() => { /* it stops alone in half a second */ })
  }

  /** The audio files of the device, asked once per device. */
  async function loadAudioFiles() {
    if (audioFiles.value !== null) return
    try {
      audioFiles.value = (await pi.call(c => c.assets())).audio ?? []
    } catch {
      audioFiles.value = []
    }
  }

  // Another device (or none): nothing here belongs to it.
  watch(() => pi.info?.device.deviceId ?? null, forgetAll)

  /**
   * Forgets the orders the Pi no longer has (a rehearsal started, panic, the port was cut, it expired).
   * One sent a moment ago may simply not be in the status yet: it is looked at again after the grace.
   */
  function dropForgotten() {
    const test = pi.status?.test
    if (!test) return
    const now = Date.now()
    let recent = false
    for (const [name, order] of Object.entries(orders)) {
      if (name in test.targets) continue
      if (now - order.sentAt > TEST_GRACE_MS) forget(name)
      else recent = true
    }
    if (recent) setTimeout(dropForgotten, TEST_GRACE_MS)
  }

  watch(() => pi.status?.test, dropForgotten)

  return { heldMotor, errors, audioFiles, isOn, on, off, live, motorHold, motorRelease, loadAudioFiles }
})
