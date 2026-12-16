// Owns the "now playing" session: resolving a title's bytes into a local
// StreamCache server and handing that to the embedded player, plus the
// subtitle/thumbnail/cache IPC around it. Active playback is module-level
// singleton state — there is only ever one now-playing session for the whole
// app, not per-window state, and playerBridge.ts's mpv instance deliberately
// matches that shape.
//
// streamCache.ts is the sole owner of the upstream connection to a title's
// remote debrid link. That has not changed with the playback engine, and is
// not something mpv's own --cache replaces: it exists because TorBox caps
// concurrent connections per link, and because a per-title on-disk cache is
// what the Downloads page lists and what a later resume reuses. mpv, like the
// <video> element before it, only ever reads from that one local server.
//
// What DID change: there is no transcode. The old pipeline probed the file with
// ffprobe, decided whether Chromium could decode its audio, and if not (which
// was most real releases — AC3/E-AC3/DTS are all outside what a <video> element
// accepts) re-encoded audio through ffmpeg into a live fragmented-MP4 HTTP
// stream, baking one chosen audio track into the bytes because the element has
// no track-selection API. Every seek and every track change was a full restart
// of that pipeline. mpv demuxes and decodes locally, so none of it is needed —
// see mpv.ts's header.

import { app } from 'electron'
import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'

import { MEDIA_HUB_CHANNELS } from '../../shared/media-hub/ipc-channels'
import type {
  PlaybackRelease,
  CacheSessionMeta,
  MediaTracks,
  PlaybackResult,
  StreamCacheEntry,
  StreamCacheUsage,
  SubtitleSelection,
  SubtitlesApplyResult
} from '../../shared/media-hub/types'
import { handle } from './ipcGuard'
import { languageFit, languageName, type LanguageFit } from '../../shared/media-hub/language'
import { sendToRenderer } from './rendererBridge'
import { getPlaybackBufferSeconds } from '../../shared/media-hub/playbackBuffer'
import { normalizeVideoScaling } from '../../shared/media-hub/videoScaling'
import type { PlayerSessionMedia } from '../../shared/media-hub/player'
import { subtitleProviderName } from '../../shared/media-hub/subtitleProviders'
import { metadata } from './catalog'
import { nextEpisodeInOrder, type NextEpisodeRef } from '../../shared/media-hub/nextEpisode'
import { hasAired } from '../../shared/media-hub/catalog-logic'
import { reportPreparation } from './playbackProgress'
import { mpvPath } from './mpv'
import { ScrubThumbnailer } from './scrubThumbnailer'
import {
  addSubtitleFileToPlayer,
  applyStoredNightMode,
  applyStoredSubtitleStyle,
  ensureSubtitleLanguage,
  getSessionSnapshot,
  noteSubtitleChoice,
  subtitleChoiceCount,
  pushSessionSnapshot,
  nightModeEnabled,
  holdPlayerForNextTitle,
  playerHeld,
  revealHeldPlayer,
  startPlayerSession,
  stopPlayerSession,
  storedSubtitleStyle
} from './playerBridge'
import { lanCacheAwareFetch } from './lanCache'
import { readSettings } from './settingsStore'
import { logError } from './logger'
import { setPressure } from './taskScheduler'
import {
  cacheRootDir,
  clearAllSessions,
  createStreamCache,
  deleteCacheSession,
  listCacheSessions,
  memoryModeEnabled,
  MIN_CACHE_BYTES
} from './streamCache'
import { downloadSubtitleText, searchSubtitles } from './subtitlesService'
import {
  assertCurrent,
  createSupersession,
  isSuperseded,
  PlaybackSupersededError
} from './playbackSupersession'

export { mpvPath } from './mpv'

/** True while a title is actively playing (has a live stream-cache
 *  session) — see appIpc.ts's stream-cache-location handlers, which
 *  refuse to change the cache folder while this is true rather than
 *  leaving the active session's directory behind at the old location
 *  with no way back to it (a live StreamCache instance keeps writing to
 *  the root it captured at start() regardless of a later setting change,
 *  and every list/prune/clear call only ever resolves the CURRENT
 *  setting). */
export function hasActivePlayback(): boolean {
  return Boolean(streamCache.getActiveToken())
}

// The sole owner of the upstream connection to the current title's remote
// link (see streamCache.ts's own header comment). Everything downstream reads
// from its local cache server — the player itself, and the throwaway mpv
// process that captures scrub-bar thumbnails — so the remote link is opened
// exactly once no matter what else needs bytes.
// The paired cache daemon is reached only through its pinned TLS
// certificate; every other upstream uses the ordinary fetch.
const streamCache = createStreamCache({ fetchImpl: lanCacheAwareFetch })
// Disk-hygiene backstop for a title that was closed before being marked
// watched (its cache is deliberately left in place for a likely near-term
// resume — see stopPlayback's own comment), so a cache dir from days ago
// doesn't sit around forever.
//
// The hourly cadence is unchanged but the timer is gone: this is now one
// of backgroundJobs.ts's registered jobs, which is also what stops it
// running while something is playing. The startup run is gone with it —
// it fired at import time, before a window even existed, competing with
// the app getting on screen for a sweep of directories that had already
// been there for days and could wait ten more minutes.

