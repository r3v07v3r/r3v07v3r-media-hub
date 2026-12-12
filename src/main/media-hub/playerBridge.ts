// Owns the single mpv instance and everything that crosses between it, the
// player-overlay window, and the main window.
//
// The session shape here is deliberately the same one playbackSession.ts
// already had: one global player, not one per component. That is not an
// accident of porting — the renderer's player UI unmounts and remounts per
// title (GlobalOverlays keys it on the media id), and an mpv handle tied to
// that lifecycle would be destroyed and rebuilt on every title change. It also
// reproduces a bug the old code hit and documented: tearing the backend session
// down from a component unmount broke the *next* title in a watch party.

import { BrowserWindow, app } from 'electron'
import type { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  MAX_PLAYER_VOLUME,
  NIGHT_MODE_AUDIO_FILTER,
  PLAYER_VOLUME_STEP,
  screenshotFilename,
  type PlayerCommand,
  type PlayerCommandResult,
  type PlayerInputEvent,
  type PlayerSessionSnapshot,
  type PlayerStatePatch,
  type PlayerUiEvent,
  type PlayerVideoFacts,
  type SubtitleLineChoice,
  type SubtitleSyncOutcome,
  type SubtitleSyncProblem
} from '../../shared/media-hub/player'
import { MEDIA_HUB_CHANNELS } from '../../shared/media-hub/ipc-channels'
import {
  DEFAULT_VIDEO_FIT,
  mpvPropertiesForFit,
  normalizeVideoFit,
  type VideoFitMode
} from '../../shared/media-hub/videoFit'
import {
  DEFAULT_VIDEO_PICTURE,
  VIDEO_PICTURE_CONTROLS,
  VIDEO_PICTURE_MAX,
  VIDEO_PICTURE_MIN,
  isVideoPictureControl,
  type VideoPictureControl,
  type VideoPictureSettings
} from '../../shared/media-hub/videoPicture'
import {
  DEFAULT_SUBTITLE_STYLE,
  normalizeSubtitleStyle,
  effectiveSubtitlePosition,
  subtitleStyleProperties,
  type SubtitleStyle
} from '../../shared/media-hub/subtitleStyle'
import { getDatabase } from './dbState'
import { languageMatches } from '../../shared/media-hub/language'
import type { MediaTracks } from '../../shared/media-hub/types'
import {
  normalizeVideoScaling,
  scalerPropertiesFor,
  type VideoScalingPreset
} from '../../shared/media-hub/videoScaling'
import { anime4kStartsActive } from '../../shared/media-hub/anime4k'
import { anime4kShaderPaths } from './anime4kInstall'
import { anime4kSettings } from './preferences'
import { handle } from './ipcGuard'
import { hostSpawn } from './hostPlayer'
import { platformCapabilities } from './platform'
import { logError } from './logger'
import { reportProblem } from './feedback/reporter'
import { readSettings, writeSettings } from './settingsStore'
import {
  AUDIO_WINDOW_SAMPLE_RATE,
  MpvPlayer,
  captureAudioWindow,
  mpvPath,
  mpvTrackIdForOrdinal,
  ordinalForMpvTrackId,
  tracksFromMpvTrackList,
  type LoadFileOptions,
  type MpvTrackListEntry
} from './mpv'
import {
  closePlayerOverlay,
  focusPlayerOverlay,
  hidePlayerOverlayForMainUi,
  isOverlayInputReady,
  openPlayerOverlay,
  revealPlayerOverlay,
  sendToPlayerOverlay,
  setOverlayInputReady,
  showPlayerOverlayAfterMainUi
} from './playerWindow'
import {
  attachEmbedTarget,
  detachEmbedTarget,
  embedTargetMatches,
  setEmbeddedPlayerPid,
  setEmbeddedVideoHidden,
  syncEmbeddedVideo
} from './mpvEmbed'
import { getActiveWindow, sendToRenderer } from './rendererBridge'
import { createPlayerRest } from './playerRest'
import { isOwnCacheUrl } from './streamCache'
import {
  alignSubtitles,
  cuesNear,
  isTrustworthyAlignment,
  parseSubtitleCues,
  speechLevels,
  type SubtitleCue
} from './subtitleSync'
import {
  mainWindowFullscreenTarget,
  setMainWindowFullscreen,
  toggleMainWindowFullscreen
} from './windowFullscreen'

const player = new MpvPlayer()
let sessionSnapshot: PlayerSessionSnapshot | null = null
// The live playhead, straight from the time-pos observer. Kept here (not
// asked of the overlay) so main-process callers — the watch party seeding
// its nowPlaying from a film already in progress — can name the real
// position instead of 0. Reset with the session it describes.
let lastTimePos = 0
// The title's length, from the duration observer, for the one write main
// makes to the bookmark table itself — see flushPlaybackPosition.
let lastDuration = 0
// What mpv reports about the picture — codec, size, frame rate, decoder —
// kept whole because state patches merge shallowly and this is pushed as
// one object. See PlayerVideoFacts.
let videoFacts: PlayerVideoFacts = {}

// What the current title was loaded with, so an mpv error can be answered
// with one reload at the playhead before it closes the player — and so a
// killed process (see recoverFromHang) can be respawned with the same launch
// options and the title reloaded where it was.
let lastLoad: {
  url: string
  options: Omit<StartPlayerSessionOptions, 'startSeconds'>
  retried: boolean
} | null = null
// The title a hang recovery has already been spent on. One per title: a
// second hang on the same URL ends playback with an error instead of killing
// and reloading forever.
let hangRecoveredUrl = ''

/** The subset of a session's options that `loadfile` itself takes. */
function loadOptionsOf(options: Omit<StartPlayerSessionOptions, 'startSeconds'>): LoadFileOptions {
  return {
    audioLanguage: options.audioLanguage,
    subtitleLanguage: options.subtitleLanguage,
    videoScaling: options.videoScaling
  }
}

/**
 * What happens after checkForHang (mpv.ts) has killed a player that stopped
 * answering. The kill alone has already done the urgent part — a dead process
 * has no window, so the app's UI is back from under the frozen picture. This
 * decides what to do about the film.
 *
 * With a title still wanted: respawn and reload it at the playhead, once. That
 * is the same move the end-file handler makes for a stream error, and the
 * person sees a hiccup of a few seconds rather than a dead player. The second
 * hang on the same title is reported as an error instead, which closes the
 * player the ordinary way — whatever is wrong with that title or that region
 * of it is not going to be fixed by a third attempt.
 *
 * With no title wanted (lastLoad cleared by stopPlayerSession, whose `stop`
 * was itself the request that went unanswered) there is nothing to reload:
 * the kill has finished the stop.
 */
async function recoverFromHang(): Promise<void> {
  detachEmbedTarget()
  const load = lastLoad
  const snapshot = sessionSnapshot
  // A tester's freeze is the report most worth having, log and all: the
  // `Player command timed out` lines just before it say what mpv was doing.
  reportProblem({
    kind: 'error',
    title: 'The player stopped answering and was restarted',
    fingerprint: 'error:mpv-hang',
    context: {
      playing: Boolean(load),
      secondHangOnTitle: Boolean(load && hangRecoveredUrl === load.url),
      positionSeconds: Math.round(lastTimePos)
    },
    withLog: true
  })
  if (!load) {
    logError(
      'media-hub:player',
      new Error('mpv stopped answering and was killed; nothing was playing')
    )
    return
  }
  const position = lastTimePos
  if (hangRecoveredUrl === load.url) {
    logError(
      'media-hub:player',
      new Error(`mpv stopped answering again at ${position.toFixed(1)}s; giving up on this title`)
    )
    queuePatch({ error: 'The player stopped responding' }, true)
    return
  }
  hangRecoveredUrl = load.url
  logError(
    'media-hub:player',
    new Error(
      `mpv stopped answering and was killed; reloading the title at ${position.toFixed(1)}s`
    )
  )
  try {
    await startPlayerSession(load.url, {
      ...load.options,
      startSeconds: position,
      // A copy still being checked behind the loading screen stays there.
      held: heldLoad
    })
    // startPlayerSession clears the overlay's idea of which title is playing
    // (see its hand-over note) and leaves naming the next one to its caller.
    // Here the next one is the same one.
    if (snapshot?.media) pushSessionSnapshot(snapshot)
  } catch (error) {
    logError('media-hub:player', error)
    queuePatch({ error: 'The player stopped responding' }, true)
  }
}

// ---------------------------------------------------------------------------
// Low-memory rest
// ---------------------------------------------------------------------------
//
// A paused title behind a minimised window gives its memory back in two
// stages; playerRest.ts has the rules and the measurements. This side does
// the work on mpv and decides who may rest.

/** mpv's aid/sid: a track id, or "no" / false for none. */
type MpvTrackId = string | number | boolean

/** What a hibernated title needs to come back exactly as it was left. */
let hibernated: {
  url: string
  options: Omit<StartPlayerSessionOptions, 'startSeconds'>
  position: number
  aid: MpvTrackId | undefined
  sid: MpvTrackId | undefined
  /** Subtitle files added during playback (a fetched .srt), in the order
   *  they were added, so they land on the same track ids again. */
  externalSubtitles: string[]
  /** Subtitle timing: mpv resets both on every load (see mpv.ts's
   *  --reset-on-next-file), and the reload on wake is a load. */
  subtitleDelay: number | undefined
  subtitleSpeed: number | undefined
} | null = null

/** The still shown while hibernated, for an overlay created afterwards. */
let restingFrame: string | null = null

/** Set by watchParty: a party in progress keeps the player live, since the
 *  others are waiting on this one's clock. */
let restBlocked: () => boolean = () => false

export function setPlayerRestBlocker(blocked: () => boolean): void {
  restBlocked = blocked
}

const rest = createPlayerRest({
  canRest: () =>
    Boolean(lastLoad) &&
    player.running &&
    !heldLoad &&
    !platformCapabilities().hostPlayer &&
    !restBlocked(),
  trim: (isCurrent) => player.trimBuffers(isCurrent),
  untrim: () => player.restoreBuffers(),
  hibernate: hibernatePlayer,
  wake: wakePlayer,
  log: (message) => logError('media-hub:player:rest', message)
})

/** Drops any rest without waking it: the title it was keeping is gone or
 *  replaced. Trimmed limits (which a hibernate keeps) would otherwise carry
 *  into the next title, so they are put back here too. */
function endRest(): void {
  const wasResting = rest.stage !== 'awake'
  rest.reset()
  hibernated = null
  if (restingFrame) {
    restingFrame = null
    queuePatch({ restingFrame: null }, true)
  }
  if (wasResting) void player.restoreBuffers().catch(() => {})
}

/**
 * Saves the frame on screen as a data URL for the overlay to show in the
 * video's place. Best-effort: a hibernate without a still is only a dark
 * moment on restore, not a reason to keep the memory.
 */
async function captureRestingFrame(): Promise<string | null> {
  const file = path.join(os.tmpdir(), `r3-media-hub-rest-${process.pid}.jpg`)
  try {
    // `subtitles`, like the screenshot button: the still should be what was
    // on screen, line of dialogue included.
    await player.command('screenshot-to-file', file, 'subtitles')
    return `data:image/jpeg;base64,${fs.readFileSync(file).toString('base64')}`
  } catch {
    return null
  } finally {
    fs.rm(file, { force: true }, () => {})
  }
}

