// Main-process orchestration helpers for the media-hub backend integration —
// a straight port of r3v07v3r-media-hub's src/core.cjs (that app's business
// logic layer, sitting between main.cjs's IPC handlers and its
// TorBox/Simkl/Kitsu/TMDB API clients) into this project's
// src/main/media-hub/ directory. Logic is preserved 1:1 (translated to
// TypeScript, not redesigned). The original module re-exports everything
// from shared.js as part of its own public API surface — that pattern is
// kept here too, re-exporting the five catalog-logic.ts functions this
// file also consumes internally, so downstream orchestration code can
// import everything it needs from this one module.

import {
  AnimeStoryLink,
  AnimeStoryResult,
  AnimeTimelineEntry,
  CacheSourceRef,
  CatalogItem,
  ContinueWatchingEntry,
  Episode,
  HistoryEntry,
  MediaKind,
  StreamCandidate,
  TrackedItem,
  Trailer
} from '../../shared/media-hub/types'
import {
  airingStatus,
  episodeWatchState,
  filterCatalog,
  isItemWatched,
  subtitlesInadequate,
  hasAired,
  isRegularEpisode
} from '../../shared/media-hub/catalog-logic'
import { releaseTextMentionsExecutable } from '../../shared/media-hub/unsafeFiles'
import { lastingImageUrl } from '../../shared/media-hub/expiringImageUrl'
import { fillMissing } from '../../shared/media-hub/catalogMerge'
import {
  languageMatches,
  releaseDeclaresLanguage,
  releaseLacksPreferredLanguage
} from '../../shared/media-hub/language'
import {
  streamResolution,
  streamText,
  streamReleaseName
} from '../../shared/media-hub/streamQuality'

export { airingStatus, episodeWatchState, filterCatalog, isItemWatched, subtitlesInadequate }

// Loose "raw external JSON" type for third-party API payloads (Cinemeta,
// Kitsu, Simkl, TMDB, TorBox) that aren't worth fully modeling — the
// contract that matters is each normalize function's CatalogItem/Episode/
// LibraryItem *output*, not these dynamic inputs.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type RawApiPayload = Record<string, any>

/** Every human-readable field a scraper puts the release details in.
 *  `description` is the important one and was previously read by nothing:
 *  Comet returns a generic `name` ("[TORRENT] Comet 2160p") and an empty
 *  `title`, and puts the actual filename, codecs, audio format and size
 *  in `description` — e.g. "Interstellar.2014.2160p.PROPER.IMAX.REMUX.DV.
 *  HDR10+.TrueHD.7.1.Atmos-...mkv ... 💾 63.0 GB". Scoring on name alone
 *  meant every candidate looked identical apart from the resolution. */
// Both moved to shared/media-hub/streamQuality.ts, and re-exported here so
// this module's own callers are unchanged: the renderer needs the identical
// answer to decide whether to warn before playing, and two implementations of
// "is this 1080p" would eventually disagree in the one way that matters —
// warning about a title that played perfectly well.
export { streamResolution, streamText }

export function streamSizeGb(stream: StreamCandidate): number | null {
  const text = streamText(stream)
  const match = text.match(/([\d.]+)\s*(tb|gb|mb)\b/)
  if (match) {
    const amount = Number(match[1])
    return match[2] === 'tb' ? amount * 1024 : match[2] === 'mb' ? amount / 1024 : amount
  }
  const bytes = Number(stream.size || stream.sizeBytes)
  return Number.isFinite(bytes) && bytes > 0 ? bytes / 1024 ** 3 : null
}

interface StreamLimits {
  maxResolution?: number
  maxSizeGb?: number
}

/** How hostile a release is to *streaming*, as opposed to how good it
 *  looks. Disc remuxes are the top of the quality pile and the bottom of
 *  the playability one: a real one seen live here carried ~90 streams —
 *  one video, PCM 24-bit 7.1 audio, and 60+ hdmv_pgs_subtitle tracks.
 *  Lossless audio guarantees the compatibility transcoder engages, and
 *  ffmpeg then has to identify every one of those tracks over the network
 *  before it emits a single byte. It never finished inside even the
 *  extended 60s startup budget, so the title simply would not play —
 *  while a perfectly good x264 release of the same film sat lower in the
 *  ranking purely because the remux was 2160p.
 *
 *  Matched on the release name, which is the same text streamResolution
 *  already reads. Deliberately narrow: only the markers that actually
 *  imply a disc-sized, many-track, lossless-audio package. "BluRay" alone
 *  is NOT one of them — an ordinary BluRay-sourced x264 encode is exactly
 *  what we want to pick. */
function streamingPenalty(stream: StreamCandidate): number {
  // A file on the media server is exempt from all of this. Every penalty
  // below models one problem — the time it takes to pull a huge file over
  // the internet before playback can start — and that problem does not
  // exist for a file already sitting on a box one LAN hop away. Penalising
  // a local remux would be actively backwards: a remux is precisely the
  // kind of release someone keeps on their own server, and it is the case
  // the on-site tier handles best.
  if (stream.source === 'mediaserver') return 0
  const text = streamText(stream)
  let penalty = 0
  // Disc-remux and lossless-audio markers. "BluRay" alone is deliberately
  // absent — an ordinary BluRay-sourced x264/x265 encode is exactly what
  // we want to pick; it's the untouched disc streams that hurt.
  if (/remux|bdmv|\bpcm\b|truehd|dts-hd|dts hd|dtshd|dts-x|atmos|lossless/.test(text)) {
    penalty += REMUX_PENALTY
  }
  // Size, when the scraper reports it. An independent signal from the
  // markers above and a blunt one: whatever a 60GB file is, it is not the
  // right thing to start streaming in a few seconds. Caught live at
  // "💾 63.0 GB".
  const size = text.match(/([\d.]+)\s*gb\b/)
  if (size && Number(size[1]) > OVERSIZED_GB) penalty += REMUX_PENALTY
  // Deliberately NO codec penalty. An earlier version demoted HEVC here,
  // on the theory that it forces a re-encode — but Chromium decodes HEVC
  // natively, so the stream-copy path handles it fine (verified live:
  // 3840x2160 hevc, playing in 13s). Demoting it would only have pushed
  // 4K HDR releases down the ranking for no gain.
  return penalty
}

/** Sized to sit between the resolution term (max ~4320) and the `cached`
 *  gate (20000) on purpose: big enough that a remux always loses to a
 *  normal release regardless of resolution, small enough that a CACHED
 *  remux still beats an UNCACHED web encode — an uncached candidate can't
 *  be played right now at all, so it's not the better answer. */
const REMUX_PENALTY = 8000

/** Above this, a file is a disc image in all but name. Both penalties can
 *  apply at once (16000 total), which still stays under the `cached`
 *  gate — a cached monster is preferred to an uncached anything, because
 *  the uncached one can't be played at all right now. */
const OVERSIZED_GB = 25

/**
 * How well seeded an UNCACHED release is — the one thing the scrapers have
 * always reported and the ranking has never read.
 *
 * Both add-ons put it in the same place, confirmed live against
 * `torrentio.strem.fun` and the Comet instance on 2026-08-29: a `👤 N` run
 * in the text streamText already builds. Torrentio carried one on all 66
 * results for a test title (5 to 2081, median 13); Comet on 807 of 1628.
 *
 * WHY IT MATTERS MORE THAN IT LOOKS. When nothing is cached, resolve does not
 * merely rank — it SUBMITS the winner to TorBox to start caching (see the
 * `queued` path). That choice was previously blind to whether a release had
 * two seeders or two thousand, so the app could commit somebody's account, and
 * their evening, to a torrent that was never going to arrive.
 *
 * ABSENCE IS NEUTRAL, WHICH IS NOT THE SAME AS ZERO — OR AS NOTHING. Half of
 * Comet's results carry no count at all, so scoring a missing count as "0
 * seeders" would systematically demote one whole add-on for saying nothing.
 * Awarding no bonus is just as wrong for the same reason: it would put an
 * unknown release below one advertising a single seeder, which is precisely
 * backwards. An unknown therefore scores the MIDPOINT of this term's own
 * range, so it loses to a well-seeded release, beats a barely-seeded one, and
 * a set where nothing reports a count is shifted by a constant and so ordered
 * exactly as it was before. The break-even is around nine seeders.
 *
 * UNCACHED ONLY. A cached candidate is already on TorBox's disk and needs no
 * peers whatsoever — and Comet's `👤 0` entries are largely debrid-account
 * results, which are exactly the most playable ones. Scoring them on seeders
 * would punish them for a number that does not apply to them.
 *
 * SATURATING, because the risk is not linear: 0 to 30 seeders is the whole
 * question and 500 to 5000 is noise. Above SEEDER_SATURATION the term stops
 * growing.
 */
const SEEDER_SATURATION = 100

/**
 * Below the SMALLEST gap between adjacent resolution steps, so this orders
 * candidates WITHIN a quality tier and can never quietly hand somebody a
 * lower tier than they asked for. Choosing between tiers on availability is
 * a bigger claim than this evidence supports.
 *
 * The bound was 900, checked against the 2160-to-1080 gap of 1080 — the
 * LARGEST step, and the only one the test covered. Every other step is much
 * smaller (RESOLUTION_STEPS is 480, 720, 1080, 1440, 2160, so the tightest
 * gap is 240), and 900 cleared three of them: a 720p release with 5000
 * seeders beat a 1080p one with none, which is exactly the swap the comment
 * said could not happen. Bounded by the smallest gap now, not the biggest.
 *
 * The break-even against an unknown count is unchanged at roughly nine
 * seeders — it is a ratio within this term, so it does not move with the
 * term's size.
 */
const SEEDER_WEIGHT = 200

/** The seeder count a release advertises, or null when it does not.
 *  Exported for the ranking test. */
export function streamSeeders(stream: StreamCandidate): number | null {
  const match = streamText(stream).match(/\u{1F464}\s*([\d,]+)/u)
  if (!match) return null
  const value = Number(match[1].replace(/,/g, ''))
  return Number.isFinite(value) && value >= 0 ? value : null
}

function seederBonus(stream: StreamCandidate): number {
  if (stream.cached !== false) return 0
  const seeders = streamSeeders(stream)
  if (seeders === null) return SEEDER_WEIGHT / 2
  const ratio = Math.log10(seeders + 1) / Math.log10(SEEDER_SATURATION + 1)
  return Math.round(SEEDER_WEIGHT * Math.min(1, ratio))
}

