// Local SQLite persistence for the media-hub integration — ported from
// r3v07v3r-media-hub's `src/database.cjs`, logic preserved 1:1 (same table
// schema, same migration guard, same upsert clauses, same sort orders).
// Only the typing is new: node:sqlite's `DatabaseSync`/`StatementSync` come
// from this project's bundled @types/node (see node_modules/@types/node/
// sqlite.d.ts) which already ships the v22 `node:sqlite` surface, so no
// ambient declarations were needed here.
import crypto from 'node:crypto'
import {
  DatabaseSync,
  type SQLInputValue,
  type SQLOutputValue,
  type StatementSync
} from 'node:sqlite'
import type { AnimeGroupRecord, AnimeHistoryMove, HeldSeason } from './animeRegroup'
import {
  readBackup,
  restoreBackup,
  writeBackup,
  type BackupFile,
  type RestoreSummary
} from './backup'
import { migrate } from './migrations'
import { logError } from './logger'
import { MAX_RATING, MIN_RATING, ratingWeight } from '../../shared/media-hub/rating'
import {
  parseRating,
  parseRuntimeMinutes,
  parseYear,
  titleSortKey
} from '../../shared/media-hub/catalogFields'
import {
  findBucket,
  EPISODES_BUCKETS,
  EPISODE_LENGTH_BUCKETS,
  RUNTIME_BUCKETS,
  SEASONS_BUCKETS,
  type Bucket
} from '../../shared/media-hub/catalogFilters'
import { runtimeMinutesOrZero } from '../../shared/media-hub/runtime'
import { comparableTitle, searchTokens } from '../../shared/media-hub/titleSearch'
import type {
  CatalogFacets,
  CatalogItem,
  CatalogQuery,
  CatalogQueryResult,
  CatalogSortKey,
  Episode,
  HistoryEntry,
  ImportedPlay,
  MediaKind,
  CustomList,
  CustomListItem,
  PlayRecord,
  TrackedItem,
  TrackedUpdate,
  ViewingStats
} from '../../shared/media-hub/types'
import { hasAired, isRegularEpisode } from '../../shared/media-hub/catalog-logic'

/** JSON.parse that falls back instead of throwing on malformed/absent data. */
function parse<T>(value: string, fallback: T): T {
  try {
    return JSON.parse(value) as T
  } catch {
    return fallback
  }
}

// Callers pass in loosely-shaped catalog items (from Simkl/Cinemeta/etc, or
// a bare `{id}` when only untracking/looking up); `id` is the only field we
// require. `name` is accepted as a legacy title fallback even though it's
// not part of CatalogItem — some upstream sources used `name` instead of
// `title`, and the original JS preserved that fallback.
type TrackInput = Partial<CatalogItem> & { id: unknown; name?: string }

// Some catalog sources (e.g. Simkl) label an episode's air date `firstAired`
// instead of `released`; CatalogItem's `Episode` type only declares
// `released`, so we widen locally to read either without lying to the rest
// of the codebase about what `Episode` guarantees.
type EpisodeLike = Episode & { firstAired?: string }

interface EpisodePosition {
  season: number
  episode: number
}

/**
 * One "these rows are that season of this show" instruction for
 * remapContentIds: what is filed under `fromId` — a merged franchise's
 * later season, by its own id — belongs under `toId`, at `season`.
 */
export interface ContentIdRemap {
  fromId: string
  toId: string
  season: number
}

/** What moveAnimeHistory put down, by table. */
export interface AnimeRowsMoved {
  history: number
  plays: number
  positions: number
  ratings: number
}

/** Normalizes an arbitrary catalog-ish item into the shape we persist for tracked/watched rows. */
/** One tracked row as stored, every column but the profile. What an Undo
 *  of Remove from plan writes back (tracking.ts's restore-plan handler). */
export interface TrackedRow {
  id: string
  type: string
  title: string
  poster: string | null
  metadataJson: string
  trackedAt: string
  baselineSeason: number
  baselineEpisode: number
}

function normalizeTitle(item: TrackInput): TrackedItem {
  return {
    id: String(item.id),
    simklId: item.simklId || null,
    type: (item.type || 'movie') as MediaKind,
    title: item.title || item.name || 'Untitled',
    poster: item.poster || '',
    background: item.background || '',
    logo: item.logo || '',
    year: String(item.year || ''),
    genres: Array.isArray(item.genres) ? item.genres : [],
    description: item.description || '',
    rating: item.rating || '',
    runtime: item.runtime || '',
    trailers: Array.isArray(item.trailers) ? item.trailers : []
  }
}

// `Number(v.season) || 1` would silently turn a real season 0 (the
// specials convention) into season 1 — 0 is falsy in JS, not "missing".
function episodePosition(v: EpisodeLike): EpisodePosition {
  const season = Number(v.season)
  const episode = Number(v.episode ?? v.number)
  return {
    season: Number.isFinite(season) ? season : 1,
    episode: Number.isFinite(episode) ? episode : 0
  }
}

function compareEpisode(a: EpisodePosition, b: EpisodePosition): number {
  return a.season - b.season || a.episode - b.episode
}

/** hasAired — THE aired rule (shared/media-hub/catalog-logic.ts) — over the
 *  raw-Cinemeta `firstAired` fallback EpisodeLike allows. Used for a tracked
 *  title's baseline and its "new episodes", so neither can name an episode
 *  the detail page shows as TBA or "Releases …": an inline
 *  `!date || new Date(date) <= now` used to live in both, and read a
 *  flagged, dateless upcoming episode as released. */
function airedAt(v: EpisodeLike, now: Date): boolean {
  return hasAired({ released: v.released || v.firstAired, upcoming: v.upcoming }, now.getTime())
}

/** Highest already-aired episode position at `now`, or {0,0} when nothing has aired yet. */
function latestReleased(videos: EpisodeLike[] | undefined, now: Date): EpisodePosition {
  return (
    (videos || [])
      .filter((v) => airedAt(v, now))
      .map(episodePosition)
      .filter((v) => v.episode > 0)
      .sort(compareEpisode)
      .at(-1) || { season: 0, episode: 0 }
  )
}

// node:sqlite's fail-fast rows are `Record<string, SQLOutputValue>`
// (string | number | bigint | Buffer-like | null). Every read below casts a
// specific column to the type its `CREATE TABLE` declaration guarantees
// (e.g. `metadata_json TEXT NOT NULL` -> `string`) rather than leaving the
// value as `SQLOutputValue` throughout.
type Row = Record<string, SQLOutputValue>

function toEpisodePosition(row: Row | undefined): EpisodePosition {
  if (!row) return { season: 0, episode: 0 }
  return { season: (row.season as number) || 0, episode: (row.episode as number) || 0 }
}

/** The JS original always threw; typed as `never` so callers can still satisfy their declared return types. */
function fail(error: Error): never {
  throw new Error('Local database error: ' + error.message)
}

/**
 * The season/episode totals to store for one catalog item.
 *
 * Applies the same precedence the browse grid already uses (see
 * seasonEpisodeCounts in the renderer's adapters.ts): a normalizer's own
 * `episodeCounts` wins when present — a grouped anime's `videos` only ever
 * covers its first season, so deriving from it would under-report the
 * franchise — and everything else derives from the episode positions.
 *
 * Doing this once, here, at write time is what lets the index drop `videos`
 * entirely: it is the only thing the grid needed that array for, other than
 * the Completed badge, which is computed against watch history instead.
 *
 * `null` rather than 0 when there is nothing to count, so a query can tell
 * "no episode data" from "confirmed zero episodes" — the same distinction
 * seasonEpisodeCounts is careful to preserve by returning undefined.
 */
function indexEpisodeCounts(
  item: CatalogItem,
  now: number
): {
  totalSeasons: number | null
  totalEpisodes: number | null
  airedEpisodes: number | null
} {
  // The same two rules airedEpisodes (renderer/lib/mediaHub/adapters.ts)
  // applies — isRegularEpisode and hasAired themselves, not a paraphrase:
  // an inline `!released || released <= now` used to live here and silently
  // missed hasAired's `upcoming` clause once that existed, so the index
  // counted next week's episode as aired while the detail page did not.
  const regular = (item.videos || []).filter((v) => isRegularEpisode(v))
  const aired = regular.filter((v) => hasAired(v, now)).length

  if (item.episodeCounts) {
    return {
      totalSeasons: item.episodeCounts.totalSeasons,
      totalEpisodes: item.episodeCounts.totalEpisodes,
      // A grouped anime's CATALOG entry carries only its first season in
      // `videos`, so counting aired episodes off that would under-report
      // the franchise badly; the supplied total is the better answer
      // there. A RESOLVED entry (indexRefreshFromMetadata, after
      // metadata() built the full multi-season list) has every season in
      // hand, with next week's episodes dated or flagged, and its own
      // count is exact — recognisable by the list covering the total.
      airedEpisodes:
        regular.length >= item.episodeCounts.totalEpisodes
          ? aired
          : item.episodeCounts.totalEpisodes
    }
  }
  // Specials — synthetic or genuine, both season 0 — are excluded here
  // exactly as the progress denominator excludes them, or they would
  // inflate both counts and add a season that is not one.
  const playable = (item.videos || []).filter((v) => isRegularEpisode(v))
  if (!playable.length) return { totalSeasons: null, totalEpisodes: null, airedEpisodes: null }
  const seasons = new Set(playable.map((v) => v.season).filter((s) => Number.isFinite(s)))
  return {
    totalSeasons: seasons.size || null,
    totalEpisodes: playable.length,
    // A confirmed zero, not null: with real episodes in hand, "none of
    // them has aired yet" is an answer (a show opened before its premiere,
    // an anime whose schedule starts at episode 1), and null would read as
    // "no data" to both refresh paths' COALESCE — leaving a row written
    // earlier from dateless placeholders claiming every episode has aired.
    airedEpisodes: aired
  }
}

/** ASCII unit separator. Matches the `char(31)` indexList joins genres
 *  with -- a delimiter no genre name can contain, unlike a comma. */
const GENRE_DELIMITER = '\u001f'

/**
 * Unpacks the genre list group_concat'd into one column by indexList.
 *
 * NULL when a title has no genre rows at all, which is a normal state — not
 * every source tags every title — so it has to read as "no genres" rather
 * than as one genre named "null".
 */
function splitGenres(value: SQLOutputValue | undefined): string[] {
  if (value == null) return []
  return String(value).split(GENRE_DELIMITER).filter(Boolean)
}

/**
 * The WHERE fragments and bound values for one browse query.
 *
 * Every clause here reproduces a specific line of the renderer's
 * applyCategoryFilters, and the NULL handling is the part worth reading
 * twice — it is where a SQL rewrite most easily changes a filter's meaning
 * without looking like it has:
 *
 *  - `year = ?` excludes rows with no year, because the original compared
 *    `String(releaseYear ?? '')` against the filter and '' never matched.
 *  - `COALESCE(rating,0) >= ?` treats an unrated title as 0, because the
 *    original wrote `(communityRating ?? 0) < minRating`.
 *  - every bucket requires its column to be NOT NULL, because the original
 *    bailed on `item.<field> == null` before it ever ran the test. A title
 *    with no known runtime is not evidence of a short one.
 *
 * A bucket value that resolves to no bucket contributes `0` — matches
 * nothing — rather than being dropped. Dropping it would turn a stale
 * bookmark into "show everything", which is the opposite of what the
 * original's `if (!bucket) return false` did.
 */
function indexWhere(
  query: CatalogQuery,
  profileId: string,
  laterSeasons?: LaterSeasons
): {
  sql: string
  values: Record<string, SQLInputValue>
  usesProfile: boolean
} {
  const clauses: string[] = ['kind = @kind']
  // Named rather than positional, because the watch-state clauses below
  // reference @profile from inside subqueries and the same value is needed
  // again in the SELECT list — positions would have to be counted by hand
  // across fragments that are only conditionally present.
  const values: Record<string, SQLInputValue> = { kind: query.kind }
  // node:sqlite REJECTS a named parameter the statement does not use
  // ("Unknown named parameter"), so @profile is bound only when a clause
  // actually references it. The count query has no watch-state clause
  // unless one was asked for; the select query always does, because
  // COMPLETED_SQL is in its column list. `usesProfile` is what lets each
  // statement be given exactly the parameters it names.
  let usesProfile = false
  let n = 0
  const bind = (value: SQLInputValue): string => {
    const name = `v${n++}`
    values[name] = value
    return `@${name}`
  }

  if (query.genre) {
    clauses.push(
      `EXISTS (SELECT 1 FROM catalog_index_genre g WHERE g.id = catalog_index.id AND g.kind = catalog_index.kind AND g.genre = ${bind(query.genre)})`
    )
  }
  if (query.year) {
    const year = parseInt(query.year, 10)
    if (Number.isFinite(year)) {
      clauses.push(`year = ${bind(year)}`)
    } else {
      clauses.push('0')
    }
  }
  if (query.minRating != null) {
    clauses.push(`COALESCE(rating, 0) >= ${bind(query.minRating)}`)
  }
  if (query.status) {
    clauses.push(`status = ${bind(query.status)}`)
  }

  const buckets: [string | null | undefined, Bucket[], string][] = [
    [query.runtimeBucket, RUNTIME_BUCKETS, 'runtime_min'],
    [query.seasonsBucket, SEASONS_BUCKETS, 'total_seasons'],
    // Deliberately the same column as the runtime bucket: for a series the
    // stored runtime IS the per-episode length. Different boundaries, one
    // measurement — matching applyCategoryFilters, which reads
    // item.runtimeMinutes for both.
    [query.episodeLengthBucket, EPISODE_LENGTH_BUCKETS, 'runtime_min'],
    [query.episodesBucket, EPISODES_BUCKETS, 'total_episodes']
  ]
  for (const [value, list, column] of buckets) {
    if (!value) continue
    const bucket = findBucket(list, value)
    if (!bucket) {
      clauses.push('0')
      continue
    }
    clauses.push(`${column} IS NOT NULL`)
    if (bucket.min != null) {
      clauses.push(`${column} >= ${bind(bucket.min)}`)
    }
    if (bucket.max != null) {
      clauses.push(`${column} <= ${bind(bucket.max)}`)
    }
  }

  // A later season of a merged anime is not a title of its own on the
  // grid: its show is, and the season is a tab on the show's page. Its row
  // stays in the index (a plan card pulled under its id reads it through
  // indexByIds), and is left out here, in the WHERE that both the count and
  // the page are cut from. See LATER_SEASON_SQL.
  const hideLaterSeasons = query.kind === 'anime' && Boolean(laterSeasons?.size)
  if (hideLaterSeasons) {
    clauses.push(LATER_SEASON_SQL)
    values.laterSeasons = JSON.stringify([...laterSeasons!.keys()])
  }

  // The watch-state exclusions run HERE, in the same query, not over the
  // returned page — see CatalogQuery's own note on why filtering afterwards
  // makes both the page size and `total` wrong once anything is paged.
  //
  // Every row they see is read by its own id. The rows that are not (a later
  // season, whose viewings are kept under its show) are the ones left out
  // above.
  if (query.hideWatched) {
    clauses.push(`NOT ${WATCHED_SQL}`)
    usesProfile = true
  }
  if (query.hideDisliked) {
    clauses.push(`NOT ${DISLIKED_SQL}`)
    usesProfile = true
  }
  if (query.hideCompleted) {
    clauses.push(`NOT ${COMPLETED_SQL}`)
    usesProfile = true
  }
  if (usesProfile) values.profile = profileId

  return {
    sql: clauses.join(' AND '),
    values,
    usesProfile
  }
}

/**
 * SQL expressions for one profile's relationship to a catalog row.
 *
 * `watched` and `disliked` are exact — they are existence checks against the
 * two tables that define them.
 *
 * `completed` is an APPROXIMATION, and the difference is worth stating rather
 * than discovering. The in-memory version (isSeriesCompleted, via
 * episodeWatchState) intersects the watch history with the actual list of
 * aired episodes, so a history row for an episode the catalog does not list
 * contributes nothing. The index stores the aired COUNT, not the episodes —
 * that is the whole reason a series row is not several KB — so this counts
 * distinct watched (season, episode) pairs and compares against it.
 *
 * The two answers differ only for a title where someone has watched episodes
 * OUTSIDE the catalog's own episode list while still missing some inside it:
 * their outside viewings can push the count over the line early. That needs a
 * catalog entry whose episode list is incomplete for a show the person is
 * partway through, which is uncommon and, when it happens, shows a badge a
 * little early rather than corrupting anything. The detail page still
 * computes the exact answer from real episodes.
 *
 * A movie has no episodes: it is complete exactly when it has been watched,
 * which is what the in-memory version says too.
 */
const WATCHED_SQL =
  'EXISTS (SELECT 1 FROM watch_history wh WHERE wh.profile_id = @profile AND wh.content_id = catalog_index.id)'
const DISLIKED_SQL =
  'EXISTS (SELECT 1 FROM disliked d WHERE d.profile_id = @profile AND d.content_id = catalog_index.id)'
// `wh.season > 0` keeps the numerator on the same footing as the
// denominator: aired_episodes no longer counts season-0 specials, and a
// watched special must not count toward finishing the numbered episodes —
// or two OVAs plus one of three real episodes would read as complete.
const WATCHED_EPISODES_SQL =
  "(SELECT COUNT(DISTINCT wh.season || ':' || wh.episode) FROM watch_history wh" +
  ' WHERE wh.profile_id = @profile AND wh.content_id = catalog_index.id' +
  ' AND wh.season IS NOT NULL AND wh.episode IS NOT NULL AND wh.season > 0)'
const COMPLETED_SQL =
  `(CASE WHEN catalog_index.kind = 'movie' THEN (${WATCHED_SQL})` +
  ` WHEN catalog_index.aired_episodes IS NULL OR catalog_index.aired_episodes <= 0 THEN 0` +
  ` ELSE (${WATCHED_EPISODES_SQL}) >= catalog_index.aired_episodes END)`

/**
 * Which anime rows are a later season of a merged show, and where: the show
 * its viewings are kept under and the season there (animeSeasons.ts's
 * laterSeasons — the grouping is not something this file knows).
 *
 * WATCHED_SQL and COMPLETED_SQL read the rows under a row's own id, and such
 * a row has none, so asked that way it is never watched and never complete.
 * indexByIds takes this to count its `completedIds` membership where the
 * rows are (rowCompleted). indexQuery and indexSearch take it to leave such
 * a row out (LATER_SEASON_SQL below).
 *
 * The whole mapping rather than a lookup, because the clause runs inside the
 * query and SQL cannot call back to ask about one id.
 */
export type LaterSeasons = ReadonlyMap<string, { id: string; season: number }>