// The scrub-bar thumbnail's serialiser — see the playbackThumbnail handler.
let thumbnailRequest = 0
// One hidden mpv kept open on the title for scrub previews — see
// scrubThumbnailer.ts. Closed whenever playback stops.
const scrubThumbnailer = new ScrubThumbnailer(mpvPath)
let thumbnailInFlight: Promise<void> = Promise.resolve()

// StreamCache's local server URL for the current title — what mpv actually
// opens. Distinct from the real, remote debrid link, which only
// streamCache.start() ever touches directly. Thumbnail capture reads from
// this one too, so it never costs a second connection to the remote link.
let activeCacheUrl = ''

// One ticket per openPlayback; the next open, or a stopPlayback, makes it
// stale — see playbackSupersession.ts for the race this closes.
const opens = createSupersession()
/** Counts openPlayback calls, so a superseded one can tell a stop (nothing
 *  newer is opening) from a newer title (which is). */
let openSequence = 0

/** What a held open (see preparePlayback's `held`) still has to do to go on
 *  screen, and which open it belongs to. Null when nothing is held. */
let pendingReveal: { open: number; reveal: () => void } | null = null
// One ticket per play:stream request (the whole copy loop, not one copy).
// A stopPlayback — the window's Cancel, or the stop it sends before every
// new play — ends the request, so it stops trying copies.
const playRequests = createSupersession()

/** Starts a play:stream request. The check goes false once a newer request
 *  starts or playback is stopped. */
export function beginPlayRequest(): () => boolean {
  // A press of Next (or any other play) is what the prefetch was getting
  // ready for: its connection is handed back now, not once a copy opens.
  void prefetcher?.cancel()
  return playRequests.take()
}

/** The episode playing and the one after it, for the next-episode prefetch
 *  (nextEpisodePrefetch.ts), bound to the open that announced them. */
export interface NextEpisodeWatch {
  media: PlayerSessionMedia
  next: NextEpisodeRef
  /** True while that open is still the one in the player. */
  current: () => boolean
  /** Whether the playing file is on disk from about here to its end. */
  cachedToEnd: (seconds: number) => boolean
}

export interface NextEpisodePrefetcher {
  watch(target: NextEpisodeWatch): void
  /** Stops anything in flight; resolves once its writes have settled. */
  cancel(): Promise<void>
}

/** Registered by nextEpisodePrefetch.ts rather than imported, which would be
 *  a cycle: the prefetcher resolves and mints through torbox.ts, which opens
 *  through this file. Null until registration, and in tests. */
let prefetcher: NextEpisodePrefetcher | null = null

export function setNextEpisodePrefetcher(next: NextEpisodePrefetcher | null): void {
  prefetcher = next
}
let activeMediaTracks: MediaTracks = { video: [], audio: [], subtitle: [], probed: false }
/** The external subtitle file (if any) written for the current title, deleted
 *  with the session. Now handed to mpv via sub-add rather than to a transcode
 *  restart that never read it. */
let activeSubtitlePath = ''

/** 10GB until the person visits Settings — deliberately not "unbounded" as
 *  the out-of-the-box default, since nobody should have their disk start
 *  filling up before ever touching a cache-size setting. An explicit `0`
 *  (the settings UI's own "unbounded/drive-limited" preset) is different
 *  from "never configured" and is honored as-is. */
const DEFAULT_STREAM_CACHE_MAX_BYTES = 10 * 1024 * 1024 * 1024

function resolveStreamCacheMaxBytes(): number {
  const raw = readSettings().streamCacheMaxGb
  if (raw === undefined || raw === null) return DEFAULT_STREAM_CACHE_MAX_BYTES
  const gb = Number(raw)
  if (!Number.isFinite(gb) || gb <= 0) return 0 // explicit unbounded/drive-limited
  return Math.max(MIN_CACHE_BYTES, gb * 1024 * 1024 * 1024)
}

export function subtitleCacheDir(): string {
  return path.join(app.getPath('userData'), 'subtitles-cache')
}

/** StreamCache's local URL for whatever is playing right now, or empty
 *  string when nothing is. See activeCacheUrl above — same URL thumbnail
 *  capture reads from, for the same reason: no second connection to the
 *  remote link. Used by movieHash.ts to hash the exact release somebody is
 *  actually watching for a frame-accurate subtitle search. */
/**
 * Re-applies the storage answer to whatever is playing right now.
 *
 * Called when the setting changes rather than only when a session starts,
 * because the change that matters most is the one made mid-film: without
 * this, "do not keep media on this device" took effect on the NEXT title
 * and the current one carried on filling the disk.
 */
export async function applyStoragePolicyToPlayback(): Promise<void> {
  await streamCache.applyStoragePolicy()
  // THE SESSIONS THAT ARE NOT PLAYING MATTER JUST AS MUCH. Somebody who
  // has watched three films and then says "keep nothing on this device"
  // has three session directories on their disk, and at most one of them
  // is the live one the call above deals with. Leaving the rest to the 24h
  // prune makes the setting true of the next film and not of the ones
  // already sitting there, which is not what it says.
  //
  // clearAllSessions skips whatever is in activeCacheTokens, so the live
  // session is not pulled out from under the player mid-frame.
  if (memoryModeEnabled()) await clearAllSessions()
}