/**
 * Whether a release advertises executable content — its own name, or the
 * file listing some scraper add-ons put in `description` (see streamText).
 *
 * A media centre has no use for a torrent containing a .exe, and "film
 * plus dropper" is a standard delivery on public trackers, so this is a
 * hard exclusion rather than a ranking penalty: no quality score should
 * ever be able to outweigh it. Applied at discovery, which is what keeps
 * such a torrent from being submitted to TorBox in the first place —
 * once submitted, the whole payload gets fetched into the person's
 * account whether this app ever plays a byte of it or not.
 */
function isUnsafeStream(stream: StreamCandidate): boolean {
  return releaseTextMentionsExecutable(streamText(stream))
}

/** Drops releases advertising executables, then ranks what's left with the
 *  person's audio-language preference applied. */
/**
 * The candidates a PREFETCH may choose from: those whose release name
 * matches one of the title's known names. With names to check and none
 * matching, nothing — never the unguarded set. Live resolution falls back
 * to it because a person is there to see a wrong match; the LAN feeder
 * fetches unattended, and a wrong file it stores is served later as the
 * exact title. With no names at all the guard has nothing to say and
 * every candidate stands. Pure; see tests/streamSelection.test.ts.
 */
export function guardedForPrefetch(
  streams: StreamCandidate[],
  titles: readonly string[]
): StreamCandidate[] {
  if (!titles.length) return streams
  return streams.filter((stream) => titleMatchesRelease(streamReleaseName(stream), titles))
}

export function rankSafeStreams(
  streams: StreamCandidate[],
  preferredLanguage = 'en',
  limits: StreamLimits = {},
  sourcePreference: SourcePreference = 'balanced',
  options: RankOptions = {}
): StreamCandidate[] {
  return rankStreams(
    streams.filter((s) => !isUnsafeStream(s)),
    preferredLanguage,
    limits,
    sourcePreference,
    options
  )
}

/** How many hashes one TorBox checkcached call is given. */
const CHECKCACHED_BATCH = 100

/**
 * The hashes worth asking TorBox about, best first, at most
 * CHECKCACHED_BATCH of them.
 *
 * Chosen AFTER ranking, not in the order the add-ons listed them. Comet
 * returns every release it knows (653 for Spider-Man: Across the
 * Spider-Verse, found live), 2160p remuxes first, and it is merged ahead
 * of Torrentio — so the first hundred were all 4K remuxes. Under a 1080p
 * ceiling the ranking then threw every one of them away, Torrentio's
 * ordinary encodes were never checked at all, and a film with hundreds of
 * releases reported no sources. Ranking first drops what the person's
 * limits and the safety filter would drop anyway, so the batch is spent
 * on releases that could actually be played.
 */
export function checkcachedShortlist(
  streams: StreamCandidate[],
  preferredLanguage = 'en',
  limits: StreamLimits = {},
  sourcePreference: SourcePreference = 'balanced',
  options: RankOptions = {}
): string[] {
  const hashes = rankSafeStreams(streams, preferredLanguage, limits, sourcePreference, options)
    .map((s) => s.infoHash?.toLowerCase() ?? '')
    .filter(Boolean)
  return [...new Set(hashes)].slice(0, CHECKCACHED_BATCH)
}

/**
 * What a release in the wrong language costs it.
 *
 * Large enough that no resolution or cache advantage can outweigh it — a
 * 4K French dub must never beat a 1080p English copy — but a penalty
 * rather than an exclusion, because if the only copy of a film in
 * existence is the French dub, playing it beats playing nothing. It just
 * has to lose to anything English.
 */
const WRONG_LANGUAGE_PENALTY = 40000

/**
 * What a release that SAYS it carries the wanted audio is worth.
 *
 * The penalty above only ever separates a foreign dub from everything else;
 * it cannot tell a Japanese-only raw from a dual-audio release of the same
 * episode, which is why a series played one episode in English and the
 * next in Japanese. Sized to sit above the whole resolution term (max 2160,
 * so audio language outranks a picture tier), below LOCAL_SOURCE_BONUS's
 * balanced 5000 (a local copy still wins under 'balanced' unless a remote
 * one outclasses it), below
 * REMUX_PENALTY (a dual-audio remux still loses to a normal encode), and far
 * below the `cached` gate — an uncached correct-language release never
 * beats one that can be played right now.
 */
const PREFERRED_LANGUAGE_BONUS = 3000

/**
 * What the same release group as the previous episode is worth. Anime
 * groups keep their audio, subtitles and encode settings consistent across
 * a season, so staying with the group that played episode 5 is the surest
 * way episode 6 sounds and looks the same. Below the language bonus (a
 * group that turns Japanese-only for one episode still loses to one that
 * declares English) and above one resolution tier (a 1080p from the same
 * group beats a 2160p from another).
 */
const SAME_RELEASE_GROUP_BONUS = 2500

/**
 * The release group a name carries — the leading fansub tag ("[SubsPlease]")
 * or the trailing scene suffix ("...x264-SPARKS") — lowercased and stripped
 * to letters and digits, or null when the name has neither. Its own
 * function rather than part of parseReleaseName, whose readableTitle
 * deliberately deletes the brackets this reads.
 */
export function releaseGroup(text: string): string | null {
  const raw = String(text || '')
    .split('\n')[0]
    .trim()
  if (!raw) return null
  const leading = /^\[([^\]]{1,40})\]/.exec(raw)
  if (leading) return leading[1].toLowerCase().replace(/[^a-z0-9]/g, '') || null
  // Only a RELEASE name carries a group. A plain title — "The Amazing
  // Spider-Man", "X-Men", "The Show 1990-1995" — is what a media server or
  // an older cache daemon hands over, and its hyphens are not groups.
  if (!RELEASE_TOKEN.test(raw)) return null
  // Scene names come with dots OR spaces ("Show S01E06 1080p WEB-DL
  // x264-SPARKS"), so the whole name is read; the first word is read too,
  // for a dotted name with something after a space ("...x264-GROUP [eztv]",
  // "....mkv 2.1 GB"). The extension comes off each candidate, not the
  // line, since it is the first word's suffix in the second case.
  for (const candidate of [raw, raw.split(/\s/)[0]]) {
    const trailing = /-([a-z0-9]{2,20})$/i.exec(
      candidate.replace(/\.(mkv|mp4|avi|mov|webm|m4v|ts)$/i, '')
    )
    if (!trailing) continue
    const group = trailing[1].toLowerCase()
    // "WEB-DL", "x265-10bit", "DDP5.1-Atmos", Sonarr's "WEBDL-1080p": a
    // hyphenated format, codec or quality token is not a group.
    if (NOT_A_GROUP.has(group) || NOT_A_GROUP_RE.test(group)) return null
    return group
  }
  return null
}

/** What makes a name a release name rather than a title. */
const RELEASE_TOKEN =
  /(?:^|[\s.\-_[(])(?:\d{3,4}p|4k|uhd|web|webrip|webdl|web-dl|bluray|blu-ray|bdrip|brrip|hdtv|dvdrip|remux|x264|x265|h\.?264|h\.?265|hevc|avc|s\d{1,2}e\d{1,3})(?=$|[\s.\-_\])])/i
const NOT_A_GROUP = new Set([
  'dl',
  'rip',
  'hd',
  'hdr',
  'x264',
  'x265',
  'hevc',
  'avc',
  'aac',
  'ac3',
  'dts',
  'atmos',
  'bit',
  'sub',
  'subs',
  'audio',
  'dub',
  'multi',
  'dual',
  'remux',
  'web',
  'webrip',
  'bluray',
  'hdtv'
])
/** Resolutions ("1080p"), bit depths ("10bit"), years, and channel layouts ("5.1"). */
const NOT_A_GROUP_RE = /^(?:\d{3,4}p|\d{1,2}bits?|\d{4}|\d\.\d|[0-9]+)$/

/** Whether a candidate carries the wanted audio: the server's own track
 *  languages when it can say (a media server), else what the release name
 *  declares. Silence is neither. */
export function declaresPreferredLanguage(stream: StreamCandidate, preferred: string): boolean {
  if (stream.audioLanguages?.length) {
    return stream.audioLanguages.some((language) => languageMatches(language, preferred))
  }
  return releaseDeclaresLanguage(streamText(stream), preferred)
}

/**
 * Whether a candidate is a dub into some OTHER language — the
 * WRONG_LANGUAGE_PENALTY test. Reported tracks that include the wanted
 * language settle it: a file a media server says has English audio is not
 * penalised for a "TRUEFRENCH" in its name, whatever the name says. When
 * nothing is reported, or what is reported lacks the language, the name
 * is still read the way it always was — reported tracks suppress a
 * penalty the name would invent, they never invent one themselves.
 */
function lacksPreferredLanguage(stream: StreamCandidate, preferred: string): boolean {
  if (stream.audioLanguages?.some((language) => languageMatches(language, preferred))) {
    return false
  }
  return releaseLacksPreferredLanguage(streamText(stream), preferred)
}

interface RankOptions {
  /** The release group the previous episode of this show played from —
   *  see SAME_RELEASE_GROUP_BONUS. */
  preferredGroup?: string | null
}

/**
 * What a media-server copy is worth, relative to a TorBox one.
 *
 * This is the single knob the three kinds of user differ on, so it is a
 * setting rather than a constant:
 *
 *  - prefer-local: sized above WRONG_LANGUAGE_PENALTY's neighbours so the
 *    local copy wins essentially always. For the person on a slow link who
 *    put the file on the server precisely so it would be used.
 *  - balanced: 5000, unless a remote copy outclasses the local one — see
 *    balancedBonusWithdrawn. Below the `cached` gate (20000), so a local
 *    copy never beats a "can actually be played right now" distinction,
 *    and above the language and same-group bonuses, so the local copy
 *    wins ties. The rule it serves is "a local 1080p is preferred to a
 *    remote 2160p, a local 720p is not".
 *
 *    A flat 5000 could not say that on its own. The resolution term is the
 *    resolution itself (streamResolution, 2160 at most), so the widest gap
 *    any two copies can have is 2160 — far below 5000, and a local 720p
 *    beat a remote 2160p exactly as a local 1080p did. (This comment used
 *    to size the bonus against "one resolution step (max 4320)", a step
 *    the scoring never had.) Nobody noticed because resolve never ranked
 *    the two against each other on Balanced: any usable local copy ended
 *    the search before TorBox was asked. Shrinking the bonus to fit between
 *    a 1080 and a 1440 gap would have fixed the resolution cases and
 *    quietly let a remote copy's language or release-group bonus beat a
 *    local copy at the same resolution, which the balanced setting has
 *    always promised not to do. So the bonus stays, and is withdrawn when
 *    it would be hiding a copy that is plainly better.
 *  - prefer-quality: 0. The local copy competes on pure merit and wins
 *    only an exact tie, which the `cached` term already decides its way.
 */