/**
 * `isCurrent` turns false when the title is stopped or replaced while this
 * runs (see playerRest's reset). The reads and the screenshot below take a
 * moment, so it is asked again right before anything is changed: without
 * that, a hibernate that started on the outgoing title would unload the one
 * that replaced it.
 */
async function hibernatePlayer(isCurrent: () => boolean): Promise<void> {
  const load = lastLoad
  if (!load) return
  const [aid, sid, trackList, subtitleDelay, subtitleSpeed] = await Promise.all([
    player.get<MpvTrackId>('aid').catch(() => undefined),
    player.get<MpvTrackId>('sid').catch(() => undefined),
    player.get<unknown[]>('track-list').catch(() => []),
    player.get<number>('sub-delay').catch(() => undefined),
    player.get<number>('sub-speed').catch(() => undefined)
  ])
  const externalSubtitles = (Array.isArray(trackList) ? trackList : [])
    .map((track) => track as { type?: unknown; external?: unknown; 'external-filename'?: unknown })
    .filter((track) => track.type === 'sub' && track.external === true)
    .map((track) => String(track['external-filename'] ?? ''))
    .filter(Boolean)
  const frame = await captureRestingFrame()
  // Checked and acted on in the same turn: endRest runs synchronously at the
  // start of every stop and every new title, so nothing can slip between.
  if (!isCurrent()) return
  restingFrame = frame
  hibernated = {
    url: load.url,
    options: load.options,
    position: lastTimePos,
    aid,
    sid,
    externalSubtitles,
    subtitleDelay,
    subtitleSpeed
  }
  queuePatch({ restingFrame }, true)
  // `stop` frees the demuxer and the decoder and destroys the video child;
  // the process, its embedding and its observers all stay. Its end-file
  // carries reason "stop", which the error handler ignores.
  await player.stopFile()
}

/** `isCurrent` as for hibernatePlayer: false once the title is stopped or
 *  replaced, asked before each change below, since none of them may land on
 *  whatever comes next. */
async function wakePlayer(isCurrent: () => boolean): Promise<void> {
  const saved = hibernated
  hibernated = null
  if (!saved) return
  const clearFrame = (): void => {
    restingFrame = null
    queuePatch({ restingFrame: null }, true)
  }
  // Something else took the player over while it slept.
  if (lastLoad?.url !== saved.url) {
    clearFrame()
    return
  }
  try {
    // A hibernate usually follows a trim, whose low limits are player-wide
    // and would otherwise hold the reopened title to a 5-second buffer.
    await player.restoreBuffers()
    // Opens paused: `pause` is a player-wide property, still true from the
    // pause that started the rest. A play pressed while this loads lands on
    // it, and the title starts as soon as it opens.
    const firstFrame = player.once('playback-restart', 15000)
    firstFrame.catch(() => {})
    await player.loadFile(saved.url, {
      ...loadOptionsOf(saved.options),
      startSeconds: saved.position,
      proceed: isCurrent
    })
    // Stopped or replaced while opening: the tracks below were the old
    // title's, and a stop needs no picture to wait for.
    if (!isCurrent()) return
    for (const file of saved.externalSubtitles) {
      await player.command('sub-add', file, 'auto').catch(() => {})
    }
    if (saved.aid !== undefined) await player.set('aid', saved.aid).catch(() => {})
    if (saved.sid !== undefined) await player.set('sid', saved.sid).catch(() => {})
    if (typeof saved.subtitleSpeed === 'number') {
      await player.set('sub-speed', saved.subtitleSpeed).catch(() => {})
    }
    if (typeof saved.subtitleDelay === 'number') {
      await player.set('sub-delay', saved.subtitleDelay).catch(() => {})
    }
    // The still stays up until the real picture is under it.
    await firstFrame.catch(() => {})
  } catch (error) {
    logError('media-hub:player', error)
    if (isCurrent()) queuePatch({ error: 'The title could not be reopened' }, true)
  } finally {
    clearFrame()
  }
}

/** A dropped-frame burst is logged once it has grown by this many frames... */
const FRAME_DROP_REPORT_MIN = 10
/** ...and at most this often, so a struggling machine does not flood the log. */
const FRAME_DROP_REPORT_GAP_MS = 15_000

/**
 * Writes the live playhead to the resume bookmark, from THIS process.
 *
 * Every other bookmark write comes from the overlay's usePlayerTracking —
 * on a timer every 20s, on pause, on close, on unmount. None of those runs
 * when the app quits: before-quit tears the windows down without giving a
 * renderer a turn, so up to 20 seconds of a film watched right up to
 * closing the app were lost, and it reopened that much earlier. Main has
 * the same two facts the overlay saves — the session's media and the
 * playhead it observes — so it saves them itself on the way out. The
 * database applies its own rules (under 20s is not stored, past 90% clears
 * the bookmark), which is why this passes the raw figures through.
 */
export function flushPlaybackPosition(): void {
  const media = sessionSnapshot?.media
  if (!media || !(lastTimePos > 0)) return
  try {
    getDatabase().savePlaybackPosition(
      media.id,
      { season: media.seasonNumber, episode: media.episodeNumber },
      lastTimePos,
      lastDuration > 0 ? lastDuration : undefined
    )
  } catch (error) {
    logError('media-hub:player:flush-position', error)
  }
}

/**
 * What this app is playing RIGHT NOW, for a watch party being created
 * around it: the session's media identity plus the live playhead. Null
 * when nothing is playing. See watchParty's host handler — a party started
 * mid-film must be born already knowing its film, or every joiner lands in
 * the chat with no picture.
 */
export function currentPlaybackForParty(): {
  media: NonNullable<PlayerSessionSnapshot['media']>
  positionSeconds: number
} | null {
  const media = sessionSnapshot?.media
  if (!media) return null
  return { media, positionSeconds: Math.max(0, lastTimePos) }
}

/**
 * Pushes one subtitle look at mpv.
 *
 * Best-effort per property rather than all-or-nothing: an mpv build that does
 * not know one of these must not cost the other three. Nothing here can fail
 * in a way worth reporting — the worst case is a subtitle that looks the way
 * it did before.
 */
async function applySubtitleStyle(style: SubtitleStyle): Promise<void> {
  const properties = {
    ...subtitleStyleProperties(style),
    // Lifted clear of the open bottom bar, when there is one; the stored
    // position itself is untouched.
    'sub-pos': effectiveSubtitlePosition(style.position, subtitleClearance)
  }
  for (const [property, value] of Object.entries(properties)) {
    await player.set(property, value).catch(() => {})
  }
}

/** The overlay's bottom bar top edge as a percentage of the window height
 *  while the bar is open, else null. Session state, never stored: the bar
 *  is hidden again at the next launch. */
let subtitleClearance: number | null = null

/** The stored look, or the untouched default. Read on every session start,
 *  because mpv resets these along with everything else on `loadfile`. */
export function storedSubtitleStyle(): SubtitleStyle {
  const stored = readSettings().subtitleStyle
  return stored ? normalizeSubtitleStyle(stored) : DEFAULT_SUBTITLE_STYLE
}

/** Puts the stored look back on a freshly loaded file. */
export async function applyStoredSubtitleStyle(): Promise<void> {
  await applySubtitleStyle(storedSubtitleStyle())
}

export function nightModeEnabled(): boolean {
  return readSettings().nightModeEnabled === true
}

/**
 * Applies (or clears) the loudness filter.
 *
 * An empty chain is how mpv is told to have no filters, not a missing call —
 * setting `af` to '' is what removes a previously applied one, and skipping
 * the call would leave the last title's filter in place.
 *
 * Re-applied per session for the same reason the subtitle look is: nothing
 * here should be a setting that quietly stops applying after the first
 * episode.
 */
export async function applyStoredNightMode(): Promise<void> {
  await player.set('af', nightModeEnabled() ? NIGHT_MODE_AUDIO_FILTER : '').catch(() => {})
}

// The fit mode is held here rather than in the overlay because the overlay is
// rebuilt per playback session and mpv is not: a mode chosen on one title has
// to still be the mode — and still be the one the button shows — on the next.
let fitMode: VideoFitMode = DEFAULT_VIDEO_FIT

// Like fit mode, picture adjustments live alongside the long-lived MPV
// process rather than in the overlay React tree. That makes the values survive
// an overlay remount or a new title, and lets a restarted MPV be brought back
// to the controls the overlay is showing.
let pictureSettings: VideoPictureSettings = { ...DEFAULT_VIDEO_PICTURE }

/** Writes the mode to mpv and tells the overlay what it now is. Both
 *  properties are always written, never just the one that changed, so mpv
 *  cannot end up in a state no mode describes. */
async function applyFitMode(mode: VideoFitMode): Promise<void> {
  const { keepaspect, panscan } = mpvPropertiesForFit(mode)
  await player.set('keepaspect', keepaspect)
  await player.set('panscan', panscan)
  fitMode = mode
  queuePatch({ fitMode: mode }, true)
}

function picturePatch(settings: VideoPictureSettings): Pick<PlayerStatePatch, VideoPictureControl> {
  return { ...settings }
}

async function applyPictureControl(control: VideoPictureControl, value: number): Promise<void> {
  const next = Math.round(clamp(value, VIDEO_PICTURE_MIN, VIDEO_PICTURE_MAX))
  await player.set(control, next)
  pictureSettings = { ...pictureSettings, [control]: next }
  queuePatch(picturePatch(pictureSettings), true)
}

/** Writes all four values together. A fresh MPV process starts at defaults, so
 * the remembered controls are reapplied after every title load. */
async function applyPictureSettings(): Promise<void> {
  for (const { control } of VIDEO_PICTURE_CONTROLS) {
    await player.set(control, pictureSettings[control])
  }
  queuePatch(picturePatch(pictureSettings), true)
}

async function resetPictureSettings(): Promise<void> {
  const reset = { ...DEFAULT_VIDEO_PICTURE }
  for (const { control } of VIDEO_PICTURE_CONTROLS) {
    await player.set(control, reset[control])
  }
  pictureSettings = reset
  queuePatch(picturePatch(pictureSettings), true)
}

/**
 * Applies a scaler preset to the frame on screen and stores it.
 *
 * Stored as well as applied, unlike fit mode: the same preset has a row in
 * Settings, and a player that showed "Sharp" while Settings said "Standard"
 * would be two controls disagreeing about one value. loadFile() still reads
 * the stored preset per title, so this also decides how the next one opens.
 */
async function applyVideoScaling(preset: VideoScalingPreset): Promise<void> {
  // Standard names no properties (see scalerPropertiesFor), which is right
  // for the next title — --reset-on-next-file puts the defaults back — but
  // the frame on screen still has the last preset's filters. Asking mpv for
  // each option's own default, rather than writing a name that may not be
  // the default for the video output in use, is what "Standard" means.
  const wanted = scalerPropertiesFor(preset)
  for (const property of ['scale', 'dscale', 'cscale']) {
    const value =
      wanted[property] ?? (await player.get<string>(`option-info/${property}/default-value`))
    await player.set(property, value)
  }
  const settings = readSettings()
  settings.videoScaling = preset
  writeSettings(settings)
  // The one-shot error reload replays lastLoad's options, and loadFile
  // reapplies the preset it is handed — so it has to be handed this one,
  // not the one the title started with.
  if (lastLoad) lastLoad.options = { ...lastLoad.options, videoScaling: preset }
  queuePatch({ videoScaling: preset }, true)
}