/** The release playing — its name and, for a torrent, its info hash —
 *  for the subtitle providers' exact-release lookups. Null between titles. */
export function activeRelease(): PlaybackRelease | null {
  return getSessionSnapshot()?.media?.release ?? null
}

export function activeStreamUrl(): string {
  return activeCacheUrl
}

function clearActiveSubtitle(): void {
  if (activeSubtitlePath) {
    try {
      fs.unlinkSync(activeSubtitlePath)
    } catch {
      // best-effort cleanup only
    }
    activeSubtitlePath = ''
  }
}

/**
 * Starts playback of `url`: opens a StreamCache session for it and hands that
 * cache's local server to the embedded player, which demuxes and decodes it
 * directly. Also used by torbox.ts's play:stream handler.
 *
 * There is no codec decision here anymore. The old version probed the file and
 * branched into an ffmpeg transcode whenever Chromium could not decode its
 * audio — which was most real releases — see this file's header.
 */
export async function preparePlayback(
  url: string,
  cacheMeta?: CacheSessionMeta,
  /** Tier 1: play this already-complete cache session instead of opening a
   *  remote link. `url` is ignored (and is '') on this path. */
  localToken?: string,
  /** The play:stream request this open belongs to; false once that request
   *  has been stopped or replaced. */
  request: () => boolean = () => true,
  /** Open it paused and off screen, and leave the overlay unnamed, until
   *  revealPlayback — so play:stream can look at a copy's tracks behind the
   *  loading screen and move on to another without the film visibly
   *  starting over each time. */
  { held = false }: { held?: boolean } = {}
): Promise<PlaybackResult> {
  try {
    return await openPlayback(url, cacheMeta, localToken, request, held)
  } catch (error) {
    // Overtaken: the backpressure is the business of whatever replaced this
    // (a newer title has just raised it, a stop has already released it).
    if (isSuperseded(error)) throw error
    // Nothing is playing, so the backpressure raised below has to come
    // back off here. Every SUCCESSFUL end-of-playback path goes through
    // stopPlayback, which releases it — but a preparation that throws
    // reaches none of them: the renderer's rejected stream.play only
    // shows an error, and never calls playback.stop. Without this, one
    // unresolvable link would leave maintenance work suspended and
    // background work throttled for the rest of the session, with
    // nothing playing to explain why.
    setPressure('playback', 'idle')
    throw error
  }
}

/**
 * The person's audio and subtitle languages, as playback reads them. Each
 * defaults to English on its own, the same default Settings shows and the
 * subtitle search uses — an unset subtitle language does not follow the
 * audio one, so someone who chose Japanese audio still gets English
 * subtitles.
 */
export function playbackLanguages(): { audio: string; subtitles: string } {
  const settings = readSettings()
  return {
    audio: settings.audioLanguage || 'en',
    subtitles: settings.subtitleLanguage || 'en'
  }
}

/**
 * Said once, after play:stream has settled on a copy, when that copy still
 * lacks the wanted audio — so "why is this episode in Japanese" has an
 * answer, and the Audio menu is right there. Names the subtitles when the
 * copy has them in the wanted language, since that is why it was chosen.
 */
export function notifyLanguageShortfall(tracks: MediaTracks, fit: LanguageFit): void {
  if (fit.audio) return
  const { audio, subtitles } = playbackLanguages()
  const playing = tracks.audio[0]?.label || tracks.audio[0]?.language || 'another language'
  sendToRenderer(MEDIA_HUB_CHANNELS.playerUiEvent, {
    type: 'notify',
    tone: 'info',
    message: fit.subtitles
      ? `No copy with ${languageName(audio)} audio — playing ${playing} with ${languageName(subtitles)} subtitles.`
      : `No ${languageName(audio)} audio in this release — playing ${playing}.`
  })
}

/** The subtitle choice count when a provisional copy started playing — see
 *  holdLanguageSettle. Null when no provisional copy is waiting. */
let provisionalSince: number | null = null

/** Called by play:stream when it leaves a provisional copy unsettled. A
 *  subtitle picked while the renderer searches again is the person's
 *  choice, and the settle that may follow must not undo it. */
export function holdLanguageSettle(): void {
  provisionalSince = subtitleChoiceCount()
}

/** The held count, once: whoever settles the provisional copy takes it. */
export function takeHeldLanguageSettle(): number | undefined {
  const since = provisionalSince ?? undefined
  provisionalSince = null
  return since
}