export type SourcePreference = 'prefer-local' | 'balanced' | 'prefer-quality'

const LOCAL_SOURCE_BONUS: Record<SourcePreference, number> = {
  'prefer-local': 60000,
  balanced: 5000,
  'prefer-quality': 0
}

/**
 * How much sharper a remote copy must be before Balanced stops favouring
 * the local one: MORE than this many times its resolution. 2160 against
 * 1080 is exactly twice, so the local 1080p keeps its bonus; 2160 against
 * 720 is three times, so the local 720p loses it. 1080 against 720 (1.5x)
 * leaves the local copy ahead, as does 1440 against 720 (exactly 2x).
 * A ratio rather than a fixed gap, because a gap large enough to keep the
 * 1080p would also let a 480p hold off a 1440p.
 */
export const BALANCED_OUTCLASS_RATIO = 2

/**
 * Whether Balanced withdraws its bonus from a media-server copy because a
 * remote copy in the same list outclasses it.
 *
 * Outclassing takes two things at once. The remote copy must be more than
 * BALANCED_OUTCLASS_RATIO times as sharp, and it must already beat the
 * local copy on everything else the score weighs (`baseScores`, the score
 * without the bonus). The second half is what keeps a copy that would lose
 * anyway — uncached, the wrong language, a remote remux — from stripping
 * the bonus and handing the win to some third copy the local one should
 * have beaten: a remote 1080p must not win over a local 720p just because
 * an uncached 2160p is also in the list.
 *
 * An unknown local resolution counts as 0, so any sharper remote copy that
 * otherwise ties or beats it outclasses it: a copy whose quality we cannot
 * read gets no benefit of the doubt over one we know is good.
 *
 * Without the bonus the local copy competes on merit, as it does on
 * prefer-quality. Pure; see tests/streamSelection.test.ts.
 */
function balancedBonusWithdrawn(
  local: StreamCandidate,
  candidates: StreamCandidate[],
  baseScores: Map<StreamCandidate, number>
): boolean {
  const localResolution = streamResolution(local)
  const localBase = baseScores.get(local) ?? 0
  return candidates.some(
    (other) =>
      other.source !== 'mediaserver' &&
      streamResolution(other) > localResolution * BALANCED_OUTCLASS_RATIO &&
      (baseScores.get(other) ?? 0) >= localBase
  )
}

export function rankStreams(
  streams: StreamCandidate[],
  preferredLanguage = 'en',
  limits: StreamLimits = {},
  sourcePreference: SourcePreference = 'balanced',
  options: RankOptions = {}
): StreamCandidate[] {
  const preferredGroup = options.preferredGroup ? String(options.preferredGroup) : null
  // Everything but the local-source bonus, which on Balanced depends on
  // what else is in the list — see balancedBonusWithdrawn.
  const baseScore = (s: StreamCandidate): number =>
    (s.exact === false ? 0 : 100000) +
    (s.cached === false ? 0 : 20000) +
    (s.compatible === false ? -50000 : 10000) +
    // A release that says it carries the wanted audio — dual audio, an
    // English dub, a server that reports the tracks — outranks one that
    // says nothing, which is how the same show stops alternating between
    // dubbed and subbed episodes.
    (declaresPreferredLanguage(s, preferredLanguage) ? PREFERRED_LANGUAGE_BONUS : 0) +
    // Read off the release NAME, exactly as the memo that remembered the
    // previous episode's group was — see streamReleaseName.
    (preferredGroup && releaseGroup(streamReleaseName(s)) === preferredGroup
      ? SAME_RELEASE_GROUP_BONUS
      : 0) +
    streamResolution(s) +
    // Only ever separates uncached candidates, and only within a resolution
    // tier — see seederBonus for both bounds and why absence is not zero.
    seederBonus(s) -
    streamingPenalty(s) -
    // Reported live: a film played with French audio and French subtitles.
    // Track selection can't fix that one — a dub is a different release,
    // and there was no English in the file to select. It has to be settled
    // here, when the release is chosen.
    (lacksPreferredLanguage(s, preferredLanguage) ? WRONG_LANGUAGE_PENALTY : 0)
  const withinLimits = streams.filter((stream) => {
    const resolution = streamResolution(stream)
    const size = streamSizeGb(stream)
    return (
      (!limits.maxResolution || !resolution || resolution <= limits.maxResolution) &&
      (!limits.maxSizeGb || size === null || size <= limits.maxSizeGb)
    )
  })
  // Scored once each rather than inside the comparator: the Balanced bonus
  // looks across the whole list, and a list can hold hundreds of releases.
  const baseScores = new Map(withinLimits.map((s) => [s, baseScore(s)]))
  const scores = new Map(
    withinLimits.map((s) => {
      let bonus = s.source === 'mediaserver' ? LOCAL_SOURCE_BONUS[sourcePreference] : 0
      if (
        bonus &&
        sourcePreference === 'balanced' &&
        balancedBonusWithdrawn(s, withinLimits, baseScores)
      ) {
        bonus = 0
      }
      return [s, (baseScores.get(s) ?? 0) + bonus]
    })
  )
  return [...withinLimits].sort((a, b) => (scores.get(b) ?? 0) - (scores.get(a) ?? 0))
}

/**
 * Rebuilds a candidate for the source a partial session was pulled from, so
 * the same release can be re-requested and its existing bytes resumed.
 *
 * Returns null when the release cannot be re-requested — no recorded
 * source (sessions predating sourceRef), or that source is no longer
 * configured. Falling through to the normal search is right in both cases:
 * better to fetch a different encode than to fail, and streamCache simply
 * declines to adopt the mismatched bytes.
 */
export function resumeCandidateFor(
  cached: {
    title: string
    resolution?: number
    sourceRef?: CacheSourceRef
  },
  torboxConnected: boolean,
  mediaServerConnected: boolean
): StreamCandidate | null {
  const ref = cached.sourceRef
  if (!ref) return null
  const base = {
    name: cached.title,
    resolution: cached.resolution,
    cached: true,
    compatible: true,
    exact: true
  }
  if (ref.source === 'mediaserver' && ref.itemId && ref.mediaSourceId) {
    if (!mediaServerConnected) return null
    return { ...base, source: 'mediaserver', itemId: ref.itemId, mediaSourceId: ref.mediaSourceId }
  }
  if (ref.source === 'torbox' && ref.infoHash) {
    if (!torboxConnected) return null
    return {
      ...base,
      source: 'torbox',
      infoHash: ref.infoHash,
      // Carried back so the resume picks the SAME file the first play did
      // (and can re-add the torrent with its trackers if TorBox dropped it).
      ...(ref.fileIdx != null ? { fileIdx: ref.fileIdx } : {}),
      ...(ref.sources?.length ? { sources: ref.sources } : {})
    }
  }
  return null
}

/**
 * A scraper add-on's stream is always a TorBox torrent candidate, whatever
 * its JSON says. The add-on is a remote party: left as-is, a response with
 * source:'localcache' and a crafted cacheToken would be played as a local
 * session, and the source-tier fields (cache token, completeness, media
 * server ids) would steer playback away from TorBox entirely.
 */
export function addonTorboxCandidate(stream: StreamCandidate): StreamCandidate {
  const rest: StreamCandidate = { ...stream }
  delete rest.cacheToken
  delete rest.cacheSourceRef
  delete rest.complete
  delete rest.itemId
  delete rest.mediaSourceId
  return { ...rest, source: 'torbox' }
}

export function validateTorBoxToken(token: unknown): boolean {
  return typeof token === 'string' && token.trim().length >= 24 && !/\s/.test(token.trim())
}

/**
 * Config for the P2P scraper add-on's `/{b64config}/stream/...json` route
 * (see torbox.ts's stream:resolve). The add-on this pointed to ("Meteor")
 * was retired and now redirects to a different, unrelated add-on ("Comet",
 * https://github.com/g0ldyy/comet) that has its own, much larger config
 * schema — the old `{debridService, debridApiKey, maxResults, allowP2P}`
 * shape (and this function's former name/pair, meteorConfigPath/
 * meteorP2PConfigPath) is rejected outright ("obsolete configuration").
 * This shape and its encoding (plain `btoa`/base64, NOT base64url) were
 * reverse-engineered directly from Comet's own /configure page's inline
 * getSettings()/getManifestUrl() JS (not documented anywhere) and verified
 * live against the actual hosted instance this app talks to — confirmed
 * to return real infoHash-bearing candidates. `debridServices` is left
 * empty deliberately: this app already does its own authoritative
 * checkcached call against the user's real TorBox account right after
 * (see torbox.ts), so there's no need to hand this third-party add-on the
 * user's TorBox API key just to get candidates discovered.
 */
export function cometConfigPath(): string {
  return Buffer.from(
    JSON.stringify({
      maxResultsPerResolution: 0,
      maxSize: 0,
      cachedOnly: false,
      sortCachedUncachedTogether: false,
      removeTrash: true,
      resultFormat: ['all'],
      debridServices: [],
      enableTorrent: true,
      deduplicateStreams: false,
      scrapeDebridAccountTorrents: false,
      debridStreamProxyPassword: '',
      languages: { required: [], allowed: [], exclude: [], preferred: [] },
      resolutions: {},
      options: {
        remove_ranks_under: -10000000000,
        allow_english_in_languages: false,
        remove_unknown_languages: false
      }
    }),
    'utf8'
  ).toString('base64')
}

interface RawTrailerInput {
  source?: string
  youtubeId?: string
  id?: string
  type?: string
  name?: string
}