// What the player's Anime4K switch was last set to by hand, per title. A title
// starts from what it is (anime4kStartsActive: on for anime, off for anything
// else) and the switch overrides that for the title it was pressed on — every
// episode of it, since an episode change keeps the id — without deciding
// anything for the next title. It used to be one flag for the whole process,
// which is how a film came up with shaders meant for line art.
//
// Like fitMode, it belongs with the long-lived mpv process rather than the
// overlay. It does NOT persist across restarts — the Settings toggle is the
// standing preference, this is the in-the-moment one.
const anime4kOverrides = new Map<string, boolean>()
/** The title the switch speaks for. Empty when what is playing has no
 *  catalogue id, and then a press is applied but not remembered. */
let anime4kTitleId = ''

/**
 * Puts the Anime4K chain in front of mpv's scaler, or takes it out. Answers
 * whether there was anything to switch.
 *
 * `clr` then one `append` per file rather than a single `set` with a joined
 * list: `set` parses its value with the platform list separator (`;` on
 * Windows), and shader paths under userData are whatever the person's
 * username is. `append` takes one item verbatim.
 *
 * Never throws for "nothing to apply": the overlay hides the control when
 * the pack is absent or disabled, but a keypress can still arrive, and a
 * stale one is not worth an error toast.
 */
async function applyAnime4k(active: boolean): Promise<boolean> {
  const prefs = anime4kSettings(readSettings())
  const available = prefs.installed && prefs.enabled
  const on = available && active
  await player.command('change-list', 'glsl-shaders', 'clr', '')
  if (on) {
    for (const shader of anime4kShaderPaths(prefs.mode)) {
      await player.command('change-list', 'glsl-shaders', 'append', shader)
    }
  }
  queuePatch({ anime4k: { available, active: on, mode: prefs.mode } }, true)
  return available
}

// ---------------------------------------------------------------------------
// State push
// ---------------------------------------------------------------------------

// mpv emits time-pos far more often than any UI needs (and far more often than
// the old `timeupdate` event did, which fired ~4Hz). Flooding IPC with that
// would cost more than the information is worth, so patches accumulate and
// flush on a timer. Anything the user is waiting to *see* the result of —
// pause, an error, a track change — flushes immediately instead, because a
// 120ms lag on a play/pause click is perceptible where the same lag on a clock
// readout is not.
const STATE_FLUSH_MS = 120
let pendingPatch: PlayerStatePatch = {}
let flushTimer: NodeJS.Timeout | null = null

function flushPatch(): void {
  if (flushTimer) {
    clearTimeout(flushTimer)
    flushTimer = null
  }
  if (Object.keys(pendingPatch).length === 0) return
  const patch = pendingPatch
  pendingPatch = {}
  sendToPlayerOverlay(MEDIA_HUB_CHANNELS.playerState, patch)
}

function queuePatch(patch: PlayerStatePatch, immediate = false): void {
  Object.assign(pendingPatch, patch)
  if (immediate) {
    flushPatch()
    return
  }
  if (!flushTimer) flushTimer = setTimeout(flushPatch, STATE_FLUSH_MS)
}

export function pushSessionSnapshot(snapshot: PlayerSessionSnapshot): void {
  sessionSnapshot = snapshot
  sendToPlayerOverlay(MEDIA_HUB_CHANNELS.playerSession, snapshot)
}

/** Where the title playing is and how long it is, straight from mpv's
 *  observers — 0 for either while nothing has been reported. Read by the
 *  next-episode prefetch, which waits for the last minutes of an episode. */
export function playbackClock(): { position: number; duration: number } {
  return { position: lastTimePos, duration: lastDuration }
}

export function getSessionSnapshot(): PlayerSessionSnapshot | null {
  return sessionSnapshot
}

async function readTracks(): Promise<ReturnType<typeof tracksFromMpvTrackList>> {
  const [list, duration] = await Promise.all([
    player.get<MpvTrackListEntry[]>('track-list').catch(() => [] as MpvTrackListEntry[]),
    player.get<number>('duration').catch(() => undefined)
  ])
  return tracksFromMpvTrackList(list, duration)
}

/**
 * Hands an input that landed on mpv's window to the overlay, which applies it
 * through the same handlers its own clicks and keys use. Reports whether the
 * overlay was in a state to take it.
 *
 * The check is on the overlay having *subscribed*, not on its window existing.
 * The window is created before its renderer has mounted anything, and a send
 * into a window with no listener is dropped silently — so trusting existence
 * would turn "the overlay is broken", which is the case these bindings are for,
 * into "the input disappears".
 *
 * A false return therefore means no overlay is listening, which also means no
 * party sync is running, since that lives in the same React tree. The caller's
 * fallback of acting on mpv directly is only ever reached when there is nothing
 * left for it to be inconsistent with.
 */
function forwardInput(action: PlayerInputEvent['action']): boolean {
  if (!isOverlayInputReady()) return false
  sendToPlayerOverlay(MEDIA_HUB_CHANNELS.playerInput, { action })
  return true
}

/** Wires every property the UI needs. Called once per mpv process, not per
 *  title — observers survive `loadfile`. */
async function attachObservers(): Promise<void> {
  await player.observe('time-pos', (value) => {
    if (typeof value === 'number') {
      lastTimePos = value
      queuePatch({ timePos: value })
    }
  })
  await player.observe('duration', (value) => {
    if (typeof value === 'number') queuePatch({ duration: value })
  })
  await player.observe('pause', (value) => {
    if (typeof value !== 'boolean') return
    queuePatch({ paused: value }, true)
    rest.notePaused(value)
  })
  await player.observe('volume', (value) => {
    if (typeof value === 'number') queuePatch({ volume: value / 100 })
  })
  await player.observe('speed', (value) => {
    if (typeof value === 'number') queuePatch({ speed: value })
  })
  await player.observe('aid', (value) => {
    queuePatch({ audioOrdinal: ordinalForMpvTrackId(value) }, true)
  })
  await player.observe('sid', (value) => {
    queuePatch({ subtitleOrdinal: ordinalForMpvTrackId(value) }, true)
  })
  // The buffering gate's input. `demuxer-cache-duration` is how far past the
  // playhead the demuxer has read — the honest equivalent of
  // `video.buffered.end(last) - video.currentTime`, and unlike that one it
  // never describes a stale pre-seek segment.
  await player.observe('demuxer-cache-duration', (value) => {
    if (typeof value === 'number') queuePatch({ cacheAheadSeconds: value })
  })
  await player.observe('paused-for-cache', (value) => {
    if (typeof value === 'boolean') queuePatch({ bufferingForCache: value }, true)
  })
  // The picture, for the Info panel. Each property arrives on its own, so
  // the whole object is re-pushed on every change rather than one key.
  const pushVideoFact = (patch: Partial<PlayerVideoFacts>): void => {
    videoFacts = { ...videoFacts, ...patch }
    queuePatch({ video: videoFacts }, true)
  }
  await player
    .observe('video-codec', (value) => {
      if (typeof value === 'string') pushVideoFact({ codec: value })
    })
    .catch(() => {})
  await player
    .observe('video-params/w', (value) => {
      if (typeof value === 'number') pushVideoFact({ width: value })
    })
    .catch(() => {})
  await player
    .observe('video-params/h', (value) => {
      if (typeof value === 'number') pushVideoFact({ height: value })
    })
    .catch(() => {})
  await player
    .observe('container-fps', (value) => {
      if (typeof value === 'number') pushVideoFact({ fps: value })
    })
    .catch(() => {})
  await player
    .observe('hwdec-current', (value) => {
      if (typeof value === 'string') pushVideoFact({ hwdec: value })
    })
    .catch(() => {})
  // Dropped frames, so that motion which JUMPS leaves a trace. A person
  // described an eye "suddenly looking right with no motion to get there";
  // whether that was the VO discarding late frames (mpv's default framedrop)
  // or the decoder skipping to catch up after a cache underrun could not be
  // told from a log that recorded neither. Reported as bursts rather than
  // per frame: a counter that only ever climbs, written once per crossing
  // of a threshold and at most every few seconds, with the position and the
  // demuxer's lead so the two causes can be told apart after the fact.
  const dropReport = { vo: 0, decoder: 0, at: 0, timePos: 0, cacheAhead: 0 }
  await player.observe('time-pos', (value) => {
    if (typeof value === 'number') dropReport.timePos = value
  })
  await player.observe('duration', (value) => {
    if (typeof value === 'number') lastDuration = value
  })
  await player.observe('demuxer-cache-duration', (value) => {
    if (typeof value === 'number') dropReport.cacheAhead = value
  })
  const reportDrops = (kind: 'vo' | 'decoder', count: number): void => {
    const since = count - dropReport[kind]
    if (since < FRAME_DROP_REPORT_MIN || Date.now() - dropReport.at < FRAME_DROP_REPORT_GAP_MS)
      return
    dropReport[kind] = count
    dropReport.at = Date.now()
    logError(
      'media-hub:player:frames',
      new Error(
        `${since} ${kind === 'vo' ? 'late frames dropped by the video output' : 'frames dropped by the decoder'} ` +
          `(${count} total) at ${dropReport.timePos.toFixed(1)}s with ${dropReport.cacheAhead.toFixed(1)}s buffered ahead`
      )
    )
  }
  await player
    .observe('frame-drop-count', (value) => {
      if (typeof value === 'number') reportDrops('vo', value)
    })
    .catch(() => {})
  await player
    .observe('decoder-frame-drop-count', (value) => {
      if (typeof value === 'number') reportDrops('decoder', value)
    })
    .catch(() => {})
  // The moment mpv's video child genuinely exists — created per loadfile, and
  // re-created on things like a mid-playback resolution change. `file-loaded`
  // is too early, since the window is created a little after the file is.
  // Every (re)creation lands the child at some size and z-position of mpv's
  // choosing, so it is sized to the client area and raised above Chromium's
  // compositor sibling here, each time.
  await player.observe('vo-configured', (value) => {
    if (value !== true) return
    syncEmbeddedVideo()
  })
  // Reported in BOTH directions, unlike every other observer here that filters
  // for the value it cares about.
  //
  // State patches merge (see PlayerWindowContext's applyPatch), so a key that
  // is only ever sent as `true` can never go back — and this one has to. mpv
  // clears eof-reached when the next `loadfile` opens, but dropping that edge
  // left the overlay believing the file had ended for the whole rest of the
  // session. The overlay's end-of-file effect re-runs whenever the playing
  // title changes, so with a stuck `true` the SECOND title played in one
  // session was marked watched the instant it started, at position zero.
  // Autoplay makes that path the normal one rather than the rare one.
  await player.observe('eof-reached', (value) => {
    queuePatch({ eofReached: value === true }, true)
  })
  // A track list can change mid-playback (sub-add), so it is observed rather
  // than only read once at load.
  await player.observe('track-list', () => {
    void readTracks()
      .then((tracks) => queuePatch({ tracks }, true))
      .catch(() => {})
  })

  // Chapters. Observed rather than read once at load because the list arrives
  // slightly after the file opens — mpv reports an empty one first — and a
  // one-shot read would decide a chaptered file has none.
  await player
    .observe('chapter-list', (value) => {
      const list = Array.isArray(value) ? (value as { title?: unknown; time?: unknown }[]) : []
      const chapters = list
        .map((chapter) => ({
          title: String(chapter?.title ?? ''),
          time: Number(chapter?.time)
        }))
        .filter((chapter) => Number.isFinite(chapter.time))
      queuePatch({ chapters }, true)
    })
    .catch(() => {})
  await player
    .observe('chapter', (value) => {
      queuePatch({ chapter: typeof value === 'number' ? value : -1 }, true)
    })
    .catch(() => {})
  await player
    .observe('audio-delay', (value) => {
      if (typeof value === 'number') queuePatch({ audioDelay: value })
    })
    .catch(() => {})
  await player
    .observe('sub-delay', (value) => {
      if (typeof value === 'number') queuePatch({ subtitleDelay: value })
    })
    .catch(() => {})
  await player
    .observe('sub-speed', (value) => {
      if (typeof value === 'number') queuePatch({ subtitleSpeed: value })
    })
    .catch(() => {})

  // The keyboard backstop (see MpvPlayer.bindSafetyKeys). These arrive when
  // mpv's own window has focus rather than the controls overlay, and route to
  // exactly the same actions the overlay's buttons do.
  player.on('client-message', (msg) => {
    const args = Array.isArray(msg.args) ? (msg.args as unknown[]) : []
    // Reaching here at all means mpv's window somehow took an input (which the
    // embedded child was measured never to do — see bindSafetyKeys). From here
    // on the keys are the player's, so hand the keyboard to the controls.
    if (!mainWindowUiOpen) focusPlayerOverlay()
    switch (String(args[0] ?? '')) {
      case 'r3-stop': {
        // Escape leaves fullscreen before it closes anything, so one press is
        // never both. The overlay's own Escape follows the same rule via
        // window:exit-fullscreen — this is the copy for when mpv's window has
        // the focus instead, and the two must not disagree or Escape would mean
        // different things depending on which window happened to be focused.
        //
        // Asked of the tracked target rather than isFullScreen(), which is what
        // window:exit-fullscreen asks and is the only reading that survives an
        // in-flight transition. F11 and a double-click both go fullscreen from
        // this very window, and on Windows isFullScreen() still answers false
        // for the length of the native animation — so Escape pressed in that
        // window read "not fullscreen" and killed the film instead of leaving
        // fullscreen, which is the one outcome this branch exists to prevent.
        if (mainWindowFullscreenTarget()) {
          setMainWindowFullscreen(false)
          return
        }
        // Same path the overlay's close button takes.
        sendToRenderer(MEDIA_HUB_CHANNELS.playerUiEvent, { type: 'stop-playback', watched: false })
        return
      }
      case 'r3-toggle-pause':
        // Handed to the overlay rather than applied to mpv here. This process
        // knows how to pause a file but not who is allowed to: the watch-party
        // rules and the broadcast that keeps everyone together live in the
        // overlay's usePartySync, so pausing from here would stop one person's
        // film and leave the rest of the party playing.
        if (!forwardInput('toggle-pause')) void runCommand({ type: 'toggle-pause' }).catch(() => {})
        return
      case 'r3-toggle-fullscreen':
        // Same shared toggle the overlay's button and F11 reach through IPC, so
        // a press that arrives here mid-transition reverses the one in flight
        // instead of reading a state Windows has not caught up to yet.
        if (!forwardInput('toggle-fullscreen')) toggleMainWindowFullscreen()
        return
      case 'r3-seek-back':
        void player.command('seek', -15, 'relative').catch(() => {})
        return
      case 'r3-seek-forward':
        void player.command('seek', 15, 'relative').catch(() => {})
        return
      // Applied here rather than handed to the overlay, unlike pause: volume
      // is nobody else's business in a watch party, so there is no rule about
      // who is allowed to change it and nothing to broadcast. `add` is mpv's
      // own relative write, which saves a read and — the part that matters —
      // clamps against --volume-max itself, so a held key stops at the
      // ceiling instead of piling up writes mpv rejects.
      case 'r3-volume-up':
        void player.command('add', 'volume', PLAYER_VOLUME_STEP * 100).catch(() => {})
        return
      case 'r3-volume-down':
        void player.command('add', 'volume', -PLAYER_VOLUME_STEP * 100).catch(() => {})
        return
      default:
        return
    }
  })

  // mpv's failure model is end-file with a reason, not anything resembling
  // MediaError.code. Only a genuine error is surfaced: a normal stop or an EOF
  // arrives on the same event and must not be reported as a failure.
  player.on('end-file', (msg) => {
    const reason = String(msg.reason ?? '')
    if (reason !== 'error') return
    const detail = String(msg.file_error ?? 'playback failed')
    logError('media-hub:player', new Error(`mpv end-file: ${detail}`))
    // One more go before the film is declared over. The failure this now
    // sees most is the local stream server breaking a connection whose
    // region it could not fill in time (streamCache's abandon) after mpv's
    // own reconnects ran out — a condition the cache is usually past by the
    // time a fresh load asks again. Reloading at the last known position is
    // what a person would do themselves; it is done once, so a title that
    // is genuinely unplayable still ends in the error the overlay reports.
    const load = lastLoad
    if (load && !load.retried && lastTimePos > 0) {
      load.retried = true
      logError(
        'media-hub:player',
        new Error(`Reloading the title once at ${lastTimePos.toFixed(1)}s after that error`)
      )
      void player
        .loadFile(load.url, { ...loadOptionsOf(load.options), startSeconds: lastTimePos })
        .catch((error) => {
          logError('media-hub:player', error)
          queuePatch({ error: detail }, true)
        })
      return
    }
    queuePatch({ error: detail }, true)
  })
}

