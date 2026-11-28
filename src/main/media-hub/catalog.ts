// Ported from r3v07v3r-media-hub's src/main.cjs — the catalog-domain
// functions (aggregating/caching the Simkl/Kitsu/Cinemeta movie, series and
// anime catalogs, metadata lookup, search, "related titles", and TMDB
// connect/disconnect). Every fallback/cache-staleness path from the
// original is preserved exactly: catalogData's try-primary-source →
// Cinemeta-fallback (non-anime only) → stale-cache → rethrow chain,
// metadata's try-live → stale-catalog-entry (+ Simkl episode refetch for
// series) fallback, and relatedAnime/similarTitles' try → log → stale-cache
// fallback. Do not simplify or drop any of these branches without
// re-auditing against the source app.
//
// One thing here is deliberately NOT a 1:1 port any more: "related
// titles". The original resolved a movie's TMDB collection — its
// franchise — which meant the Similar panel offered you the sequel to
// the film you were already looking at, and offered nothing at all for
// the majority of films that belong to no collection, for series, or for
// anyone without a TMDB key. See similarTitles below for what it does
// instead, and why the franchise lookup is still here doing the opposite
// job.

import type {
  CatalogFacets,
  CatalogItem,
  CatalogListing,
  CatalogQuery,
  CatalogQueryResult,
  ConnectResult,
  DeepScanEvent,
  CatalogByIdsResult,
  CatalogSearchResult,
  DeepScanReport,
  Episode,
  MediaKind,
  PersonCreditsResult,
  TitleCollectionResult
} from '../../shared/media-hub/types'
import { MEDIA_HUB_CHANNELS } from '../../shared/media-hub/ipc-channels'
import { notifyLibraryChanged, sendToRenderer } from './rendererBridge'
import { indexTitleIfMissing, planDeepScanBatch } from './deepScanRules'
import { sanitizeDaemonTitleRow } from '../../shared/lancache/titleSync'
import { fetchJson, type FetchScheduling, type HttpError } from './httpClient'
import { logError } from './logger'
import { getDatabase } from './dbState'
import { kitsuHedged, kitsuRelationships, seedKitsuMappings } from './kitsuReads'
import { imdbIdForTmdb, tmdbIdForImdb } from './tmdbIds'
import { anilistIdForKitsu } from './anilist'
import { handle } from './ipcGuard'
import { simklPublicRequest } from './simklClient'
import { isValidCatalogKind } from './security'
import {
  encrypt,
  readSettings,
  simklCredentials,
  tmdbCredentials,
  writeSettings
} from './settingsStore'
import {
  dedupeCatalog,
  disambiguateVideos,
  filterAnimeRelationships,
  mergeCatalogSources,
  normalizeKitsuAnime,
  normalizeMeta,
  normalizeSimklCatalog,
  normalizeTmdbTitle,
  type RawApiPayload
} from './core'
import { isLikelyFranchiseSibling, rankSimilarTitles } from '../../shared/media-hub/catalog-logic'
import { mergeSearchResults, settleProvider } from '../../shared/media-hub/titleSearch'
import { coalesce, coalesceScope, PRIORITY_RANK, type TaskPriority } from './taskScheduler'
import {
  ANIME_GROUPED_KEY,
  animeGroupingMovedOn,
  buildGroupedAnimeVideos,
  foldLaterSeasons,
  groupAnimeCatalog,
  groupedIdsFor,
  invalidateAnimeGroupIndex,
  kitsuRealEpisodes,
  groupedVideosAreComplete,
  laterSeasons,
  laterSeasonOf,
  withCurrentShowTotals
} from './animeSeasons'
import { keepAnimeHistoryWithShows } from './animeSyncRepair'
import { omdbRottenTomatoesRating } from './omdb'
import { withUpcomingEpisodes } from './episodeAiring'
import { titleCredits, titlesFeaturing } from './credits'
import { invalidateSearchPool, searchByCredits } from './searchPool'
import { titleCollection } from './collection'
import { contentRating } from './contentRating'
import { watchRegion } from './watchProviders'
import { metaCacheKey } from './titleNames'
import { withAnilistArtwork, withAnilistArtworkOne } from './animeArtwork'

/**
 * Cinemeta answers on two hosts with the same ids. v3 first, as it always
 * was; cinemeta-live is asked only when v3 could not be reached at all.
 * Not hypothetical: Cloudflare's family resolver (1.1.1.3) answers v3 with
 * 0.0.0.0 while letting cinemeta-live through, and every series then lost
 * its episode list to the no-episodes stand-in in resolveMetadata. A host
 * that ANSWERED (a 404, a 500) is not retried — the other serves the same
 * data and would say the same. cinemeta-live redirects catalog paths to
 * cinemeta-catalogs.strem.io, and search back to v3, so search gains
 * nothing from the second host; everything else does.
 */
const CINEMETA_HOSTS = ['https://v3-cinemeta.strem.io', 'https://cinemeta-live.strem.io'] as const
let cinemetaFallbackLogged = false

/**
 * `firstHostOnly` is for search: cinemeta-live sends it back to v3, so the
 * second attempt only waits on the host that just failed a second time.
 */
async function cinemetaJson<T>(
  path: string,
  scheduling: FetchScheduling,
  { firstHostOnly = false }: { firstHostOnly?: boolean } = {}
): Promise<T> {
  try {
    return await fetchJson<T>(`${CINEMETA_HOSTS[0]}${path}`, {}, scheduling)
  } catch (error) {
    if ((error as HttpError).status || firstHostOnly) throw error
    // Once per run: a blocked host fails every page of every sweep.
    if (!cinemetaFallbackLogged) {
      cinemetaFallbackLogged = true
      logError('cinemeta:fallback-host', error)
    }
    return fetchJson<T>(`${CINEMETA_HOSTS[1]}${path}`, {}, scheduling)
  }
}

const catalogPaths: Record<'movie' | 'series', string> = {
  movie: '/catalog/movie/top.json',
  series: '/catalog/series/top.json'
}

/**
 * Simkl's trending feeds, newest window first. Confirmed live: these three
 * spans are all that exist (`year` and `all` are 404s), each returns
 * exactly 500 entries, and the pages overlap heavily — week and month
 * together dedupe to 559 unique movies, which is the whole movie library
 * this app used to have and is why it felt small. Adding `today` takes
 * that to 669; there is no fourth feed to add.
 */
const SIMKL_TRENDING_SPANS = ['today', 'week', 'month'] as const

/**
 * How many pages of Cinemeta's top catalog to walk per kind, beyond the
 * first. With CINEMETA_PAGE_SIZE below, 39 + 1 pages is 2,000 titles per
 * kind.
 *
 * This is the source that actually makes the library big: Simkl's own
 * feeds are capped at the ~600 unique titles above no matter how they are
 * combined. Cinemeta is Stremio's catalog addon and is already this app's
 * metadata source for every movie and series, so nothing new is being
 * depended on — only more of what is already there, via the addon
 * protocol's `skip=` pagination.
 *
 * Was 12, which — with the page-size bug below — was 649 unique series.
 * The ceiling is not upstream: probed live, the movie catalog still
 * returns full pages past `skip=20000` and series past `skip=10000`, so
 * even at 40 pages this reads roughly the first tenth of what Cinemeta
 * will serve. What bounds it is the shape of the cache, not the API. This
 * catalog is ONE row and one IPC payload per kind, and series is the
 * expensive kind: ~2.6KB of episode positions per entry against a movie's
 * ~0.7KB.
 *
 * Measured end-to-end against the live catalog, walking exactly what this
 * constant now generates: the series crawl goes from 649 titles / 4.04MB
 * to 1,999 titles / 5.20MB — 3.1x the titles for 1.3x the bytes. That
 * trade only exists because `lightweight` (see normalizeMeta) took the
 * per-episode prose out first; without it the same crawl is 12.12MB.
 * Going deeper again means paging the catalog rather than turning this
 * number up.
 *
 * Request cost is not the constraint either — 40 per kind, six-hourly, at
 * `maintenance`, through a cinemeta lane that allows 4 at a time with an
 * 80ms gap.
 *
 * Every page is fetched independently and a failed page contributes
 * nothing rather than failing the catalog (see cinemetaPages). That
 * matters beyond ordinary robustness: it means the worst case for this
 * whole expansion is the library staying exactly the size it is today.
 */
const CINEMETA_EXTRA_PAGES = 39

/**
 * The number of entries one Cinemeta catalog page actually returns, and so
 * the stride between consecutive `skip=` offsets.
 *
 * This was 100, which was simply wrong about the upstream: Cinemeta serves
 * 50. Verified against the live endpoint — `skip=0`, `skip=50` and
 * `skip=100` each return 50 metas, and the 50 at `skip=50` appear in
 * NEITHER of the other two. Striding by 100 therefore fetched half the
 * catalog and silently skipped the other half, one 50-title block at a
 * time, all the way down. Nothing surfaced it because a short page is
 * indistinguishable from a deep one here: every page is a valid response
 * of the expected shape, so there was no error to log and no gap to see.
 *
 * Consequence of the fix on its own: the same 13 requests that were
 * returning 650 titles out of the first 1,300 slots now return 650
 * contiguous ones. The depth above is what turns that into more titles.
 */
const CINEMETA_PAGE_SIZE = 50

const CATALOG_TTL_MS = 6 * 60 * 60 * 1000

/**
 * STAGE 4: how many titles per kind cross the IPC boundary to the
 * renderer. Applied at the catalog:list HANDLER, not inside
 * catalogListing — main-side consumers (home:personalized's ranking,
 * the crawl, index seeding) keep the full blob in-process.
 *
 * The blob is popularity/trending-ordered by construction (Simkl
 * trending first, then Cinemeta's top pages in order; Kitsu by
 * popularity rank), so the head IS the candidate pool: the rails, the
 * mood browser and the hero fallback only ever rank a top slice, and a
 * thousand is deeper than any of them reach. Everything that needs a
 * title REGARDLESS of popularity — the browse grid, My Stuff's tabs,
 * the Planned row — reads the index (catalog:query / catalog:byIds)
 * since stage 3/4 and never sees this bound.
 */
const CANDIDATE_POOL_LIMIT = 1000

/**
 * STAGE 5: the user-triggered deep scan, one chunk per press.
 *
 * The standing crawl's depth is bounded by the shape of the cache blob
 * (CINEMETA_EXTRA_PAGES' own comment: roughly a tenth of what Cinemeta
 * serves). The deep scan escapes that bound the only honest way: it
 * writes THE INDEX ONLY. The blob, the cache row, the pool and the
 * renderer's memory never grow — the browse grid, search, filters and
 * the exact totals (all index-backed since stage 3) are what get
 * deeper.
 */
const DEEP_SCAN_CINEMETA_PAGES = 40
const DEEP_SCAN_KITSU_PAGES = 50
const KITSU_PAGE_SIZE = 20
const DEEP_SCAN_OFFSET_KEY = 'deepscan:v1'
/** How long a persisted `exhausted` short-circuits further presses. The
 *  upstream catalogs do grow, so exhaustion is a fact with a shelf life —
 *  a day keeps repeated presses from re-walking 40 pages of nothing while
 *  still letting next week's press discover next week's titles. */
const EXHAUSTED_RECHECK_MS = 24 * 60 * 60 * 1000
/** Effectively forever — the offset is a bookmark, not a cache. */
const DEEP_SCAN_STATE_TTL_MS = 10 * 365 * 24 * 60 * 60 * 1000