function normalizeTrailers(values?: (string | RawTrailerInput)[]): Trailer[] {
  return (values || [])
    .map((x) =>
      typeof x === 'string'
        ? { source: x, type: 'Trailer', name: 'Trailer' }
        : {
            source: x.source || x.youtubeId || x.id || '',
            type: x.type || 'Trailer',
            name: x.name || x.type || 'Trailer'
          }
    )
    .filter((x) => /^[\w-]{6,20}$/.test(x.source))
}

// `Number(x) || fallback` would silently turn a real season/episode 0
// (season 0 is Cinemeta's own specials convention) into the fallback — 0
// is falsy in JS, not "missing". Only a genuinely non-numeric/absent
// value should fall back.
function numberOr(value: unknown, fallback: number): number {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

// Cinemeta's raw video entries use `.name` for the episode title (never
// `.title`) — a blind pass-through of `meta.videos` left every episode
// title falling back to "Episode N" in the UI, found live via Heroes
// showing "Episode 1" instead of "Genesis". `.overview`/`.description`,
// `.released`/`.firstAired`, and `.episode`/`.number` are all genuinely
// duplicated by Cinemeta itself, so those don't need remapping.
function normalizeMetaVideo(v: RawApiPayload, lightweight = false): Episode {
  const season = numberOr(v.season, 1)
  const episode = numberOr(v.episode ?? v.number, 1)
  return {
    id: v.id || `${season}:${episode}`,
    season,
    episode,
    number: episode,
    title: lightweight ? '' : v.title || v.name || `Episode ${episode}`,
    released: v.released || v.firstAired || '',
    description: lightweight ? '' : v.description || v.overview || '',
    thumbnail: lightweight ? '' : v.thumbnail || ''
  }
}

// Bug fix: Cinemeta sometimes reuses the exact same `id`/`season`/`episode`
// for a real numbered episode AND one or more unrelated bonus/promotional
// featurettes — found live via Star Trek: Strange New Worlds, where a
// "Inside The Series" preview clip and two other featurettes all carry the
// literal same id/season/episode as S1E1 itself. Since EpisodesSection
// keys its list on `ep.id` and filters by `ep.season === selectedSeason`,
// those collisions manifested as: the featurettes' watched state bleeding
// onto the real episode (episodeKey is season:episode, shared by all four),
// and — the visible symptom — React warning about duplicate list keys and
// then, on the next season switch, some of the stale featurette rows
// sticking around instead of being replaced by the new season's episodes
// (duplicate keys leave React's reconciliation unable to tell which fiber
// belongs to which item, which is exactly the kind of "leftover rows"
// glitch React's own docs warn is undefined behavior).
//
// Applied once, centrally, to every source that assembles an episode list
// (Cinemeta-normalized, the Simkl fallback fetch, and grouped-anime's own
// TMDB-backed build — see catalog.ts's metadata()) rather than duplicated
// per-source, so any of them exhibiting this same upstream-data quirk gets
// the same protection. The FIRST video seen for a given season+episode is
// assumed to be the real one (every case observed so far lists the genuine
// episode before any stray duplicate) and is left untouched; every later
// duplicate is moved into season 0 — this app's existing "Specials" bucket
// (see EpisodesSection's seasonLabel) — with a disambiguated id and a
// negative episode number, which can never collide with a real,
// positively-numbered special Cinemeta itself already tags as season 0.
//
// unplayable:true is the important part beyond just dodging the id/key
// collision: (season:0, episode:-1) isn't a real coordinate the scraper/
// TorBox pipeline can resolve a stream for, and season 0 sorts before
// every real season — so left unmarked, one of these would become
// MediaDetailPage's `nextEpisode`/default selected season (the first
// unwatched entry in season+episode order) and "Next to Play" would try
// to play a promotional clip that doesn't exist as a playable file. Every
// consumer that picks a play/next target (MediaDetailPage's nextEpisode
// and its episodes[0] fallback, EpisodesSection's Play button) must skip
// entries with this flag; they're informational list entries only.
export function disambiguateVideos(videos: Episode[]): Episode[] {
  const seen = new Set<string>()
  let extraCount = 0
  return videos.map((v) => {
    const dedupeKey = `${v.season}:${v.episode}`
    if (!seen.has(dedupeKey)) {
      seen.add(dedupeKey)
      return v
    }
    extraCount += 1
    return {
      ...v,
      season: 0,
      episode: -extraCount,
      number: -extraCount,
      id: `${v.id}:extra${extraCount}`,
      unplayable: true
    }
  })
}

/**
 * `lightweight` blanks the three per-episode fields nothing on a crawl path
 * ever reads — `title`, `description`, `thumbnail` — exactly as
 * normalizeKitsuAnime's own flag does, and for the same reason: the browse
 * catalog is stored as ONE cache row per kind and shipped to the renderer
 * whole, so per-episode prose is paid for on every catalog:list by every
 * series in the library. Cinemeta's series metas carry a full synopsis and a
 * thumbnail URL per episode; measured against the live catalog, dropping
 * them halves a series entry (5,960 -> 2,658 bytes).
 *
 * The array itself — one entry per episode, with real `season`/`episode`
 * numbers — is NOT shortened. Those positions are what the browse grid's
 * episode/season counts and its "Completed" badge are derived from
 * (adapters.ts's seasonEpisodeCounts and isSeriesCompleted); emptying it
 * would make every series read as "no episode data" and permanently hide a
 * badge someone earned. That exact regression was shipped and caught once
 * already on the anime side — see normalizeKitsuAnime.
 *
 * Safe to blank the prose specifically because no reader of a CATALOG
 * entry's videos ever shows it: the detail page's episode list comes from
 * metadata()'s own per-title fetch (full, unflagged, cached 24h), and
 * metadata()'s catalog-entry fallback explicitly discards `videos` and
 * refetches from Simkl rather than reusing them (`{ ...source, videos: [] }`
 * in catalog.ts). Defaults to false so that per-title path is untouched.
 */
export function normalizeMeta(
  meta: RawApiPayload,
  fallbackType?: MediaKind,
  lightweight = false
): CatalogItem {
  return {
    id: meta.id || meta.imdb_id,
    title: meta.name || meta.title || 'Untitled',
    type: fallbackType || meta.type,
    poster: meta.poster || '',
    background: meta.background || '',
    logo: meta.logo || '',
    // Cinemeta's search hits carry no `year`, only `releaseInfo` — which
    // for its full metas holds the same "2021–" string `year` does, so
    // the fallback reads as the same field rather than a different one.
    year: String(meta.year || meta.releaseInfo || ''),
    status: meta.status || '',
    releaseDate: meta.released || '',
    description: meta.description || '',
    rating: String(meta.imdbRating || meta.rating || ''),
    runtime: String(meta.runtime || ''),
    genres: Array.isArray(meta.genres) ? meta.genres : Array.isArray(meta.genre) ? meta.genre : [],
    videos: Array.isArray(meta.videos)
      ? meta.videos.map((v) => normalizeMetaVideo(v, lightweight))
      : [],
    trailers: normalizeTrailers(meta.trailers || meta.trailerStreams)
  }
}

export function normalizeKitsuEpisode(record: RawApiPayload, parentId: string): Episode {
  const a = record.attributes || {}
  const season = Number(a.seasonNumber) || 1
  const episode = Number(a.number) || 1
  return {
    id: `${parentId}:${season}:${episode}`,
    season,
    episode,
    number: episode,
    title: a.titles?.en || a.titles?.en_us || a.canonicalTitle || `Episode ${episode}`,
    released: a.airdate || '',
    description: a.synopsis || a.description || '',
    thumbnail: a.thumbnail?.original || ''
  }
}

/**
 * `lightweight` shrinks the two placeholder fields nothing at crawl time
 * ever reads (`id`, `title`) down to empty strings, instead of the
 * templated `"kitsu:12345:1:37"` / `"Episode 37"` this always generated.
 *
 * The array itself — one entry per episode, with real `season`/`episode`
 * numbers — is NOT skipped or shortened, even though the browse grid only
 * ever reads its `.length` (see CatalogItem.episodeCounts' doc comment):
 * those positions are also how a browse-grid "Completed" badge gets
 * computed (adapters.ts's isSeriesCompleted, via episodeWatchState
 * matching real watch-history season/episode pairs against this list) —
 * an empty array here would make every anime in the browse grid read as
 * "0 episodes aired," permanently hiding a completed badge someone
 * actually earned. Traced deliberately before shipping this: an earlier
 * version of this change did exactly that and would have shipped a real
 * regression.
 *
 * Defaults to false (full placeholder objects) because two real callers
 * still show the `title`/`id` text: metadata()'s per-title fetch, whose
 * placeholders are a genuine last-resort fallback if even
 * kitsuRealEpisodes comes back empty (see catalog.ts), and
 * buildGroupedAnimeVideos's equivalent per-season fallback
 * (animeSeasons.ts). Only the CRAWL paths — the ~1000-title popularity
 * crawl and free-text search — pass `lightweight: true`.
 */
export function normalizeKitsuAnime(record: RawApiPayload, lightweight = false): CatalogItem {
  const a = record.attributes || {}
  const id = `kitsu:${record.id}`
  const count = Number(a.episodeCount) || 0
  // English first. Kitsu's canonical title is the romaji one, which is
  // what every anime in the library used to be listed and searched under;
  // the English name is what most people know a show by. The romaji is
  // kept as originalTitle: it is shown as a secondary line, matched in
  // search, and — the part that is not optional — matched against release
  // names, which are romaji. See titleMatchesRelease.
  const english = String(a.titles?.en || a.titles?.en_us || '').trim()
  const canonical = String(a.canonicalTitle || '').trim()
  const original = english && canonical && canonical !== english ? canonical : ''
  // What kind of entry it is: a TV season, a film, an OVA... See
  // CatalogItem.subtype; the grouping reads it.
  const subtype = String(a.subtype || a.showType || '')
    .trim()
    .toLowerCase()
  return {
    id,
    title: english || canonical || 'Untitled',
    ...(original ? { originalTitle: original } : {}),
    ...(subtype ? { subtype } : {}),
    type: 'anime',
    // Never a presigned link: Kitsu's newer uploads come back as one that
    // expires in 15 minutes, and every record built here is kept far longer.
    // A blank is filled from AniList downstream (animeArtwork.ts).
    poster: lastingImageUrl(a.posterImage?.large, a.posterImage?.original),
    background: lastingImageUrl(a.coverImage?.large, a.coverImage?.original),
    logo: '',
    year: String(a.startDate || '').slice(0, 4),
    status: a.status || '',
    releaseDate: a.startDate || '',
    description: a.synopsis || a.description || '',
    rating:
      a.averageRating != null && a.averageRating !== ''
        ? (Number(a.averageRating) / 10).toFixed(1)
        : '',
    runtime: a.episodeLength ? `${a.episodeLength} min` : '',
    genres: Array.isArray(a.genres) ? a.genres : [],
    videos: Array.from({ length: count }, (_, i) => ({
      id: lightweight ? '' : `${id}:1:${i + 1}`,
      season: 1,
      episode: i + 1,
      number: i + 1,
      title: lightweight ? '' : `Episode ${i + 1}`,
      released: ''
    })),
    trailers: normalizeTrailers(a.youtubeVideoId ? [a.youtubeVideoId] : [])
  }
}

export function normalizeSimklCatalog(item: RawApiPayload, type: MediaKind): CatalogItem {
  const year = String(item.release_date || '').match(/\d{4}/)?.[0] || String(item.year || '')
  const poster = item.poster ? `https://simkl.in/posters/${item.poster}_m.jpg` : ''
  const background = item.fanart ? `https://simkl.in/fanart/${item.fanart}_medium.jpg` : ''
  return {
    id: item.ids?.imdb || `simkl:${item.ids?.simkl_id}`,
    simklId: item.ids?.simkl_id,
    title: item.title || 'Untitled',
    type,
    poster,
    background,
    logo: '',
    year,
    releaseDate: /^\d{4}-\d{2}-\d{2}/.test(String(item.release_date || ''))
      ? item.release_date
      : '',
    description: item.overview || '',
    rating: String(item.ratings?.imdb?.rating || item.ratings?.simkl?.rating || ''),
    runtime: String(item.runtime || ''),
    genres: Array.isArray(item.genres) ? item.genres : [],
    videos: [],
    trailers: normalizeTrailers(item.trailer ? [item.trailer] : [])
  }
}

const FRANCHISE_ANIME_ROLES = new Set([
  'sequel',
  'prequel',
  'side_story',
  'spin_off',
  'parent_story',
  'alternative_version',
  'alternative_setting',
  'full_story',
  'summary'
])

/** The relations the story panel shows, in the order it shows them: what
 *  comes before, what sits alongside, what comes after. */
const ANIME_STORY_ORDER: readonly AnimeStoryLink['relation'][] = [
  'prequel',
  'parent_story',
  'full_story',
  'side_story',
  'spin_off',
  'summary',
  'sequel'
]
const STORY_ANIME_ROLES = new Set<AnimeStoryLink['relation']>(ANIME_STORY_ORDER)

/** The franchise around a title, from Kitsu, ordered before / alongside /
 * after. Side stories, spin-offs, recaps and the films between seasons used
 * to be dropped as "not useful answers to what next" — they are exactly the
 * bridges somebody following a story in order needs pointed out. An absent
 * sequel is never treated as proof that a future season will not happen. */
export function animeStoryLinks(payload: RawApiPayload = {}): AnimeStoryLink[] {
  const included = new Map(
    (payload.included || [])
      .filter((x: RawApiPayload) => x.type === 'anime')
      .map((x: RawApiPayload) => [String(x.id), x])
  )
  const seen = new Set<string>()
  const links: AnimeStoryLink[] = []
  for (const rel of payload.data || []) {
    const relation = rel.attributes?.role
    if (!STORY_ANIME_ROLES.has(relation)) continue
    const destId = rel.relationships?.destination?.data?.id
    const dest = destId !== undefined ? included.get(String(destId)) : null
    if (!dest) continue
    const key = `${relation}:${destId}`
    if (seen.has(key)) continue
    seen.add(key)
    links.push({ relation, item: normalizeKitsuAnime(dest as RawApiPayload) })
  }
  // Before, alongside, after — and within a group, the order Kitsu gave.
  const rank = (relation: AnimeStoryLink['relation']): number => ANIME_STORY_ORDER.indexOf(relation)
  return links
    .map((link, index) => ({ link, index }))
    .sort((a, b) => rank(a.link.relation) - rank(b.link.relation) || a.index - b.index)
    .map(({ link }) => link)
}

/**
 * The story around a merged show, from the links of its first and last
 * seasons.
 *
 * Kitsu links one season to the next, so a merged show asked about by its
 * own id — its first season — answers "continue with" its own second
 * season, which is already on the page. What comes before the show is what
 * comes before its first season, and what comes after it is what follows
 * its last: so everything but the sequel is taken from the first, the
 * sequel from the last, and a link to any season of the show itself is
 * dropped. `members` is the show's ids in season order, its own first.
 *
 * The seasons in between are not asked. A film that sits between two of
 * them is linked from the middle of the show, and is not listed here: the
 * films the grouping filed with the show are listed with its seasons
 * instead (AnimeStoryResult.timeline), and story order asks every season.
 */
export function mergedShowStoryLinks(
  members: readonly string[],
  first: readonly AnimeStoryLink[],
  last: readonly AnimeStoryLink[]
): AnimeStoryLink[] {
  const inside = new Set(members.map(String))
  const outside = (link: AnimeStoryLink): boolean => !inside.has(String(link.item?.id))
  // Both lists are already in before / alongside / after order, and the
  // sequel is the last group of it.
  return [
    ...first.filter((link) => link.relation !== 'sequel' && outside(link)),
    ...last.filter((link) => link.relation === 'sequel' && outside(link))
  ]
}

/**
 * A merged show's seasons, in their order, with the parts filed with it
 * (groupedExtras: its films, OVAs, specials, music entries and the ONAs
 * that are not seasons of it) each
 * placed after the last season that started on or before it came out — the
 * seasons it came out between. One that came out before the first season
 * goes first, and one with no date last. Parts in one gap are in date order.
 *
 * Release order, as the page lists it. The seasons keep the order the
 * grouping gave them (their numbers on the page); only the extras move.
 * Dates are Kitsu's start dates, YYYY-MM-DD, which compare as text.
 */
export function animeReleaseTimeline(
  seasons: readonly AnimeTimelineEntry[],
  extras: readonly AnimeTimelineEntry[]
): AnimeTimelineEntry[] {
  const dateOf = (entry: AnimeTimelineEntry): string => String(entry.item.releaseDate || '')
  const first: AnimeTimelineEntry[] = []
  const after: AnimeTimelineEntry[][] = seasons.map(() => [])
  const last = extras.filter((extra) => !dateOf(extra))
  const byDate = extras
    .filter((extra) => dateOf(extra))
    .sort((a, b) => dateOf(a).localeCompare(dateOf(b)))
  for (const extra of byDate) {
    const date = dateOf(extra)
    let slot = -1
    seasons.forEach((season, index) => {
      const started = dateOf(season)
      if (started && started <= date) slot = index
    })
    if (slot < 0) first.push(extra)
    else after[slot].push(extra)
  }
  return [...first, ...seasons.flatMap((season, index) => [season, ...after[index]]), ...last]
}

/**
 * Parts of a franchise in story order: a topological sort of the prequel
 * and sequel links between them, `[before, after]` by key, with the air
 * date deciding between parts the links leave unordered.
 *
 * At each step the next part is the earliest-dated one whose every prequel
 * is already placed. So a part with no prequel or sequel link among these —
 * a side story, a film between seasons, a recap — lands by its date between
 * the parts around it. A prequel made later (Fate/Zero, linked as the
 * prequel of a series that aired first) goes first, if Kitsu links it so.
 *
 * Undated parts come after dated ones when free to; links to a key not in
 * `parts` are ignored. A cycle in the links (two parts each listed as the
 * other's prequel) is broken at its earliest-dated part rather than
 * dropping anything. Pure, so the order can be tested as it runs.
 */
export function animeStoryOrder<T>(
  parts: readonly T[],
  keyOf: (part: T) => string,
  dateOf: (part: T) => string,
  links: readonly (readonly [before: string, after: string])[]
): T[] {
  const index = new Map(parts.map((part, i) => [keyOf(part), i] as const))
  const waitsOn = parts.map(() => new Set<number>())
  const leadsTo = parts.map(() => new Set<number>())
  for (const [before, after] of links) {
    const from = index.get(before)
    const to = index.get(after)
    if (from === undefined || to === undefined || from === to) continue
    waitsOn[to].add(from)
    leadsTo[from].add(to)
  }
  const earlier = (a: number, b: number): boolean => {
    const da = dateOf(parts[a]) || ''
    const db = dateOf(parts[b]) || ''
    if (da && !db) return true
    if (db && !da) return false
    if (da !== db) return da < db
    return a < b
  }
  const left = new Set(parts.map((_part, i) => i))
  const order: T[] = []
  while (left.size) {
    let next = -1
    for (const i of left) {
      if (waitsOn[i].size === 0 && (next < 0 || earlier(i, next))) next = i
    }
    if (next < 0) for (const i of left) if (next < 0 || earlier(i, next)) next = i
    left.delete(next)
    order.push(parts[next])
    for (const to of leadsTo[next]) waitsOn[to].delete(next)
  }
  return order
}

/**
 * A show's parts and every title they link to, in story order
 * (animeStoryOrder). `stories[i]` is the story lookup of `parts[i]`, null
 * where it failed outright: its prequel and sequel links order the parts and
 * the titles they name, and a title outside the show is listed once, with
 * the relation of the first part that names it.
 *
 * `timelineChecked` is false when any part's links could not be looked up:
 * the order is then built without them, and the page says it may be
 * incomplete rather than presenting it as the story's order.
 */
export function animeStoryTimeline(
  parts: readonly AnimeTimelineEntry[],
  stories: readonly (Pick<AnimeStoryResult, 'links' | 'checked'> | null)[]
): Required<Pick<AnimeStoryResult, 'timeline' | 'timelineChecked'>> {
  const entries: AnimeTimelineEntry[] = [...parts]
  const known = new Set(parts.map((part) => String(part.item.id)))
  const links: [string, string][] = []
  parts.forEach((part, index) => {
    const partId = String(part.item.id)
    for (const link of stories[index]?.links ?? []) {
      const linkId = String(link.item?.id ?? '')
      if (!linkId) continue
      if (link.relation === 'prequel') links.push([linkId, partId])
      if (link.relation === 'sequel') links.push([partId, linkId])
      if (known.has(linkId)) continue
      known.add(linkId)
      entries.push({ item: link.item, relation: link.relation })
    }
  })
  return {
    timeline: animeStoryOrder(
      entries,
      (entry) => String(entry.item.id),
      (entry) => String(entry.item.releaseDate || ''),
      links
    ),
    timelineChecked: parts.every((_part, index) => stories[index]?.checked === true)
  }
}

export function filterAnimeRelationships(payload: RawApiPayload = {}): CatalogItem[] {
  const included = new Map(
    (payload.included || [])
      .filter((x: RawApiPayload) => x.type === 'anime')
      .map((x: RawApiPayload) => [String(x.id), x])
  )
  const entries: CatalogItem[] = []
  for (const rel of payload.data || []) {
    const role = rel.attributes?.role
    if (!FRANCHISE_ANIME_ROLES.has(role)) continue
    const destId = rel.relationships?.destination?.data?.id
    const dest = destId !== undefined ? included.get(String(destId)) : null
    if (!dest) continue
    entries.push(normalizeKitsuAnime(dest as RawApiPayload))
  }
  return entries
}

/**
 * One TMDB movie/tv record as a CatalogItem, keyed by the IMDb id the
 * caller has already resolved (every id in this app is IMDb-keyed, and
 * TMDB's own numeric id is useless to the rest of it).
 *
 * Handles both shapes from the one function because TMDB names the same
 * fields differently per media type — `title`/`release_date` for movies,
 * `name`/`first_air_date` for tv — and the similar-titles path (see
 * catalog.ts) needs both.
 *
 * `genres` is passed in rather than read off the record: list endpoints
 * return `genre_ids`, not names, so resolving them needs TMDB's separate
 * genre dictionary, which is the caller's job to fetch and cache once.
 */
export function normalizeTmdbTitle(
  record: RawApiPayload,
  imdbId: string,
  type: 'movie' | 'series',
  genres: string[] = []
): CatalogItem {
  const date = String(
    (type === 'series' ? record.first_air_date : record.release_date) || ''
  ).slice(0, 4)
  return {
    id: imdbId,
    type,
    title:
      (type === 'series' ? record.name || record.original_name : record.title) ||
      record.original_title ||
      'Untitled',
    poster: record.poster_path ? `https://image.tmdb.org/t/p/w500${record.poster_path}` : '',
    background: record.backdrop_path
      ? `https://image.tmdb.org/t/p/w780${record.backdrop_path}`
      : '',
    logo: '',
    year: date,
    description: record.overview || '',
    rating: String(record.vote_average || ''),
    runtime: '',
    genres,
    videos: [],
    trailers: []
  }
}

function readableTitle(value: string): string {
  const words = value
    .replace(/[._]+/g, ' ')
    .replace(/\[[^\]]*]|\([^)]*\)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
  const loud =
    words.join('').toUpperCase() === words.join('') ||
    words.join('').toLowerCase() === words.join('')
  return words
    .map((word, index) => {
      if (!loud) return word
      const lower = word.toLowerCase()
      if (
        index &&
        ['a', 'an', 'and', 'at', 'for', 'in', 'of', 'on', 'or', 'the', 'to'].includes(lower)
      ) {
        return lower
      }
      return lower.charAt(0).toUpperCase() + lower.slice(1)
    })
    .join(' ')
}

