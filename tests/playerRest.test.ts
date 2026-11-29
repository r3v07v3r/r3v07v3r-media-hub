import assert from 'node:assert/strict'

import {
  HIBERNATE_AFTER_MS,
  TRIM_AFTER_MS,
  createPlayerRest,
  type PlayerRestDeps
} from '../src/main/media-hub/playerRest'

/** A fake clock and a log of what the rest asked of the player. */
function harness(options: { canRest?: () => boolean } = {}) {
  let now = 0
  let nextId = 1
  const timers = new Map<number, { at: number; fn: () => void }>()
  const calls: string[] = []
  const deps: PlayerRestDeps = {
    canRest: options.canRest ?? (() => true),
    trim: async () => void calls.push('trim'),
    untrim: async () => void calls.push('untrim'),
    hibernate: async () => void calls.push('hibernate'),
    wake: async () => void calls.push('wake'),
    setTimer: (fn, ms) => {
      const id = nextId++
      timers.set(id, { at: now + ms, fn })
      return id
    },
    clearTimer: (handle) => void timers.delete(handle as number)
  }
  const rest = createPlayerRest(deps)
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0))
  async function advance(ms: number) {
    const until = now + ms
    for (;;) {
      const due = [...timers.entries()]
        .filter(([, t]) => t.at <= until)
        .sort((a, b) => a[1].at - b[1].at)[0]
      if (!due) break
      timers.delete(due[0])
      now = due[1].at
      due[1].fn()
      await flush()
    }
    now = until
    await flush()
  }
  return { rest, calls, advance, flush }
}

