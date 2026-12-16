// Root of the player-overlay window — the transparent control surface layered
// over mpv's native video output.
//
// The page background MUST stay fully transparent: mpv renders underneath this
// window, not behind a video element inside it. Anything opaque here is a black
// rectangle over the film.
//
// Two structural behaviours live here rather than in the controls themselves,
// because they are about the window and not about any one control:
//
//  1. ALL POINTER INPUT IS OURS, controls showing or not. The embedded video
//     child underneath processes no mouse input at all (see mpv.ts's
//     bindSafetyKeys), so this window is never click-through: the surface
//     handlers below do click-to-pause and double-click-fullscreen even while
//     the controls are faded out, which is what keeps a stationary click on
//     an idle player meaning "pause" — the job mpv's own MBTN_LEFT binding
//     did when the video was a real window. That also makes the cursor ours
//     to manage: it hides with the controls (styles.surfaceIdle), since
//     nothing below this window will ever hide it for us.
//  2. NO SHOW/HIDE. The window stays up for the whole session and the controls
//     fade with CSS. Toggling a transparent window's visibility is what
//     produces the flicker Electron transparent overlays are known for on
//     Windows; measured this way, the overlay costs 0 dropped frames.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { PlayerWindowProvider, usePlayerWindow } from '@renderer/context/PlayerWindowContext'
import { usePartySync } from '@renderer/hooks/usePartySync'
import { usePlayerTracking, WATCHED_FRACTION } from '@renderer/hooks/usePlayerTracking'
import { PlayerSessionRail } from '@renderer/components/party/PlayerSessionRail'
import { Icon } from '@renderer/components/icons/Icon'
import {
  AUTOPLAY_NEXT_COUNTDOWN_SECONDS,
  MAX_PLAYER_VOLUME,
  PLAYER_VOLUME_STEP,
  nextAbLoopPoint
} from '@shared/media-hub/player'
import { skipWindowsFromChapters } from '@shared/media-hub/skipChapters'
import { upNextLeadSeconds, type NextEpisodeRef } from '@shared/media-hub/nextEpisode'
import type {
  PlayerChapter,
  PlayerSessionMedia,
  SubtitleLineChoice,
  SubtitleSyncOutcome,
  SubtitleSyncProblem
} from '@shared/media-hub/player'
import { subtitleProviderName } from '@shared/media-hub/subtitleProviders'
import type { SubtitleResult } from '@shared/media-hub/types'
import {
  DEFAULT_SUBTITLE_STYLE,
  effectiveSubtitlePosition,
  storedSubtitlePosition,
  isSubtitleStyleDefault,
  SUBTITLE_COLORS,
  SUBTITLE_POSITION_MAX,
  SUBTITLE_POSITION_MIN,
  SUBTITLE_SCALE_MAX,
  SUBTITLE_SCALE_MIN,
  SUBTITLE_SCALE_STEP,
  type SubtitleStyle
} from '@shared/media-hub/subtitleStyle'
import {
  DEFAULT_VIDEO_FIT,
  VIDEO_FIT_MODES,
  videoFitDescription,
  videoFitLabel
} from '@shared/media-hub/videoFit'
import {
  DEFAULT_VIDEO_PICTURE,
  VIDEO_PICTURE_CONTROLS,
  VIDEO_PICTURE_MAX,
  VIDEO_PICTURE_MIN
} from '@shared/media-hub/videoPicture'
import {
  VIDEO_SCALING_PRESETS,
  videoScalingDescription,
  videoScalingLabel
} from '@shared/media-hub/videoScaling'
import { anime4kModeLabel } from '@shared/media-hub/anime4k'
import { SETUP_PLACES, nameServices, type SetupService } from '@renderer/lib/setupPlaces'
import styles from './PlayerOverlayWindow.module.css'

const CONTROLS_IDLE_MS = 3200
/** Online subtitle rows shown before "Show N more". The merge puts exact
 *  matches and the free providers first, so the top five are the ones
 *  worth a click; the rest are a press away. */
const ONLINE_SUBTITLE_ROWS = 5
// A stable reference for "no chapters", rather than a fresh `[]` literal each
// render — `chapters` (below) feeds chapterSkipTimes's useMemo, and a new
// array identity every render (even one holding nothing) would invalidate
// that memo on every tick instead of only when the chapter list actually
// changes.
const EMPTY_CHAPTERS: PlayerChapter[] = []

/** How far into a chapter "previous chapter" still means the one before it
 *  rather than the start of this one — mpv's own chapter-seek-threshold
 *  default, and the behaviour of every CD player ever: a press within the
 *  first seconds is "I overshot", a press later is "take me back to the
 *  top of this one". */
const CHAPTER_RESTART_SECONDS = 5
/** With no credits marked for an episode (no chapters, no Aniskip entry), the
 *  Up next card goes up upNextLeadSeconds from the end instead of on the last
 *  frame — which people who close the player as the credits roll never
 *  reach. Anything shorter than this has no fallback card at all: the lead
 *  would be a real part of the episode. */
const UP_NEXT_FALLBACK_MIN_DURATION = 300
/** Scrub previews are bucketed so hovering along the bar reuses frames instead
 *  of asking for one per pixel.
 *  Three seconds apart: at five, a quick cut or a scene change between two
 *  frames was easy to skip past when hunting for a spot. Captures are only
 *  ever made for the bucket under the pointer (debounced, one at a time),
 *  so a finer grid costs nothing until someone hovers there. */
const THUMBNAIL_BUCKET_SECONDS = 3
const SCRUB_PREVIEW_WIDTH = 160
/** The subtitle timing steps, smallest first. One 0.25 s step was all there
 *  was, under a bare − and +: a subtitle from another copy of a film is
 *  often several seconds out, and nothing said which way was which. */
const SUBTITLE_DELAY_STEPS = [0.1, 1, 5] as const

/** What the timing control says about the delay mpv has applied. */
function subtitleTimingLabel(delay: number): string {
  if (Math.abs(delay) < 0.005) return 'On time'
  return `${Math.abs(delay).toFixed(Math.abs(delay) >= 10 ? 1 : 2)} s ${delay > 0 ? 'later' : 'earlier'}`
}

/** The speed note, for the frame-rate mix-ups auto sync corrects. */
function subtitleSpeedLabel(speed: number): string | null {
  if (Math.abs(speed - 1) < 0.0001) return null
  const known: Array<[number, string]> = [
    [25 / 23.976, 'made for a 25 fps copy'],
    [23.976 / 25, 'made for a 23.976 fps copy'],
    [25 / 24, 'made for a 25 fps copy'],
    [24 / 25, 'made for a 24 fps copy'],
    [24 / 23.976, 'made for a 24 fps copy'],
    [23.976 / 24, 'made for a 23.976 fps copy']
  ]
  const match = known.find(([value]) => Math.abs(value - speed) < 0.0001)
  return match
    ? `Speed corrected: these subtitles were ${match[1]}.`
    : `Speed ×${speed.toFixed(4)}.`
}

const SUBTITLE_SYNC_PROBLEMS: Record<SubtitleSyncProblem, string> = {
  'no-subtitle': 'Turn a subtitle on first.',
  embedded:
    'This subtitle came inside the video, so it is already timed for it. Auto sync is for subtitles downloaded below.',
  unreadable: 'Could not read this subtitle file.',
  'no-audio': 'There is no audio track to listen to.',
  'not-enough-audio':
    'Not enough of the film around here has downloaded yet. Try again in a minute.',
  'not-enough-talking':
    'Could not hear enough talking in the last few minutes. Try again after a scene with dialogue.',
  'subtitle-changed': 'The subtitle changed while listening. Press Auto sync again for this one.'
}

function subtitleSyncMessage(outcome: SubtitleSyncOutcome): string {
  if (!outcome.ok) return SUBTITLE_SYNC_PROBLEMS[outcome.problem]
  const timing = subtitleTimingLabel(outcome.delay)
  return `Lined up against ${outcome.linesHeard} lines: ${timing === 'On time' ? 'they were already on time' : `now shown ${timing}`}. If they drift later on, press Auto sync again.`
}

/** "in 12 s" / "20 s ago", for the line picker. */
function relativeLineTime(seconds: number): string {
  const rounded = Math.round(seconds)
  if (rounded === 0) return 'now'
  return rounded > 0 ? `in ${rounded} s` : `${-rounded} s ago`
}

type Menu =
  'audio' | 'subtitles' | 'fit' | 'scaling' | 'picture' | 'playback' | 'info' | 'anime4k' | null

/** What the overlay needs to know is set up, read from the settings snapshot.
 *  This window has no AppStateContext (and so no useServiceReadiness), so it
 *  reads the snapshot itself: on mount, and again as a menu that depends on
 *  it opens, since a service set up meanwhile in the main window should show
 *  here without a restart. */
interface OverlayReadiness {
  /** TorBox or a media server: something to fetch another copy from. */
  source: boolean
  anime4kInstalled: boolean
}

async function fetchOverlayReadiness(): Promise<OverlayReadiness | null> {
  const settings = await window.api?.mediaHub?.settings.get().catch(() => null)
  if (!settings) return null
  return {
    source: settings.torboxConnected === true || settings.mediaServerConnected === true,
    anime4kInstalled: settings.anime4k?.installed === true
  }
}

/** The overlay's own "requires ... to be set up" line, in its menu styling.
 *  RequiresSetup cannot be used here: it opens the control centre through
 *  useAppState, which only the main window has. */
function OverlaySetupLine({
  sentence,
  service,
  label,
  onSetUp
}: {
  sentence: string
  service: SetupService
  /** The button's text; "Set up <service>" when left out. */
  label?: string
  onSetUp: (service: SetupService) => void
}) {
  return (
    <div role="status" data-requires-setup={service}>
      <p className={styles.menuNote}>{sentence}</p>
      <button type="button" className={styles.menuItem} onClick={() => onSetUp(service)}>
        {label ?? `Set up ${SETUP_PLACES[service].name.replace(/^(a|an|the) /, '')}`}
      </button>
    </div>
  )
}

/** What the speed control offers. 1 is listed with the rest rather than being
 *  a separate "reset", because it is the value people come back to and hunting
 *  for a differently-shaped control to do it is worse. */
const SPEED_OPTIONS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2] as const

/** How far one press moves the audio offset. Matches the subtitle step above:
 *  the two corrections are the same job in opposite directions and should not
 *  behave differently. */
const AUDIO_DELAY_STEP = 0.05

/** Sleep-timer choices, in minutes. `0` is the end-of-episode option, which is
 *  not a duration at all — it waits for the file rather than the clock. */
const SLEEP_OPTIONS = [
  { minutes: 15, label: '15 minutes' },
  { minutes: 30, label: '30 minutes' },
  { minutes: 60, label: '1 hour' },
  { minutes: 0, label: 'End of episode' }
] as const

/** Where the bytes of the playing release come from, for the Info panel. */
const SOURCE_LABEL: Record<string, string> = {
  localcache: 'Local cache',
  lancache: 'LAN cache',
  mediaserver: 'Media server',
  torbox: 'TorBox'
}

function formatTime(totalSeconds: number): string {
  if (!Number.isFinite(totalSeconds) || totalSeconds < 0) return '0:00'
  const seconds = Math.floor(totalSeconds % 60)
  const minutes = Math.floor((totalSeconds / 60) % 60)
  const hours = Math.floor(totalSeconds / 3600)
  const mm = hours > 0 ? String(minutes).padStart(2, '0') : String(minutes)
  return `${hours > 0 ? `${hours}:` : ''}${mm}:${String(seconds).padStart(2, '0')}`
}