interface ParsedReleaseName {
  title: string
  year: string
  season: number | null
  episode: number | null
}

function parseReleaseName(value: string): ParsedReleaseName {
  let name = String(value || '')
    .split(/[\\/]/)
    .pop()!
    .replace(/\.(mkv|mp4|avi|mov|webm|m4v|ts)$/i, '')
  let season: number | null = null
  let episode: number | null = null
  let year = ''
  const ep =
    name.match(/(?:^|[ ._-])S(\d{1,2})[ ._-]*E(\d{1,3})/i) ||
    name.match(/(?:^|[ ._-])(\d{1,2})x(\d{1,3})(?:[ ._-]|$)/i)
  if (ep) {
    season = Number(ep[1])
    episode = Number(ep[2])
    name = name.slice(0, ep.index)
  } else {
    const years = [...name.matchAll(/(?:^|[ ._-])((?:19|20)\d{2})(?=[ ._-]|$)/g)]
    const match = years.at(-1)
    if (match && match.index! > 0) {
      year = match[1]
      name = name.slice(0, match.index)
    }
  }
  name = name.replace(
    /(?:^|[ ._-])(2160p|1080p|720p|480p|uhd|bluray|brrip|webrip|web-dl|web|hdtv|remux|x26[45]|h26[45]|hevc|av1|aac|ddp?\d(?:\.\d)?|dts|atmos).*$/i,
    ''
  )
  return { title: readableTitle(name) || 'Untitled', year, season, episode }
}

