// The playback engine: a bundled mpv process embedded into the app window,
// driven over mpv's JSON IPC protocol.
//
// WHY THIS REPLACED THE <video> ELEMENT. A Chromium <video> element exposes no
// audio-track selection API at all — it plays whatever the container marks
// default and there is no way to ask it for anything else. The old design
// therefore had to bake the chosen track into the bytes (`-map 0:a:N`), which
// made "switch audio track" mean: kill ffmpeg, wait for its exit, bind a new
// port, respawn with `-ss`, re-parse the container, hand the renderer a new
// URL, throw away every buffered byte, and re-buffer twice. Measured floor was
// ~6-10s on the default buffer preset and ~30s on "maximum". mpv demuxes and
// decodes locally, so the same operation is a property write: measured at 1ms
// against a real multi-track file, with the playhead unmoved.
//
// The same single change removes a long tail of consequences: no audio
// transcode (so no forced stereo downmix, and TrueHD/DTS no longer have to be
// avoided), no codec allowlist (HEVC/VC1/AV1 decode natively), embedded
// subtitles without demuxing the whole file first, PGS/VobSub rendering that
// was previously impossible, and correct subtitle timing because there is no
// segment offset to reconcile.
//
// SECURITY. Spawning mpv against a URL is at least as dangerous as
// `ffmpeg -i <url>` — libmpv's protocol surface is strictly larger (`lavf://`,
// `avdevice://`, `edl://`, `memory://`), and it can load config files and
// Lua/JS user scripts. Two rules, neither optional:
//   1. assertPlayableUrl() below re-checks every URL immediately before
//      loadfile, the same defense-in-depth the ffmpeg spawn sites used.
//   2. The process is launched with --no-config --load-scripts=no --ytdl=no
//      --access-references=no, and every user-influenced value goes through
//      the JSON command/property API as a discrete argument — never
//      interpolated into an option string.

import { spawn, type ChildProcess } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

import { MAX_PLAYER_VOLUME } from '../../shared/media-hub/player'
import type { MediaTrack, MediaTracks } from '../../shared/media-hub/types'
import { scalerPropertiesFor, type VideoScalingPreset } from '../../shared/media-hub/videoScaling'
import { isAllowedRemoteMediaUrl } from './playback'
import { isOwnCacheUrl } from './streamCache'

/**
 * Finds only known-local mpv installations.
 *
 * This deliberately does NOT walk every directory in PATH. `findMpv()` is
 * called while the Electron main process is starting and again before the
 * first player process is created. On Windows, `existsSync()` against one
 * stale UNC, VPN, or removable-drive PATH entry can block the main thread for
 * tens of seconds, which makes the whole application appear "Not Responding".
 *
 * The packaged player and the repo-local development player cover normal use.
 * A developer with a custom installation can opt in explicitly with
 * `MPV_PATH`, avoiding an unbounded synchronous system search on every launch.
 */
export function mpvSearchCandidates(): Array<string | undefined> {
  const executable = process.platform === 'win32' ? 'mpv.exe' : 'mpv'
  const bundled = path.join(process.resourcesPath || '', 'mpv', executable)
  return [
    process.env.MPV_PATH,
    bundled,
    // The repo-local copy scripts/fetch-mpv.ts writes, for dev runs where
    // process.resourcesPath doesn't point at the packaged resources folder.
    path.join(process.cwd(), 'resources', 'mpv-win', executable),
    // Keep the conventional Windows install as a convenience, but avoid a
    // PATH scan. Unlike PATH entries this is always a fixed local location.
    'C:/Program Files/mpv/mpv.exe'
  ]
}

export function findMpv(): string {
  for (const candidate of mpvSearchCandidates()) {
    if (!candidate) continue
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate
    } catch {
      // A configured path can be unavailable; try the next known-local path.
    }
  }
  return ''
}

/**
 * The gate every URL must pass before it reaches mpv. Ported verbatim in intent
 * from the check `buildFfmpegArguments` ran immediately before every ffmpeg
 * spawn — deleting that file must not delete its guard. Either a genuine public
 * HTTPS media URL (isAllowedRemoteMediaUrl: no private/loopback hosts, no
 * embedded credentials, https only, re-resolved against DNS rebinding upstream)
 * or one of StreamCache's own loopback URLs, which is narrower than it looks:
 * isOwnCacheUrl only matches a 64-hex token this process minted and still has
 * registered, not any URL of that shape.
 */
export function assertPlayableUrl(url: string): void {
  if (!isAllowedRemoteMediaUrl(url) && !isOwnCacheUrl(url)) {
    throw new Error('Playback requires a valid HTTPS media URL.')
  }
}

/** One entry of mpv's `track-list` property. Untrusted external tool output —
 *  only the fields actually read are modeled, same convention as the old
 *  FfprobeStream shape. */
export interface MpvTrackListEntry {
  id?: unknown
  type?: unknown
  'src-id'?: unknown
  lang?: unknown
  title?: unknown
  codec?: unknown
  default?: unknown
  'demux-w'?: unknown
  'demux-h'?: unknown
  'demux-channel-count'?: unknown
}

function trackLabel(
  entry: MpvTrackListEntry,
  type: 'video' | 'audio' | 'subtitle',
  ordinal: number
): string {
  // Formatting preserved exactly from vlc.ts's mediaLabel so the track menus
  // read identically to before the engine swap.
  const name = String(entry.title || '').trim()
  const language = String(entry.lang || '')
    .trim()
    .toUpperCase()
  const codec = String(entry.codec || 'unknown').toUpperCase()
  const width = Number(entry['demux-w'])
  const height = Number(entry['demux-h'])
  const channels = Number(entry['demux-channel-count'])
  const parts: string[] = []
  if (name) parts.push(name)
  else parts.push(`${type[0].toUpperCase() + type.slice(1)} ${ordinal + 1}`)
  if (type === 'video' && width > 0 && height > 0) parts.push(`${width}×${height}`)
  if (language && type !== 'video') parts.push(language)
  if (type === 'audio' && Number.isFinite(channels) && channels > 0) parts.push(`${channels}ch`)
  parts.push(codec)
  return parts.join(' • ')
}