// ---------------------------------------------------------------------------
// Window arrangement
// ---------------------------------------------------------------------------
//
// There is no z-order to manage any more. The video is a child INSIDE the
// main window (mpvEmbed.ts), and the controls overlay is an OWNED window of
// it (playerWindow.ts), which Win32 keeps above its owner unconditionally —
// so main < video < controls is the resting state of the window system, not
// something re-established after every event. What remains here is one
// visibility decision: while main-window UI (the watch-party hub) is in use,
// the video child and the overlay are hidden so the page under them can be
// seen and clicked — DOM can never be composited over a child window, and an
// owned window can never be dropped below its owner, so both "get out of the
// way" moves are hides.

/**
 * Whether main-window UI is deliberately in use over the player (the
 * watch-party panel). While it is, the video child and the overlay stay
 * hidden — that is the one state where the app is meant to win.
 *
 * Mirrors what the main window reports and infers nothing. It used to be
 * cleared when playback stopped, on the grounds that a stop was main's last
 * reliable word — the renderer only reported a close while something was
 * playing. It reports both edges now, whatever is playing, so the stop is no
 * longer needed and is wrong besides: the panel outlives the film. A host whose
 * title ends with the panel still up would have had the next thing they played
 * from the queue land on a cleared flag and cover the panel that started it.
 */
let mainWindowUiOpen = false

/** Whether one of the app's own windows currently has focus. False while
 *  another application has it. (mpv can no longer hold it: the embedded child
 *  never takes focus — measured in the Phase-0 spike.) */
function appHasFocus(): boolean {
  return BrowserWindow.getFocusedWindow() !== null
}

// ---------------------------------------------------------------------------
// Session lifecycle
// ---------------------------------------------------------------------------

export interface StartPlayerSessionOptions {
  startSeconds?: number
  audioLanguage?: string
  subtitleLanguage?: string
  videoScaling?: import('../../shared/media-hub/videoScaling').VideoScalingPreset
  /** The playback-buffer preset in seconds (3 | 8 | 15). Chooses how far ahead
   *  mpv keeps reading — see mpv.ts's BUFFERING note. Only applied when the
   *  process is started, since these are launch options. */
  bufferSeconds?: number
  /** Which title this is and what kind, as the catalogue files it. Decides
   *  whether the Anime4K chain starts on — see anime4kStartsActive. Absent
   *  for playback with no catalogue identity, which starts with it off. */
  mediaId?: string
  mediaKind?: 'movie' | 'series' | 'anime'
  /** Open the file paused, with the picture and the controls kept off screen,
   *  until revealHeldPlayer. play:stream opens copies this way so it can read
   *  a copy's tracks (is the wanted audio there?) behind the loading screen,
   *  instead of starting the film in front of the person once per copy. */
  held?: boolean
}

/** True while a held open (StartPlayerSessionOptions.held) is waiting for
 *  revealHeldPlayer. */
let heldLoad = false
/** Whether mpv was paused before the first of a run of held opens — put back
 *  on reveal, so holding never changes how a title starts. */
let heldPriorPause = false

/** Whether the player is holding a copy off screen — from the moment the
 *  hold goes on, before the load it was put on for has finished. */
export function playerHeld(): boolean {
  return heldLoad
}

/**
 * Takes the title on screen away the moment the next one is asked for —
 * Play next, the bar's Next episode, an episode picked from inside the
 * player — rather than once that one's first copy opens.
 *
 * Without it the outgoing episode kept playing through the stream search,
 * then ran dry when its cache gave way to the incoming one's and stalled, and
 * only then dropped to the page behind: three changes of picture for one
 * press. Now there is one, straight to the window's loading screen.
 *
 * It is the same hold a held open puts on (paused, unseen, controls away), so
 * every way out of it is already there: the incoming copy's reveal
 * (revealHeldPlayer), an ordinary open, or a stop. The difference is the
 * pause put back on reveal: always playing. Somebody who paused in the
 * credits and then pressed Next wants the next episode, not a still of it.
 */
export async function holdPlayerForNextTitle(): Promise<void> {
  if (!player.running) return
  if (!heldLoad) heldPriorPause = false
  heldLoad = true
  await player.set('pause', true).catch(() => {})
  setEmbeddedVideoHidden(true)
  hidePlayerOverlayForMainUi()
}

/**
 * Ensures mpv is running and embedded, opens the control overlay, and loads
 * `url`. `url` is validated inside MpvPlayer.loadFile — see assertPlayableUrl,
 * which is the guard that used to sit immediately before every ffmpeg spawn.
 */