function mediaKey(value: string): string {
  return String(value || '')
    .normalize('NFKD')
    .replace(/[^a-z0-9]/gi, '')
    .toLowerCase()
}

/**
 * Whether a raw release name (a torrent's own declared name, a file path,
 * or similar free text) is plausibly a release of `requestedTitle`, not a
 * different-but-related title — see torbox.ts's streamResolve, which found
 * live that a P2P scraper add-on's own "exact match" flag isn't reliable
 * for a franchise with several similarly-prefixed entries: a "Dragon Ball
 * Z Complete Series" batch torrent came back flagged exact for a request
 * for "Dragon Ball" (a different, if related, show/catalog id). Reuses
 * enrichTorBoxItem's own parseReleaseName + mediaKey pipeline and requires
 * an EXACT match after normalization, not a substring check — substring
 * inclusion is exactly what fails here, since "dragonball" is a substring
 * of "dragonballz" too.
 */
export function titleMatchesRelease(
  releaseText: string,
  requestedTitle: string | readonly string[]
): boolean {
  // Any of the names the title is known by. An anime is listed under its
  // English name but released under its romaji one, so a match against a
  // single title would find nothing for it — see CatalogItem.originalTitle.
  const wanted = (Array.isArray(requestedTitle) ? requestedTitle : [requestedTitle])
    .map((t) => String(t ?? '').trim())
    .filter(Boolean)
  if (!wanted.length) return true
  // Two readings of the name: the scene form parseReleaseName knows
  // ("Show.S01E06.1080p.WEB-DL-GROUP") and the fansub form most anime is
  // released in ("[SubsPlease] Show S4 - 28 (1080p) [ABCD1234]"), which
  // that parser reads as a title with the group and the number still in
  // it — so every such release used to fail this guard and fall through
  // to the unguarded set.
  const parsed = new Set([
    mediaKey(parseReleaseName(releaseText).title),
    mediaKey(fansubTitle(releaseText))
  ])
  return wanted.some((t) => parsed.has(mediaKey(t)))
}

/**
 * The title in a fansub-style release name: leading "[Group]" tags off,
 * everything from the episode marker (" - 06", " S4 - 28", " - 06v2") or
 * the first trailing "(1080p)" / "[hash]" on. Empty when the name has no
 * such shape, which mediaKey turns into a key nothing matches.
 */