/**
 * What follows settling on a copy: subtitles in the wanted language
 * switched on if it has them, fetched from a provider if it has none, and —
 * when it lacks the wanted audio — one toast saying what is playing. Run by
 * play:stream, or — for a provisional copy the renderer may still replace —
 * by playback:language-settle once the renderer knows it will not.
 *
 * With the wanted audio, subtitles are only switched on or fetched when
 * "Show subtitles automatically" is on. That setting's own fetch-on-start
 * lived in the old <video> overlay and went with it in the move to mpv, so
 * a file with no subtitles in the wanted language showed none. Without the
 * wanted audio they always are (the fetch still honours the setting),
 * since nothing else on screen can be understood.
 *
 * `since` is the subtitle choice count the copy started from. If anything
 * has been chosen since, the toast still says what is playing, but nothing
 * is switched or fetched over that choice.
 */
export async function settleLanguageShortfall(
  tracks: MediaTracks,
  fit: LanguageFit,
  since = subtitleChoiceCount()
): Promise<void> {
  if (fit.audio && readSettings().autoSubtitlesEnabled === false) return
  const untouched = subtitleChoiceCount() === since
  if (fit.subtitles && untouched) {
    // With the right audio too: whether mpv's own `slang` choice turns on
    // subtitles in the language being spoken depends on its version's
    // subs-with-matching-audio default. A no-op when they already show.
    await ensureSubtitleLanguage(tracks, playbackLanguages().subtitles)
  }
  notifyLanguageShortfall(tracks, fit)
  // No subtitles in the wanted language in the file: fetch some.
  // Not awaited — playback has started, and the search can take seconds.
  if (!fit.subtitles && untouched) void fetchSubtitlesForShortfall(since)
}

/**
 * Works out which episode follows the one now playing, and pushes it into the
 * live session snapshot as a second update.
 *
 * Separate from the snapshot push it follows, and awaited by nobody, because
 * the answer costs a metadata read: warm from the 24h cache most of the time,
 * but a cold title is a live Cinemeta or Kitsu fetch, and making somebody wait
 * on that to start watching would be paying an episode ahead of time for
 * something they may never reach.
 *
 * Re-reads the snapshot before writing rather than closing over the one it was
 * called with. The read it awaits can outlive its own session — stop the title
 * and start another inside that window and the naive version would hang the
 * old show's next episode off the new one's card. Comparing identity first
 * makes that case a no-op instead.
 */
async function resolveNextUp(
  media: PlayerSessionMedia | null,
  /** True while the open that asked is still the one in the player. */
  stillOpen: () => boolean = () => true
): Promise<void> {
  if (!media?.id || media.kind === 'movie') return
  if (!Number.isFinite(media.seasonNumber) || !Number.isFinite(media.episodeNumber)) return
  try {
    // 'background' so a cold metadata fetch queues behind whatever the person
    // is actually doing. Nothing is waiting on this.
    const meta = await metadata(media.kind, media.id, 'background')
    const next = nextEpisodeInOrder(meta.videos, {
      season: media.seasonNumber,
      episode: media.episodeNumber
    })
    if (!next) return
    // In order, but only if it is out: nextEpisodeInOrder is deliberately
    // positional (see its header), so on the last aired episode of a
    // running show it names next week's — dated in the future, or flagged
    // `upcoming` with no date — and a card for that would autoplay into a
    // stream search that finds nothing. No card at all is the right answer,
    // exactly as at the end of a season; the walk must NOT skip on to a
    // later episode, which would be further from what just finished.
    const video = (meta.videos || []).find(
      (v) => v.season === next.season && v.episode === next.episode
    )
    if (video && !hasAired(video)) return
    const current = getSessionSnapshot()
    if (
      !current?.media ||
      current.media.id !== media.id ||
      current.media.seasonNumber !== media.seasonNumber ||
      current.media.episodeNumber !== media.episodeNumber
    ) {
      return
    }
    pushSessionSnapshot({ ...current, nextUp: next })
    if (stillOpen()) {
      prefetcher?.watch({
        media,
        next,
        current: stillOpen,
        cachedToEnd: (seconds) => streamCache.isCachedToEnd(seconds)
      })
    }
  } catch {
    // Best-effort, like every other metadata read in this file. No next
    // episode simply means the post-play card does not appear, which is the
    // same thing that happens at the end of a season — not an error worth
    // interrupting playback to report.
  }
}