/**
 * ORDINALS ARE 0-BASED, mpv's TRACK IDS ARE 1-BASED.
 *
 * `MediaTrack.ordinal` stays 0-based and per-type, exactly as ffprobe's
 * parseMediaTracks produced it, so every renderer call site that already speaks
 * ordinals keeps working untouched. mpv's `aid`/`sid`/`vid` are 1-based per
 * type, so the conversion happens only at this boundary — see
 * mpvTrackIdForOrdinal below. Getting this wrong selects a neighbouring track
 * silently rather than failing, which is why both directions are unit-tested.
 */
export function tracksFromMpvTrackList(
  list: MpvTrackListEntry[] = [],
  durationSeconds?: number
): MediaTracks {
  const result: {
    video: MediaTrack[]
    audio: MediaTrack[]
    subtitle: MediaTrack[]
    probed: true
    durationSeconds?: number
  } = { video: [], audio: [], subtitle: [], probed: true }

  if (Number.isFinite(durationSeconds) && (durationSeconds as number) > 0) {
    result.durationSeconds = durationSeconds
  }

  for (const entry of list) {
    // mpv calls them 'sub'; the rest of this app calls them 'subtitle'.
    const rawType = String(entry.type || '')
    const type =
      rawType === 'video'
        ? 'video'
        : rawType === 'audio'
          ? 'audio'
          : rawType === 'sub'
            ? 'subtitle'
            : null
    if (!type) continue

    const ordinal = result[type].length
    const width = Number(entry['demux-w'])
    const height = Number(entry['demux-h'])
    result[type].push({
      ordinal,
      // `src-id` is the container's own stream index, the closest equivalent to
      // ffprobe's `index`. Absent for tracks mpv added itself (an external
      // subtitle loaded via sub-add), where -1 is the honest answer.
      index: Number.isFinite(Number(entry['src-id'])) ? Number(entry['src-id']) : -1,
      codec: String(entry.codec || 'unknown').toLowerCase(),
      language: String(entry.lang || ''),
      title: String(entry.title || ''),
      label: trackLabel(entry, type, ordinal),
      default: Boolean(entry.default),
      ...(type === 'video' && Number.isFinite(width) && width > 0 ? { width } : {}),
      ...(type === 'video' && Number.isFinite(height) && height > 0 ? { height } : {})
    })
  }
  return result
}

/** 0-based per-type ordinal -> mpv's 1-based `aid`/`sid`. `-1` means "none",
 *  which mpv spells `'no'`. */
export function mpvTrackIdForOrdinal(ordinal: number): number | 'no' {
  return Number.isInteger(ordinal) && ordinal >= 0 ? ordinal + 1 : 'no'
}

/** mpv's 1-based `aid`/`sid` -> 0-based per-type ordinal. mpv reports `false`
 *  for a disabled track and `'auto'` before one has been resolved. */
export function ordinalForMpvTrackId(id: unknown): number {
  const numeric = Number(id)
  return Number.isInteger(numeric) && numeric >= 1 ? numeric - 1 : -1
}

interface PendingRequest {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
  /** The request this is waiting on, for error messages — see dispatch(). */
  description: string
  /** When it was written to the socket — what checkForHang measures from. */
  sentAt: number
}

export interface MpvSpawnOptions {
  /** The main window's HWND as a decimal string, for --wid. See the WINDOWING
   *  note on start(). Read unsigned, because mpv is documented to assume a
   *  positive window id (mpv#10189). */
  wid?: string
  /** How far ahead to keep the demuxer reading — see BUFFERING on start(). */
  bufferSeconds?: number
  onLog?: (line: string) => void
  /** Called once the process has been killed for not answering — see
   *  checkForHang. The caller decides whether to respawn and reload. */
  onHung?: () => void
  spawnImpl?: typeof spawn
}

/**
 * How much readahead each playback-buffer preset asks for, and the memory
 * ceiling that has to accompany it.
 *
 * The seconds are a request, not a guarantee: mpv stops reading at whichever
 * limit it hits first, so a byte ceiling too low for the bitrate silently makes
 * the seconds meaningless. These pairs are sized so the byte limit is not the
 * binding constraint at ordinary streaming bitrates (roughly 25Mbps), which is
 * what makes "pause, let it fill, resume without waiting" actually work.
 */
const BUFFER_PROFILES: Record<number, { readaheadSeconds: number; maxBytes: string }> = {
  3: { readaheadSeconds: 60, maxBytes: '256MiB' },
  8: { readaheadSeconds: 180, maxBytes: '512MiB' },
  15: { readaheadSeconds: 420, maxBytes: '1024MiB' }
}

function bufferProfileFor(bufferSeconds: number | undefined): {
  readaheadSeconds: number
  maxBytes: string
} {
  return BUFFER_PROFILES[Number(bufferSeconds)] ?? BUFFER_PROFILES[3]
}

/** The recent history kept behind the playhead, so a short seek back is instant. */
const DEMUXER_BACK_BYTES = '128MiB'

const COMMAND_TIMEOUT_MS = 15000