/**
 * Leaves out the later seasons of merged shows: the ids in LaterSeasons,
 * bound as one JSON array parameter, @laterSeasons.
 *
 * Only those ids, not every member a show fronts. A member whose place in
 * its group cannot be shown to be its season on the show's page (a film or
 * an OVA filed among the seasons, a mapping nobody has looked up) opens and
 * saves as itself (animeSeasons.ts's laterSeasonOf), so its row is the only
 * way to reach it and stays.
 *
 * IN against the JSON list, never a join: SQLite builds an IN list into an
 * index of its own once per statement, where a join against the mapping was
 * planned as a scan of it per catalog row (see the measurements PR 189 took
 * for the same mapping).
 *
 * Measured the way PR 189 measured the season-aware filters it replaces, on
 * a generated library of the same size (5,965 anime rows, 290 of them later
 * seasons, 8,793 history rows), the count and page statements together,
 * median of 200, two runs: 2.7 ms more than the same query without it with
 * no filter on (4.2 ms against 1.5), mostly the count testing every row; 1.3
 * to 1.9 ms more with Hide watched, Hide completed or a genre on. The
 * season-aware Hide watched and Hide completed cost 4.7 to 5.9 ms more on the
 * same library, and with the later seasons left out there is nothing for
 * them to read: every row that is left keeps its viewings under its own id.
 */
const LATER_SEASON_SQL = 'catalog_index.id NOT IN (SELECT value FROM json_each(@laterSeasons))'

/** LATER_SEASON_SQL turned round: only those rows. For the search that
 *  finds a later season by its own name and answers with its show. */
const ONLY_LATER_SEASON_SQL = 'catalog_index.id IN (SELECT value FROM json_each(@laterSeasons))'

/**
 * The ORDER BY for one sort key.
 *
 * `rank, id` is appended to every one of them, and it is not decoration.
 * JavaScript's Array.prototype.sort is stable, so the in-memory sort this
 * replaces left equal-valued titles in their original (rank) order; SQLite
 * guarantees no such thing. Without an explicit total order, two titles with
 * the same year could swap between two calls — which for a PAGED reader
 * means seeing one of them twice and the other never.
 *
 * COALESCE mirrors the original's `?? 0` on every nullable term, so an
 * unknown year sorts where "year 0" would rather than wherever SQLite
 * happens to put NULL.
 *
 * 'title-asc' was `a.title.localeCompare(b.title)` and is now `ORDER BY
 * title_sort`, a byte comparison. SQLite has no locale-aware collation
 * without ICU, so the equivalence is bought in titleSortKey instead — see
 * catalogFields.ts, which lowercases AND removes diacritics for exactly this
 * reason. Measured across 200,000 random pairs of the real catalog's 3,860
 * titles, that leaves no disagreement with localeCompare; plain lowercasing
 * left 0.019%. Not a proof of equivalence for every script, but no gap this
 * catalog can demonstrate.
 */
function indexOrderBy(sort: CatalogSortKey | undefined): string {
  switch (sort) {
    case 'title-asc':
      return 'ORDER BY title_sort, rank, id'
    case 'year-desc':
      return 'ORDER BY COALESCE(year, 0) DESC, rank, id'
    case 'rating-desc':
      return 'ORDER BY COALESCE(rating, 0) DESC, rank, id'
    case 'runtime-asc':
      return 'ORDER BY COALESCE(runtime_min, 0) ASC, rank, id'
    case 'runtime-desc':
      return 'ORDER BY COALESCE(runtime_min, 0) DESC, rank, id'
    // 'trending' is the crawl's own merged order, which is what `rank` holds.
    default:
      return 'ORDER BY rank, id'
  }
}

/**
 * Rebuilds a CatalogItem from an index row.
 *
 * `videos` is deliberately empty and `episodeCounts` carries the stored
 * totals — the index holds no per-episode data (migration 2), and
 * seasonEpisodeCounts already prefers `episodeCounts` over deriving from
 * `videos`, so the grid's season/episode labels are unaffected by the
 * absence. The Completed badge is the one thing that genuinely needed the
 * positions, and it is resolved against watch history instead.
 *
 * The stringly-typed fields go back out as strings because CatalogItem is
 * what every existing consumer expects; this is a boundary, not a redesign
 * of the shape.
 */
function indexRowToItem(row: Row, kind: MediaKind, genres: string[]): CatalogItem {
  const seasons = row.total_seasons as number | null
  const episodes = row.total_episodes as number | null
  const simklId = row.simkl_id == null ? undefined : Number(row.simkl_id)
  return {
    id: String(row.id),
    title: String(row.title ?? ''),
    type: kind,
    poster: String(row.poster ?? ''),
    background: String(row.background ?? ''),
    logo: String(row.logo ?? ''),
    year: row.year == null ? '' : String(row.year),
    status: String(row.status ?? ''),
    description: String(row.description ?? ''),
    rating: row.rating == null ? '' : String(row.rating),
    runtime: row.runtime_min == null ? '' : `${row.runtime_min} min`,
    genres,
    videos: [],
    trailers: [],
    ...(Number.isFinite(simklId) && simklId ? { simklId } : {}),
    ...(row.grouped_ids ? { groupedIds: parse<string[]>(String(row.grouped_ids), []) } : {}),
    ...(row.release_date ? { releaseDate: String(row.release_date) } : {}),
    ...(seasons != null && episodes != null
      ? { episodeCounts: { totalSeasons: seasons, totalEpisodes: episodes } }
      : {})
  }
}

export interface PlaybackPositionResult {
  positionSeconds: number
  durationSeconds: number | null
  /** Playback volume in use when the bookmark was written, as the same
   *  0-2 multiplier the player speaks (1 = the source's own level).
   *  Optional because only the single-bookmark read carries it: the
   *  episode grid's list read has no use for a volume and does not ask
   *  for one, and absent is the honest way to say that. */
  volume?: number | null
}

export interface FilmInProgress {
  contentId: string
  positionSeconds: number
  durationSeconds: number | null
  /** When the bookmark last moved: ISO. */
  updatedAt: string
}

export interface EpisodePlaybackPosition extends PlaybackPositionResult {
  season: number | null
  episode: number | null
}

export interface MediaHubDatabase {
  /**
   * Re-scopes every subsequent read and write to `profileId`.
   *
   * Deliberately module state rather than an argument on all ~20 methods
   * below. There is exactly one active profile for the whole app at any
   * moment — the same shape the playback session already has — and threading
   * an id through every call site would be a large diff whose only effect is
   * to let callers get it wrong. Set once at startup and again on a profile
   * switch; nothing else may call it.
   */
  setActiveProfile(profileId: string): void
  /** Which profile every read and write above is currently scoped to.
   *  Exposed so a caller needing to key something else by profile — a stored
   *  ranking, a notification watermark — can ask the connection rather than
   *  importing the profile machinery, which drags Electron in with it. */
  activeProfile(): string
  /** How many times each title has been played by the active profile, keyed by
   *  content id. Titles never played are absent rather than zero. */
  playCounts(): Map<string, number>
  /**
   * Records what the active profile thought of a title, 1-10. A score outside
   * that range — including the 0 the UI sends when somebody clears their
   * rating — removes it instead, because "no opinion" and "the lowest possible
   * opinion" are different things and only one of them should weigh on what
   * gets recommended.
   */
  rate(contentId: string | number, score: number): void
  /** Every score the active profile has given, keyed by content id. */
  ratings(): Map<string, number>
  /**
   * Erases everything one profile owns, in one transaction.
   *
   * Takes the id rather than acting on the active profile: a profile can only
   * be deleted while somebody else is active, so this is never about the
   * current scope.
   */
  deleteProfileData(profileId: string): void
  /** The active profile's own named lists, with their sizes. */
  lists(): CustomList[]
  /** Creates a list and returns it. Names are not unique — two lists called
   *  "Halloween" is somebody's business, not an error to raise at them. */
  createList(name: string): CustomList
  renameList(listId: string, name: string): boolean
  /** Removes the list and everything in it (the foreign key cascades). */
  deleteList(listId: string): boolean
  listItems(listId: string): CustomListItem[]
  /** Adds a title, or updates the metadata already stored for it. */
  addToList(listId: string, item: Partial<CatalogItem> & { id: unknown }): boolean
  removeFromList(listId: string, contentId: string | number): boolean
  /** Which of this profile's lists a title is in — one read for a picker that
   *  has to tick several boxes at once. */
  listsContaining(contentId: string | number): string[]
  /**
   * The active profile's viewing, newest first — one row per play rather than
   * one per title, so a rewatch appears twice.
   *
   * Capped rather than unbounded: this feeds a scrollable view, and a library
   * with years of episodes in it has no business parsing all of them to draw
   * the first screen.
   */
  plays(limit?: number): PlayRecord[]
  /** Removes one play. Returns false when it was already gone — two clicks on
   *  the same row is not an error. */
  deletePlay(playId: number): boolean
  /**
   * What the active profile's viewing adds up to.
   *
   * Computed on demand rather than stored, unlike the recommendation ranking.
   * The two look similar and are not: that one runs on the LAUNCH path
   * against a two-thousand-title catalog crawl, this one runs when somebody
   * opens a tab, against rows already on disk. Storing it would buy
   * milliseconds and cost a staleness problem.
   */
  viewingStats(): ViewingStats
  /** Writes every profile's library to one JSON file — see backup.ts for what
   *  a backup does and does not carry. NOT scoped to the active profile:
   *  a backup is of the install, not of whoever happens to be watching. */
  exportBackup(
    filePath: string,
    options: { appVersion: string; profiles: Record<string, unknown>[]; activeProfileId: string }
  ): void
  /** Replaces every backed-up table with the file's contents, or changes
   *  nothing. Also not profile-scoped, for the same reason. Takes the path,
   *  or the file readBackup already read from it: backup:import (appIpc.ts)
   *  passes the one it read before its safety backup, whose rotation can
   *  delete the very file being restored when it is an automatic one. */
  importBackup(source: string | BackupFile): RestoreSummary
  track(item: Partial<CatalogItem> & { id: unknown }, now?: Date): TrackedItem
  untrack(id: string | number): boolean
  /** The active profile's tracked row for `id` as stored, every column,
   *  or null. Read just before an untrack so the row can be put back. */
  trackedRow(id: string | number): TrackedRow | null
  /** Writes `row` back exactly as trackedRow read it, its tracked_at,
   *  baseline and metadata included, into the active profile. Does nothing
   *  when the title is tracked again already; whether it wrote. */
  restoreTracked(row: TrackedRow): boolean
  isTracked(id: string | number): boolean
  tracked(): TrackedItem[]
  markWatched(
    item: Partial<CatalogItem> & { id: unknown },
    playback?: { season?: number; episode?: number }
  ): TrackedItem
  unmarkWatched(id: string | number, season?: number, episode?: number): boolean
  /**
   * Clears every watch_history row of one title — and, as unmarkWatched
   * does per episode, its plays — for the whole-title "not watched" (see
   * tracking.ts's set-title-status handler). Returns what was cleared,
   * dates included, so the services can be told exactly which episodes
   * (never "the show") and an undo can put the rows back as they were
   * through importWatched.
   */
  unmarkTitle(
    id: string | number
  ): { season: number | null; episode: number | null; watchedAt: string }[]
  /**
   * Takes back exactly these rows of one title, in one transaction — the
   * undo of a whole-show mark, which would otherwise be one fsync per
   * episode. A row with `watchedAt` gives back only the viewing recorded at
   * that instant: one recorded since — a genuine rewatch — stands, and the
   * episode stays watched, dated to it. Without one, the episode and every
   * play of it go. Returns the rows no longer watched at all, which is
   * exactly what the services are to be told.
   */
  unmarkEpisodes(
    id: string | number,
    refs: readonly { season: number | null; episode: number | null; watchedAt?: string }[]
  ): { season: number | null; episode: number | null }[]
  /**
   * Every viewing this title has here — the plays, which keep one row per
   * viewing, plus any history row without one — newest first. Cheap, for
   * the one title a status change is about, and exactly what an undo of a
   * clear has to put back: a history row alone would lose every earlier
   * viewing of a rewatched episode.
   */
  watchedEpisodesOf(
    id: string | number
  ): { season: number | null; episode: number | null; watchedAt: string }[]
  /**
   * Writes viewings brought in from another service, keeping their real
   * dates, in one transaction, without overwriting anything already here.
   *
   * Not markWatched in a loop, for three separate reasons:
   *
   *  - markWatched stamps NOW. A Trakt history is years deep, and dating it
   *    today would put all of it at the top of recently-watched and teach
   *    the cadence profile that this person watches everything at whatever
   *    hour they pressed Import.
   *  - markWatched runs one durable() transaction per row, and durable()
   *    toggles `synchronous` around an fsync. A few thousand rows is a few
   *    thousand fsyncs. This is one.
   *  - markWatched's plays insert is a bare append, so running an import
   *    twice would double every play and report the whole library as
   *    rewatched. These skip a viewing already recorded at the same instant,
   *    which makes the import repeatable.
   *
   * Existing rows are never modified. An import FILLS GAPS: if this profile
   * already has an episode marked, the local date is the one somebody here
   * actually saw happen, and the remote copy does not get to move it.
   *
   * Returns how many viewings were genuinely new.
   */
  importWatched(rows: ImportedPlay[]): number
  /**
   * One kind of a catch-up (simklCatchUp.ts), written whole or not at all:
   * the viewings taken from a service, exactly as importWatched takes them,
   * the shows it starts following, and the films it takes off the plan.
   *
   * One transaction because the three are decided together and cannot be
   * decided again apart. A follow and an un-plan are only offered for a
   * viewing that is NEW here — so viewings that landed without them would
   * never get them: the next pass finds every one already recorded and
   * offers nothing.
   *
   * Returns the new viewings, and which of `unplan` were on the list.
   */
  applyCatchUp(input: {
    plays: ImportedPlay[]
    follow: Array<Partial<CatalogItem> & { id: unknown }>
    unplan: string[]
  }): { plays: number; unplanned: string[] }
  /**
   * Writes ratings from another service, skipping every title already rated
   * here. Same gap-filling rule as importWatched, and for the stronger
   * version of the same reason: a score is somebody's opinion, and the one
   * they last gave in this app is the current one.
   */
  importRatings(rows: { id: string; score: number }[]): number
  /**
   * Moves watch history, plays and ratings from a merged anime's later
   * season onto the show it belongs to, for EVERY profile on the install.
   *
   * Every row lands on the season named, whatever season it carried. The
   * rows of one later season are that one season of the show, and the
   * season on them is only what labelled the entry when they were written:
   * a 1 from the old sync, Kitsu's own label (often already 2 or 3) from
   * the season's own page. The episode number is the entry's own either way.
   * A special (season 0) is not one of the season's episodes and stays.
   *
   * One exception, per profile: an id whose rows hold the SAME episode
   * number under more than one season, specials aside. Those are not one
   * entry's episodes. The id once fronted the whole show, before the
   * grouping changed which member does, and its seasons were the group's in
   * an order nothing records any more. Only its season 1 — the id's own
   * entry — can be placed; the rest stay where they are rather than be
   * guessed onto one season, where they would collide and be dropped.
   *
   * Deliberately not profile-scoped, unlike almost everything above: this
   * repairs rows written under an id nothing reads any more (see
   * animeSyncRepair.ts), and those rows belong to whoever happened to be
   * active when the old sync wrote them — a repair that only fixed the
   * profile that happens to be active at launch would leave every other
   * profile's library broken with no way to ask for it again.
   *
   * Rows are moved, never duplicated, and a move that would collide with a
   * row already at the destination is dropped rather than overwriting it:
   * the destination row is the one the app has been reading all along, and
   * its date is the viewing somebody can actually see. Returns how many
   * rows were genuinely relocated.
   */
  remapContentIds(mappings: ContentIdRemap[]): number
  /**
   * The grouping the anime rows here are filed under, as last recorded by
   * moveAnimeHistory — or null when none has been, which is every install
   * until its first grouping pass after the table was added. See
   * animeRegroup.ts.
   */
  animeGroupLedger(): AnimeGroupRecord[] | null
  /**
   * Moves anime watch history, plays and resume points to new coordinates,
   * and ratings to new ids, in one transaction — and, when `ledger` is
   * given, records it as the grouping the rows are now filed under in that
   * same transaction.
   *
   * Every move is lifted out before any is put down. A regroup swaps
   * seasons (2 becomes 3 while 3 becomes 2) and passes rows along a chain,
   * and moved one at a time the first would land on rows the second has not
   * yet taken away, and lose to them.
   *
   * What is put down never overwrites. A history row or a resume point
   * already at the destination, and not itself moving, is the one the app
   * has been reading; the arriving copy of the same episode is dropped. A
   * play is dropped only when the same viewing is already there, to the
   * instant (importWatched's rule).
   *
   * Across every profile unless a move names one, for remapContentIds's
   * reason: where a member sits in its show is true for everybody. The
   * planned rows are not touched: a later season stays on the plan under
   * its own id, which names its entry at the service (WATCHLIST-SYNC.md).
   *
   * Returns how many rows of each kind landed.
   */
  moveAnimeHistory(
    plan: { moves: AnimeHistoryMove[]; ratings?: { fromId: string; toId: string }[] },
    ledger?: AnimeGroupRecord[]
  ): AnimeRowsMoved
  /**
   * The rows held under an id that once fronted a whole show, by profile
   * and season: only the profiles where some episode number is there under
   * two seasons (specials aside), which is what tells a whole show's rows
   * from one entry's.
   */
  wholeShowRowsUnder(id: string): { profileId: string; seasons: HeldSeason[] }[]
  /** Every Kitsu id any profile has history or plays under. */
  animeHistoryIds(): string[]
  /** Every Kitsu id any profile has history, plays, a rating or a resume
   *  point under: all the rows an anime regroup moves. */
  animeRowIds(): string[]
  /**
   * Folds every row keyed by `fromId` into `toId` — watch history, plays,
   * rating and plan, across every profile — keeping each row's type, season
   * and date. A destination row already there wins and the source copy
   * is dropped, so merging a duplicate never doubles a viewing — but a
   * source row that is the later viewing hands its date to the survivor,
   * since that rewatch is the one somebody here saw happen most recently. Built for history written under a
   * `simkl:<n>` id that later turns out to be an IMDb-keyed title this
   * app already tracks (see imdbForSimklKeyedId); unlike remapContentIds
   * it does not retype rows as anime or shift seasons. Returns how many
   * history rows were keyed by `fromId` — moved or dropped as duplicates —
   * so a caller can tell "nothing to fold" from "folded into a row that
   * was already there".
   */
  mergeContentId(fromId: string, toId: string): number
  history(): HistoryEntry[]
  dislike(item: Partial<CatalogItem> & { id: unknown }, now?: Date): TrackedItem
  undislike(id: string | number): boolean
  isDisliked(id: string | number): boolean
  disliked(): TrackedItem[]
  preferredGenres(limit?: number): string[]
  /** Upserts a resume bookmark for one movie/episode, or clears it —
   *  see the implementation's own comment for exactly which. */
  savePlaybackPosition(
    contentId: string | number,
    playback: { season?: number; episode?: number } | undefined,
    positionSeconds: number,
    durationSeconds?: number,
    volume?: number
  ): void
  getPlaybackPosition(
    contentId: string | number,
    playback?: { season?: number; episode?: number }
  ): PlaybackPositionResult | null
  /** Every stored bookmark for one title at once — see
   *  EpisodePlaybackPosition (shared/media-hub/types.ts) for why the
   *  episode grid needs the whole set rather than one lookup per row. */
  listPlaybackPositions(contentId: string | number): EpisodePlaybackPosition[]
  /** Content ids whose resume bookmark has not moved since `before` (an ISO
   *  timestamp). A bookmark only exists between 20 seconds in and 90% through
   *  — savePlaybackPosition clears it either side of that — so a row this old
   *  is something started and left, not something in progress. */
  abandonedContentIds(before: string): string[]
  /** Every film somebody has started and not finished: a whole-title
   *  bookmark (no season, no episode) with no watched mark written since it
   *  last moved. Newest first. The bookmark rules (20 seconds in to 90%
   *  through, see savePlaybackPosition) are what make it "in progress".
   *  Rows for a show played without an episode come back too; the caller
   *  keeps the ones the catalog says are films. */
  filmsInProgress(): FilmInProgress[]
  /** Remove from Continue Watching: keeps `id` out of the row until an
   *  episode of it is watched after `now`. */
  dismissContinue(id: string, now?: Date): void
  /** content id -> when it was last taken out of Continue Watching. */
  continueDismissals(): Map<string, string>
  /** `durable: true` for the few rows in here that are a record of
   *  something a person decided rather than something refetched — see the
   *  `durable` helper in createDatabase. catalog_cache is a general
   *  key-value store, not only a cache, so "it is in catalog_cache" does
   *  NOT imply "losing it costs a refetch". */
  putCache<T>(key: string, payload: T, ttlMs: number, opts?: { durable?: boolean }): void
  /** Many cache rows in ONE transaction — for warms that would otherwise
   *  loop putCache's per-row implicit commits on the main thread. */
  putCacheBatch<T>(rows: Array<{ key: string; payload: T }>, ttlMs: number): void
  getCache<T>(key: string, opts?: { allowExpired?: boolean }): T | null
  /** Removes a cache row outright. Distinct from letting a row expire,
   *  which the `allowExpired: true` readers can still serve back as a
   *  stale fallback — this is for a payload that has become WRONG rather
   *  than merely old, and must not be served again. */
  deleteCache(key: string): void
  /** The live rows whose key starts with `prefix`, counted; and every row
   *  so keyed removed, expired or not, with the number removed. For a
   *  family of marks the person takes back as a whole — the wrong-copy
   *  rejections (torbox.ts), which the Caching section forgets at once. */
  countCacheByPrefix(prefix: string): number
  deleteCacheByPrefix(prefix: string): number
  /**
   * Reclaims cache rows nothing has refreshed for a month past their expiry,
   * and reports how many went. See the implementation for why the grace
   * window is that long. Not run when the database opens: catalog_cache has
   * no index on expires_at, and the column sits after payload_json, so the
   * scan walks every large blob's overflow pages. createDatabase runs before
   * the window exists, so that scan was on time to first paint; the
   * background job registry runs this instead (see backgroundJobs.ts's
   * catalog-cache-prune job).
   */
  pruneExpiredCache(now?: number): number
  /**
   * Records what a crawl saw into the accumulating title index.
   *
   * ACCUMULATES — it never deletes, and `first_seen` is never overwritten.
   * That is the whole point of the table (see migration 2): the catalog it
   * replaces was a single blob rewritten wholesale every six hours, so a
   * title that fell out of Cinemeta's top window fell out of the library
   * with it. Here, a crawl that no longer mentions a title simply leaves its
   * row alone.
   *
   * `rank` is the item's position in `items`, offset by `rankBase` — callers
   * pass the merged, deduped order (Simkl trending first, then Cinemeta's
   * depth), which is the ordering the browse grid's default "trending" sort
   * reproduces. Rows the crawl did NOT see keep whatever rank they had
   * rather than being pushed to the end.
   *
   * One transaction for the whole batch: at full crawl depth this is
   * thousands of rows, and a statement-at-a-time loop outside a transaction
   * is one fsync per row.
   */
  /**
   * Refreshes one index row's TITLE and episode counts from a fully
   * resolved item — the name the grid shows and the denominator behind the
   * Completed badge — without touching the rank, source or artwork a crawl
   * assigned. indexUpsert cannot be used for this: it writes rank and source
   * unconditionally, so a detail-page resolve would demote every title it
   * touched to rank 0. Also how deep-scanned and household-synced rows,
   * which are add-only, pick up an anime's English name once it is opened,
   * and how a row written with no artwork (a watchlist pull's) gets the
   * poster, background and logo it lacks: blanks only, never replacing art
   * the row already has. A no-op for a title the index does not hold;
   * empties and nulls never erase.
   */
  indexRefreshFromMetadata(kind: MediaKind, item: CatalogItem, now?: number): void
  /**
   * Refreshes only the aired count of one index row — the one figure in
   * indexRefreshFromMetadata that moves by itself as time passes: a dated
   * episode crosses its air time between two reads of the same cached
   * entry, and nothing about the entry changed but the answer. Written only
   * when the stored count differs (an UPDATE that matches no row touches
   * nothing), so the metadata cache-hit path can call it on every read —
   * the calendar's and the trackers' sweeps included — without paying a
   * write per title. A null count (no episode data) never erases.
   */
  indexRefreshAiredCount(kind: MediaKind, item: CatalogItem, now?: number): void
  indexUpsert(
    kind: MediaKind,
    items: readonly CatalogItem[],
    opts?: {
      source?: string
      rankBase?: number
      /** Explicit per-item ranks (aligned with `items`), for callers whose
       *  rows carry an absolute catalog position of their own — the LAN
       *  title sync, whose daemon ranks are the same scale as the crawl's.
       *  When present it wins over rankBase+offset for that item. */
      ranks?: readonly number[]
      now?: number
    }
    /** True when the batch COMMITTED. False means the transaction rolled
     *  back (disk full, I/O error) and nothing was written — callers that
     *  advance a bookmark past these rows must not. */
  ): boolean
  /** How many titles of one kind the index holds. This is the real library
   *  size — the number the category hero should be quoting. */
  indexCount(kind: MediaKind): number
  /** Titles of one kind in `rank` order. `videos` comes back empty and
   *  `episodeCounts` carries the stored totals — the index holds no
   *  per-episode data at all (see migration 2). */
  indexList(kind: MediaKind, limit: number, offset?: number): CatalogItem[]
  /** One filtered, sorted, paged slice of the library, plus how many titles
   *  match the filters in total. See indexWhere/indexOrderBy for how each
   *  clause maps onto the in-memory filter it reproduces. `laterSeasons`
   *  is for an anime query: those rows are left out (see LaterSeasons). */
  indexQuery(query: CatalogQuery, laterSeasons?: LaterSeasons): CatalogQueryResult
  /** Titles of one kind whose name contains every word of `query`, best
   *  match first — the local half of catalog:search. This is what makes a
   *  title the crawl has already seen findable with no request at all,
   *  and findable offline. Empty for a query with no words in it.
   *  `laterSeasons` leaves those anime rows out, as indexQuery does;
   *  `onlyLaterSeasons` asks for those rows and no others, which is how a
   *  search finds a later season's own name with no provider to ask
   *  (catalog.ts folds them into their shows). */
  indexSearch(
    kind: MediaKind,
    query: string,
    limit?: number,
    laterSeasons?: LaterSeasons,
    onlyLaterSeasons?: boolean
  ): CatalogItem[]
  /** The genre/year/status values that actually occur for one kind — the
   *  filter bar's dropdown contents, over the whole library rather than
   *  over whatever slice happens to be loaded. */
  indexFacets(kind: MediaKind): CatalogFacets
  /** Rows for exactly these ids, all kinds. A `tt` id can exist as BOTH
   *  a movie and a series row (the two Cinemeta catalogs overlap), so a
   *  caller matching a mixed collection gets every kind-row and dedupes
   *  by its own rules. Exists for stage 4: id-matching surfaces (My
   *  Stuff, the Planned row) read the index instead of scanning a
   *  loaded array, so a tracked title stays visible however small the
   *  candidate pool becomes and however deep the index grows. */
  indexByIds(
    ids: readonly string[],
    laterSeasons?: LaterSeasons
  ): {
    items: CatalogItem[]
    completedIds: string[]
    completedByKind: Partial<Record<MediaKind, string[]>>
  }
  /** Which of these ids the index already holds for one kind — the
   *  deep-scan skip set. A cheap id-only projection rather than
   *  indexByIds because the caller wants membership, not rows. */
  /** Null when membership could not be established (the lookup itself
   *  failed) — DISTINCT from an empty set. The deep scan advances a
   *  durable bookmark on this answer: claiming everything exists would
   *  make it add nothing AND move on, permanently skipping the chunk. */
  indexExistingIds(kind: MediaKind, ids: readonly string[]): Set<string> | null
  /** Whether this kind has a row under this exact id, by primary key alone:
   *  no grouped-sibling pass, so it costs one indexed lookup. Null when the
   *  lookup failed. For callers on a hot path (indexTitleIfMissing runs on
   *  every open and every watched mark) that only need indexExistingIds'
   *  grouped pass when there is no direct row. */
  indexHasRow(kind: MediaKind, id: string): boolean | null
  /** The highest rank any row of this kind holds — the floor above which
   *  deep-scanned rows must land to stay UNDER the curated ordering. */
  indexMaxRank(kind: MediaKind): number
  /** Every id some profile has tracked, watched, rated or marked Not for
   *  me that has no catalog_index row under that id, with the kind and
   *  title its own rows carry (null for an id known only by its rating).
   *  Across all profiles, unlike every other read here: it feeds the
   *  one-time index backfill (indexBackfill.ts), which is once per
   *  database. Null when the read failed. */
  indexBackfillCandidates(): Array<{ id: string; type: string | null; title: string | null }> | null
  trackedUpdates(details: CatalogItem[], now?: Date): TrackedUpdate[]
  close(): void
  filename: string
}

