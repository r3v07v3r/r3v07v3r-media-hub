// Ported from r3v07v3r-media-hub's src/main.cjs — the TorBox API client
// (token()/torbox()/getJson()), account bootstrap (app:bootstrap, which
// also returns the account's TorBox mylist; torbox:connect,
// torbox:disconnect), stream discovery/resolution (stream:resolve, backed
// by the Meteor P2P addon + TorBox's checkcached), and playback kickoff
// (play:stream). Logic is preserved 1:1 (translated to TypeScript, not
// redesigned) — every error message, fallback path and field name below
// matches the original exactly.
//
// The original's single global `getJson` hardcoded a TorBox-specific side
// effect: `if (response.status===401 && String(url).startsWith(TORBOX))
// clearTorBoxToken()`. This port's httpClient.ts deliberately drops that
// coupling to stay a generic, dependency-free JSON fetcher shared by every
// backend domain (see that file's doc comment). `torboxFetch` below
// recreates the 401 behavior at this layer instead, wrapping httpClient's
// `fetchJson` for every TorBox-domain call in this file — both the ones
// that go through the `torbox()` helper and the ones (checkcached,
// createtorrent, requestdl) that hit the TorBox API directly with manual
// headers/FormData. The Meteor addon call in stream:resolve is not a
// TorBox URL, so it uses plain `fetchJson`, exactly as the original only
// special-cased TORBOX-prefixed URLs.

import type {
  CacheSessionMeta,
  CacheSourceRef,
  BootstrapResult,
  PlaybackResult,
  PlaybackRelease,
  StreamCandidate,
  StreamResolveResult,
  TorBoxConnectResult
} from '../../shared/media-hub/types'
import { MEDIA_HUB_CHANNELS } from '../../shared/media-hub/ipc-channels'
import { getDatabase } from './dbState'
import { fetchJson, type HttpError } from './httpClient'
import { handle } from './ipcGuard'
import { logError } from './logger'
import {
  addonTorboxCandidate,
  checkcachedShortlist,
  cometConfigPath,
  declaresPreferredLanguage,
  rankSafeStreams,
  releaseGroup,
  streamResolution,
  streamSizeGb,
  addonFileName,
  selectTorrentFile,
  titleMatchesRelease,
  validateTorBoxToken,
  type RawApiPayload,
  type SourcePreference,
  type TorBoxFile,
  guardedForPrefetch
} from './core'
import {
  NO_PLAYBACK_SOURCE_MESSAGE,
  answerFromCacheTiers,
  mediaServerCopyEndsSearch
} from './streamTierRules'
import { sanitizeTrackers } from './security'
import { isAllowedRemoteMediaUrl } from './playback'
import { jellyfinFingerprint } from './jellyfin'
import { findLocalCacheCandidate, isSessionToken } from './streamCache'
import { findMediaServerCandidate, mediaServerConfig, mediaServerStreamUrl } from './mediaSources'
import {
  findLanCacheCandidate,
  isLanCacheConnected,
  lanCacheFingerprint,
  lanCacheStreamUrl,
  syncTorBoxKeyToLanCache
} from './lanCache'
import {
  activeStreamUrl,
  holdLanguageSettle,
  playbackHeld,
  revealPlayback,
  playbackLanguages,
  takeHeldLanguageSettle,
  preparePlayback,
  settleLanguageShortfall,
  stopPlayback,
  beginPlayRequest
} from './playbackSession'
import { assertCurrent, isSuperseded, PlaybackSupersededError } from './playbackSupersession'
import {
  languageHuntAllowed,
  languageSearchExhausted,
  languageTryOrder,
  pickFallback,
  sourceKey,
  type LanguageFindings
} from './languageFallback'
import {
  languageFit,
  languageName,
  normalizeLanguage,
  type LanguageFit
} from '../../shared/media-hub/language'
import { reportPreparation } from './playbackProgress'
import {
  clearTorBoxToken,
  encrypt,
  getTorBoxToken,
  readSettings,
  writeSettings
} from './settingsStore'
import { streamReleaseName } from '../../shared/media-hub/streamQuality'
import { lanCacheContentKey } from '../../shared/lancache/wantedList'
import { animeEpisodeStreamAddress } from './animeSeasons'
import { knownTitles } from './titleNames'

export const TORBOX = 'https://api.torbox.app/v1/api'

/** Wraps httpClient's generic fetchJson with the TorBox-specific 401 side effect (clears the stored token and notifies the renderer) — see module doc comment. Use this, not fetchJson directly, for every TORBOX-prefixed request. */
async function torboxFetch<T = unknown>(url: string | URL, options?: RequestInit): Promise<T> {
  try {
    return await fetchJson<T>(url, options)
  } catch (error) {
    if ((error as HttpError).status === 401) {
      clearTorBoxToken()
      // A key TorBox refuses is no use to the LAN cache either.
      void syncTorBoxKeyToLanCache()
    }
    throw error
  }
}

/** Authenticated GET against the TorBox API. Throws if TorBox isn't connected. */
async function torbox<T = unknown>(
  pathname: string,
  query: Record<string, unknown> = {}
): Promise<T> {
  const auth = getTorBoxToken()
  if (!auth) throw new Error('TorBox is not connected.')
  const url = new URL(TORBOX + pathname)
  Object.entries(query).forEach(([k, v]) => {
    if (v !== undefined) url.searchParams.set(k, String(v))
  })
  return torboxFetch<T>(url, { headers: { Authorization: `Bearer ${auth}` } })
}

/** How long a resolved TorBox library entry stays usable without asking
 *  again. Its id and file list don't change once the torrent exists; the
 *  only thing that invalidates it is the person deleting it from their
 *  TorBox account, which the retry in play:stream recovers from. */
const TORBOX_ITEM_TTL_MS = 6 * 60 * 60 * 1000

/**
 * The caller's TorBox library entry for one info-hash.
 *
 * `/torrents/mylist` has no by-hash query, so finding one torrent means
 * pulling up to a thousand of them and scanning — a request that sat in
 * the critical path of every single play and grew with the library. Since
 * that response describes every torrent, not just the wanted one, one
 * fetch is used to warm the whole set: a play, a second play of anything
 * else, and a resume all hit the cache.
 *
 * `force` skips the cache, for the one case that can go stale — see
 * play:stream's retry.
 */
async function torboxItemForHash(hash: string, force = false): Promise<RawApiPayload | null> {
  const db = getDatabase()
  const key = (h: string): string => `torbox:item:v1:${h}`
  if (!force) {
    const cached = db.getCache<RawApiPayload>(key(hash))
    if (cached) return cached
  }
  // A forced lookup exists to recover from a stale answer, and TorBox keeps
  // one of its own: without bypass_cache the retry re-asked a question the
  // server could answer from the same cached body the first attempt got —
  // one click, two identical failures two seconds apart, which is what a
  // person's log showed for a torrent whose file list had not landed yet.
  const existing = await torbox<RawApiPayload>('/torrents/mylist', {
    limit: 1000,
    ...(force ? { bypass_cache: true } : {})
  })
  const list: RawApiPayload[] = Array.isArray(existing.data) ? existing.data : []
  let match: RawApiPayload | null = null
  const rows: Array<{ key: string; payload: RawApiPayload }> = []
  for (const entry of list) {
    const entryHash = String(entry?.hash || '').toLowerCase()
    if (!entryHash) continue
    if (entryHash === hash) match = entry
    // Only an entry that already carries its file list is worth keeping for
    // six hours. A torrent still being added arrives in the listing before
    // its files do, and warming that shell as if it were final turned every
    // play of it for the rest of the TTL into "no matching video file".
    if (!Array.isArray(entry?.files) || entry.files.length === 0) continue
    rows.push({ key: key(entryHash), payload: entry })
  }
  // One transaction for the whole warm. This sits on the play click, the
  // database is synchronous on the main thread, and a large library was up
  // to a thousand individually-committed multi-KB rows in a loop with no
  // await — a solid main-thread block at the exact moment playback start
  // needs the event loop responsive.
  db.putCacheBatch(rows, TORBOX_ITEM_TTL_MS)
  return match
}

/** Queries one P2P scraper add-on and returns only its infoHash-bearing candidates. Best-effort: a failed/timed-out add-on shouldn't take the other one (or the whole resolve) down with it — see streamResolve's own comment on why two add-ons are queried at all. */
async function fetchAddonStreams(url: string): Promise<StreamCandidate[]> {
  try {
    const result = await fetchJson<{ streams?: StreamCandidate[] }>(url)
    return (result.streams || []).filter((s) => /^[a-f0-9]{40}$/i.test(s.infoHash || ''))
  } catch {
    return []
  }
}