async function openPlayback(
  url: string,
  cacheMeta?: CacheSessionMeta,
  localToken?: string,
  request: () => boolean = () => true,
  held = false
): Promise<PlaybackResult> {
  // StreamCache is the sole owner of the upstream connection to `url`. It is
  // started before the player opens anything, and mpv then reads only from its
  // local server — never the remote link. That constraint has not changed with
  // the engine: it exists because TorBox caps concurrent connections per link,
  // and mpv's own --cache is a readahead window, not a per-title on-disk cache
  // the Downloads page can list.
  //
  // Note what is NO LONGER here: an ffprobe pass against the remote link. It
  // ran before the cache opened, deliberately sequential so the two never
  // overlapped on that one connection. mpv reports the track list itself, so
  // the remote link is now touched by exactly one thing.
  // Everything the app does in the background — the catalog crawls, the
  // franchise-grouping pass, the watch-history reconcile — stands down for
  // the duration. It competes for the same main thread mpv's IPC and the
  // stream cache's fills run on, and for the same bandwidth the person is
  // trying to watch a film over. Raised before the upstream connection
  // opens rather than after the player appears, so the queue is already
  // quiet by the time the first bytes are being pulled.
  const open = opens.take()
  const mine = ++openSequence
  pendingReveal = null
  const current = (): boolean => open() && request()
  setPressure('playback', 'critical')
  // A next-episode prefetch still writing must be done before the stream
  // cache starts: when this IS that episode, the cache adopts the very
  // session it was writing into, and the two use the same chunk names.
  await prefetcher?.cancel()
  assertCurrent(current)
  // Tier 1 skips the connect stage entirely — there is nothing to connect
  // to. Every byte is already on this disk, so this path works with the
  // network unplugged, which is the point of putting it first.
  const cacheResult = localToken
    ? await streamCache.startLocal(localToken, undefined, cacheMeta)
    : await (async () => {
        reportPreparation('connect', 'Connecting to the source')
        return streamCache.start(
          url,
          // Not known yet — the duration now arrives from mpv after the file
          // opens, where ffprobe used to supply it before this call.
          // streamCache.setDuration below closes that gap; until then the
          // retention window uses its chunk-count fallback.
          undefined,
          resolveStreamCacheMaxBytes(),
          cacheMeta
        )
      })()
  // Overtaken while the cache was opening: the session it opened is no
  // longer this request's to hand to the player.
  assertCurrent(current)
  activeCacheUrl = cacheResult.url
  const settings = readSettings()
  reportPreparation('buffer', 'Opening the file')
  // Everything the old branch below this point did — probing codecs, deciding
  // whether ffmpeg was needed, picking a track to bake into `-map 0:a:N`,
  // detecting a hardware encoder, capping the encode height — existed to work
  // around a <video> element that can only be handed one audio track in a codec
  // Chromium happens to decode. mpv demuxes and decodes the source as-is, so
  // the whole decision collapses into opening the file.
  //
  // `alang`/`slang` express the language *preference*; mpv resolves it against
  // the container itself and reports back which track it chose. That replaces
  // selectTranscodeAudioTrack's job of picking a track AND its unfortunate
  // second job of steering away from TrueHD/DTS, which existed only because
  // downmixing those through ffmpeg produced packets Chromium's decoder
  // rejected mid-playback. Nothing is downmixed now, so the best track is
  // simply playable.
  // Resume is not passed here: the overlay fetches the saved position and
  // issues a seek once loaded, which is now instant and in-place. (mpv's
  // `start` option would let the demuxer open AT the resume point instead of
  // opening at 0 and repositioning — a real, if small, saving on StreamCache's
  // first fill. Left for when resume moves into this call deliberately, rather
  // than plumbed through unused.)
  const { tracks } = await startPlayerSession(activeCacheUrl, {
    audioLanguage: settings.audioLanguage || 'en',
    subtitleLanguage: settings.subtitleLanguage || undefined,
    bufferSeconds: getPlaybackBufferSeconds(settings.playbackBuffer),
    videoScaling: normalizeVideoScaling(settings.videoScaling),
    mediaId: cacheMeta?.catalogId,
    mediaKind: cacheMeta?.mediaKind,
    held
  })
  // A stop or a newer title while mpv was loading: whatever comes next owns
  // the player and the snapshot, so nothing below may be written for this one.
  if (!current()) {
    // A stop that raced the load can have finished its teardown before mpv
    // did, leaving this title playing with nobody waiting for it. Undone
    // here unless a newer open has begun, which replaces it anyway (and
    // whose cache session a stop here would end).
    if (openSequence === mine) {
      activeCacheUrl = ''
      scrubThumbnailer.dispose()
      await Promise.all([streamCache.stop(), stopPlayerSession()]).catch(() => {})
    }
    throw new PlaybackSupersededError()
  }
  activeMediaTracks = tracks
  // Whether the file has the wanted audio is play:stream's question now —
  // it may open other copies before settling, and reports the outcome once
  // with notifyLanguageShortfall below.
  // Now that mpv has opened the file, hand its duration to the cache so the
  // retention window can size itself in bytes rather than chunk counts.
  streamCache.setDuration(tracks.durationSeconds)

  // Tell the overlay window what it is playing. Its own state channel only
  // carries mpv's properties — position, tracks, cache state — none of which
  // say which title this is, so without this the control bar has a real
  // scrubber above a blank name. `cacheMeta` already carries exactly these
  // fields because the Downloads page lists cached sessions by them.
  // Re-applied per title, not once at startup: mpv resets these along with
  // everything else on `loadfile`, so a look somebody set would quietly revert
  // on the next episode.
  const subtitleStyle = storedSubtitleStyle()
  await applyStoredSubtitleStyle()
  await applyStoredNightMode()

  const sessionMedia = cacheMeta
    ? {
        id: cacheMeta.catalogId ?? '',
        title: cacheMeta.title,
        kind: cacheMeta.mediaKind ?? 'movie',
        seasonNumber: cacheMeta.seasonNumber,
        episodeNumber: cacheMeta.episodeNumber,
        episodeTitle: cacheMeta.episodeTitle,
        posterUrl: cacheMeta.posterUrl,
        // A tier-1 replay is handed thin metadata (no release: the local
        // candidate never knew one); the session's own manifest does.
        release: cacheMeta.release ?? cacheResult.meta?.release
      }
    : null
  const name = (): void =>
    pushSessionSnapshot({
      media: sessionMedia,
      tracks: activeMediaTracks,
      // Resume is applied by the overlay itself (seeks are in-place now), so this
      // is informational rather than something to act on.
      resumeSeconds: 0,
      // Not known yet, deliberately — see resolveNextUp below, and the field's
      // own note in shared/media-hub/player.ts about why "not yet" and "none"
      // look the same here and why that costs the overlay nothing.
      nextUp: null,
      settings: {
        bufferSeconds: getPlaybackBufferSeconds(settings.playbackBuffer),
        autoSubtitlesEnabled: settings.autoSubtitlesEnabled !== false,
        subtitleLanguage: settings.subtitleLanguage || 'en',
        audioLanguage: settings.audioLanguage || 'en',
        autoplayNextEnabled: settings.autoplayNextEnabled !== false,
        subtitleStyle,
        nightModeEnabled: nightModeEnabled()
      }
    })
  const announce = (): void => {
    name()
    // Fire-and-forget, AFTER the snapshot above has gone out. Finding the next
    // episode is a metadata read — cached in the common case, a live Cinemeta/
    // Kitsu fetch in the cold one — and playback must never wait behind it.
    // Nothing needs the answer until the credits start, which is at minimum
    // most of an episode away.
    void resolveNextUp(sessionMedia, () => open() && openSequence === mine)
  }
  // Held: the overlay is not told which title this is until it goes on
  // screen. Its resume seek and bookmark saves key off that, and a copy that
  // is about to be replaced must not take them.
  if (held) pendingReveal = { open: mine, reveal: announce }
  else announce()

  return {
    ok: true,
    player: 'embedded',
    tracks: activeMediaTracks,
    selection: { audio: activeMediaTracks.audio.find((track) => track.default)?.ordinal ?? 0 },
    // The player reads from StreamCache's local server directly. Kept in the
    // result because the Downloads page and the party-sync paths still key off
    // it; the renderer no longer loads it into anything itself.
    url: activeCacheUrl
  }
}