export async function startPlayerSession(
  url: string,
  options: StartPlayerSessionOptions = {}
): Promise<{ tracks: ReturnType<typeof tracksFromMpvTrackList> }> {
  const mainWindow = getActiveWindow()
  if (!mainWindow || mainWindow.isDestroyed()) {
    throw new Error('No application window is available for playback.')
  }

  // A new title (or a hang recovery's reload) replaces whatever was resting.
  endRest()

  // Where the host shows the video (the Android app), there is no window to
  // embed into and no binary to find: the host starts libmpv when asked, and
  // everything from the IPC socket on is the same as below. See hostPlayer.ts.
  const hostShown = platformCapabilities().hostPlayer

  // The player process outlives titles, but --wid is a spawn-time option: a
  // player embedded into a window that has since been recreated is attached to
  // a dead HWND and has to be respawned, not reused.
  if (!hostShown && player.running && !embedTargetMatches(mainWindow)) {
    await player.quit().catch(() => {})
    detachEmbedTarget()
  }

  if (!player.running && hostShown) {
    await player.start('libmpv', {
      bufferSeconds: options.bufferSeconds,
      spawnImpl: hostSpawn as unknown as typeof spawn,
      onLog: (chunk) => {
        const line = chunk.trim()
        if (line) logError('mpv:stderr', line)
      },
      onHung: () => void recoverFromHang()
    })
    await attachObservers()
  } else if (!player.running) {
    if (!mpvPath) {
      throw new Error(
        'The bundled player is missing. Reinstall the app, or run the postinstall step ' +
          '(scripts/fetch-mpv.ts) if this is a development build.'
      )
    }
    // The HWND handed to --wid is what embeds the video: mpv creates its
    // window as a CHILD of the main window, so there is no rectangle, band or
    // fullscreen state to settle before the load — a child is born where its
    // parent is. mpvEmbed's sync (driven off vo-configured and resize) does
    // the rest.
    const wid = attachEmbedTarget(mainWindow)
    await player.start(mpvPath, {
      wid: wid.toString(),
      bufferSeconds: options.bufferSeconds,
      onLog: (chunk) => {
        const line = chunk.trim()
        if (line) logError('mpv:stderr', line)
      },
      onHung: () => void recoverFromHang()
    })
    setEmbeddedPlayerPid(player.pid)
    await attachObservers()
    await player.bindSafetyKeys()
  }
  if (!hostShown) trackWindow(mainWindow)

  openPlayerOverlay(mainWindow)

  // A held open is paused, unseen and unheard from before `loadfile` (which
  // otherwise starts playing at once), so a copy that turns out to be the
  // wrong one is never shown starting. The controls of a title already on
  // screen go too: the loading screen behind them is what to look at now.
  // An ordinary open that ends a hold has the controls to bring back too: the
  // hold took them away (hidePlayerOverlayForMainUi), and only
  // revealHeldPlayer used to undo that.
  let releasedHold = false
  if (options.held) {
    if (!heldLoad) heldPriorPause = await player.get<boolean>('pause').catch(() => false)
    heldLoad = true
    await player.set('pause', true).catch(() => {})
    setEmbeddedVideoHidden(true)
    hidePlayerOverlayForMainUi()
  } else if (heldLoad) {
    heldLoad = false
    releasedHold = true
    await player.set('pause', heldPriorPause).catch(() => {})
  }

  // HAND THE RETAINED PLAYER OVER before touching it. Everything below runs
  // inside a gap the overlay cannot see: it identifies whichever title it was
  // last told about, and it is not told about the next one until
  // pushSessionSnapshot, which this function's caller only reaches once the
  // load below has finished. An overlay still naming the OUTGOING title
  // attributes everything it observes to the outgoing bookmark — so its
  // 20-second save timer, firing anywhere in that gap, would write the reset
  // volume below into the last film's bookmark and quietly drop the boost
  // stored there. The same gap misfiles positions once `loadfile` swaps the
  // clock underneath it.
  //
  // Clearing the media closes that gap instead of narrowing it: the overlay's
  // per-title teardown save fires on the change, recording the outgoing title
  // with the position and volume it really had — both still untouched at this
  // point — and tracking then stays quiet until a snapshot names its next
  // subject. Ordering is what makes that airtight rather than lucky: session
  // snapshots are sent immediately while property observations are batched
  // behind STATE_FLUSH_MS, so the overlay cannot see the reset below while it
  // still believes the old title is the one playing.
  //
  // Tracks and settings are deliberately left standing: the outgoing film is
  // still on screen and still playing until `loadfile` replaces it, so its
  // track menus are still the truthful ones. A first title has no outgoing
  // snapshot at all, which makes this a no-op outside a real title change.
  // nextUp goes with the media, not with the tracks and settings kept above.
  // It names an episode of the OUTGOING title; leaving it standing would hang
  // the old show's next episode off the incoming one's post-play card until
  // resolveNextUp got around to replacing it.
  const outgoing = getSessionSnapshot()
  if (outgoing?.media) pushSessionSnapshot({ ...outgoing, media: null, nextUp: null })

  // EVERY title starts at its own level, because mpv keeps `volume` across
  // `loadfile` and a boost belongs to the film it was needed for — carrying
  // 180% from a quiet film into the next one is a shock, not a preference.
  //
  // BEFORE the load for the same reason the window state above is: `loadfile`
  // starts playing, and loadFile() does not return until mpv reports
  // `file-loaded`, by which time sound is already coming out. Reset it
  // afterwards and the opening seconds of the new title are the previous
  // title's amplification — the exact shock this exists to prevent, just
  // shorter.
  //
  // Restoring the boost is the overlay's job, out of the resume bookmark, and
  // the ordering that makes the two agree is not an accident: this runs inside
  // startPlayerSession, while the overlay cannot even know WHICH title it is
  // looking at until pushSessionSnapshot, which its caller only reaches after
  // this function resolves. The reset therefore always lands first, and the
  // restore — if there is one — always lands on top of it.
  await player.set('volume', 100).catch(() => {})

  // Same reasoning, same place: mpv keeps ab-loop-a/b across `loadfile` too,
  // so a loop set on the outgoing episode would otherwise keep silently
  // repeating a two-second window of whatever plays next. "no" is mpv's own
  // spelling of "not set" for these two properties, not the number 0.
  await player.set('ab-loop-a', 'no').catch(() => {})
  await player.set('ab-loop-b', 'no').catch(() => {})

  // The playhead belongs to the title about to load, not the outgoing one —
  // a party hosted in the gap must not seed the new film with the old
  // film's position. The observer refreshes it within the first second.
  lastTimePos = Number(options.startSeconds) || 0

  // Kept for the one reload the end-file handler is allowed — see there — and
  // for the respawn a hang recovery makes (recoverFromHang), which needs the
  // launch options too.
  const sessionOptions = { ...options }
  delete sessionOptions.startSeconds
  delete sessionOptions.held
  lastLoad = { url, options: sessionOptions, retried: false }
  subtitleTimingByTrack.clear()
  if (hangRecoveredUrl && hangRecoveredUrl !== url) hangRecoveredUrl = ''
  // The picture facts start empty for every title, not only after a full
  // stop: mpv is kept across consecutive titles, and a property the next
  // file lacks (no container-fps for variable-frame-rate media) arrives
  // as null, which the observers ignore — so the previous title's value
  // would have stood in the Info panel.
  videoFacts = {}
  queuePatch({ video: videoFacts }, true)
  await player.loadFile(url, {
    startSeconds: options.startSeconds,
    ...loadOptionsOf(sessionOptions)
  })

  // Only now do the controls go on screen. The overlay was created before the
  // load, because its renderer needs that time to boot, but a control bar over
  // the media detail page with no film behind it is not a loading state anyone
  // asked for — see revealPlayerOverlay.
  //
  // Unconditional, unlike the raises below: those skip when the app is not the
  // window being used, and a film that started while the person was in another
  // application must still have controls waiting when they come back to it.
  // A held open waits for revealHeldPlayer instead.
  if (!options.held) revealPlayerOverlay()

  // Re-asserted per title rather than set once. mpv keeps these properties
  // across `loadfile`, so this is usually a no-op — but the process can be
  // respawned mid-run (a crash, or playback stopped and restarted after a
  // shutdown), and a respawned mpv is back at its defaults while the overlay
  // would still be showing the mode that was chosen before.
  await applyFitMode(fitMode).catch(() => {})
  await applyPictureSettings().catch(() => {})
  // Same again for the shader chain, with two more reasons. Settings may have
  // installed, enabled, or changed the mode since the last title, and this is
  // where that becomes real. And whether the chain is on at all is decided
  // per title: mpv keeps `glsl-shaders` across `loadfile`, so the anime that
  // just finished would otherwise hand its shaders to the film after it.
  //
  // The id changes hands here and not at the top of this function: until the
  // load above has finished the outgoing title is the one on screen, and a
  // press of the switch in that gap is about that title.
  anime4kTitleId = options.mediaId ?? ''
  await applyAnime4k(
    anime4kStartsActive(options.mediaKind, anime4kOverrides.get(anime4kTitleId))
  ).catch(() => {})
  // The overlay's Scaling menu shows what loadFile() just applied.
  queuePatch({ videoScaling: normalizeVideoScaling(options.videoScaling) }, true)

  // Re-asserted per title rather than assumed, because main-window UI being up
  // is a state a title change does NOT close: a host starting a new title
  // while the watch-party panel is open goes through here with the panel
  // still rendering. The new film's video child
  // appearing over the panel would make it vanish mid-party, for no reason the
  // person could see — so the child stays hidden until the panel closes (see
  // party-panel-closed). The false branch matters equally: it clears a hide
  // left over from a previous session's panel.
  // A held open stays hidden: revealHeldPlayer makes this same decision.
  if (!options.held) {
    setEmbeddedVideoHidden(mainWindowUiOpen)
    if (mainWindowUiOpen) hidePlayerOverlayForMainUi()
    else if (releasedHold) showPlayerOverlayAfterMainUi()
  }

  const tracks = await readTracks()
  queuePatch({ tracks }, true)
  return { tracks }
}

/**
 * Puts a held open (StartPlayerSessionOptions.held) on screen: the picture,
 * the controls and the pause state it had before holding. The same
 * main-window-UI rule as an ordinary open — the party panel, if up, keeps
 * the picture hidden. A no-op when nothing is held.
 */
export async function revealHeldPlayer(): Promise<void> {
  if (!heldLoad) return
  heldLoad = false
  revealPlayerOverlay()
  setEmbeddedVideoHidden(mainWindowUiOpen)
  if (mainWindowUiOpen) hidePlayerOverlayForMainUi()
  else showPlayerOverlayAfterMainUi()
  await player.set('pause', heldPriorPause).catch(() => {})
}

/** Unloads the title and closes the overlay, leaving the mpv process running
 *  and idle so the next title is a `loadfile` rather than a respawn. Unloading
 *  is also what destroys mpv's embedded video window, which is what makes the
 *  app UI behind it visible again. */
export async function stopPlayerSession(): Promise<void> {
  untrackWindow?.()
  endRest()
  // A stop in the middle of a held open: the next title starts the way this
  // one would have.
  if (heldLoad) {
    heldLoad = false
    await player.set('pause', heldPriorPause).catch(() => {})
  }
  // mainWindowUiOpen is deliberately NOT cleared here: a stop is not a close.
  // See its own comment — the main window reports the panel itself now. The
  // video-hidden state rides with it: the next session's start re-asserts
  // both directions from the flag (see startPlayerSession's tail).
  pendingPatch = {}
  if (flushTimer) {
    clearTimeout(flushTimer)
    flushTimer = null
  }
  sessionSnapshot = null
  lastTimePos = 0
  lastDuration = 0
  lastLoad = null
  subtitleTimingByTrack.clear()
  videoFacts = {}
  closePlayerOverlay()
  // `stop` destroys mpv's embedded child window (verified in the spike), which
  // is what reveals the app UI again — no window state to unwind on this side.
  await player.stopFile()
}

/** Full teardown, for app quit. */
export async function shutdownPlayer(): Promise<void> {
  await stopPlayerSession().catch(() => {})
  await player.quit().catch(() => {})
  detachEmbedTarget()
}

/**
 * Loads an external subtitle file and selects it. Used by the subtitles:apply
 * flow once it has written the .srt to disk.
 *
 * mpv parses SRT directly, so nothing converts it first — the srtToVtt step the
 * old `<track>` element required is gone, and with it the class of silent
 * failure where an .ass or frame-based .sub came back from a provider, had
 * `WEBVTT` stapled to the front, and produced a track with zero parseable cues
 * that the app reported as a complete success.
 */