/**
 * The best available free text naming what a stream candidate actually
 * is, for title-matching (see titleMatchesRelease). The two add-ons don't
 * agree on where this lives: Torrentio puts the real release/torrent name
 * as `.title`'s first line (`.name` is just "Torrentio\n1080p", useless for
 * this); Comet leaves `.title` undefined and puts it in `.description`
 * instead (`.name` is similarly just "[TORRENT] Comet 2160p" — confirmed
 * live comparing a real Comet-sourced candidate against a real
 * Torrentio-sourced one for the same search).
 */
function streamReleaseText(stream: StreamCandidate): string {
  // One rule, shared with the ranking's release-group comparison — see
  // streamReleaseName for why they must not drift apart.
  return streamReleaseName(stream)
}

/** The cache-session identity for a resolve request, in exactly the shape
 *  play:stream writes. Returns undefined when the caller did not supply
 *  one, which disables the local tier rather than guessing wrong. */
function cacheMetaFor(
  payload: StreamResolvePayload,
  title: string | undefined
): CacheSessionMeta | undefined {
  const key = payload.cacheKey
  if (!key?.catalogId) return undefined
  return {
    title: title ?? '',
    catalogId: key.catalogId,
    seasonNumber: key.seasonNumber,
    episodeNumber: key.episodeNumber
  }
}

/** The two P2P scraper add-ons, queried in parallel and merged — one
 *  seam shared by the resolve handler and the pre-fetch feeder so the two
 *  can never drift on where candidates come from. See the resolve
 *  handler's comment for why both add-ons and why best-effort each. */
async function fetchDiscoveredRaw(type: string, id: string): Promise<StreamCandidate[]> {
  const config = cometConfigPath()
  const [comet, torrentio] = await Promise.all([
    fetchAddonStreams(
      `https://cometfortheweebs.midnightignite.me/${config}/stream/${type}/${encodeURIComponent(id)}.json`
    ),
    fetchAddonStreams(`https://torrentio.strem.fun/stream/${type}/${encodeURIComponent(id)}.json`)
  ])
  return dedupeByInfoHash([...comet, ...torrentio].map(addonTorboxCandidate))
}

/**
 * The best release to PRE-FETCH for a title — the feeder's half of the
 * hybrid model. Deliberately no checkcached call: TorBox having it cached
 * already is not a requirement for the daemon (submitting the torrent so
 * TorBox starts fetching it is precisely the daemon's job), and the
 * ranking's `cached` term is meaningless for work scheduled for tonight.
 * Same title guard, same safety filter, same person's limits as live
 * resolution.
 */
export async function discoverBestPrefetchCandidate(
  type: string,
  id: string,
  title: string | undefined
): Promise<StreamCandidate | null> {
  const preferences = readSettings()
  const limits = {
    maxResolution: Number(preferences.maxStreamResolution) || 0,
    maxSizeGb: Number(preferences.maxStreamSizeGb) || 0
  }
  const discoveredRaw = await fetchDiscoveredRaw(type, id)
  if (!discoveredRaw.length) return null
  // The same guard as live resolution, with the same names: the feeder
  // only has a tracked row's title, and for an anime that is the English
  // one while its releases are named in romaji — a guard that matched
  // nothing fell back to the whole unguarded result set, and an add-on's
  // wrong "exact" match could have the daemon fetch a related title.
  const titles = knownTitles(type, showKey(type, id), [title])
  // No fallback to the unguarded set here, unlike live resolution: a
  // person at the stream picker can see a wrong match and choose again,
  // but nobody is watching the daemon fetch tonight's file. A name that
  // matches none of the title's known names is a title this app cannot
  // vouch for, and "no prefetch" is the right answer for it.
  const discovered = guardedForPrefetch(discoveredRaw, titles)
  if (!discovered.length) return null
  return (
    rankSafeStreams(
      discovered,
      preferences.audioLanguage || 'en',
      limits,
      resolveSourcePreference(preferences.sourcePreference)
    )[0] ?? null
  )
}

/** Narrows a persisted settings value to a known preference. An unknown
 *  or absent value means the default, never a crash — settings files
 *  outlive the code that wrote them. */
function resolveSourcePreference(value: unknown): SourcePreference {
  return value === 'prefer-local' || value === 'prefer-quality' || value === 'balanced'
    ? value
    : 'balanced'
}

/** The candidate's torrent hash, lowercased, or '' when it has none.
 *  StreamCandidate.infoHash became optional when media-server candidates
 *  joined the same shape — every use below is on a torrent-only path, so
 *  this narrows once rather than at six call sites. */
function torrentHash(stream: StreamCandidate): string {
  return stream.infoHash?.toLowerCase() ?? ''
}

/** First-seen-wins dedupe across multiple add-ons' results — the same real torrent is often indexed by more than one, and rankStreams should only ever see it once. */
function dedupeByInfoHash(streams: StreamCandidate[]): StreamCandidate[] {
  const seen = new Set<string>()
  const result: StreamCandidate[] = []
  for (const s of streams) {
    const hash = torrentHash(s)
    // A candidate with no hash cannot be a scraper result; drop it rather
    // than letting one collapse every other hashless entry onto ''.
    if (!hash || seen.has(hash)) continue
    seen.add(hash)
    result.push(s)
  }
  return result
}

export interface StreamResolvePayload {
  type: string
  id: string
  /** The catalog title being searched for — optional (older callers/tests
   *  may omit it), in which case no title-based filtering happens at all.
   *  See titleMatchesRelease's own doc comment for what this guards
   *  against. */
  title?: string
  /** Other names the same title is released under — an anime's romaji
   *  name beside its English one. Every one of them is accepted by the
   *  title guard; see titleMatchesRelease. */
  altTitles?: string[]
  /** Skip the shortcut answers (this disk, the hour-cached answer, the
   *  cache daemon, the copy that played last) and search properly. Sent by
   *  the renderer when the copy a shortcut handed back turned out to lack
   *  the wanted audio, so there are other copies to try. */
  fresh?: boolean
  /** The identity play:stream will store on the cache session. Supplied so
   *  the local-cache tier compares like with like instead of guessing it
   *  from `id` — see the preload comment on resolve(). Optional: without
   *  it the local tier simply does not fire. */
  cacheKey?: { catalogId?: string; seasonNumber?: number; episodeNumber?: number }
}

interface PlayStreamPayload {
  stream: StreamCandidate
  mediaId?: string
  /** Same `type`/`id` stream:resolve was called with — NOT always equal to
   *  `mediaId` (anime's resolveId omits the season segment mediaId always
   *  has, see streamId.ts's own comment). Threaded through separately so
   *  play:stream can remember "the stream that actually worked" under the
   *  exact key stream:resolve will look it up by next time — see
   *  LAST_STREAM_TTL_MS's own comment for why. */
  type?: string
  resolveId?: string
  /** Renderer-supplied metadata for the stream-cache manifest (see
   *  streamCache.ts's meta.json) — the Downloads page's "Cached Streams"
   *  list reads this back. `catalogId` is the bare, routable catalog id;
   *  distinct from `mediaId` above, which is the composite
   *  `imdbId:season:episode` key used for stream resolution. All optional:
   *  a play:stream call that omits them just means this session won't show
   *  up with a title/poster in that list. */
  catalogId?: string
  title?: string
  posterUrl?: string
  season?: number
  episode?: number
  /** The episode's own name — carried through to the player session so
   *  the overlay's badge and title line can show it. */
  episodeTitle?: string
  /** The copies the ranking put after `stream`, in order. play:stream opens
   *  them in turn when `stream` turns out to lack the wanted audio — see
   *  playWithLanguageFallback. Optional: a manual pick or an older caller
   *  sends none, and plays exactly what it asked for. */
  alternates?: StreamCandidate[]
  /** The renderer will search again if this copy lacks the wanted audio,
   *  and calls playback:language-settle itself if it does not. So the
   *  subtitle switch, toast and provider download wait — a download for a
   *  copy about to be replaced spends a limited daily quota on nothing. */
  provisional?: boolean
}

/** How long play:stream's "last stream that actually worked for this
 *  title/episode" memory lives — see stream:resolve's own fast-path
 *  comment for what reads it. Long enough to matter for a real resume days
 *  later (the whole point), safe to be this generous because it's always
 *  re-verified live with a single-hash checkcached before ever being
 *  trusted, never assumed still good. */
const LAST_STREAM_TTL_MS = 14 * 24 * 60 * 60 * 1000

/**
 * The show an episode id belongs to, for memory that should span episodes.
 * An anime resolve id is `<kitsu id>:<episode>` (two segments); a series
 * one is `<imdb>:<season>:<episode>` (three); a movie's is itself.
 */