/** Clears active playback state (URL/tracks/subtitle file), and tears down
 *  StreamCache and any running ffmpeg transcoder. `deleteCache` (passed
 *  from the renderer's real close, gated on the title having already
 *  crossed the 80%-watched mark — see PlaybackOverlay's markedWatchedRef)
 *  deletes the title's cache directory outright rather than leaving it for
 *  the idle sweep; otherwise the cache is left on disk for a likely
 *  near-term resume. */
/**
 * Puts the copy a held open left in the player on screen — see
 * preparePlayback's `held`. A no-op when nothing is held, or when what is
 * held is no longer the open in the player.
 */
export async function revealPlayback(): Promise<void> {
  const pending = pendingReveal
  pendingReveal = null
  if (!pending || pending.open !== openSequence || !activeCacheUrl) return
  pending.reveal()
  await revealHeldPlayer()
}

/** Whether a held open is still waiting to go on screen — including one
 *  whose load failed after the hold went on, which left a paused, hidden
 *  player and its cache session behind with nothing to reveal. */
export function playbackHeld(): boolean {
  if (playerHeld()) return true
  return pendingReveal !== null && pendingReveal.open === openSequence && Boolean(activeCacheUrl)
}

export async function stopPlayback(deleteCache = false): Promise<void> {
  // First, so an open or a copy loop waiting on the network sees itself
  // ended the moment it wakes.
  opens.supersede()
  playRequests.supersede()
  pendingReveal = null
  // Released here rather than in a `finally` around playback, because this
  // is the one function every end-of-playback path goes through — the
  // renderer closing the player, a new title replacing this one, and the
  // app quitting. A missed release would leave background work suspended
  // for the rest of the session with nothing playing to explain it.
  setPressure('playback', 'idle')
  activeCacheUrl = ''
  scrubThumbnailer.dispose()
  activeMediaTracks = { video: [], audio: [], subtitle: [], probed: false }
  // Nothing is playing to get the next episode ready for. What it already
  // wrote stays: a press of Next is often a stop and a play.
  await prefetcher?.cancel()
  clearActiveSubtitle()
  // Unloads the title and closes the control overlay, which is also what
  // destroys mpv's embedded video window and reveals the app UI behind it. The
  // mpv process itself stays alive and idle so the next title is a `loadfile`
  // rather than a respawn.
  await Promise.all([
    deleteCache ? streamCache.deleteSession() : streamCache.stop(),
    stopPlayerSession()
  ])
}

interface SubtitlesApplyPayload {
  provider?: unknown
  fileId?: unknown
  downloadPath?: unknown
}

/**
 * Validates the untrusted subtitle selection coming back over IPC into a
 * SubtitleSelection, or throws.
 *
 * Which field has to be valid depends on the provider, so the provider is
 * checked first and the other field is discarded rather than trusted: a
 * payload claiming `subdl` never reaches the OpenSubtitles download path on
 * the strength of a fileId it also happened to carry. The archive path
 * itself is re-validated at the point of use (subdl.ts's
 * resolveSubdlDownloadUrl), which is the actual SSRF boundary — this only
 * rejects the obviously malformed early, with a message the menu can show.
 */