export async function addSubtitleFileToPlayer(filePath: string): Promise<number> {
  if (!player.running) throw new Error('No title is currently playing.')
  await rest.ensureAwake()
  await rememberSubtitleTiming()
  await player.command('sub-add', filePath, 'select')
  await resetSubtitleTiming()
  // Report which ordinal it landed on so the menu can mark it active
  // immediately, rather than waiting for the observed track-list push.
  const sid = await player.get('sid').catch(() => undefined)
  return ordinalForMpvTrackId(sid)
}

/**
 * Counts subtitle choices — every apply of a downloaded file, and every
 * track picked from the menu — so a slow automatic fetch can tell that
 * someone chose something after it started, and keep out of the way. See
 * playbackSession.ts's fetchSubtitlesForShortfall.
 */
let subtitleChoices = 0

export function noteSubtitleChoice(): number {
  return ++subtitleChoices
}

export function subtitleChoiceCount(): number {
  return subtitleChoices
}

/**
 * Turns on the first subtitle track in `language`, if the file has one and
 * none is showing. For a copy played in the wrong audio language: mpv's own
 * `slang` choice only applies when a subtitle language is set, and someone
 * who only ever set an audio language still needs to read what is said.
 * Best-effort; returns whether a track was turned on.
 */
export async function ensureSubtitleLanguage(
  tracks: MediaTracks,
  language: string
): Promise<boolean> {
  if (!player.running) return false
  const ordinal = tracks.subtitle.findIndex((track) =>
    languageMatches(String(track.language ?? ''), language)
  )
  if (ordinal < 0) return false
  // Left alone only when what is showing is already in that language. With
  // no subtitle language set, mpv may have turned on a default or forced
  // track in another one, and that is not what the toast will promise.
  const sid = await player.get('sid').catch(() => undefined)
  const showing = tracks.subtitle[ordinalForMpvTrackId(sid)]
  if (showing && languageMatches(String(showing.language ?? ''), language)) return false
  await player.set('sid', mpvTrackIdForOrdinal(ordinal)).catch(() => {})
  return true
}

/**
 * Keeps mpv's window glued to the app's content area, and in the right place
 * in the z-order.
 *
 * mpv is not embedded — it owns a borderless window of its own (see mpv.ts's
 * WINDOWING note on why embedding does not work), which means nothing moves it
 * for us. Every way the app window can change shape has to be mirrored; it has
 * to be hidden when the app is not on screen, since a window nothing owns does
 * not minimise with the app that spawned it; and because it is not topmost
 * while windowed, it has to be raised again whenever activating the app has
 * put the app's own window in front of it.
 */
let untrackWindow: (() => void) | null = null

function trackWindow(mainWindow: BrowserWindow): void {
  if (untrackWindow) return
  // The whole burden of the floating-window era — move tracking, DIP
  // conversion, minimize mirroring, fullscreen handoff, band decisions — is
  // gone: a child window moves, minimises, hides and clips with its parent by
  // construction. What a child does NOT do is follow its parent's SIZE in
  // --wid mode, so resizes (fullscreen transitions included: Electron's
  // setFullScreen is a resize of this very window) refill the client rect.
  const sync = (): void => {
    if (mainWindow.isDestroyed()) return
    syncEmbeddedVideo()
  }
  // Fullscreen transitions report their final bounds a frame or two late on
  // Windows, so re-sync once they have settled rather than trying to predict.
  const syncSettled = (): void => {
    setTimeout(sync, 120)
  }

  mainWindow.on('resize', sync)
  mainWindow.on('enter-full-screen', syncSettled)
  mainWindow.on('leave-full-screen', syncSettled)

  // Whether anyone can see the app, for the low-memory rest. Minimised and
  // hidden (the tray) both count as away; either way back is a return.
  const away = (): void => rest.noteAway(true)
  const back = (): void => rest.noteAway(false)
  mainWindow.on('minimize', away)
  mainWindow.on('hide', away)
  mainWindow.on('restore', back)
  mainWindow.on('show', back)
  rest.noteAway(mainWindow.isMinimized() || !mainWindow.isVisible())

  untrackWindow = () => {
    mainWindow.off('resize', sync)
    mainWindow.off('enter-full-screen', syncSettled)
    mainWindow.off('leave-full-screen', syncSettled)
    mainWindow.off('minimize', away)
    mainWindow.off('hide', away)
    mainWindow.off('restore', back)
    mainWindow.off('show', back)
    rest.noteAway(false)
    untrackWindow = null
  }
}

// ---------------------------------------------------------------------------
// Command handling
// ---------------------------------------------------------------------------

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

/** Where screenshots land — the OS's own Pictures folder, in a subfolder
 *  named for this app, exactly where somebody would look for a screenshot
 *  from any other program on their machine. Not userData: that directory is
 *  for the app's OWN files, and a person's captured frames are theirs, not
 *  this app's business to hide inside its settings folder. */
function screenshotDir(): string {
  return path.join(app.getPath('pictures'), 'R3 Media Hub')
}

/**
 * Captures the frame on screen right now to a file and returns where it
 * landed.
 *
 * `subtitles` rather than `video`: what somebody is asking to save is what
 * they are LOOKING AT, and that includes whatever subtitle line happens to
 * be on screen. OSD is irrelevant either way — this app launches mpv with
 * `--osd-level=0` (see mpv.ts), so there is never an on-screen display to
 * include or exclude.
 */
async function saveScreenshot(): Promise<string> {
  const dir = screenshotDir()
  fs.mkdirSync(dir, { recursive: true })
  const filePath = path.join(
    dir,
    screenshotFilename(getSessionSnapshot()?.media ?? null, new Date())
  )
  await player.command('screenshot-to-file', filePath, 'subtitles')
  return filePath
}

/** How far either way the subtitle timing may be set, in seconds. Wider
 *  than auto sync's own search (±90 s), so a manual nudge can carry on past
 *  where it landed. */
const SUBTITLE_DELAY_LIMIT = 300

/** A downloaded subtitle file is a few hundred KB; anything near this is
 *  not one. */
const MAX_SUBTITLE_FILE_BYTES = 10 * 1024 * 1024

/** Auto sync listens from this far behind the playhead, for this long — so
 *  mostly to what was just watched, which is on disk, plus a little ahead.
 *  Three minutes, because measured across a whole film a two-minute stretch
 *  still picked a wrong shift now and then (with a confident score), and a
 *  three-minute one never did. */
const AUTO_SYNC_BEHIND_SECONDS = 160
const AUTO_SYNC_LISTEN_SECONDS = 180
/** Less than this decoded (the start of a stream still downloading) and
 *  there is not enough to line up against. */
const AUTO_SYNC_MIN_AUDIO_SECONDS = 90

/** "Sync to a line": a person taps a line a moment after hearing it start. */
const LINE_REACTION_SECONDS = 0.4

/** The file last read, so the line list does not re-read it on every open. */
let cueCache: { file: string; mtimeMs: number; size: number; cues: SubtitleCue[] } | null = null

/**
 * The timing each subtitle track was left at in this title, keyed by
 * subtitleTrackKey. mpv's sub-delay and sub-speed are player-wide, not per
 * track, so without this a fit for a downloaded file (a 25 fps speed
 * correction is ~150 s by the hour mark) landed on an embedded track the
 * moment it was picked. Switching saves the old track's timing and puts back
 * the new one's (or none). Cleared with each new title.
 */
const subtitleTimingByTrack = new Map<string, { delay: number; speed: number }>()

function subtitleTrackKey(identity: { sid: number; file: string }): string {
  return `${identity.sid}:${identity.file}`
}

/** Saves the timing of the track that is on, before it is switched away. */
async function rememberSubtitleTiming(): Promise<void> {
  const identity = await selectedSubtitleIdentity()
  if (!identity) return
  const [delay, speed] = await Promise.all([
    player.get<number>('sub-delay').catch(() => undefined),
    player.get<number>('sub-speed').catch(() => undefined)
  ])
  if (typeof delay === 'number' && typeof speed === 'number') {
    subtitleTimingByTrack.set(subtitleTrackKey(identity), { delay, speed })
  }
}

/** Puts back the timing saved for the track now on, or none. Off leaves the
 *  timing alone: there is nothing on screen for it to apply to. */
async function restoreSubtitleTiming(): Promise<void> {
  const identity = await selectedSubtitleIdentity()
  if (!identity) return
  const saved = subtitleTimingByTrack.get(subtitleTrackKey(identity)) ?? { delay: 0, speed: 1 }
  await player.set('sub-speed', saved.speed).catch(() => {})
  await player.set('sub-delay', saved.delay).catch(() => {})
}

/** A new subtitle file has its own timing: whatever was fitted to the last
 *  one (by hand or by auto sync) does not carry over to it. */
async function resetSubtitleTiming(): Promise<void> {
  await player.set('sub-speed', 1).catch(() => {})
  await player.set('sub-delay', 0).catch(() => {})
}

type SelectedSubtitle =
  | { ok: true; sid: number; file: string; cues: SubtitleCue[] }
  | { ok: false; problem: SubtitleSyncProblem }

/** Which subtitle is on: its track id and, for a file, the file. */
async function selectedSubtitleIdentity(): Promise<{ sid: number; file: string } | null> {
  const [sid, trackList] = await Promise.all([
    player.get('sid').catch(() => undefined),
    player.get<unknown[]>('track-list').catch(() => [])
  ])
  if (typeof sid !== 'number') return null
  const track = (Array.isArray(trackList) ? trackList : [])
    .map((entry) => entry as { type?: unknown; id?: unknown; 'external-filename'?: unknown })
    .find((entry) => entry.type === 'sub' && entry.id === sid)
  return track ? { sid, file: String(track['external-filename'] ?? '') } : null
}

/**
 * The lines of the subtitle track that is on, read from its file. Only a
 * file added to mpv has one; a track inside the video is already timed for
 * it, and is reported as such rather than read out of the container.
 */
async function selectedSubtitleCues(): Promise<SelectedSubtitle> {
  const [sid, trackList] = await Promise.all([
    player.get('sid').catch(() => undefined),
    player.get<unknown[]>('track-list').catch(() => [])
  ])
  if (typeof sid !== 'number') return { ok: false, problem: 'no-subtitle' }
  const track = (Array.isArray(trackList) ? trackList : [])
    .map(
      (entry) =>
        entry as { type?: unknown; id?: unknown; external?: unknown; 'external-filename'?: unknown }
    )
    .find((entry) => entry.type === 'sub' && entry.id === sid)
  if (!track) return { ok: false, problem: 'no-subtitle' }
  if (track.external !== true) return { ok: false, problem: 'embedded' }
  const file = String(track['external-filename'] ?? '')
  try {
    const stat = await fs.promises.stat(file)
    if (!stat.isFile() || stat.size > MAX_SUBTITLE_FILE_BYTES) {
      return { ok: false, problem: 'unreadable' }
    }
    if (
      cueCache &&
      cueCache.file === file &&
      cueCache.mtimeMs === stat.mtimeMs &&
      cueCache.size === stat.size
    ) {
      return { ok: true, sid, file, cues: cueCache.cues }
    }
    const cues = parseSubtitleCues(await fs.promises.readFile(file, 'utf8'))
    if (cues.length === 0) return { ok: false, problem: 'unreadable' }
    cueCache = { file, mtimeMs: stat.mtimeMs, size: stat.size, cues }
    return { ok: true, sid, file, cues }
  } catch {
    return { ok: false, problem: 'unreadable' }
  }
}

