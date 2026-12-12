/**
 * The player's low-memory rest: what happens to a paused title left behind a
 * minimised (or hidden) window for a long time.
 *
 * Two stages, measured on a 1080p film paused at the 3-second buffer preset:
 *
 *   awake       ~535 MB in mpv — most of it the demuxer's readahead and
 *               back-buffer, the rest decoder and graphics surfaces.
 *   trimmed     ~270 MB. The demuxer limits are cut and its buffers dropped
 *               (MpvPlayer.trimBuffers). Waking is the limits put back: the
 *               picture never went anywhere, and the readahead refills from
 *               the disk stream cache within two seconds of playing.
 *   hibernated  ~95 MB. A still of the frame is kept for the controls
 *               overlay to show, and the file is unloaded (`stop`), which
 *               frees the decoder too. Waking reloads the file at the saved
 *               position, paused, under that still — about 0.4 s to the
 *               first frame from local disk.
 *
 * The mpv process is kept on purpose. Quitting it would free the last
 * ~95 MB, but a respawn re-embeds the window and re-runs the session
 * hand-over in startPlayerSession, which is a lot of moving parts to bring
 * back for that.
 *
 * Only a PAUSED title rests. Something playing behind a minimised window is
 * somebody listening, and is left alone. Who else is excluded (a watch party,
 * a held copy) is the caller's canRest; it is asked at the moment a stage
 * would begin, not when the timer starts, so a party joined in the meantime
 * still stops it.
 *
 * Kept free of Electron and mpv so the timing rules can be tested on their
 * own (tests/playerRest.test.ts).
 */

export const TRIM_AFTER_MS = 10 * 60_000
export const HIBERNATE_AFTER_MS = 30 * 60_000

export type RestStage = 'awake' | 'trimmed' | 'hibernated'

export interface PlayerRestDeps {
  /** Whether a rest may begin right now: a title loaded and nothing that
   *  needs the player live. Asked as each stage is due. */
  canRest(): boolean
  /** The two rest steps take `isCurrent`, which turns false the moment
   *  reset() is called. reset() cannot stop a step already running, so each
   *  step asks it before every change it makes to the player: a step that
   *  started on the outgoing title must not act on the one replacing it. */
  trim(isCurrent: () => boolean): Promise<void>
  untrim(): Promise<void>
  hibernate(isCurrent: () => boolean): Promise<void>
  /** Takes `isCurrent` for the same reason: a stop or a new title during the
   *  reopen must not be answered by loading the old title again. */
  wake(isCurrent: () => boolean): Promise<void>
  log?(message: string): void
  setTimer?(fn: () => void, ms: number): unknown
  clearTimer?(handle: unknown): void
}

export interface PlayerRest {
  /** The window was minimised or hidden (true), or is back on screen (false). */
  noteAway(away: boolean): void
  /** mpv's pause property, as observed. */
  notePaused(paused: boolean): void
  /** Brings the player back to awake if it is resting at all, and resolves
   *  once it is. Anything about to act on mpv awaits this first. */
  ensureAwake(): Promise<void>
  /** The session ended: drop any rest without waking (the title is gone). */
  reset(): void
  readonly stage: RestStage
}

export function createPlayerRest(deps: PlayerRestDeps): PlayerRest {
  const setTimer = deps.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms))
  const clearTimer =
    deps.clearTimer ?? ((handle: unknown) => clearTimeout(handle as NodeJS.Timeout))
  const log = deps.log ?? (() => {})

  let away = false
  let paused = false
  let stage: RestStage = 'awake'
  let timers: unknown[] = []
  // Every transition runs on this one chain, so a wake asked for while a
  // hibernate is still unloading waits for it rather than racing it.
  let chain: Promise<void> = Promise.resolve()
  // Bumped by reset(); a step queued for an older session does nothing.
  let generation = 0

  const run = (step: () => Promise<void>): Promise<void> => {
    const owner = generation
    chain = chain
      .then(() => (owner === generation ? step() : undefined))
      .catch((error: unknown) => {
        log(`player rest step failed: ${error instanceof Error ? error.message : String(error)}`)
      })
    return chain
  }

  const cancelTimers = (): void => {
    for (const handle of timers) clearTimer(handle)
    timers = []
  }

  const enter = (target: 'trimmed' | 'hibernated'): void => {
    void run(async () => {
      // Re-checked on the chain: the window may have come back, or the title
      // started playing, between the timer firing and this turn.
      if (!away || !paused || !deps.canRest()) return
      const owner = generation
      const isCurrent = (): boolean => owner === generation
      if (target === 'trimmed' && stage === 'awake') {
        await deps.trim(isCurrent)
        // A reset during the step already put the stage back to awake; the
        // step's result belongs to a title that is gone.
        if (!isCurrent()) return
        stage = 'trimmed'
        log('player resting: buffers trimmed')
      } else if (target === 'hibernated' && stage !== 'hibernated') {
        await deps.hibernate(isCurrent)
        if (!isCurrent()) return
        stage = 'hibernated'
        log('player resting: file unloaded')
      }
    })
  }

  const schedule = (): void => {
    cancelTimers()
    if (!away || !paused) return
    timers.push(setTimer(() => enter('trimmed'), TRIM_AFTER_MS))
    timers.push(setTimer(() => enter('hibernated'), HIBERNATE_AFTER_MS))
  }

  const ensureAwake = (): Promise<void> =>
    run(async () => {
      if (stage === 'trimmed') {
        stage = 'awake'
        await deps.untrim()
        log('player awake: buffers restored')
      } else if (stage === 'hibernated') {
        stage = 'awake'
        const owner = generation
        await deps.wake(() => owner === generation)
        log('player awake: file reloaded')
      }
    })

  return {
    noteAway(next) {
      if (next === away) return
      away = next
      if (away) {
        schedule()
      } else {
        cancelTimers()
        void ensureAwake()
      }
    },
    notePaused(next) {
      if (next === paused) return
      paused = next
      if (paused) {
        schedule()
      } else {
        cancelTimers()
        // A trimmed title playing again (a media key while minimised) gets
        // its readahead back. A hibernated one cannot reach here unpaused:
        // with no file loaded, every command waits on ensureAwake first.
        void ensureAwake()
      }
    },
    ensureAwake,
    reset() {
      generation += 1
      cancelTimers()
      stage = 'awake'
      // `paused` is left as it is: it mirrors mpv's own pause, which outlives
      // titles, and its observer only reports changes.
    },
    get stage() {
      return stage
    }
  }
}