function parseSubtitleSelection(payload: SubtitlesApplyPayload | undefined): SubtitleSelection {
  if (payload?.provider === 'subdl' || payload?.provider === 'subtitledb') {
    const downloadPath = String(payload?.downloadPath || '')
    if (!downloadPath) throw new Error('Invalid subtitle selection.')
    return { provider: payload.provider, fileId: 0, downloadPath }
  }
  const fileId = Number(payload?.fileId)
  if (!Number.isInteger(fileId) || fileId <= 0) throw new Error('Invalid subtitle selection.')
  return { provider: 'opensubtitles', fileId, downloadPath: '' }
}

/**
 * Fetches subtitles in the wanted language and switches them on, for a copy
 * play:stream settled on with no subtitles in that language — see
 * settleLanguageShortfall. Off when the person turned automatic subtitles off. Best-effort: a search that finds nothing leaves
 * the Subtitles menu exactly as it was, and the shortfall toast has already
 * said why. Prefers a row whose hash matched the file playing, since that
 * one is timed to this exact release.
 */
export async function fetchSubtitlesForShortfall(
  /** The subtitle choice count to measure "chosen since" from. */
  since = subtitleChoiceCount()
): Promise<void> {
  if (readSettings().autoSubtitlesEnabled === false) return
  const media = getSessionSnapshot()?.media
  // The cache URL, which every session has — a copy played from this disk
  // has no remote link at all, and is as likely to need subtitles as any.
  const playing = activeCacheUrl
  if (!media || !playing) return
  // Any subtitle chosen after `since` — by hand, from the menu — wins;
  // this fetch then lands nothing.
  const { subtitles } = playbackLanguages()
  try {
    const results = await searchSubtitles(
      { id: media.id, type: media.kind, title: media.title },
      { language: subtitles, season: media.seasonNumber, episode: media.episodeNumber }
    )
    const pick = results.find((result) => result.hashMatch) ?? results[0]
    // The title may have changed while the search ran.
    if (!pick || activeCacheUrl !== playing || subtitleChoiceCount() !== since) return
    await applySubtitleSelection(pick, since)
    sendToRenderer(MEDIA_HUB_CHANNELS.playerUiEvent, {
      type: 'notify',
      tone: 'info',
      message: `Added ${languageName(subtitles)} subtitles from ${subtitleProviderName(
        pick.provider
      )}.`
    })
  } catch (error) {
    logError('media-hub:subtitles:auto', error)
  }
}

/** Downloads one provider row, writes it as an .srt and loads it into the
 *  player, selected. Returns the subtitle ordinal it landed on. `since`,
 *  for an automatic fetch, is the choice count it started from: any choice
 *  made after it cancels this one. A newer apply always cancels an older
 *  one still downloading, so the last thing chosen is what shows. */
async function applySubtitleSelection(
  payload: SubtitlesApplyPayload | undefined,
  since?: number
): Promise<number> {
  if (since !== undefined && subtitleChoiceCount() !== since) {
    throw new Error('A subtitle was chosen meanwhile.')
  }
  const mine = noteSubtitleChoice()
  // activeCacheUrl is set for every session, a local one included. The
  // remote link this used to check is empty for a copy played from this
  // disk, which refused subtitles for every one.
  if (!activeCacheUrl) throw new Error('No active media is available for subtitles.')
  const playing = activeCacheUrl
  const srtText = await downloadSubtitleText(parseSubtitleSelection(payload))
  // The download takes a while; another title may have started meanwhile,
  // and this file must not land in it.
  if (activeCacheUrl !== playing) {
    throw new Error('The title changed before the subtitles arrived.')
  }
  if (subtitleChoiceCount() !== mine) throw new Error('A subtitle was chosen meanwhile.')
  clearActiveSubtitle()
  const dir = subtitleCacheDir()
  fs.mkdirSync(dir, { recursive: true })
  const filePath = path.join(dir, `${crypto.randomBytes(16).toString('hex')}.srt`)
  fs.writeFileSync(filePath, srtText, { mode: 0o600 })
  activeSubtitlePath = filePath
  // Handed straight to the player rather than converted or burned in. Both
  // of the old branches are gone: the renderer no longer mounts a WebVTT
  // <track> (so nothing calls srtToVtt, and with it goes the silent failure
  // where an .ass or frame-based .sub came back from a provider, got
  // `WEBVTT` stapled to the front, and produced a track with zero parseable
  // cues that the app reported as success), and the compatibility branch
  // that restarted the transcode with an `externalSubtitlePath`
  // buildFfmpegArguments never actually read is gone with the transcode.
  return addSubtitleFileToPlayer(filePath)
}