function fansubTitle(text: string): string {
  return String(text || '')
    .split('\n')[0]
    .replace(/^\s*(?:\[[^\]]*\]\s*)+/, '')
    .replace(/\s+(?:S\d{1,2}\s*)?[-–]\s*\d{1,4}(?:v\d)?\b.*$/i, '')
    .replace(/\s*[[(].*$/, '')
    .trim()
}

export interface TorBoxFile {
  id?: string | number
  file_id?: string | number
  name?: string
  short_name?: string
  size?: number
}

/** Whether a file name is this season's episode: S02E05 / S2E5, 2x05, or
 *  (season 1 only) a fansub's bare "Show - 05". */
function episodeFileMatches(name: string, season: number, episode: number): boolean {
  // Both padded (S01E03) and unpadded (S1E3) forms of each number, since
  // real-world release names aren't consistent about zero-padding —
  // matching only the padded season while requiring a padded episode (the
  // original patterns' actual behavior) silently missed plenty of
  // otherwise-correctly-named files.
  const sPad = String(season).padStart(2, '0')
  const ePad = String(episode).padStart(2, '0')
  const patterns = [
    new RegExp(`S(?:${season}|${sPad})[ ._-]*E(?:${episode}|${ePad})(?:\\D|$)`, 'i'),
    new RegExp(`(?:^|[ ._-])(?:${season}|${sPad})x(?:${episode}|${ePad})(?:[ ._-]|$)`, 'i'),
    // Anime fansub convention: a lone episode number after a dash, no
    // season marker anywhere (fansub groups essentially never encode
    // season — it's implicit) — e.g. "[SubsPlease] Show - 05 (1080p)
    // [HASH].mkv". Found live: this is the *normal* single-episode
    // release shape, not an edge case — SxxExx/1x05 patterns above never
    // match it at all. Restricted to season 1 since a bare "- 05" in a
    // later season's own release would be genuinely ambiguous with a
    // season-1 episode of the same number.
    ...(season === 1 ? [new RegExp(`-\\s*0*${episode}(?:v\\d)?(?:[ ._[(]|$)`, 'i')] : [])
  ]
  return patterns.some((p) => p.test(name))
}

export function selectVideoFile(
  files: TorBoxFile[] | undefined,
  season?: number | null,
  episode?: number | null
): TorBoxFile | null {
  const video = /\.(mkv|mp4|avi|mov|webm|m4v|ts)$/i
  const candidates = [...(files || [])].filter((f) => video.test(f.name || f.short_name || ''))
  const episodic =
    typeof season === 'number' &&
    Number.isFinite(season) &&
    typeof episode === 'number' &&
    Number.isFinite(episode)
  if (episodic) {
    const filtered = candidates.filter((f) =>
      episodeFileMatches(f.name || f.short_name || '', season, episode)
    )
    // A torrent with only one video file at all has no ambiguity to guess
    // wrong about, regardless of what its name looks like — this is the
    // normal shape for a single-episode fansub release, unlike the
    // multi-file season-pack case the comment below is actually guarding
    // against.
    if (!filtered.length && candidates.length === 1) return candidates[0]
    const match = filtered.sort((a, b) => (b.size || 0) - (a.size || 0))[0]
    // Deliberately NOT falling back to "largest video file in the torrent"
    // for a torrent with MULTIPLE files, unlike the movie path below — a
    // season-pack torrent's file names not matching any expected pattern
    // means we genuinely don't know which file is the requested episode,
    // and guessing "biggest file" reliably picks a DIFFERENT, usually
    // longer episode (a finale, a double-length episode, ...) instead of
    // erroring. Live-reported bug: requesting a specific episode played a
    // different, longer one instead of failing loudly — this fallback
    // returning ANY video file in the pack whenever the season/episode
    // patterns didn't match is exactly that failure mode.
    return match || null
  }
  return candidates.sort((a, b) => (b.size || 0) - (a.size || 0))[0] || null
}

const VIDEO_FILE = /\.(mkv|mp4|avi|mov|webm|m4v|ts)$/i

function fileBaseName(name: string): string {
  return (name.split(/[\\/]/).pop() || '').trim().toLowerCase()
}

/** Whether a file name says outright which season and episode it is
 *  (S02E05, 2x05). A bare "- 17" does not count: on a batch that is often
 *  an absolute number, not a contradiction. */
function namesAnEpisode(name: string): boolean {
  return /S\d{1,2}[ ._-]*E\d{1,4}(?:\D|$)|(?:^|[ ._-])\d{1,2}x\d{2,4}(?:[ ._-]|$)/i.test(name)
}

/**
 * The file the scraper add-on named for this candidate: Torrentio's
 * `behaviorHints.filename`, else a path line in its `.title` ending in a
 * video extension ("Season 2/Solo Leveling - S02E05.mkv"). Empty when the
 * add-on did not say.
 */
export function addonFileName(stream: StreamCandidate | undefined): string {
  const hints = stream?.behaviorHints as { filename?: unknown } | undefined
  if (typeof hints?.filename === 'string' && VIDEO_FILE.test(hints.filename)) {
    return hints.filename
  }
  const lines = String(stream?.title ?? '').split('\n')
  return lines.map((line) => line.trim()).find((line) => VIDEO_FILE.test(line)) ?? ''
}

/**
 * The file to play from a torrent in TorBox's listing.
 *
 * The add-on's `fileIdx` counts files in the TORRENT's order, and TorBox
 * lists them in its own, so the index alone can land on another episode:
 * Solo Leveling S02E05 from a "[Season 1+2]" batch, fileIdx 20 =
 * "Season 2/… S02E05.mkv" to Torrentio, opened a season-one episode as
 * entry 20 of TorBox's list (found 2026-11-10). So, in order:
 *  1. the add-on's own file name, matched by name;
 *  2. for an episode, the file whose name is that season and episode;
 *  3. the indexed file, only if its name does not name another episode
 *     (a batch with absolute numbering still plays from the index);
 *  4. for a film, the indexed file, else the largest video.
 * Null rather than a guess when an episode cannot be found.
 */
export function selectTorrentFile(
  files: TorBoxFile[] | undefined,
  hint: { fileIdx?: unknown; fileName?: string },
  season?: number | null,
  episode?: number | null
): TorBoxFile | null {
  const list = files || []
  const nameOf = (f: TorBoxFile): string => f.name || f.short_name || ''
  const videos = list.filter((f) => VIDEO_FILE.test(nameOf(f)))

  const wanted = hint.fileName ? fileBaseName(hint.fileName) : ''
  if (wanted) {
    const named = videos.filter((f) => fileBaseName(nameOf(f)) === wanted)
    if (named.length === 1) return named[0]
  }

  const idx = Number(hint.fileIdx)
  const indexed =
    hint.fileIdx != null &&
    Number.isInteger(idx) &&
    idx >= 0 &&
    list[idx] &&
    VIDEO_FILE.test(nameOf(list[idx]))
      ? list[idx]
      : null

  const episodic =
    typeof season === 'number' &&
    Number.isFinite(season) &&
    typeof episode === 'number' &&
    Number.isFinite(episode)
  if (!episodic) return indexed || selectVideoFile(list)

  const guessed = selectVideoFile(list, season, episode)
  if (guessed) {
    // Two names can match (a v2, a second encode); the indexed one wins
    // when it is among them.
    if (indexed && episodeFileMatches(nameOf(indexed), season, episode)) return indexed
    return guessed
  }
  if (indexed && !namesAnEpisode(nameOf(indexed))) return indexed
  return null
}

/**
 * Merges the settled results of several catalog sources into one list, in
 * the order the sources were given, ignoring any that failed.
 *
 * Source order is the ranking: the first occurrence of an id keeps its
 * position, so a title present in both a trending feed and a top-rated
 * list keeps its trending position.
 *
 * A duplicate is COALESCED into the first occurrence rather than dropped,
 * which is a fix rather than a refinement. Measured live against the real
 * catalogs: 546 of Cinemeta's 1,999 series also appear in Simkl's trending
 * feeds, Simkl is read first for its ranking, and a Simkl entry carries
 * `videos: []`. Dropping the Cinemeta duplicate therefore threw away the
 * episode list for 546 titles — and not a random 546, but the most popular
 * ones, the top of the grid. Those titles showed no season or episode
 * counts, and could never earn a "Completed" badge, because the data that
 * answers both had been discarded on the way in.
 *
 * Position still comes from the first occurrence; only the gaps are filled.
 *
 * Separated out and given its own tests because the property that matters
 * here is a negative one: a source that fails must cost its own
 * contribution and nothing else. This is what preserves the guarantee the
 * old try-Simkl-then-fall-back-to-Cinemeta chain gave — an unreachable
 * Simkl still yields a Cinemeta-filled catalog, and vice versa — now that
 * both are read together rather than one being conditional on the other
 * failing.
 */
export function mergeCatalogSources(
  results: readonly PromiseSettledResult<CatalogItem[][]>[]
): CatalogItem[] {
  const order: string[] = []
  const byId = new Map<string, CatalogItem>()
  for (const result of results) {
    if (result.status !== 'fulfilled') continue
    for (const item of result.value.flat()) {
      const id = String(item?.id || '')
      // An idless entry is what a malformed source record normalizes to; it
      // can never be opened or played, so it takes no slot.
      if (!id) continue
      const existing = byId.get(id)
      if (existing) byId.set(id, fillMissing(existing, item))
      else {
        order.push(id)
        byId.set(id, item)
      }
    }
  }
  return order.map((id) => byId.get(id) as CatalogItem)
}

export function dedupeCatalog(groups: CatalogItem[][]): CatalogItem[] {
  const seen = new Set<string>()
  const result: CatalogItem[] = []
  for (const item of (groups || []).flat()) {
    const key = String(item?.id || '')
    if (!key || seen.has(key)) continue
    seen.add(key)
    result.push(item)
  }
  return result
}

function lastWatchedAt(history: HistoryEntry[], contentId: string): string {
  let latest = ''
  for (const h of history || []) {
    if (String(h.id) !== String(contentId) || !h.watchedAt) continue
    if (!latest || new Date(h.watchedAt) > new Date(latest)) latest = h.watchedAt
  }
  return latest
}

export function continueWatchingList(
  details: CatalogItem[],
  history: HistoryEntry[]
): ContinueWatchingEntry[] {
  const rows: ContinueWatchingEntry[] = []
  for (const detail of details || []) {
    // Aired and playable episodes only — the same set adapters.ts's
    // airedEpisodes gives the catalog's Completed badge and the detail
    // page's progress count. With future episodes left in, a still-airing
    // show somebody is caught up on read 100% on the card and "8 of 10" in
    // this row, and the row's suggested next episode was one that did not
    // exist yet.
    const episodes = (detail.videos || [])
      .filter((v) => isRegularEpisode(v) && hasAired(v))
      .sort(
        (a, b) =>
          (a.season || 1) - (b.season || 1) ||
          (a.episode || a.number || 0) - (b.episode || b.number || 0)
      )
    if (!episodes.length) continue
    const progress = episodeWatchState(episodes, history, detail.id)
    if (progress.watchedCount === 0 || progress.watchedCount >= progress.total) continue
    const next = episodes[progress.nextIndex >= 0 ? progress.nextIndex : 0]
    rows.push({
      ...detail,
      continueSeason: next.season || 1,
      continueEpisode: next.episode || next.number || 1,
      watchedCount: progress.watchedCount,
      totalCount: progress.total,
      lastWatchedAt: lastWatchedAt(history, detail.id)
    })
  }
  return rows.sort(
    (a, b) => new Date(b.lastWatchedAt).getTime() - new Date(a.lastWatchedAt).getTime()
  )
}

/**
 * Continue Watching rows for films: one per film started and left part way
 * (`films`, newest first — see the database's filmsInProgress). A film has
 * no episodes for continueWatchingList to count, so its progress is the
 * bookmark itself. `items` is whatever catalog detail could be found for
 * those ids; a bookmark with no FILM detail (a show played without an
 * episode, or a title the catalog no longer knows) is left out.
 */
export function filmContinueWatchingRows(
  films: ReadonlyArray<{
    contentId: string
    positionSeconds: number
    durationSeconds: number | null
    updatedAt: string
  }>,
  items: readonly CatalogItem[]
): ContinueWatchingEntry[] {
  const byId = new Map<string, CatalogItem>()
  for (const item of items) {
    if (item.type === 'movie' && !byId.has(String(item.id))) byId.set(String(item.id), item)
  }
  const rows: ContinueWatchingEntry[] = []
  for (const film of films) {
    const detail = byId.get(film.contentId)
    if (!detail) continue
    rows.push({
      ...detail,
      continueSeason: 0,
      continueEpisode: 0,
      watchedCount: 0,
      totalCount: 1,
      lastWatchedAt: film.updatedAt,
      positionSeconds: film.positionSeconds,
      durationSeconds: film.durationSeconds
    })
  }
  return rows
}

/** Shows and films in one Continue Watching row, most recently played first. */
export function mergeContinueWatching(
  shows: readonly ContinueWatchingEntry[],
  films: readonly ContinueWatchingEntry[]
): ContinueWatchingEntry[] {
  const time = (row: ContinueWatchingEntry): number => {
    const at = new Date(row.lastWatchedAt).getTime()
    return Number.isFinite(at) ? at : 0
  }
  const seen = new Set(shows.map((row) => String(row.id)))
  return [...shows, ...films.filter((row) => !seen.has(String(row.id)))].sort(
    (a, b) => time(b) - time(a)
  )
}

/**
 * Continue Watching without what somebody took out of it: titles marked Not
 * interested (dropped: started and not going to be finished), and titles
 * removed from the row (`dismissed`, id -> when) until one is watched again
 * after the removal.
 */
export function continueWatchingShown(
  rows: readonly ContinueWatchingEntry[],
  hidden: { disliked: ReadonlySet<string>; dismissed: ReadonlyMap<string, string> }
): ContinueWatchingEntry[] {
  return rows.filter((row) => {
    const id = String(row.id)
    if (hidden.disliked.has(id) || (row.trackedId && hidden.disliked.has(row.trackedId))) {
      return false
    }
    const at = hidden.dismissed.get(id)
    if (!at) return true
    const watched = Date.parse(row.lastWatchedAt)
    return Number.isFinite(watched) && watched > Date.parse(at)
  })
}

/** One title Home needs the episode list of. */
export interface HomeDetailWant {
  type: MediaKind
  id: string
  /** The TRACKED id this detail's watched count is filed under — metadata
   *  may answer under another id. Null for a detail fetched only to be
   *  shown in Continue Watching. */
  countFor: string | null
}

/**
 * Which titles Home needs episode lists for, out of everything tracked.
 *
 * Only shows somebody has started — plus the legacy Simkl-keyed rows whose
 * real id only metadata can supply. Resolving every planned series is what
 * kept Home waiting on a long list, and nothing reads a count for a show
 * nobody has started.
 *
 * A merged anime's later season, tracked under its own id, is the case that
 * needs care. Its metadata is that one season under that id, while its
 * viewings are kept under the show, at the season it is there — so counted
 * against its own detail it always reads zero. It is counted where the rows
 * are (`seasonCount`; the season is 2 or later, so no special is among
 * them), and when it is in progress the SHOW is asked for: that is the
 * detail the viewings match, and the page a Continue Watching card should
 * open. Without that a season somebody is half way through sat in neither
 * of Home's rows.
 *
 * Shows that are on no list come in too, when one of them was watched since
 * `startedSince` (an ISO time): Continue Watching is every show in progress,
 * and somebody who just plays a show without planning it first expects to
 * find it there. Bounded by recency because a long imported history holds
 * hundreds of shows started years ago, each an episode list to fetch, and
 * none of them is anything anybody is about to continue.
 */
export function homeDetailWants(input: {
  tracked: readonly TrackedItem[]
  history: readonly HistoryEntry[]
  /** The id a tracked title's history is kept under. */
  historyIdOf: (item: TrackedItem) => string
  /** Which season of that show a later season is; only asked when
   *  historyIdOf differs from the item's own id. */
  seasonOf: (item: TrackedItem) => number
  /** ISO time: shows on no list, watched since then, are wanted too. */
  startedSince?: string
}): {
  wanted: HomeDetailWant[]
  seasonCount: Map<string, number>
  /** show id -> the tracked later season it was asked for on behalf of.
   *  The show itself is not on the list, and whatever takes its Continue
   *  Watching card away has to act on the title that is. */
  onBehalfOf: Map<string, string>
} {
  const startedIds = new Set(input.history.map((entry) => String(entry.id)))
  const wanted: HomeDetailWant[] = []
  const asked = new Set<string>()
  const want = (type: MediaKind, id: string, countFor: string | null): void => {
    if (asked.has(id)) return
    asked.add(id)
    wanted.push({ type, id, countFor })
  }
  // Every title's own detail first, so one asked for on a later season's
  // behalf never takes the place of the one its own count is read from.
  for (const item of input.tracked) {
    const id = String(item.id)
    if (item.type !== 'movie' && (startedIds.has(id) || id.startsWith('simkl:'))) {
      want(item.type, id, id)
    }
  }
  const trackedIds = new Set(input.tracked.map((item) => String(item.id)))
  const seasonCount = new Map<string, number>()
  const onBehalfOf = new Map<string, string>()
  // show id -> the seasons of it a tracked later season already has a card
  // for, under its own id. The recent-shows pass below must not bring the
  // show back for those viewings: it would be a second tile for one season.
  const ownCard = new Map<string, Set<number>>()
  // Only a regular episode makes that card: a special alone counts for
  // nothing in continueWatchingList, and the show is then the only card.
  const regularIds = new Set(
    input.history
      .filter((entry) => (entry.season ?? 1) > 0 && typeof entry.episode === 'number')
      .map((entry) => String(entry.id))
  )
  for (const item of input.tracked) {
    const id = String(item.id)
    const showId = input.historyIdOf(item)
    if (item.type === 'movie' || showId === id || !startedIds.has(showId)) continue
    const season = input.seasonOf(item)
    const episodes = new Set<number>()
    for (const entry of input.history) {
      if (String(entry.id) !== showId || entry.season !== season) continue
      if (typeof entry.episode === 'number' && Number.isFinite(entry.episode)) {
        episodes.add(entry.episode)
      }
    }
    seasonCount.set(id, episodes.size)
    // Not when the season also has rows under its own id (written before
    // the show was grouped, or played from its own page): it has a detail
    // and a card of its own already, and the show's would be a second tile
    // for the same thing.
    if (regularIds.has(id)) {
      const seasons = ownCard.get(showId) ?? new Set<number>()
      seasons.add(season)
      ownCard.set(showId, seasons)
      continue
    }
    if (episodes.size === 0 || startedIds.has(id)) continue
    want(item.type, showId, null)
    if (!trackedIds.has(showId) && !onBehalfOf.has(showId)) onBehalfOf.set(showId, id)
  }
  // Last, so a show a later season asked for keeps its onBehalfOf, and only
  // shows: a film is in the row through its bookmark (filmContinueWatchingRows).
  const since = input.startedSince ? Date.parse(input.startedSince) : NaN
  if (Number.isFinite(since)) {
    const latest = new Map<string, { type: MediaKind; at: number }>()
    for (const entry of input.history) {
      if (entry.type === 'movie' || entry.season == null || entry.episode == null) continue
      const at = Date.parse(entry.watchedAt ?? '')
      if (!Number.isFinite(at) || at < since) continue
      const id = String(entry.id)
      if (ownCard.get(id)?.has(entry.season)) continue
      const seen = latest.get(id)
      if (!seen || at > seen.at) latest.set(id, { type: entry.type, at })
    }
    for (const [id, { type }] of [...latest].sort((a, b) => b[1].at - a[1].at)) {
      if (!trackedIds.has(id)) want(type, id, null)
    }
  }
  return { wanted, seasonCount, onBehalfOf }
}

/**
 * How many regular, aired episodes of each started tracked show have been
 * watched — what plannedList reads to tell "only a special watched" (still
 * plan to watch) from "in progress". The same episodes continueWatchingList
 * counts, so the two rows are each other's complement.
 *
 * `fetched` is index-aligned with `wanted` (a lookup that failed is null),
 * which is what lets a count be filed under the TRACKED id when metadata
 * answers under another one.
 *
 * No count at all is an answer too, and plannedList leaves such a show out
 * of the row: a lookup that failed, and a detail with no episodes — which
 * is metadata that could not be fetched and came back as its catalog
 * stand-in, not a show with nothing to count. Zero read off that would file
 * a show somebody is half way through under Plan to Watch until the real
 * answer arrived.
 */
export function homeWatchedCounts(input: {
  wanted: readonly HomeDetailWant[]
  fetched: readonly (CatalogItem | null | undefined)[]
  /** homeDetailWants' seasonCount: a later season's viewings under its show. */
  seasonCount: ReadonlyMap<string, number>
  history: HistoryEntry[]
}): Map<string, number> {
  const startedIds = new Set(input.history.map((entry) => String(entry.id)))
  const counts = new Map<string, number>()
  for (const [id, count] of input.seasonCount) {
    // A later season with rows under its own id as well is counted below,
    // once its own detail is in hand.
    if (!startedIds.has(id)) counts.set(id, count)
  }
  input.fetched.forEach((detail, index) => {
    const countFor = input.wanted[index]?.countFor
    if (!detail || !countFor) return
    const regular = (detail.videos || []).filter((v) => isRegularEpisode(v) && hasAired(v))
    const underShow = input.seasonCount.get(countFor) ?? 0
    if (!regular.length && !underShow) return
    counts.set(
      countFor,
      Math.max(episodeWatchState(regular, input.history, detail.id).watchedCount, underShow)
    )
  })
  return counts
}

/**
 * The tracked titles nobody has started: plan to watch, as a Home row.
 *
 * The complement of continueWatchingList, and it has to stay one — a show
 * in both rows reads as a bug, and a show in neither has vanished from
 * Home. So a started show counts as planned only when every viewing of it
 * is a special (watched count of regular episodes exactly 0, where
 * continueWatchingList needs at least 1). A started show whose episode list
 * failed to load has no count and is left out: it is not knowably
 * unstarted, and the next refresh will place it.
 *
 * A merged anime franchise is one tile. A later season tracked on its own
 * keeps its history under the first season's id; when that id is tracked
 * too, the later one is skipped rather than shown twice.
 */
export function plannedList(input: {
  /** Newest first, as db.tracked() returns. */
  tracked: TrackedItem[]
  /** Ids with at least one history row. */
  startedIds: ReadonlySet<string>
  /** The id a tracked title's history is kept under (differs for a merged anime's later season). */
  historyIdOf: (item: TrackedItem) => string
  /** tracked id -> watched REGULAR aired episode count, for started shows whose metadata loaded. */
  watchedRegularCount: ReadonlyMap<string, number>
  /** Poster by id from the catalog index, for rows that carry none. */
  posters: ReadonlyMap<string, string>
}): TrackedItem[] {
  const trackedIds = new Set(input.tracked.map((item) => item.id))
  const rows: TrackedItem[] = []
  for (const item of input.tracked) {
    const historyId = input.historyIdOf(item)
    if (historyId !== item.id && trackedIds.has(historyId)) continue
    const started = input.startedIds.has(item.id) || input.startedIds.has(historyId)
    if (started) {
      if (item.type === 'movie') continue
      if (input.watchedRegularCount.get(item.id) !== 0) continue
    }
    // A title a watchlist pull added arrives as a name and a year; the
    // catalog index usually has its artwork.
    rows.push({ ...item, poster: item.poster || input.posters.get(item.id) || '' })
  }
  return rows
}
