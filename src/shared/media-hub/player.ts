// The contract between the player-overlay window and main.
//
// WHY THIS BOUNDARY EXISTS AT ALL. mpv renders into a native child window,
// which on Windows always composites above Chromium's web content — HTML
// cannot be drawn over it within the same window. The controls therefore live
// in a second, transparent BrowserWindow layered on top. That
// window is its own renderer process with its own React tree, so it has no
// access to the main window's AppStateContext. Everything the player UI needs
// crosses these three payload shapes instead.
//
// Everything here is structurally cloneable: it travels over Electron IPC.

import type { MediaTracks, PlaybackRelease } from './types'
import type { NextEpisodeRef } from './nextEpisode'
import type { SubtitleStyle } from './subtitleStyle'
import type { VideoFitMode } from './videoFit'
import type { VideoPictureControl } from './videoPicture'
import type { VideoScalingPreset } from './videoScaling'
import type { Anime4kPlayerState } from './anime4k'

/**
 * How long the post-play card counts down before starting the next episode.
 *
 * Ten seconds is the figure the players people compare this one to have
 * settled on (Netflix, Plex and Jellyfin are all within a second or two of
 * it), and the reasoning behind it is worth keeping: long enough to read the
 * next episode's name and press Stop on purpose, short enough that sitting
 * through it never feels like being made to wait.
 */
export const AUTOPLAY_NEXT_COUNTDOWN_SECONDS = 10

/**
 * What pressing the A-B loop control does next, given what is currently set
 * and where playback is right now.
 *
 * Three presses, three states: nothing set -> A only -> A and B (which is
 * also the instant mpv actually starts looping, once both are known — see
 * PlayerCommand's set-ab-loop) -> cleared. Pulled out of the click handler
 * that drives it so the ordering logic — the part actually worth getting
 * wrong — is something a test can pin down rather than only living inside a
 * React callback.
 */
export function nextAbLoopPoint(
  current: { a: number; b: number | null } | null,
  positionSeconds: number
): { a: number; b: number | null } | null {
  if (!current) return { a: positionSeconds, b: null }
  if (current.b === null) {
    // Whichever timestamp is LATER becomes B. Somebody can press the second
    // point before realising they wanted to loop back to a moment that
    // already passed, and mpv's loop only ever plays forward — a>b would not
    // error, it would just never loop, which reads as this feature being
    // broken rather than as a person having pressed the buttons out of order.
    return { a: Math.min(current.a, positionSeconds), b: Math.max(current.a, positionSeconds) }
  }
  return null
}

/**
 * The filename a screenshot is saved under — built from what is actually on
 * screen rather than a generic "screenshot", so a folder of them sorts and
 * reads the way somebody would want a folder of screenshots to.
 *
 * Windows' reserved filename characters are the strictest of the three
 * platforms this ships to, so satisfying them satisfies all three.
 */