/**
 * Auto sync: listens to the three minutes around the playhead through a
 * second, hidden mpv (the film keeps playing), lines the selected subtitle
 * file up against the talking in it, and applies the result. See
 * subtitleSync.ts for how, and for the measurements behind the limits.
 */
async function autoSyncSubtitles(): Promise<SubtitleSyncOutcome> {
  const load = lastLoad
  if (!load) throw new Error('No title is currently playing.')
  const selected = await selectedSubtitleCues()
  if (!selected.ok) return selected
  const [aid, trackList, timePos] = await Promise.all([
    player.get('aid').catch(() => undefined),
    player.get<unknown[]>('track-list').catch(() => []),
    player.get<number>('time-pos').catch(() => undefined)
  ])
  if (typeof aid !== 'number') return { ok: false, problem: 'no-audio' }
  const audioTrack = (Array.isArray(trackList) ? trackList : [])
    .map((entry) => entry as MpvTrackListEntry)
    .find((entry) => entry.type === 'audio' && entry.id === aid)
  const channels = Number(audioTrack?.['demux-channel-count'])
  const at = typeof timePos === 'number' ? timePos : lastTimePos
  const start = Math.max(0, at - AUTO_SYNC_BEHIND_SECONDS)
  // `?cached=1` (the thumbnail reader's mark): read only what is already on
  // disk, so listening never pulls the download away from the playhead. A
  // read that reaches past it simply ends there.
  const url = isOwnCacheUrl(load.url) && !load.url.includes('?') ? `${load.url}?cached=1` : load.url
  const samples = await captureAudioWindow(mpvPath, url, {
    start,
    length: AUTO_SYNC_LISTEN_SECONDS,
    audioTrackId: aid,
    centreOnly: channels >= 6
  })
  if (lastLoad !== load) throw new Error('The title changed while listening.')
  // Another subtitle picked or downloaded while this listened: the fit is
  // for the old one's lines, and applying it would put the new one out.
  const now = await selectedSubtitleIdentity()
  if (!now || now.sid !== selected.sid || now.file !== selected.file) {
    return { ok: false, problem: 'subtitle-changed' }
  }
  if (!samples || samples.length < AUTO_SYNC_MIN_AUDIO_SECONDS * AUDIO_WINDOW_SAMPLE_RATE) {
    return { ok: false, problem: 'not-enough-audio' }
  }
  const alignment = alignSubtitles(speechLevels(samples, AUDIO_WINDOW_SAMPLE_RATE), selected.cues, {
    windowStart: start
  })
  // Kept in the app log: a report of "auto sync got it wrong" is only
  // answerable with the numbers it went by.
  logError(
    'media-hub:player:subtitle-sync',
    new Error(
      alignment
        ? `fit at ${at.toFixed(1)}s: delay ${alignment.delay.toFixed(2)}s, ` +
            `speed ${alignment.speed.toFixed(5)}, ${alignment.linesHeard} lines, ` +
            `confidence ${alignment.confidence.toFixed(2)}, contrast ${alignment.contrast.toFixed(2)}`
        : `no fit at ${at.toFixed(1)}s (${(samples.length / AUDIO_WINDOW_SAMPLE_RATE).toFixed(0)}s heard)`
    )
  )
  if (!alignment || !isTrustworthyAlignment(alignment)) {
    return { ok: false, problem: 'not-enough-talking' }
  }
  // The hidden mpv heard the soundtrack as it is in the file; the person
  // hears it shifted by the audio delay they set (positive: later). The
  // lines have to follow the dialogue they hear, so the shift is added.
  const audioDelay = await player.get<number>('audio-delay').catch(() => 0)
  const delay = clamp(
    alignment.delay + (Number.isFinite(audioDelay) ? audioDelay : 0),
    -SUBTITLE_DELAY_LIMIT,
    SUBTITLE_DELAY_LIMIT
  )
  await player.set('sub-speed', alignment.speed)
  await player.set('sub-delay', delay)
  return {
    ok: true,
    delay,
    speed: alignment.speed,
    linesHeard: alignment.linesHeard
  }
}

/** The lines around the playhead, as they are timed now, for "Sync to a
 *  line". Wide either way, since the point is that the timing is off. */
async function subtitleLines(): Promise<{
  subtitleLines?: SubtitleLineChoice[]
  subtitleLinesTrack?: string
  subtitleLinesProblem?: SubtitleSyncProblem
}> {
  const selected = await selectedSubtitleCues()
  if (!selected.ok) return { subtitleLinesProblem: selected.problem }
  const [timePos, delay, speed] = await Promise.all([
    player.get<number>('time-pos').catch(() => undefined),
    player.get<number>('sub-delay').catch(() => 0),
    player.get<number>('sub-speed').catch(() => 1)
  ])
  const at = typeof timePos === 'number' ? timePos : lastTimePos
  const lines = cuesNear(selected.cues, at, { speed, delay, before: 90, after: 90 })
  return {
    subtitleLines: lines.map((cue) => ({
      start: cue.start,
      shownAt: speed * cue.start + delay,
      text: cue.text
    })),
    subtitleLinesTrack: subtitleTrackKey(selected)
  }
}

/** Sets the delay so the line timed `start` in the file is shown now —
 *  only while the track the line came from (`track`, from subtitleLines) is
 *  still the one on, since a line's time means nothing for another file. */
async function syncSubtitleToLine(start: number, track: string): Promise<void> {
  const identity = await selectedSubtitleIdentity()
  if (!identity || subtitleTrackKey(identity) !== track) {
    throw new Error('The subtitle changed. Open the line list again.')
  }
  const [timePos, speed] = await Promise.all([
    player.get<number>('time-pos'),
    player.get<number>('sub-speed').catch(() => 1)
  ])
  if (typeof timePos !== 'number') throw new Error('No title is currently playing.')
  const delay = timePos - LINE_REACTION_SECONDS - speed * start
  await player.set('sub-delay', clamp(delay, -SUBTITLE_DELAY_LIMIT, SUBTITLE_DELAY_LIMIT))
}

/** What a command handed back beyond the bare acknowledgement — currently
 *  only screenshot's saved path, which the overlay needs to build its own
 *  toast (see registerPlayerIpc). Every other case returns nothing. */
type PlayerCommandOutcome = Omit<PlayerCommandResult, 'ok'> | void

/** Every value below is renderer-supplied and therefore untrusted, even though
 *  the renderer is our own — the IPC surface is the boundary, not the intent of
 *  the code on the other side of it. */
async function runCommand(command: PlayerCommand): Promise<PlayerCommandOutcome> {
  // A resting player has no file loaded (or a trimmed buffer): every command
  // is about the title, so it comes back first.
  await rest.ensureAwake()
  // A held copy (StartPlayerSessionOptions.held) stays paused until it is
  // revealed: a watch-party Play arriving while copies are still being
  // checked would otherwise start one, audibly, behind the loading screen.
  // The wish is kept and applied on reveal instead.
  if (
    heldLoad &&
    (command.type === 'play' || command.type === 'pause' || command.type === 'toggle-pause')
  ) {
    heldPriorPause =
      command.type === 'play' ? false : command.type === 'pause' ? true : !heldPriorPause
    return
  }
  switch (command.type) {
    case 'play':
      await player.set('pause', false)
      return
    case 'pause':
      await player.set('pause', true)
      return
    case 'toggle-pause': {
      const paused = await player.get<boolean>('pause').catch(() => false)
      await player.set('pause', !paused)
      return
    }
    case 'seek': {
      const seconds = Number(command.seconds)
      if (!Number.isFinite(seconds)) throw new Error('Invalid seek position.')
      await player.command('seek', clamp(seconds, 0, 86400), 'absolute')
      return
    }
    case 'set-audio-track':
      await player.set('aid', mpvTrackIdForOrdinal(Number(command.ordinal)))
      return
    case 'set-subtitle-track':
      noteSubtitleChoice()
      await rememberSubtitleTiming()
      await player.set('sid', mpvTrackIdForOrdinal(Number(command.ordinal)))
      await restoreSubtitleTiming()
      return
    case 'set-volume': {
      const volume = Number(command.volume)
      if (!Number.isFinite(volume)) throw new Error('Invalid volume.')
      // The UI speaks a multiplier of the source level (1 = untouched); mpv
      // speaks percent. Anything above 1 is software amplification, which mpv
      // only permits as far as the --volume-max it was launched with — hence
      // the shared ceiling on both sides.
      await player.set('volume', clamp(volume, 0, MAX_PLAYER_VOLUME) * 100)
      return
    }
    case 'set-speed': {
      const speed = Number(command.speed)
      if (!Number.isFinite(speed)) throw new Error('Invalid speed.')
      // Bounded well inside anything partySync's drift correction asks for
      // (±8%), so a bad value cannot run a title at 100x.
      await player.set('speed', clamp(speed, 0.25, 4))
      return
    }
    case 'add-subtitle-file': {
      // mpv will happily open any path it is given. The renderer only ever has
      // a legitimate reason to name a file the subtitles:apply flow just wrote,
      // so anything outside that directory is refused rather than trusted.
      const resolved = path.resolve(String(command.path))
      const root = path.resolve(subtitleCacheRoot())
      const withinRoot = resolved === root || resolved.startsWith(root + path.sep)
      if (!withinRoot) throw new Error('Refusing to load a subtitle from outside the cache.')
      await rememberSubtitleTiming()
      await player.command('sub-add', resolved, 'select')
      await resetSubtitleTiming()
      return
    }
    case 'set-subtitle-delay': {
      const seconds = Number(command.seconds)
      if (!Number.isFinite(seconds)) throw new Error('Invalid subtitle delay.')
      await player.set('sub-delay', clamp(seconds, -SUBTITLE_DELAY_LIMIT, SUBTITLE_DELAY_LIMIT))
      return
    }
    case 'nudge-subtitle-delay': {
      const seconds = Number(command.seconds)
      if (!Number.isFinite(seconds) || Math.abs(seconds) > SUBTITLE_DELAY_LIMIT) {
        throw new Error('Invalid subtitle delay.')
      }
      // mpv's `add` reads and writes in one step on its side, so presses
      // arriving back to back stack instead of racing a read here.
      await player.command('add', 'sub-delay', seconds)
      const delay = await player.get<number>('sub-delay').catch(() => 0)
      if (Math.abs(delay) > SUBTITLE_DELAY_LIMIT) {
        await player.set('sub-delay', clamp(delay, -SUBTITLE_DELAY_LIMIT, SUBTITLE_DELAY_LIMIT))
      }
      return
    }
    case 'auto-sync-subtitles':
      return { subtitleSync: await autoSyncSubtitles() }
    case 'subtitle-lines':
      return await subtitleLines()
    case 'reset-subtitle-timing':
      await resetSubtitleTiming()
      return
    case 'sync-subtitle-to-line': {
      const start = Number(command.start)
      if (!Number.isFinite(start) || start < 0) throw new Error('Invalid subtitle line.')
      await syncSubtitleToLine(start, String(command.track))
      return
    }
    case 'set-audio-delay': {
      const seconds = Number(command.seconds)
      if (!Number.isFinite(seconds)) throw new Error('Invalid audio delay.')
      await player.set('audio-delay', clamp(seconds, -60, 60))
      return
    }
    case 'set-chapter': {
      const index = Number(command.index)
      if (!Number.isInteger(index) || index < 0) throw new Error('Invalid chapter.')
      // mpv clamps an out-of-range chapter to the last one rather than
      // erroring, which is the behaviour worth having: a chapter list that
      // changed under a click seeks to the end instead of failing.
      await player.set('chapter', index)
      return
    }
    case 'set-night-mode': {
      const enabled = command.enabled === true
      const settings = readSettings()
      settings.nightModeEnabled = enabled
      writeSettings(settings)
      await applyStoredNightMode()
      const snapshot = getSessionSnapshot()
      if (snapshot) {
        pushSessionSnapshot({
          ...snapshot,
          settings: { ...snapshot.settings, nightModeEnabled: enabled }
        })
      }
      return
    }
    case 'set-subtitle-style': {
      // Normalized rather than trusted — this is the IPC boundary, and every
      // field has an obvious safe reading. Stored as well as applied so the
      // next title opens looking the same; a look somebody set once and had to
      // set again every episode would not be worth having.
      const style = normalizeSubtitleStyle(command.style)
      await applySubtitleStyle(style)
      const settings = readSettings()
      settings.subtitleStyle = style
      writeSettings(settings)
      const current = getSessionSnapshot()
      if (current) {
        pushSessionSnapshot({ ...current, settings: { ...current.settings, subtitleStyle: style } })
      }
      return
    }
    case 'set-subtitle-clearance': {
      // Only the one property moves: the rest of the look is as it was, and
      // re-pushing four properties on every bar reveal would make the
      // subtitle flicker. A value outside mpv's sub-pos range reads as "no
      // bar", which leaves the subtitles where the person put them.
      const percent = command.percent
      subtitleClearance =
        typeof percent === 'number' && Number.isFinite(percent) && percent > 0 && percent <= 150
          ? percent
          : null
      await player
        .set(
          'sub-pos',
          effectiveSubtitlePosition(storedSubtitleStyle().position, subtitleClearance)
        )
        .catch(() => {})
      return
    }
    case 'set-fit-mode':
      // Normalized rather than trusted: this is the IPC boundary, and an
      // unrecognized mode has an obvious safe reading (the default) instead of
      // being worth failing the call over.
      await applyFitMode(normalizeVideoFit(command.mode))
      return
    case 'set-video-scaling':
      await applyVideoScaling(normalizeVideoScaling(command.preset))
      return
    case 'set-anime4k': {
      const active = command.active === true
      // Remembered only when there was something to switch: a stale keypress
      // with the pack off must not decide how this title starts once the
      // pack is turned on.
      if ((await applyAnime4k(active)) && anime4kTitleId) {
        anime4kOverrides.set(anime4kTitleId, active)
      }
      return
    }
    case 'set-picture-control': {
      if (!isVideoPictureControl(command.control)) throw new Error('Invalid picture control.')
      const value = Number(command.value)
      if (!Number.isFinite(value)) throw new Error('Invalid picture value.')
      await applyPictureControl(command.control, value)
      return
    }
    case 'reset-picture-controls':
      await resetPictureSettings()
      return
    case 'frame-step':
      await player.command('frame-step')
      return
    case 'frame-back-step':
      await player.command('frame-back-step')
      return
    case 'set-ab-loop': {
      // "no" is mpv's own way of writing "not set" for these two properties —
      // NOT the number 0, which is a real, useful loop start a track record
      // scratch would want. Sending the pair together, always, is what stops
      // a loop starting on whichever half a click happened to set second (see
      // the PlayerCommand doc comment).
      const a = Number.isFinite(command.a) ? clamp(Number(command.a), 0, 86400) : 'no'
      const b = Number.isFinite(command.b) ? clamp(Number(command.b), 0, 86400) : 'no'
      await player.set('ab-loop-a', a)
      await player.set('ab-loop-b', b)
      return
    }
    case 'screenshot': {
      const savedPath = await saveScreenshot()
      return { path: savedPath }
    }
    default: {
      // Exhaustiveness: a new PlayerCommand variant must be handled here.
      const unhandled: never = command
      throw new Error(`Unsupported player command: ${JSON.stringify(unhandled)}`)
    }
  }
}