interface PreparedQueries {
  importWatched: StatementSync
  importPlay: StatementSync
  importRating: StatementSync
  remapWatched: StatementSync
  dropPlacedWatched: StatementSync
  remapProfiles: StatementSync
  remapSplitProfiles: StatementSync
  dropRemappedWatched: StatementSync
  mergeWatched: StatementSync
  mergePlays: StatementSync
  bumpMergedWatchedAt: StatementSync
  countKeyedWatched: StatementSync
  mergeTracked: StatementSync
  dropRemappedTracked: StatementSync
  remapPlays: StatementSync
  dropPlacedPlays: StatementSync
  dropRemappedPlays: StatementSync
  remapRating: StatementSync
  dropRemappedRating: StatementSync
  regroupProfiles: StatementSync
  liftHistory: StatementSync
  dropLiftedHistory: StatementSync
  liftPlays: StatementSync
  dropLiftedPlays: StatementSync
  liftPositions: StatementSync
  dropLiftedPositions: StatementSync
  landHistory: StatementSync
  landPlays: StatementSync
  landPositions: StatementSync
  heldSeasons: StatementSync
  animeHistoryIds: StatementSync
  animeRowIds: StatementSync
  animeGroupLedger: StatementSync
  recordAnimeGroupLedger: StatementSync
  track: StatementSync
  lists: StatementSync
  createList: StatementSync
  renameList: StatementSync
  deleteList: StatementSync
  nextListOrder: StatementSync
  listItems: StatementSync
  addListItem: StatementSync
  removeListItem: StatementSync
  listOwned: StatementSync
  listMembership: StatementSync
  statsRows: StatementSync
  plays: StatementSync
  deletePlay: StatementSync
  rate: StatementSync
  clearRating: StatementSync
  ratings: StatementSync
  recordPlay: StatementSync
  deletePlays: StatementSync
  deletePlayAt: StatementSync
  latestPlayAt: StatementSync
  restampWatched: StatementSync
  playCounts: StatementSync
  untrack: StatementSync
  trackedRow: StatementSync
  restoreTracked: StatementSync
  isTracked: StatementSync
  tracked: StatementSync
  trackedRows: StatementSync
  watched: StatementSync
  unwatch: StatementSync
  titleHistory: StatementSync
  unwatchTitle: StatementSync
  deleteTitlePlays: StatementSync
  titlePlays: StatementSync
  history: StatementSync
  dislike: StatementSync
  undislike: StatementSync
  isDisliked: StatementSync
  disliked: StatementSync
  putCache: StatementSync
  getCache: StatementSync
  deleteCache: StatementSync
  countCacheByPrefix: StatementSync
  deleteCacheByPrefix: StatementSync
  indexPut: StatementSync
  indexClearGenres: StatementSync
  indexPutGenre: StatementSync
  indexCount: StatementSync
  seasonWatchedCount: StatementSync
  indexList: StatementSync
  facetGenres: StatementSync
  facetYears: StatementSync
  facetStatuses: StatementSync
  lastEpisode: StatementSync
  savePosition: StatementSync
  clearPosition: StatementSync
  getPosition: StatementSync
  abandoned: StatementSync
  listPositions: StatementSync
  filmsInProgress: StatementSync
  dismissContinue: StatementSync
  continueDismissals: StatementSync
}

/**
 * Opens (and migrates) the media-hub database.
 *
 * `defaultProfileId` is the profile this connection starts scoped to, and the
 * one every pre-existing row is attributed to when the profile-scoping
 * migration runs — see migrations.ts. Passed in rather than read from settings
 * here so this module stays free of the settings/profile machinery, and so a
 * test can open a database without either.
 */
/** A LIKE pattern matching keys that start with `prefix` literally: the
 *  pattern characters a key may hold are escaped (the statements declare
 *  a backslash ESCAPE), so a `_` in a prefix matches only itself. */
function likePrefix(prefix: string): string {
  return prefix.replace(/[\\%_]/g, (c) => `\\${c}`) + '%'
}