/**
 * How deep into Kitsu's popularity ranking the anime crawl walks, in
 * titles. Pages are 20 each, so this is 100 requests.
 *
 * This was 1000, set when the crawl paced itself with a sleep between
 * every batch of five and ran on the response path of catalog:list — at
 * which point going deeper meant a longer wait for the person who opened
 * the app. Neither is true now: the pages are paced by the kitsu lane
 * alongside every other Kitsu caller, and the six-hourly refresh job
 * (backgroundJobs.ts) fetches them at `maintenance` before the cache
 * expires, so depth costs background time rather than anyone's page load.
 */
const ANIME_CATALOG_DEPTH = 2000

/**
 * Which raw anime catalog is current. Bumped every time one is written, so
 * a grouping pass can tell whether the catalog it started from is still
 * the one on disk by the time it finishes — see startAnimeGrouping.
 */
let animeCatalogGeneration = 0
/** The in-flight grouping pass, and the catalog it is grouping. */
let animeGrouping: { generation: number; promise: Promise<unknown> } | null = null
/** A catalog that arrived while a pass was already running, waiting for
 *  its own turn. Only the newest is worth keeping. */
let animeGroupingPending: CatalogItem[] | null = null

/**
 * A crawled anime catalog waiting for its grouping pass while the grouped
 * one before it is still served (see catalogListing). Cleared when the pass
 * writes its result; still there on the next launch when the app was quit
 * mid-pass, which is how that launch knows to group it.
 */
const ANIME_RAW_CATALOG_KEY = 'catalog:v2:anime:raw'

/**
 * Grouping the full Kitsu crawl costs roughly one enrichment request per
 * title, plus a second relationship pass for every title without a TVDB
 * mapping. That is valuable catalog hygiene and it is also the single
 * largest piece of background work this app does, so it runs at
 * `maintenance` — the tier that stands down for anything anyone is
 * waiting on, and that is suspended outright during playback.
 *
 * It no longer needs a timer of its own to stay off the critical path.
 * The tier is what keeps it off now: catalog:list's own requests outrank
 * it, so it simply is not dispatched until they are done. A fixed 15s
 * delay could only ever guess at when that moment was.
 *
 * Deliberately NOT coalesce(): a pass takes minutes, and a refresh that
 * lands inside one wants its OWN items grouped, not a share of the result
 * of grouping the previous catalog. Joining would have been worse than a
 * wasted request — the joining caller would then write that older,
 * already-superseded result straight over the newer catalog it had just
 * cached. So a second caller waits its turn instead, and the write is
 * guarded by the generation it started from either way.
 */
function startAnimeGrouping(items: CatalogItem[]): void {
  if (items.length < 2) return
  const generation = ++animeCatalogGeneration
  if (animeGrouping) {
    // A pass is already running against an older catalog. Starting a
    // second full enrichment pass alongside it would double the largest
    // piece of background work in the app; queue this one instead. Only
    // the newest waiting catalog is worth keeping.
    animeGroupingPending = items
    return
  }
  runAnimeGrouping(items, generation)
}

function runAnimeGrouping(items: CatalogItem[], generation: number): void {
  const promise = groupAnimeCatalog(items, 'maintenance')
    .then((grouped) => {
      // The ungrouped catalog is already cached and usable. Replacing it
      // only after the whole enrichment pass succeeds avoids ever leaving
      // a partial catalog in the cache.
      //
      // And only if it is still the same catalog: a refresh may have
      // landed during the minutes this took, in which case what is on
      // disk is NEWER than what was just grouped, and writing this would
      // silently roll it back.
      if (!grouped.length || generation !== animeCatalogGeneration) return
      getDatabase().putCache('catalog:v2:anime', grouped, CATALOG_TTL_MS)
      invalidateSearchPool('anime')
      getDatabase().putCache(ANIME_GROUPED_KEY, true, CATALOG_TTL_MS)
      getDatabase().deleteCache(ANIME_RAW_CATALOG_KEY)
      // The whole point of the pass that just finished is the groupedIds
      // it worked out, so the index has to drop the pre-grouping answer
      // it may have already handed out.
      invalidateAnimeGroupIndex()
      // A show fronted by another id, or with its seasons in another order,
      // than the last pass gave it: the history written under the old
      // answer moves now, in this same tick, before anything is read or
      // written under the new one. See animeRegroup.ts.
      keepAnimeHistoryWithShows()
      // Said out loud, as the crawl says it: the crawl's own announcement
      // went out while the catalog was raw, so a grid that re-read then
      // lists every season as a tile of its own, and nothing else tells it
      // the seasons are one show now.
      notifyLibraryChanged('anime-grouping', 'index')
    })
    .catch((error) => logError('catalog:anime-grouping', error))
    .finally(() => {
      animeGrouping = null
      const next = animeGroupingPending
      animeGroupingPending = null
      // Whatever arrived while this was running still needs grouping —
      // without this it would stay ungrouped until the next refresh
      // hours later, with every multi-season franchise showing one tile
      // per season in the meantime.
      if (next) runAnimeGrouping(next, animeCatalogGeneration)
    })
  animeGrouping = { generation, promise }
}

// groupedIdsFor/invalidateAnimeGroupIndex (which franchise siblings each
// crawled anime has, by catalog id, and the cache-invalidation hook the
// grouping pass and catalogData use) now live in animeSeasons.ts alongside
// resolveAnimeGroupTarget, the inverse lookup every tracker sync (MAL,
// Trakt, Simkl) needs — see that module for the full doc.

/** Cached (7d) Kitsu genre/category titles for one anime id. */
/**
 * The genres a record fetched with `include=categories` carries, cached
 * under the same row and for the same week as kitsuCategories' own read.
 */
function kitsuIncludedGenres(id: string, payload: RawApiPayload): string[] {
  const genres: string[] = ((payload.included || []) as RawApiPayload[])
    .filter((x) => x.type === 'categories')
    .map((x) => x.attributes?.title)
    .filter(Boolean)
  getDatabase().putCache(`kitsu:categories:${id}`, genres, 7 * 24 * 60 * 60 * 1000)
  return genres
}

/** Merges Simkl's week/month trending feeds for one section into a deduped catalog, dropping unmatched (no-imdb) entries. */
async function simklCatalog(
  kind: Exclude<MediaKind, 'anime'>,
  priority: TaskPriority
): Promise<CatalogItem[]> {
  const section = kind === 'series' ? 'tv' : 'movies'
  const feeds = await Promise.all(
    SIMKL_TRENDING_SPANS.map((span) =>
      fetchJson<RawApiPayload[]>(
        `https://data.simkl.in/discover/trending/${section}/${span}_500.json`,
        {},
        { priority, label: `${kind} trending (${span})` }
      )
    )
  )
  return dedupeCatalog(
    feeds.map((result) =>
      (result || [])
        .map((x) => normalizeSimklCatalog(x, kind))
        .filter((x) => x.id && !x.id.startsWith('simkl:'))
    )
  )
}

/**
 * Cinemeta's top catalog for one kind, walked `CINEMETA_EXTRA_PAGES` pages
 * deep via the Stremio addon protocol's `skip=` pagination.
 *
 * Page 0 is deliberately the exact URL this file has always used as its
 * Simkl-failed fallback (catalogPaths), not a `skip=0` variant of it — so
 * the one request whose shape is already proven in production stays
 * byte-identical, and only the additional pages use the paginated form.
 *
 * Every page resolves independently to `[]` on failure. A page shape this
 * app has never asked for before must not be able to take down a catalog
 * that Simkl has already successfully filled.
 */
async function cinemetaPages(
  kind: Exclude<MediaKind, 'anime'>,
  priority: TaskPriority
): Promise<CatalogItem[][]> {
  const paths = [catalogPaths[kind]]
  for (let page = 1; page <= CINEMETA_EXTRA_PAGES; page++) {
    paths.push(`/catalog/${kind}/top/skip=${page * CINEMETA_PAGE_SIZE}.json`)
  }
  return Promise.all(
    paths.map(async (path, index) => {
      try {
        const result = await cinemetaJson<{ metas?: RawApiPayload[] }>(path, {
          priority,
          label: `${kind} catalog (page ${index + 1})`
        })
        // `lightweight`: a crawl path, so the per-episode prose Cinemeta
        // ships with every series meta is dropped and only the episode
        // POSITIONS are kept — see normalizeMeta. Nothing reads that prose
        // from a catalog entry, and at this depth it was the single
        // largest thing in the cache row.
        return (result.metas || []).map((x) => normalizeMeta(x, kind, true))
      } catch {
        return []
      }
    })
  )
}

/**
 * One page (20 items) of Kitsu's most-popular-anime listing, with genre
 * titles resolved from the included `categories` sideload. Each title's
 * external-id mappings come on the same read and are stored for the page
 * opens and the grouping pass that would otherwise ask for them one title
 * at a time (see seedKitsuMappings).
 */
async function kitsuPage(offset: number, priority: TaskPriority): Promise<CatalogItem[]> {
  const result = await fetchJson<RawApiPayload>(
    `https://kitsu.io/api/edge/anime?sort=-userCount&page%5Blimit%5D=20&page%5Boffset%5D=${offset}&include=categories,mappings&fields%5Bmappings%5D=externalSite,externalId`,
    {},
    { priority, label: `anime catalog +${offset}` }
  )
  seedKitsuMappings(result)
  const categories = new Map<string, string | undefined>(
    (result.included || [])
      .filter((x: RawApiPayload) => x.type === 'categories')
      .map((x: RawApiPayload) => [String(x.id), x.attributes?.title])
  )
  return (result.data || [])
    .map((record: RawApiPayload) => ({
      ...record,
      attributes: {
        ...record.attributes,
        genres: (record.relationships?.categories?.data || [])
          .map((x: RawApiPayload) => categories.get(String(x.id)))
          .filter(Boolean)
      }
    }))
    .map((record) => normalizeKitsuAnime(record, true))
}

/**
 * Walks Kitsu's popularity ranking, 20 entries per page.
 *
 * Every page is asked for at once and the scheduler's kitsu lane decides
 * how fast they actually go out — which is why the hand-rolled "five at a
 * time, then sleep 350ms" batching this used to do is gone. That loop
 * paced this one crawl against nothing but itself: it had no idea whether
 * anything else in the app was talking to Kitsu at the same moment (the
 * franchise-grouping pass and every open anime detail page are), and it
 * made the crawl's own progress hostage to the slowest page in each batch
 * of five. The lane's gap is the same politeness, applied across every
 * Kitsu caller at once instead of to this one in isolation.
 */
async function kitsuCatalog(priority: TaskPriority): Promise<CatalogItem[]> {
  const offsets: number[] = []
  for (let offset = 0; offset < ANIME_CATALOG_DEPTH; offset += 20) offsets.push(offset)
  const pages = await Promise.all(offsets.map((offset) => kitsuPage(offset, priority)))
  // Kitsu has no franchise concept — each season/cour is its own top-level
  // entry. The exhaustive franchise pass is deliberately left to run after
  // this result is returned (see startAnimeGrouping) rather than awaited
  // here: this function is on the response path of the renderer's
  // catalog:list request as well as the six-hourly refresh job's, and
  // that pass takes minutes.
  // A new show whose Kitsu art is only a presigned link arrives without a
  // poster; AniList's is looked up for those few (see animeArtwork.ts).
  return withAnilistArtwork(dedupeCatalog(pages), priority)
}