/** Indirection so this module does not import playbackSession.ts, which
 *  imports this one — see registerPlayerIpc's options. */
let subtitleCacheRootFn: () => string = () => ''
function subtitleCacheRoot(): string {
  return subtitleCacheRootFn()
}

function forwardUiEvent(event: PlayerUiEvent): void {
  // Both of these describe the overlay window itself, so they stop here rather
  // than going on to the main window, which has nothing to do with either.
  if (event.type === 'set-input-ready') {
    setOverlayInputReady(Boolean(event.ready))
    return
  }
  if (event.type === 'set-interactive') {
    // The window takes mouse input for the whole session (see playerWindow.ts's
    // INPUT note), so all that is decided here is the KEYBOARD: the controls
    // being revealed is the moment someone is reaching for the player, and the
    // keys should follow.
    //
    // Only while the app is the window being used, though. The controls also
    // reveal on a mouse move across whatever part of the video another
    // application is not currently covering, and taking the keyboard off that
    // application would be exactly the focus theft this design got rid of.
    // Left alone, the controls simply appear in the part of the picture that
    // is actually visible, which is the part being pointed at.
    if (event.interactive && appHasFocus() && !mainWindowUiOpen) focusPlayerOverlay()
    return
  }
  // The party panel renders in the MAIN window, whose web content the embedded
  // video child covers completely — DOM can never be composited over a child
  // window, so the panel is shown by REMOVING the video (hiding the child, and
  // the overlay's front with it) rather than by reordering windows. Audio
  // continues; the picture comes back when the panel closes. This applies to
  // any main-window UI reached from the player, not just this panel.
  //
  // mainWindowUiOpen holds that decision against everything else in this file
  // that shows the video: while the panel is up, the app is meant to win.
  //
  // Two events arrive here saying "the panel is open", and the difference
  // between them is the whole reason there are two. set-party-panel-open is the
  // overlay ASKING for a panel that is not open yet, so it goes on to the main
  // window to be acted on. party-panel-open is the main window REPORTING one
  // that already is, and it stops here — sending a report back to the window it
  // came from turns it into an instruction to re-open, and if the person closed
  // the panel while it was in flight that instruction arrives after they did
  // and re-opens it under them.
  if (event.type === 'party-panel-open' || (event.type === 'set-party-panel-open' && event.open)) {
    mainWindowUiOpen = true
    setEmbeddedVideoHidden(true)
    hidePlayerOverlayForMainUi()
    // The keyboard goes with the front: the person is about to use the panel.
    const mainWindow = getActiveWindow()
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.focus()
    // The report stops here. The command falls through to the main window,
    // which still has to actually open the panel the overlay asked for.
    if (event.type === 'party-panel-open') return
  }
  if (event.type === 'party-panel-closed') {
    mainWindowUiOpen = false
    // A held copy is not the panel's to show: revealHeldPlayer will.
    if (heldLoad) return
    setEmbeddedVideoHidden(false)
    showPlayerOverlayAfterMainUi()
    return
  }

  // Everything else belongs to the main window's own React state, which this
  // process cannot touch — hand it over verbatim.
  sendToRenderer(MEDIA_HUB_CHANNELS.playerUiEvent, event)
}

export interface RegisterPlayerIpcOptions {
  /** Directory external subtitle files are written to; the only place
   *  add-subtitle-file is permitted to read from. */
  subtitleCacheDir: () => string
}

export function registerPlayerIpc(options: RegisterPlayerIpcOptions): void {
  subtitleCacheRootFn = options.subtitleCacheDir

  handle<PlayerCommand, PlayerCommandResult>(
    MEDIA_HUB_CHANNELS.playerCommand,
    async (_event, command) => {
      if (!command || typeof command !== 'object' || typeof command.type !== 'string') {
        throw new Error('Invalid player command.')
      }
      if (!player.running) throw new Error('No title is currently playing.')
      const outcome = await runCommand(command)
      return { ...(outcome ?? {}), ok: true }
    }
  )

  handle<PlayerUiEvent, { ok: true }>(MEDIA_HUB_CHANNELS.playerUiEvent, async (_event, uiEvent) => {
    if (!uiEvent || typeof uiEvent !== 'object' || typeof uiEvent.type !== 'string') {
      throw new Error('Invalid player UI event.')
    }
    forwardUiEvent(uiEvent)
    return { ok: true }
  })

  // The overlay mounts after the session has already been established, so it
  // asks for the current state rather than waiting for the next change.
  handle<undefined, { session: PlayerSessionSnapshot | null; state: PlayerStatePatch }>(
    MEDIA_HUB_CHANNELS.playerSnapshot,
    async () => ({ session: sessionSnapshot, state: await currentState() })
  )
}

/** A full state read, for an overlay that has just mounted and has no patches
 *  yet. Everything is best-effort: a property that cannot be read right now is
 *  simply absent from the patch, which the overlay already treats as
 *  "unchanged". */
async function currentState(): Promise<PlayerStatePatch> {
  if (!player.running) return {}
  const [
    timePos,
    duration,
    paused,
    volume,
    speed,
    aid,
    sid,
    cache,
    audioDelay,
    subtitleDelay,
    subtitleSpeed
  ] = await Promise.all([
    player.get<number>('time-pos').catch(() => undefined),
    player.get<number>('duration').catch(() => undefined),
    player.get<boolean>('pause').catch(() => undefined),
    player.get<number>('volume').catch(() => undefined),
    player.get<number>('speed').catch(() => undefined),
    player.get('aid').catch(() => undefined),
    player.get('sid').catch(() => undefined),
    player.get<number>('demuxer-cache-duration').catch(() => undefined),
    // The timing too: an overlay reloaded after a crash otherwise reads
    // "On time" over a delay mpv is still applying, since the observers only
    // report the next change.
    player.get<number>('audio-delay').catch(() => undefined),
    player.get<number>('sub-delay').catch(() => undefined),
    player.get<number>('sub-speed').catch(() => undefined)
  ])
  const patch: PlayerStatePatch = {}
  if (typeof timePos === 'number') patch.timePos = timePos
  if (typeof duration === 'number') patch.duration = duration
  if (typeof paused === 'boolean') patch.paused = paused
  if (typeof volume === 'number') patch.volume = volume / 100
  if (typeof speed === 'number') patch.speed = speed
  if (aid !== undefined) patch.audioOrdinal = ordinalForMpvTrackId(aid)
  if (sid !== undefined) patch.subtitleOrdinal = ordinalForMpvTrackId(sid)
  if (typeof cache === 'number') patch.cacheAheadSeconds = cache
  if (typeof audioDelay === 'number') patch.audioDelay = audioDelay
  if (typeof subtitleDelay === 'number') patch.subtitleDelay = subtitleDelay
  if (typeof subtitleSpeed === 'number') patch.subtitleSpeed = subtitleSpeed
  Object.assign(patch, picturePatch(pictureSettings))
  // Read from this module, not from mpv: applyFitMode is the only writer of
  // either underlying property, so this value is the authority on which of the
  // three modes the pair currently represents.
  patch.fitMode = fitMode
  patch.tracks = await readTracks()
  // While hibernated mpv has no file, so most of the reads above come back
  // empty; the still is what an overlay opened now should show.
  if (restingFrame) patch.restingFrame = restingFrame
  return patch
}