export function createDatabase(filename: string, defaultProfileId: string): MediaHubDatabase {
  const sql = new DatabaseSync(filename)
  sql.exec('PRAGMA journal_mode = WAL')
  // The single biggest source of "the whole app freezes for a moment":
  // every statement here runs SYNCHRONOUSLY on the Electron main process,
  // and SQLite's default `synchronous = FULL` makes each implicit
  // transaction fsync the WAL before returning. Measured against a real
  // 19MB user database on this project's own hardware: 2.02 ms per
  // catalog_cache write at FULL vs 0.045 ms at NORMAL — a 45x difference,
  // every millisecond of it main-thread time the renderer cannot get an
  // IPC reply during. That matters because the write-heavy paths here are
  // not occasional: the anime franchise-grouping pass alone caches one
  // row per crawled title — ANIME_CATALOG_DEPTH titles, 2000 of them, plus
  // a second relationship pass over every one without a TVDB mapping — so
  // at FULL that single job is minutes of wall clock carrying seconds of
  // pure blocking fsync, in bursts, while the person is using the app.
  //
  // Running it at `maintenance` (see catalog.ts's startAnimeGrouping and
  // taskScheduler.ts) fixes when those writes are issued, not what each
  // one costs once issued: the tier defers the fetches, and then every
  // response that lands still stops the main thread for an fsync. The
  // scheduler and this pragma solve different halves of the same stall.
  //
  // NORMAL is the standard pairing for WAL: it still cannot corrupt the
  // database, it only gives up durability of the most recent commits if
  // the machine loses power before the WAL is synced.
  //
  // That trade is right for the caches and wrong for some of the rest, so
  // it is not applied uniformly — see `durable` below. NORMAL is the
  // default because the volume lives in catalog_cache, every row of which
  // is refetchable; the handful of writes that are somebody's actual
  // library, and would simply be gone, opt back into FULL individually.
  sql.exec('PRAGMA synchronous = NORMAL')
  sql.exec('PRAGMA foreign_keys = ON')

  /**
   * Runs one write with FULL durability, then restores the connection
   * default.
   *
   * For state that exists only here. A tracked title, a dislike and a
   * resume bookmark are all written straight to disk with no push and no
   * replay queue behind them (trackingToggle and trackingSavePosition in
   * tracking.ts are local-only by design), so a commit lost to a power
   * cut is a My List entry or a resume point the person simply does not
   * get back — unlike a lost cache row, which the next fetch rebuilds.
   * markWatched is included because the local row is the source of truth
   * even where a Simkl push also happens; the reconcile pending queue
   * covers review-panel decisions, not ordinary writes.
   *
   * Affordable precisely because these are rare — one per deliberate
   * action, at the ~2ms an fsync costs — where the cache writes this
   * pragma change exists for arrive in bursts of thousands. `finally`
   * rather than a trailing exec: every caller below reports failures by
   * throwing, and leaving the connection pinned at FULL after one of
   * those would silently undo the change for the rest of the session.
   */
  function durable<T>(write: () => T): T {
    sql.exec('PRAGMA synchronous = FULL')
    try {
      return write()
    } finally {
      sql.exec('PRAGMA synchronous = NORMAL')
    }
  }

  migrate(sql, defaultProfileId)
  let currentProfileId = defaultProfileId

  // Where moveAnimeHistory holds rows between taking them from one place
  // and putting them down in another. Temporary tables: this connection's
  // own, and gone with it. Made here rather than on first use because a
  // statement cannot be prepared against a table that does not exist yet.
  sql.exec(`
    CREATE TEMP TABLE regroup_history AS SELECT * FROM watch_history WHERE 0;
    CREATE TEMP TABLE regroup_plays AS SELECT * FROM plays WHERE 0;
    CREATE TEMP TABLE regroup_positions AS SELECT * FROM playback_positions WHERE 0;
  `)
  const CLEAR_REGROUP_STAGING = `
    DELETE FROM temp.regroup_history;
    DELETE FROM temp.regroup_plays;
    DELETE FROM temp.regroup_positions;`
  // Which rows one move takes. The same test for history, plays and resume
  // points, which share these columns. A row with no episode is not an
  // episode of anything and never moves. `@onto` is the move that puts
  // everything an id holds on one season (see AnimeHistoryMove): never the
  // specials, only season 1 where the id's rows are a whole show's, and not
  // the rows already at the season it lands on.
  const LIFTED = `content_id=@from AND profile_id=@profile
          AND season IS NOT NULL AND episode IS NOT NULL
          AND (@fromSeason IS NULL OR season=@fromSeason)
          AND (@onto=0 OR (season>=1 AND (@onlyFirst=0 OR season=1)
                           AND NOT (@from=@to AND season=@toSeason)))`

  // Every statement scoped to one profile. `profile_id` is bound at call time
  // from `currentProfileId` rather than baked in, so switching profiles is a
  // variable assignment and not a re-prepare of the whole set.
  const q: PreparedQueries = {
    track: sql.prepare(
      `INSERT INTO tracked(profile_id,content_id,type,title,poster,metadata_json,tracked_at,baseline_season,baseline_episode)
       VALUES(@profile,@id,@type,@title,@poster,@json,@now,@baselineSeason,@baselineEpisode)
       ON CONFLICT(profile_id,content_id) DO UPDATE SET type=excluded.type,title=excluded.title,poster=excluded.poster,metadata_json=excluded.metadata_json`
    ),
    untrack: sql.prepare('DELETE FROM tracked WHERE profile_id=? AND content_id=?'),
    trackedRow: sql.prepare(
      'SELECT content_id,type,title,poster,metadata_json,tracked_at,baseline_season,baseline_episode FROM tracked WHERE profile_id=? AND content_id=?'
    ),
    restoreTracked: sql.prepare(
      `INSERT INTO tracked(profile_id,content_id,type,title,poster,metadata_json,tracked_at,baseline_season,baseline_episode)
       VALUES(@profile,@id,@type,@title,@poster,@json,@trackedAt,@baselineSeason,@baselineEpisode)
       ON CONFLICT(profile_id,content_id) DO NOTHING`
    ),
    isTracked: sql.prepare('SELECT 1 FROM tracked WHERE profile_id=? AND content_id=?'),
    tracked: sql.prepare(
      'SELECT metadata_json FROM tracked WHERE profile_id=? ORDER BY tracked_at DESC'
    ),
    trackedRows: sql.prepare(
      'SELECT content_id,metadata_json,baseline_season,baseline_episode FROM tracked WHERE profile_id=? ORDER BY tracked_at DESC'
    ),
    watched: sql.prepare(
      `INSERT INTO watch_history(profile_id,watch_key,content_id,type,title,season,episode,watched_at,metadata_json)
       VALUES(@profile,@key,@id,@type,@title,@season,@episode,@now,@json)
       ON CONFLICT(profile_id,watch_key) DO UPDATE SET watched_at=excluded.watched_at,metadata_json=excluded.metadata_json`
    ),
    unwatch: sql.prepare('DELETE FROM watch_history WHERE profile_id=? AND watch_key=?'),
    // The whole-title pair — read what is there, then clear it, both on
    // idx_history_content (profile_id, content_id, watched_at).
    titleHistory: sql.prepare(
      'SELECT season,episode,watched_at FROM watch_history WHERE profile_id=? AND content_id=?'
    ),
    unwatchTitle: sql.prepare('DELETE FROM watch_history WHERE profile_id=? AND content_id=?'),
    deleteTitlePlays: sql.prepare('DELETE FROM plays WHERE profile_id=? AND content_id=?'),
    titlePlays: sql.prepare(
      'SELECT season,episode,watched_at FROM plays WHERE profile_id=? AND content_id=?'
    ),
    history: sql.prepare(
      'SELECT metadata_json,season,episode,watched_at FROM watch_history WHERE profile_id=? ORDER BY watched_at DESC'
    ),
    // The append-only companion to `watched` above: that row answers "has this
    // been seen", this one records that it happened. A rewatch updates the
    // first and adds to the second.
    recordPlay: sql.prepare(
      `INSERT INTO plays(profile_id,content_id,type,title,season,episode,watched_at,metadata_json)
       VALUES(@profile,@id,@type,@title,@season,@episode,@now,@json)`
    ),
    // Paired with `unwatch`, which is somebody saying they have not seen this
    // after all. Leaving the plays behind would make the history view contradict
    // the badge that was just cleared.
    deletePlays: sql.prepare(
      `DELETE FROM plays WHERE profile_id=@profile AND content_id=@id
       AND season IS @season AND episode IS @episode`
    ),
    // The undo of a mark takes back the viewing the mark recorded — matched
    // on its instant, as importPlay matches — and nothing recorded since.
    // What is left dates the row (see unmarkEpisodes).
    deletePlayAt: sql.prepare(
      `DELETE FROM plays WHERE profile_id=@profile AND content_id=@id
       AND season IS @season AND episode IS @episode AND watched_at=@at`
    ),
    latestPlayAt: sql.prepare(
      `SELECT MAX(watched_at) AS at FROM plays WHERE profile_id=@profile AND content_id=@id
       AND season IS @season AND episode IS @episode`
    ),
    restampWatched: sql.prepare(
      'UPDATE watch_history SET watched_at=@at WHERE profile_id=@profile AND watch_key=@key'
    ),
    playCounts: sql.prepare(
      'SELECT content_id,COUNT(*) AS plays FROM plays WHERE profile_id=? GROUP BY content_id'
    ),
    plays: sql.prepare(
      `SELECT play_id,content_id,type,title,season,episode,watched_at,metadata_json
       FROM plays WHERE profile_id=? ORDER BY watched_at DESC, play_id DESC LIMIT ?`
    ),
    deletePlay: sql.prepare('DELETE FROM plays WHERE profile_id=? AND play_id=?'),
    // The import pair — see importWatched. Both are deliberately
    // non-destructive: DO NOTHING rather than the DO UPDATE `watched` uses,
    // and a NOT EXISTS guard where recordPlay appends unconditionally.
    importWatched: sql.prepare(
      `INSERT INTO watch_history(profile_id,watch_key,content_id,type,title,season,episode,watched_at,metadata_json)
       VALUES(@profile,@key,@id,@type,@title,@season,@episode,@now,@json)
       ON CONFLICT(profile_id,watch_key) DO NOTHING`
    ),
    // Matched on the instant as well as the episode, because that is what
    // makes one viewing the SAME viewing. A genuine rewatch has its own
    // timestamp and is still recorded; re-running the import is not.
    importPlay: sql.prepare(
      `INSERT INTO plays(profile_id,content_id,type,title,season,episode,watched_at,metadata_json)
       SELECT @profile,@id,@type,@title,@season,@episode,@now,@json
       WHERE NOT EXISTS (
         SELECT 1 FROM plays WHERE profile_id=@profile AND content_id=@id
           AND season IS @season AND episode IS @episode AND watched_at=@now
       )`
    ),
    // The repair set — see remapContentIds. Each pair is "copy the rows to
    // the show, letting the primary key drop anything already there", then
    // a delete of exactly the rows that were offered. Run once per profile
    // holding rows under the old id: the rows being repaired can belong to
    // any of them, and whether an id's rows are one entry's or a whole
    // show's (@onlyFirst) is a fact about each profile's own rows.
    //
    // Never a special (season 0). It is not an episode of the season the
    // rows land on: relabelled, it would read as that season's episode of
    // the same number, or take the real one's place and be the copy kept.
    // It stays under the old id, as a special does in the regroup's moves
    // onto one season (LIFTED).
    //
    // Three things have to change together, and missing any one leaves a
    // row that is moved in name only:
    //
    //  - watch_key embeds the id AND the season, so it is rebuilt, not
    //    carried over. The season is cast to INTEGER first: @season binds
    //    as a float, so a bare CAST(... AS TEXT) yields '2.0' and the key
    //    stops matching the `${id}:${season}:${episode}` form markWatched
    //    writes and unmarkWatched looks up.
    //  - metadata_json carries its own copy of the id, and history() reads
    //    THAT rather than content_id — leave it and every row comes back
    //    still claiming to be the sibling it no longer is.
    //  - type moves to 'anime' in both places, since a row arriving from
    //    an IMDb-keyed Trakt import was written as 'series'.
    remapWatched: sql.prepare(
      `INSERT INTO watch_history(profile_id,watch_key,content_id,type,title,season,episode,watched_at,metadata_json)
       SELECT profile_id,
              @to || ':' || CAST(CAST(@season AS INTEGER) AS TEXT) || ':' || CAST(episode AS TEXT),
              @to,'anime',title,CAST(@season AS INTEGER),episode,watched_at,
              json_set(metadata_json,'$.id',@to,'$.type','anime')
         FROM watch_history
        WHERE content_id=@from AND profile_id=@profile
          AND season>=1 AND episode IS NOT NULL
          AND (@onlyFirst=0 OR season=1)
       ON CONFLICT(profile_id,watch_key) DO NOTHING`
    ),
    dropPlacedWatched: sql.prepare(
      `DELETE FROM watch_history
        WHERE content_id=@from AND profile_id=@profile
          AND season>=1 AND episode IS NOT NULL
          AND (@onlyFirst=0 OR season=1)`
    ),
    // Every profile with rows under the old id, in either table.
    remapProfiles: sql.prepare(
      `SELECT profile_id FROM watch_history WHERE content_id=@from
       UNION SELECT profile_id FROM plays WHERE content_id=@from`
    ),
    // The profiles whose rows under it are a whole show's, not one entry's:
    // some episode number is there under two different seasons. Seasons
    // proper only: a special numbered like one of the entry's episodes is
    // not a second season, and counted as one it made a later season's own
    // rows look like a whole show's, so none of them were ever moved.
    remapSplitProfiles: sql.prepare(
      `SELECT DISTINCT a.profile_id FROM watch_history a
         JOIN watch_history b
           ON b.profile_id=a.profile_id AND b.content_id=a.content_id
          AND b.episode=a.episode AND b.season<>a.season
        WHERE a.content_id=@from AND a.season>0 AND b.season>0`
    ),
    dropRemappedWatched: sql.prepare('DELETE FROM watch_history WHERE content_id=?'),
    // The type-preserving sibling of remapWatched, for mergeContentId. The
    // key is rebuilt in the exact `${id}:${season ?? 'movie'}:${episode ??
    // 'movie'}` form markWatched writes, NULLs included, so a moved movie
    // row collides with (and yields to) the one already under the real id.
    mergeWatched: sql.prepare(
      `INSERT INTO watch_history(profile_id,watch_key,content_id,type,title,season,episode,watched_at,metadata_json)
       SELECT profile_id,
              @to || ':' || COALESCE(CAST(season AS TEXT),'movie') || ':' || COALESCE(CAST(episode AS TEXT),'movie'),
              @to,type,title,season,episode,watched_at,
              json_set(metadata_json,'$.id',@to)
         FROM watch_history
        WHERE content_id=@from
       ON CONFLICT(profile_id,watch_key) DO NOTHING`
    ),
    // plays has no uniqueness to arbitrate with (it is an append-only
    // record, and a rewatch is legitimately two rows), so the copy is
    // unconditional and the delete below is what stops it doubling.
    remapPlays: sql.prepare(
      `INSERT INTO plays(profile_id,content_id,type,title,season,episode,watched_at,metadata_json)
       SELECT profile_id,@to,'anime',title,CAST(@season AS INTEGER),episode,watched_at,
              json_set(metadata_json,'$.id',@to,'$.type','anime')
         FROM plays
        WHERE content_id=@from AND profile_id=@profile
          AND season>=1 AND episode IS NOT NULL
          AND (@onlyFirst=0 OR season=1)`
    ),
    dropPlacedPlays: sql.prepare(
      `DELETE FROM plays
        WHERE content_id=@from AND profile_id=@profile
          AND season>=1 AND episode IS NOT NULL
          AND (@onlyFirst=0 OR season=1)`
    ),
    dropRemappedPlays: sql.prepare('DELETE FROM plays WHERE content_id=?'),
    // A viewing already recorded under the real id within ten minutes is
    // the same viewing — the duplicate row was written seconds apart by
    // the same sitting (John Wick's two rows were eight seconds apart),
    // not by a rewatch, and copying it would count the film watched
    // twice. importWatched's instant-equality rule is too strict here.
    mergePlays: sql.prepare(
      `INSERT INTO plays(profile_id,content_id,type,title,season,episode,watched_at,metadata_json)
       SELECT p.profile_id,@to,p.type,p.title,p.season,p.episode,p.watched_at,
              json_set(p.metadata_json,'$.id',@to)
         FROM plays p
        WHERE p.content_id=@from
          AND NOT EXISTS (SELECT 1 FROM plays q
                           WHERE q.profile_id=p.profile_id AND q.content_id=@to
                             AND q.season IS p.season AND q.episode IS p.episode
                             AND abs(julianday(q.watched_at) - julianday(p.watched_at)) * 86400 <= 600)`
    ),
    // A collision where the source row is the LATER viewing — a rewatch
    // marked from a Simkl-keyed card after the real-id row was written —
    // keeps the real row but takes the rewatch's date, so history() and
    // everything recency-based (continuations, recently watched) see the
    // rewatch the plays table records. The date is read from the plays
    // that SURVIVED the fold (run after mergePlays), never from the source
    // history row: a source play inside the ten-minute window was skipped
    // as the same viewing, and stamping history with a date no play
    // carries would make titleViewings count it as a second one. Rows are
    // matched on the season/episode coordinates the rebuilt key carries.
    // History without any play (older imports) falls back to the source
    // row's own date, where there is no play to disagree with.
    bumpMergedWatchedAt: sql.prepare(
      `UPDATE watch_history
          SET watched_at = COALESCE(
                (SELECT MAX(p.watched_at) FROM plays p
                  WHERE p.profile_id=watch_history.profile_id AND p.content_id=@to
                    AND p.season IS watch_history.season AND p.episode IS watch_history.episode),
                (SELECT MAX(s.watched_at) FROM watch_history s
                  WHERE s.profile_id=watch_history.profile_id AND s.content_id=@from
                    AND s.season IS watch_history.season AND s.episode IS watch_history.episode))
        WHERE content_id=@to
          AND EXISTS (SELECT 1 FROM watch_history s
                       WHERE s.profile_id=watch_history.profile_id AND s.content_id=@from
                         AND s.season IS watch_history.season AND s.episode IS watch_history.episode)
          AND COALESCE(
                (SELECT MAX(p.watched_at) FROM plays p
                  WHERE p.profile_id=watch_history.profile_id AND p.content_id=@to
                    AND p.season IS watch_history.season AND p.episode IS watch_history.episode),
                (SELECT MAX(s.watched_at) FROM watch_history s
                  WHERE s.profile_id=watch_history.profile_id AND s.content_id=@from
                    AND s.season IS watch_history.season AND s.episode IS watch_history.episode)
              ) > watched_at`
    ),
    countKeyedWatched: sql.prepare('SELECT COUNT(*) AS n FROM watch_history WHERE content_id=?'),
    // The plan row too, or a title planned from a Simkl-keyed card stays
    // planned under an id nothing draws any more. A plan already under
    // the real id wins, as with ratings.
    mergeTracked: sql.prepare(
      `INSERT INTO tracked(profile_id,content_id,type,title,poster,metadata_json,tracked_at,baseline_season,baseline_episode)
       SELECT profile_id,@to,type,title,poster,json_set(metadata_json,'$.id',@to),tracked_at,baseline_season,baseline_episode
         FROM tracked WHERE content_id=@from
       ON CONFLICT(profile_id,content_id) DO NOTHING`
    ),
    dropRemappedTracked: sql.prepare('DELETE FROM tracked WHERE content_id=?'),
    // A rating already given to the canonical show wins — same rule as
    // importRating just below, and for the same reason.
    remapRating: sql.prepare(
      `INSERT INTO ratings(profile_id,content_id,score,rated_at)
       SELECT profile_id,@to,score,rated_at FROM ratings WHERE content_id=@from
       ON CONFLICT(profile_id,content_id) DO NOTHING`
    ),
    dropRemappedRating: sql.prepare('DELETE FROM ratings WHERE content_id=?'),
    // The regroup set — see moveAnimeHistory. Each move is lifted into the
    // staging tables already wearing its new coordinates, and deleted from
    // where it was; the three `land` statements then put everything down at
    // once. The same three things change together as in remapWatched above:
    // the key is rebuilt (season cast to INTEGER first, or it reads '2.0'),
    // metadata_json's own copy of the id is rewritten, and the type is
    // anime. COALESCE(@toSeason, season) is "the season named, or the row's
    // own when the move keeps seasons".
    regroupProfiles: sql.prepare(
      `SELECT profile_id FROM watch_history WHERE content_id=@from
       UNION SELECT profile_id FROM plays WHERE content_id=@from
       UNION SELECT profile_id FROM playback_positions WHERE content_id=@from`
    ),
    liftHistory: sql.prepare(
      `INSERT INTO temp.regroup_history(profile_id,watch_key,content_id,type,title,season,episode,watched_at,metadata_json)
       SELECT profile_id,
              @to || ':' || CAST(CAST(COALESCE(@toSeason,season) AS INTEGER) AS TEXT) || ':' || CAST(episode AS TEXT),
              @to,'anime',title,CAST(COALESCE(@toSeason,season) AS INTEGER),episode,watched_at,
              json_set(metadata_json,'$.id',@to,'$.type','anime')
         FROM watch_history
        WHERE ${LIFTED}`
    ),
    dropLiftedHistory: sql.prepare(`DELETE FROM watch_history WHERE ${LIFTED}`),
    // play_id travels with the play: it breaks ties in the newest-first
    // order, and a moved play is the same play.
    liftPlays: sql.prepare(
      `INSERT INTO temp.regroup_plays(play_id,profile_id,content_id,type,title,season,episode,watched_at,metadata_json)
       SELECT play_id,profile_id,@to,'anime',title,CAST(COALESCE(@toSeason,season) AS INTEGER),episode,watched_at,
              json_set(metadata_json,'$.id',@to,'$.type','anime')
         FROM plays
        WHERE ${LIFTED}`
    ),
    dropLiftedPlays: sql.prepare(`DELETE FROM plays WHERE ${LIFTED}`),
    liftPositions: sql.prepare(
      `INSERT INTO temp.regroup_positions(profile_id,position_key,content_id,season,episode,position_seconds,duration_seconds,volume,updated_at)
       SELECT profile_id,
              @to || ':' || CAST(CAST(COALESCE(@toSeason,season) AS INTEGER) AS TEXT) || ':' || CAST(episode AS TEXT),
              @to,CAST(COALESCE(@toSeason,season) AS INTEGER),episode,position_seconds,duration_seconds,volume,updated_at
         FROM playback_positions
        WHERE ${LIFTED}`
    ),
    dropLiftedPositions: sql.prepare(`DELETE FROM playback_positions WHERE ${LIFTED}`),
    // `WHERE true` is SQLite's own requirement for an upsert fed by a
    // SELECT: without it the parser reads ON CONFLICT as a join constraint.
    landHistory: sql.prepare(
      `INSERT INTO watch_history(profile_id,watch_key,content_id,type,title,season,episode,watched_at,metadata_json)
       SELECT profile_id,watch_key,content_id,type,title,season,episode,watched_at,metadata_json
         FROM temp.regroup_history WHERE true
       ON CONFLICT(profile_id,watch_key) DO NOTHING`
    ),
    landPlays: sql.prepare(
      `INSERT INTO plays(play_id,profile_id,content_id,type,title,season,episode,watched_at,metadata_json)
       SELECT s.play_id,s.profile_id,s.content_id,s.type,s.title,s.season,s.episode,s.watched_at,s.metadata_json
         FROM temp.regroup_plays s
        WHERE NOT EXISTS (
          SELECT 1 FROM plays p WHERE p.profile_id=s.profile_id AND p.content_id=s.content_id
            AND p.season IS s.season AND p.episode IS s.episode AND p.watched_at=s.watched_at
        )`
    ),
    landPositions: sql.prepare(
      `INSERT INTO playback_positions(profile_id,position_key,content_id,season,episode,position_seconds,duration_seconds,volume,updated_at)
       SELECT profile_id,position_key,content_id,season,episode,position_seconds,duration_seconds,volume,updated_at
         FROM temp.regroup_positions WHERE true
       ON CONFLICT(profile_id,position_key) DO NOTHING`
    ),
    heldSeasons: sql.prepare(
      `SELECT profile_id,season,COUNT(*) AS episodes,MIN(episode) AS first,MAX(episode) AS last
         FROM watch_history
        WHERE content_id=@from AND season IS NOT NULL AND episode IS NOT NULL
        GROUP BY profile_id,season ORDER BY profile_id,season`
    ),
    animeHistoryIds: sql.prepare(
      `SELECT content_id FROM watch_history WHERE content_id LIKE 'kitsu:%'
       UNION SELECT content_id FROM plays WHERE content_id LIKE 'kitsu:%'`
    ),
    animeRowIds: sql.prepare(
      `SELECT content_id FROM watch_history WHERE content_id LIKE 'kitsu:%'
       UNION SELECT content_id FROM plays WHERE content_id LIKE 'kitsu:%'
       UNION SELECT content_id FROM ratings WHERE content_id LIKE 'kitsu:%'
       UNION SELECT content_id FROM playback_positions WHERE content_id LIKE 'kitsu:%'`
    ),
    animeGroupLedger: sql.prepare('SELECT groups_json FROM anime_group_ledger WHERE id=1'),
    recordAnimeGroupLedger: sql.prepare(
      `INSERT INTO anime_group_ledger(id,groups_json,recorded_at) VALUES(1,@json,@now)
       ON CONFLICT(id) DO UPDATE SET groups_json=excluded.groups_json,recorded_at=excluded.recorded_at`
    ),
    // No ON CONFLICT clause at all, on purpose: an existing row means this
    // person already said what they thought, here, and the import does not
    // get an opinion about that.
    importRating: sql.prepare(
      `INSERT INTO ratings(profile_id,content_id,score,rated_at)
       VALUES(@profile,@id,@score,@now)
       ON CONFLICT(profile_id,content_id) DO NOTHING`
    ),
    // One pass over the profile's plays, joined to nothing. Everything the
    // stats need is already on the row or in its stored metadata, which is
    // what keeps this a local read rather than a catalog crawl.
    lists: sql.prepare(
      `SELECT l.list_id, l.name, l.created_at, COUNT(i.content_id) AS count
       FROM lists l LEFT JOIN list_items i ON i.list_id = l.list_id
       WHERE l.profile_id=? GROUP BY l.list_id ORDER BY l.sort_order, l.created_at`
    ),
    createList: sql.prepare(
      'INSERT INTO lists(list_id,profile_id,name,sort_order,created_at) VALUES(?,?,?,?,?)'
    ),
    renameList: sql.prepare('UPDATE lists SET name=? WHERE profile_id=? AND list_id=?'),
    // list_items has ON DELETE CASCADE and foreign keys are on, so its rows go
    // with the list rather than being orphaned.
    deleteList: sql.prepare('DELETE FROM lists WHERE profile_id=? AND list_id=?'),
    nextListOrder: sql.prepare(
      'SELECT COALESCE(MAX(sort_order), -1) + 1 AS next FROM lists WHERE profile_id=?'
    ),
    // Scoped through the parent list rather than carrying its own profile
    // column: a list_id already belongs to exactly one profile, and a second
    // copy of that fact is a second thing that can disagree.
    listItems: sql.prepare(
      `SELECT i.content_id, i.added_at, i.metadata_json FROM list_items i
       JOIN lists l ON l.list_id = i.list_id
       WHERE l.profile_id=? AND i.list_id=? ORDER BY i.sort_order, i.added_at DESC`
    ),
    addListItem: sql.prepare(
      `INSERT INTO list_items(list_id,content_id,sort_order,added_at,metadata_json)
       VALUES(@list,@id,@order,@now,@json)
       ON CONFLICT(list_id,content_id) DO UPDATE SET metadata_json=excluded.metadata_json`
    ),
    removeListItem: sql.prepare('DELETE FROM list_items WHERE list_id=? AND content_id=?'),
    listOwned: sql.prepare('SELECT 1 FROM lists WHERE profile_id=? AND list_id=?'),
    listMembership: sql.prepare(
      `SELECT i.list_id FROM list_items i JOIN lists l ON l.list_id = i.list_id
       WHERE l.profile_id=? AND i.content_id=?`
    ),
    statsRows: sql.prepare(
      'SELECT content_id,type,title,season,episode,watched_at,metadata_json FROM plays WHERE profile_id=?'
    ),
    rate: sql.prepare(
      `INSERT INTO ratings(profile_id,content_id,score,rated_at) VALUES(@profile,@id,@score,@now)
       ON CONFLICT(profile_id,content_id) DO UPDATE SET score=excluded.score,rated_at=excluded.rated_at`
    ),
    clearRating: sql.prepare('DELETE FROM ratings WHERE profile_id=? AND content_id=?'),
    ratings: sql.prepare('SELECT content_id,score FROM ratings WHERE profile_id=?'),
    dislike: sql.prepare(
      `INSERT INTO disliked(profile_id,content_id,type,title,poster,metadata_json,disliked_at)
       VALUES(@profile,@id,@type,@title,@poster,@json,@now)
       ON CONFLICT(profile_id,content_id) DO UPDATE SET type=excluded.type,title=excluded.title,poster=excluded.poster,metadata_json=excluded.metadata_json`
    ),
    undislike: sql.prepare('DELETE FROM disliked WHERE profile_id=? AND content_id=?'),
    isDisliked: sql.prepare('SELECT 1 FROM disliked WHERE profile_id=? AND content_id=?'),
    disliked: sql.prepare(
      'SELECT metadata_json FROM disliked WHERE profile_id=? ORDER BY disliked_at DESC'
    ),
    // catalog_cache is deliberately NOT profile-scoped. It holds what the
    // catalogs say about a title — metadata, artwork, id mappings, stream
    // resolutions — none of which differ by who is watching, and duplicating a
    // 3.4MB catalog row per profile would be pure waste.
    putCache: sql.prepare(
      `INSERT INTO catalog_cache(cache_key,payload_json,expires_at,updated_at) VALUES(?,?,?,?)
       ON CONFLICT(cache_key) DO UPDATE SET payload_json=excluded.payload_json,expires_at=excluded.expires_at,updated_at=excluded.updated_at`
    ),
    getCache: sql.prepare('SELECT payload_json,expires_at FROM catalog_cache WHERE cache_key=?'),
    deleteCache: sql.prepare('DELETE FROM catalog_cache WHERE cache_key=?'),
    countCacheByPrefix: sql.prepare(
      "SELECT COUNT(*) AS n FROM catalog_cache WHERE cache_key LIKE ? ESCAPE '\\' AND expires_at > ?"
    ),
    deleteCacheByPrefix: sql.prepare(
      "DELETE FROM catalog_cache WHERE cache_key LIKE ? ESCAPE '\\'"
    ),
    // `first_seen` is absent from the DO UPDATE SET on purpose — it is the
    // one column a re-crawl must never touch.
    //
    // The COALESCE(NULLIF(...)) pairs are not decoration. The same title
    // arrives from more than one source (Simkl trending and Cinemeta's depth
    // overlap heavily) and they do not carry the same fields: a Simkl entry
    // has no logo, a Cinemeta one has no simkl_id. A plain `excluded.logo`
    // would let whichever source happened to be written second ERASE a good
    // value with an empty string. Blank never overwrites non-blank.
    indexPut: sql.prepare(
      `INSERT INTO catalog_index(id,kind,title,title_sort,title_key,year,rating,runtime_min,status,poster,background,logo,description,total_seasons,total_episodes,aired_episodes,simkl_id,grouped_ids,release_date,rank,source,first_seen,updated_at)
       VALUES(@id,@kind,@title,@titleSort,@titleKey,@year,@rating,@runtime,@status,@poster,@background,@logo,@description,@totalSeasons,@totalEpisodes,@airedEpisodes,@simklId,@groupedIds,@releaseDate,@rank,@source,@now,@now)
       ON CONFLICT(id,kind) DO UPDATE SET
         title=excluded.title,
         title_sort=excluded.title_sort,
         title_key=excluded.title_key,
         year=COALESCE(excluded.year,catalog_index.year),
         rating=COALESCE(excluded.rating,catalog_index.rating),
         runtime_min=COALESCE(excluded.runtime_min,catalog_index.runtime_min),
         status=COALESCE(NULLIF(excluded.status,''),catalog_index.status),
         poster=COALESCE(NULLIF(excluded.poster,''),catalog_index.poster),
         background=COALESCE(NULLIF(excluded.background,''),catalog_index.background),
         logo=COALESCE(NULLIF(excluded.logo,''),catalog_index.logo),
         description=COALESCE(NULLIF(excluded.description,''),catalog_index.description),
         total_seasons=COALESCE(excluded.total_seasons,catalog_index.total_seasons),
         total_episodes=COALESCE(excluded.total_episodes,catalog_index.total_episodes),
         aired_episodes=COALESCE(excluded.aired_episodes,catalog_index.aired_episodes),
         simkl_id=COALESCE(excluded.simkl_id,catalog_index.simkl_id),
         grouped_ids=COALESCE(excluded.grouped_ids,catalog_index.grouped_ids),
         release_date=COALESCE(excluded.release_date,catalog_index.release_date),
         rank=excluded.rank,
         source=excluded.source,
         updated_at=excluded.updated_at`
    ),
    // Genres are replaced wholesale per title rather than merged: unlike the
    // scalar fields above, a shorter genre list is a legitimate correction
    // (a source dropping a mis-tagged genre), and there is no way to tell
    // that apart from "this source carries fewer genres" by merging.
    indexClearGenres: sql.prepare('DELETE FROM catalog_index_genre WHERE id=? AND kind=?'),
    indexPutGenre: sql.prepare(
      'INSERT OR IGNORE INTO catalog_index_genre(id,kind,genre) VALUES(?,?,?)'
    ),
    indexCount: sql.prepare('SELECT COUNT(*) AS n FROM catalog_index WHERE kind=?'),
    // WATCHED_EPISODES_SQL for ONE season of a title. No `season > 0`: it is
    // only ever asked about a season of 2 or later (see rowCompleted).
    seasonWatchedCount: sql.prepare(
      `SELECT COUNT(DISTINCT episode) AS n FROM watch_history
       WHERE profile_id=? AND content_id=? AND season=? AND episode IS NOT NULL`
    ),
    // Facets deliberately exclude the empty/absent values, matching what the
    // dropdowns did over the loaded array: `if (g)`, `if (item.releaseYear)`,
    // `if (item.status)`. An "unknown" option would filter to nothing.
    facetGenres: sql.prepare(
      "SELECT DISTINCT genre FROM catalog_index_genre WHERE kind=? AND genre<>''"
    ),
    facetYears: sql.prepare(
      'SELECT DISTINCT year FROM catalog_index WHERE kind=? AND year IS NOT NULL ORDER BY year DESC'
    ),
    facetStatuses: sql.prepare(
      "SELECT DISTINCT status FROM catalog_index WHERE kind=? AND status IS NOT NULL AND status<>''"
    ),
    // `, id` is a deliberate tiebreaker, not noise. Without a total order
    // SQLite may return equal-rank rows in any order between calls, and a
    // paged reader would then see the same title twice on two pages while
    // another never appeared at all.
    // Genres come back per row, via a correlated lookup on the genre table's
    // own index, rather than by reading every genre for the kind and joining
    // in JS. At browse scale that difference is the whole cost of the query:
    // one page is 30 rows, and the library it is being drawn from is tens of
    // thousands of titles with several genres each.
    //
    // char(31) — ASCII unit separator — rather than the default comma,
    // because a genre containing the delimiter would otherwise split into
    // two genres that do not exist.
    indexList: sql.prepare(
      `SELECT id,kind,title,year,rating,runtime_min,status,poster,background,logo,description,
              total_seasons,total_episodes,simkl_id,grouped_ids,release_date,
              (SELECT group_concat(genre, char(31)) FROM catalog_index_genre g
                WHERE g.id = catalog_index.id AND g.kind = catalog_index.kind) AS genres
       FROM catalog_index WHERE kind=? ORDER BY rank, id LIMIT ? OFFSET ?`
    ),
    lastEpisode: sql.prepare(
      'SELECT season,episode FROM watch_history WHERE profile_id=? AND content_id=? AND season IS NOT NULL ORDER BY season DESC,episode DESC LIMIT 1'
    ),
    savePosition: sql.prepare(
      `INSERT INTO playback_positions(profile_id,position_key,content_id,season,episode,position_seconds,duration_seconds,volume,updated_at)
       VALUES(@profile,@key,@id,@season,@episode,@position,@duration,@volume,@now)
       ON CONFLICT(profile_id,position_key) DO UPDATE SET position_seconds=excluded.position_seconds,duration_seconds=excluded.duration_seconds,volume=COALESCE(excluded.volume,playback_positions.volume),updated_at=excluded.updated_at`
    ),
    clearPosition: sql.prepare(
      'DELETE FROM playback_positions WHERE profile_id=? AND position_key=?'
    ),
    getPosition: sql.prepare(
      'SELECT position_seconds,duration_seconds,volume FROM playback_positions WHERE profile_id=? AND position_key=?'
    ),
    abandoned: sql.prepare(
      'SELECT DISTINCT content_id FROM playback_positions WHERE profile_id=? AND updated_at < ?'
    ),
    listPositions: sql.prepare(
      'SELECT season,episode,position_seconds,duration_seconds FROM playback_positions WHERE profile_id=? AND content_id=?'
    ),
    dismissContinue: sql.prepare(
      `INSERT INTO continue_dismissed(profile_id,content_id,dismissed_at) VALUES(?,?,?)
       ON CONFLICT(profile_id,content_id) DO UPDATE SET dismissed_at=excluded.dismissed_at`
    ),
    continueDismissals: sql.prepare(
      'SELECT content_id,dismissed_at FROM continue_dismissed WHERE profile_id=?'
    ),
    filmsInProgress: sql.prepare(
      `SELECT p.content_id,p.position_seconds,p.duration_seconds,p.updated_at
         FROM playback_positions p
        WHERE p.profile_id=@profile AND p.season IS NULL AND p.episode IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM watch_history h
             WHERE h.profile_id=p.profile_id AND h.content_id=p.content_id
               AND h.season IS NULL AND h.episode IS NULL
               AND (h.watched_at >= p.updated_at
                    -- The player marks a film watched at 80% (WATCHED_FRACTION)
                    -- but keeps its bookmark until 90%, saving it after the
                    -- mark. A bookmark that far in is that same viewing, not
                    -- a rewatch.
                    OR (p.duration_seconds > 0
                        AND p.position_seconds >= 0.8 * p.duration_seconds)))
        ORDER BY p.updated_at DESC`
    )
  }

  /** Every viewing of one title, newest first: the plays (one row per
   *  viewing) plus any history row that has no play, deduplicated. */
  function titleViewings(
    contentId: string
  ): { season: number | null; episode: number | null; watchedAt: string }[] {
    const seen = new Set<string>()
    const rows: { season: number | null; episode: number | null; watchedAt: string }[] = []
    const take = (r: unknown): void => {
      const row = r as Row
      const season = Number.isFinite(row.season) ? (row.season as number) : null
      const episode = Number.isFinite(row.episode) ? (row.episode as number) : null
      const watchedAt = String(row.watched_at ?? '')
      const key = `${season ?? 'movie'}:${episode ?? 'movie'}:${watchedAt}`
      if (seen.has(key)) return
      seen.add(key)
      rows.push({ season, episode, watchedAt })
    }
    for (const r of q.titlePlays.all(currentProfileId, contentId)) take(r)
    for (const r of q.titleHistory.all(currentProfileId, contentId)) take(r)
    return rows.sort((a, b) => b.watchedAt.localeCompare(a.watchedAt))
  }

  /** Whether an index row read with `COMPLETED_SQL AS completed` (and its
   *  `aired_episodes`) is complete — the SQL's own answer, except for a
   *  later season of a merged anime, which is counted where its viewings
   *  are: the same comparison against the same aired count, over that one
   *  season of its show. See LaterSeasons. */
  function rowCompleted(row: Row, laterSeasons: LaterSeasons | undefined): boolean {
    const part = row.kind === 'anime' ? laterSeasons?.get(String(row.id)) : undefined
    if (!part) return Number(row.completed) === 1
    const aired = Number(row.aired_episodes)
    if (!Number.isFinite(aired) || aired <= 0) return false
    const watched = q.seasonWatchedCount.get(currentProfileId, part.id, part.season) as
      Row | undefined
    return Number(watched?.n ?? 0) >= aired
  }

  /** Writes imported viewings and says how many were new. The caller owns
   *  the transaction — see importWatched and applyCatchUp. */
  function importRows(rows: ImportedPlay[]): number {
    let added = 0
    for (const row of rows) {
      const value = normalizeTitle({ ...row, id: row.id })
      const season = Number.isFinite(row.season) ? (row.season as number) : null
      const episode = Number.isFinite(row.episode) ? (row.episode as number) : null
      const params = {
        profile: currentProfileId,
        id: value.id,
        type: value.type,
        title: value.title,
        season,
        episode,
        now: row.watchedAt,
        json: JSON.stringify(value)
      }
      q.importWatched.run({
        ...params,
        key: `${value.id}:${season ?? 'movie'}:${episode ?? 'movie'}`
      })
      added += Number(q.importPlay.run(params).changes || 0)
    }
    return added
  }

  const db: MediaHubDatabase = {
    setActiveProfile(profileId) {
      const next = String(profileId || '').trim()
      // An empty id would scope every query to a profile that owns nothing,
      // which reads as "this person has watched nothing, ever" rather than as
      // the error it is. Keeping the previous scope is the safer failure.
      if (next) currentProfileId = next
    },

    exportBackup(filePath, options) {
      try {
        writeBackup(sql, filePath, options)
      } catch (error) {
        return fail(error as Error)
      }
    },

    importBackup(source) {
      try {
        const summary = restoreBackup(sql, typeof source === 'string' ? readBackup(source) : source)
        // Not a cache invalidation but a correctness one: `preferredGenres`
        // and everything else derived from history is computed on demand, so
        // there is nothing stale to clear here — the restored rows are simply
        // what the next read sees.
        return summary
      } catch (error) {
        // Rethrown as-is rather than through `fail`, which prefixes every
        // message with "Local database error". These messages are written to
        // be shown to the person choosing the file — "That is not an R3 Media
        // Hub backup" needs no prefix explaining which subsystem said so.
        throw error as Error
      }
    },

    rate(contentId, score) {
      try {
        const id = String(contentId)
        const value = Math.round(Number(score))
        if (!Number.isFinite(value) || value < MIN_RATING || value > MAX_RATING) {
          durable(() => q.clearRating.run(currentProfileId, id))
          return
        }
        durable(() =>
          q.rate.run({
            profile: currentProfileId,
            id,
            score: value,
            now: new Date().toISOString()
          })
        )
      } catch (error) {
        return fail(error as Error)
      }
    },

    viewingStats() {
      const empty: ViewingStats = {
        totalPlays: 0,
        totalTitles: 0,
        estimatedHours: 0,
        byMonth: [],
        topGenres: [],
        byKind: [],
        mostPlayed: []
      }
      try {
        const rows = q.statsRows.all(currentProfileId) as Row[]

        const titles = new Map<string, { title: string; plays: number }>()
        // Keyed by the exact thing watched, not by the title. For a film those
        // are the same; for a series they are not, and conflating them makes
        // two DIFFERENT episodes look like a rewatch — which is the whole
        // question the "seen again" list answers.
        const repeats = new Map<string, number>()
        const genres = new Map<string, number>()
        const kinds = new Map<MediaKind, number>()
        const months = new Map<string, number>()
        // Runtime is a property of the TITLE, not of each viewing, but a
        // rewatch really is more time spent — so minutes accumulate per play
        // while the runtime itself is looked up once per title.
        const runtimeByTitle = new Map<string, number>()
        let minutes = 0

        for (const row of rows) {
          const id = String(row.content_id)
          const meta = parse<Partial<TrackedItem>>(row.metadata_json as string, {})
          const title = String(row.title ?? meta.title ?? 'Untitled')
          const existing = titles.get(id)
          if (existing) existing.plays += 1
          else titles.set(id, { title, plays: 1 })

          const kind = (row.type as MediaKind) || 'movie'
          kinds.set(kind, (kinds.get(kind) ?? 0) + 1)

          for (const genre of meta.genres ?? []) {
            const name = String(genre).trim()
            if (name) genres.set(name, (genres.get(name) ?? 0) + 1)
          }

          if (!runtimeByTitle.has(id)) {
            runtimeByTitle.set(id, runtimeMinutesOrZero(meta.runtime))
          }
          minutes += runtimeByTitle.get(id) ?? 0

          // Sliced off the ISO string rather than parsed into a Date: these
          // are timestamps this app wrote, always ISO, and a Date per row over
          // thousands of them is real main-thread time for a substring.
          const episodeKey = `${id}:${row.season ?? ''}:${row.episode ?? ''}`
          repeats.set(episodeKey, (repeats.get(episodeKey) ?? 0) + 1)

          const month = String(row.watched_at).slice(0, 7)
          if (/^\d{4}-\d{2}$/.test(month)) months.set(month, (months.get(month) ?? 0) + 1)
        }

        // The last twelve months INCLUDING the ones with nothing in them — a
        // chart that silently omits a quiet month draws a misleading line.
        const now = new Date()
        const byMonth: { month: string; plays: number }[] = []
        for (let back = 11; back >= 0; back--) {
          const point = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1))
          const key = point.toISOString().slice(0, 7)
          byMonth.push({ month: key, plays: months.get(key) ?? 0 })
        }

        const rank = <T>(entries: Map<T, number>, limit: number): [T, number][] =>
          [...entries]
            .sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])))
            .slice(0, limit)

        return {
          totalPlays: rows.length,
          totalTitles: titles.size,
          estimatedHours: Math.round(minutes / 60),
          byMonth,
          topGenres: rank(genres, 8).map(([genre, plays]) => ({ genre, plays })),
          byKind: rank(kinds, 3).map(([kind, plays]) => ({ kind, plays })),
          // How many times the most-repeated single thing in each title was
          // watched. A film seen twice reports 2; a series reports 2 only if
          // some ONE episode was seen twice, not because two episodes were
          // seen once each.
          mostPlayed: [...titles]
            .map(([contentId, entry]) => {
              let most = 0
              for (const [key, count] of repeats) {
                if (key.startsWith(`${contentId}:`) && count > most) most = count
              }
              return { contentId, title: entry.title, plays: most }
            })
            .filter((entry) => entry.plays > 1)
            .sort((a, b) => b.plays - a.plays || a.title.localeCompare(b.title))
            .slice(0, 6)
        }
      } catch {
        // Best-effort like every other read here: a stats page that cannot be
        // computed shows nothing, it does not take the page down with it.
        return empty
      }
    },

    lists() {
      try {
        return (q.lists.all(currentProfileId) as Row[]).map((row) => ({
          id: String(row.list_id),
          name: String(row.name),
          count: Number(row.count) || 0,
          createdAt: String(row.created_at)
        }))
      } catch {
        return []
      }
    },

    createList(name) {
      try {
        const trimmed = String(name || '')
          .trim()
          .slice(0, 80)
        if (!trimmed) throw new Error('A list needs a name.')
        const id = crypto.randomUUID()
        const now = new Date().toISOString()
        const order = Number((q.nextListOrder.get(currentProfileId) as Row | undefined)?.next ?? 0)
        durable(() => q.createList.run(id, currentProfileId, trimmed, order, now))
        return { id, name: trimmed, count: 0, createdAt: now }
      } catch (error) {
        return fail(error as Error)
      }
    },

    renameList(listId, name) {
      try {
        const trimmed = String(name || '')
          .trim()
          .slice(0, 80)
        if (!trimmed) return false
        return durable(
          () => q.renameList.run(trimmed, currentProfileId, String(listId)).changes > 0
        )
      } catch (error) {
        return fail(error as Error)
      }
    },

    deleteList(listId) {
      try {
        return durable(() => q.deleteList.run(currentProfileId, String(listId)).changes > 0)
      } catch (error) {
        return fail(error as Error)
      }
    },

    listItems(listId) {
      try {
        return (q.listItems.all(currentProfileId, String(listId)) as Row[]).map((row) => {
          const meta = parse<Partial<TrackedItem>>(row.metadata_json as string, {})
          return {
            contentId: String(row.content_id),
            title: String(meta.title ?? 'Untitled'),
            poster: String(meta.poster ?? ''),
            type: (meta.type ?? 'movie') as MediaKind,
            addedAt: String(row.added_at)
          }
        })
      } catch {
        return []
      }
    },

    addToList(listId, item) {
      try {
        const id = String(listId)
        // Checked rather than trusted: the list id crosses IPC, and without
        // this a renderer could write into another profile's list — the
        // list_items table has no profile column of its own, deliberately, so
        // this IS the check.
        if (!q.listOwned.get(currentProfileId, id)) return false
        const value = normalizeTitle(item)
        durable(() =>
          q.addListItem.run({
            list: id,
            id: value.id,
            // Newest first within a list, which is what the read's ORDER BY
            // resolves to once every row shares an order of 0. Explicit
            // ordering is a later feature; this is the sensible default until
            // there is something to drag.
            order: 0,
            now: new Date().toISOString(),
            json: JSON.stringify(value)
          })
        )
        return true
      } catch (error) {
        return fail(error as Error)
      }
    },

    removeFromList(listId, contentId) {
      try {
        const id = String(listId)
        if (!q.listOwned.get(currentProfileId, id)) return false
        return durable(() => q.removeListItem.run(id, String(contentId)).changes > 0)
      } catch (error) {
        return fail(error as Error)
      }
    },

    listsContaining(contentId) {
      try {
        return (q.listMembership.all(currentProfileId, String(contentId)) as Row[]).map((row) =>
          String(row.list_id)
        )
      } catch {
        return []
      }
    },

    plays(limit = 500) {
      try {
        const rows = q.plays.all(currentProfileId, Math.max(1, Math.floor(limit))) as Row[]
        return rows.map((row) => {
          const meta = parse<Partial<TrackedItem>>(row.metadata_json as string, {})
          return {
            playId: Number(row.play_id),
            contentId: String(row.content_id),
            type: row.type as MediaKind,
            title: String(row.title ?? meta.title ?? 'Untitled'),
            season: (row.season as number | null) ?? null,
            episode: (row.episode as number | null) ?? null,
            watchedAt: String(row.watched_at),
            poster: String(meta.poster ?? '')
          }
        })
      } catch {
        // Best-effort like every other read here: an unreadable table costs
        // the history view its rows, never the page they would sit on.
        return []
      }
    },

    deletePlay(playId) {
      try {
        const id = Number(playId)
        if (!Number.isInteger(id)) return false
        return durable(() => q.deletePlay.run(currentProfileId, id).changes > 0)
      } catch (error) {
        return fail(error as Error)
      }
    },

    deleteProfileData(profileId) {
      const id = String(profileId || '').trim()
      // An empty id would match no rows in the WHERE clauses below, but the
      // question is not worth asking of the database at all — and a caller
      // passing one has a bug this should not quietly absorb.
      if (!id) return
      try {
        durable(() => {
          sql.exec('BEGIN')
          try {
            // list_items has no profile column of its own (see the lists
            // queries above); it belongs to a profile through its parent list,
            // and the foreign key cascades when that list goes. Deleting the
            // lists is therefore what removes the items, and doing it first
            // would leave nothing for a direct delete to find.
            for (const table of [
              'tracked',
              'watch_history',
              'plays',
              'disliked',
              'playback_positions',
              'ratings',
              'continue_dismissed',
              'lists'
            ]) {
              sql.prepare(`DELETE FROM ${table} WHERE profile_id=?`).run(id)
            }
            sql.exec('COMMIT')
          } catch (error) {
            sql.exec('ROLLBACK')
            throw error
          }
        })
      } catch (error) {
        return fail(error as Error)
      }
    },

    ratings() {
      try {
        const scores = new Map<string, number>()
        for (const row of q.ratings.all(currentProfileId) as Row[]) {
          scores.set(String(row.content_id), Number(row.score))
        }
        return scores
      } catch {
        // Best-effort like the other reads here. No ratings means the ranking
        // weighs every watched title equally, which is exactly what it did
        // before ratings existed.
        return new Map()
      }
    },

    activeProfile() {
      return currentProfileId
    },

    playCounts() {
      try {
        const counts = new Map<string, number>()
        for (const row of q.playCounts.all(currentProfileId) as Row[]) {
          counts.set(String(row.content_id), Number(row.plays) || 0)
        }
        return counts
      } catch {
        // Best-effort like every other read here: no counts costs a "watched
        // twice" label, never the list it would have sat on.
        return new Map()
      }
    },

    track(item, now = new Date()) {
      try {
        const value = normalizeTitle(item)
        const baseline = latestReleased(item.videos as EpisodeLike[] | undefined, now)
        durable(() =>
          q.track.run({
            profile: currentProfileId,
            id: value.id,
            type: value.type,
            title: value.title,
            poster: value.poster,
            json: JSON.stringify(value),
            now: now.toISOString(),
            baselineSeason: baseline.season,
            baselineEpisode: baseline.episode
          })
        )
        return value
      } catch (error) {
        return fail(error as Error)
      }
    },

    untrack(id) {
      try {
        return durable(() => q.untrack.run(currentProfileId, String(id)).changes > 0)
      } catch (error) {
        return fail(error as Error)
      }
    },

    trackedRow(id) {
      try {
        const row = q.trackedRow.get(currentProfileId, String(id)) as Row | undefined
        if (!row) return null
        return {
          id: String(row.content_id),
          type: String(row.type),
          title: String(row.title),
          poster: row.poster == null ? null : String(row.poster),
          metadataJson: String(row.metadata_json),
          trackedAt: String(row.tracked_at),
          baselineSeason: Number(row.baseline_season) || 0,
          baselineEpisode: Number(row.baseline_episode) || 0
        }
      } catch (error) {
        return fail(error as Error)
      }
    },

    restoreTracked(row) {
      try {
        return durable(
          () =>
            q.restoreTracked.run({
              profile: currentProfileId,
              id: row.id,
              type: row.type,
              title: row.title,
              poster: row.poster,
              json: row.metadataJson,
              trackedAt: row.trackedAt,
              baselineSeason: row.baselineSeason,
              baselineEpisode: row.baselineEpisode
            }).changes > 0
        )
      } catch (error) {
        return fail(error as Error)
      }
    },

    isTracked(id) {
      try {
        return Boolean(q.isTracked.get(currentProfileId, String(id)))
      } catch (error) {
        return fail(error as Error)
      }
    },

    tracked() {
      try {
        return q.tracked
          .all(currentProfileId)
          .map((r) => parse<TrackedItem>((r as Row).metadata_json as string, {} as TrackedItem))
      } catch (error) {
        return fail(error as Error)
      }
    },

    markWatched(item, playback = {}) {
      try {
        const value = normalizeTitle(item)
        const season = Number.isFinite(playback.season) ? (playback.season as number) : null
        const episode = Number.isFinite(playback.episode) ? (playback.episode as number) : null
        const key = `${value.id}:${season ?? 'movie'}:${episode ?? 'movie'}`
        const now = new Date().toISOString()
        // Two parameter sets rather than one shared object: node:sqlite rejects
        // a named parameter the statement does not bind, and only `watched`
        // has a watch_key.
        const play = {
          profile: currentProfileId,
          id: value.id,
          type: value.type,
          title: value.title,
          season,
          episode,
          now,
          json: JSON.stringify(value)
        }
        const seen = { ...play, key }
        // Two writes, one transaction, because they are two halves of one
        // fact and a crash between them would leave the app disagreeing with
        // itself about whether this was watched.
        //
        // `watched` upserts — it is the "has this been seen" index every grid,
        // badge and next-episode calculation reads, and there is exactly one
        // answer per episode. `plays` appends, because a second viewing is a
        // second event and the record of the first is not the app's to throw
        // away. Before this the upsert was the only write, so a rewatch moved
        // the timestamp and the earlier viewing simply stopped having
        // happened.
        durable(() => {
          sql.exec('BEGIN')
          try {
            q.watched.run(seen)
            q.recordPlay.run(play)
            sql.exec('COMMIT')
          } catch (error) {
            sql.exec('ROLLBACK')
            throw error
          }
        })
        return value
      } catch (error) {
        return fail(error as Error)
      }
    },

    watchedEpisodesOf(id) {
      try {
        return titleViewings(String(id))
      } catch (error) {
        return fail(error as Error)
      }
    },

    unmarkEpisodes(id, refs) {
      try {
        const contentId = String(id)
        return durable(() => {
          sql.exec('BEGIN')
          try {
            const gone: { season: number | null; episode: number | null }[] = []
            for (const ref of refs) {
              const season = Number.isFinite(ref.season) ? (ref.season as number) : null
              const episode = Number.isFinite(ref.episode) ? (ref.episode as number) : null
              const key = `${contentId}:${season ?? 'movie'}:${episode ?? 'movie'}`
              const where = { profile: currentProfileId, id: contentId, season, episode }
              if (ref.watchedAt) {
                // Only the viewing the mark recorded. One recorded since
                // stands — the undo of a mark is not a claim that a later
                // viewing did not happen — and the row is dated to it.
                q.deletePlayAt.run({ ...where, at: ref.watchedAt })
                const latest = (q.latestPlayAt.get(where) as Row | undefined)?.at
                if (latest) {
                  q.restampWatched.run({ profile: currentProfileId, key, at: String(latest) })
                  continue
                }
              } else {
                q.deletePlays.run(where)
              }
              if (Number(q.unwatch.run(currentProfileId, key).changes) > 0) {
                gone.push({ season, episode })
              }
            }
            sql.exec('COMMIT')
            return gone
          } catch (error) {
            sql.exec('ROLLBACK')
            throw error
          }
        })
      } catch (error) {
        return fail(error as Error) as unknown as {
          season: number | null
          episode: number | null
        }[]
      }
    },

    unmarkTitle(id) {
      try {
        const contentId = String(id)
        return durable(() => {
          sql.exec('BEGIN')
          try {
            const rows = titleViewings(contentId)
            if (rows.length) {
              q.unwatchTitle.run(currentProfileId, contentId)
              q.deleteTitlePlays.run(currentProfileId, contentId)
            }
            sql.exec('COMMIT')
            return rows
          } catch (error) {
            sql.exec('ROLLBACK')
            throw error
          }
        })
      } catch (error) {
        return fail(error as Error)
      }
    },

    importWatched(rows) {
      try {
        const list = Array.isArray(rows) ? rows : []
        if (!list.length) return 0
        let added = 0
        // One transaction for the whole import — see the interface comment.
        durable(() => {
          sql.exec('BEGIN')
          try {
            added = importRows(list)
            sql.exec('COMMIT')
          } catch (error) {
            sql.exec('ROLLBACK')
            throw error
          }
        })
        return added
      } catch (error) {
        return fail(error as Error) as unknown as number
      }
    },

    applyCatchUp({ plays, follow, unplan }) {
      try {
        const result = { plays: 0, unplanned: [] as string[] }
        if (!plays.length && !follow.length && !unplan.length) return result
        const now = new Date()
        durable(() => {
          sql.exec('BEGIN')
          try {
            result.plays = importRows(plays)
            for (const item of follow) {
              const value = normalizeTitle(item)
              const baseline = latestReleased(item.videos as EpisodeLike[] | undefined, now)
              q.track.run({
                profile: currentProfileId,
                id: value.id,
                type: value.type,
                title: value.title,
                poster: value.poster,
                json: JSON.stringify(value),
                now: now.toISOString(),
                baselineSeason: baseline.season,
                baselineEpisode: baseline.episode
              })
            }
            for (const id of unplan) {
              if (q.untrack.run(currentProfileId, String(id)).changes > 0) {
                result.unplanned.push(String(id))
              }
            }
            sql.exec('COMMIT')
          } catch (error) {
            sql.exec('ROLLBACK')
            throw error
          }
        })
        return result
      } catch (error) {
        return fail(error as Error) as unknown as { plays: number; unplanned: string[] }
      }
    },

    importRatings(rows) {
      try {
        const list = Array.isArray(rows) ? rows : []
        if (!list.length) return 0
        const now = new Date().toISOString()
        let added = 0
        durable(() => {
          sql.exec('BEGIN')
          try {
            for (const row of list) {
              const score = Math.round(Number(row?.score))
              // Out of range is dropped rather than clamped. A score this app
              // cannot represent is not somebody's opinion rounded — it is a
              // row we did not understand, and guessing at it would write an
              // opinion nobody gave.
              if (!Number.isFinite(score) || score < MIN_RATING || score > MAX_RATING) continue
              added += Number(
                q.importRating.run({
                  profile: currentProfileId,
                  id: String(row.id),
                  score,
                  now
                }).changes || 0
              )
            }
            sql.exec('COMMIT')
          } catch (error) {
            sql.exec('ROLLBACK')
            throw error
          }
        })
        return added
      } catch (error) {
        return fail(error as Error) as unknown as number
      }
    },

    mergeContentId(fromId, toId) {
      const from = String(fromId)
      const to = String(toId)
      if (!from || !to || from === to) return 0
      try {
        let affected = 0
        durable(() => {
          sql.exec('BEGIN')
          try {
            affected = Number((q.countKeyedWatched.get(from) as { n?: number } | undefined)?.n || 0)
            q.mergeWatched.run({ from, to })
            // Plays first: the date bump reads the plays that survived.
            q.mergePlays.run({ from, to })
            q.dropRemappedPlays.run(from)
            q.bumpMergedWatchedAt.run({ from, to })
            q.dropRemappedWatched.run(from)
            q.remapRating.run({ from, to })
            q.dropRemappedRating.run(from)
            q.mergeTracked.run({ from, to })
            q.dropRemappedTracked.run(from)
            sql.exec('COMMIT')
          } catch (error) {
            sql.exec('ROLLBACK')
            throw error
          }
        })
        return affected
      } catch (error) {
        return fail(error as Error) as unknown as number
      }
    },

    remapContentIds(mappings) {
      try {
        const list = Array.isArray(mappings) ? mappings : []
        if (!list.length) return 0
        let moved = 0
        durable(() => {
          sql.exec('BEGIN')
          try {
            for (const map of list) {
              const from = String(map.fromId)
              const to = String(map.toId)
              const season = Number(map.season)
              if (!from || !to || from === to) continue
              if (!Number.isInteger(season) || season < 1) continue

              // Every profile at once — see the interface comment for why
              // this one method is not scoped to the active profile — but
              // one at a time, because which rows may move is decided per
              // profile (see the interface comment's exception).
              //
              // OR IGNORE, then DELETE what was offered: node:sqlite has
              // no UPDATE ... ON CONFLICT, and an UPDATE that collides with
              // an existing destination row would abort the whole
              // transaction. Inserting the moved copy first lets the
              // primary keys arbitrate — a destination row already there
              // wins and the source is simply dropped.
              const split = new Set(
                q.remapSplitProfiles.all({ from }).map((row) => String((row as Row).profile_id))
              )
              for (const row of q.remapProfiles.all({ from })) {
                const profile = String((row as Row).profile_id)
                const scope = { from, profile, onlyFirst: split.has(profile) ? 1 : 0 }
                moved += Number(q.remapWatched.run({ ...scope, to, season }).changes || 0)
                q.dropPlacedWatched.run(scope)
                q.remapPlays.run({ ...scope, to, season })
                q.dropPlacedPlays.run(scope)
              }

              q.remapRating.run({ from, to })
              q.dropRemappedRating.run(from)
            }
            sql.exec('COMMIT')
          } catch (error) {
            sql.exec('ROLLBACK')
            throw error
          }
        })
        return moved
      } catch (error) {
        return fail(error as Error) as unknown as number
      }
    },

    animeGroupLedger() {
      try {
        const row = q.animeGroupLedger.get() as Row | undefined
        if (!row) return null
        const groups = parse<AnimeGroupRecord[] | null>(String(row.groups_json), null)
        return Array.isArray(groups) ? groups : null
      } catch (error) {
        return fail(error as Error)
      }
    },

    moveAnimeHistory(plan, ledger) {
      try {
        const moves = Array.isArray(plan?.moves) ? plan.moves : []
        const ratings = Array.isArray(plan?.ratings) ? plan.ratings : []
        const moved: AnimeRowsMoved = { history: 0, plays: 0, positions: 0, ratings: 0 }
        if (!moves.length && !ratings.length && !ledger) return moved
        const seasonOf = (value: number | null): number | null | undefined =>
          value === null ? null : Number.isInteger(value) && value >= 0 ? value : undefined
        durable(() => {
          sql.exec('BEGIN')
          try {
            sql.exec(CLEAR_REGROUP_STAGING)
            for (const move of moves) {
              const from = String(move.fromId || '')
              const to = String(move.toId || '')
              const fromSeason = seasonOf(move.fromSeason)
              const toSeason = seasonOf(move.toSeason)
              if (!from || !to || fromSeason === undefined || toSeason === undefined) continue
              // One season cannot "keep its season" somewhere else and mean
              // anything other than naming it, and a move to where the rows
              // already are is no move.
              if (fromSeason !== null && toSeason === null) continue
              if (from === to && (toSeason === null || fromSeason === toSeason)) continue

              const onto = fromSeason === null && toSeason !== null
              const split = onto
                ? new Set(
                    q.remapSplitProfiles.all({ from }).map((row) => String((row as Row).profile_id))
                  )
                : null
              const profiles = move.profileId
                ? [String(move.profileId)]
                : q.regroupProfiles.all({ from }).map((row) => String((row as Row).profile_id))
              for (const profile of profiles) {
                const taken = {
                  from,
                  to,
                  fromSeason,
                  toSeason,
                  profile,
                  onto: onto ? 1 : 0,
                  onlyFirst: split?.has(profile) ? 1 : 0
                }
                q.liftHistory.run(taken)
                q.dropLiftedHistory.run(taken)
                q.liftPlays.run(taken)
                q.dropLiftedPlays.run(taken)
                q.liftPositions.run(taken)
                q.dropLiftedPositions.run(taken)
              }
            }
            moved.history = Number(q.landHistory.run().changes || 0)
            moved.plays = Number(q.landPlays.run().changes || 0)
            moved.positions = Number(q.landPositions.run().changes || 0)

            for (const rating of ratings) {
              const from = String(rating.fromId || '')
              const to = String(rating.toId || '')
              if (!from || !to || from === to) continue
              moved.ratings += Number(q.remapRating.run({ from, to }).changes || 0)
              q.dropRemappedRating.run(from)
            }
            if (ledger) {
              q.recordAnimeGroupLedger.run({
                json: JSON.stringify(ledger),
                now: new Date().toISOString()
              })
            }
            sql.exec(CLEAR_REGROUP_STAGING)
            sql.exec('COMMIT')
          } catch (error) {
            sql.exec('ROLLBACK')
            throw error
          }
        })
        return moved
      } catch (error) {
        return fail(error as Error)
      }
    },

    wholeShowRowsUnder(id) {
      try {
        const from = String(id)
        const split = new Set(
          q.remapSplitProfiles.all({ from }).map((row) => String((row as Row).profile_id))
        )
        const held = new Map<string, HeldSeason[]>()
        if (!split.size) return []
        for (const r of q.heldSeasons.all({ from })) {
          const row = r as Row
          const profileId = String(row.profile_id)
          if (!split.has(profileId)) continue
          const seasons = held.get(profileId) || []
          seasons.push({
            season: Number(row.season),
            episodes: Number(row.episodes),
            first: Number(row.first),
            last: Number(row.last)
          })
          held.set(profileId, seasons)
        }
        return [...held].map(([profileId, seasons]) => ({ profileId, seasons }))
      } catch (error) {
        return fail(error as Error)
      }
    },

    animeHistoryIds() {
      try {
        return q.animeHistoryIds.all().map((row) => String((row as Row).content_id))
      } catch (error) {
        return fail(error as Error)
      }
    },

    animeRowIds() {
      try {
        return q.animeRowIds.all().map((row) => String((row as Row).content_id))
      } catch (error) {
        return fail(error as Error)
      }
    },

    unmarkWatched(id, season, episode) {
      try {
        const seasonValue = Number.isFinite(season) ? (season as number) : null
        const episodeValue = Number.isFinite(episode) ? (episode as number) : null
        const key = `${String(id)}:${seasonValue ?? 'movie'}:${episodeValue ?? 'movie'}`
        // The plays go with it. This is somebody stating they have not seen
        // this after all, and a history that still listed the viewings would
        // contradict the badge they just cleared. It is the one thing that
        // removes from `plays` — playback only ever adds.
        return durable(() => {
          sql.exec('BEGIN')
          try {
            const removed = q.unwatch.run(currentProfileId, key).changes > 0
            q.deletePlays.run({
              profile: currentProfileId,
              id: String(id),
              season: seasonValue,
              episode: episodeValue
            })
            sql.exec('COMMIT')
            return removed
          } catch (error) {
            sql.exec('ROLLBACK')
            throw error
          }
        })
      } catch (error) {
        return fail(error as Error)
      }
    },

    history() {
      try {
        return q.history.all(currentProfileId).map((r) => {
          const row = r as Row
          return {
            ...parse<Partial<TrackedItem>>(row.metadata_json as string, {}),
            season: row.season as number | null,
            episode: row.episode as number | null,
            watchedAt: row.watched_at as string
          } as HistoryEntry
        })
      } catch (error) {
        return fail(error as Error)
      }
    },

    dislike(item, now = new Date()) {
      try {
        const value = normalizeTitle(item)
        durable(() =>
          q.dislike.run({
            profile: currentProfileId,
            id: value.id,
            type: value.type,
            title: value.title,
            poster: value.poster,
            json: JSON.stringify(value),
            now: now.toISOString()
          })
        )
        return value
      } catch (error) {
        return fail(error as Error)
      }
    },

    undislike(id) {
      try {
        return durable(() => q.undislike.run(currentProfileId, String(id)).changes > 0)
      } catch (error) {
        return fail(error as Error)
      }
    },

    isDisliked(id) {
      try {
        return Boolean(q.isDisliked.get(currentProfileId, String(id)))
      } catch (error) {
        return fail(error as Error)
      }
    },

    disliked() {
      try {
        return q.disliked
          .all(currentProfileId)
          .map((r) => parse<TrackedItem>((r as Row).metadata_json as string, {} as TrackedItem))
      } catch (error) {
        return fail(error as Error)
      }
    },

    preferredGenres(limit = 3) {
      // Weighted by what the person thought of each title, not by how many
      // times its genres appear. Before ratings existed this counted a film
      // somebody finished and resented exactly as heavily as one they loved,
      // which is how a genre nobody actually enjoys ends up leading the row.
      // An unrated title still weighs 1, so a library nobody has rated
      // produces precisely the old answer — see ratingWeight.
      const scores = db.ratings()
      const counts = new Map<string, number>()
      for (const item of db.history()) {
        const weight = ratingWeight(scores.get(String(item.id)))
        if (weight === 0) continue
        for (const genre of item.genres || []) {
          counts.set(genre, (counts.get(genre) || 0) + weight)
        }
      }
      return [...counts]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, limit)
        .map((x) => x[0])
    },

    // Below this many seconds in, there's nothing meaningful to resume —
    // saving (and later re-seeking to) the first few seconds would be a
    // worse experience than just starting fresh, since a tiny seek still
    // pays a real restart cost in compatibility mode.
    savePlaybackPosition(contentId, playback, positionSeconds, durationSeconds, volume) {
      try {
        const id = String(contentId)
        const season = Number.isFinite(playback?.season) ? (playback!.season as number) : null
        const episode = Number.isFinite(playback?.episode) ? (playback!.episode as number) : null
        const key = `${id}:${season ?? 'movie'}:${episode ?? 'movie'}`
        const nearStart = positionSeconds < 20
        // >=90% through reads as "finished" the same way the 80% auto-mark
        // (adapters.ts/PlaybackOverlay's own markWatchedNow) already treats
        // it as watched — once someone's essentially done, Play should
        // start the title over next time, not re-offer the last few
        // minutes of credits.
        const nearEnd =
          Number.isFinite(durationSeconds) &&
          (durationSeconds as number) > 0 &&
          positionSeconds / (durationSeconds as number) >= 0.9
        if (nearStart || nearEnd) {
          durable(() => q.clearPosition.run(currentProfileId, key))
          return
        }
        durable(() =>
          q.savePosition.run({
            profile: currentProfileId,
            key,
            id,
            season,
            episode,
            position: positionSeconds,
            duration:
              typeof durationSeconds === 'number' && Number.isFinite(durationSeconds)
                ? durationSeconds
                : null,
            // TWO different silences, deliberately mapped to the same NULL —
            // which the upsert's COALESCE reads as "leave any stored volume
            // standing":
            //
            //   omitted — the caller has no volume to offer and is saying
            //     nothing about it, so it must not wipe what the player wrote.
            //   zero — the player IS saying something: muted, right now. Mute
            //     is what people do for a minute, so the level worth resuming
            //     is the last audible one. Not silence, which would come back
            //     as a film playing with no sound and no visible reason; and
            //     not a reset to 100%, which would throw away the boost the
            //     title was actually being watched at — the one thing this
            //     column exists to remember.
            volume:
              typeof volume === 'number' && Number.isFinite(volume) && volume > 0 ? volume : null,
            now: new Date().toISOString()
          })
        )
      } catch {
        // Best-effort — a failed resume-position write must never surface
        // to the player; worst case, the next play just starts from 0.
      }
    },

    getPlaybackPosition(contentId, playback) {
      try {
        const season = Number.isFinite(playback?.season) ? (playback!.season as number) : null
        const episode = Number.isFinite(playback?.episode) ? (playback!.episode as number) : null
        const key = `${String(contentId)}:${season ?? 'movie'}:${episode ?? 'movie'}`
        const row = q.getPosition.get(currentProfileId, key) as Row | undefined
        if (!row) return null
        return {
          positionSeconds: row.position_seconds as number,
          durationSeconds: (row.duration_seconds as number | null) ?? null,
          volume: (row.volume as number | null) ?? null
        }
      } catch {
        return null
      }
    },

    // Same best-effort contract as the two above: an unreadable
    // positions table costs the grid its resume slivers, never the grid
    // itself, so a failure here is an empty list rather than a throw.
    listPlaybackPositions(contentId) {
      try {
        return (q.listPositions.all(currentProfileId, String(contentId)) as Row[]).map((row) => ({
          season: (row.season as number | null) ?? null,
          episode: (row.episode as number | null) ?? null,
          positionSeconds: row.position_seconds as number,
          durationSeconds: (row.duration_seconds as number | null) ?? null
        }))
      } catch {
        return []
      }
    },

    filmsInProgress() {
      try {
        return (q.filmsInProgress.all({ profile: currentProfileId }) as Row[]).map((row) => ({
          contentId: String(row.content_id),
          positionSeconds: row.position_seconds as number,
          durationSeconds: (row.duration_seconds as number | null) ?? null,
          updatedAt: String(row.updated_at)
        }))
      } catch {
        // Best-effort like the other bookmark reads: the row loses its
        // films, Home still paints.
        return []
      }
    },

    dismissContinue(id, now = new Date()) {
      try {
        if (!id) return
        durable(() => q.dismissContinue.run(currentProfileId, String(id), now.toISOString()))
      } catch (error) {
        return fail(error as Error)
      }
    },

    continueDismissals() {
      try {
        const map = new Map<string, string>()
        for (const row of q.continueDismissals.all(currentProfileId) as Row[]) {
          map.set(String(row.content_id), String(row.dismissed_at))
        }
        return map
      } catch {
        // Best-effort like the bookmark reads: a dismissed title showing
        // again is the worst of it.
        return new Map()
      }
    },

    abandonedContentIds(before) {
      try {
        return (q.abandoned.all(currentProfileId, String(before)) as Row[]).map((row) =>
          String(row.content_id)
        )
      } catch {
        // Best-effort, like every other read here: losing this signal
        // costs a slightly worse ranking, never a broken one.
        return []
      }
    },

    putCache<T>(
      key: string,
      payload: T,
      ttlMs: number,
      { durable: needsDurability = false }: { durable?: boolean } = {}
    ): void {
      try {
        const now = Date.now()
        const write = (): void => {
          q.putCache.run(key, JSON.stringify(payload), now + ttlMs, now)
        }
        if (needsDurability) durable(write)
        else write()
      } catch {
        // Cache writes are best-effort; a failure here must not surface to callers.
      }
    },

    putCacheBatch<T>(rows: Array<{ key: string; payload: T }>, ttlMs: number): void {
      // One transaction, not N implicit commits. DatabaseSync runs on the
      // main thread, so a caller looping putCache over hundreds of rows
      // (the TorBox library warm on the play click was the live case) is a
      // single uninterruptible block whose length is dominated by per-row
      // commit overhead; batched, the same warm is one commit. Same
      // best-effort contract as putCache — a rollback loses a cache warm,
      // never data.
      try {
        const now = Date.now()
        sql.exec('BEGIN')
        try {
          for (const row of rows) {
            q.putCache.run(row.key, JSON.stringify(row.payload), now + ttlMs, now)
          }
          sql.exec('COMMIT')
        } catch (error) {
          sql.exec('ROLLBACK')
          throw error
        }
      } catch {
        // Best-effort, same convention as putCache.
      }
    },

    getCache<T>(key: string, { allowExpired = false }: { allowExpired?: boolean } = {}): T | null {
      try {
        const row = q.getCache.get(key) as Row | undefined
        if (!row) return null
        const expiresAt = row.expires_at as number
        return allowExpired || expiresAt > Date.now()
          ? parse<T | null>(row.payload_json as string, null)
          : null
      } catch {
        return null
      }
    },

    deleteCache(key: string): void {
      try {
        q.deleteCache.run(key)
      } catch {
        // Best-effort, same convention as every other cache operation in
        // this file — a failed delete must not surface to callers.
      }
    },

    countCacheByPrefix(prefix: string): number {
      try {
        const row = q.countCacheByPrefix.get(likePrefix(prefix), Date.now()) as
          { n: number } | undefined
        return Number(row?.n ?? 0)
      } catch {
        return 0
      }
    },

    deleteCacheByPrefix(prefix: string): number {
      try {
        return Number(q.deleteCacheByPrefix.run(likePrefix(prefix)).changes)
      } catch {
        return 0
      }
    },

    pruneExpiredCache(now = Date.now()) {
      // Reclaims rows nothing has read in a long time. `catalog_cache` had no
      // eviction at all before this — every distinct key (a stream resolution,
      // a title's metadata, a TVDB mapping, ...) accumulated forever, for the
      // life of the install; a real user's database, inspected for the anime
      // catalog audit this fixes, already carried 298 expired rows with entire
      // categories (every related:v1:anime:*, meta:v3:anime:*, tmdb:season:*
      // entry) 100% expired and never reclaimed.
      //
      // NOT `WHERE expires_at < now` — getCache's `allowExpired: true` callers
      // (catalogData, metadata, similarTitles, localSimilar, relatedAnime, the
      // TorBox stream-resolve cache, Simkl's watched-history cache — eight
      // sites in total) deliberately serve an EXPIRED row as an emergency
      // fallback when a live refresh fails, e.g. the network is down right
      // when the app starts. Deleting a row the instant it expires would
      // quietly disarm that fallback for anyone who restarts between a normal
      // TTL lapse and their next successful refresh — turning "offline, but
      // here's the last good answer" into "offline, here's nothing." The grace
      // window below is generous specifically so that still works: it only
      // reclaims rows that have been unrefreshed for a full month, well past
      // every TTL in this app (the longest, the Kitsu/TMDB id-mapping caches,
      // is itself 30 days) and past any realistic length of time offline.
      const CACHE_PRUNE_GRACE_MS = 30 * 24 * 60 * 60 * 1000
      try {
        const result = sql
          .prepare('DELETE FROM catalog_cache WHERE expires_at < ?')
          .run(now - CACHE_PRUNE_GRACE_MS)
        return Number(result.changes)
      } catch {
        // Best-effort, same convention as every other cache operation in this
        // file — a failed prune costs disk space and nothing else.
        return 0
      }
    },

    indexRefreshFromMetadata(kind, item, now = Date.now()) {
      const id = String(item?.id || '')
      if (!id) return
      const counts = indexEpisodeCounts(item, now)
      const title = String(item.title || '').trim()
      try {
        // The artwork the other way round from the title: the row's own
        // wins, and the resolve's only fills a blank. A row a watchlist pull
        // wrote has a name and a year and no art, and a crawl that never
        // lists the title would leave it a blank tile in every grid.
        sql
          .prepare(
            `UPDATE catalog_index SET
               title=COALESCE(NULLIF(@title,''),title),
               title_sort=COALESCE(NULLIF(@titleSort,''),title_sort),
               title_key=COALESCE(NULLIF(@titleKey,''),title_key),
               poster=COALESCE(NULLIF(poster,''),NULLIF(@poster,''),poster),
               background=COALESCE(NULLIF(background,''),NULLIF(@background,''),background),
               logo=COALESCE(NULLIF(logo,''),NULLIF(@logo,''),logo),
               total_seasons=COALESCE(@totalSeasons,total_seasons),
               total_episodes=COALESCE(@totalEpisodes,total_episodes),
               aired_episodes=COALESCE(@airedEpisodes,aired_episodes),
               updated_at=@now
             WHERE id=@id AND kind=@kind`
          )
          .run({
            id,
            kind,
            title,
            titleSort: title ? titleSortKey(title) : '',
            titleKey: title ? comparableTitle(title) : '',
            poster: String(item.poster || '').trim(),
            background: String(item.background || '').trim(),
            logo: String(item.logo || '').trim(),
            totalSeasons: counts.totalSeasons,
            totalEpisodes: counts.totalEpisodes,
            airedEpisodes: counts.airedEpisodes,
            now
          })
      } catch (error) {
        logError('index:refresh-metadata', error)
      }
    },

    indexRefreshAiredCount(kind, item, now = Date.now()) {
      const id = String(item?.id || '')
      if (!id) return
      const { airedEpisodes } = indexEpisodeCounts(item, now)
      if (airedEpisodes === null) return
      try {
        sql
          .prepare(
            `UPDATE catalog_index SET aired_episodes=@airedEpisodes, updated_at=@now
             WHERE id=@id AND kind=@kind AND aired_episodes IS NOT @airedEpisodes`
          )
          .run({ id, kind, airedEpisodes, now })
      } catch (error) {
        logError('index:refresh-aired', error)
      }
    },
    indexUpsert(kind, items, { source = '', rankBase = 0, ranks, now = Date.now() } = {}) {
      if (!items.length) return true
      try {
        sql.exec('BEGIN')
        try {
          items.forEach((item, offset) => {
            const id = String(item?.id || '')
            // An idless entry is what a malformed source record normalizes
            // to (see normalizeMeta) — it can never be routed to, opened or
            // played, so it must not take a row.
            if (!id) return
            const counts = indexEpisodeCounts(item, now)
            q.indexPut.run({
              id,
              kind,
              title: String(item.title || ''),
              titleSort: titleSortKey(item.title),
              titleKey: comparableTitle(String(item.title || '')),
              year: parseYear(item.year) ?? null,
              rating: parseRating(item.rating) ?? null,
              runtime: parseRuntimeMinutes(item.runtime) ?? null,
              status: String(item.status || ''),
              poster: String(item.poster || ''),
              background: String(item.background || ''),
              logo: String(item.logo || ''),
              description: String(item.description || ''),
              // Prefer the normalizer's own combined totals when it supplied
              // them (grouped anime), and otherwise derive from the episode
              // positions this item still carries — the SAME precedence the
              // browse grid's seasonEpisodeCounts already applies. Deriving
              // it once here is what lets the index drop `videos` entirely.
              totalSeasons: counts.totalSeasons,
              totalEpisodes: counts.totalEpisodes,
              airedEpisodes: counts.airedEpisodes,
              simklId: item.simklId != null ? String(item.simklId) : null,
              groupedIds: item.groupedIds?.length ? JSON.stringify(item.groupedIds) : null,
              // Null, never '', so a source without dates cannot erase one
              // (the COALESCE in the upsert). What the Home cards read to
              // say "Releases 12 Mar" instead of offering Play on a title
              // that is not out yet — see titleUnreleased in the renderer.
              releaseDate: item.releaseDate ? String(item.releaseDate) : null,
              rank: ranks?.[offset] ?? rankBase + offset,
              source,
              now
            })
            q.indexClearGenres.run(id, kind)
            for (const genre of item.genres || []) {
              const name = String(genre || '').trim()
              if (name) q.indexPutGenre.run(id, kind, name)
            }
          })
          sql.exec('COMMIT')
        } catch (error) {
          sql.exec('ROLLBACK')
          throw error
        }
        return true
      } catch {
        // Best-effort, like every other cache write here. A failed index
        // write costs this crawl's contribution and nothing else — the rows
        // already in the index are untouched, and the next crawl retries.
        // The FALSE return is for the one caller that advances a durable
        // bookmark: reporting rows as added while the transaction rolled
        // back would skip them forever.
        return false
      }
    },

    indexCount(kind) {
      try {
        return Number((q.indexCount.get(kind) as Row | undefined)?.n ?? 0)
      } catch {
        return 0
      }
    },

    indexList(kind, limit, offset = 0) {
      try {
        return (q.indexList.all(kind, limit, offset) as Row[]).map((row) =>
          indexRowToItem(row, kind, splitGenres(row.genres))
        )
      } catch {
        return []
      }
    },

    indexByIds(ids, laterSeasons) {
      // Chunked: SQLite's bound-parameter ceiling is generous but a
      // watched-history id list is unbounded in principle, and 400 per
      // statement keeps every statement comfortably small.
      //
      // completedIds rides along for the same reason indexQuery carries
      // it: these rows come back with no episode data (the index stores
      // none), so `completed` is only derivable HERE, where the SQL can
      // join watch history against aired counts. Without it, every
      // id-fetched show read as un-completed and My Stuff's completed
      // badges and hideCompleted preference quietly broke.
      // Kept with each row's rank so the answer comes back in the crawl's
      // own order (ORDER BY rank, id — the Trending sort the browse grid
      // uses), across chunks, not in whatever order SQLite found the ids.
      // A grid built from these rows — the library page's Planned filter
      // — shows Trending by leaving that order alone.
      const ranked: { item: CatalogItem; rank: number }[] = []
      const completedIds: string[] = []
      const completedByKind: Partial<Record<MediaKind, string[]>> = {}
      const ordered = (): CatalogItem[] =>
        ranked
          .sort(
            (a, b) =>
              a.rank - b.rank || (a.item.id < b.item.id ? -1 : a.item.id > b.item.id ? 1 : 0)
          )
          .map((entry) => entry.item)
      try {
        for (let start = 0; start < ids.length; start += 400) {
          const chunk = ids.slice(start, start + 400).filter((id) => typeof id === 'string')
          if (!chunk.length) continue
          // Named parameters throughout: COMPLETED_SQL binds @profile,
          // and one statement cannot mix ?-positional with named.
          const params: Record<string, string> = { profile: currentProfileId }
          chunk.forEach((id, i) => {
            params[`id${i}`] = id
          })
          const marks = chunk.map((_, i) => `@id${i}`).join(',')
          const rows = sql
            .prepare(
              `SELECT id,kind,title,year,rating,runtime_min,status,poster,background,logo,description,
                      total_seasons,total_episodes,aired_episodes,simkl_id,grouped_ids,release_date,rank,
                      (SELECT group_concat(genre, char(31)) FROM catalog_index_genre g
                        WHERE g.id = catalog_index.id AND g.kind = catalog_index.kind) AS genres,
                      ${COMPLETED_SQL} AS completed
               FROM catalog_index WHERE id IN (${marks})`
            )
            .all(params) as Row[]
          for (const row of rows) {
            const rank = Number(row.rank)
            ranked.push({
              item: indexRowToItem(row, String(row.kind) as MediaKind, splitGenres(row.genres)),
              rank: Number.isFinite(rank) ? rank : Number.MAX_SAFE_INTEGER
            })
            if (rowCompleted(row, laterSeasons)) {
              completedIds.push(String(row.id))
              const rowKind = String(row.kind) as MediaKind
              ;(completedByKind[rowKind] ??= []).push(String(row.id))
            }
          }
        }
        return { items: ordered(), completedIds, completedByKind }
      } catch (error) {
        // Same reasoning as indexQuery: an empty answer here renders as
        // "you have nothing tracked", which is a claim — log it.
        logError('catalog:index:by-ids', error)
        return { items: ordered(), completedIds, completedByKind }
      }
    },

    indexMaxRank(kind) {
      try {
        const row = sql
          .prepare('SELECT MAX(rank) AS r FROM catalog_index WHERE kind = ?')
          .get(kind) as Row | undefined
        const value = Number(row?.r)
        return Number.isFinite(value) ? value : 0
      } catch {
        // Zero makes the caller fall back to its own offset-derived
        // floor — depth may interleave a little, nothing is lost.
        return 0
      }
    },

    indexHasRow(kind, id) {
      try {
        return Boolean(
          sql.prepare('SELECT 1 FROM catalog_index WHERE kind = ? AND id = ?').get(kind, id)
        )
      } catch (error) {
        logError('catalog:index:has-row', error)
        return null
      }
    },

    indexExistingIds(kind, ids) {
      const found = new Set<string>()
      try {
        for (let start = 0; start < ids.length; start += 400) {
          const chunk = ids.slice(start, start + 400).filter((id) => typeof id === 'string')
          if (!chunk.length) continue
          const marks = chunk.map(() => '?').join(',')
          const rows = sql
            .prepare(`SELECT id FROM catalog_index WHERE kind = ? AND id IN (${marks})`)
            .all(kind, ...chunk) as Row[]
          for (const row of rows) found.add(String(row.id))
        }
        // A grouped SIBLING exists too, under its canonical row. The
        // grouping pass removes sibling rows and records their ids only
        // in grouped_ids, so an id-column check alone would call a
        // returning franchise season "new" and insert it as a separate
        // ungrouped title beside its own franchise — permanently, since
        // the skip rule then protects the duplicate. One pass over the
        // grouped rows closes that door.
        const requested = new Set(ids)
        const groupedRows = sql
          .prepare(
            `SELECT grouped_ids FROM catalog_index WHERE kind = ? AND grouped_ids IS NOT NULL`
          )
          .all(kind) as Row[]
        for (const row of groupedRows) {
          const members = parse<string[]>(String(row.grouped_ids), [])
          for (const member of members) {
            if (requested.has(String(member))) found.add(String(member))
          }
        }
      } catch (error) {
        // NULL, not "everything exists". Fail-closed-as-full-set had the
        // right instinct (never re-upsert what the grouping pass curated)
        // but the wrong consequence: the deep scan would add nothing and
        // still advance its durable bookmark past the whole chunk,
        // permanently skipping those titles. Null says "I could not
        // answer" — the caller halts, and the next pass retries.
        logError('catalog:index:existing', error)
        return null
      }
      return found
    },

    indexQuery(query, laterSeasons) {
      // Built and prepared per call rather than kept in `q`, because the
      // shape genuinely varies: eight optional filters is 256 combinations,
      // and precompiling them all to avoid one prepare on a keystroke-driven
      // path would be the wrong trade.
      try {
        // One `where` for both statements, so `total` counts exactly the rows
        // the pages are cut from.
        const where = indexWhere(query, currentProfileId, laterSeasons)
        const limit = Math.max(0, Math.min(query.limit ?? 60, 500))
        const offset = Math.max(0, query.offset ?? 0)
        const total = Number(
          (
            sql
              .prepare(`SELECT COUNT(*) AS n FROM catalog_index WHERE ${where.sql}`)
              .get(where.values) as Row | undefined
          )?.n ?? 0
        )
        const rows = sql
          .prepare(
            `SELECT id,kind,title,year,rating,runtime_min,status,poster,background,logo,description,
                    total_seasons,total_episodes,aired_episodes,simkl_id,grouped_ids,release_date,
                    (SELECT group_concat(genre, char(31)) FROM catalog_index_genre g
                      WHERE g.id = catalog_index.id AND g.kind = catalog_index.kind) AS genres,
                    ${COMPLETED_SQL} AS completed
             FROM catalog_index WHERE ${where.sql} ${indexOrderBy(query.sort)}
             LIMIT @limit OFFSET @offset`
          )
          .all({ ...where.values, profile: currentProfileId, limit, offset }) as Row[]
        return {
          items: rows.map((row) => indexRowToItem(row, query.kind, splitGenres(row.genres))),
          total,
          completedIds: rows
            .filter((row) => rowCompleted(row, laterSeasons))
            .map((row) => String(row.id))
        }
      } catch (error) {
        // LOGGED, unlike every other catch in this file, and deliberately so.
        // The rest guard operations whose failure shows up another way — a
        // cache miss refetches, a failed write is retried. This one returns an
        // empty page, which the grid renders as "nothing matches your filter":
        // a broken query and a genuinely empty result look identical to the
        // person AND to the next developer. That is not hypothetical — a
        // parameter-binding bug during this work produced exactly that, an
        // empty grid with nothing anywhere saying why.
        //
        // Still returns rather than throws: an empty grid is survivable, a
        // blank window is not.
        logError('catalog:index:query', error)
        return { items: [], total: 0, completedIds: [] }
      }
    },

    indexSearch(kind, query, limit = 100, laterSeasons, onlyLaterSeasons = false) {
      // Matched against title_key, the title in the query's own form
      // (comparableTitle, migration 5): lowercased, diacritics folded,
      // punctuation flattened to spaces — so "amelie" finds "Amélie",
      // "spider man" IS "Spider-Man", and SQLite's ASCII-only LIKE never
      // has to think about case. Not title_sort, which keeps punctuation
      // for the A–Z sort and would file that exact match as a mere
      // substring. Every word must appear, in any order — "yoga
      // foundations" finds "Foundations of Yoga" — and the tokens are
      // letters and digits only, so neither LIKE wildcard can reach the
      // pattern.
      //
      // The ORDER BY is a coarse cut, not the final order: it keeps an
      // exact or leading match inside the LIMIT however many other titles
      // merely contain the words, and the caller re-ranks the survivors
      // with titleMatchRank alongside whatever a provider returned. That
      // only works because both sides of the comparison are in the same
      // form — which is the whole reason the column exists.
      const tokens = searchTokens(query)
      if (!tokens.length) return []
      // Nothing is a later season while nothing is grouped.
      if (onlyLaterSeasons && (kind !== 'anime' || !laterSeasons?.size)) return []
      try {
        const values: Record<string, SQLInputValue> = {
          kind,
          limit: Math.max(0, Math.min(limit, 500)),
          exact: tokens.join(' '),
          leading: `${tokens.join(' ')}%`,
          word: `% ${tokens.join(' ')}%`
        }
        const clauses = tokens.map((token, i) => {
          values[`t${i}`] = `%${token}%`
          return `title_key LIKE @t${i}`
        })
        // A later season is found as its show, not as a result of its own:
        // the same rows the grid leaves out (LATER_SEASON_SQL), left out
        // before the LIMIT so they take no place another title could have.
        // Asked for on their own (ONLY_LATER_SEASON_SQL), under a limit of
        // their own, they are what the caller folds into their shows.
        if (kind === 'anime' && laterSeasons?.size) {
          clauses.push(onlyLaterSeasons ? ONLY_LATER_SEASON_SQL : LATER_SEASON_SQL)
          values.laterSeasons = JSON.stringify([...laterSeasons.keys()])
        }
        const rows = sql
          .prepare(
            `SELECT id,kind,title,year,rating,runtime_min,status,poster,background,logo,description,
                    total_seasons,total_episodes,simkl_id,grouped_ids,release_date,
                    (SELECT group_concat(genre, char(31)) FROM catalog_index_genre g
                      WHERE g.id = catalog_index.id AND g.kind = catalog_index.kind) AS genres
             FROM catalog_index
             WHERE kind = @kind AND ${clauses.join(' AND ')}
             ORDER BY CASE
                        WHEN title_key = @exact THEN 0
                        WHEN title_key LIKE @leading THEN 1
                        WHEN title_key LIKE @word THEN 2
                        ELSE 3
                      END, rank, id
             LIMIT @limit`
          )
          .all(values) as Row[]
        return rows.map((row) => indexRowToItem(row, kind, splitGenres(row.genres)))
      } catch (error) {
        // Logged for the same reason indexQuery logs: an empty answer here
        // reads as "nothing is called that", which is a claim.
        logError('catalog:index:search', error)
        return []
      }
    },

    indexFacets(kind) {
      // Ordering matches what the dropdowns already did over the loaded
      // array: genres and statuses by localeCompare, years newest first.
      // localeCompare is applied here in JS rather than by SQL for the same
      // reason indexOrderBy documents — SQLite has no locale-aware
      // collation — and it is affordable here because a facet list is
      // dozens of values, not tens of thousands of rows.
      try {
        const genres = (q.facetGenres.all(kind) as Row[]).map((row) => String(row.genre))
        const years = (q.facetYears.all(kind) as Row[]).map((row) => Number(row.year))
        const statuses = (q.facetStatuses.all(kind) as Row[]).map((row) => String(row.status))
        return {
          genres: genres.sort((a, b) => a.localeCompare(b)),
          years,
          statuses: statuses.sort((a, b) => a.localeCompare(b))
        }
      } catch (error) {
        // Same reasoning as indexQuery: empty facets read as "this library
        // has no genres", which is a claim, not an absence.
        logError('catalog:index:facets', error)
        return { genres: [], years: [], statuses: [] }
      }
    },

    indexBackfillCandidates() {
      try {
        // MAX skips the NULLs a rating contributes, so an id that is also
        // tracked or watched takes its kind and title from that row.
        const rows = sql
          .prepare(
            `SELECT id, MAX(type) AS type, MAX(title) AS title FROM (
               SELECT content_id AS id, type, title FROM tracked
               UNION ALL SELECT content_id, type, title FROM watch_history
               UNION ALL SELECT content_id, type, title FROM disliked
               UNION ALL SELECT content_id, NULL, NULL FROM ratings
             ) WHERE id NOT IN (SELECT id FROM catalog_index)
             GROUP BY id ORDER BY id`
          )
          .all() as Row[]
        return rows.map((row) => ({
          id: String(row.id),
          type: row.type == null ? null : String(row.type),
          title: row.title == null ? null : String(row.title)
        }))
      } catch (error) {
        logError('catalog:index:backfill-candidates', error)
        return null
      }
    },

    trackedUpdates(details, now = new Date()) {
      try {
        const byId = new Map(details.map((x) => [String(x.id), x]))
        const updates: TrackedUpdate[] = []
        for (const r of q.trackedRows.all(currentProfileId)) {
          const row = r as Row
          const tracked = parse<TrackedItem>(row.metadata_json as string, {} as TrackedItem)
          const detail = byId.get(String(row.content_id))
          if (!detail) continue

          const watchedRow = q.lastEpisode.get(currentProfileId, row.content_id as string) as
            Row | undefined
          const watched = toEpisodePosition(watchedRow)
          const baseline: EpisodePosition = {
            season: (row.baseline_season as number) || 0,
            episode: (row.baseline_episode as number) || 0
          }
          const last = compareEpisode(watched, baseline) >= 0 ? watched : baseline

          const released = ((detail.videos as EpisodeLike[] | undefined) || []).filter(
            (v) => airedAt(v, now) && compareEpisode(episodePosition(v), last) > 0
          )
          if (released.length) {
            updates.push({
              ...tracked,
              newEpisodeCount: released.length,
              latestEpisode: released.at(-1) as Episode
            })
          }
        }
        return updates
      } catch (error) {
        return fail(error as Error)
      }
    },

    close() {
      sql.close()
    },

    filename
  }

  return db
}