function showKey(type: string, id: string): string {
  if (type === 'movie') return String(id)
  const parts = String(id).split(':')
  // A show id is one segment ("tt123", a bare Kitsu number) or a prefixed
  // pair ("simkl:123", "kitsu:555"); whatever follows is coordinates —
  // however many, since a series position with no season is "id:episode".
  const prefixed = parts.length > 1 && /^[a-z]+$/i.test(parts[0]) && /^\d+$/.test(parts[1])
  return prefixed ? parts.slice(0, 2).join(':') : parts[0]
}

/**
 * The id the add-ons are searched with for this episode. The renderer
 * addresses an anime episode as `<show id>:<episode>`, but a later season
 * of a merged show is a Kitsu entry of its own, and the show's id with that
 * episode number is the FIRST season's episode — Solo Leveling S02E01
 * played S01E01. See animeEpisodeStreamId (serviceIds.ts).
 *
 * Applied to both stream:resolve's id and play:stream's resolveId, so every
 * memory keyed on them (the last copy that played, the release group, the
 * language findings, the rejected copies) keeps one key per real episode.
 * Idempotent: a season's own id fronts no group and comes back as it is.
 * Throws for a later season no member can be shown to be: no copy at all
 * rather than another season's.
 */
function streamAddressFor(type: string, id: string, season: number | null | undefined): string {
  const raw = String(id)
  if (type !== 'anime') return raw
  const show = showKey(type, raw)
  const episode = Number(raw.slice(show.length + 1))
  if (show === raw || !Number.isInteger(episode) || episode <= 0) return raw
  const address = animeEpisodeStreamAddress(show, season, episode)
  if (address) return address
  throw new Error(
    `Season ${season} of this show isn't matched to its own anime entry, so there's nothing to search for its episodes yet.`
  )
}

/** Asks TorBox to download a release it has not cached yet, so it becomes
 *  playable a few minutes later — createtorrent without play:stream's
 *  `add_only_if_cached`, which is exactly what makes it a real request. */