/**
 * How long a request may go unanswered — with NOTHING else arriving from mpv
 * in the meantime — before the process is declared hung and killed.
 *
 * mpv runs commands on its playback loop, which its own maintainers describe
 * as able to block on I/O in the worst case, and libavformat's network reads
 * are not reliably interruptible. Seen in the field as a film seeked
 * repeatedly through its last minutes: each jump landed in a region the
 * stream server still had to fetch, mpv stopped answering for half a minute
 * (every seek and pause logged as a 15s timeout), and because the embedded
 * video child covers the whole main window and only mpv can destroy it, the
 * app looked frozen — Escape's `stop` went into the same dead loop. Killing
 * the process is what destroys that window; the bridge then reloads at the
 * playhead (see playerBridge's onHung).
 *
 * Measured from the oldest unanswered request, and only when no reply or
 * event has arrived since it was sent: a healthy mpv emits time-pos several
 * times a second while playing and answers within milliseconds while paused,
 * so ten silent seconds behind a request is not a slow player, it is a stuck
 * one. Opening a file is exempt (see `loading`) — mpv blocks on the network
 * there by design, and loadFile has its own, longer timeout for that.
 */
const HANG_MS = 10_000
const HANG_CHECK_MS = 1000

/**
 * Owns one long-lived mpv process. Long-lived deliberately: the process
 * survives across titles (verified — the same instance loads a second title
 * cleanly), so a title change is a `loadfile`, not a respawn. This also keeps
 * the process independent of any React lifecycle, so the renderer remounting
 * its player UI per title costs nothing.
 */
export class MpvPlayer {
  private child: ChildProcess | null = null
  private socket: net.Socket | null = null
  private readonly pending = new Map<number, PendingRequest>()
  private readonly observers = new Map<number, (value: unknown) => void>()
  private readonly eventHandlers = new Map<string, Array<(msg: Record<string, unknown>) => void>>()
  /** Every once() still waiting, so a dead process can fail them all. */
  private readonly waiters = new Set<(error: Error) => void>()
  private buffer = ''
  private nextId = 1
  private pipeName = ''
  private ipcPath = ''
  private onLog: (line: string) => void = () => {}
  private onHung: () => void = () => {}
  /** When the last byte of anything — reply or event — came in from mpv. */
  private lastMessageAt = 0
  /** True between `loadfile` and `file-loaded`, when the hang check stands down. */
  private loading = false
  private hangTimer: NodeJS.Timeout | null = null
  /** The most recent request that gave up waiting — see checkForHang. */
  private lastTimedOut: { sentAt: number; timedOutAt: number; description: string } | null = null
  /** The buffer limits this process was launched with — what restoreBuffers
   *  puts back after trimBuffers. */
  private profile = bufferProfileFor(undefined)

  get running(): boolean {
    return Boolean(this.child && !this.child.killed && this.socket)
  }

  /** The mpv process id — how mpvEmbed finds the video child window among the
   *  main window's children. 0 when not running. */
  get pid(): number {
    return this.child?.pid ?? 0
  }