async function main(): Promise<void> {
  // Paused and minimised: trimmed at ten minutes, hibernated at thirty.
  {
    const { rest, calls, advance } = harness()
    rest.notePaused(true)
    rest.noteAway(true)
    await advance(TRIM_AFTER_MS - 1)
    assert.deepEqual(calls, [])
    await advance(1)
    assert.deepEqual(calls, ['trim'])
    assert.equal(rest.stage, 'trimmed')
    await advance(HIBERNATE_AFTER_MS - TRIM_AFTER_MS)
    assert.deepEqual(calls, ['trim', 'hibernate'])
    assert.equal(rest.stage, 'hibernated')
  }

  // Coming back wakes it from whichever stage it reached.
  {
    const { rest, calls, advance } = harness()
    rest.notePaused(true)
    rest.noteAway(true)
    await advance(TRIM_AFTER_MS)
    rest.noteAway(false)
    await advance(0)
    assert.deepEqual(calls, ['trim', 'untrim'])
    assert.equal(rest.stage, 'awake')
    // ...and the hibernate that was still to come never happens.
    await advance(HIBERNATE_AFTER_MS)
    assert.deepEqual(calls, ['trim', 'untrim'])
  }
  {
    const { rest, calls, advance } = harness()
    rest.notePaused(true)
    rest.noteAway(true)
    await advance(HIBERNATE_AFTER_MS)
    rest.noteAway(false)
    await advance(0)
    assert.deepEqual(calls, ['trim', 'hibernate', 'wake'])
    assert.equal(rest.stage, 'awake')
  }

  // Playing behind a minimised window is someone listening: never touched.
  {
    const { rest, calls, advance } = harness()
    rest.notePaused(false)
    rest.noteAway(true)
    await advance(HIBERNATE_AFTER_MS * 2)
    assert.deepEqual(calls, [])
  }

  // Paused on screen: nothing either.
  {
    const { rest, calls, advance } = harness()
    rest.notePaused(true)
    await advance(HIBERNATE_AFTER_MS * 2)
    assert.deepEqual(calls, [])
  }

  // A media key unpausing a trimmed title gets it its buffers back at once.
  {
    const { rest, calls, advance } = harness()
    rest.notePaused(true)
    rest.noteAway(true)
    await advance(TRIM_AFTER_MS)
    rest.notePaused(false)
    await advance(0)
    assert.deepEqual(calls, ['trim', 'untrim'])
    await advance(HIBERNATE_AFTER_MS)
    assert.deepEqual(calls, ['trim', 'untrim'])
  }

  // Pausing again while still away starts the clock over, from zero.
  {
    const { rest, calls, advance } = harness()
    rest.noteAway(true)
    rest.notePaused(true)
    await advance(TRIM_AFTER_MS - 1000)
    rest.notePaused(false)
    rest.notePaused(true)
    await advance(TRIM_AFTER_MS - 1000)
    assert.deepEqual(calls, [])
    await advance(1000)
    assert.deepEqual(calls, ['trim'])
  }

  // canRest is asked when each stage is due, not when the clock starts: a
  // party joined in the meantime stops it.
  {
    let allowed = true
    const { rest, calls, advance } = harness({ canRest: () => allowed })
    rest.notePaused(true)
    rest.noteAway(true)
    await advance(TRIM_AFTER_MS)
    allowed = false
    await advance(HIBERNATE_AFTER_MS)
    assert.deepEqual(calls, ['trim'])
    assert.equal(rest.stage, 'trimmed')
  }

  // A command arriving while hibernated waits for the wake.
  {
    const { rest, calls, advance } = harness()
    rest.notePaused(true)
    rest.noteAway(true)
    await advance(HIBERNATE_AFTER_MS)
    await rest.ensureAwake()
    assert.deepEqual(calls, ['trim', 'hibernate', 'wake'])
    // Awake already: a second ask does nothing.
    await rest.ensureAwake()
    assert.deepEqual(calls, ['trim', 'hibernate', 'wake'])
  }

  // The session ending drops the rest without waking a title that is gone.
  {
    const { rest, calls, advance } = harness()
    rest.notePaused(true)
    rest.noteAway(true)
    await advance(HIBERNATE_AFTER_MS)
    rest.reset()
    rest.noteAway(false)
    await advance(0)
    assert.deepEqual(calls, ['trim', 'hibernate'])
    assert.equal(rest.stage, 'awake')
  }

  // A title replaced WHILE a step is running: reset cannot stop the step, so
  // the step is told (isCurrent turns false) and its result is not recorded.
  for (const stageName of ['trim', 'hibernate'] as const) {
    let release: () => void = () => {}
    const seen: boolean[] = []
    const step = async (isCurrent: () => boolean) => {
      seen.push(isCurrent())
      await new Promise<void>((resolve) => (release = resolve))
      seen.push(isCurrent())
    }
    const timers: Array<{ ms: number; fn: () => void }> = []
    const rest = createPlayerRest({
      canRest: () => true,
      trim: stageName === 'trim' ? step : async () => {},
      untrim: async () => {},
      hibernate: stageName === 'hibernate' ? step : async () => {},
      wake: async () => {},
      setTimer: (fn, ms) => {
        timers.push({ ms, fn })
        return timers.length
      },
      clearTimer: () => {}
    })
    rest.notePaused(true)
    rest.noteAway(true)
    timers.find((t) => t.ms === (stageName === 'trim' ? TRIM_AFTER_MS : HIBERNATE_AFTER_MS))!.fn()
    await new Promise((resolve) => setTimeout(resolve, 0))
    rest.reset()
    release()
    await rest.ensureAwake()
    assert.deepEqual(seen, [true, false], `${stageName} was not told it had been replaced`)
    assert.equal(rest.stage, 'awake', `${stageName} recorded a stage for a replaced title`)
  }

  // The same for a wake: a stop or a new title during the reopen is told.
  {
    let release: () => void = () => {}
    const seen: boolean[] = []
    const timers: Array<{ ms: number; fn: () => void }> = []
    const rest = createPlayerRest({
      canRest: () => true,
      trim: async () => {},
      untrim: async () => {},
      hibernate: async () => {},
      wake: async (isCurrent) => {
        seen.push(isCurrent())
        await new Promise<void>((resolve) => (release = resolve))
        seen.push(isCurrent())
      },
      setTimer: (fn, ms) => {
        timers.push({ ms, fn })
        return timers.length
      },
      clearTimer: () => {}
    })
    rest.notePaused(true)
    rest.noteAway(true)
    timers.find((t) => t.ms === HIBERNATE_AFTER_MS)!.fn()
    const waking = rest.ensureAwake()
    await new Promise((resolve) => setTimeout(resolve, 0))
    rest.reset()
    release()
    await waking
    assert.deepEqual(seen, [true, false])
  }

  // A failed step is logged and leaves the stage where it was.
  {
    const logged: string[] = []
    const rest = createPlayerRest({
      canRest: () => true,
      trim: async () => {
        throw new Error('mpv went away')
      },
      untrim: async () => {},
      hibernate: async () => {},
      wake: async () => {},
      log: (m) => void logged.push(m),
      setTimer: (fn, ms) => (ms === TRIM_AFTER_MS ? (fn(), 0) : 0),
      clearTimer: () => {}
    })
    rest.notePaused(true)
    rest.noteAway(true)
    await rest.ensureAwake()
    assert.equal(rest.stage, 'awake')
    assert.ok(logged.some((m) => m.includes('mpv went away')))
  }

  console.log('playerRest tests passed')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