export function screenshotFilename(
  media: { title: string; seasonNumber?: number; episodeNumber?: number } | null,
  now: Date
): string {
  const stamp = now.toISOString().replace(/:/g, '-').replace(/\..+$/, '').replace('T', ' ')
  const label = media
    ? [
        media.title,
        media.seasonNumber && media.episodeNumber
          ? `S${String(media.seasonNumber).padStart(2, '0')}E${String(media.episodeNumber).padStart(2, '0')}`
          : null
      ]
        .filter(Boolean)
        .join(' - ')
    : 'Screenshot'
  const safe = label.replace(/[/:*?"<>|]/g, '').trim() || 'Untitled'
  return `${safe} - ${stamp}.jpg`
}

/**
 * Loudest the player can be asked to go, as a multiplier of the source's own
 * level: 1 is the untouched signal, 2 is twice it.
 *
 * Above 1 mpv amplifies in software, which is the only thing that rescues a
 * film mixed quiet — dialogue buried under the score, a stereo downmix of a
 * 5.1 track with everything but the centre channel loud. Past roughly 2 the
 * amplification stops helping and starts clipping the peaks it cannot fit, so
 * the ceiling is set there rather than at mpv's own 1000% maximum.
 *
 * Three places must agree on this number: mpv's --volume-max (mpv.ts), which
 * makes mpv REJECT any higher value outright; the clamp on the set-volume
 * command (playerBridge.ts); and the slider's range (PlayerOverlayWindow.tsx).
 * They all import it from here for that reason.
 */
export const MAX_PLAYER_VOLUME = 2

/**
 * The audio filter behind Night mode.
 *
 * The problem it solves is the one that makes people reach for the remote
 * twice a scene: a film mixed for a cinema puts dialogue thirty decibels below
 * the score, so the choice is inaudible speech or a explosion that wakes the
 * house. `dynaudnorm` normalises loudness over a moving window, which lifts
 * the quiet parts without flattening the loud ones into mush the way a hard
 * compressor does.
 *
 * The numbers are deliberately gentle. `f=200` is a 200ms frame and `g=15` a
 * fifteen-frame window — roughly three seconds of context, long enough that
 * the gain does not audibly move within a line of dialogue, which is what
 * "pumping" sounds like. `p=0.6` leaves headroom rather than driving
 * everything to the ceiling, and `m=8` caps how much any one passage can be
 * lifted so a genuinely silent moment stays silent instead of becoming a wall
 * of amplified room tone.
 *
 * Wrapped in mpv's `lavfi=[...]` form rather than passed bare: the bare form
 * relies on mpv auto-detecting a libavfilter name, which works but is not the
 * documented spelling.
 */
export const NIGHT_MODE_AUDIO_FILTER = 'lavfi=[dynaudnorm=f=200:g=15:p=0.6:m=8]'

/**
 * How far one press of the volume keys moves it, in the same units — 5%.
 *
 * Shared for the same reason as the ceiling: the keys are handled TWICE,
 * once by the overlay when it has focus and once by main when mpv's own
 * window took the keystroke instead (playerBridge's client-message handler).
 * Two different steps would make the same key move the volume by different
 * amounts depending on which window happened to be focused.
 */
export const PLAYER_VOLUME_STEP = 0.05

/** The subset of a catalog item the player UI actually reads. Deliberately not
 *  the full MediaItem: that type lives in the renderer, and anything needing
 *  the whole record (mark-watched's trackable payload, for one) is handled by
 *  the main window, which already holds it — see PlayerUiEvent. */
/** One chapter mark, as mpv reports them. */
export interface PlayerChapter {
  title: string
  /** Seconds from the start of the file. */
  time: number
}

export interface PlayerSessionMedia {
  id: string
  title: string
  kind: 'movie' | 'series' | 'anime'
  seasonNumber?: number
  episodeNumber?: number
  episodeTitle?: string
  posterUrl?: string
  /** The release playing, for the Info panel. */
  release?: PlaybackRelease
}

/** What mpv reports about the picture it is decoding — the other half of
 *  the Info panel, alongside the release. Pushed as one object each time
 *  any of it changes, because state patches merge shallowly. */
export interface PlayerVideoFacts {
  codec?: string
  width?: number
  height?: number
  fps?: number
  /** mpv's hwdec-current: the decoder in use, or 'no' for software. */
  hwdec?: string
}

/** Pushed to the overlay on `playerSession` whenever any of it changes. A whole
 *  snapshot rather than deltas — it changes rarely (a title change, a settings
 *  edit, a party roster update), so the simplicity is worth more than the
 *  bytes, and it removes any chance of the overlay applying patches in the
 *  wrong order. */
export interface PlayerSessionSnapshot {
  media: PlayerSessionMedia | null
  tracks: MediaTracks | null
  /** Seconds to resume from, already applied to mpv as its `start` option —
   *  present so the UI can show it, not so it can seek there itself. */
  resumeSeconds: number
  /**
   * The episode that follows this one, for the Up next card — null for a
   * movie, for the last episode of a title, and for the whole of the window
   * before it has been worked out.
   *
   * Resolved by main AFTER the first snapshot goes out, and pushed as a
   * second one, because finding it means a metadata read that playback must
   * never wait behind (see playbackSession.ts's resolveNextUp). The overlay
   * therefore has to treat this as "not known YET" rather than "there is
   * none" — which costs it nothing, since it has no use for the value until
   * the credits start.
   */
  nextUp: NextEpisodeRef | null
  settings: {
    /** 3 | 8 | 15 — see shared/media-hub/playbackBuffer.ts. */
    bufferSeconds: number
    autoSubtitlesEnabled: boolean
    subtitleLanguage: string
    audioLanguage: string
    /** Whether reaching the end of an episode offers the next one. */
    autoplayNextEnabled: boolean
    /** The stored look, already applied to mpv — present so the menu opens
     *  showing what is in force rather than the defaults. */
    subtitleStyle: SubtitleStyle
    /** Whether loudness normalization is on. */
    nightModeEnabled: boolean
  }
}

/**
 * Observed mpv properties, pushed on `playerState`. A partial patch: only the
 * properties that actually changed are present, so an absent key means
 * "unchanged", not "null".
 *
 * These replace the reads the renderer used to get for free from the <video>
 * element. The mapping is deliberately one-for-one so the port stays reviewable:
 *   video.currentTime  -> timePos        video.paused    -> paused
 *   video.duration     -> duration       video.volume    -> volume
 *   video.playbackRate -> speed          video.buffered  -> cacheEndSeconds
 */
export interface PlayerStatePatch {
  /** Absolute position in the source. Unlike the old compatibility-mode clock,
   *  this needs no segment-offset correction — there are no segments. */
  timePos?: number
  duration?: number
  paused?: boolean
  volume?: number
  speed?: number
  /** 0-based ordinal of the active audio track, -1 for none. Already converted
   *  from mpv's 1-based `aid` — see mpv.ts's ordinalForMpvTrackId. */
  audioOrdinal?: number
  /** 0-based ordinal of the active subtitle track, -1 for none. */
  subtitleOrdinal?: number
  /** How far ahead of the playhead the demuxer cache reaches, in seconds. The
   *  closest equivalent to `video.buffered.end(last) - video.currentTime`, and
   *  what the buffering gate waits on. */
  cacheAheadSeconds?: number
  /** True while mpv has stalled waiting for its cache to refill. */
  bufferingForCache?: boolean
  /** Set once playback reaches the end of the file naturally. */
  eofReached?: boolean
  /** Track list changed — e.g. an external subtitle was added. */
  tracks?: MediaTracks
  /** Codec, size, frame rate and decoder of the picture — see PlayerVideoFacts. */
  video?: PlayerVideoFacts
  /** The file's chapter marks, in order. Empty for the many releases that
   *  carry none, which is why the chapters button is absent rather than
   *  disabled when this is empty. */
  chapters?: PlayerChapter[]
  /** Index into `chapters` of the one currently playing, or -1. */
  chapter?: number
  /** mpv's audio delay in seconds — observed rather than assumed, so the
   *  control shows what is actually applied after a title change resets it. */
  audioDelay?: number
  /** mpv's sub-delay in seconds (positive: lines shown later), observed for
   *  the same reason. */
  subtitleDelay?: number
  /** mpv's sub-speed: 1 unless auto sync found a frame-rate mix-up. */
  subtitleSpeed?: number
  /** Current fit mode. Not observed off mpv like the rest of this patch:
   *  `keepaspect` and `panscan` are two properties describing one user-facing
   *  choice, and main is the side that knows which choice they add up to — so
   *  it pushes the mode it just applied rather than the overlay inferring it. */
  fitMode?: VideoFitMode
  /** The scaler preset in use. Pushed by main for the same reason as
   *  fitMode: three mpv properties add up to one choice, and main is the
   *  side that knows which. */
  videoScaling?: VideoScalingPreset
  /** Anime4K: whether the toggle is offered at all, and whether it is on.
   *  See shared/media-hub/anime4k.ts. */
  anime4k?: Anime4kPlayerState
  /** MPV's live picture offsets. Each is an integer in the -100–100 range;
   * zero is the original picture. */
  brightness?: number
  contrast?: number
  saturation?: number
  gamma?: number
  /** A terminal playback failure. mpv reports these through `end-file` with a
   *  reason rather than anything resembling MediaError.code. */
  error?: string
  /** A still of the paused frame (a data: URL) while the player rests with
   *  its file unloaded, shown in the video's place until the reload's first
   *  frame is under it. null once it is. See main's playerRest.ts. */
  restingFrame?: string | null
}

/**
 * Overlay -> main. One channel for every player operation, as a discriminated
 * union, so all of them are validated in the same place before reaching mpv.
 *
 * `seek` is absolute seconds. Note what is NOT here: nothing restarts a
 * stream, because nothing needs to — seeking, switching audio, and switching
 * subtitles are all in-place operations on a demuxer that stays open.
 */
/** What a command's promise resolves to. Only screenshot ever sets `path` —
 *  every other command's caller ignores this beyond `ok`. */
export interface PlayerCommandResult {
  ok: true
  path?: string
  /** auto-sync-subtitles' answer. */
  subtitleSync?: SubtitleSyncOutcome
  /** subtitle-lines' answer: the lines, or why there are none to offer. */
  subtitleLines?: SubtitleLineChoice[]
  /** Which track the lines came from, to hand back with the line chosen. */
  subtitleLinesTrack?: string
  subtitleLinesProblem?: SubtitleSyncProblem
}

/** Why subtitle auto sync (or the line list) could not run. */
export type SubtitleSyncProblem =
  /** No subtitle track is on. */
  | 'no-subtitle'
  /** The track came inside the video file, so it is already timed for it —
   *  and there is no file of lines to read. */
  | 'embedded'
  /** The track's file could not be read, or has no timed lines. */
  | 'unreadable'
  /** No audio track to listen to. */
  | 'no-audio'
  /** Too little of the film around the playhead is downloaded yet. */
  | 'not-enough-audio'
  /** Not enough dialogue in the stretch listened to, or no shift stood out. */
  | 'not-enough-talking'
  /** Another subtitle was picked while auto sync listened; nothing applied. */
  | 'subtitle-changed'

export type SubtitleSyncOutcome =
  | {
      ok: true
      /** Applied as mpv's sub-delay: positive shows the lines later. */
      delay: number
      /** Applied as mpv's sub-speed: 1 unless the file was made for a copy
       *  running at another frame rate. */
      speed: number
      /** Lines in the stretch listened to. */
      linesHeard: number
    }
  | { ok: false; problem: SubtitleSyncProblem }

/** One line offered by "Sync to a line". `start` is on the subtitle file's
 *  own clock; `shownAt` is when it is shown now, after the current timing. */
export interface SubtitleLineChoice {
  start: number
  shownAt: number
  text: string
}

export type PlayerCommand =
  | { type: 'play' }
  | { type: 'pause' }
  | { type: 'toggle-pause' }
  | { type: 'seek'; seconds: number }
  | { type: 'set-audio-track'; ordinal: number }
  | { type: 'set-subtitle-track'; ordinal: number }
  | { type: 'set-volume'; volume: number }
  /** Party drift correction. mpv preserves pitch by default, matching the
   *  behaviour partySync.ts's control law was tuned against. */
  | { type: 'set-speed'; speed: number }
  /** Loads an external subtitle file already written to disk by the
   *  subtitles:apply flow, and selects it. */
  | { type: 'add-subtitle-file'; path: string }
  /** Manual subtitle timing offset in seconds — the thing VLC users fix in two
   *  keypresses and the old <track>-based pipeline had no way to express. */
  | { type: 'set-subtitle-delay'; seconds: number }
  /** Moves the subtitle timing by `seconds` from wherever it is now. Relative,
   *  not absolute, so presses quicker than the observed value comes back
   *  each count: an absolute value worked out from a stale reading made
   *  three fast presses land as one. */
  | { type: 'nudge-subtitle-delay'; seconds: number }
  /** The same correction for audio, which a badly muxed release needs just as
   *  often and in the opposite direction. */
  | { type: 'set-audio-delay'; seconds: number }
  /** Jump to a chapter by its index in the observed `chapters` list. */
  | { type: 'set-chapter'; index: number }
  /** Size, position, colour and background box — see
   *  shared/media-hub/subtitleStyle.ts. Applied as one command because the
   *  four are one visual decision and applying them separately makes the
   *  subtitle flicker through intermediate states. */
  | { type: 'set-subtitle-style'; style: SubtitleStyle }
  /** The overlay's bottom bar is open and its top edge is at `percent` of
   *  the window height (null when the bar has faded): subtitles that would
   *  sit under the bar move up to clear it for as long as it is open, and go
   *  back when it fades. Not stored — see effectiveSubtitlePosition. */
  | { type: 'set-subtitle-clearance'; percent: number | null }
  /** Evens out a mix with quiet dialogue and a loud score — see
   *  NIGHT_MODE_AUDIO_FILTER. Stored, because somebody who needs it once
   *  needs it for everything they watch on that setup. */
  | { type: 'set-night-mode'; enabled: boolean }
  /** How the picture is fitted into the window — see shared/media-hub/videoFit.ts. */
  | { type: 'set-fit-mode'; mode: VideoFitMode }
  /** Scaler preset — see shared/media-hub/videoScaling.ts. Applied to the
   *  frame on screen AND stored, so the Settings pane agrees with the player
   *  and the next title opens the same way. */
  | { type: 'set-video-scaling'; preset: VideoScalingPreset }
  /** Anime4K on or off, live. Ignored (no-op, not an error) when the pack is
   *  not installed or not enabled in Settings — the overlay does not show the
   *  control then, but a stale keypress must not fail. */
  | { type: 'set-anime4k'; active: boolean }
  /** One of the small set of live MPV picture controls. */
  | { type: 'set-picture-control'; control: VideoPictureControl; value: number }
  /** Returns every picture control to the original, unadjusted picture. */
  | { type: 'reset-picture-controls' }
  /** Steps exactly one frame forward. mpv pauses first if it was not already
   *  paused — there is no "step while playing", the same way there is not in
   *  any other player. Does nothing for an audio-only stream. */
  | { type: 'frame-step' }
  /** One frame back. Slower than frame-step — mpv has to reseek and redecode
   *  from the nearest keyframe rather than simply advancing the demuxer — but
   *  exact, which is the only way a scrub-precision control is worth having. */
  | { type: 'frame-back-step' }
  /**
   * Sets, moves, or clears the A-B loop points. `null` for either half clears
   * that point rather than setting it to zero, since zero is a real, useful
   * loop start.
   *
   * Both points are always sent together rather than one at a time: mpv loops
   * the instant BOTH `ab-loop-a` and `ab-loop-b` are set, so setting them one
   * property at a time would start looping on whichever half landed second,
   * against whatever the OTHER one was left at from a previous point — a
   * three-second loop nobody asked for. Sending the pair the overlay's own
   * state already has is what makes "set A" a no-op on playback and "set B"
   * the only moment looping actually begins.
   */
  | { type: 'set-ab-loop'; a: number | null; b: number | null }
  /** Saves the frame on screen right now to disk. Captures the LIVE playing
   *  instance, unlike the scrub-bar preview thumbnails (see mpv.ts's
   *  captureThumbnail) — a screenshot IS a request to save whatever is
   *  currently showing, where a preview is not allowed to move it. */
  | { type: 'screenshot' }
  /** Listens to the last few minutes of the film around the playhead and
   *  sets the subtitle delay (and speed, for a frame-rate mix-up) that lines
   *  the selected downloaded subtitle up with the dialogue. See
   *  main/media-hub/subtitleSync.ts. */
  | { type: 'auto-sync-subtitles' }
  /** The selected subtitle file's lines around the playhead, for "Sync to
   *  a line". Answers `problem` instead when there is no file to read. */
  | { type: 'subtitle-lines' }
  /** "This line was just said": sets the delay so the line timed `start`
   *  in the file is shown now (less a moment for the reaction). */
  | { type: 'sync-subtitle-to-line'; start: number; track: string }
  /** Timing back to the file's own: no delay, no speed correction. */
  | { type: 'reset-subtitle-timing' }

/**
 * Main -> overlay. An input that arrived at mpv's own window rather than the
 * controls, forwarded so the overlay can apply it through exactly the handlers
 * its own clicks and keys use.
 *
 * Vestigial with the embedded player — mpv's child processes no mouse input
 * and never holds keyboard focus, and the overlay takes every mouse event
 * itself — but kept wired as the backstop's delivery path. Acting on such an
 * input directly in main is what this type exists to avoid: main has no
 * access to the party rules (they live in the overlay's usePartySync), so a
 * pause applied there would pause one person and leave the rest of the watch
 * party playing.
 */
export interface PlayerInputEvent {
  action: 'toggle-pause' | 'toggle-fullscreen'
}

/**
 * Overlay -> main -> main window. Actions whose effect belongs to the main
 * window's own React state, which the overlay process cannot touch directly.
 *
 * `mark-watched` is here rather than in PlayerCommand because it needs the full
 * MediaItem to build its trackable payload, and that record lives in the main
 * window — sending it across twice just to send it back would be worse.
 */
export type PlayerUiEvent =
  | { type: 'stop-playback'; watched: boolean }
  | { type: 'mark-watched' }
  | { type: 'refresh-watch-status' }
  /** Re-open the title that is playing, at its saved position — raised by the
   *  overlay's "ended early" card when a stream reached its end well short of
   *  the runtime. The main window owns the MediaItem and the resolve, so it is
   *  asked rather than told; it starts the same title the way a click would. */
  | { type: 'resume-title' }
  /** The copy playing is not the episode it should be (a recap, a different
   *  episode, a mislabelled file). The main window has main set it aside for
   *  good and plays the same episode from another copy. */
  | { type: 'different-copy' }
  /** Start the next episode — raised by the post-play card, either because its
   *  countdown ran out or because somebody pressed Play now.
   *
   *  The coordinate travels with the event rather than being recomputed on the
   *  other side. The main window holds the MediaItem but not the episode list
   *  (only main resolves that, into the session's `nextUp`), so recomputing
   *  there would mean a second metadata read that could disagree with the
   *  episode the person was just shown. This says "start the one on the card",
   *  which is the only answer that can't surprise them. Main-window side
   *  revalidates both numbers before playing anything. */
  | { type: 'play-next'; season: number; episode: number }
  /** Report in-progress playback to the tracking services.
   *
   *  Raised on TRANSITIONS only — started, paused, stopped — not on a timer.
   *  Simkl's scrobble endpoints are a state machine, not a heartbeat, and a
   *  call per tick would be a request every few seconds for the whole length
   *  of a film.
   *
   *  Unlike mark-watched, this DOES carry its subject. A scrobble payload
   *  needs an id, a kind, a title and a coordinate — all of which the overlay
   *  already has — where mark-watched needs the full MediaItem, which it does
   *  not. Carrying it is what makes a title change correct: the outgoing stop
   *  and the incoming start describe different titles, and a receiver reading
   *  "whatever is playing now" would race the main window's own state and send
   *  the stop for the episode that just started. */
  | {
      type: 'scrobble'
      action: 'start' | 'pause' | 'stop'
      progress: number
      media: PlayerSessionMedia
    }
  | { type: 'notify'; tone: 'info' | 'error' | 'success'; message: string }
  /** Overlay -> main -> main window: OPEN the party panel. A command, for a
   *  panel that is not open yet — the only one of these three that main passes
   *  on to the main window rather than acting on and stopping. */
  | { type: 'set-party-panel-open'; open: boolean }
  /** Main window -> main: the party panel IS open, so the embedded video (and
   *  the overlay with it) is hidden until it closes — the video child covers
   *  the whole page and DOM can never composite over it, so showing
   *  main-window UI means removing the picture, not reordering windows. A
   *  report, not a command, which is why it is a separate event from
   *  set-party-panel-open rather than the same one sent the other way: a
   *  report that main echoed back would reach this window as an instruction to
   *  open, and one still in flight when the person closes the panel would land
   *  after them and re-open it.
   *
   *  Sent on the closed -> open edge, and again on every title change so a
   *  mainWindowUiOpen that has drifted false is repaired by the next thing
   *  played rather than staying wrong. */
  | { type: 'party-panel-open' }
  /** Main window -> main: the party panel has gone, so the video and overlay
   *  come back. The other half of the report pair above. See playerBridge's
   *  handling of party-panel-open for why the picture was hidden at all, and
   *  mainWindowUiOpen for why main takes this window's word for the close
   *  rather than inferring it from playback ending. Sent on every open ->
   *  closed edge whatever is playing, and once on mount so a main process that
   *  outlived a renderer reload cannot be left holding a stale "open" — which
   *  would keep the video hidden indefinitely. */
  | { type: 'party-panel-closed' }
  /** The controls' reveal edge. The overlay window takes mouse input for the
   *  whole session either way (see playerWindow.ts's INPUT note); what main
   *  decides from this is when the KEYBOARD should follow the controls
   *  (playerBridge's set-interactive handling). */
  | { type: 'set-interactive'; interactive: boolean }
  /** Whether this window is actually listening for forwarded input yet.
   *
   *  Sent when the PlayerInputEvent subscription is established and again when
   *  it goes away. Main cannot infer it: the overlay window exists well before
   *  its renderer has mounted anything, and webContents.send to a window with
   *  no listener is silently dropped. Without this, mpv's safety inputs would
   *  be forwarded into nothing during startup or after a renderer failure —
   *  precisely the states those bindings exist for. */
  | { type: 'set-input-ready'; ready: boolean }