  async start(mpvPath: string, options: MpvSpawnOptions = {}): Promise<void> {
    if (!mpvPath) throw new Error('Playback is unavailable (mpv not found).')
    if (this.running) return

    const { wid, bufferSeconds, onLog, onHung, spawnImpl = spawn } = options
    const profile = bufferProfileFor(bufferSeconds)
    this.profile = profile
    this.onLog = onLog ?? (() => {})
    this.onHung = onHung ?? (() => {})
    this.pipeName = `r3-media-hub-mpv-${crypto.randomBytes(12).toString('hex')}`
    // A named pipe on Windows; a Unix socket everywhere else, which is what
    // the Android app's libmpv listens on (see hostPlayer.ts).
    this.ipcPath =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\${this.pipeName}`
        : path.join(os.tmpdir(), `${this.pipeName}.sock`)

    const args = [
      `--input-ipc-server=${this.ipcPath}`,
      // Security posture — see this file's header. --no-config also means the
      // app's playback behaviour can never be altered by a stray mpv.conf on
      // the user's machine, which matters for reproducibility as much as safety.
      '--no-config',
      '--load-scripts=no',
      '--ytdl=no',
      // The bytes mpv plays come from a torrent picked off public scrapers.
      // Without this, a 'video' that is really an M3U/PLS playlist, a
      // QuickTime reference movie or an ordered-chapters file makes mpv open
      // the URLs inside it (LAN hosts included), behind the app's SSRF guard,
      // which only ever checks the one URL handed to loadfile.
      '--access-references=no',
      // Stay alive between titles, and create NO window until a file is
      // actually loaded. --force-window=no is what lets the app's own UI show
      // through when playback stops: mpv destroys its child window on `stop`,
      // with no native ShowWindow call needed on this side.
      '--idle=yes',
      '--force-window=no',
      '--keep-open=yes',
      // The app owns all input. Without these, mpv's own bindings would fight
      // the renderer's keyboard handling for the same keys.
      '--no-input-default-bindings',
      // Deliberately YES, paired with --no-input-default-bindings below: mpv's
      // own window is the keyboard BACKSTOP. If the controls overlay is buried,
      // crashed or not yet up, Escape must still get someone out of a
      // fullscreen always-on-top video — see bindSafetyKeys().
      '--input-vo-keyboard=yes',
      '--osc=no',
      // AMPLIFICATION HEADROOM. mpv refuses any `volume` above --volume-max,
      // and its own default ceiling is 130% — so without this the slider stops
      // having any effect partway up its own range instead of at the top of it.
      // The number comes from the same constant the slider and the set-volume
      // clamp use: a disagreement here reads as a control that silently does
      // nothing, with nothing in the log to say why.
      `--volume-max=${MAX_PLAYER_VOLUME * 100}`,
      '--osd-level=0',
      '--hwdec=auto-safe',
      // SCALERS START FROM THE DEFAULT ON EVERY FILE. mpv keeps properties
      // across `loadfile`, so without this a title played after a High or
      // Sharp one inherited those filters even with Standard selected — and
      // Standard's whole meaning is "whatever mpv itself would do for this
      // video output" (see shared/media-hub/videoScaling.ts). The presets
      // that do set filters do so after the load, in loadFile.
      //
      // SUBTITLE TIMING too: a delay (or auto sync's speed) fitted to one
      // file's subtitles is wrong for the next title's, and before this the
      // next film opened with the last one's offset while the timing
      // control said 0. A wake from rest reloads the same title and puts
      // them back itself (playerBridge's hibernated).
      '--reset-on-next-file=scale,dscale,cscale,sub-delay,sub-speed',
      // WINDOWING. mpv is EMBEDDED: --wid (appended below) makes it create a
      // WS_CHILD window inside the main BrowserWindow, so the video moves,
      // minimises, clips and alt-tabs with the app for free, and no window on
      // this desk belongs to anyone but the app.
      //
      // Embedding alone is NOT enough, and shipping it bare is the mistake
      // commit 0ae7dfb reverted: mpv's child composites BEHIND Chromium's own
      // child ("Intermediate D3D Window"), so a title played with audio and a
      // correct clock and no picture at all. The missing move is raising mpv's
      // child above that sibling — mpvEmbed.ts's syncEmbeddedVideo, run every
      // time the child (re)appears (vo-configured) and on every resize. Proven
      // by OS-level screenshot against a magenta page (the Phase-0 spike),
      // never by mpv property reads: `current-vo` and `osd-width` describe
      // mpv's internal state and say nothing about pixels reaching the screen.
      //
      // Two embed-mode facts the rest of the design leans on, both measured:
      //   - `stop` still destroys the child window (--force-window=no), which
      //     is what reveals the app UI when playback ends.
      //   - mpv processes NO mouse input in --wid mode (mouse-pos never
      //     reports hover), and never holds keyboard focus — all input belongs
      //     to the app's own windows. See bindSafetyKeys.
      //
      // --focus-on=never stays as insurance against mpv ever trying to
      // activate its window on load.
      '--focus-on=never',
      // BUFFERING. mpv's demuxer keeps reading ahead while playback is paused,
      // which is what makes "pause for a moment, resume without waiting" work
      // and what rides out a stall. The default readahead is ONE SECOND, so
      // this has to be set explicitly or there is effectively no buffer at all.
      //
      // This is the second line of defence, not the first: StreamCache still
      // owns the upstream connection and already fills well ahead of the
      // playhead on disk (see its own retention window), so a network dip is
      // absorbed there. What mpv's cache adds is instant resume and immunity to
      // brief local hiccups, out of already-downloaded bytes.
      //
      // --cache-on-disk stays off deliberately: StreamCache is already writing
      // these bytes to disk, and duplicating them would double the write volume
      // for no gain.
      '--cache=yes',
      '--cache-on-disk=no',
      // RECONNECT. The local stream server now breaks the connection when a
      // region of the file cannot be served (see streamCache.ts's abandon),
      // instead of ending the body cleanly and letting the film appear to
      // finish. That is only an improvement if the player treats a broken
      // transfer as something to retry: with these, ffmpeg's HTTP layer
      // reconnects at the byte it had reached (a fresh Range request this
      // server answers from cache), backing off up to ~20s in total before
      // it reports an error. A stall the cache recovers from is then a pause,
      // and only one it cannot recover from ends playback — as an error,
      // which the overlay reports, rather than as a credits roll.
      '--stream-lavf-o=reconnect=1,reconnect_on_network_error=1,reconnect_delay_max=20',
      `--demuxer-readahead-secs=${profile.readaheadSeconds}`,
      `--cache-secs=${profile.readaheadSeconds}`,
      `--demuxer-max-bytes=${profile.maxBytes}`,
      // Keeps recent history in memory so a short seek backwards is instant
      // rather than a re-read.
      `--demuxer-max-back-bytes=${DEMUXER_BACK_BYTES}`,
      // WINDOW DRAGGING OFF. A drag gesture must never translate the embedded
      // child inside its parent — and with dragging on, mpv treats a
      // left-press on the picture as the start of one.
      '--window-dragging=no',
      '--msg-level=all=warn'
    ]
    if (wid) args.push(`--wid=${wid}`)

    const child = spawnImpl(mpvPath, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    this.child = child
    child.stderr?.on('data', (chunk: Buffer) => {
      try {
        this.onLog(chunk.toString())
      } catch {
        // Logging must never break the playback it is observing.
      }
    })
    child.once('exit', () => {
      // The socket goes with the process. Nothing else nulls it — the
      // post-connect 'error' handler in connect() deliberately swallows, and
      // there is no 'close' handler — so without this it stays truthy after a
      // crash, and every `if (!this.socket) return` guard below reads as "still
      // running" and pushes the command into a dead pipe. That does not fail:
      // it waits out COMMAND_TIMEOUT_MS first, which is long enough to visibly
      // stall a caller awaiting it (playerBridge's raiseMainWindowOverPlayer
      // waits on setOntop before raising the main window). Torn down the same
      // way quit() does it, so both paths leave the same state.
      this.stopHangCheck()
      this.socket?.destroy()
      this.socket = null
      this.child = null
      this.failAllPending(new Error('mpv exited'))
      this.forgetProcessState()
    })

    await this.connect()
    this.lastMessageAt = Date.now()
    this.hangTimer = setInterval(() => this.checkForHang(), HANG_CHECK_MS)
    this.hangTimer.unref()
  }

  private stopHangCheck(): void {
    if (this.hangTimer) clearInterval(this.hangTimer)
    this.hangTimer = null
  }

  /**
   * Kills the process if it has gone silent behind an unanswered request for
   * HANG_MS — see that constant for why and for what counts as silent. Returns
   * whether it did. `now` is a parameter for the tests' sake.
   */
  checkForHang(now = Date.now()): boolean {
    if (!this.child || this.loading) return false
    // Two things have to be true at once: a request has gone unanswered for
    // HANG_MS, and mpv has said NOTHING for HANG_MS. The second alone is a
    // paused player nobody is talking to; the first alone is a slow command
    // from a core still emitting time-pos. A message arriving after the
    // request does not clear it — a last time-pos event can slip out just
    // before the loop wedges — it only restarts the silence clock.
    if (now - this.lastMessageAt < HANG_MS) return false
    let oldestSentAt = Infinity
    let oldest = ''
    for (const entry of this.pending.values()) {
      if (entry.sentAt < oldestSentAt) {
        oldestSentAt = entry.sentAt
        oldest = entry.description
      }
    }
    // A request that already timed out still counts, as long as nothing has
    // been heard since it gave up — otherwise a hang that outlasts
    // COMMAND_TIMEOUT_MS with no further request behind it would go unseen.
    const timedOut = this.lastTimedOut
    if (timedOut && timedOut.timedOutAt > this.lastMessageAt && timedOut.sentAt < oldestSentAt) {
      oldestSentAt = timedOut.sentAt
      oldest = timedOut.description
    }
    if (now - oldestSentAt < HANG_MS) return false
    this.onLog(
      `[r3] mpv has not answered "${oldest}" for ${Math.round((now - oldestSentAt) / 1000)}s ` +
        `and has said nothing for ${Math.round((now - this.lastMessageAt) / 1000)}s ` +
        `(${this.pending.size} waiting); killing the process`
    )
    void this.kill().then(() => this.onHung())
    return true
  }

  /** mpv creates the named pipe asynchronously after spawn, so the first
   *  connect attempts legitimately fail — retry rather than treat that as an
   *  error. Bounded so a genuinely dead process surfaces instead of hanging. */
  private async connect(retries = 100, delayMs = 100): Promise<void> {
    const pipePath = this.ipcPath
    for (let attempt = 0; attempt < retries; attempt++) {
      if (!this.child) throw new Error('mpv exited before its IPC socket was ready.')
      try {
        await new Promise<void>((resolve, reject) => {
          const socket = net.connect({ path: pipePath })
          const onError = (error: Error): void => {
            socket.destroy()
            reject(error)
          }
          socket.once('error', onError)
          socket.once('connect', () => {
            socket.removeListener('error', onError)
            socket.setEncoding('utf8')
            socket.on('data', (chunk: string) => this.onData(chunk))
            // A socket error after connect means the process is going away; the
            // 'exit' handler above is what actually reports that.
            socket.on('error', () => {})
            this.socket = socket
            resolve()
          })
        })
        return
      } catch {
        await new Promise((resolve) => setTimeout(resolve, delayMs))
      }
    }
    throw new Error('Could not connect to the player process.')
  }

  private onData(chunk: string): void {
    this.lastMessageAt = Date.now()
    this.buffer += chunk
    let newline: number
    while ((newline = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, newline).trim()
      this.buffer = this.buffer.slice(newline + 1)
      if (!line) continue
      try {
        this.dispatch(JSON.parse(line) as Record<string, unknown>)
      } catch {
        // A malformed line is mpv's problem, not a reason to tear down the
        // channel — the next newline-delimited message is still parseable.
      }
    }
  }

  private dispatch(message: Record<string, unknown>): void {
    const requestId = message.request_id
    if (typeof requestId === 'number' && this.pending.has(requestId)) {
      const entry = this.pending.get(requestId)!
      this.pending.delete(requestId)
      clearTimeout(entry.timer)
      const error = message.error
      if (typeof error === 'string' && error !== 'success') {
        // mpv's error strings name the failure mode but never the call —
        // "error accessing property" is what you get for a bad value on ANY of
        // them, with no clue which. That cost a full reproduction harness to
        // pin down once already; the request is echoed back into the message so
        // the next one is readable straight from the log.
        entry.reject(new Error(`${error} (mpv: ${entry.description})`))
      } else {
        entry.resolve(message.data)
      }
      return
    }
    if (message.event === 'property-change') {
      const handler = this.observers.get(Number(message.id))
      if (handler) handler(message.data)
      return
    }
    if (typeof message.event === 'string') {
      const handlers = this.eventHandlers.get(message.event)
      if (handlers) for (const handler of [...handlers]) handler(message)
    }
  }

  private failAllPending(error: Error): void {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer)
      entry.reject(error)
    }
    this.pending.clear()
    for (const cancel of [...this.waiters]) cancel(error)
    this.waiters.clear()
  }

  command<T = unknown>(...args: Array<string | number | boolean>): Promise<T> {
    const socket = this.socket
    if (!socket) return Promise.reject(new Error('The player is not running.'))
    // e.g. `set_property start 0` — enough to identify the call in a log
    // without dumping a whole track-list into the line.
    const description = args
      .map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg)))
      .join(' ')
    return new Promise<T>((resolve, reject) => {
      const id = this.nextId++
      const sentAt = Date.now()
      const timer = setTimeout(() => {
        this.pending.delete(id)
        this.lastTimedOut = { sentAt, timedOutAt: Date.now(), description }
        reject(new Error(`Player command timed out: ${description}`))
      }, COMMAND_TIMEOUT_MS)
      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
        description,
        sentAt
      })
      socket.write(`${JSON.stringify({ command: args, request_id: id })}\n`)
    })
  }

  get<T = unknown>(property: string): Promise<T> {
    return this.command<T>('get_property', property)
  }

  set(property: string, value: string | number | boolean): Promise<unknown> {
    return this.command('set_property', property, value)
  }

  on(event: string, handler: (msg: Record<string, unknown>) => void): () => void {
    if (!this.eventHandlers.has(event)) this.eventHandlers.set(event, [])
    this.eventHandlers.get(event)!.push(handler)
    return () => {
      const list = this.eventHandlers.get(event)
      if (!list) return
      const index = list.indexOf(handler)
      if (index >= 0) list.splice(index, 1)
    }
  }

  /** Resolves on the next `event`, or rejects on the timeout — or at once
   *  when the process goes away (see failAllPending), so a loadFile waiting
   *  on file-loaded fails with the crash rather than a minute after it. */
  once(event: string, timeoutMs = COMMAND_TIMEOUT_MS): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const done = (): void => {
        clearTimeout(timer)
        off()
        this.waiters.delete(cancel)
      }
      const timer = setTimeout(() => {
        done()
        reject(new Error(`Timed out waiting for player event: ${event}`))
      }, timeoutMs)
      const off = this.on(event, (msg) => {
        done()
        resolve(msg)
      })
      const cancel = (error: Error): void => {
        done()
        reject(error)
      }
      this.waiters.add(cancel)
    })
  }

  async observe(property: string, handler: (value: unknown) => void): Promise<number> {
    const id = this.nextId++
    this.observers.set(id, handler)
    await this.command('observe_property', id, property)
    return id
  }

  /**
   * Loads a title. `startSeconds` is applied as mpv's `start` option rather
   * than a seek after load, so playback begins at the resume position instead
   * of visibly jumping there.
   */
  async loadFile(
    url: string,
    { startSeconds, audioLanguage, subtitleLanguage, videoScaling, proceed }: LoadFileOptions = {}
  ): Promise<void> {
    // Defense in depth immediately before the load — see assertPlayableUrl.
    assertPlayableUrl(url)
    if (audioLanguage) await this.set('alang', audioLanguage)
    if (subtitleLanguage) await this.set('slang', subtitleLanguage)
    // `start` MUST be written as a string, and only when there is somewhere to
    // start from.
    //
    // It is one of mpv's *time*-typed options, and over JSON IPC those accept a
    // string ("0", "90", "00:01:30") and reject a number outright with
    // MPV_ERROR_PROPERTY_ERROR — whose message is the distinctly unhelpful
    // "error accessing property", naming neither the property nor the reason.
    // Writing it as a number failed every single loadFile, so no title played at
    // all. (mpv agrees it is a string: `get_property start` returns "120", not
    // 120.) Skipping the write entirely at 0 also avoids setting an option that
    // says nothing — the default is already "play from the beginning".
    //
    // It is a player-wide option, not a per-file one, so it is cleared again
    // once this load is over (see the finally below): left set, it carried
    // into the next title, which opened at wherever a reload had last
    // restarted one (the error retry, a hang recovery, a wake from rest).
    // Measured: start=120, then a load with no write, opened at 120 too.
    // (loadfile's per-file options would avoid the global entirely, but need
    // mpv 0.38+, and the Android build's libmpv is not this binary.)
    const startsPartway = Number.isFinite(startSeconds) && (startSeconds as number) > 0
    if (startsPartway) await this.set('start', String(startSeconds))
    if (proceed && !proceed()) {
      if (startsPartway) await this.set('start', 'none').catch(() => {})
      return
    }
    const loaded = this.once('file-loaded', 60000)
    // If `loadfile` itself is refused, `loaded` is never awaited below and
    // rejects on its own later; this keeps that from being an unhandled
    // rejection. The awaiting path below still sees the real outcome.
    loaded.catch(() => {})
    // The hang check stands down for the open: mpv blocks on the network
    // here by design (see HANG_MS), and the 60s above is the limit for it.
    this.loading = true
    try {
      await this.command('loadfile', url, 'replace')
      await loaded
    } finally {
      this.loading = false
      // "none" is mpv's own "from the beginning". The open has already read it.
      if (startsPartway) await this.set('start', 'none').catch(() => {})
    }
    // AFTER the load, not before: --reset-on-next-file (see the launch
    // arguments) puts the scalers back to mpv's defaults as each file
    // opens, which is what lets Standard mean "the default" at all — so a
    // preset written ahead of the load would be wiped by the load itself.
    // Standard sets nothing; High and Sharp set their filters here.
    if (videoScaling) {
      for (const [property, value] of Object.entries(scalerPropertiesFor(videoScaling))) {
        await this.set(property, value).catch(() => {})
      }
    }
  }

  /**
   * Binds a keyboard backstop, kept from the floating-window era at zero cost.
   *
   * Measured in embed mode (the Phase-0 spike): mpv's --wid child processes NO
   * mouse input at all — mouse-pos never even reports hover — and it never
   * holds keyboard focus, so in practice none of these bindings can fire. All
   * real input belongs to the app's own windows now: the overlay owns
   * pointer input and the player keys, and the main window's own
   * before-input-event F11 handler (src/main/index.ts) covers fullscreen even
   * with the overlay gone, because focus can no longer leave the app's windows
   * for mpv's.
   *
   * Left bound anyway: if some mpv build ever does take an event in embed
   * mode, each binding emits a script-message that arrives back as a
   * `client-message` for playerBridge to act on — the same code path the
   * overlay reaches — which fails safe in exactly the direction we want.
   */
  async bindSafetyKeys(): Promise<void> {
    for (const [key, message] of [
      ['ESC', 'r3-stop'],
      ['SPACE', 'r3-toggle-pause'],
      ['MBTN_LEFT', 'r3-toggle-pause'],
      ['MBTN_LEFT_DBL', 'r3-toggle-fullscreen'],
      ['F11', 'r3-toggle-fullscreen'],
      ['LEFT', 'r3-seek-back'],
      ['RIGHT', 'r3-seek-forward'],
      ['UP', 'r3-volume-up'],
      ['DOWN', 'r3-volume-down']
    ]) {
      await this.command('keybind', key, `script-message ${message}`).catch(() => {})
    }
  }

  /**
   * Gives back most of the demuxer's memory while a title sits paused, and
   * keeps the frame on screen exactly where it was. See playerRest.ts.
   *
   * Measured on a 22 Mbps 1080p file paused with the 3-second preset's
   * limits: 535 MB private before, 272 MB after, and the full readahead back
   * within two seconds of playing again. Each step is load-bearing:
   *   - Lowering the limits alone frees NOTHING. mpv only applies them when
   *     it next prunes, and it never discards bytes it has already read
   *     ahead of the playhead.
   *   - `drop-buffers` does discard them, but restarts the demuxer from
   *     wherever its READER had got to, a whole readahead past the frame
   *     being shown (seen: paused at 208 s, picture jumped to 270 s).
   *   - So the exact seek back to the saved position is what keeps the
   *     picture, and the place, unchanged.
   * The pause is untouched throughout.
   *
   * `isCurrent` turns false when the title is stopped or replaced while
   * this runs. It is asked before each step that acts on the file: a seek
   * to the OLD title's position landing on the new one would be the worst
   * of them. A trim abandoned part-way puts the limits back, since nothing
   * else will.
   */
  async trimBuffers(isCurrent: () => boolean = () => true): Promise<void> {
    if (!this.socket) return
    const position = await this.get<number>('time-pos').catch(() => undefined)
    if (!isCurrent()) return
    await this.set('demuxer-readahead-secs', 5)
    await this.set('cache-secs', 5)
    await this.set('demuxer-max-bytes', '32MiB')
    await this.set('demuxer-max-back-bytes', '0')
    if (!isCurrent()) {
      await this.restoreBuffers()
      return
    }
    await this.command('drop-buffers')
    if (typeof position === 'number' && Number.isFinite(position) && isCurrent()) {
      await this.command('seek', position, 'absolute+exact')
    }
    // Replaced during those last two: the new title must not inherit the
    // lowered limits, and its session never saw this trim to undo it.
    if (!isCurrent()) await this.restoreBuffers()
  }

  /** Puts back the limits trimBuffers lowered. The demuxer refills on its own
   *  once playback moves again. */
  async restoreBuffers(): Promise<void> {
    if (!this.socket) return
    await this.set('demuxer-readahead-secs', this.profile.readaheadSeconds)
    await this.set('cache-secs', this.profile.readaheadSeconds)
    await this.set('demuxer-max-bytes', this.profile.maxBytes)
    await this.set('demuxer-max-back-bytes', DEMUXER_BACK_BYTES)
  }

  /** Unloads the current file, which is also what destroys mpv's embedded
   *  child window and reveals the app UI again (verified in the spike:
   *  --force-window=no behaves the same under --wid). */
  async stopFile(): Promise<void> {
    if (!this.socket) return
    await this.command('stop').catch(() => {})
  }

  async quit(): Promise<void> {
    try {
      if (this.socket) await this.command('quit').catch(() => {})
    } finally {
      await this.kill()
    }
  }

  /** Ends the process without asking it to — the way out when it is not
   *  answering (checkForHang), and quit()'s backstop after it has asked. */
  async kill(): Promise<void> {
    this.stopHangCheck()
    this.socket?.destroy()
    this.socket = null
    const child = this.child
    if (child && !child.killed) {
      const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
      child.kill()
      await Promise.race([exited, new Promise<void>((resolve) => setTimeout(resolve, 3000))])
    }
    this.child = null
    this.failAllPending(new Error('The player was shut down.'))
    this.forgetProcessState()
  }

  /** Observers and event handlers belong to a PROCESS: the bridge attaches
   *  them once per spawn (observe_property has to be re-sent to a new mpv
   *  anyway), so a respawn after a crash or a hang-kill must start from
   *  none — or every end-file and client-message handler runs twice, and the
   *  duplicate end-file sees `retried` already set and declares the one
   *  permitted reload a failure. */
  private forgetProcessState(): void {
    this.observers.clear()
    this.eventHandlers.clear()
    this.lastTimedOut = null
    this.lastMessageAt = 0
  }
}

export interface LoadFileOptions {
  startSeconds?: number
  audioLanguage?: string
  subtitleLanguage?: string
  /** GPU scaling quality. Applied per load rather than at launch so changing
   *  the setting takes effect on the next title instead of needing a restart —
   *  mpv's scaler properties are all runtime-settable. */
  videoScaling?: VideoScalingPreset
  /** Asked once more right before `loadfile` is sent, in the same turn as
   *  the send. False abandons the open without touching the player: a
   *  reopen (playerBridge's wake from rest) whose title was stopped or
   *  replaced during the writes above must not load it again. */
  proceed?: () => boolean
}

/**
 * Scrub-bar preview frames, via a throwaway second mpv process.
 *
 * Deliberately NOT the playing instance: mpv's screenshot commands capture the
 * frame currently on screen, so using it would mean seeking the film the person
 * is watching to wherever their cursor happens to be hovering.
 *
 * Replaces the ffmpeg `captureFrame` this used to call, and returns the same
 * `data:image/jpeg;base64,...` contract so the renderer's cache and clamping
 * are untouched. Reading it out of a temp file rather than a pipe is not a
 * preference: mpv's encode mode writes to a real path, and it needs a real
 * extension to pick the muxer.
 *
 * `--ovcopts=strict=-1` is required, not decorative. Without it MJPEG refuses
 * limited-range YUV outright ("Non full-range YUV is non-standard") and mpv
 * exits having written nothing at all — which looks exactly like a missing
 * frame rather than a rejected one.
 *
 * Reads from StreamCache's local server, like every other consumer, so a
 * preview never costs a second connection to the remote link.
 */
export async function captureThumbnail(
  mpvExecutable: string,
  url: string,
  seconds: number,
  { timeout = 10000, spawnImpl = spawn }: { timeout?: number; spawnImpl?: typeof spawn } = {}
): Promise<string | null> {
  if (!mpvExecutable || !Number.isFinite(seconds) || seconds < 0) return null
  try {
    assertPlayableUrl(url)
  } catch {
    return null
  }

  const target = path.join(
    os.tmpdir(),
    `r3-thumb-${process.pid}-${crypto.randomBytes(6).toString('hex')}.jpg`
  )
  try {
    const exitCode = await new Promise<number>((resolve) => {
      const child = spawnImpl(
        mpvExecutable,
        [
          '--no-config',
          '--load-scripts=no',
          '--ytdl=no',
          '--access-references=no',
          '--really-quiet',
          '--no-audio',
          '--frames=1',
          `--start=${Math.floor(seconds)}`,
          '--vf=scale=160:-2',
          '--ovcopts=strict=-1',
          `--o=${target}`,
          url
        ],
        { windowsHide: true, stdio: 'ignore' }
      )
      const timer = setTimeout(() => {
        child.kill()
        resolve(-1)
      }, timeout)
      child.once('error', () => {
        clearTimeout(timer)
        resolve(-1)
      })
      child.once('exit', (code) => {
        clearTimeout(timer)
        resolve(code ?? -1)
      })
    })
    if (exitCode === -1) return null
    const bytes = await fsp.readFile(target)
    if (!bytes.length) return null
    return `data:image/jpeg;base64,${bytes.toString('base64')}`
  } catch {
    return null
  } finally {
    await fsp.rm(target, { force: true }).catch(() => {})
  }
}

/** Sample rate of captureAudioWindow's output. Speech detection needs
 *  nothing above 8 kHz. */
export const AUDIO_WINDOW_SAMPLE_RATE = 16000

/**
 * A stretch of one audio track as mono 16-bit PCM, via a throwaway second
 * mpv — the same reasoning as captureThumbnail: the playing instance is
 * never seeked or touched. Used by subtitle auto sync (subtitleSync.ts).
 *
 * Encode mode (`--o`) decodes as fast as the bytes arrive rather than in
 * real time: three minutes of a 4K film's audio from the local cache came
 * back in well under a second when measured, since only the audio is
 * decoded.
 *
 * `centreOnly` keeps just the front-centre channel of a 5.1/7.1 track,
 * which is where films put the dialogue; the score and effects mostly sit
 * in the other five. It is a fixed filter string, never built from input.
 *
 * Returns whatever was decoded, possibly short of `length` (a `?cached=1`
 * URL stops at the first byte not on disk), or null on a failure.
 */
export async function captureAudioWindow(
  mpvExecutable: string,
  url: string,
  {
    start,
    length,
    audioTrackId,
    centreOnly,
    timeout = 30000,
    spawnImpl = spawn
  }: {
    start: number
    length: number
    audioTrackId: number
    centreOnly: boolean
    timeout?: number
    spawnImpl?: typeof spawn
  }
): Promise<Int16Array | null> {
  if (!mpvExecutable || !Number.isFinite(start) || start < 0) return null
  if (!Number.isFinite(length) || length <= 0) return null
  if (!Number.isInteger(audioTrackId) || audioTrackId < 1) return null
  try {
    assertPlayableUrl(url)
  } catch {
    return null
  }
  const target = path.join(
    os.tmpdir(),
    `r3-audio-${process.pid}-${crypto.randomBytes(6).toString('hex')}.raw`
  )
  try {
    await new Promise<void>((resolve) => {
      const child = spawnImpl(
        mpvExecutable,
        [
          '--no-config',
          '--load-scripts=no',
          '--ytdl=no',
          '--really-quiet',
          '--no-video',
          '--no-sub',
          `--aid=${audioTrackId}`,
          `--start=${start.toFixed(2)}`,
          `--length=${length.toFixed(2)}`,
          ...(centreOnly ? ['--af=lavfi=[pan=mono|c0=FC]'] : []),
          '--audio-channels=mono',
          `--audio-samplerate=${AUDIO_WINDOW_SAMPLE_RATE}`,
          '--audio-format=s16',
          '--of=s16le',
          '--oac=pcm_s16le',
          `--o=${target}`,
          url
        ],
        { windowsHide: true, stdio: 'ignore' }
      )
      // A timeout keeps what was written so far: a slow read is still
      // worth lining up against, the caller decides if it is enough.
      const timer = setTimeout(() => {
        child.kill()
        resolve()
      }, timeout)
      const done = (): void => {
        clearTimeout(timer)
        resolve()
      }
      child.once('error', done)
      child.once('exit', done)
    })
    const bytes = await fsp.readFile(target).catch(() => null)
    if (!bytes || bytes.length < 2) return null
    // Copied out rather than viewed: a Buffer's byteOffset need not be even.
    const samples = new Int16Array(Math.floor(bytes.length / 2))
    for (let i = 0; i < samples.length; i++) samples[i] = bytes.readInt16LE(i * 2)
    return samples
  } catch {
    return null
  } finally {
    await fsp.rm(target, { force: true }).catch(() => {})
  }
}

export const mpvPath = findMpv()