/**
 * The cached top-level catalog for one kind (movie/series/anime).
 *
 * Anime comes from Kitsu. Movies and series are read from Simkl's
 * trending feeds AND Cinemeta's top catalog together and merged — see
 * mergeCatalogSources, and SIMKL_TRENDING_SPANS for why one source is not
 * enough. A source that fails costs its own contribution and nothing
 * else, which preserves what the old try-Simkl-then-fall-back-to-Cinemeta
 * chain gave: either one alone still fills the catalog.
 *
 * If nothing is left after all that, falls back to a stale cache entry
 * (even if expired) before finally rethrowing the original error.
 */
export async function catalogData(
  kind: MediaKind,
  force = false,
  priority: TaskPriority = 'visible'
): Promise<CatalogItem[]> {
  return (await catalogListing(kind, force, priority)).items
}

/**
 * catalogData, plus whether anything actually fetched the rows.
 *
 * Same work, same coalescing — the only difference is that the
 * expired-cache fallback is reported rather than passed off as a fetch.
 * A caller that cannot tell the two apart shows stale rows with no
 * warning and, if it dates what it stores, renews them indefinitely; see
 * CatalogListing. catalogData stays the plain-items form for the callers
 * that only want a catalog to rank over.
 */
async function catalogListing(
  kind: MediaKind,
  force = false,
  priority: TaskPriority = 'visible'
): Promise<CatalogListing> {
  if (!['movie', 'series', 'anime'].includes(kind)) throw new Error('Unknown catalog.')
  const key = `catalog:v2:${kind}`
  const db = getDatabase()
  if (!force) {
    const cached = db.getCache<CatalogItem[]>(key)
    if (cached) {
      // A cached anime catalog that never finished being grouped — the
      // app was closed mid-pass — gets picked up here rather than waiting
      // out its six hours ungrouped. See ANIME_GROUPED_KEY.
      if (kind === 'anime' && db.getCache<boolean>(ANIME_GROUPED_KEY) !== true) {
        startAnimeGrouping(cached)
      } else if (kind === 'anime' && !animeGrouping) {
        // The same, for a crawl that landed behind a grouped catalog: that
        // one is served, and the crawl waits for its pass under a key of
        // its own.
        const raw = db.getCache<CatalogItem[]>(ANIME_RAW_CATALOG_KEY)
        if (raw?.length) startAnimeGrouping(raw)
      }
      // Seed the index from the blob we already hold, but only when it has
      // nothing for this kind.
      //
      // Without this the index stays EMPTY for up to a full TTL after the
      // upgrade that creates it, because this early return is the common
      // path: the crawl below — the only other thing that writes the index —
      // runs on a cache MISS, and a warm cache means it never runs at all.
      // Found by launching the app rather than by any test, all of which
      // called indexUpsert directly and so never met this branch.
      //
      // Guarded on being empty rather than done unconditionally: this runs on
      // every catalog:list, several times per launch, and re-upserting
      // thousands of rows each time to learn nothing would be a real cost on
      // a path somebody is waiting for. Once seeded the count is non-zero and
      // this never fires again; the crawl keeps it current from then on.
      //
      // The rows are the same merged, deduped items the crawl would have
      // written, so seeding cannot disagree with crawling — it only happens
      // sooner.
      if (!db.indexCount(kind)) {
        if (db.indexUpsert(kind, cached, { source: 'cache-seed' }) && cached.length) {
          notifyLibraryChanged('cache-seed', 'index')
        }
      }
      // A cache entry inside its TTL is current by definition — this is
      // the ordinary hit, not the expired fallback below.
      return { items: cached, stale: false }
    }
  }

  // Coalesced across callers, which matters more here than anywhere else
  // in the app: on a cold start the renderer fires catalog:list for all
  // three kinds AND home:personalized (which asks for all three itself)
  // within a few milliseconds of each other. Before this, that was two
  // full Kitsu crawls running side by side, each writing its result over
  // the other's, for one catalog nobody asked for twice.
  //
  // `force` is part of the key so an explicit refresh is never satisfied
  // by joining an ordinary in-flight fetch that is about to return the
  // cached-source result the person just asked to bypass. The fg/bg scope
  // keeps a person's refresh from joining the six-hourly maintenance
  // crawl and inheriting its tier — see coalesceScope. The two callers
  // that actually matter here, catalog:list and home:personalized, are
  // both foreground and both unforced, so they still share one crawl.
  const scope = coalesceScope(priority)
  return coalesce(`catalog:fetch:${kind}:${force ? 'forced' : 'normal'}:${scope}`, async () => {
    let items: CatalogItem[] | null | undefined
    let primaryError: unknown = new Error('The broad catalog returned no titles.')

    if (kind === 'anime') {
      try {
        items = await kitsuCatalog(priority)
      } catch (error) {
        primaryError = error
        items = null
      }
    } else {
      // Both sources, merged — not "Simkl, and Cinemeta only if Simkl
      // failed", which is what this used to be. Simkl's trending feeds
      // cap out at around 600 unique titles however they are combined
      // (see SIMKL_TRENDING_SPANS), so treating Cinemeta as a
      // failure-only fallback was leaving the app's own metadata source
      // unread for browsing purposes and the library that size.
      //
      // Simkl first, because dedupeCatalog keeps the first occurrence of
      // an id and trending order is the more useful ranking for what
      // appears at the top of a grid. Cinemeta's depth follows it.
      //
      // Settled rather than awaited together, so one source being down
      // costs its own contribution and nothing else — which also
      // preserves the old fallback guarantee exactly: a total Simkl
      // failure still yields a Cinemeta-filled catalog.
      // A third source used to sit here: TMDB's curated now_playing/
      // upcoming/top_rated lists, raced against a 6s timeout. It is gone,
      // deliberately. It was the only key-gated source in the crawl — it
      // contributed nothing at all to anyone who had not connected a TMDB
      // key — and it cost up to 120 external_ids requests per build to
      // resolve TMDB ids into the IMDb ids everything here is keyed by. It
      // earned that when Cinemeta was being read 650 titles deep; against a
      // Cinemeta walk that now goes 2,000 deep and is heading further, its
      // ~120 titles are noise. Per-title TMDB enrichment (credits, watch
      // providers, content ratings, collections) is untouched — that costs
      // nothing when unconfigured, because each of those already returns
      // empty without issuing a request.
      const settled = await Promise.allSettled([
        simklCatalog(kind, priority).then((list) => [list]),
        cinemetaPages(kind, priority)
      ])
      if (settled[0].status === 'rejected') primaryError = settled[0].reason
      items = mergeCatalogSources(settled)
    }

    if (!items?.length) {
      const stale = db.getCache<CatalogItem[]>(key, { allowExpired: true })
      // Reported as stale, not returned as a fetch. These rows have no
      // established age beyond "whatever they were before", so a caller
      // that stamps what it stores must not stamp them with now.
      if (stale?.length) return { items: stale, stale: true }
      throw primaryError
    }

    // The grouping in force is about to change hands: this crawl's own
    // grouping pass replaces it when it lands. Watch history is filed by
    // it, so it is noted first if it has not been: on the first launch
    // after the ledger arrived this is the only copy there will ever be of
    // the grouping the rows were written under. Normally a comparison that
    // finds nothing new.
    if (kind === 'anime') keepAnimeHistoryWithShows()
    // A grouped anime catalog stays the one served until this crawl's own
    // grouping pass has finished. Replaced by the raw crawl, every merged
    // show was a tile per season again for the minutes the pass takes, in
    // the grids, search and suggestions, and a later season's Simkl sends
    // were held back as ungrouped. The raw catalog waits under a key of its
    // own, where a launch after a quit mid-pass finds it again. Re-written
    // with the marker so both last as long as the crawl just made.
    const keptGrouping =
      kind === 'anime' && db.getCache<boolean>(ANIME_GROUPED_KEY, { allowExpired: true }) === true
        ? db.getCache<CatalogItem[]>(key, { allowExpired: true })
        : null
    if (keptGrouping?.length) {
      db.putCache(key, keptGrouping, CATALOG_TTL_MS)
      db.putCache(ANIME_GROUPED_KEY, true, CATALOG_TTL_MS)
      db.putCache(ANIME_RAW_CATALOG_KEY, items, CATALOG_TTL_MS)
    } else {
      db.putCache(key, items, CATALOG_TTL_MS)
    }
    invalidateSearchPool(kind)
    // ...and into the accumulating index, which is what this blob is on its
    // way to being replaced by (see migration 2). Written alongside rather
    // than instead of it for now, on purpose: `catalog:list` still serves
    // the blob, and cutting it over before the index can answer the browse
    // grid's questions — filters, sorts, and the Completed badge, which
    // needs a watch-history join the index does not do yet — would be a
    // silent regression rather than a migration. Both are written from the
    // same merged, deduped `items`, so they cannot disagree.
    //
    // Unlike the blob, this call never truncates: it upserts what this crawl
    // saw and leaves every other row alone, which is what lets the library
    // outlive any single crawl's depth.
    db.indexUpsert(kind, items, { source: kind === 'anime' ? 'kitsu' : 'cinemeta+simkl' })
    // Said out loud, as the deep scan and the household sync already do: a
    // screen that read an empty index on a fresh install (the phone's Browse
    // grid) has no other way to learn the first crawl has landed.
    notifyLibraryChanged('catalog-crawl', 'index')
    if (keptGrouping?.length) {
      // The grouping in force is untouched, so nothing it answers changes
      // until the pass below writes the new one.
      startAnimeGrouping(items)
      return { items: keptGrouping, stale: false }
    }
    if (kind === 'anime') {
      // No grouping yet (a fresh install, or a catalog never grouped): this
      // catalog is raw until the pass below says otherwise. Written rather
      // than left absent so a marker from the PREVIOUS catalog cannot vouch
      // for this one.
      db.putCache(ANIME_GROUPED_KEY, false, CATALOG_TTL_MS)
      invalidateAnimeGroupIndex()
      startAnimeGrouping(items)
    }
    return { items, stale: false }
  })
}