async function queueOnTorBox(candidate: StreamCandidate, auth: string): Promise<void> {
  const magnet = new URL('magnet:')
  magnet.searchParams.set('xt', `urn:btih:${torrentHash(candidate)}`)
  for (const tracker of sanitizeTrackers(candidate.sources)) {
    magnet.searchParams.append('tr', tracker)
  }
  const form = new FormData()
  form.append('magnet', magnet.toString())
  await torboxFetch(`${TORBOX}/torrents/createtorrent`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${auth}` },
    body: form
  })
}

/** What each copy of one episode turned out to hold — see languageFallback.ts.
 *  The findings are answers for one pair of languages, so the pair is part
 *  of the key: after a change, nothing learned for the old pair is read. */
function languageFindingsKey(type: string, id: string): string {
  const { audio, subtitles } = playbackLanguages()
  return `langfit:v2:${type}:${id}:${normalizeLanguage(audio)}:${normalizeLanguage(subtitles)}`
}

/** Set when a whole round of one episode's copies had none with the wanted
 *  audio (languageSearchExhausted), so the show's other episodes open their
 *  ranked pick without the hunt. Per show and audio language. Two weeks,
 *  then one episode searches again — a dub can arrive mid-run — and a copy
 *  that turns out to have the audio clears it at once. */
function showLacksAudioKey(type: string, id: string): string {
  const { audio } = playbackLanguages()
  return `langabsent:v1:${type}:${showKey(type, id)}:${normalizeLanguage(audio)}`
}
const SHOW_LACKS_AUDIO_TTL_MS = 14 * 24 * 60 * 60 * 1000

/** What each copy of this episode was found to hold, for the current
 *  languages. */
function languageFindings(type: string, id: string): LanguageFindings {
  return getDatabase().getCache<LanguageFindings>(languageFindingsKey(type, id)) ?? {}
}

/** Which release group last played an episode of this show — read back by
 *  the ranking so the next episode prefers the same group, which is what
 *  keeps its audio and look consistent across a season. */
function releaseGroupMemoKey(type: string, id: string): string {
  return `groupmemo:v1:${type}:${showKey(type, id)}`
}

/** Remembers the release that actually played, for this episode. */
function rememberPlayedStream(type: string, resolveId: string, stream: StreamCandidate): void {
  getDatabase().putCache(lastStreamKey(type, resolveId), stream, LAST_STREAM_TTL_MS)
}

/** Remembers the release's group for the show, so the next episode prefers
 *  it. Only for a copy play:stream settled on WITH the wanted audio: a copy
 *  merely opened along the way, or one that lacks the audio, must not
 *  steer the next episode toward its group. */
function rememberReleaseGroup(type: string, resolveId: string, stream: StreamCandidate): void {
  const group = releaseGroup(streamReleaseText(stream))
  if (group) {
    getDatabase().putCache(releaseGroupMemoKey(type, resolveId), group, LAST_STREAM_TTL_MS)
  }
}

/** The release as the Info panel shows it — see PlaybackRelease. */
function releaseFacts(stream: StreamCandidate): PlaybackRelease {
  return {
    name: (streamReleaseText(stream) || stream.name || '').split('\n')[0].trim(),
    resolution: streamResolution(stream) || undefined,
    sizeGb: streamSizeGb(stream) ?? undefined,
    source: stream.source ?? 'torbox',
    infoHash: stream.infoHash
  }
}

function lastStreamKey(type: string, id: string): string {
  return `laststream:v1:${type}:${id}`
}

/** Copies of one episode the person said were wrong — a different episode,
 *  a recap, a mislabelled file — keyed by sourceKey. Per episode, not per
 *  release: a season pack that put the wrong file under episode 1 may still
 *  be right for episode 2. Kept as long as anything else remembered about a
 *  copy, so a replay weeks later does not hand the same one back. */
const REJECTED_COPY_PREFIX = 'rejected:v1:'

function rejectedCopiesKey(type: string, id: string): string {
  return `${REJECTED_COPY_PREFIX}${type}:${id}`
}

function rejectedCopies(type: string, id: string): Set<string> {
  return new Set(getDatabase().getCache<string[]>(rejectedCopiesKey(type, id)) ?? [])
}

/**
 * stream:resolve — which copies of a title to play, best first. Shared by
 * the IPC handler and the next-episode prefetch, so the copy warmed ahead of
 * time is the one a press of Next would have been given anyway, through the
 * same tiers, wrong-copy bans and source gates.
 */
export async function resolveStreams(payload: StreamResolvePayload): Promise<StreamResolveResult> {
  const { type, title, altTitles } = payload
  const id = streamAddressFor(type, payload.id, payload.cacheKey?.seasonNumber)
  // Every name the title goes by, for the guards below: what the
  // renderer sent, plus what the cached record knows (an index-backed
  // card carries no originalTitle, and a romaji-named release must
  // still pass the guard). Empty means no title guard at all, exactly
  // as an absent `title` always has.
  const titles = knownTitles(type, showKey(type, id), [
    title,
    ...(Array.isArray(altTitles) ? altTitles : [])
  ])
  const auth = getTorBoxToken()
  const mediaServer = mediaServerConfig()
  const preferences = readSettings()
  const limits = {
    maxResolution: Number(preferences.maxStreamResolution) || 0,
    maxSizeGb: Number(preferences.maxStreamSizeGb) || 0
  }
  const sourcePreference = resolveSourcePreference(preferences.sourcePreference)
  // v2 -> v3: the answer now depends on the source preference and on
  // which server is configured, so both join the key. Without them a
  // person who switches preference, or points at a different server,
  // keeps being served the previous answer for an hour.
  // v4 -> v5: a Balanced answer used to be whatever the media server
  // had; it can now be a TorBox copy that outclasses it, so a Balanced
  // answer cached under v4 means something different.
  const key =
    `stream:v5:${type}:${id}:${limits.maxResolution}:${limits.maxSizeGb}` +
    `:${sourcePreference}:${jellyfinFingerprint(mediaServer)}:${lanCacheFingerprint()}`
  const db = getDatabase()
  const audioLanguage = preferences.audioLanguage || 'en'
  // The group that played the previous episode of this show, if any —
  // see SAME_RELEASE_GROUP_BONUS in core.ts.
  const preferredGroup = getDatabase().getCache<string>(releaseGroupMemoKey(type, id)) ?? null
  // Every shortcut below hands back ONE copy, chosen before anyone knew
  // what was in it. When THAT copy is known to lack the wanted audio, it
  // must not end the search: only a real search has others to try.
  // Judged per copy, not per episode — an English copy opened once says
  // nothing about the Japanese one a shortcut hands back now.
  const findings = languageFindings(type, id)
  // A copy the person turned away is treated like one without the audio
  // everywhere below — it never ends the search — and is then dropped
  // from the answer altogether (see withoutRejected).
  const rejected = rejectedCopies(type, id)
  const isRejected = (stream: StreamCandidate): boolean => rejected.has(sourceKey(stream))
  const knownToLack = (stream: StreamCandidate | null | undefined): boolean =>
    Boolean(stream && (findings[sourceKey(stream)]?.audio === false || isRejected(stream)))
  const withoutRejected = (result: StreamResolveResult): StreamResolveResult => {
    if (!rejected.size || !result.streams.some(isRejected)) return result
    const streams = result.streams.filter((stream) => !isRejected(stream))
    return { ...result, streams, best: streams[0] ?? null }
  }

  // The group memo is not part of the key, on purpose: it changes
  // whenever another episode of the show plays from a different group,
  // and keying on it would throw away a search that is still right. A
  // cached answer was RANKED without it, though, so a replay or a
  // previously resolved episode never saw the same-group bonus.
  // Re-ranking is a sort, not a search — every cached answer served
  // from here (the hour-fresh one below, and the expired one the catch
  // at the end falls back to) goes through this instead.
  const withGroupMemo = (result: StreamResolveResult): StreamResolveResult => {
    if (!preferredGroup || result.streams.length < 2) return result
    const reranked = rankSafeStreams(result.streams, audioLanguage, limits, sourcePreference, {
      preferredGroup
    })
    return reranked.length ? { ...result, streams: reranked, best: reranked[0] } : result
  }

  // The tiers that need no credentials: this disk (tier 1), the
  // hour-cached answer, the paired cache daemon (tier 2). Their order,
  // and why each sits where it does, is answerFromCacheTiers' own —
  // held in streamTierRules so tests can pin it.
  const answer = await answerFromCacheTiers(
    {
      torbox: Boolean(auth),
      mediaServer: Boolean(mediaServer),
      lanCache: isLanCacheConnected()
    },
    limits.maxResolution,
    {
      // Each tier misses on a rejected copy rather than answering with
      // it, so the tiers after it still get their turn.
      local: async () => {
        const cached = await findLocalCacheCandidate(cacheMetaFor(payload, title))
        if (!cached) return null
        const asStream = { cacheToken: cached.token, cacheSourceRef: cached.sourceRef }
        return isRejected(asStream as StreamCandidate) ? null : cached
      },
      // Fast path 1: an identical resolve (same title/episode, same
      // quality/size limits) already ran within the last hour. The answer
      // was already being cached below — it just was never actually READ
      // here, only ever pulled as a last-resort fallback when the fresh
      // search below threw. That's the actual reason replaying or resuming
      // something just watched re-ran the full two-addon search plus a
      // TorBox checkcached call every single time, instead of reusing an
      // answer that hadn't changed.
      recent: () => {
        const recent = db.getCache<StreamResolveResult>(key)
        if (!recent) return null
        const usable = withoutRejected(recent)
        return usable.best ? withGroupMemo(usable) : null
      },
      lan: async () => {
        const meta = cacheMetaFor(payload, title)
        // Must match the key the feeder queued (wantedList.ts
        // lanCacheContentKey), so anime drops its season here too —
        // and is filed under the season's own Kitsu id, the one `id`
        // now names, or a later season shares the first one's keys.
        const lanKey = meta
          ? lanCacheContentKey({
              catalogId: type === 'anime' ? showKey(type, id) : (meta.catalogId ?? ''),
              kind: type,
              seasonNumber: meta.seasonNumber,
              episodeNumber: meta.episodeNumber
            })
          : ''
        const candidate = await findLanCacheCandidate(lanKey)
        return candidate && !isRejected(candidate) ? candidate : null
      },
      rankLan: (candidate) => rankSafeStreams([candidate], audioLanguage, limits, sourcePreference)
    }
  )
  // A fresh search still keeps what the shortcuts found. With no source
  // to search, or a search that finds nothing or fails, that copy is
  // still the answer — an episode on this disk must replay offline.
  const fresh = payload.fresh === true || knownToLack(answer?.result.best)
  if (answer && (!fresh || (!auth && !mediaServer))) {
    if (answer.remember) db.putCache(key, answer.result, 60 * 60 * 1000)
    return withoutRejected({ ...answer.result, shortcut: true })
  }
  const shortcut = (answer?.result.streams ?? []).filter((stream) => !isRejected(stream))

  const search = async (): Promise<StreamResolveResult> => {
    // Both credential-free tiers have missed, so from here on a source
    // is needed. Either alone is a complete configuration; only having
    // neither is an error, and it names both so the message is
    // actionable for whichever one the person meant to set up.
    if (!auth && !mediaServer) throw new Error(NO_PLAYBACK_SOURCE_MESSAGE)

    // Asked BEFORE the remembered-stream path below, not after.
    //
    // `laststream` records where a title played FROM last time, with a
    // 14-day life and no knowledge of the source. Consulting it first
    // meant that for any title played via TorBox in the last fortnight,
    // a newly connected media server was never asked at all — the whole
    // feature silently did nothing until those entries aged out.
    // Confirmed live: 29 live movie/series entries, every one TorBox,
    // and not a single stream:v3 row ever written.
    //
    // The server is one LAN request and usually answers in milliseconds,
    // so giving it first refusal costs nothing when it does not have the
    // title, and the remembered TorBox stream is still right there
    // underneath when it does not.
    const localLookup = findMediaServerCandidate(id, titles)

    // A local copy that already satisfies the person's quality ceiling
    // can end the search here — no checkcached round-trip, no add-on
    // calls, and no remembered-stream lookup. This is the slow-connection
    // payoff: resolution drops from seconds to a single LAN request.
    //
    // Whether it does is mediaServerCopyEndsSearch's call: always on
    // prefer-local, never on prefer-quality, and on Balanced only when no
    // remote copy the limits allow could outrank it. Balanced used to end
    // here on any usable local copy, which made it Media server under
    // another name. With no TorBox token there is nothing else to ask, so
    // a usable copy ends the search whatever that rule says.
    //
    // prefer-quality with TorBox connected skips the block entirely, so
    // the add-on calls below never queue behind the media server there.
    //
    // A Balanced copy that does not end the search is kept: it competes
    // with what TorBox has further down, and it is still the answer if
    // that search fails.
    let deferredLocal: StreamCandidate[] = []
    // Without a TorBox token the media server is the only source there is,
    // so it is asked on Best quality too. It used to be skipped there, and
    // a title the server held came back as "no sources".
    if (sourcePreference !== 'prefer-quality' || !auth) {
      const local = await localLookup
      const acceptable = local && rankSafeStreams([local], audioLanguage, limits, sourcePreference)
      if (acceptable?.length) {
        if (
          !auth ||
          // A fresh search is for finding OTHER copies; the server's one
          // competes with them below instead of ending the search.
          (!fresh &&
            !knownToLack(acceptable[0]) &&
            mediaServerCopyEndsSearch(
              sourcePreference,
              streamResolution(acceptable[0]),
              limits.maxResolution
            ))
        ) {
          const result: StreamResolveResult = { streams: acceptable, best: acceptable[0] }
          db.putCache(key, result, 60 * 60 * 1000)
          return { ...result, shortcut: true }
        }
        deferredLocal = acceptable
      }
    }

    // Fast path 2: the stream that actually played last time for this
    // exact title/episode — regardless of how long ago, up to
    // LAST_STREAM_TTL_MS — re-verified with a single-hash checkcached
    // (cheap: one TorBox call, no P2P add-ons at all) rather than trusted
    // blindly, since TorBox's cache or the person's own quality/size
    // limits can both have moved on since. This is the "remember where
    // it played from last and try that first" path.
    const remembered = db.getCache<StreamCandidate>(lastStreamKey(type, id))
    const rememberedUsable =
      !fresh &&
      !knownToLack(remembered) &&
      remembered &&
      rankSafeStreams([remembered], audioLanguage, limits, sourcePreference).length > 0 &&
      // A remembered stream from a source that is no longer configured
      // must not be replayed — the token or the server has gone.
      (remembered.source === 'mediaserver'
        ? Boolean(mediaServer)
        : remembered.source === 'lancache'
          ? isLanCacheConnected()
          : Boolean(auth))
    if (remembered && rememberedUsable) {
      try {
        const rememberedHash = torrentHash(remembered)
        // A remembered media-server stream has no TorBox hash to verify.
        // Its availability check is the play:stream request itself, which
        // is one cheap LAN round-trip and fails over to a full search
        // anyway — so re-verifying here would cost a round-trip to
        // establish something we learn for free a moment later.
        const stillCached = !rememberedHash
          ? remembered.source === 'mediaserver'
          : await (async () => {
              const verified = await torboxFetch<{
                data?: { hash?: string }[] | Record<string, unknown>
              }>(`${TORBOX}/torrents/checkcached?format=object&list_files=true`, {
                method: 'POST',
                headers: {
                  Authorization: `Bearer ${auth}`,
                  'Content-Type': 'application/json'
                },
                body: JSON.stringify({ hashes: [rememberedHash] })
              })
              return Array.isArray(verified.data)
                ? verified.data.some((x) => String(x.hash || x).toLowerCase() === rememberedHash)
                : Object.keys(verified.data || {}).some((h) => h.toLowerCase() === rememberedHash)
            })()
        if (stillCached) {
          // A Balanced local copy that did not end the search still
          // competes with the remembered stream, as it would in the full
          // search: a TorBox 1080p that played last time must not beat a
          // local 720p the ranking prefers just because it was
          // remembered. Empty on every other path, so nothing changes
          // there.
          const streams =
            deferredLocal.length && remembered.source !== 'mediaserver'
              ? rankSafeStreams(
                  [remembered, ...deferredLocal],
                  audioLanguage,
                  limits,
                  sourcePreference,
                  { preferredGroup }
                )
              : [remembered]
          const result: StreamResolveResult = { streams, best: streams[0] }
          db.putCache(key, result, 60 * 60 * 1000)
          return { ...result, shortcut: true }
        }
      } catch {
        // Best-effort — falls through to the full search below exactly
        // like every other TorBox call in this handler.
      }
    }

    try {
      // No TorBox token: the media server was the only source available,
      // and it did not have this title. An honest dead end rather than
      // an error — the renderer distinguishes it from `queued`.
      if (!auth) {
        const result: StreamResolveResult = { streams: [], best: null }
        db.putCache(key, result, 3 * 60 * 1000)
        return result
      }

      // Two independent P2P scraper add-ons, queried in parallel and
      // merged — found live: Comet alone returned nothing for a
      // brand-new/low-profile anime that Torrentio (which scrapes
      // NyaaSi, the dedicated anime tracker) had real results for.
      // Each is best-effort on its own (a failure/timeout from one
      // shouldn't block whatever the other found) — see
      // fetchAddonStreams. Merged before the checkcached call below so
      // both sources get the same authoritative "is this actually
      // playable right now" check against the user's real TorBox
      // account, and so rankStreams picks the single best candidate
      // across both rather than preferring one source outright.
      //
      // meteorfortheweebs.midnightignite.me (the domain this originally
      // pointed to) now 301-redirects here — the "Meteor" add-on it ran
      // was retired in favor of "Comet", a different add-on with an
      // unrelated config schema (see cometConfigPath's own doc comment).
      const discoveredRaw = await fetchDiscoveredRaw(type, id)
      // Awaited a second time rather than threaded down from the
      // short-circuit above: awaiting a settled promise is free, and it
      // keeps the add-on calls from ever queueing behind the media
      // server on the prefer-quality path, which skips that block.
      const local = await localLookup
      if (!discoveredRaw.length) {
        // The scrapers found nothing, but the server may still have it —
        // this is the prefer-quality path, or a Balanced one where the
        // local copy did not end the search above.
        const localOnly = local
          ? rankSafeStreams([local], audioLanguage, limits, sourcePreference)
          : []
        const result: StreamResolveResult = {
          streams: localOnly,
          best: localOnly[0] ?? null
        }
        if (localOnly.length) db.putCache(key, result, 60 * 60 * 1000)
        return result
      }
      // Guards against a P2P scraper add-on's own "exact match" flag
      // being wrong for a franchise with several similarly-prefixed
      // entries (found live — see titleMatchesRelease's own doc
      // comment). Only ever narrows the pool, never replaces it with
      // nothing: a release-name shape this heuristic can't parse
      // cleanly falls back to the full unfiltered list rather than
      // turning a real, working result into a dead end.
      const titleFiltered = titles.length
        ? discoveredRaw.filter((s) => titleMatchesRelease(streamReleaseText(s), titles))
        : discoveredRaw
      const discovered = titleFiltered.length ? titleFiltered : discoveredRaw
      const hashes = checkcachedShortlist(discovered, audioLanguage, limits, sourcePreference, {
        preferredGroup
      })
      const cached = await torboxFetch<{
        data?: { hash?: string }[] | Record<string, unknown>
      }>(`${TORBOX}/torrents/checkcached?format=object&list_files=true`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${auth}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ hashes })
      })
      const available = new Set(
        Array.isArray(cached.data)
          ? cached.data.map((x) => String(x.hash || x).toLowerCase())
          : Object.keys(cached.data || {}).map((x) => x.toLowerCase())
      )
      // One ranking pass over both sources. On the prefer-quality path,
      // and on a Balanced one where the local copy did not end the search
      // above, this is where the local copy finally competes. On
      // prefer-local it is a no-op, because an acceptable local copy
      // already returned above.
      const streams = rankSafeStreams(
        [
          ...discovered
            .filter((s) => available.has(torrentHash(s)))
            .map((s) => ({ ...s, cached: true, compatible: true })),
          ...(local ? [local] : [])
        ],
        audioLanguage,
        limits,
        sourcePreference,
        { preferredGroup }
      )
      if (streams.length) {
        // Nothing playable right now says it has the wanted audio, but an
        // uncached copy does: ask TorBox to fetch it, so the next play of
        // this episode has it. This one still plays now — waiting minutes
        // for a download is worse than subtitles.
        if (!declaresPreferredLanguage(streams[0], audioLanguage)) {
          const wanted = rankSafeStreams(
            discovered.filter(
              (s) => !available.has(torrentHash(s)) && declaresPreferredLanguage(s, audioLanguage)
            ),
            audioLanguage,
            limits,
            sourcePreference,
            { preferredGroup }
          )[0]
          if (wanted) void queueOnTorBox(wanted, auth).catch(() => {})
        }
        const result: StreamResolveResult = { streams, best: streams[0] }
        db.putCache(key, result, 60 * 60 * 1000)
        return result
      }

      // Real torrents exist for this title, just none TorBox has cached
      // yet — rather than a dead end, submit the best one (ranked the
      // same way as a cached match, by exactness/resolution — see
      // rankStreams, whose scoring already treats `cached: false`
      // gracefully rather than excluding it) to actually start
      // downloading it, so this title becomes playable a few minutes
      // later instead of never. Same magnet-building
      // (infoHash + sanitizeTrackers) play:stream's own createtorrent
      // call already uses, just without its `add_only_if_cached: true`
      // flag — that flag is exactly what makes THIS submission a real
      // "start caching" request instead of a no-op. Best-effort: any
      // failure here (TorBox quota, network) just falls through to the
      // same honest "nothing available yet" result as before this
      // existed, rather than surfacing a harder error for what's meant
      // to be a fallback path.
      const candidate = rankSafeStreams(discovered, audioLanguage, limits, sourcePreference, {
        preferredGroup
      })[0]
      let queued = false
      if (candidate) {
        try {
          await queueOnTorBox(candidate, auth)
          queued = true
        } catch {
          // Best-effort, see comment above.
        }
      }
      const result: StreamResolveResult = { streams: [], best: null, queued }
      // Cached briefly either way (a much shorter window than a real
      // cache hit's hour) — a queued request shouldn't get resubmitted
      // to TorBox on every repeat click while it's still working
      // through the download, and there's no reason to re-hit the
      // Meteor addon every click for a title with genuinely nothing
      // available either.
      db.putCache(key, result, 3 * 60 * 1000)
      return result
    } catch (error) {
      // A Balanced local copy held back from the short-circuit is still
      // playable when TorBox or the add-ons fail, and it is what Balanced
      // would have answered outright before. Not cached: the next resolve
      // should search again.
      if (deferredLocal.length) {
        return { streams: deferredLocal, best: deferredLocal[0], shortcut: true }
      }
      const stale = db.getCache<StreamResolveResult>(key, { allowExpired: true })
      if (stale) return { ...withGroupMemo(stale), shortcut: true }
      throw error
    }
  }

  if (!shortcut.length) return withoutRejected(await search())
  let found: StreamResolveResult
  try {
    found = withoutRejected(await search())
  } catch {
    return { streams: shortcut, best: shortcut[0], shortcut: true }
  }
  // Behind everything the search found: play:stream opens it last, and
  // not at all once it is known to lack the audio.
  const foundKeys = new Set(found.streams.map(sourceKey).filter(Boolean))
  const streams = [
    ...found.streams,
    ...shortcut.filter((stream) => !foundKeys.has(sourceKey(stream)))
  ]
  return { ...found, streams, best: streams[0] ?? null }
}

/** Registers app:bootstrap, torbox:connect/disconnect, stream:resolve and play:stream. */
export function registerTorBoxIpc(): void {
  handle<undefined, BootstrapResult>(MEDIA_HUB_CHANNELS.bootstrap, async () => {
    const configured = Boolean(getTorBoxToken())
    if (!configured) return { configured: false }
    try {
      const [user, library] = await Promise.all([
        torbox<RawApiPayload>('/user/me'),
        torbox<RawApiPayload>('/torrents/mylist', { limit: 100 })
      ])
      return { configured: true, user: user.data || {}, library: library.data || [] }
    } catch (error) {
      return { configured: false, error: (error as Error).message }
    }
  })

  handle<string, TorBoxConnectResult>(MEDIA_HUB_CHANNELS.torboxConnect, async (_e, raw) => {
    const value = String(raw || '').trim()
    if (!validateTorBoxToken(value)) {
      return { ok: false, message: 'Enter the API token shown in TorBox Settings.' }
    }
    try {
      // fetchJson, not torboxFetch: this checks a CANDIDATE key, and a 401
      // for a mistyped one must not clear the stored key that still works
      // (or remove it from the LAN cache).
      const result = await fetchJson<RawApiPayload>(`${TORBOX}/user/me`, {
        headers: { Authorization: `Bearer ${value}` }
      })
      const s = readSettings()
      s.torboxToken = encrypt(value)
      s.onboardingVersion = 2
      writeSettings(s)
      // The LAN cache fetches with each person's own key, so a new or
      // changed key follows it there (when this person agreed to that).
      void syncTorBoxKeyToLanCache()
      return { ok: true, user: result.data || {}, message: 'TorBox connected.' }
    } catch (error) {
      return { ok: false, message: (error as Error).message }
    }
  })

  handle<undefined, { ok: true }>(MEDIA_HUB_CHANNELS.torboxDisconnect, () => {
    const s = readSettings()
    delete s.torboxToken
    writeSettings(s)
    // And from the LAN cache, which must not keep fetching with a key the
    // person has taken out of the app.
    void syncTorBoxKeyToLanCache()
    return { ok: true }
  })

  handle<StreamResolvePayload, StreamResolveResult>(
    MEDIA_HUB_CHANNELS.streamResolve,
    (_e, payload) => resolveStreams(payload)
  )

  handle<PlayStreamPayload, PlaybackResult>(MEDIA_HUB_CHANNELS.playStream, (_e, payload) =>
    playWithLanguageFallback(
      payload.type && payload.resolveId
        ? {
            ...payload,
            resolveId: streamAddressFor(payload.type, payload.resolveId, payload.season)
          }
        : payload
    )
  )

  // "Wrong copy": the copy in the player is not the episode it claims to be.
  // Remembered against this episode so no tier hands it back — not this
  // disk, not the hour-cached answer, not the copy that played last — and
  // its bytes are deleted, since they are not this episode's. The renderer
  // then resolves again with `fresh` and plays whatever else there is.
  handle<undefined, { ok: boolean }>(MEDIA_HUB_CHANNELS.streamRejectCurrent, async () => {
    const opened = lastOpened
    if (!opened || activeStreamUrl() !== opened.result.url) return { ok: false }
    const { type, resolveId, stream } = opened.payload
    const copy = sourceKey(stream)
    if (!type || !resolveId || !copy) return { ok: false }
    const db = getDatabase()
    const rejected = rejectedCopies(type, resolveId)
    rejected.add(copy)
    db.putCache(rejectedCopiesKey(type, resolveId), [...rejected], REJECTED_COPY_TTL_MS)
    const remembered = db.getCache<StreamCandidate>(lastStreamKey(type, resolveId))
    if (remembered && sourceKey(remembered) === copy) db.deleteCache(lastStreamKey(type, resolveId))
    lastOpened = null
    await stopPlayback(true)
    return { ok: true }
  })

  // The way back from a misclick on "Wrong copy? Find another", which
  // would otherwise keep a good copy away from its episode for a year. All
  // marks at once: they are kept per episode, the Caching section has no
  // view of them one by one, a wrong mark is rare, and forgetting a right
  // one costs one more click on the same menu item.
  handle<undefined, { episodes: number }>(MEDIA_HUB_CHANNELS.streamRejectedCount, async () => ({
    episodes: getDatabase().countCacheByPrefix(REJECTED_COPY_PREFIX)
  }))
  handle<undefined, { ok: true; episodes: number }>(
    MEDIA_HUB_CHANNELS.streamRejectedForget,
    async () => ({ ok: true, episodes: getDatabase().deleteCacheByPrefix(REJECTED_COPY_PREFIX) })
  )
}

/** How long a rejected copy stays rejected — long enough that it is never
 *  met again in practice, short enough that a copy fixed upstream (a
 *  re-pack under the same hash is rare, but a media-server item can be
 *  replaced in place) is eventually given another chance. */
const REJECTED_COPY_TTL_MS = 365 * 24 * 60 * 60 * 1000

/**
 * play:stream: opens the ranked pick, and when it lacks the wanted audio,
 * the next ranked copies in turn until one has it. When none does it
 * settles on the closest — one with subtitles in the wanted language, with
 * them switched on — and says so once. See languageFallback.ts for the
 * rules and why only an open file can answer this.
 *
 * A copy that fails to open is skipped like one in the wrong language, as
 * long as there is another to try; the error only surfaces when nothing
 * opened at all.
 */
/** The copy play:stream last opened, and what opening it returned — see
 *  playWithLanguageFallback's retry check. */
let lastOpened: { key: string; result: PlaybackResult; payload: PlayStreamPayload } | null = null

/** playCandidate, noting what it opened. */
async function openCandidate(
  payload: PlayStreamPayload,
  live: () => boolean = () => true
): Promise<PlaybackResult> {
  lastOpened = null
  const result = await playCandidate(payload, live)
  lastOpened = { key: sourceKey(payload.stream), result, payload }
  return result
}

async function playWithLanguageFallback(payload: PlayStreamPayload): Promise<PlaybackResult> {
  try {
    return await huntForLanguage(payload)
  } catch (error) {
    // Every copy is opened held, behind the loading screen. One left there
    // by a failure after it opened is not something anyone is waiting for:
    // the window is about to show the error.
    if (!isSuperseded(error) && playbackHeld()) await stopPlayback().catch(() => {})
    throw error
  }
}

/**
 * The copy loop behind play:stream. Each copy is opened HELD — paused, with
 * the picture and controls off screen (preparePlayback's `held`) — so the
 * loop can read its tracks and move on to the next without the film
 * starting over in front of the person once per copy. The window's loading
 * screen stays up through all of it, saying which copy is being tried, and
 * the settled copy is revealed once, at the end. A provisional copy in the
 * wrong language stays held until the window's wider search settles it.
 */
async function huntForLanguage(payload: PlayStreamPayload): Promise<PlaybackResult> {
  // Ended by a newer play:stream or by playback:stop. Without it a play the
  // window had cancelled read its own stopped session as a copy that would
  // not open, opened the next copy, and fought the new request for the one
  // stream cache — see playbackSupersession.ts.
  const live = beginPlayRequest()
  const { audio, subtitles } = playbackLanguages()
  const alternates = Array.isArray(payload.alternates) ? payload.alternates : []
  const memoKey =
    payload.type && payload.resolveId ? languageFindingsKey(payload.type, payload.resolveId) : ''
  const db = getDatabase()
  const known: LanguageFindings = (memoKey && db.getCache<LanguageFindings>(memoKey)) || {}
  const showMemoKey =
    payload.type && payload.resolveId ? showLacksAudioKey(payload.type, payload.resolveId) : ''
  const order = languageTryOrder(payload.stream, alternates, known)
  // Whether to keep opening copies after one opened in the wrong language.
  // The order is kept whole either way: past the first copy it is what a
  // copy that will not open falls through to.
  const hunt = languageHuntAllowed(known, {
    showLacksAudio: Boolean(showMemoKey && db.getCache<boolean>(showMemoKey))
  })
  // Read before the loop adds this play's findings: the show is only marked
  // by a search that ran out HERE, never renewed from an old one (a replay
  // of an exhausted episode would otherwise keep the mark alive for good).
  const exhaustedBefore = languageSearchExhausted(known)
  // Set when the copy in the player is a provisional one this call may end
  // up keeping — see holdLanguageSettle.
  const heldSince = takeHeldLanguageSettle()

  // A retry whose search found nothing new — or that is not searching any
  // more — and whose first copy is the one already in the player, known to
  // lack the audio. Settle on it rather than reopen it — a reopen
  // re-buffers, and can fail a play that was working.
  //
  // Not hunting, it is whatever copy of this episode is playing, wherever the
  // order puts it: the renderer's wider search after a one-copy shortcut
  // (AppStateContext's shortcutOnly retry) lists unknown copies ahead of the
  // one in the player, and opening the first of them restarted the episode
  // — exactly what a show known to lack the audio is meant not to do.
  const only = order.length === 1 || !hunt ? sourceKey(order[0]) : ''
  const inPlayer = lastOpened
  const playingKnownShort =
    inPlayer &&
    inPlayer.key &&
    inPlayer.payload.type === payload.type &&
    inPlayer.payload.resolveId === payload.resolveId &&
    known[inPlayer.key]?.audio === false &&
    activeStreamUrl() === inPlayer.result.url
  if (playingKnownShort && (!hunt || inPlayer.key === only)) {
    const fit = known[inPlayer.key]
    await revealPlayback()
    await settleLanguageShortfall(inPlayer.result.tracks, fit, heldSince)
    return { ...inPlayer.result, languageFit: fit }
  }

  const tried: { stream: StreamCandidate; fit: LanguageFit }[] = []
  let current: { stream: StreamCandidate; result: PlaybackResult; fit: LanguageFit } | null = null
  let firstError: unknown = null
  // What is actually in the player right now. A failed open has already
  // torn down whatever was playing before it, so this is not always
  // `current`.
  let open: StreamCandidate | null = null
  for (const [index, stream] of order.entries()) {
    assertCurrent(live)
    // A copy already known to lack the audio is only the last resort: once
    // something has opened, it is weighed from what is known, not reopened.
    const knownFit = known[sourceKey(stream)]
    if (current && knownFit?.audio === false) {
      tried.push({ stream, fit: knownFit })
      continue
    }
    if (index > 0) {
      reportPreparation(
        'link',
        current
          ? `No ${languageName(audio)} audio in that copy — trying another`
          : "That copy wouldn't open — trying another"
      )
    }
    let result: PlaybackResult
    try {
      result = await openCandidate({ ...payload, stream }, live)
    } catch (error) {
      // Not a copy that failed: this request has been replaced or stopped,
      // and every further open would tear down what replaced it.
      if (isSuperseded(error) || !live()) throw new PlaybackSupersededError()
      if (order.length === 1) throw error
      open = null
      firstError ??= error
      logError('torbox:play:alternate', error)
      continue
    }
    const fit = languageFit(result.tracks, audio, subtitles)
    const key = sourceKey(stream)
    if (key) known[key] = fit
    tried.push({ stream, fit })
    current = { stream, result, fit }
    open = stream
    // Not hunting: the first copy that opens is the one, whatever it holds.
    if (fit.audio || !hunt) break
  }
  if (memoKey && Object.keys(known).length) db.putCache(memoKey, known, LAST_STREAM_TTL_MS)
  if (showMemoKey) {
    if (current?.fit.audio) db.deleteCache(showMemoKey)
    else if (!exhaustedBefore && languageSearchExhausted(known)) {
      db.putCache(showMemoKey, true, SHOW_LACKS_AUDIO_TTL_MS)
    }
  }
  if (!current) throw firstError ?? new Error('None of the copies of this title would open.')

  // The copy to end on: the one with the audio, else the closest. Opened
  // again when something else is in the player — a later copy in the wrong
  // language, or nothing, after a later copy failed to open.
  const target = current.fit.audio ? current.stream : (pickFallback(tried) ?? current.stream)
  assertCurrent(live)
  if (target !== open) {
    reportPreparation('link', 'Going back to the closest copy')
    try {
      const result = await openCandidate({ ...payload, stream: target }, live)
      current = { stream: target, result, fit: languageFit(result.tracks, audio, subtitles) }
    } catch (error) {
      // The target may be one remembered from an earlier play and not
      // opened this time — its source can have gone since. The copy that
      // did open is still good. A failed open may have torn down whatever
      // was playing, so open it again rather than trust it is still there.
      if (isSuperseded(error) || !live()) throw new PlaybackSupersededError()
      logError('torbox:play:fallback', error)
      const result = await openCandidate({ ...payload, stream: current.stream }, live)
      current = { ...current, result }
    }
  }

  assertCurrent(live)
  if (current.fit.audio && payload.type && payload.resolveId) {
    rememberReleaseGroup(payload.type, payload.resolveId, current.stream)
  }
  // The renderer only replaces a provisional copy that lacks the audio, so
  // one that has it is settled now — its subtitles still need seeing to.
  // Kept held, too: the window may still swap it for a copy with the audio,
  // and showing it now would only be the first of two starts.
  if (payload.provisional && !current.fit.audio) holdLanguageSettle()
  else {
    await revealPlayback()
    await settleLanguageShortfall(current.result.tracks, current.fit)
  }
  return { ...current.result, languageFit: current.fit }
}

/**
 * TorBox links the next-episode prefetch minted ahead of a press of Next,
 * keyed by torrent and episode. Short-lived on purpose: a requestdl link is
 * good for hours, but the bytes warmed from it are what make it worth
 * keeping, and those are only reused while the session is fresh.
 */
const WARM_LINK_TTL_MS = 20 * 60 * 1000
const warmLinks = new Map<string, { url: string; at: number }>()

function warmLinkKey(hash: string, mediaId: string | undefined): string {
  return `${hash.toLowerCase()}|${mediaId ?? ''}`
}

/** Keeps a link minted ahead of time for the play that is likely to follow.
 *  One at a time: only the next episode is ever warmed. */
export function keepWarmLink(hash: string, mediaId: string | undefined, url: string): void {
  warmLinks.clear()
  warmLinks.set(warmLinkKey(hash, mediaId), { url, at: Date.now() })
}

/** The warm link for this file, once — or '' when there is none, or it has
 *  aged out. */
function takeWarmLink(hash: string, mediaId: string | undefined): string {
  const key = warmLinkKey(hash, mediaId)
  const found = warmLinks.get(key)
  warmLinks.delete(key)
  if (!found || Date.now() - found.at > WARM_LINK_TTL_MS) return ''
  return found.url
}

/**
 * The stream-cache manifest for one copy of a title, exactly as play:stream
 * writes it. Shared with the next-episode prefetch: a session warmed ahead of
 * time is only adopted by the play that follows when the two agree on the
 * content key (catalog id, season, episode) — see findReusableSession.
 */
export function playbackCacheMeta({
  stream,
  type,
  catalogId,
  title,
  posterUrl,
  season,
  episode,
  episodeTitle
}: Pick<
  PlayStreamPayload,
  'stream' | 'type' | 'catalogId' | 'title' | 'posterUrl' | 'season' | 'episode' | 'episodeTitle'
>): CacheSessionMeta | undefined {
  if (!title) return undefined
  // Recorded on the session so tier 1 can tell later WHICH encode these
  // bytes are. Without it a partial session cannot be safely resumed —
  // resuming against a different release of the same title splices two
  // files together and plays corrupt video.
  const sourceRef: CacheSourceRef = {
    source: stream?.source ?? 'torbox',
    infoHash: stream?.infoHash,
    itemId: stream?.itemId,
    mediaSourceId: stream?.mediaSourceId,
    // The two things a resume needs that the hash alone does not carry:
    // WHICH file of a multi-file torrent these bytes are (the add-on's
    // index, preferred over filename guessing — see mintTorBoxLink),
    // and the trackers to re-add the torrent with if TorBox has since
    // let it go. Without them a resumed season pack could pick a
    // different episode's file, or fail to find any.
    fileIdx: stream?.fileIdx,
    sources: stream?.sources
  }
  return {
    title,
    posterUrl,
    catalogId,
    mediaKind: type as 'movie' | 'series' | 'anime' | undefined,
    seasonNumber: season,
    episodeNumber: episode,
    episodeTitle,
    sourceRef,
    // streamResolution, not stream.resolution: the scrapers
    // mostly leave that field unset and put the real quality in
    // the release text, so reading the raw field stores
    // undefined for nearly every TorBox copy.
    resolution: stream ? streamResolution(stream) || undefined : undefined,
    release: stream ? releaseFacts(stream) : undefined
  }
}

/**
 * Mints a playable TorBox link for one file of a torrent: finds the torrent
 * in the person's library (adding it when TorBox already has it cached),
 * picks the episode's file (selectTorrentFile) and asks requestdl for its URL.
 *
 * `force` re-reads the library instead of trusting the cached listing: a
 * cached library entry describes a torrent that existed a moment ago, and
 * the one thing that invalidates it — the person deleting it from their
 * TorBox account — only shows up as a failure at requestdl. Only that second
 * attempt pays the full-library fetch.
 */
export async function mintTorBoxLink(
  stream: StreamCandidate,
  mediaId: string | undefined,
  force: boolean
): Promise<string> {
  const auth = getTorBoxToken()
  if (!auth) throw new Error('TorBox is not connected.')
  const hash = String(stream?.infoHash || '').toLowerCase()
  if (!/^[a-f0-9]{40}$/.test(hash)) {
    throw new Error('The selected source has no valid torrent hash.')
  }
  let item = await torboxItemForHash(hash, force)
  if (!item) {
    const magnet = new URL('magnet:')
    magnet.searchParams.set('xt', `urn:btih:${hash}`)
    for (const tracker of sanitizeTrackers(stream.sources)) {
      magnet.searchParams.append('tr', tracker)
    }
    const form = new FormData()
    form.append('magnet', magnet.toString())
    form.append('add_only_if_cached', 'true')
    const created = await torboxFetch<{ data?: { torrent_id?: unknown } }>(
      `${TORBOX}/torrents/createtorrent`,
      { method: 'POST', headers: { Authorization: `Bearer ${auth}` }, body: form }
    )
    const torrentId = created.data?.torrent_id
    const fetched = await torbox<RawApiPayload>('/torrents/mylist', {
      id: torrentId,
      bypass_cache: true
    })
    item = Array.isArray(fetched.data) ? fetched.data[0] : fetched.data
  }
  if (!item) throw new Error('TorBox could not prepare the cached torrent.')
  const parts = String(mediaId || '').split(':')
  const episode = Number(parts.at(-1))
  const season = Number(parts.at(-2))
  const episodic = parts.length >= 3 && Number.isFinite(season) && Number.isFinite(episode)
  const files = (item.files || []) as TorBoxFile[]
  // The add-on's file name first, then the episode's own name, and the
  // add-on's fileIdx only where it does not name another episode: that
  // index counts the torrent's files, and TorBox lists them in its own
  // order (Solo Leveling S02E05 opened a season-one episode from a
  // two-season batch). See selectTorrentFile.
  const file = selectTorrentFile(
    files,
    { fileIdx: stream?.fileIdx, fileName: addonFileName(stream) },
    episodic ? season : undefined,
    episodic ? episode : undefined
  )
  if (!file) throw new Error('No matching video file was found in the TorBox torrent.')
  const result = await torboxFetch<{
    data?: string | { url?: string; download_url?: string }
  }>(
    `${TORBOX}/torrents/requestdl?token=${encodeURIComponent(auth)}&torrent_id=${encodeURIComponent(item.id)}&file_id=${encodeURIComponent(String(file.id))}&redirect=false`
  )
  const url =
    typeof result.data === 'string' ? result.data : result.data?.url || result.data?.download_url
  if (!url) throw new Error('TorBox did not return a playable URL.')
  // TorBox occasionally hands back a link for a torrent that's
  // reported cached but isn't actually servable yet (found live: a
  // freshly-completed download returning a non-HTTPS/malformed URL
  // on the first requestdl right after checkcached said it was
  // ready) — preparePlayback's own streamCache.start() would reject
  // this exact same URL downstream anyway, just several stages later
  // and with a confusing raw error. Failing here instead means it's
  // caught by the retry-once wrapper below, in the same click.
  if (!isAllowedRemoteMediaUrl(url)) {
    throw new Error('TorBox returned a link that was not ready yet.')
  }
  return url
}

/**
 * Opens one copy: mints its link (or finds its file), opens it in the
 * player, and remembers it as the copy that played. play:stream's whole job
 * before it learned to look past a copy in the wrong language — see
 * playWithLanguageFallback.
 */
async function playCandidate(
  {
    stream,
    mediaId,
    type,
    resolveId,
    catalogId,
    title,
    posterUrl,
    season,
    episode,
    episodeTitle
  }: PlayStreamPayload,
  /** The play:stream request this copy belongs to — see playWithLanguageFallback. */
  live: () => boolean = () => true
): Promise<PlaybackResult> {
  // Both sources converge here: whatever produced the URL, playback
  // opens it the same way and the same stream gets remembered. Shared
  // as a closure rather than duplicated so the two branches can never
  // drift on cache metadata or the last-stream memo.
  const cacheMeta = playbackCacheMeta({
    stream,
    type,
    catalogId,
    title,
    posterUrl,
    season,
    episode,
    episodeTitle
  })

  const finish = async (url: string): Promise<PlaybackResult> => {
    // Checked here, after the link is in hand and before anything opens: a
    // stop that landed while TorBox was minting it must not be followed by a
    // fresh cache session and an mpv load nobody is waiting for any more.
    assertCurrent(live)
    const result = await preparePlayback(
      url,
      cacheMeta,
      undefined,
      live,
      // Every copy opens behind the loading screen; play:stream reveals the
      // one it settles on. See playWithLanguageFallback.
      { held: true }
    )
    // Only remembered once playback actually started — see
    // stream:resolve's own "fast path 2" comment for where this gets
    // read back. Records the stream that was ACTUALLY used, which
    // isn't always stream:resolve's own top pick (a manual choice
    // from the stream picker lands here too).
    if (type && resolveId) rememberPlayedStream(type, resolveId, stream)
    return result
  }

  // Tier 1's own tail. Same memo and metadata handling as `finish`,
  // but preparePlayback opens the existing session instead of a link.
  const finishLocal = async (cacheToken: string): Promise<PlaybackResult> => {
    assertCurrent(live)
    const result = await preparePlayback(
      '',
      title
        ? {
            title,
            posterUrl,
            catalogId,
            mediaKind: type as 'movie' | 'series' | 'anime' | undefined,
            seasonNumber: season,
            episodeNumber: episode,
            episodeTitle
          }
        : undefined,
      cacheToken,
      live,
      { held: true }
    )
    if (type && resolveId) rememberPlayedStream(type, resolveId, stream)
    return result
  }

  // Tier 1: the bytes are already on this disk. No URL to build, no
  // source to contact — hand the cache session straight to the player.
  if (stream?.source === 'localcache' && stream.complete && stream.cacheToken) {
    // The token arrives from the renderer, so it is checked here as well
    // as inside streamCache: only the 64-hex shape a real session uses.
    if (!isSessionToken(stream.cacheToken)) {
      throw new Error('That downloaded copy could not be found.')
    }
    reportPreparation('buffer', 'Playing from this computer')
    return finishLocal(stream.cacheToken)
  }

  // Tier 2: the cache daemon already fetched the file; its /stream URL
  // is one LAN hop away and the trusted-host allowlist (populated at
  // pairing) is what lets mpv open it.
  if (stream?.source === 'lancache') {
    const lanUrl = lanCacheStreamUrl(stream)
    if (!lanUrl) {
      throw new Error('That cache server is no longer paired. Reconnect it in Settings.')
    }
    reportPreparation('link', 'Opening the file on your cache server')
    return finish(lanUrl)
  }

  // The media server needs none of the TorBox machinery below — no
  // torrent to find, nothing to submit, no link to mint. The file is
  // already there; build its URL and open it.
  if (stream?.source === 'mediaserver') {
    const mediaUrl = mediaServerStreamUrl(stream)
    if (!mediaUrl) {
      throw new Error('That media server is no longer connected. Reconnect it in Settings.')
    }
    reportPreparation('link', 'Opening the file on your media server')
    return finish(mediaUrl)
  }

  if (!getTorBoxToken()) throw new Error('TorBox is not connected.')
  const hash = String(stream?.infoHash || '').toLowerCase()
  if (!/^[a-f0-9]{40}$/.test(hash)) {
    throw new Error('The selected source has no valid torrent hash.')
  }
  // A link the next-episode prefetch minted minutes ago, for this exact file.
  // Taken (not peeked), so it is tried once: if it has gone stale the open
  // fails, and the ordinary mint below gets its turn in the same click.
  const warmLink = takeWarmLink(hash, mediaId)
  if (warmLink) {
    try {
      reportPreparation('link', 'Using the link fetched ahead of time')
      return await finish(warmLink)
    } catch (error) {
      if (isSuperseded(error) || !live()) throw error
      logError('torbox:play:warm-link', error)
    }
  }

  let url: string
  try {
    reportPreparation('link', 'Asking TorBox for a playable link')
    url = await mintTorBoxLink(stream, mediaId, false)
  } catch (error) {
    logError('torbox:play:retry', error)
    reportPreparation('link', "That link wasn't ready — asking TorBox again")
    url = await mintTorBoxLink(stream, mediaId, true)
  }
  return finish(url)
}