function PlayerControls() {
  const { session, state, command, ui, setInteractive } = usePlayerWindow()
  const [controlsVisible, setControlsVisible] = useState(true)
  const [menu, setMenu] = useState<Menu>(null)
  const [roomRailOpen, setRoomRailOpen] = useState(false)
  // Carries the title it was searched for. Without that, an autoplayed episode
  // opened the subtitle menu on the PREVIOUS episode's results and, because
  // the search short-circuits when results already exist, never looked for its
  // own.
  const [subtitleResults, setSubtitleResults] = useState<{
    key: string
    results: SubtitleResult[]
  } | null>(null)
  const [subtitleSearchError, setSubtitleSearchError] = useState<string | null>(null)
  const [readiness, setReadiness] = useState<OverlayReadiness | null>(null)
  const [pendingSubtitleId, setPendingSubtitleId] = useState<string | null>(null)
  // The online list shows a handful of rows until asked for the rest: twenty
  // release names in a popover is a wall. Keyed to the title, like the
  // results, so the next episode opens folded again.
  const [subtitleListExpandedFor, setSubtitleListExpandedFor] = useState<string | null>(null)
  // Auto sync's progress and last answer, and the "Sync to a line" list —
  // both keyed to the title, so the next one opens without them.
  const [subtitleSync, setSubtitleSync] = useState<{
    key: string
    phase: 'listening' | 'done' | 'failed'
    message: string
  } | null>(null)
  const [subtitleLinePicker, setSubtitleLinePicker] = useState<{
    key: string
    lines: SubtitleLineChoice[] | null
    /** The track the lines came from — sent back with the line chosen, so
     *  main refuses it if another subtitle is on by then. */
    track: string
    problem: string | null
    at: number
  } | null>(null)
  const nearestLineRef = useRef<HTMLButtonElement | null>(null)
  // The bottom bar's size and its inset from the window's bottom edge, as
  // measured, from which the subtitles' clearance is worked out at render.
  const [barGeometry, setBarGeometry] = useState<{ height: number; inset: number } | null>(null)
  // A drag of the on-picture subtitle handle is in progress.
  const [draggingSubtitles, setDraggingSubtitles] = useState(false)
  const [viewportHeight, setViewportHeight] = useState(() => window.innerHeight)
  const controlsRef = useRef<HTMLDivElement | null>(null)
  const [preview, setPreview] = useState<{
    x: number
    time: number
    url: string | null
    chapterTitle: string | null
  } | null>(null)
  const [countdown, setCountdown] = useState(AUTOPLAY_NEXT_COUNTDOWN_SECONDS)
  const [countdownFor, setCountdownFor] = useState<string | null>(null)
  // Which card's countdown has been called off by a hover. Cancelled rather
  // than paused: somebody who reached for the card wants the episode to stop
  // advancing on its own, and having it resume the moment the pointer leaves
  // would be the countdown they were trying to escape.
  const [countdownCancelledFor, setCountdownCancelledFor] = useState<string | null>(null)
  // Which episode's end-of-episode Up next card was waved off with Keep
  // watching. Keyed like the countdown, so the next episode offers it again.
  const [upNextDismissedFor, setUpNextDismissedFor] = useState<string | null>(null)
  // A wall-clock deadline, or 'episode' for "stop when this file ends".
  const [sleep, setSleep] = useState<{ at: number } | 'episode' | null>(null)
  const [sleepRemaining, setSleepRemaining] = useState(0)
  // Keyed to the title it was set on, the same idiom mediaKey drives skipTimes
  // and subtitleResults by — not because staying accurate matters as much
  // here, but because it MUST agree with what main just did: mpv keeps
  // ab-loop-a/b across loadfile like it keeps volume, so startPlayerSession
  // resets both to "no" on every title change (see playerBridge.ts). A key
  // that disagreed with that reset would show a loop as still armed over a
  // title mpv has already stopped looping.
  const [abLoop, setAbLoop] = useState<{ key: string; a: number; b: number | null } | null>(null)
  const idleTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const paused = state.paused ?? true
  const timePos = state.timePos ?? 0
  const duration = state.duration ?? session?.tracks?.durationSeconds ?? 0
  const audioTracks = session?.tracks?.audio ?? []
  const subtitleTracks = session?.tracks?.subtitle ?? []
  const buffering = state.bufferingForCache === true
  const volume = state.volume ?? 1
  // Shown as a percentage rather than the 0-2 the command speaks: the number
  // only means anything against the 100% that is the film's own level, which
  // is the line the slider can now be pushed past.
  const volumePercent = Math.round(volume * 100)
  const volumeBoosted = volume > 1
  const media = session?.media ?? null
  // Main owns this, and pushes it — the overlay never guesses, so the label
  // stays right across a title change or a remount.
  const fitMode = state.fitMode ?? DEFAULT_VIDEO_FIT
  const videoScaling = state.videoScaling ?? 'auto'
  // Absent until main has applied it once per session; the control is not
  // drawn at all until then, and not at all when the pack is off in Settings.
  const anime4k = state.anime4k
  const anime4kActive = anime4k?.active === true

  // --- What is set up ---------------------------------------------------------
  // Null until the first read answers: nothing is gated before then, so a
  // control never flashes a notice it then takes back.
  useEffect(() => {
    let current = true
    const read = (): void => {
      void fetchOverlayReadiness().then((next) => {
        if (current && next) setReadiness(next)
      })
    }
    read()
    // Back from the main window's Settings (a pack removed, a key added):
    // the controls follow what was changed there.
    window.addEventListener('focus', read)
    return () => {
      current = false
      window.removeEventListener('focus', read)
    }
  }, [])
  useEffect(() => {
    if (menu !== 'playback' && menu !== 'anime4k') return
    let current = true
    void fetchOverlayReadiness().then((next) => {
      if (current && next) setReadiness(next)
    })
    return () => {
      current = false
    }
  }, [menu])
  // The setup place opens in the MAIN window: main brings it forward, and
  // the main window steps the picture aside while the control centre is up.
  const openSetup = useCallback((service: SetupService) => {
    const place = SETUP_PLACES[service]
    setMenu(null)
    void window.api?.mediaHub?.window
      ?.openControlCentre(
        place.anchor ? { section: place.section, anchor: place.anchor } : { section: place.section }
      )
      .catch(() => {})
  }, [])
  const sourceMissing = readiness !== null && !readiness.source
  // Anime4K starts on for anime (anime4kStartsActive), so that is where the
  // missing pack is worth saying; the toggle itself stays undrawn until the
  // pack is on disk.
  const anime4kMissing =
    media?.kind === 'anime' && readiness !== null && !readiness.anime4kInstalled
  // The player's own state says the pack was applied this session; the
  // latest settings read can say it has since been removed (Settings →
  // Remove), and then the toggle would switch on files that are gone.
  const anime4kAvailable =
    anime4k?.available === true && (readiness === null || readiness.anime4kInstalled)
  const pictureSettings = {
    brightness: state.brightness ?? DEFAULT_VIDEO_PICTURE.brightness,
    contrast: state.contrast ?? DEFAULT_VIDEO_PICTURE.contrast,
    saturation: state.saturation ?? DEFAULT_VIDEO_PICTURE.saturation,
    gamma: state.gamma ?? DEFAULT_VIDEO_PICTURE.gamma
  }
  const pictureAdjusted = Object.values(pictureSettings).some((value) => value !== 0)
  const speed = state.speed ?? 1
  const chapters = state.chapters ?? EMPTY_CHAPTERS
  const currentChapter = state.chapter ?? -1
  const chapterRanges = useMemo(
    () =>
      duration > 0
        ? chapters
            .map((chapter, index) => ({
              ...chapter,
              index,
              start: Math.max(0, Math.min(duration, chapter.time)),
              end: Math.max(0, Math.min(duration, chapters[index + 1]?.time ?? duration))
            }))
            .filter((chapter) => chapter.end > chapter.start)
        : [],
    [chapters, duration]
  )
  // Where the previous/next chapter buttons would land from here. Seeks go
  // through seekTo like the arrow keys do — not a chapter command to mpv —
  // so a party's host carries its guests along with a chapter jump exactly
  // as with any other seek. Both targets are found by POSITION relative to
  // the chapter now playing, never by a time threshold on the marks
  // themselves: a mark 0.4s ahead of the playhead is still the next
  // chapter, and a threshold that skipped it would jump two chapters at
  // once. "Now playing" is mpv's own `chapter` index where it has one —
  // after a seek to a mark, mpv can report time-pos a few milliseconds
  // SHORT of it for a tick while already counting the chapter as current,
  // and a scan by time would offer the mark just landed on as "next" — and
  // a scan by time only when mpv has not said (chapter -1, or a mark
  // chapterRanges dropped). `next` is simply the chapter after the current
  // one (the first chapter, from before any); `previous` is this chapter's
  // start once past CHAPTER_RESTART_SECONDS, else the one before — and from
  // inside the first chapter, or before any chapter at all, the top of the
  // title.
  const chapterTargets = useMemo(() => {
    if (!chapterRanges.length) return null
    let currentIndex = chapterRanges.findIndex((chapter) => chapter.index === currentChapter)
    if (currentIndex === -1) {
      chapterRanges.forEach((chapter, index) => {
        if (chapter.start <= timePos) currentIndex = index
      })
    }
    const next = chapterRanges[currentIndex + 1] ?? null
    const current = currentIndex >= 0 ? chapterRanges[currentIndex] : null
    const restart = current ? current.start : 0
    const previous =
      timePos - restart > CHAPTER_RESTART_SECONDS
        ? { time: restart, title: current?.title ?? '' }
        : currentIndex > 0
          ? {
              time: chapterRanges[currentIndex - 1].start,
              title: chapterRanges[currentIndex - 1].title
            }
          : restart > 0
            ? { time: 0, title: '' }
            : null
    return {
      next: next ? { time: next.start, title: next.title } : null,
      previous
    }
  }, [chapterRanges, currentChapter, timePos])
  const audioDelay = state.audioDelay ?? 0
  // Observed off mpv, not kept here: a new title or a new subtitle file
  // resets mpv's timing, and auto sync sets it from main.
  const subtitleDelay = state.subtitleDelay ?? 0
  const subtitleSpeed = state.subtitleSpeed ?? 1
  const subtitleStyle = session?.settings.subtitleStyle ?? DEFAULT_SUBTITLE_STYLE
  const subtitleStyled = !isSubtitleStyleDefault(subtitleStyle)
  const nightMode = session?.settings.nightModeEnabled === true

  // One identity for the title on screen, used by everything below that has to
  // belong to a title rather than to the session. Autoplay keeps this whole
  // component mounted across an episode change, so anything cached without a
  // key here follows the viewer into the next episode.
  const mediaKey = media
    ? `${media.id}:${media.seasonNumber ?? ''}:${media.episodeNumber ?? ''}`
    : ''

  const party = usePartySync({
    timePos,
    duration,
    paused,
    cacheAheadSeconds: state.cacheAheadSeconds ?? 0,
    bufferSeconds: session?.settings.bufferSeconds ?? 3,
    command
  })
  const locked = party.following && !party.canControl

  const tracking = usePlayerTracking({
    media,
    timePos,
    duration,
    playing: !paused,
    volume,
    onMarkWatched: useCallback(() => ui({ type: 'mark-watched' }), [ui])
  })

  // The post-play card, derived rather than stored — there is no state here
  // that main is not already the authority on, and storing a copy would only
  // create a second one to keep in step.
  //
  // A party FOLLOWER never gets the card, whatever the setting says: the host
  // owns what plays in a room, and a follower that advanced on its own would
  // leave the party watching two different episodes with no way back. The host
  // does get it — startPartyPlayback on the main-window side announces whatever
  // it starts, so the room follows along exactly as it would from a click.
  // The percentage the playhead is at now that the file has ended, when that
  // is well short of the runtime — the "ended early" card's whole subject.
  // Derived, not stored: mpv holds the playhead where the bytes ran out
  // (--keep-open), so the figure is simply read off the clock for as long as
  // eof-reached stays true, and it clears itself as the next file opens.
  const endedEarlyAt =
    state.eofReached === true && duration > 0 && timePos / duration < WATCHED_FRACTION
      ? Math.round((timePos / duration) * 100)
      : null

  // The next episode, whenever the card may offer one. Not tied to the file
  // having ended: the card also goes up with the credits (cardNext, below),
  // and both moments answer to the same three rules.
  const upNext: NextEpisodeRef | null =
    !party.following &&
    // A sleep timer set to "end of episode" is somebody saying this is the
    // last one. Offering the next one anyway — and starting it on a countdown
    // — would be the app overruling that.
    sleep !== 'episode' &&
    session?.settings.autoplayNextEnabled !== false
      ? (session?.nextUp ?? null)
      : null
  const upNextKey = upNext ? `${media?.id ?? ''}:${upNext.season}:${upNext.episode}` : null
  // The control bar's own Next episode button answers to fewer rules than the
  // card: a press is somebody asking for the next one, so neither the autoplay
  // setting nor an end-of-episode sleep timer (both about the app starting it
  // unasked) stands in the way. Only a party follower goes without — the host
  // decides what the room watches.
  const barNext: NextEpisodeRef | null = !party.following ? (session?.nextUp ?? null) : null
  const barNextKey = barNext ? `${media?.id ?? ''}:${barNext.season}:${barNext.episode}` : null

  const autoplay: NextEpisodeRef | null =
    state.eofReached === true &&
    // A stream that stopped short is not the end of the episode, and the
    // card that belongs to it is the resume card, not the next-episode one.
    endedEarlyAt === null
      ? upNext
      : null
  const autoplayKey = autoplay ? upNextKey : null

  // Restart the countdown when the card changes subject, adjusted during render
  // rather than in an effect — the same pattern SidebarNavigation uses for its
  // route-keyed state, and the reason this component holds a key alongside the
  // number instead of resetting it from a useEffect.
  if (countdownFor !== autoplayKey) {
    setCountdownFor(autoplayKey)
    setCountdown(AUTOPLAY_NEXT_COUNTDOWN_SECONDS)
  }

  // Which card has already been acted on. Needed because `eofReached` stays
  // true until the next file actually opens: without it, the tick below would
  // keep re-raising play-next for the whole time the next episode spends
  // resolving, which is a stream search rather than an instant cut.
  const [startedNextFor, setStartedNextFor] = useState<string | null>(null)
  const startNext = useCallback(
    (next: NextEpisodeRef, key: string) => {
      setStartedNextFor(key)
      tracking.savePositionNow()
      ui({ type: 'play-next', season: next.season, episode: next.episode })
    },
    [tracking, ui]
  )
  // Against upNextKey, not autoplayKey: Play next can be pressed from the
  // credits, and the file may then end before the next one has opened.
  // The bar's button shares the latch: both start the same episode.
  const startingNext =
    (upNextKey !== null && startedNextFor === upNextKey) ||
    (barNextKey !== null && startedNextFor === barNextKey)
  const countdownCancelled = autoplayKey !== null && countdownCancelledFor === autoplayKey

  // One tick per second while the card is up. The last tick starts the episode
  // rather than writing a zero somebody would see, and it goes through the same
  // call the Play now button makes, so there is only one way in.
  //
  // Both the count and the start happen INSIDE the timeout, never in the effect
  // body — an effect that sets state synchronously cascades a render, and the
  // countdown would run its whole length in a single frame.
  useEffect(() => {
    if (!autoplay || !autoplayKey || startingNext) return
    if (countdownCancelledFor === autoplayKey) return
    const timer = setTimeout(() => {
      if (countdown <= 1) startNext(autoplay, autoplayKey)
      else setCountdown(countdown - 1)
    }, 1000)
    return () => clearTimeout(timer)
  }, [autoplay, autoplayKey, countdown, startingNext, startNext, countdownCancelledFor])

  // A menu or an in-flight sync has to pin the controls open — otherwise the
  // idle timer closes the surface out from under someone mid-selection.
  // The post-play card pins too: its buttons must not fade (or lose the
  // cursor — see surfaceIdle) while someone is deciding.
  const pinned =
    menu !== null ||
    // A drag of the subtitle handle holds pointer capture; were the bar to
    // fade mid-drag the handle would unmount with it and the release would
    // never arrive, leaving the drag stuck on.
    draggingSubtitles ||
    party.syncing ||
    roomRailOpen ||
    autoplay !== null ||
    (state.eofReached === true && endedEarlyAt !== null)

  const revealControls = useCallback(() => {
    setControlsVisible(true)
    if (idleTimer.current) clearTimeout(idleTimer.current)
    idleTimer.current = setTimeout(() => setControlsVisible(false), CONTROLS_IDLE_MS)
  }, [])

  // Arms the idle countdown when this window is actually put on screen, not
  // when this tree mounts.
  //
  // The two are far apart: the window is created before `loadfile` so its
  // renderer has the load to boot in, and main does not show it until there is
  // a film to sit over (playerWindow.ts's revealPlayerOverlay). A countdown
  // armed at mount therefore ran during the wait, so on any cold stream slower
  // than CONTROLS_IDLE_MS the controls had already faded by the moment they
  // first became visible — the film starts and there is no bar.
  //
  // Main has to report it, tempting as `document.visibilityState` is. Measured
  // on Electron 39 with this window's exact webPreferences: it reads 'visible'
  // for the whole time the window is hidden and fires no visibilitychange when
  // the window is finally shown, so a renderer-side check would arm at mount
  // and never re-arm — the very bug it was meant to fix. See the
  // playerControlsShown channel for why the documented cure is not available.
  // A report that never arrives costs a bar that stays up until the mouse next
  // moves, which revealControls then arms in the ordinary way — degraded, not
  // stuck, which is the right way round for a control surface.
  useEffect(() => {
    const unsubscribe = window.api?.mediaHub?.player?.onControlsShown?.(revealControls)
    return () => {
      unsubscribe?.()
      if (idleTimer.current) clearTimeout(idleTimer.current)
    }
  }, [revealControls])

  // The window takes mouse input for the whole session; what this reports is
  // the reveal edge, which main uses to decide when the KEYBOARD should
  // follow the controls (playerBridge's set-interactive handling).
  useEffect(() => {
    setInteractive(controlsVisible || pinned)
  }, [controlsVisible, pinned, setInteractive])

  // Every seek goes through the party-aware path: a host-coordinated handshake
  // when hosting, a plain broadcast otherwise, a no-op when locked.
  const seekTo = useCallback(
    (seconds: number) => {
      if (locked) return
      party.seekTo(Math.max(0, Math.min(seconds, duration || seconds)))
    },
    [locked, party, duration]
  )

  // Volume nudges work off an optimistic ref rather than reading `volume`
  // straight from state: mpv's property observations reach this window on a
  // 120ms flush timer (playerBridge's STATE_FLUSH_MS), so a held key would
  // read the same stale value several presses running and crawl. Writing the
  // ref as each command goes out makes presses compound; the mirror effect
  // puts mpv's own answer back whenever one lands, so nothing drifts.
  const volumeRef = useRef(volume)
  useEffect(() => {
    volumeRef.current = volume
  }, [volume])

  // Not gated on `locked` like seeking and pausing are: volume is this
  // machine's business, not the party's, so there is no host to defer to.
  const nudgeVolume = useCallback(
    (delta: number) => {
      const next = Math.min(MAX_PLAYER_VOLUME, Math.max(0, volumeRef.current + delta))
      // Rounded because 0.05 steps do not land on clean multiples in binary
      // floating point, and this number is shown as a percentage.
      const rounded = Math.round(next * 100) / 100
      volumeRef.current = rounded
      void command({ type: 'set-volume', volume: rounded })
    },
    [command]
  )

  // Current point, or none — derived from `abLoop` rather than read off it
  // directly, so a title change (mediaKey moves on) reads as no loop set
  // without a second effect to clear it. See the state declaration.
  const abLoopForMedia = abLoop?.key === mediaKey ? abLoop : null

  // One button cycles through the whole shape: set A, set B (which is also
  // the moment mpv actually starts looping — see PlayerCommand's
  // set-ab-loop doc comment), clear. Not gated on `locked` like seeking —
  // this command travels through the same party-lock question seeking does,
  // but a loop is a personal scrubbing aid, not a transport action the room
  // needs to agree on, so it stays local like volume does.
  const cycleAbLoop = useCallback(() => {
    // The ordering logic lives in shared/media-hub/player.ts, tested there —
    // this is just applying whatever it decides, both locally and to mpv.
    const next = nextAbLoopPoint(abLoopForMedia, timePos)
    setAbLoop(next ? { key: mediaKey, ...next } : null)
    void command({ type: 'set-ab-loop', a: next?.a ?? null, b: next?.b ?? null })
  }, [abLoopForMedia, command, mediaKey, timePos])

  const takeScreenshot = useCallback(() => {
    void command({ type: 'screenshot' }).then((result) => {
      if (!result?.path) return
      ui({ type: 'notify', tone: 'success', message: `Saved screenshot: ${result.path}` })
    })
  }, [command, ui])

  // The other half of the volume decision main begins by resetting every
  // title to 100%: one being RESUMED comes back at the volume it was left
  // at, since a title left partway through is exactly the one whose boost
  // was set for a reason. No bookmark, or one with no volume recorded, and
  // there is nothing to apply — the reset already stands.
  useEffect(() => {
    if (tracking.resumeVolume === null) return
    void command({ type: 'set-volume', volume: tracking.resumeVolume })
    tracking.consumeResumeVolume()
  }, [tracking, command])

  // Apply the saved resume position once the title is playing. Seeks are
  // in-place now, so this no longer waits for a buffering gate the way the
  // <video> path had to. Never applied while following a party — the host owns
  // the position there.
  useEffect(() => {
    if (tracking.resumeSeconds === null || !duration || party.following) return
    seekTo(tracking.resumeSeconds)
    tracking.consumeResume()
  }, [tracking, duration, party.following, seekTo])

  // Saving on pause matters more than it looks: closing the player is the most
  // common way a session ends, and people very often pause first.
  const wasPausedRef = useRef(paused)
  useEffect(() => {
    if (paused && !wasPausedRef.current) tracking.savePositionNow()
    wasPausedRef.current = paused
  }, [paused, tracking])

  // How far through, kept somewhere a callback can read it WITHOUT depending
  // on it. closePlayer needs the figure at the arbitrary moment somebody
  // presses the button; closing over `timePos` instead would give it a new
  // identity roughly eight times a second, and the sleep timer that depends on
  // it would clear its own timeout before it could ever fire. Declared above
  // the end-of-file effect, which reads it for the same reason.
  const progressRef = useRef(0)
  useEffect(() => {
    progressRef.current = duration > 0 ? Math.round((timePos / duration) * 100) : 0
  }, [timePos, duration])

  // Natural end of file. mpv reports it as a property rather than an element
  // event, but the consequence is the same as the old onEnded.
  //
  // Skipped when the 80% auto-mark already fired for this title, which on any
  // ordinary completion it has — reaching the end means crossing 80% on the
  // way. Both paths raise the same mark-watched, and that used to be harmless
  // because the watch-history write was an upsert. It is not harmless now:
  // marking watched also APPENDS a play, so a single viewing was recorded
  // twice, inflating the history and the stats and making one watch look like
  // a rewatch.
  //
  // The guard is on the flag rather than on the event, so the case it exists
  // for still works: a title short enough or seeked past such that 80% never
  // fired is still marked at the end.
  //
  // "The end" has to mean the end of the FILM, though, not merely the end of
  // the bytes. A stream that stops short — the cache starved, a debrid link
  // that went cold — also arrives here as eof-reached, and marking that
  // watched recorded a film as finished at the point it broke, pushed that
  // to every tracking service, and told the close that followed it could
  // delete the very cache a resume would have played from. So the position
  // is asked as well: an end of file with the playhead nowhere near the end
  // is a broken stream, and is left exactly as it was found.
  useEffect(() => {
    if (state.eofReached !== true) return
    tracking.savePositionNow()
    if (tracking.markedWatched()) return
    // Not the end of the film: nothing is marked, and the "ended early"
    // card (endedEarlyAt above) offers the way back in instead of the
    // last frame sitting there as if the credits had rolled.
    if (progressRef.current < WATCHED_FRACTION * 100) return
    ui({ type: 'mark-watched' })
  }, [state.eofReached, tracking, ui])

  const resumeTitle = useCallback(() => {
    tracking.savePositionNow()
    ui({ type: 'resume-title' })
  }, [tracking, ui])

  // Saves BEFORE raising the stop, not only via usePlayerTracking's teardown
  // effect — same explicit call the pause and end-of-file paths above already
  // make, and here it also fixes an ordering problem. `stop-playback` reaches
  // the main window through main (two hops), where it clears playbackMedia;
  // the detail page re-reads its resume bookmarks off that transition to draw
  // each episode tile's "N min left" sliver. Starting the one-hop save first
  // means it has landed by the time that re-read is even issued, so closing
  // partway through an episode leaves a tile that reflects it. Teardown's own
  // save stays as the backstop for the paths that never come through here
  // (the window being destroyed outright).
  const closePlayer = useCallback(() => {
    tracking.savePositionNow()
    // The one transition the scrobble effect above cannot observe: the window
    // is going away, so there is no later render to notice it in.
    if (media) {
      ui({ type: 'scrobble', action: 'stop', progress: progressRef.current, media })
    }
    ui({ type: 'stop-playback', watched: tracking.markedWatched() })
  }, [tracking, ui, media])

  /** Applies a partial change over the style in force, as one command. */
  const applySubtitleStyle = useCallback(
    (patch: Partial<SubtitleStyle>) => {
      void command({ type: 'set-subtitle-style', style: { ...subtitleStyle, ...patch } })
    },
    [command, subtitleStyle]
  )

  // --- Subtitles clear of the bar, and draggable ---------------------------
  //
  // While the bottom bar is open, subtitles in the bottom half rise by its
  // height so they keep their gap above it, and go back when it fades; ones
  // in the top half stay where they are (effectiveSubtitlePosition). Kept
  // during a drag of the handle, so what is dragged is the gap above the bar
  // and the text does not jump on grab. Suspended while the Subtitles menu is
  // open, where the Height slider must show the stored position.
  useEffect(() => {
    const onResize = (): void => setViewportHeight(window.innerHeight)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])
  // The bar is measured whenever its size changes (a notice line appearing,
  // a font loading), never by a read during render; its inset from the
  // window's bottom edge is a CSS margin, so the two together place its top
  // at any window height without measuring again.
  useEffect(() => {
    const bar = controlsRef.current
    if (!bar || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      const rect = bar.getBoundingClientRect()
      setBarGeometry({ height: rect.height, inset: window.innerHeight - rect.bottom })
    })
    observer.observe(bar)
    return () => observer.disconnect()
  }, [])
  const barOpen = controlsVisible || pinned
  const liftSuspended = menu === 'subtitles'
  // A whole percent below the bar's top edge: mpv places the baseline at
  // sub-pos and keeps its own small margin above that, so one percent of
  // clearance reads as a clear gap rather than a touch.
  const subtitleClearance = ((): number | null => {
    if (!barOpen || liftSuspended || !barGeometry) return null
    const barTop = viewportHeight - barGeometry.inset - barGeometry.height
    const percent = Math.floor((barTop / viewportHeight) * 100) - 1
    return percent > 0 ? percent : null
  })()
  useEffect(() => {
    void command({ type: 'set-subtitle-clearance', percent: subtitleClearance })
  }, [command, subtitleClearance])

  // Where the subtitles are on screen right now, for the handle. mpv's
  // sub-pos is the baseline's height as a percentage of the window; it keeps
  // a margin of 22 units on a 720-unit-tall window above the bottom, and a
  // default line is 55 units tall, scaled by the chosen size. Two lines'
  // worth of band is the shape of a subtitle, not a measurement of one.
  const shownPosition = effectiveSubtitlePosition(subtitleStyle.position, subtitleClearance)
  const subtitleBaselinePx = (viewportHeight * shownPosition) / 100 - (viewportHeight * 22) / 720
  const subtitleBandPx = Math.max(28, ((viewportHeight * 55) / 720) * subtitleStyle.scale * 2)
  const dragStart = useRef<{ y: number; shown: number } | null>(null)
  const dragFrame = useRef<number | null>(null)
  const pendingPosition = useRef<number | null>(null)
  const pushPosition = useCallback(
    (position: number) => {
      pendingPosition.current = position
      if (dragFrame.current !== null) return
      dragFrame.current = requestAnimationFrame(() => {
        dragFrame.current = null
        if (
          pendingPosition.current !== null &&
          pendingPosition.current !== subtitleStyle.position
        ) {
          applySubtitleStyle({ position: pendingPosition.current })
        }
      })
    },
    [applySubtitleStyle, subtitleStyle.position]
  )
  const onHandlePointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return
      event.stopPropagation()
      event.currentTarget.setPointerCapture(event.pointerId)
      // The drag works in where the text is on screen, not the stored
      // number: the pointer moves the text, and storedSubtitlePosition works
      // out which stored Height (and which anchor) puts it there.
      dragStart.current = { y: event.clientY, shown: shownPosition }
      setDraggingSubtitles(true)
    },
    [shownPosition]
  )
  const onHandlePointerMove = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const start = dragStart.current
      if (!start) return
      const delta = ((event.clientY - start.y) / viewportHeight) * 100
      pushPosition(storedSubtitlePosition(start.shown + delta, subtitleClearance))
    },
    [pushPosition, subtitleClearance, viewportHeight]
  )
  const onHandlePointerUp = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    if (!dragStart.current) return
    dragStart.current = null
    event.currentTarget.releasePointerCapture(event.pointerId)
    setDraggingSubtitles(false)
  }, [])
  const onHandleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      const step = event.key === 'ArrowUp' ? -1 : event.key === 'ArrowDown' ? 1 : 0
      if (!step) return
      event.preventDefault()
      event.stopPropagation()
      // A step of the text on screen, like the drag, so a press always moves
      // it the way the arrow points, across the middle included.
      const next = storedSubtitlePosition(shownPosition + step, subtitleClearance)
      // At an end (the bar's top, the minimum) nothing moves, and a Height
      // below the picture is left as it is rather than pulled up to 100.
      if (effectiveSubtitlePosition(next, subtitleClearance) === shownPosition) return
      applySubtitleStyle({ position: next })
    },
    [applySubtitleStyle, shownPosition, subtitleClearance]
  )

  // Tell the tracking services what is happening, on TRANSITIONS only.
  //
  // Simkl's scrobble endpoints are a state machine — start, pause, stop — not
  // a heartbeat, so this fires when the playing state or the title changes and
  // at no other time. A call per tick would be a request every few seconds for
  // the length of a film, for a service that wants three.
  //
  // A party FOLLOWER still scrobbles: they really are watching it, whoever
  // pressed play. What they must not do is act on the transition themselves,
  // and this does not — it only reports.
  const scrobbleState = useRef<{
    key: string
    playing: boolean
    media: PlayerSessionMedia
    /** How far through THAT title was, last time this ran. Kept because the
     *  live clock has already been replaced by the time an outgoing stop is
     *  sent — see the stop below. */
    progress: number
  } | null>(null)
  useEffect(() => {
    if (!media) return
    const key = `${media.id}:${media.seasonNumber ?? ''}:${media.episodeNumber ?? ''}`
    const previous = scrobbleState.current
    const playing = !paused && state.eofReached !== true
    if (previous?.key === key && previous.playing === playing) return

    // Progress is read off the live clock rather than stored, because the only
    // consumer of it is Simkl deciding whether a `stop` was "finished" or
    // "gave up" — and that is a question about where the person actually was.
    const progress = duration > 0 ? Math.round((timePos / duration) * 100) : 0

    // A title change stops the OUTGOING one before starting the new one, or
    // Simkl is left holding a scrobble for something that is no longer
    // playing. The stop carries the PREVIOUS media AND the previous progress:
    // by the time this runs, startPlayerSession has already cleared the old
    // session and loaded the new file, so the live clock reads the incoming
    // episode's near-zero position. Sending that would report the finished
    // title as abandoned — which is precisely the distinction the progress
    // figure exists to make.
    if (previous && previous.key !== key) {
      ui({
        type: 'scrobble',
        action: 'stop',
        progress: previous.progress,
        media: previous.media
      })
    }
    scrobbleState.current = { key, playing, media, progress }
    ui({ type: 'scrobble', action: playing ? 'start' : 'pause', progress, media })
    // timePos and duration are deliberately NOT dependencies: they change
    // every tick, and depending on them would turn this into the heartbeat it
    // exists not to be. They are read at the moment a transition happens,
    // which is the only moment their value is wanted.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [media, paused, state.eofReached, ui])

  // The sleep timer's clock. One tick per second while a deadline is set,
  // reaching zero by stopping playback through exactly the path the close
  // button uses — so the position is saved and the watch status settled the
  // same way, rather than the window simply vanishing.
  //
  // Both the count and the stop happen INSIDE the timeout, never in the effect
  // body: an effect that sets state synchronously cascades a render, and the
  // whole hour would elapse in one frame.
  useEffect(() => {
    if (sleep === null || sleep === 'episode') return
    const timer = setTimeout(() => {
      const remaining = Math.max(0, Math.round((sleep.at - Date.now()) / 1000))
      if (remaining <= 0) {
        setSleep(null)
        closePlayer()
        return
      }
      setSleepRemaining(remaining)
    }, 250)
    return () => clearTimeout(timer)
  }, [sleep, sleepRemaining, closePlayer])

  // The other half of the timer: "end of episode" waits for the file rather
  // than the clock. Autoplay is already suppressed for this case above, so
  // reaching the end here means there is genuinely nothing more to do.
  useEffect(() => {
    if (sleep !== 'episode' || state.eofReached !== true) return
    const timer = setTimeout(() => {
      setSleep(null)
      closePlayer()
    }, 0)
    return () => clearTimeout(timer)
  }, [sleep, state.eofReached, closePlayer])

  /** Arms, re-arms or cancels the timer. `minutes` of 0 is end-of-episode. */
  const setSleepTimer = useCallback((minutes: number | null) => {
    if (minutes === null) {
      setSleep(null)
      setSleepRemaining(0)
      return
    }
    if (minutes === 0) {
      setSleep('episode')
      setSleepRemaining(0)
      return
    }
    setSleep({ at: Date.now() + minutes * 60_000 })
    setSleepRemaining(minutes * 60)
  }, [])

  // A terminal failure. The old handler retried once on decode/network errors
  // because the live ffmpeg-to-<video> relay produced transient decode failures
  // a restart usually cleared. There is no relay and no restart now, so an
  // error here is real and is reported once.
  useEffect(() => {
    if (!state.error) return
    ui({ tone: 'error', type: 'notify', message: `Playback failed: ${state.error}` })
    closePlayer()
  }, [state.error, ui, closePlayer])

  // Real OS-level BrowserWindow fullscreen of the MAIN window, not the DOM
  // Fullscreen API and not this window — mpv's video window and this overlay
  // are both sized to the main window's content area, so it is the one that has
  // to change shape for anything to happen (see appIpc.ts).
  const [fullScreen, setFullScreen] = useState(false)
  const toggleFullscreen = useCallback(() => {
    window.api?.mediaHub?.window
      ?.toggleFullscreen()
      .then((result) => setFullScreen(result.fullScreen))
      .catch(() => {})
  }, [])

  // Read once on mount, then follow. Reading matters because the overlay is
  // created mid-session and can open into an already-fullscreen window;
  // following matters because Escape and F11 change the state without asking
  // this button first.
  useEffect(() => {
    const api = window.api?.mediaHub?.window
    if (!api) return
    api
      .isFullscreen()
      .then((result) => setFullScreen(result.fullScreen))
      .catch(() => {})
    return api.onFullscreenChange(({ fullScreen: next }) => setFullScreen(next))
  }, [])

  // Escape leaves fullscreen first, and only closes the title when there was no
  // fullscreen to leave — so one press is never both.
  //
  // The decision is asked of main rather than read from `fullScreen` above.
  // That state is accurate within a frame or two, but Escape is the key someone
  // presses when something has already gone wrong, and answering from a stale
  // cache could make it *enter* fullscreen instead. Anything that goes wrong on
  // the way still closes the player, because a dead Escape is the one outcome
  // that must not happen — see playerBridge's r3-stop for the same rule applied
  // when mpv's window holds the focus instead of this one.
  const handleEscape = useCallback(() => {
    const api = window.api?.mediaHub?.window
    if (!api) {
      closePlayer()
      return
    }
    api
      .exitFullscreen()
      .then(({ wasFullScreen }) => {
        if (!wasFullScreen) closePlayer()
      })
      .catch(() => closePlayer())
  }, [closePlayer])

  // Click the picture to play/pause; double-click it for fullscreen.
  //
  // The two gestures share a button, so the first click of a double-click is
  // indistinguishable from a single one until the second either arrives or
  // doesn't. This toggles immediately and lets the double-click handler put
  // playback back, rather than holding the toggle until a double-click is ruled
  // out. Deferring is the more obvious design and it cannot be made correct
  // here: the deadline it needs is the platform's double-click interval, which
  // is user-configurable (500ms by default on Windows) and not readable from a
  // renderer. Any fixed guess shorter than it fires the toggle before the
  // second click lands — so a plain double-click both pauses the film and goes
  // fullscreen — and any guess long enough to be safe is a visible lag on every
  // single click, which is the whole point of clicking the picture.
  //
  // Toggling twice leaves playback exactly where it started, costs one brief
  // pause during a gesture that is about to redraw the whole window anyway, and
  // stays coherent for a watch party: both toggles broadcast, so everyone ends
  // up in the same state rather than the host alone.
  //
  // Controls up or faded, this is THE click path: the window takes every
  // mouse event for the whole session (see this file's header), so a
  // stationary click on an idle player lands here and pauses — the embedded
  // video below processes no mouse input, and nothing else could act on it.
  const pausedBeforeClick = useRef(paused)
  const handleSurfaceClick = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      // The picture only. Clicks on the controls bar bubble up to here too, and
      // the play button toggling twice per press is not a subtle bug. Locked
      // party followers need no check — togglePlay already ignores them.
      if (event.target !== event.currentTarget) return
      // The second click of a double-click, which the handler below owns.
      if (event.detail > 1) return
      // Recorded before the toggle, so the undo below restores a state that was
      // read when nothing was in flight.
      pausedBeforeClick.current = paused
      party.togglePlay()
    },
    [party, paused]
  )

  // Same picture-only rule — this handler has always been on the surface, so
  // before that rule an impatient double-press on any control threw the window
  // into fullscreen.
  const handleSurfaceDoubleClick = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      if (event.target !== event.currentTarget) return
      // Undoes the toggle the first click of this pair already made: the
      // gesture was "fullscreen", not "pause, then fullscreen".
      //
      // setPaused, not another togglePlay. A toggle would have to work out what
      // to tell the rest of a watch party from the last observed `paused`, and
      // that reading may still be the pre-click one this soon after — in which
      // case peers are sent the action that already happened and stay paused
      // while this player resumes. Naming the target state cannot go stale.
      party.setPaused(pausedBeforeClick.current)
      toggleFullscreen()
    },
    [party, toggleFullscreen]
  )

  // Input that reached mpv's window instead of this one. Vestigial with the
  // embedded player — the video child processes no input and never holds
  // focus (see mpv.ts's bindSafetyKeys), and this window now takes every
  // mouse event itself — but the route stays wired: if some mpv build ever
  // does take an event, it lands in exactly the handlers a click here uses,
  // so the two can never drift apart on who is allowed to pause or on what
  // the party is told.
  //
  // The handlers are read from a ref rather than listed as dependencies:
  // usePartySync returns a fresh object every render, and re-subscribing an IPC
  // channel that often for a callback that changes nothing would be waste.
  const forwardedInput = useRef({ party, toggleFullscreen })
  useEffect(() => {
    forwardedInput.current = { party, toggleFullscreen }
  })
  useEffect(() => {
    const api = window.api?.mediaHub?.player
    if (!api?.onInput) return
    const unsubscribe = api.onInput(({ action }) => {
      const current = forwardedInput.current
      if (action === 'toggle-pause') current.party.togglePlay()
      else if (action === 'toggle-fullscreen') current.toggleFullscreen()
    })
    // Main forwards nothing until this says so, and goes back to driving mpv
    // itself once it is retracted — otherwise input would be handed to a window
    // that has not mounted this listener yet, or no longer has it, and vanish.
    // Retracting it also covers a React tree that unmounts on an error, since
    // effect cleanups still run in that case.
    ui({ type: 'set-input-ready', ready: true })
    return () => {
      ui({ type: 'set-input-ready', ready: false })
      unsubscribe()
    }
  }, [ui])

  useEffect(() => {
    function onKey(event: KeyboardEvent): void {
      if (event.key === ' ') {
        event.preventDefault()
        party.togglePlay()
      } else if (event.key === 'ArrowRight') {
        event.preventDefault()
        seekTo(timePos + 15)
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault()
        seekTo(timePos - 15)
      } else if (event.key === 'ArrowUp') {
        event.preventDefault()
        nudgeVolume(PLAYER_VOLUME_STEP)
      } else if (event.key === 'ArrowDown') {
        event.preventDefault()
        nudgeVolume(-PLAYER_VOLUME_STEP)
      } else if (event.key === 'PageUp' || event.key === 'PageDown') {
        // mpv's and Kodi's own binding: Page Up forward a chapter, Page Down
        // back one. Only consumed while there are chapters to move between;
        // otherwise the key is left to whatever else wants it.
        const target = event.key === 'PageUp' ? chapterTargets?.next : chapterTargets?.previous
        if (target) {
          event.preventDefault()
          seekTo(target.time)
        }
      } else if (event.key === 'f') {
        toggleFullscreen()
      } else if (event.key === 'Escape') {
        handleEscape()
      } else if (event.key === '.' && !locked) {
        event.preventDefault()
        void command({ type: 'frame-step' })
      } else if (event.key === ',' && !locked) {
        event.preventDefault()
        void command({ type: 'frame-back-step' })
      } else if (event.key === 's' || event.key === 'S') {
        takeScreenshot()
      } else if (event.key === 'i' || event.key === 'I') {
        setMenu((current) => (current === 'info' ? null : 'info'))
      } else if ((event.key === 'a' || event.key === 'A') && anime4kAvailable) {
        // Anime4K on/off, live. Only while the control is on screen too —
        // a key that silently did nothing would be worse than none.
        event.preventDefault()
        void command({ type: 'set-anime4k', active: !anime4kActive })
      }
      revealControls()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [
    party,
    seekTo,
    timePos,
    chapterTargets,
    nudgeVolume,
    toggleFullscreen,
    handleEscape,
    revealControls,
    locked,
    command,
    takeScreenshot,
    anime4kAvailable,
    anime4kActive
  ])

  // --- Skip intro/credits ---------------------------------------------------
  // Two independent sources feeding the same `skipTimes` state, one per kind:
  // anime asks Aniskip's community database (below), everything else reads
  // the file's OWN chapter marks (skipWindowsFromChapters) when a release
  // tags one usably — see that module's header for why a chapter mark is
  // trusted at all where a fuzzy guess would not be. Whichever source
  // applies to the kind on screen is the only one that ever writes here for
  // that title, so the two never race or disagree.
  //
  // Needs a real duration: Aniskip matches submissions by proximity to episode
  // length and 400s without it.
  // The latch remembers WHICH episode was fetched, not merely that something
  // was. As a bare boolean it never reset, so an autoplayed episode kept the
  // previous one's intro and credits timings and never asked for its own —
  // offering to skip to a timestamp from a different episode.
  const skipTimesFetchedFor = useRef('')
  const [skipTimes, setSkipTimes] = useState<{
    key: string
    intro?: { start: number; end: number }
    credits?: { start: number; end: number }
  } | null>(null)
  //
  // The length comes from the SESSION, not from the live clock.
  //
  // `duration` prefers mpv's observed value, which lags a title change: on an
  // autoplay the next episode's media arrives first and mpv reports its
  // duration a moment later, so a fetch keyed on the live value went out
  // carrying the PREVIOUS episode's length. Aniskip matches submissions by
  // proximity to that length, so the answer was a poor match rather than an
  // error — skip windows landing at times that belong to nothing — and the
  // latch then stopped it ever being asked again with the right number.
  //
  // The session's own tracks are read when the file is opened and pushed with
  // the snapshot, so this value belongs to the episode being asked about by
  // construction.
  const sessionDuration = session?.tracks?.durationSeconds ?? 0
  useEffect(() => {
    if (!media || media.kind !== 'anime' || !sessionDuration) return
    if (skipTimesFetchedFor.current === mediaKey) return
    skipTimesFetchedFor.current = mediaKey
    window.api?.mediaHub?.playback
      .skipTimes(media.id, media.episodeNumber ?? 1, Math.round(sessionDuration))
      .then((times) => setSkipTimes(times ? { ...times, key: mediaKey } : null))
      .catch(() => {})
  }, [media, mediaKey, sessionDuration])

  // Movies and series: no database to ask, so this reads the chapter list
  // mpv has already reported (`chapters`, above) rather than fetching
  // anything. A useMemo, not an effect+setState like the Aniskip fetch
  // above needs — nothing here is async, it is a pure function of state
  // already in hand, and computing it during render is what the "derived,
  // not stored" comment below is already doing for skipWindow itself. A
  // momentary empty `chapters` right after a title change (mpv has not
  // reported the new file's list yet) just yields null for an instant,
  // which reads correctly as "nothing to offer yet" rather than showing a
  // stale value the way carrying it in state across the gap could.
  const chapterSkipTimes = useMemo(() => {
    if (!media || media.kind === 'anime' || !sessionDuration || !chapters.length) return null
    const windows = skipWindowsFromChapters(chapters, sessionDuration)
    return windows ? { ...windows, key: mediaKey } : null
  }, [media, mediaKey, sessionDuration, chapters])
  // Derived, not stored: which skip window we are inside is a pure function of
  // the current position and the fetched times, and time-pos changes several
  // times a second — holding it in state would mean a setState per tick.
  // Null while a search for THIS title has not landed, which is what makes the
  // menu say "Searching…" rather than showing the last episode's list.
  const currentSubtitleResults = subtitleResults?.key === mediaKey ? subtitleResults.results : null
  const subtitleListExpanded = subtitleListExpandedFor === mediaKey
  const shownSubtitleResults =
    currentSubtitleResults && !subtitleListExpanded
      ? currentSubtitleResults.slice(0, ONLINE_SUBTITLE_ROWS)
      : currentSubtitleResults
  const hiddenSubtitleRows =
    (currentSubtitleResults?.length ?? 0) - (shownSubtitleResults?.length ?? 0)

  // Anime reads the Aniskip fetch above; everything else reads the
  // chapter-derived memo — see both sources' own comments for why they are
  // never both populated for the same title. Only counted while it still
  // belongs to the episode being played — the fetch for the next one is in
  // flight for a moment after it starts.
  const activeSkipTimes = media?.kind === 'anime' ? skipTimes : chapterSkipTimes
  const currentSkipTimes = activeSkipTimes?.key === mediaKey ? activeSkipTimes : null

  const skipWindow = ((): { kind: 'intro' | 'credits'; label: string; end: number } | null => {
    // Nothing left to skip to once the file has ended. Credits that run to
    // the last frame leave the playhead inside their window for good
    // (--keep-open holds it there), and the button used to sit under the
    // post-play card offering a seek to where the playhead already was.
    if (state.eofReached === true) return null
    const active = currentSkipTimes
    if (!active) return null
    const inWindow = (w?: { start: number; end: number }): boolean =>
      Boolean(w && timePos >= w.start && timePos < w.end)
    if (inWindow(active?.intro)) {
      return { kind: 'intro', label: 'Skip intro', end: active!.intro!.end }
    }
    if (inWindow(active?.credits)) {
      return { kind: 'credits', label: 'Skip credits', end: active!.credits!.end }
    }
    return null
  })()

  // The Up next card goes up with the credits rather than waiting for the end
  // of the file: that is when somebody chooses between sitting through them,
  // skipping to whatever follows them, and moving on — so Skip credits sits in
  // the card beside the next-episode button instead of floating on its own.
  // With no next episode to offer (a film, a finale, autoplay switched off)
  // there is no card, and the button stands alone the way Skip intro does.
  const creditsSkip = skipWindow?.kind === 'credits' && !locked ? skipWindow : null
  // Most TV releases carry no chapters, so there is no credits window to
  // raise the card on, and it used to wait for the file's very last frame.
  // The final minute stands in for the credits then. Not on anything short
  // enough for that minute to be a real part of it.
  const nearEndUnmarked =
    !currentSkipTimes?.credits &&
    state.eofReached !== true &&
    duration > UP_NEXT_FALLBACK_MIN_DURATION &&
    timePos >= duration - upNextLeadSeconds(duration) &&
    upNextKey !== null &&
    upNextDismissedFor !== upNextKey
  const cardNext = autoplay ?? (creditsSkip || nearEndUnmarked ? upNext : null)

  // --- Scrub-bar thumbnail previews ----------------------------------------
  // Only frames that came back are kept. A null was cached here too, so a
  // spot whose request was overtaken by a faster hover, or that was not
  // downloaded yet, stayed blank for the rest of the title.
  const thumbnailCache = useRef(new Map<string, string>())
  const scrubRequest = useRef(0)
  const scrubDebounce = useRef<ReturnType<typeof setTimeout> | null>(null)
  const handleScrubberHover = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      if (!duration) return
      const rect = event.currentTarget.getBoundingClientRect()
      const fraction = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width))
      const time = fraction * duration
      const x = Math.max(
        SCRUB_PREVIEW_WIDTH / 2,
        Math.min(rect.width - SCRUB_PREVIEW_WIDTH / 2, event.clientX - rect.left)
      )
      const bucket = Math.floor(time / THUMBNAIL_BUCKET_SECONDS) * THUMBNAIL_BUCKET_SECONDS
      // Keyed by title as well as by time bucket: mpv captures from whatever
      // file is open, so an autoplayed episode was served the previous one's
      // frames for every bucket it happened to share.
      const cacheKey = `${mediaKey}:${bucket}`
      const cached = thumbnailCache.current.get(cacheKey)
      const hoveredChapter = chapterRanges.find(
        (chapter) => time >= chapter.start && time < chapter.end
      )
      setPreview({
        x,
        time,
        url: cached ?? null,
        chapterTitle:
          hoveredChapter?.title || (hoveredChapter ? `Chapter ${hoveredChapter.index + 1}` : null)
      })
      if (cached !== undefined) return
      if (scrubDebounce.current) clearTimeout(scrubDebounce.current)
      const requestId = ++scrubRequest.current
      // A short debounce so a sweep along the bar asks only for where the
      // pointer settles. Each frame is a seek in one kept-open mpv (~50 ms),
      // not a process of its own, so this no longer needs to be long.
      scrubDebounce.current = setTimeout(() => {
        window.api?.mediaHub?.playback
          .thumbnail(bucket)
          .then((url) => {
            if (url) thumbnailCache.current.set(cacheKey, url)
            if (scrubRequest.current !== requestId) return
            setPreview((current) => (current ? { ...current, url } : current))
          })
          .catch(() => {})
      }, 60)
    },
    [chapterRanges, duration, mediaKey]
  )
  useEffect(
    () => () => {
      if (scrubDebounce.current) clearTimeout(scrubDebounce.current)
    },
    []
  )

  // --- Subtitles ------------------------------------------------------------
  const searchSubtitles = useCallback(async () => {
    setMenu('subtitles')
    if (!media) return
    if (subtitleResults?.key === mediaKey) return
    setSubtitleSearchError(null)
    // SubtitleDB needs nothing set up, so there is always something to
    // search; SubDL and OpenSubtitles join in when a key is held.
    try {
      const results = await window.api?.mediaHub?.subtitles.search(
        { id: media.id, type: media.kind, title: media.title },
        { season: media.seasonNumber, episode: media.episodeNumber }
      )
      setSubtitleResults({ key: mediaKey, results: results ?? [] })
    } catch (error) {
      // Only successful searches are cached, so a failure retries next time the
      // menu opens — the "connect a provider in Settings" recovery loop.
      setSubtitleSearchError(error instanceof Error ? error.message : 'Subtitle search failed.')
    }
  }, [media, mediaKey, subtitleResults])

  const applyOnlineSubtitle = useCallback(
    async (subtitle: SubtitleResult) => {
      setPendingSubtitleId(subtitle.id)
      try {
        // Writes the .srt and hands it to mpv via sub-add — no conversion, no
        // <track> element, no transcode restart.
        await window.api?.mediaHub?.subtitles.apply({
          provider: subtitle.provider,
          fileId: subtitle.fileId,
          downloadPath: subtitle.downloadPath
        })
      } catch (error) {
        ui({
          tone: 'error',
          type: 'notify',
          message: error instanceof Error ? error.message : 'Could not load that subtitle.'
        })
      } finally {
        setPendingSubtitleId(null)
        setMenu(null)
      }
    },
    [ui]
  )

  const nudgeSubtitleDelay = useCallback(
    (deltaSeconds: number) => {
      void command({ type: 'nudge-subtitle-delay', seconds: deltaSeconds })
    },
    [command]
  )

  const autoSyncSubtitles = useCallback(async () => {
    const key = mediaKey
    setSubtitleSync({
      key,
      phase: 'listening',
      message: 'Listening to the last few minutes of dialogue. The film keeps playing.'
    })
    setSubtitleLinePicker(null)
    try {
      const result = await command({ type: 'auto-sync-subtitles' })
      const outcome = result?.subtitleSync
      if (!outcome) throw new Error('Auto sync did not answer.')
      setSubtitleSync({
        key,
        phase: outcome.ok ? 'done' : 'failed',
        message: subtitleSyncMessage(outcome)
      })
    } catch (error) {
      setSubtitleSync({
        key,
        phase: 'failed',
        message: error instanceof Error ? error.message : 'Auto sync failed.'
      })
    }
  }, [command, mediaKey])

  // The line list belongs to one title AND one subtitle track: picking or
  // downloading another subtitle puts a different key here, which hides the
  // old list, so none of its lines can be clicked onto the new one.
  const linePickerKey = `${mediaKey}|${state.subtitleOrdinal ?? -1}`

  const toggleSubtitleLinePicker = useCallback(async () => {
    if (subtitleLinePicker?.key === linePickerKey) {
      setSubtitleLinePicker(null)
      return
    }
    const key = linePickerKey
    setSubtitleLinePicker({ key, lines: null, track: '', problem: null, at: timePos })
    try {
      const result = await command({ type: 'subtitle-lines' })
      setSubtitleLinePicker({
        key,
        lines: result?.subtitleLines ?? null,
        track: result?.subtitleLinesTrack ?? '',
        problem: result?.subtitleLinesProblem
          ? SUBTITLE_SYNC_PROBLEMS[result.subtitleLinesProblem]
          : result?.subtitleLines?.length
            ? null
            : 'No lines near here.',
        at: timePos
      })
    } catch (error) {
      setSubtitleLinePicker({
        key,
        lines: null,
        track: '',
        problem: error instanceof Error ? error.message : 'Could not read the lines.',
        at: timePos
      })
    }
  }, [command, linePickerKey, subtitleLinePicker, timePos])

  const syncSubtitleToLine = useCallback(
    async (line: SubtitleLineChoice, track: string) => {
      const key = mediaKey
      setSubtitleLinePicker(null)
      // `command` reports a refusal (another subtitle on by now) itself, and
      // answers undefined for it.
      const result = await command({ type: 'sync-subtitle-to-line', start: line.start, track })
      if (result) setSubtitleSync({ key, phase: 'done', message: 'Synced to that line.' })
    },
    [command, mediaKey]
  )

  // The list opens on the line nearest the playhead rather than at the top
  // of three minutes of dialogue.
  const linePickerLines =
    subtitleLinePicker?.key === linePickerKey ? subtitleLinePicker.lines : null
  useEffect(() => {
    if (linePickerLines?.length) nearestLineRef.current?.scrollIntoView({ block: 'center' })
  }, [linePickerLines])

  // --- Rooms activity -------------------------------------------------------
  // Main decides where this actually goes out (sharing is opt-in per room).
  // Cleared on unmount so closing the player takes the activity down with it.
  const activityRef = useRef({ timePos, paused, duration })
  useEffect(() => {
    activityRef.current = { timePos, paused, duration }
  }, [timePos, paused, duration])
  useEffect(() => {
    if (!media) return
    const publish = (): void => {
      window.api?.mediaHub?.rooms
        ?.setActivity({
          mediaId: media.id,
          kind: media.kind,
          title: media.title,
          poster: media.posterUrl,
          position: activityRef.current.timePos,
          // What lets a member's tooltip say "62% in" instead of only an
          // absolute clock reading. Omitted until mpv reports a real one.
          duration: activityRef.current.duration > 0 ? activityRef.current.duration : undefined,
          paused: activityRef.current.paused
        })
        .catch(() => {})
    }
    publish()
    const timer = setInterval(publish, 20_000)
    return () => {
      clearInterval(timer)
      window.api?.mediaHub?.rooms?.setActivity(null).catch(() => {})
    }
  }, [media])

  const activeSubtitleOrdinal = state.subtitleOrdinal ?? -1

  return (
    <div
      // surfaceIdle hides the cursor along with the controls. Ours to do now:
      // this window owns every mouse event, and the input-less video child
      // beneath it will never hide a cursor parked over the film.
      className={`${styles.surface} ${controlsVisible || pinned ? '' : styles.surfaceIdle}`}
      onMouseMove={revealControls}
      onClick={handleSurfaceClick}
      onDoubleClick={handleSurfaceDoubleClick}
    >
      {/* The paused frame, while the player rests with its file unloaded
          (main's playerRest.ts) and while it reopens. Drawn first, so every
          control sits on top of it, and inert, so a click still reaches the
          surface's play/pause like it would over the video. */}
      {state.restingFrame && (
        <img className={styles.restingFrame} src={state.restingFrame} alt="" aria-hidden />
      )}
      <PlayerSessionRail open={roomRailOpen} onClose={() => setRoomRailOpen(false)} />

      {/* Where am I in the show — season/episode and the episode's name,
          floating top-left, appearing and fading exactly with the bottom
          bar (same 220ms, same glass) so a mouse-wiggle answers the
          question and playback stays chrome-free otherwise. Episodic
          titles only: a film has no coordinates worth a badge. */}
      {media && (media.seasonNumber != null || media.episodeNumber != null) && (
        <div
          className={`${styles.episodeBadge} ${
            controlsVisible || pinned ? '' : styles.episodeBadgeHidden
          }`}
          aria-hidden={!(controlsVisible || pinned)}
        >
          <span className={styles.episodeBadgeCode}>
            {media.seasonNumber != null ? `S${media.seasonNumber}` : ''}
            {media.seasonNumber != null && media.episodeNumber != null ? ' · ' : ''}
            {media.episodeNumber != null ? `E${media.episodeNumber}` : ''}
          </span>
          {media.episodeTitle && (
            <span className={styles.episodeBadgeName}>{media.episodeTitle}</span>
          )}
        </div>
      )}
      {buffering && (
        <div className={styles.buffering} aria-live="polite">
          <span className={styles.spinner} aria-hidden="true" />
          <span>Buffering…</span>
        </div>
      )}

      {party.waitingNames && party.syncing && (
        <div className={styles.syncWait} aria-live="polite">
          {party.waitingNames.length
            ? `Waiting for ${party.waitingNames.join(', ')} to finish buffering…`
            : 'Starting together…'}
        </div>
      )}

      {/* Rendered outside the controls bar so it stays clickable without
          needing the mouse moved first. Stands down while the Up next card
          is showing: Skip credits is in the card then. */}
      {skipWindow && !locked && !cardNext && (
        <button type="button" className={styles.skipButton} onClick={() => seekTo(skipWindow.end)}>
          {skipWindow.label}
        </button>
      )}

      {/* Post-play. Outside the controls bar for the same reason the skip
          button is: it has to be usable without moving the mouse first, and it
          outlives the bar's idle fade. */}
      {state.eofReached === true && endedEarlyAt !== null && media && (
        <div className={styles.postPlay} role="dialog" aria-label="The stream ended early">
          <p className={styles.postPlayLabel}>The stream ended early</p>
          <p className={styles.postPlayTitle}>
            {media.title}
            {` — ${Math.round(endedEarlyAt)}% watched`}
          </p>
          <div className={styles.postPlayActions}>
            <button type="button" className={styles.postPlayPrimary} onClick={resumeTitle}>
              Resume
            </button>
            <button type="button" className={styles.postPlaySecondary} onClick={closePlayer}>
              Stop
            </button>
          </div>
        </div>
      )}

      {/* One card for both moments it is up — the credits and the end of the
          file — so it does not blink out and back as one becomes the other. */}
      {cardNext && upNextKey && (
        <div
          className={styles.postPlay}
          role="dialog"
          aria-label="Up next"
          // Pointer OR keyboard focus: somebody tabbing to the button is just
          // as much in the middle of deciding as somebody reaching for it.
          // Only once the countdown exists, though. During the credits there
          // is nothing to call off, and a hover then — pressing Skip credits
          // is one — must not cancel the countdown that follows it.
          onMouseEnter={autoplayKey ? () => setCountdownCancelledFor(autoplayKey) : undefined}
          onFocus={autoplayKey ? () => setCountdownCancelledFor(autoplayKey) : undefined}
        >
          <p className={styles.postPlayLabel}>Up next</p>
          <p className={styles.postPlayTitle}>
            {`S${String(cardNext.season).padStart(2, '0')}E${String(cardNext.episode).padStart(2, '0')}`}
            {cardNext.title ? ` — ${cardNext.title}` : ''}
          </p>
          <div className={styles.postPlayActions}>
            <button
              type="button"
              className={styles.postPlayPrimary}
              disabled={startingNext}
              onClick={() => {
                // From the credits the file has not ended, and on a short
                // episode the watched threshold may not have been crossed
                // yet. Moving on from the credits is having watched it.
                if (!autoplay) tracking.markWatchedNow()
                startNext(cardNext, upNextKey)
              }}
            >
              {/* The card stays up while the next episode resolves — it is a
                  stream search, not an instant cut — so it says what is
                  happening instead of offering a button that has already been
                  pressed. */}
              {startingNext
                ? 'Starting…'
                : !autoplay || countdownCancelled
                  ? 'Play next'
                  : `Play now (${countdown})`}
            </button>
            {/* Keyed so the two are different buttons to React: reusing one
                element would carry keyboard focus from Skip credits onto
                Stop as the file ends. */}
            {autoplay ? (
              <button
                key="stop"
                type="button"
                className={styles.postPlaySecondary}
                onClick={closePlayer}
              >
                Stop
              </button>
            ) : creditsSkip ? (
              <button
                key="skip"
                type="button"
                className={styles.postPlaySecondary}
                onClick={() => seekTo(creditsSkip.end)}
              >
                {creditsSkip.label}
              </button>
            ) : (
              <button
                key="dismiss"
                type="button"
                className={styles.postPlaySecondary}
                onClick={() => setUpNextDismissedFor(upNextKey)}
              >
                Keep watching
              </button>
            )}
          </div>
        </div>
      )}

      {/* The subtitles' own handle: an invisible band over where mpv is
          putting them, there with the bar. Grabbing the text drags it (the
          stored Height, so the next title keeps it); only the cursor and,
          mid-drag, a small readout show it is there. mpv draws the text
          itself, so this band is the only thing on the picture there is to
          take hold of. */}
      {barOpen && (
        <div
          className={styles.subtitleHandle}
          style={{ top: Math.max(0, subtitleBaselinePx - subtitleBandPx), height: subtitleBandPx }}
          role="slider"
          tabIndex={0}
          aria-label="Subtitle height — drag up or down"
          aria-valuemin={SUBTITLE_POSITION_MIN}
          aria-valuemax={SUBTITLE_POSITION_MAX}
          aria-valuenow={subtitleStyle.position}
          onPointerDown={onHandlePointerDown}
          onPointerMove={onHandlePointerMove}
          onPointerUp={onHandlePointerUp}
          onPointerCancel={onHandlePointerUp}
          onKeyDown={onHandleKeyDown}
          onClick={(event) => event.stopPropagation()}
          onDoubleClick={(event) => event.stopPropagation()}
        >
          {draggingSubtitles && (
            <span className={styles.subtitleHandleTag}>
              {`Subtitles · ${subtitleStyle.position}${
                subtitleStyle.position > 100 ? ' · below picture' : ''
              }`}
            </span>
          )}
        </div>
      )}

      <div
        ref={controlsRef}
        className={`${styles.controls} ${controlsVisible || pinned ? '' : styles.controlsHidden}`}
      >
        <div className={styles.title}>
          {media?.title ?? ''}
          {media?.episodeTitle ? ` — ${media.episodeTitle}` : ''}
          {party.notice && (
            <span className={styles.syncBadge}>
              {party.notice === 'synced'
                ? 'In sync'
                : party.notice === 'correcting'
                  ? 'Correcting sync…'
                  : 'Waiting for host sync…'}
            </span>
          )}
          {locked && <span className={styles.syncBadge}>Host is controlling playback</span>}
        </div>

        <div
          className={`${styles.scrubber} ${locked ? styles.scrubberLocked : ''}`}
          role="slider"
          aria-label="Seek"
          aria-valuemin={0}
          aria-valuemax={Math.round(duration)}
          aria-valuenow={Math.round(timePos)}
          tabIndex={0}
          onMouseMove={handleScrubberHover}
          onMouseLeave={() => setPreview(null)}
          onClick={(event) => {
            if (!duration) return
            const rect = event.currentTarget.getBoundingClientRect()
            seekTo(((event.clientX - rect.left) / rect.width) * duration)
          }}
        >
          {chapterRanges.length > 0 ? (
            <div className={styles.chapterSegments} aria-hidden="true">
              {chapterRanges.map((chapter) => {
                const chapterProgress = Math.max(
                  0,
                  Math.min(1, (timePos - chapter.start) / (chapter.end - chapter.start))
                )
                return (
                  <div
                    key={`${chapter.index}-${chapter.start}`}
                    className={`${styles.chapterSegment} ${
                      chapter.index === currentChapter ? styles.chapterSegmentCurrent : ''
                    }`}
                    style={{
                      left: `${(chapter.start / duration) * 100}%`,
                      width: `${((chapter.end - chapter.start) / duration) * 100}%`
                    }}
                  >
                    <span
                      className={styles.chapterSegmentFill}
                      style={{ width: `${chapterProgress * 100}%` }}
                    />
                  </div>
                )
              })}
            </div>
          ) : (
            <div
              className={styles.scrubberFill}
              style={{ width: duration ? `${(timePos / duration) * 100}%` : '0%' }}
            />
          )}
          {preview && (
            <div className={styles.preview} style={{ left: `${preview.x}px` }}>
              {preview.url ? (
                <img src={preview.url} alt="" width={SCRUB_PREVIEW_WIDTH} />
              ) : (
                <div className={styles.previewPlaceholder} />
              )}
              <span className={styles.previewMeta}>
                {preview.chapterTitle && (
                  <strong className={styles.previewChapter}>{preview.chapterTitle}</strong>
                )}
                <span>{formatTime(preview.time)}</span>
              </span>
            </div>
          )}
        </div>

        <div className={styles.row}>
          {/* Previous / next chapter flank play, the way a disc player's
              transport does. Only for a file that has chapter marks at all
              — the many that carry none get the bar they always had. Each
              is disabled, not hidden, when there is nothing that way. */}
          {chapterTargets && (
            <button
              type="button"
              className={`${styles.button} ${styles.chapterButton}`}
              onClick={() => chapterTargets.previous && seekTo(chapterTargets.previous.time)}
              disabled={locked || !chapterTargets.previous}
              aria-label="Previous chapter"
              title={
                chapterTargets.previous?.title
                  ? `Previous chapter: ${chapterTargets.previous.title}`
                  : 'Previous chapter'
              }
            >
              <Icon name="skip-back" size={16} />
            </button>
          )}

          <button
            type="button"
            className={styles.button}
            onClick={party.togglePlay}
            disabled={locked}
            aria-label={paused ? 'Play' : 'Pause'}
          >
            {paused ? '▶' : '❚❚'}
          </button>

          {chapterTargets && (
            <button
              type="button"
              className={`${styles.button} ${styles.chapterButton}`}
              onClick={() => chapterTargets.next && seekTo(chapterTargets.next.time)}
              disabled={locked || !chapterTargets.next}
              aria-label="Next chapter"
              title={
                chapterTargets.next?.title
                  ? `Next chapter: ${chapterTargets.next.title}`
                  : 'Next chapter'
              }
            >
              <Icon name="skip-forward" size={16} />
            </button>
          )}

          <span className={styles.time}>
            {formatTime(timePos)} / {formatTime(duration)}
          </span>

          {currentChapter >= 0 && chapterRanges.length > 0 && (
            <span className={styles.currentChapter}>
              {chapters[currentChapter]?.title || `Chapter ${currentChapter + 1}`}
            </span>
          )}

          {/* Always there on a series with a next episode, so moving on never
              waits for the Up next card — which only knows where the credits
              start when the file or Aniskip says so. */}
          {barNext && barNextKey && (
            <button
              type="button"
              className={`${styles.button} ${styles.nextEpisodeButton}`}
              disabled={startingNext}
              onClick={() => {
                // The same rule as the card's button from the credits: moving
                // on is having watched it, but only once most of it is behind
                // you — a press a few minutes in is skipping, not finishing.
                if (duration > 0 && timePos / duration >= WATCHED_FRACTION) {
                  tracking.markWatchedNow()
                }
                startNext(barNext, barNextKey)
              }}
              title={`Next episode: S${String(barNext.season).padStart(2, '0')}E${String(
                barNext.episode
              ).padStart(2, '0')}${barNext.title ? ` — ${barNext.title}` : ''}`}
            >
              <Icon name="skip-forward" size={14} />
              <span>{startingNext ? 'Starting…' : 'Next episode'}</span>
            </button>
          )}

          <div className={styles.spacer} />

          {/* Runs past 100% deliberately. Everything above it is mpv amplifying
              in software, which is the only fix on this side for a film mixed
              far quieter than the rest of the system — the ceiling is
              MAX_PLAYER_VOLUME, and mpv is launched knowing the same number. */}
          <div className={styles.volumeWrap}>
            <input
              type="range"
              min={0}
              max={MAX_PLAYER_VOLUME}
              step={0.05}
              value={volume}
              className={`${styles.volume} ${volumeBoosted ? styles.volumeBoosted : ''}`}
              onChange={(event) =>
                void command({ type: 'set-volume', volume: Number(event.target.value) })
              }
              aria-label="Volume"
              aria-valuetext={`${volumePercent}%`}
              title={
                volumeBoosted
                  ? `Volume ${volumePercent}% — amplified above the source level`
                  : `Volume ${volumePercent}%`
              }
            />
            {/* Fixed width, always present: a readout that appeared only once
                boosted would shove every control to its right along mid-drag. */}
            <span className={styles.volumeReadout}>{volumePercent}%</span>
          </div>

          {/* Shown whenever the title has any audio at all, not only when it
              has a choice. Hiding it for single-track files makes "this film has
              one track" look identical to "the track list is broken", which is
              exactly the doubt it caused. With one track the menu simply lists
              that one, ticked. */}
          {audioTracks.length > 0 && (
            <div className={styles.menuWrap}>
              <button
                type="button"
                className={styles.button}
                onClick={() => setMenu(menu === 'audio' ? null : 'audio')}
              >
                Audio
              </button>
              {menu === 'audio' && (
                <div className={styles.menu}>
                  {audioTracks.map((track) => (
                    <button
                      key={track.ordinal}
                      type="button"
                      className={styles.menuItem}
                      // No busy state and no "Loading…" label, unlike the
                      // ffmpeg-restart path this replaced: selecting a track is
                      // a property write that lands in about a millisecond.
                      onClick={() => {
                        void command({ type: 'set-audio-track', ordinal: track.ordinal })
                        setMenu(null)
                      }}
                    >
                      {track.label}
                      {state.audioOrdinal === track.ordinal ? ' ✓' : ''}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* What is playing: the release as the scraper named it, its
              quality and size as read from that name, where the bytes come
              from, what mpv is decoding and which tracks are in use. Also on
              the `i` key. */}
          <div className={styles.menuWrap}>
            <button
              type="button"
              className={styles.button}
              onClick={() => setMenu(menu === 'info' ? null : 'info')}
            >
              Info
            </button>
            {menu === 'info' && (
              <div className={`${styles.menu} ${styles.infoMenu}`}>
                <p className={styles.menuHeading}>Now playing</p>
                {media?.release ? (
                  <>
                    <p className={styles.infoRelease} title={media.release.name}>
                      {media.release.name || '(unnamed release)'}
                    </p>
                    <p className={styles.menuNote}>
                      {[
                        media.release.resolution ? `${media.release.resolution}p` : null,
                        media.release.sizeGb ? `${media.release.sizeGb.toFixed(1)} GB` : null,
                        SOURCE_LABEL[media.release.source] ?? media.release.source
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </p>
                    <button
                      type="button"
                      className={styles.menuItem}
                      onClick={() => {
                        void navigator.clipboard
                          ?.writeText(media.release?.name ?? '')
                          .catch(() => {})
                        ui({ tone: 'success', type: 'notify', message: 'Release name copied.' })
                      }}
                    >
                      Copy release name
                    </button>
                  </>
                ) : (
                  <p className={styles.menuNote}>No release details for this session.</p>
                )}
                <p className={styles.menuHeading}>Picture</p>
                <p className={styles.menuNote}>
                  {[
                    state.video?.width && state.video?.height
                      ? `${state.video.width}×${state.video.height}`
                      : null,
                    state.video?.fps ? `${Math.round(state.video.fps * 100) / 100} fps` : null,
                    state.video?.codec ? state.video.codec.toUpperCase() : null,
                    state.video?.hwdec
                      ? state.video.hwdec === 'no'
                        ? 'software decode'
                        : `${state.video.hwdec} decode`
                      : null
                  ]
                    .filter(Boolean)
                    .join(' · ') || 'Waiting for the decoder…'}
                </p>
                <p className={styles.menuHeading}>Tracks</p>
                <p className={styles.menuNote}>
                  Audio:{' '}
                  {audioTracks.find((t) => t.ordinal === state.audioOrdinal)?.label ??
                    audioTracks[0]?.label ??
                    '—'}
                </p>
                <p className={styles.menuNote}>
                  Subtitles:{' '}
                  {state.subtitleOrdinal != null && state.subtitleOrdinal >= 0
                    ? (subtitleTracks.find((t) => t.ordinal === state.subtitleOrdinal)?.label ??
                      '—')
                    : 'Off'}
                </p>
              </div>
            )}
          </div>

          <div className={styles.menuWrap}>
            <button
              type="button"
              className={styles.button}
              onClick={() => (menu === 'subtitles' ? setMenu(null) : void searchSubtitles())}
            >
              Subtitles
            </button>
            {menu === 'subtitles' && (
              <div className={styles.menu}>
                <div className={styles.menuHeading}>Embedded</div>
                <button
                  type="button"
                  className={styles.menuItem}
                  onClick={() => {
                    void command({ type: 'set-subtitle-track', ordinal: -1 })
                    setMenu(null)
                  }}
                >
                  Off{activeSubtitleOrdinal === -1 ? ' ✓' : ''}
                </button>
                {/* Every embedded track, with no codec filtering and no cache
                    gate. Both existed only because the old pipeline demuxed the
                    whole file to WebVTT: image formats (PGS/VobSub) had no OCR
                    step and were permanently greyed out. mpv renders them. */}
                {subtitleTracks.map((track) => (
                  <button
                    key={track.ordinal}
                    type="button"
                    className={styles.menuItem}
                    onClick={() => {
                      void command({ type: 'set-subtitle-track', ordinal: track.ordinal })
                      setMenu(null)
                    }}
                  >
                    {track.label}
                    {activeSubtitleOrdinal === track.ordinal ? ' ✓' : ''}
                  </button>
                ))}

                <div className={styles.menuHeading}>Timing</div>
                <button
                  type="button"
                  className={styles.menuItem}
                  disabled={subtitleSync?.key === mediaKey && subtitleSync.phase === 'listening'}
                  onClick={() => void autoSyncSubtitles()}
                >
                  {subtitleSync?.key === mediaKey && subtitleSync.phase === 'listening'
                    ? 'Auto sync: listening…'
                    : 'Auto sync to the dialogue'}
                </button>
                {subtitleSync?.key === mediaKey && (
                  <div
                    className={styles.timingStatus}
                    data-tone={subtitleSync.phase === 'failed' ? 'problem' : undefined}
                    role="status"
                  >
                    {subtitleSync.message}
                  </div>
                )}
                {/* Which way is which, in words: mpv's sub-delay is "later"
                    when positive, which a bare − and + never said. */}
                <div className={styles.timingRow}>
                  <div className={styles.timingSide}>
                    <span className={styles.timingSideLabel}>Show earlier</span>
                    <div className={styles.timingSteps}>
                      {[...SUBTITLE_DELAY_STEPS].reverse().map((step) => (
                        <button
                          key={step}
                          type="button"
                          className={styles.timingStep}
                          aria-label={`Show subtitles ${step} seconds earlier`}
                          onClick={() => nudgeSubtitleDelay(-step)}
                        >
                          {step}s
                        </button>
                      ))}
                    </div>
                  </div>
                  <output className={styles.timingValue}>
                    {subtitleTimingLabel(subtitleDelay)}
                  </output>
                  <div className={styles.timingSide}>
                    <span className={styles.timingSideLabel}>Show later</span>
                    <div className={styles.timingSteps}>
                      {SUBTITLE_DELAY_STEPS.map((step) => (
                        <button
                          key={step}
                          type="button"
                          className={styles.timingStep}
                          aria-label={`Show subtitles ${step} seconds later`}
                          onClick={() => nudgeSubtitleDelay(step)}
                        >
                          {step}s
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
                {subtitleSpeedLabel(subtitleSpeed) && (
                  <div className={styles.timingStatus}>{subtitleSpeedLabel(subtitleSpeed)}</div>
                )}
                <div className={styles.timingActions}>
                  <button
                    type="button"
                    className={styles.nudgeReset}
                    aria-expanded={subtitleLinePicker?.key === linePickerKey}
                    onClick={() => void toggleSubtitleLinePicker()}
                  >
                    {subtitleLinePicker?.key === linePickerKey
                      ? 'Close line list'
                      : 'Sync to a line…'}
                  </button>
                  <button
                    type="button"
                    className={styles.nudgeReset}
                    disabled={
                      Math.abs(subtitleDelay) < 0.005 && Math.abs(subtitleSpeed - 1) < 0.0001
                    }
                    onClick={() => {
                      setSubtitleSync(null)
                      void command({ type: 'reset-subtitle-timing' })
                    }}
                  >
                    Reset
                  </button>
                </div>
                {subtitleLinePicker?.key === linePickerKey && (
                  <div className={styles.timingStatus}>
                    {subtitleLinePicker.problem ??
                      (subtitleLinePicker.lines
                        ? 'Click a line the moment you hear it said.'
                        : 'Reading the lines…')}
                  </div>
                )}
                {subtitleLinePicker?.key === linePickerKey &&
                  !!subtitleLinePicker.lines?.length && (
                    <div className={styles.linePicker}>
                      {(() => {
                        const lines = subtitleLinePicker.lines ?? []
                        const at = subtitleLinePicker.at
                        let nearest = -1
                        lines.forEach((line, index) => {
                          if (
                            nearest < 0 ||
                            Math.abs(line.shownAt - at) < Math.abs(lines[nearest].shownAt - at)
                          ) {
                            nearest = index
                          }
                        })
                        return lines.map((line, index) => (
                          <button
                            key={`${line.start}-${index}`}
                            ref={index === nearest ? nearestLineRef : undefined}
                            type="button"
                            className={styles.lineChoice}
                            title={line.text}
                            onClick={() => void syncSubtitleToLine(line, subtitleLinePicker.track)}
                          >
                            <span className={styles.lineChoiceTime}>
                              {relativeLineTime(line.shownAt - at)}
                            </span>
                            <span className={styles.lineChoiceText}>{line.text}</span>
                          </button>
                        ))
                      })()}
                    </div>
                  )}

                {/* How they LOOK, as opposed to which track and when. Four
                    controls, applied as one command: the four are a single
                    visual decision, and pushing them at mpv separately makes
                    the subtitle flicker through intermediate states. */}
                <div className={styles.menuHeading}>Appearance</div>
                <label className={styles.styleControl}>
                  <span>
                    Size<output>{subtitleStyle.scale.toFixed(1)}×</output>
                  </span>
                  <input
                    type="range"
                    min={SUBTITLE_SCALE_MIN}
                    max={SUBTITLE_SCALE_MAX}
                    step={SUBTITLE_SCALE_STEP}
                    value={subtitleStyle.scale}
                    aria-label="Subtitle size"
                    onChange={(event) => applySubtitleStyle({ scale: Number(event.target.value) })}
                  />
                </label>
                <label className={styles.styleControl}>
                  <span>
                    Height
                    <output>
                      {subtitleStyle.position}
                      {/* Past 100 the text has left the picture entirely and
                          is sitting in whatever's below it (a letterbox bar,
                          or just the window) — worth saying plainly, since
                          the number alone doesn't make that obvious. */}
                      {subtitleStyle.position > 100 ? ' · below picture' : ''}
                    </output>
                  </span>
                  <input
                    type="range"
                    className={styles.subtitlePositionSlider}
                    min={SUBTITLE_POSITION_MIN}
                    max={SUBTITLE_POSITION_MAX}
                    step={1}
                    value={subtitleStyle.position}
                    aria-label="Subtitle position — drag to move up or down, including below the picture"
                    onChange={(event) =>
                      applySubtitleStyle({ position: Number(event.target.value) })
                    }
                  />
                </label>
                <div className={styles.colorRow}>
                  {SUBTITLE_COLORS.map((option) => (
                    <button
                      key={option.value}
                      type="button"
                      className={`${styles.colorSwatch} ${
                        subtitleStyle.color === option.value ? styles.colorSwatchOn : ''
                      }`}
                      style={{ background: option.hex }}
                      aria-label={`${option.label} subtitles`}
                      aria-pressed={subtitleStyle.color === option.value}
                      onClick={() => applySubtitleStyle({ color: option.value })}
                    />
                  ))}
                  <button
                    type="button"
                    className={styles.styleToggle}
                    aria-pressed={subtitleStyle.background}
                    onClick={() => applySubtitleStyle({ background: !subtitleStyle.background })}
                  >
                    Backdrop{subtitleStyle.background ? ' ✓' : ''}
                  </button>
                  <button
                    type="button"
                    className={styles.styleToggle}
                    disabled={!subtitleStyled}
                    onClick={() => applySubtitleStyle(DEFAULT_SUBTITLE_STYLE)}
                  >
                    Reset
                  </button>
                </div>

                <div className={styles.menuHeading}>Online subtitles</div>
                {subtitleSearchError && (
                  <span className={styles.menuNote}>{subtitleSearchError}</span>
                )}
                {!subtitleSearchError && currentSubtitleResults === null && (
                  <span className={styles.menuNote}>Searching…</span>
                )}
                {!subtitleSearchError && currentSubtitleResults?.length === 0 && (
                  <span className={styles.menuNote}>No results</span>
                )}
                {shownSubtitleResults?.map((subtitle) => (
                  <button
                    key={subtitle.id}
                    type="button"
                    className={styles.menuItem}
                    onClick={() => void applyOnlineSubtitle(subtitle)}
                    disabled={pendingSubtitleId !== null}
                  >
                    {/* Matched to the exact release being played (by file
                        hash at OpenSubtitles, by torrent info hash at
                        SubtitleDB) rather than to the title in general —
                        frame-accurate by construction, which is worth saying
                        up front rather than leaving somebody to discover it
                        by whether the line lands on time. */}
                    {subtitle.hashMatch && (
                      <span className={styles.hashMatchBadge}>Exact match</span>
                    )}
                    {pendingSubtitleId === subtitle.id
                      ? 'Loading…'
                      : `${subtitle.language.toUpperCase()} — ${
                          subtitle.releaseName || subtitle.fileName
                        } · ${subtitleProviderName(subtitle.provider)}`}
                  </button>
                ))}
                {hiddenSubtitleRows > 0 && (
                  <button
                    type="button"
                    className={`${styles.menuItem} ${styles.menuItemMore}`}
                    onClick={() => setSubtitleListExpandedFor(mediaKey)}
                  >
                    Show {hiddenSubtitleRows} more
                  </button>
                )}
              </div>
            )}
          </div>

          {/* Speed, audio sync and the sleep timer — three things that are
              about how this session plays rather than about the picture, so
              they share one menu instead of adding three buttons to a bar
              that is already full. */}
          <div className={styles.menuWrap}>
            <button
              type="button"
              className={styles.button}
              onClick={() => setMenu(menu === 'playback' ? null : 'playback')}
              aria-expanded={menu === 'playback'}
            >
              {speed === 1 ? 'Playback' : `${speed}×`}
              {sleep !== null ? ' · ⏱' : ''}
              {nightMode ? ' · ☾' : ''}
            </button>
            {menu === 'playback' && (
              <div className={`${styles.menu} ${styles.playbackMenu}`}>
                {/* First, not under the fold: the menu scrolls at 320px and
                    this is the item people come looking for mid-episode. */}
                <div className={styles.menuHeading}>This copy</div>
                {/* Not offered with nowhere to find another: the item stops
                    this copy and bans it before searching, so with neither
                    source it would end the film and fetch nothing. */}
                {sourceMissing ? (
                  <OverlaySetupLine
                    sentence={`Finding another copy requires ${nameServices(['torbox', 'mediaServer'])} to be set up.`}
                    service="torbox"
                    onSetUp={openSetup}
                  />
                ) : (
                  <button
                    type="button"
                    className={styles.menuItem}
                    disabled={party.following}
                    onClick={() => ui({ type: 'different-copy' })}
                  >
                    Wrong copy? Find another
                    <span className={styles.menuItemNote}>
                      For a recap, a different episode or a bad file. This copy is skipped for good
                      and another one plays.
                    </span>
                  </button>
                )}

                <div className={styles.menuHeading}>Speed</div>
                {/* Hidden outright while following a host. Speed is the lever
                    partySync's drift correction pulls (see usePartySync), so a
                    manual choice here would be fighting the sync law and losing
                    — better not to offer it than to offer it and have it snap
                    back a second later. */}
                {party.following ? (
                  <p className={styles.menuNote}>The host sets the speed in a room.</p>
                ) : (
                  <div className={styles.speedRow}>
                    {SPEED_OPTIONS.map((option) => (
                      <button
                        key={option}
                        type="button"
                        className={`${styles.speedButton} ${speed === option ? styles.speedButtonOn : ''}`}
                        aria-pressed={speed === option}
                        onClick={() => void command({ type: 'set-speed', speed: option })}
                      >
                        {option}&times;
                      </button>
                    ))}
                  </div>
                )}

                <div className={styles.menuHeading}>Audio sync</div>
                <div className={styles.nudgeRow}>
                  <button
                    type="button"
                    className={styles.nudgeButton}
                    aria-label="Audio earlier"
                    onClick={() =>
                      void command({
                        type: 'set-audio-delay',
                        seconds: Number((audioDelay - AUDIO_DELAY_STEP).toFixed(2))
                      })
                    }
                  >
                    &minus;
                  </button>
                  <output className={styles.nudgeValue}>
                    {audioDelay === 0
                      ? 'In sync'
                      : `${audioDelay > 0 ? '+' : ''}${audioDelay.toFixed(2)}s`}
                  </output>
                  <button
                    type="button"
                    className={styles.nudgeButton}
                    aria-label="Audio later"
                    onClick={() =>
                      void command({
                        type: 'set-audio-delay',
                        seconds: Number((audioDelay + AUDIO_DELAY_STEP).toFixed(2))
                      })
                    }
                  >
                    +
                  </button>
                  <button
                    type="button"
                    className={styles.nudgeReset}
                    disabled={audioDelay === 0}
                    onClick={() => void command({ type: 'set-audio-delay', seconds: 0 })}
                  >
                    Reset
                  </button>
                </div>

                <div className={styles.menuHeading}>Sound</div>
                <button
                  type="button"
                  className={styles.menuItem}
                  aria-pressed={nightMode}
                  onClick={() => void command({ type: 'set-night-mode', enabled: !nightMode })}
                >
                  Night mode{nightMode ? ' ✓' : ''}
                  <span className={styles.menuItemNote}>
                    Evens out quiet dialogue against a loud score.
                  </span>
                </button>

                <div className={styles.menuHeading}>Precision</div>
                <div className={styles.speedRow}>
                  <button
                    type="button"
                    className={styles.speedButton}
                    disabled={locked}
                    aria-label="Previous frame"
                    onClick={() => void command({ type: 'frame-back-step' })}
                  >
                    ◁|
                  </button>
                  <button
                    type="button"
                    className={styles.speedButton}
                    disabled={locked}
                    aria-label="Next frame"
                    onClick={() => void command({ type: 'frame-step' })}
                  >
                    |▷
                  </button>
                  <button type="button" className={styles.speedButton} onClick={takeScreenshot}>
                    📷
                  </button>
                </div>
                <button
                  type="button"
                  className={styles.menuItem}
                  disabled={locked}
                  onClick={cycleAbLoop}
                >
                  {!abLoopForMedia
                    ? 'Set loop start (A)'
                    : abLoopForMedia.b === null
                      ? `Loop from ${formatTime(abLoopForMedia.a)} — set end (B)`
                      : `Looping ${formatTime(abLoopForMedia.a)} – ${formatTime(abLoopForMedia.b)} · tap to clear`}
                  <span className={styles.menuItemNote}>
                    {!abLoopForMedia
                      ? 'Repeats a section — a line of dialogue, a stunt, a song.'
                      : abLoopForMedia.b === null
                        ? 'Play to where the loop should end, then press again.'
                        : ''}
                  </span>
                </button>

                <div className={styles.menuHeading}>Sleep timer</div>
                {SLEEP_OPTIONS.map((option) => {
                  const active =
                    option.minutes === 0
                      ? sleep === 'episode'
                      : sleep !== null && sleep !== 'episode'
                  return (
                    <button
                      key={option.label}
                      type="button"
                      className={styles.menuItem}
                      onClick={() => setSleepTimer(option.minutes)}
                    >
                      {option.label}
                      {option.minutes === 0 && sleep === 'episode' ? ' ✓' : ''}
                      {option.minutes !== 0 && active
                        ? ` · ${formatTime(sleepRemaining)} left`
                        : ''}
                    </button>
                  )
                })}
                {sleep !== null && (
                  <button
                    type="button"
                    className={styles.menuItem}
                    onClick={() => setSleepTimer(null)}
                  >
                    Cancel timer
                  </button>
                )}
              </div>
            )}
          </div>

          {/* Fit/fill. mpv applies both underlying properties to the frame
              already on screen, so every option here is instant — there is no
              reload and no reseek behind any of them. */}
          <div className={styles.menuWrap}>
            <button
              type="button"
              className={styles.button}
              onClick={() => setMenu(menu === 'fit' ? null : 'fit')}
              aria-label={`Picture size: ${videoFitLabel(fitMode)}`}
            >
              {videoFitLabel(fitMode)}
            </button>
            {menu === 'fit' && (
              <div className={styles.menu}>
                {VIDEO_FIT_MODES.map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    className={styles.menuItem}
                    onClick={() => {
                      void command({ type: 'set-fit-mode', mode })
                      setMenu(null)
                    }}
                  >
                    {videoFitLabel(mode)}
                    {fitMode === mode ? ' ✓' : ''}
                    <span className={styles.menuItemNote}>{videoFitDescription(mode)}</span>
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Scaler preset. The same setting as the Settings page's "Video
              scaling" row, switchable here without leaving the film: mpv
              swaps the filter on the frame already on screen. */}
          <div className={styles.menuWrap}>
            <button
              type="button"
              className={styles.button}
              onClick={() => setMenu(menu === 'scaling' ? null : 'scaling')}
              aria-expanded={menu === 'scaling'}
              aria-label={`Video scaling: ${videoScalingLabel(videoScaling)}`}
            >
              Scaling
            </button>
            {menu === 'scaling' && (
              <div className={styles.menu}>
                {VIDEO_SCALING_PRESETS.map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    className={styles.menuItem}
                    onClick={() => {
                      void command({ type: 'set-video-scaling', preset })
                      setMenu(null)
                    }}
                  >
                    {videoScalingLabel(preset)}
                    {videoScaling === preset ? ' ✓' : ''}
                    <span className={styles.menuItemNote}>{videoScalingDescription(preset)}</span>
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Anime4K, only once installed AND enabled in Settings — there is
              nothing to toggle before that, and a control that says "not
              available" is a settings page in the wrong place. */}
          {anime4kAvailable && anime4k && (
            <button
              type="button"
              className={styles.button}
              aria-pressed={anime4kActive}
              onClick={() => void command({ type: 'set-anime4k', active: !anime4kActive })}
              aria-label={`Anime4K ${anime4kModeLabel(anime4k.mode)}: ${anime4kActive ? 'on' : 'off'}`}
              title={`Anime4K ${anime4kModeLabel(anime4k.mode)} (A)`}
            >
              Anime4K {anime4kActive ? 'On' : 'Off'}
            </button>
          )}
          {/* The one exception to the above: an anime, where the shaders
              would start on, with the pack not on disk. Said behind a
              button of its own, with the way to download it. */}
          {!anime4kAvailable && anime4kMissing && (
            <div className={styles.menuWrap}>
              <button
                type="button"
                className={styles.button}
                onClick={() => setMenu(menu === 'anime4k' ? null : 'anime4k')}
                aria-expanded={menu === 'anime4k'}
              >
                Anime4K
              </button>
              {menu === 'anime4k' && (
                <div className={styles.menu}>
                  <OverlaySetupLine
                    sentence="Anime4K requires the shader pack to be set up."
                    service="anime4k"
                    label="Set up Anime4K"
                    onSetUp={openSetup}
                  />
                </div>
              )}
            </div>
          )}

          <div className={styles.menuWrap}>
            <button
              type="button"
              className={styles.button}
              onClick={() => setMenu(menu === 'picture' ? null : 'picture')}
              aria-expanded={menu === 'picture'}
            >
              Picture{pictureAdjusted ? ' •' : ''}
            </button>
            {menu === 'picture' && (
              <div className={`${styles.menu} ${styles.pictureMenu}`}>
                <div className={styles.menuHeading}>Picture</div>
                {VIDEO_PICTURE_CONTROLS.map(({ control, label }) => (
                  <label key={control} className={styles.pictureControl}>
                    <span>
                      {label}
                      <output>{pictureSettings[control]}</output>
                    </span>
                    <input
                      type="range"
                      min={VIDEO_PICTURE_MIN}
                      max={VIDEO_PICTURE_MAX}
                      step={1}
                      value={pictureSettings[control]}
                      onChange={(event) =>
                        void command({
                          type: 'set-picture-control',
                          control,
                          value: Number(event.target.value)
                        })
                      }
                      aria-label={label}
                    />
                  </label>
                ))}
                <button
                  type="button"
                  className={styles.resetPictureButton}
                  onClick={() => void command({ type: 'reset-picture-controls' })}
                  disabled={!pictureAdjusted}
                >
                  Reset picture
                </button>
              </div>
            )}
          </div>

          <button
            type="button"
            className={styles.button}
            onClick={() => setRoomRailOpen((open) => !open)}
            aria-pressed={roomRailOpen}
            aria-label="Open the Watch Party and Rooms rail"
          >
            Party
          </button>

          <button
            type="button"
            className={styles.button}
            onClick={toggleFullscreen}
            aria-label={fullScreen ? 'Exit fullscreen' : 'Enter fullscreen'}
            title={fullScreen ? 'Exit fullscreen (F)' : 'Fullscreen (F)'}
          >
            {fullScreen ? '⤡' : '⤢'}
          </button>

          <button
            type="button"
            className={styles.button}
            onClick={closePlayer}
            aria-label="Close player"
          >
            ✕
          </button>
        </div>
      </div>
    </div>
  )
}

export default function PlayerOverlayWindow() {
  return (
    <PlayerWindowProvider>
      <PlayerControls />
    </PlayerWindowProvider>
  )
}