// `season || 1` would silently turn a real season 0 (Simkl's own specials
// convention, same as TMDB's) into season 1 — 0 is falsy in JS, not
// "missing". Only a genuinely non-numeric/absent value should fall back.
function numberOr(value: unknown, fallback: number): number {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

/** Normalizes one raw Simkl `/tv/episodes/:id` entry into our Episode shape. */
function simklEpisode(record: RawApiPayload, parentId: string): Episode {
  const season = numberOr(record.season, 1)
  const episode = numberOr(record.episode, 1)
  return {
    id: `${parentId}:${season}:${episode}`,
    season,
    episode,
    number: episode,
    title: record.title || `Episode ${episode}`,
    released: record.date || '',
    description: record.description || '',
    thumbnail: record.img ? `https://simkl.in/episodes/${record.img}_w.jpg` : ''
  }
}

/** Resolves a `simkl:<id>` catalog id to its IMDb id (the id form every other lookup/streaming path expects). Throws if Simkl has no IMDb mapping for it. */
async function resolveSimklId(
  type: MediaKind,
  simklId: string,
  priority: TaskPriority
): Promise<string> {
  const endpointType = type === 'series' ? 'tv' : 'movies'
  const result = await simklPublicRequest<RawApiPayload>(
    `/${endpointType}/${encodeURIComponent(simklId)}?extended=full`,
    priority
  )
  const imdb = result?.ids?.imdb
  if (!imdb) throw new Error('This title could not be matched to a playable source.')
  return imdb
}

/**
 * Cached (24h) full metadata for one title. `simkl:*` ids are resolved to
 * IMDb first. Anime pulls from Kitsu (with categories merged in); movie/
 * series pulls from Cinemeta. On failure, falls back to the matching entry
 * already present in the (possibly stale) top-level catalog cache — with,
 * for series that have a known `simklId`, a live re-fetch of Simkl's
 * episode list so continue-watching/episode data isn't just an empty array.
 */
export function metadata(
  type: MediaKind,
  id: string,
  priority: TaskPriority = 'interactive'
): Promise<CatalogItem> {
  // Coalesced per title. tracking:list and home:personalized each resolve
  // metadata for every tracked series, and the renderer calls both at
  // once on every launch — without this, every tracked title is fetched
  // exactly twice, in parallel, for two identical answers. Both are
  // foreground, so they share.
  //
  // Scoped, so opening a detail page can never join the reconcile pass's
  // background fetch for the same title and end up waiting behind its own
  // page's requests — see coalesceScope.
  return coalesce(`meta:${type}:${id}:${coalesceScope(priority)}`, () =>
    resolveMetadata(type, id, priority)
  )
}

/**
 * Attaches cast, creators and story-type labels to a resolved item.
 *
 * Applied on the way OUT of resolveMetadata, to the cache-hit path as well
 * as the fresh-fetch one, and deliberately not written into the metadata
 * cache. Two reasons, and they are the same two that make
 * disambiguateVideos re-run on cached entries above:
 *
 *  - a 24h metadata entry written before credits existed would otherwise
 *    serve a title with no cast until it expired, which is most titles for
 *    the first day after this ships;
 *  - credits have their own rows and their own ninety-day clock (see
 *    credits.ts). Copying them into a second cache with a different TTL
 *    means two answers to the same question that can disagree.
 *
 * Never throws and never blocks the page: titleCredits already reports
 * every failure it has — no TMDB key, an id no source recognises, a failed
 * request — as "no credits for this one".
 */
async function withCredits(
  item: CatalogItem,
  type: MediaKind,
  id: string,
  priority: TaskPriority,
  started?: ReturnType<typeof titleCredits>
): Promise<CatalogItem> {
  const credits = await (started ?? titleCredits(type, id, priority))
  if (!credits) return item
  return {
    ...item,
    ...(credits.cast.length ? { cast: credits.cast } : {}),
    ...(credits.creators.length ? { creators: credits.creators } : {}),
    ...(credits.keywords.length ? { keywords: credits.keywords } : {})
  }
}

/** A fully resolved title is good for a day. */
const META_TTL_MS = 24 * 60 * 60 * 1000
/**
 * A DEGRADED one — the primary source failed and a catalog or index row
 * stood in with no episodes, or a grouped anime came back missing whole
 * seasons — is good for ten minutes. It used to be written for the full
 * day: one failed Cinemeta call, or a TMDB rate limit on one season, and
 * the detail page said "No episode data is available for this title yet"
 * until tomorrow, indistinguishable from a title that genuinely has none.
 * Ten minutes is long enough that a page left open does not hammer the
 * source, short enough that the next visit tries again.
 */
const DEGRADED_META_TTL_MS = 10 * 60 * 1000

async function resolveMetadata(
  type: MediaKind,
  id: string,
  priority: TaskPriority
): Promise<CatalogItem> {
  const resolvedId = String(id).startsWith('simkl:')
    ? await resolveSimklId(type, String(id).slice(6), priority)
    : id
  const cacheKey = metaCacheKey(type, resolvedId)
  // A marker beside a DEGRADED entry, on the same short TTL, so a cache hit
  // inside that window knows the list it is serving is a stand-in or is
  // missing seasons — the fresh path never refreshes the index from such a
  // list (see the end of this function), and a hit must not either: the
  // aired count it would derive is too small, and a caught-up viewer
  // would read as Completed. The entry itself carries no such flag, and
  // its TTL is not readable back.
  const degradedKey = `${cacheKey}:degraded`
  const db = getDatabase()
  const cached = db.getCache<CatalogItem>(cacheKey)
  // Whether what is about to be cached is a stand-in — see DEGRADED_META_TTL_MS.
  let degraded = false
  // Re-running disambiguateVideos here (not just on the fresh-fetch path
  // below) matters for anyone upgrading into this fix: their existing 24h
  // cache entries were written by the old code and would otherwise keep
  // serving the duplicate-id videos this whole change exists to remove
  // until each entry's TTL happens to expire on its own. The function is
  // idempotent — an already-disambiguated list has no remaining
  // season/episode duplicates for it to find on a second pass — so this
  // is safe to apply unconditionally rather than needing a cache-key
  // version bump (which would force-refetch every cached title instead
  // of just re-running a cheap, pure, synchronous transform on data
  // that's already there).
  // One exception to serving the cache: an anime whose franchise
  // siblings were worked out AFTER this entry was written.
  //
  // The grouping pass takes minutes, and anything opened while it runs is
  // cached as the single season it looked like at the time. Invalidating
  // the group index when the pass finishes fixes the NEXT lookup of that
  // index, but does nothing for a 24h metadata entry that already
  // answered without it — so the title would keep showing one season, and
  // keep hiding the rest of its franchise, until that entry expired on
  // its own a day later.
  //
  // Checked rather than cleared: enumerating which meta:v3 rows to drop
  // would mean scanning the cache table, and this costs one Map lookup on
  // a path that is already reading from the database. Only titles that
  // actually gained siblings re-resolve, and only once.
  //
  // The same goes for a show whose siblings CHANGED: a member added, or
  // the same members in another order. Where a show is numbered by its
  // members, its watch history is moved to the new order the moment the
  // pass lands (animeRegroup.ts), and a season list still in the old order
  // would show those marks on the wrong seasons for the rest of this
  // entry's day.
  const groupingIsNewer =
    type === 'anime' && Boolean(cached) && animeGroupingMovedOn(resolvedId, cached?.groupedIds)
  if (cached && !groupingIsNewer) {
    // withUpcomingEpisodes re-runs here for the same reason disambiguateVideos
    // does, plus one of its own: an anime's airing schedule is cached for
    // hours, not the day this entry is, so a title opened again after this
    // week's episode landed learns so without waiting for the entry to expire.
    const served = await withUpcomingEpisodes(
      { ...cached, videos: disambiguateVideos(cached.videos) },
      priority
    )
    // The index row's aired count was written when this entry was cached
    // (see the fresh path below), and it goes stale on its own: an episode
    // dated then crosses its air time now, with nothing about the entry
    // changing but the answer — or the re-run above moved a verdict. The
    // Completed badge and the grid's "N episodes" would otherwise keep the
    // old count for the rest of this entry's day. Every read, then; the
    // write only happens when the stored count differs, which is what
    // keeps this affordable on the calendar's and trackers' sweeps. Never
    // from a degraded entry, exactly as the fresh path never is.
    //
    // The same goes for indexing a title that has no row (see the fresh
    // path): the entry may predate that rule, or the title was opened once
    // from search and is now reached from My Stuff or a sweep, and a cache
    // hit that skipped it would leave the title missing from the grids and
    // My Stuff for the rest of the entry's day. One primary-key lookup when
    // the row exists.
    if (!db.getCache<boolean>(degradedKey)) {
      db.indexRefreshAiredCount(type, served)
      indexIfMissing(type, served)
    }
    return withCredits(served, type, resolvedId, priority)
  }

  // Started now, awaited where they are used: none of these needs the
  // record, and awaited one after another behind it, each was a whole
  // extra round trip on the page's wait — Kitsu's taking anywhere from one
  // second to a minute. None of them throws.
  const animeKitsuId = String(resolvedId)
    .replace(/^kitsu:/, '')
    .split(':')[0]
  // An anime's credits come from AniList and read its AniList id from the
  // cache, where a missing id reads as "no credits" and is stored as such.
  // So they wait for the Kitsu mappings read that writes the id (shared
  // with the artwork and the airing schedule) — but not for the record.
  const creditsAhead =
    type === 'anime'
      ? anilistIdForKitsu(animeKitsuId, priority)
          .catch(() => null)
          .then(() => titleCredits(type, resolvedId, priority))
      : titleCredits(type, resolvedId, priority)
  const ratingAhead =
    type !== 'anime'
      ? omdbRottenTomatoesRating(String(resolvedId), priority).catch(() => undefined)
      : null
  // An ungrouped anime's real episode list needs its id and nothing from
  // the record, so it goes out beside it: the page then waits for one Kitsu
  // round trip where it waited for two in a row. A grouped show builds its
  // seasons below from the record instead. Never throws.
  const episodesAhead =
    type === 'anime' && !groupedIdsFor(resolvedId)?.length
      ? kitsuRealEpisodes(animeKitsuId, String(resolvedId), priority)
      : null

  let item: CatalogItem
  try {
    if (type === 'anime') {
      const kitsuId = String(resolvedId)
        .replace(/^kitsu:/, '')
        .split(':')[0]
      // One request for the record and its genres: `include=categories`
      // carries what the separate /categories read did. A genres row from
      // that read is still used when it is there, so a title opened before
      // costs nothing more.
      const cachedGenres = db.getCache<string[]>(`kitsu:categories:${kitsuId}`)
      const result = await kitsuHedged<RawApiPayload>(
        `https://kitsu.io/api/edge/anime/${encodeURIComponent(kitsuId)}${cachedGenres ? '' : '?include=categories'}`,
        priority,
        'anime details'
      )
      const genres = cachedGenres ?? kitsuIncludedGenres(kitsuId, result)
      item = await withAnilistArtworkOne(
        normalizeKitsuAnime({
          ...result.data,
          attributes: { ...result.data?.attributes, genres }
        }),
        priority
      )
    } else {
      const result = await cinemetaJson<{ meta?: RawApiPayload }>(
        `/meta/${type}/${encodeURIComponent(resolvedId)}.json`,
        { priority, label: `${type} details` }
      )
      item = normalizeMeta(result.meta || {}, type)
    }
  } catch (primaryError) {
    // Whatever stands in below is a stand-in — see DEGRADED_META_TTL_MS.
    // Logged: a title with no episodes and nothing in the log was all
    // there was to go on when a DNS filter blocked Cinemeta.
    degraded = true
    logError('meta:primary', primaryError)
    const source = (
      db.getCache<CatalogItem[]>(`catalog:v2:${type}`, { allowExpired: true }) || []
    ).find((x) => String(x.id) === String(resolvedId))
    if (!source) {
      // Last fallback: the INDEX. A deep-scanned title lives in neither
      // the blob above nor the renderer's bounded pool — it exists only
      // as an index row. That row is lightweight (no episodes), but a
      // detail page with everything except an episode list beats a hard
      // error for a title the library visibly contains.
      const indexed = db.indexByIds([String(resolvedId)]).items.find((x) => x.type === type)
      if (!indexed) throw primaryError
      item = { ...indexed, videos: [] }
      // The row's grouped_ids is what the title fronted when the index was
      // seeded and is never cleared: a title that reaches this branch is in
      // no current catalog, so those are not its siblings now. What it
      // fronts today, if anything, is added below.
      delete item.groupedIds
    } else {
      item = { ...source, videos: [] }
    }
    // Simkl's episode endpoint refuses a request without the client id, so
    // it goes through the same helper as every other public Simkl call. With
    // no client id configured there is nothing to ask: the stand-in above
    // stays as it is, with no request and nothing logged.
    if (type === 'series' && source?.simklId && simklCredentials().clientId) {
      // Its own try: this runs INSIDE the primary source's failure path, and
      // a second failure here used to escape as a rejection of the whole
      // catalog:meta call — the page then had no item at all, when the
      // stand-in above (a title with everything but its episodes) was
      // already in hand and is the better answer.
      try {
        const episodes = await simklPublicRequest<RawApiPayload[]>(
          `/tv/episodes/${encodeURIComponent(String(source.simklId))}`,
          priority,
          {},
          'episode list'
        )
        item.videos = (episodes || []).map((x) => simklEpisode(x, resolvedId))
      } catch (error) {
        logError('meta:simkl-episodes', error)
      }
    }
  }

  // A grouped anime's own per-id fetch above has no franchise knowledge of
  // its own — groupedIds only ever exists on the CATALOG-list entry (see
  // groupAnimeCatalog in animeSeasons.ts), never on a fresh
  // normalizeKitsuAnime() result — so it's picked up here from that cached
  // list, then used to build the real multi-season episode list in place
  // of whatever single-season data the fetch above produced on its own.
  if (type === 'anime' && !item.groupedIds) {
    const groupedIds = groupedIdsFor(resolvedId)
    if (groupedIds?.length) item.groupedIds = groupedIds
  }
  if (type === 'anime' && item.groupedIds?.length) {
    // buildGroupedAnimeVideos swallows every network error of its own and
    // answers with a shorter list instead of throwing, so the try below is a
    // backstop, not the failure path. The failure path is the QUIET one: a
    // season whose TMDB and Kitsu reads both rate-limited contributes no
    // episodes and nothing says so. Hence two rules here — an empty build
    // never replaces the placeholder list the normaliser already produced,
    // and a build missing whole seasons is cached as degraded (short TTL)
    // rather than as the truth for a day.
    try {
      const built = await buildGroupedAnimeVideos(item, tmdbCredentials().apiKey, priority)
      if (built.length) item.videos = built
      if (!groupedVideosAreComplete(item.groupedIds.length, built)) degraded = true
    } catch (error) {
      logError('anime:grouped-videos', error)
      degraded = true
    }
  } else if (type === 'anime') {
    // Ungrouped (single-season) anime: item.videos above is still
    // normalizeKitsuAnime's synthesized "Episode N" placeholder list —
    // Kitsu's own /anime/{id} record never carries real per-episode data,
    // only episodeCount. Real titles/thumbnails/synopses live on Kitsu's
    // separate /episodes sub-resource (see kitsuRealEpisodes) — try that
    // before falling back to keeping the placeholders, same as the grouped
    // path already does per-season.
    //
    // Asked even when there are no placeholders: Kitsu gives a show that is
    // still airing no episodeCount at all (One Piece, anything this season),
    // so the placeholder list is empty exactly for the shows people are
    // watching now, while /episodes still lists every episode. This used to
    // be skipped on an empty list, and those shows had no episodes. The same
    // holds when the record failed and a stand-in has no episodes: the list
    // started beside it may well have come back, and is all the page needs.
    const real =
      episodesAhead && item.id === String(resolvedId)
        ? await episodesAhead
        : await kitsuRealEpisodes(animeKitsuId, item.id, priority)
    if (real.length) item.videos = real
    // A show with episodes out and none listed is a failed read, not the
    // truth: cached on the short TTL so the next visit asks again.
    else if (!item.videos.length && !['upcoming', 'unreleased', 'tba'].includes(item.status || ''))
      degraded = true
  }

  // Movie/series only — by this point resolvedId is a real IMDb id (either
  // Cinemeta's own meta.id, or resolveSimklId's live IMDb lookup above), and
  // OMDb is the only one of this app's metadata sources with any Rotten
  // Tomatoes coverage. Anime is skipped: Kitsu ids have no IMDb mapping
  // fetched anywhere in this app, and OMDb/RT have essentially no anime
  // coverage even when a mapping exists, so there's nothing worth the extra
  // round trip. omdbRottenTomatoesRating already no-ops (returns undefined)
  // when OMDb isn't connected, so this is always safe to call unconditionally.
  if (ratingAhead) {
    item.rottenTomatoesRating = await ratingAhead
  }

  // Applied once here rather than per-source (Cinemeta/Simkl-fallback/
  // grouped-anime all assign item.videos above) — see disambiguateVideos'
  // own doc comment for why this is needed and what it does.
  item.videos = disambiguateVideos(item.videos)
  // After disambiguation, so the synthetic Specials it minted are already
  // out of the numbered run the upcoming rules walk. Cached WITH its
  // verdicts: every direct reader of this row (continue-watching, the
  // calendar, the status rules) then applies hasAired to the same flags the
  // detail page draws.
  item = await withUpcomingEpisodes(item, priority)

  db.putCache(cacheKey, item, degraded ? DEGRADED_META_TTL_MS : META_TTL_MS)
  // The marker lives and dies with the degraded entry; a full resolve
  // clears any left over from a degraded one it replaced early.
  if (degraded) db.putCache(degradedKey, true, DEGRADED_META_TTL_MS)
  else db.deleteCache(degradedKey)
  // Under the id the caller used as well, when the Simkl lookup mapped it
  // to another: rows tracked under "simkl:<n>" read this cache by that id
  // (titleNames.ts's cachedMetadata) and cannot resolve it without a trip.
  if (resolvedId !== String(id)) {
    db.putCache(metaCacheKey(type, String(id)), item, degraded ? DEGRADED_META_TTL_MS : META_TTL_MS)
  }
  // The index row for this title was written from a catalog preview with no
  // episodes, so its counts — the denominator the Completed badge and the
  // browse grid's "N episodes" read — are empty until a crawl happens to
  // re-list it. A full resolve is exactly the moment those counts are
  // known: every title somebody opens heals its own row. Counts, and the
  // art a row was written without (a watchlist pull's) — never the rank,
  // the source or any art a crawl assigned.
  if (!degraded) {
    db.indexRefreshFromMetadata(type, item)
    // A title the index has no row for at all — found by a remote search,
    // or reached through a service's list — gets one now, so it shows in
    // the grids and in My Stuff like anything the crawl found.
    indexIfMissing(type, item)
  }
  return withCredits(item, type, resolvedId, priority, creditsAhead)
}

/**
 * indexTitleIfMissing against the live database, telling the screens that
 * read the index when it wrote a row. See deepScanRules.ts for the rule.
 */
function indexIfMissing(kind: MediaKind, item: CatalogItem): void {
  if (indexTitleIfMissing(getDatabase(), kind, item)) notifyLibraryChanged('search', 'index')
}

/**
 * A title somebody tracked (planned, marked watched, set a status on, or
 * marked not for them), indexed if the index has no row for it. The item
 * comes from the screen that did it — a search card, more often than not,
 * which may never have been opened — so it is cut down to the fields and
 * the id alphabet the index accepts from any source outside the crawl
 * (sanitizeDaemonTitleRow) before it is written. Synchronous, so the
 * My Stuff read that follows the write already finds the row.
 */
export function indexTrackedTitle(item: Partial<CatalogItem> & { id: string }): void {
  const kind = item.type
  if (kind !== 'movie' && kind !== 'series' && kind !== 'anime') return
  const row = sanitizeDaemonTitleRow({ seq: 1, rank: 0, kind, item })
  if (row) indexIfMissing(kind, row.item)
}

/** Free-text anime search against Kitsu. Grouped the same way the browse
 *  catalog is (see kitsuCatalog) — a searched multi-season franchise not
 *  popular enough to be in the top-1000 crawl would otherwise show every
 *  season as its own result here regardless of that fix. A search result
 *  set is small (20 items max) so this never needs the crawl's own
 *  candidate-bucket pre-filtering cost concern. */
async function kitsuSearch(query: string): Promise<CatalogItem[]> {
  const result = await fetchJson<RawApiPayload>(
    `https://kitsu.io/api/edge/anime?filter%5Btext%5D=${encodeURIComponent(query)}&page%5Blimit%5D=20`,
    {},
    { priority: 'interactive', label: 'anime search', timeoutMs: SEARCH_TIMEOUT_MS }
  )
  // One malformed record (an unexpected shape from Kitsu — a field this
  // normalizer assumes is present coming back null/missing for just that
  // title) used to throw out of the whole .map() and fail the ENTIRE
  // search with no results shown at all, indistinguishable from "nothing
  // matched" unless someone happened to check the console. A single bad
  // row is now just a dropped row, the same "a catalog that fails
  // contributes nothing rather than failing the search" principle this
  // file already applies to a whole catalog going down.
  const items: CatalogItem[] = []
  for (const record of result.data || []) {
    try {
      items.push(normalizeKitsuAnime(record, true))
    } catch (error) {
      logError('catalog:kitsu-search-normalize', error)
    }
  }
  // 'interactive' throughout, unlike the crawl's own grouping pass: this
  // one is 20 items with somebody watching a search box, not 1000 items
  // nobody asked for.
  try {
    return await groupAnimeCatalog(await withAnilistArtwork(items, 'interactive'), 'interactive')
  } catch (error) {
    // Same reasoning: a grouping pass that fails (a franchise-mapping
    // lookup blowing up in some new way none of its own try/catches
    // anticipated) must not cost the search its results — an ungrouped
    // list (occasionally one extra tile for a multi-season franchise) is
    // a far smaller miss than showing nothing for a title that is
    // genuinely there.
    logError('catalog:kitsu-search-group', error)
    return items
  }
}

/**
 * Free-text movie/series search against Cinemeta — the same addon the
 * browse catalog is crawled from, asked by name instead of by page.
 *
 * This replaced a Simkl search. Confirmed live against Simkl's /search
 * endpoint: its hits carry a Simkl id and a TMDB id and never an IMDb
 * one, even with extended=full — and this app is IMDb-keyed, so every
 * hit was minted as `simkl:<id>` and dropped by the very filter that
 * keeps such ids out of the renderer. "Foundation", a series sitting in
 * the index at rank 243, came back as nothing. Cinemeta answers with
 * IMDb ids, needs no credential, and covers what the crawl has not
 * reached yet — which is the half of "find anything" the index cannot.
 *
 * `lightweight`, as every catalog-shaped read of Cinemeta is: a search
 * hit is opened through metadata(), which fetches the full meta itself.
 */
async function cinemetaSearch(
  kind: Exclude<MediaKind, 'anime'>,
  query: string
): Promise<CatalogItem[]> {
  const result = await cinemetaJson<{ metas?: RawApiPayload[] }>(
    `/catalog/${kind}/top/search=${encodeURIComponent(query)}.json`,
    { priority: 'interactive', label: `${kind} search`, timeoutMs: SEARCH_TIMEOUT_MS },
    // No second host: it would only double the wait on a filtered network.
    // See CINEMETA_HOSTS.
    { firstHostOnly: true }
  )
  // The poster comes back as delivered: a search hit's art is on IMDb's
  // CDN (m.media-amazon.com) rather than the metahub proxy the catalog
  // pages use, and the renderer's CSP admits that host for exactly this
  // reason (see index.html). Rewriting to metahub was tried first and
  // 404s for the lesser-known titles a search is most likely to surface.
  return (result.metas || []).map((x) => normalizeMeta(x, kind, true)).filter((x) => x.id)
}

/**
 * The provider half of catalog:search for one kind: Kitsu for anime,
 * Cinemeta otherwise. The index half always answers, so a provider being
 * down costs the titles it alone knew and nothing else — the "one source
 * failing contributes nothing rather than failing the search" rule this
 * file applies everywhere. It is logged here and still rejects, so the
 * handler can tell the person the list is local only (see settleProvider)
 * instead of letting a failure read as "nothing matched".
 */
async function providerSearch(kind: MediaKind, query: string): Promise<CatalogItem[]> {
  try {
    return kind === 'anime' ? await kitsuSearch(query) : await cinemetaSearch(kind, query)
  } catch (error) {
    logError('catalog:search:provider', error)
    throw error
  }
}

/** How many index rows one search considers before the merge. The re-rank
 *  happens over these, so it must hold every exact and leading match — the
 *  index's own ORDER BY guarantees those come first (see indexSearch). */
const INDEX_SEARCH_CANDIDATES = 100

/** How many later seasons of merged anime one search considers, apart from
 *  INDEX_SEARCH_CANDIDATES so they never take a place there. Each is folded
 *  into its show, so this bounds how many shows a season's own name can
 *  bring in. */
const LATER_SEASON_CANDIDATES = 20

/** How many title matches one search returns. Enough to page through a
 *  common word; bounded so the IPC reply stays a reply. */
const MAX_SEARCH_RESULTS = 120

/** How long a provider's search request may run. fetchJson's default is
 *  thirty seconds, which suits a crawl page nobody is watching; a search
 *  answer that takes longer than this is one nobody is still waiting for. */
const SEARCH_TIMEOUT_MS = 10_000

/** How long the index's hits wait for the provider to add its own. Cinemeta
 *  and Kitsu answer well inside this on a working link; on a stalled one
 *  the person sees what the index found rather than a spinner for the
 *  provider's whole timeout. */
const PROVIDER_GRACE_MS = 4_000

/**
 * catalog:search for one kind: the local index and the provider at once,
 * then the cast and label pass. `providerUnreachable` says the provider
 * failed or did not answer in time, so the list is what was already on this
 * device; the screens say that rather than "no matches", and which of the
 * two it was (`providerReason`). Under two characters there is nothing to
 * search and no provider is asked.
 */
async function searchCatalog(kind: MediaKind, q: string): Promise<CatalogSearchResult> {
  if (q.length < 2) return { items: [], providerUnreachable: false }

  // The index and the provider at once, then one ranked list of both.
  // The index is what this app already has — thirty thousand titles
  // across the crawl, the deep scan and the household sync, answered
  // from disk in a few milliseconds with no network at all — and it is
  // listed first so that a title both know shows as the index's richer
  // row. The provider is what the index has not reached: a search must
  // find anything, not only what has been browsed past.
  //
  // The provider is started first and read last, and how long it is
  // waited for depends on whether the index found anything. With hits
  // in hand it gets a short grace to add its own and no more — a
  // title already found must not sit behind a stalled request for
  // the whole of its timeout, which would make the offline path only
  // as fast as the network it exists to not need. With none, the
  // provider is the only hope, and it gets its full time.
  const remotePending = providerSearch(kind, q)
  // A later season of a merged anime is answered as its show, as the
  // grid shows it. The index leaves its row out of the main match, so it
  // takes no place there, and finds it in a small match of its own: a
  // season's own name ("Shippuuden") is in no show's title, and without
  // that match only the provider could find it, and offline nothing would.
  // Those rows, and a provider hit for a later season, are folded into the
  // show below.
  const later = kind === 'anime' ? laterSeasons() : undefined
  const local = [
    ...getDatabase().indexSearch(kind, q, INDEX_SEARCH_CANDIDATES, later),
    ...getDatabase().indexSearch(kind, q, LATER_SEASON_CANDIDATES, later, true)
  ]
  const remote = await settleProvider(remotePending, local.length ? PROVIDER_GRACE_MS : undefined)
  const merged = mergeSearchResults(q, [local, remote.items], MAX_SEARCH_RESULTS)
  const folding = later?.size ? merged.filter((item) => later.has(String(item.id))) : []
  const byTitle = folding.length
    ? foldLaterSeasons(
        merged,
        later!,
        getDatabase().indexByIds(folding.map((item) => later!.get(String(item.id))!.id)).items
      )
    : merged

  // Then the same query against everything already known about each
  // title's cast, creators and story labels. This is what makes typing a
  // director's name find their films rather than only films with their
  // name in the title — the rows are already on disk, so it costs a map
  // lookup rather than a request.
  //
  // AFTER the title matches and never reordering them: somebody typing a
  // title wants that title first, and a cast match is a useful second
  // thought rather than a competing answer.
  //
  // From the cached blob only, and kept in memory between searches (see
  // searchPool.ts). This used to await catalogData, which on a cold
  // install or an expired blob joined a whole catalogue crawl before the
  // reply could go, with the title matches already in hand.
  const seen = new Set(byTitle.map((item) => String(item.id)))
  const items = [...byTitle, ...searchByCredits(kind, q, seen)]
  return {
    items: kind === 'anime' ? withCurrentShowTotals(items) : items,
    providerUnreachable: remote.unreachable,
    ...(remote.reason ? { providerReason: remote.reason } : {})
  }
}

/** Cached (24h) franchise-relationship anime titles (sequel/prequel/side-story/etc.) from Kitsu, falling back to a stale cache entry (or `[]`) on error rather than failing the caller. */
async function relatedAnime(id: string): Promise<CatalogItem[]> {
  const key = `related:v1:anime:${id}`
  const db = getDatabase()
  const cached = db.getCache<CatalogItem[]>(key)
  if (cached) return cached

  try {
    const kitsuId = String(id)
      .replace(/^kitsu:/, '')
      .split(':')[0]
    const result = await kitsuRelationships<RawApiPayload>(kitsuId, 'interactive', 'related anime')
    const entries = await withAnilistArtwork(filterAnimeRelationships(result), 'interactive')
    db.putCache(key, entries, 24 * 60 * 60 * 1000)
    return entries
  } catch (error) {
    logError('catalog:related:anime', error)
    return db.getCache<CatalogItem[]>(key, { allowExpired: true }) || []
  }
}

function tmdbId(value: unknown): number | null {
  const n = Number(value)
  return Number.isInteger(n) && n > 0 ? n : null
}

/** How many suggestions the similar-titles panel is willing to show. Also
 *  the cap on TMDB external-id lookups per title, since each candidate
 *  costs one request to turn a TMDB id into the IMDb id everything else
 *  in this app is keyed by. */
const SIMILAR_LIMIT = 12

/** Cached (30d) TMDB genre-id → name dictionary for one media type. TMDB's
 *  list endpoints return `genre_ids` rather than names, and this mapping
 *  changes about never, so it's fetched once and reused. Returns an empty
 *  map on failure — genres are enrichment here, not something worth
 *  failing a suggestion list over. */
async function tmdbGenreNames(apiKey: string, kind: 'movie' | 'tv'): Promise<Map<number, string>> {
  const key = `tmdb:genres:v1:${kind}`
  const db = getDatabase()
  const cached = db.getCache<[number, string][]>(key)
  if (cached) return new Map(cached)
  try {
    const result = await fetchJson<RawApiPayload>(
      `https://api.themoviedb.org/3/genre/${kind}/list?api_key=${encodeURIComponent(apiKey)}`
    )
    const pairs: [number, string][] = (result.genres || [])
      .map((g: RawApiPayload) => [tmdbId(g.id), String(g.name || '')] as [number | null, string])
      .filter((pair): pair is [number, string] => pair[0] !== null && Boolean(pair[1]))
    db.putCache(key, pairs, 30 * 24 * 60 * 60 * 1000)
    return new Map(pairs)
  } catch (error) {
    logError('catalog:tmdb:genres', error)
    return new Map()
  }
}

/**
 * TMDB's own "if you liked this, try these" for one IMDb id — the
 * genre/style/audience-overlap notion of similar, which is what the panel
 * is actually asking for.
 *
 * Two endpoints supply the pool — /recommendations (behavioural, the
 * better list, but sparse on obscure titles) and /similar (keyword- and
 * genre-driven, noisier, but it always has something) — and the pool is
 * then re-ranked here by genre agreement rather than trusting either
 * endpoint's own order.
 *
 * Franchise instalments are subtracted using the collection this title
 * belongs to — the exact lookup that USED to be the whole answer here,
 * now doing the opposite job. TMDB happily recommends "John Wick: Chapter
 * 4" to someone looking at "John Wick", and that is precisely the result
 * this panel is not for.
 *
 * Returns `[]` (never throws) when TMDB isn't connected, the title can't
 * be found, or anything fails — the caller falls back to local ranking.
 */
async function tmdbSimilar(kind: 'movie' | 'series', imdbId: string): Promise<CatalogItem[]> {
  const { apiKey } = tmdbCredentials()
  if (!apiKey) return []
  const path = kind === 'series' ? 'tv' : 'movie'
  const auth = `api_key=${encodeURIComponent(apiKey)}`

  try {
    const sourceId = await tmdbIdForImdb(kind, imdbId, apiKey)
    if (!sourceId) return []

    // Franchise siblings to subtract. Movies only — TMDB models
    // collections for films, and a tv show's "franchise" has no equivalent
    // field, so there's nothing to look up for series.
    // The title's own record: its name and genres rank the pool below (the
    // shared id lookup no longer hands back /find's result row), and a
    // film's collection id comes on the same read.
    const detail = await fetchJson<RawApiPayload>(
      `https://api.themoviedb.org/3/${path}/${sourceId}?${auth}`
    ).catch(() => ({}) as RawApiPayload)
    const excluded = new Set<number>([sourceId])
    if (kind === 'movie') {
      try {
        const collectionId = tmdbId(detail.belongs_to_collection?.id)
        if (collectionId) {
          const collection = await fetchJson<RawApiPayload>(
            `https://api.themoviedb.org/3/collection/${collectionId}?${auth}`
          )
          for (const part of collection.parts || []) {
            const id = tmdbId(part.id)
            if (id) excluded.add(id)
          }
        }
      } catch (error) {
        // A missing exclusion list degrades the result, it doesn't
        // invalidate it — the title heuristic below still catches the
        // obvious instalments.
        logError('catalog:similar:collection', error)
      }
    }

    const [recommended, alike] = await Promise.all([
      fetchJson<RawApiPayload>(
        `https://api.themoviedb.org/3/${path}/${sourceId}/recommendations?${auth}`
      ).catch(() => ({}) as RawApiPayload),
      fetchJson<RawApiPayload>(
        `https://api.themoviedb.org/3/${path}/${sourceId}/similar?${auth}`
      ).catch(() => ({}) as RawApiPayload)
    ])

    const genreNames = await tmdbGenreNames(apiKey, path)
    const namedGenres = (record: RawApiPayload): string[] =>
      (record.genre_ids || [])
        .map((g: unknown) => genreNames.get(Number(g)))
        .filter((x: string | undefined): x is string => Boolean(x))

    // TMDB provides the candidate POOL; this app's own criterion decides
    // the ORDER. /recommendations is behavioural ("people who watched this
    // also watched"), which is a good pool but pulls toward the same
    // universe and the same stars rather than the same kind of film;
    // /similar is keyword- and genre-driven but noisier. Merged and then
    // re-ranked by genre agreement, they answer the question actually
    // being asked — same sort of thing — using the identical scorer the
    // no-API-key path uses, so both paths agree on what "similar" means.
    // Ranking here also means the external-id lookups below are spent on
    // the twelve titles that will actually be shown.
    const source: RawApiPayload = {
      ...detail,
      genre_ids: (detail.genres || []).map((g: RawApiPayload) => g?.id)
    }
    const sourceTitle = String(source.title || source.name || source.original_title || '')
    const seen = new Set<string>()
    const pool: CatalogItem[] = []
    for (const record of [...(recommended.results || []), ...(alike.results || [])]) {
      const id = tmdbId(record.id)
      const key = `tmdb:${id}`
      if (!id || excluded.has(id) || seen.has(key)) continue
      // Belt to the collection's braces: a franchise whose instalments TMDB
      // never grouped into a collection (and every tv show, which has no
      // collection concept at all) is only caught by the title.
      if (sourceTitle && isLikelyFranchiseSibling(sourceTitle, String(record.title || record.name)))
        continue
      seen.add(key)
      pool.push(normalizeTmdbTitle(record, key, kind, namedGenres(record)))
    }
    if (!pool.length) return []

    const ranked = rankSimilarTitles(
      {
        id: `tmdb:${sourceId}`,
        title: sourceTitle,
        genres: namedGenres(source),
        year: String((kind === 'series' ? source.first_air_date : source.release_date) || '').slice(
          0,
          4
        )
      },
      pool,
      SIMILAR_LIMIT
    )
    // No genre signal to rank by (a title TMDB has no genres for) — the
    // merged pool is still a real answer, so fall back to its own order
    // rather than showing nothing.
    const chosen = ranked.length ? ranked : pool.slice(0, SIMILAR_LIMIT)

    // One external-ids request each, concurrently. A candidate with no
    // IMDb id is dropped rather than shown: every route, artwork lookup
    // and stream search in this app is IMDb-keyed, so it would open a
    // detail page that can't resolve anything.
    return (
      await Promise.all(
        chosen.map(async (item): Promise<CatalogItem | null> => {
          try {
            const id = tmdbId(item.id.replace('tmdb:', ''))
            if (!id) return null
            const imdb = await imdbIdForTmdb(kind, id, apiKey)
            if (!imdb) return null
            return { ...item, id: imdb }
          } catch {
            return null
          }
        })
      )
    ).filter((x): x is CatalogItem => Boolean(x))
  } catch (error) {
    logError('catalog:similar:tmdb', error)
    return []
  }
}

/**
 * Similar titles ranked out of this app's OWN cached catalog, by genre
 * overlap (see rankSimilarTitles). No API key, no network — which is the
 * point: TMDB is optional in this app, and before this the whole panel
 * was dead without it.
 *
 * The pool is whatever the browse catalog already holds for this kind, so
 * the suggestions are titles the person can actually open and play, not
 * ones this app has no catalog entry for.
 */
async function localSimilar(
  kind: MediaKind,
  id: string,
  exclude: Set<string> = new Set()
): Promise<CatalogItem[]> {
  const db = getDatabase()
  const pool = db.getCache<CatalogItem[]>(`catalog:v2:${kind}`, { allowExpired: true }) || []
  if (!pool.length) return []
  // The catalog entry first — it's already in hand. metadata() is the
  // fallback for a title reached from search or a party suggestion, which
  // never passed through the browse catalog; it's itself cached 24h.
  let source = pool.find((item) => item.id === id) || null
  if (!source) {
    try {
      source = await metadata(kind, id)
    } catch (error) {
      logError('catalog:similar:meta', error)
      return []
    }
  }
  const candidates = exclude.size ? pool.filter((item) => !exclude.has(item.id)) : pool
  return rankSimilarTitles(source, candidates, SIMILAR_LIMIT)
}

/**
 * Cached (7d) similar titles for one catalog id: TMDB's recommendations
 * when TMDB is connected, otherwise (or when TMDB has nothing) a
 * genre-ranked pull from the local catalog. Falls back to a stale cache
 * entry rather than failing the caller, matching relatedAnime above.
 *
 * Anime skips TMDB entirely — Kitsu ids have no IMDb mapping anywhere in
 * this app (see metadata()'s own gating), so there's nothing to look a
 * TMDB record up by. Kitsu's genre/category titles are already on the
 * catalog entry, so local ranking works for anime unchanged — and Kitsu's
 * franchise relationship graph (relatedAnime, which is what this rail
 * used to show outright) becomes the exclusion list, exactly the job
 * TMDB's collection does on the movie path above. A sequel is not a
 * suggestion.
 */
async function similarTitles(kind: MediaKind, id: string): Promise<CatalogItem[]> {
  const key = `similar:v1:${kind}:${id}`
  const db = getDatabase()
  const cached = db.getCache<CatalogItem[]>(key)
  if (cached) return cached

  try {
    const remote = kind === 'anime' ? [] : await tmdbSimilar(kind, id)
    const exclude =
      kind === 'anime'
        ? new Set((await relatedAnime(id)).map((item) => item.id).filter(Boolean))
        : new Set<string>()
    const result = remote.length ? remote : await localSimilar(kind, id, exclude)
    // A real answer is stable for a week. An empty one usually isn't a
    // fact about the title — it's a catalog that hadn't been fetched yet,
    // or TMDB having a bad moment — so it gets a short TTL instead of
    // being locked in for seven days. Still cached, so a genuinely
    // suggestion-less title doesn't re-run the whole lookup on every
    // visit the way the old code did.
    db.putCache(key, result, result.length ? 7 * 24 * 60 * 60 * 1000 : 60 * 60 * 1000)
    return result
  } catch (error) {
    logError('catalog:similar', error)
    return db.getCache<CatalogItem[]>(key, { allowExpired: true }) || []
  }
}

/** One Cinemeta top-catalog page at an absolute skip offset — the deep
 *  scan's stride into territory the standing crawl never reaches. Same
 *  lightweight normalisation — but FAILURE IS NULL, not an empty page.
 *  The deep scan's bookmark advances past what it has seen, and a
 *  transient fetch failure disguised as emptiness would advance it past
 *  titles it never saw, omitting them from the index forever. Empty
 *  means the upstream genuinely had nothing there. */
async function cinemetaPageAt(
  kind: Exclude<MediaKind, 'anime'>,
  skip: number,
  priority: TaskPriority
): Promise<CatalogItem[] | null> {
  try {
    const result = await cinemetaJson<{ metas?: RawApiPayload[] }>(
      `/catalog/${kind}/top/skip=${skip}.json`,
      { priority, label: `${kind} deep scan (skip ${skip})` }
    )
    return (result.metas || []).map((x) => normalizeMeta(x, kind, true))
  } catch {
    return null
  }
}

/** One walk of a kind's deep scan — see deepScanChunk for how a second
 *  caller joins or supersedes it. */
interface DeepScanRun {
  promise: Promise<DeepScanReport>
  priority: TaskPriority
  /** Asks the walk to stop at its last safe group. Idempotent. */
  cancel: () => void
}

/** What a walk polls between groups, and races its fetches against. */
interface DeepScanCancel {
  readonly cancelled: boolean
  readonly signal: Promise<'cancelled'>
}

/** In-flight deep scans, at most one walk per kind — a second caller
 *  joins or supersedes it, never doubles it. See deepScanChunk. */
const deepScansInFlight = new Map<MediaKind, DeepScanRun>()

interface DeepScanState {
  offset: number
  lastAt?: number
  lastAdded?: number
  exhausted?: boolean
}

function deepScanState(kind: MediaKind): DeepScanState {
  return (
    getDatabase().getCache<DeepScanState>(`${DEEP_SCAN_OFFSET_KEY}:${kind}`, {
      allowExpired: true
    }) ?? { offset: 0 }
  )
}

/**
 * One chunk of the deep scan: walk the next stretch of the upstream
 * catalog, add what the index has never seen, advance the bookmark.
 *
 * The offset starts where the STANDING crawl's coverage ends, so the
 * first press begins in new territory rather than re-reading what the
 * six-hourly refresh already maintains. `exhausted` is the honest end:
 * a stretch that comes back entirely empty means the upstream has no
 * more to give, and the button should say so instead of inviting
 * another press at the void.
 */
/**
 * One chunk of the deep scan, at most one walk per kind: the button and
 * the hourly background job (backgroundJobs.ts) share this. Which of the
 * two joins the other, and which supersedes it, is the `priority`
 * parameter's story below.
 */
export function deepScanChunk(
  kind: MediaKind,
  /** The lane the page fetches go out on. The button's press is
   *  'background' (a person is waiting on it); the hourly job passes
   *  'maintenance', which critical pressure suspends outright — a scan
   *  that started while idle must not keep 120 requests going once
   *  playback begins.
   *
   *  Two walks of one kind never run together, but joining is not
   *  symmetric. The job arriving during a press's walk joins it: that walk
   *  is the person's, and its lane is right. A press arriving during the
   *  job's walk must NOT join it — under playback pressure the job's lane
   *  never dispatches, so the press would wait out the film with the
   *  button frozen. The job's walk is stopped at its last safe group (the
   *  bookmark stays honest; its in-flight fetches finish on their own and
   *  are discarded) and the press walks on from there in its own lane. */
  priority: TaskPriority = 'background'
): Promise<DeepScanReport> {
  const running = deepScansInFlight.get(kind)
  if (running) {
    if (PRIORITY_RANK[priority] >= PRIORITY_RANK[running.priority]) return running.promise
    running.cancel()
    const walkOn = (): Promise<DeepScanReport> => deepScanChunk(kind, priority)
    return running.promise.then(walkOn, walkOn)
  }
  let cancelled = false
  let onCancel: (() => void) | null = null
  const signal = new Promise<'cancelled'>((resolve) => {
    onCancel = () => resolve('cancelled')
  })
  const cancel: DeepScanCancel = {
    get cancelled() {
      return cancelled
    },
    signal
  }
  const run: DeepScanRun = {
    priority,
    cancel: () => {
      cancelled = true
      onCancel?.()
    },
    promise: runDeepScan(kind, priority, cancel).finally(() => {
      if (deepScansInFlight.get(kind) === run) deepScansInFlight.delete(kind)
    })
  }
  deepScansInFlight.set(kind, run)
  return run.promise
}

async function runDeepScan(
  kind: MediaKind,
  priority: TaskPriority,
  cancel: DeepScanCancel
): Promise<DeepScanReport> {
  const db = getDatabase()
  const state = deepScanState(kind)
  // A persisted `exhausted` is honoured: the last chunk walked the whole
  // stretch and found nothing, so another press within the recheck
  // window would re-issue 40-50 requests at known emptiness and march
  // the bookmark further into the void — including after a restart.
  // After the window, one fresh chunk checks whether upstream has grown.
  if (state.exhausted && state.lastAt && Date.now() - state.lastAt < EXHAUSTED_RECHECK_MS) {
    return {
      kind,
      scanned: 0,
      added: 0,
      indexTotal: db.indexCount(kind),
      offset: state.offset,
      exhausted: true
    }
  }
  const crawlDepth =
    kind === 'anime' ? ANIME_CATALOG_DEPTH : (CINEMETA_EXTRA_PAGES + 1) * CINEMETA_PAGE_SIZE
  const startOffset = Math.max(state.offset, crawlDepth)
  const pageSize = kind === 'anime' ? KITSU_PAGE_SIZE : CINEMETA_PAGE_SIZE
  const pagesTotal = kind === 'anime' ? DEEP_SCAN_KITSU_PAGES : DEEP_SCAN_CINEMETA_PAGES
  // Deep rows rank BELOW everything already indexed, not merely past the
  // upstream offset: the standing catalog is a MERGED list (Simkl
  // trending + Cinemeta, grouped anime) whose ranks can extend past any
  // upstream offset, and starting at the offset would interleave deep
  // rows into the curated ordering.
  const rankFloor = Math.max(startOffset, db.indexMaxRank(kind) + 1)

  const progress = (pagesDone: number, added: number): void => {
    sendToRenderer(MEDIA_HUB_CHANNELS.catalogDeepScanEvent, {
      kind,
      pagesDone,
      pagesTotal,
      added
    } satisfies DeepScanEvent)
  }

  let scanned = 0
  let added = 0
  let sawAnyRows = false
  // Pages the bookmark may safely move past: their rows were fetched AND
  // written. A failed fetch or a rolled-back write freezes this at the
  // last good page, so the next press resumes exactly there — the
  // bookmark never claims coverage the index does not have.
  let pagesCompleted = 0
  let halted = false
  progress(0, 0)
  // Pages run through the same lanes as everything else, a few at a
  // time — this is a background dig, not a race. Groups of five keep
  // the progress line moving without hammering the lane.
  for (let group = 0; group * 5 < pagesTotal; group++) {
    const pageIndexes = Array.from(
      { length: Math.min(5, pagesTotal - group * 5) },
      (_, i) => group * 5 + i
    )
    // Superseded (see deepScanChunk): stop with the bookmark at the last
    // group that was fetched AND written. Checked before each group, and
    // raced against the group's own fetches, which under playback pressure
    // may never dispatch in this lane at all.
    if (cancel.cancelled) {
      halted = true
      break
    }
    const fetched = Promise.all(
      pageIndexes.map((page) => {
        const skip = startOffset + page * pageSize
        return kind === 'anime'
          ? kitsuPage(skip, priority).catch(() => null)
          : cinemetaPageAt(kind, skip, priority)
      })
    )
    const outcome = await Promise.race([fetched, cancel.signal])
    if (outcome === 'cancelled') {
      halted = true
      break
    }
    const pages = outcome
    // Everything before the first FAILED page is usable; nothing after
    // it may count, or the bookmark would skip the failed page's titles
    // forever (rows past the gap will be re-fetched next press — the
    // skip set makes that re-read free).
    const firstFailed = pages.findIndex((page) => page === null)
    const usable = (firstFailed === -1 ? pages : pages.slice(0, firstFailed)) as CatalogItem[][]
    const items = usable.flat()
    scanned += items.length
    if (items.length > 0) sawAnyRows = true
    const existing = db.indexExistingIds(
      kind,
      items.map((item) => item.id)
    )
    if (existing === null) {
      // Membership could not be established — halt with the bookmark
      // still before this group, exactly like a failed fetch. Advancing
      // here would skip the whole chunk while writing none of it.
      halted = true
      break
    }
    const { add } = planDeepScanBatch(items, existing)
    if (add.length) {
      // Rank the deep rows BELOW everything already indexed — see
      // rankFloor above.
      const written = db.indexUpsert(kind, add, {
        source: 'deep-scan',
        rankBase: rankFloor + group * 5 * pageSize
      })
      if (!written) {
        // The transaction rolled back; nothing landed. Stop with the
        // bookmark still BEFORE this group.
        halted = true
        break
      }
      added += add.length
    }
    pagesCompleted = group * 5 + usable.length
    progress(Math.min((group + 1) * 5, pagesTotal), added)
    if (firstFailed !== -1) {
      halted = true
      break
    }
  }

  // Exhaustion is only claimable for a CLEAN walk: a halted chunk saw a
  // failure, not the end of the catalog.
  const exhausted = !halted && !sawAnyRows
  const nextState: DeepScanState = {
    offset: startOffset + pagesCompleted * pageSize,
    lastAt: Date.now(),
    lastAdded: added,
    exhausted
  }
  db.putCache(`${DEEP_SCAN_OFFSET_KEY}:${kind}`, nextState, DEEP_SCAN_STATE_TTL_MS, {
    durable: true
  })
  return {
    kind,
    scanned,
    added,
    indexTotal: db.indexCount(kind),
    offset: nextState.offset,
    exhausted
  }
}

interface CatalogListPayload {
  kind?: unknown
  force?: unknown
}

interface CatalogFacetsPayload {
  kind?: unknown
}

interface CatalogMetaPayload {
  type: MediaKind
  id: string
}

interface CatalogSearchPayload {
  kind?: unknown
  query?: unknown
  /** Answer with a CatalogSearchResult (the list and whether the provider
   *  could be reached) instead of the bare list. */
  report?: unknown
}

interface CatalogRelatedPayload {
  type: MediaKind
  id: string
}

/** Registers catalog:list/meta/search/related and tmdb:connect/disconnect. */
export function registerCatalogIpc(): void {
  handle<CatalogListPayload, CatalogListing>(
    MEDIA_HUB_CHANNELS.catalogList,
    async (_e, payload) => {
      const kind = payload?.kind
      const force = payload?.force === true
      if (!isValidCatalogKind(kind)) throw new Error('Unsupported catalog.')
      const listing = await catalogListing(kind, force)
      // STAGE 4: the renderer gets the candidate POOL, not the blob —
      // see CANDIDATE_POOL_LIMIT. Everything needing titles beyond the
      // pool reads the index (catalog:query / catalog:byIds).
      return { ...listing, items: listing.items.slice(0, CANDIDATE_POOL_LIMIT) }
    }
  )

  // Id-matching without an array to scan: rows for exactly these ids,
  // straight from the index, all kinds (a tt id can be both a movie and
  // a series row — the caller dedupes by its own rules). What lets My
  // Stuff and the Planned row keep every tracked title visible however
  // small the pool and however deep the index. NO CAP: the renderer
  // records the answer under the full request key, so a truncated
  // answer would read as "those titles are gone" — the database layer
  // already chunks unbounded input, 400 ids per statement.
  handle<{ ids?: unknown }, CatalogByIdsResult>(
    MEDIA_HUB_CHANNELS.catalogByIds,
    async (_e, payload) => {
      const ids = Array.isArray(payload?.ids)
        ? payload.ids.filter((id): id is string => typeof id === 'string')
        : []
      if (!ids.length) return { items: [], completedIds: [] }
      // A later season's card is complete when that season of its show is.
      const answer = getDatabase().indexByIds(ids, laterSeasons())
      return { ...answer, items: withCurrentShowTotals(answer.items) }
    }
  )

  // STAGE 5: dig one chunk deeper, on purpose, from the library page.
  // Single-flight per kind — a second press joins the running chunk.
  handle<{ kind?: unknown }, DeepScanReport>(
    MEDIA_HUB_CHANNELS.catalogDeepScan,
    async (_e, payload) => {
      const kind = payload?.kind
      if (!isValidCatalogKind(kind)) throw new Error('Unsupported catalog.')
      return deepScanChunk(kind)
    }
  )

  // Reads the index directly and does NOT crawl. That is deliberate: this is
  // a keystroke-driven path (every filter change is a new query), and a
  // handler that could trigger a six-hourly crawl on a dropdown change would
  // put a network round trip behind a UI control. Filling the index stays the
  // job of catalog:list and the background refresh; this only ever reports
  // what is already there.
  handle<CatalogQuery, CatalogQueryResult>(MEDIA_HUB_CHANNELS.catalogQuery, async (_e, query) => {
    if (!isValidCatalogKind(query?.kind)) throw new Error('Unsupported catalog.')
    // The index keeps a row for every season of a merged anime. The grid
    // shows the show, and leaves out each season that opens as the show
    // (laterSeasons, the same answer laterSeasonOf gives one id at a time).
    // A show's row knows only its first season; its card is given the show's
    // totals (withCurrentShowTotals).
    if (query.kind !== 'anime') return getDatabase().indexQuery(query)
    const page = getDatabase().indexQuery(query, laterSeasons())
    return { ...page, items: withCurrentShowTotals(page.items) }
  })

  handle<CatalogFacetsPayload, CatalogFacets>(
    MEDIA_HUB_CHANNELS.catalogFacets,
    async (_e, { kind }) => {
      if (!isValidCatalogKind(kind)) throw new Error('Unsupported catalog.')
      return getDatabase().indexFacets(kind)
    }
  )

  handle<CatalogMetaPayload, CatalogItem>(
    MEDIA_HUB_CHANNELS.catalogMeta,
    async (_e, { type, id }) => {
      const item = await metadata(type, id)
      // A later season of a merged anime, asked for by its own id (a plan
      // card pulled from a service, a sequel link). Answered as itself, with
      // where it belongs, so the screen that asked opens the show — see
      // CatalogItem.seasonOf. Worked out per request rather than cached with
      // the item: the grouping can change under a day-old entry.
      const show = type === 'anime' ? laterSeasonOf(String(id)) : null
      return show ? { ...item, seasonOf: show } : item
    }
  )

  // The bare list unless the caller asks for the report: a caller written
  // before the report existed reads the same answer it always has.
  handle<CatalogSearchPayload, CatalogItem[] | CatalogSearchResult>(
    MEDIA_HUB_CHANNELS.catalogSearch,
    async (_e, { kind, query, report }) => {
      if (!isValidCatalogKind(kind)) throw new Error('Unsupported catalog.')
      const result = await searchCatalog(kind, String(query || '').trim())
      return report === true ? result : result.items
    }
  )

  handle<CatalogRelatedPayload, CatalogItem[]>(
    MEDIA_HUB_CHANNELS.catalogRelated,
    async (_e, { type, id }) => {
      if (!isValidCatalogKind(type)) return []
      return similarTitles(type, id)
    }
  )

  handle<{ person: string }, PersonCreditsResult>(
    MEDIA_HUB_CHANNELS.catalogPerson,
    async (_e, payload) => {
      const person = String(payload?.person ?? '').trim()
      const empty = { person, cast: [], creators: [] }
      if (!person) return empty

      // All three catalogs, from cache only (`false` skips the refresh): this
      // answers a click on a name, and crawling Kitsu for two thousand anime
      // to do it would be a twenty-second wait for a list of four films.
      const pools = await Promise.all(
        (['movie', 'series', 'anime'] as const).map((kind) =>
          catalogData(kind, false, 'interactive').catch(() => [] as CatalogItem[])
        )
      )
      const pool = pools.flat()
      const byId = new Map(pool.map((item) => [String(item.id), item]))
      const { cast, creators } = titlesFeaturing(byId.keys(), person)
      const resolve = (ids: string[]): CatalogItem[] =>
        ids.map((id) => byId.get(id)).filter((item): item is CatalogItem => Boolean(item))
      return { person, cast: resolve(cast), creators: resolve(creators) }
    }
  )

  // catalog:providers is gone with the panel it fed. It was a TMDB
  // round trip per detail page for JustWatch rent-and-buy links —
  // a request and a parse for the one thing somebody using this app
  // is least likely to want. watchRegion stays: contentRating and the
  // settings snapshot both still need to know the region.

  handle<{ type: MediaKind; id: string }, { rating: string; region: string }>(
    MEDIA_HUB_CHANNELS.catalogRating,
    async (_e, payload) => {
      const type = payload?.type
      if (!isValidCatalogKind(type)) return { rating: '', region: watchRegion() }
      return {
        rating: await contentRating(type, String(payload?.id ?? '')),
        region: watchRegion()
      }
    }
  )

  handle<{ id: string }, TitleCollectionResult>(
    MEDIA_HUB_CHANNELS.catalogCollection,
    async (_e, payload) => titleCollection(String(payload?.id ?? ''))
  )

  handle<string, ConnectResult>(MEDIA_HUB_CHANNELS.tmdbConnect, async (_e, raw) => {
    const value = String(raw || '').trim()
    if (!value) return { ok: false, message: 'Enter a TMDB API key.' }
    try {
      const result = await fetchJson<{ success?: boolean }>(
        `https://api.themoviedb.org/3/authentication?api_key=${encodeURIComponent(value)}`
      )
      if (!result.success) return { ok: false, message: 'That TMDB API key was rejected.' }
      const s = readSettings()
      s.tmdbApiKey = encrypt(value)
      writeSettings(s)
      return { ok: true, message: 'TMDB connected.' }
    } catch (error) {
      return { ok: false, message: (error as Error).message }
    }
  })

  handle<undefined, ConnectResult>(MEDIA_HUB_CHANNELS.tmdbDisconnect, () => {
    const s = readSettings()
    delete s.tmdbApiKey
    writeSettings(s)
    return { ok: true }
  })
}