export function registerPlaybackIpc(): void {
  handle<SubtitlesApplyPayload | undefined, SubtitlesApplyResult>(
    MEDIA_HUB_CHANNELS.subtitlesApply,
    async (_event, payload) => {
      const ordinal = await applySubtitleSelection(payload)
      return { ok: true, ordinal }
    }
  )

  handle<undefined, { ok: true }>(MEDIA_HUB_CHANNELS.playbackLanguageSettle, async () => {
    const since = takeHeldLanguageSettle()
    // The provisional copy is the one: it goes on screen now.
    await revealPlayback()
    if (activeCacheUrl) {
      const { audio, subtitles } = playbackLanguages()
      await settleLanguageShortfall(
        activeMediaTracks,
        languageFit(activeMediaTracks, audio, subtitles),
        since
      )
    }
    return { ok: true }
  })

  // The window is about to start another title over the one playing — see
  // holdPlayerForNextTitle. Nothing playing is nothing to hold.
  handle<undefined, { ok: true }>(MEDIA_HUB_CHANNELS.playbackHoldForNext, async () => {
    if (activeCacheUrl) await holdPlayerForNextTitle()
    return { ok: true }
  })

  handle<{ watched?: boolean; onlyUrl?: unknown } | undefined, { ok: true }>(
    MEDIA_HUB_CHANNELS.playbackStop,
    async (_event, payload) => {
      // `onlyUrl`: the window cleaning up after a play it had already given
      // up on. That play's session may be long gone, and an untargeted stop
      // here would end whatever replaced it.
      if (payload?.onlyUrl !== undefined && payload.onlyUrl !== activeCacheUrl) {
        return { ok: true }
      }
      await stopPlayback(Boolean(payload?.watched))
      return { ok: true }
    }
  )

  handle<number | undefined, string | null>(
    MEDIA_HUB_CHANNELS.playbackThumbnail,
    async (_event, seconds) => {
      if (!activeCacheUrl) return null
      const at = Number(seconds) || 0
      // One capture at a time, and only the latest asked for. A hover across
      // the scrub bar raises one of these per 250ms bucket, and each spawns
      // a whole mpv against the live cache; letting them run side by side
      // multiplied the reads competing with the film. The ones a faster
      // hover has already superseded answer nothing rather than queueing.
      const mine = ++thumbnailRequest
      await thumbnailInFlight
      if (mine !== thumbnailRequest) return null
      // Never from bytes that are not on disk yet. A read of an uncached
      // region is served by pulling the upstream connection away from the
      // playhead (streamCache's excursions), and a preview is worth nothing
      // if it costs the film a stall. Two layers: an estimate here spares
      // spawning an mpv that would fail, and the `?cached=1` mark on the
      // URL makes the server itself refuse the capture the moment it reads
      // anything not on disk — which is exact, where the estimate (a
      // timestamp against the file's average rate) cannot be.
      if (!streamCache.isPositionCached(at)) return null
      const capture = scrubThumbnailer.capture(`${activeCacheUrl}?cached=1`, at)
      thumbnailInFlight = capture.then(
        () => undefined,
        () => undefined
      )
      return capture
    }
  )

  handle<undefined, { ok: true; freedBytes: number }>(
    MEDIA_HUB_CHANNELS.subtitlesClearCache,
    () => {
      const dir = subtitleCacheDir()
      let freedBytes = 0
      let entries: string[] = []
      try {
        entries = fs.readdirSync(dir)
      } catch {
        return { ok: true, freedBytes: 0 }
      }
      for (const entry of entries) {
        const filePath = path.join(dir, entry)
        try {
          freedBytes += fs.statSync(filePath).size
          fs.unlinkSync(filePath)
        } catch {
          // Best-effort — a file already gone or locked shouldn't fail the
          // whole clear, same as any other cache-clear operation.
        }
      }
      return { ok: true, freedBytes }
    }
  )

  handle<undefined, StreamCacheEntry[]>(MEDIA_HUB_CHANNELS.streamCacheList, async () =>
    listCacheSessions(streamCache.getActiveToken())
  )

  handle<undefined, StreamCacheUsage>(MEDIA_HUB_CHANNELS.streamCacheUsage, async () => {
    const sessions = await listCacheSessions(streamCache.getActiveToken())
    const directory = cacheRootDir()
    let freeBytes: number | null = null
    try {
      const stat = await fsp.statfs(directory)
      freeBytes = stat.bavail * stat.bsize
    } catch {
      // statfs is not universal. Null rather than 0: an absence is honest,
      // and "0 bytes free" would be both alarming and untrue.
    }
    return {
      usedBytes: sessions.reduce((sum, entry) => sum + entry.cachedBytes, 0),
      freeBytes,
      directory
    }
  })

  handle<{ token?: unknown } | undefined, { ok: true }>(
    MEDIA_HUB_CHANNELS.streamCacheDelete,
    async (_event, payload) => {
      const token = String(payload?.token || '')
      if (token && token === streamCache.getActiveToken()) {
        throw new Error("Can't delete — this title is currently playing.")
      }
      await deleteCacheSession(token)
      return { ok: true }
    }
  )

  handle<undefined, { ok: true; freedBytes: number }>(
    MEDIA_HUB_CHANNELS.streamCacheClear,
    async () => ({ ok: true, freedBytes: await clearAllSessions() })
  )
}
