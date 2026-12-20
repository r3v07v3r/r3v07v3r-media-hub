'use client'

// Shared movie/series/anime detail page — one implementation driven by a
// DetailAdapterConfig (see lib/mediaHub/detailAdapters.ts), same pattern
// CategoryPage.tsx already uses for the Movies/Series/Anime browse pages.
// Real backend data throughout: catalog:meta for the full item (including
// the episode list categoryFilters' catalogItemToMediaItem discards —
// see adapters.ts), catalog:related for similar titles (empty for series
// — the backend has no series branch, see catalog.ts's registerCatalogIpc
// — surfaced honestly rather than hidden), and tracking:title-state for
// real per-episode watched state (which specific episodes were watched,
// not just "N of M" — a strictly more accurate source than the aggregate
// count continueWatchingEntryToItem synthesizes progress bars from).

import { useEffect, useMemo, useState } from 'react'
import { useLocation, useNavigate, useParams } from 'react-router-dom'
import { useAppState } from '@renderer/context/AppStateContext'
import { airedEpisodes, catalogItemToMediaItem } from '@renderer/lib/mediaHub/adapters'
import { DETAIL_CONFIGS } from '@renderer/lib/mediaHub/detailAdapters'
import { useRestoreBrowsingOrigin } from '@renderer/lib/mediaHub/useRestoreBrowsingOrigin'
import type {
  AnimeStoryLink,
  AnimeStoryOrder,
  AnimeTimelineEntry,
  CatalogItem,
  Episode,
  EpisodePlaybackPosition,
  HistoryEntry,
  MediaKind,
  UnsentService
} from '@shared/media-hub/types'
import type { MediaItem } from '@renderer/types'
import { ContextBackButton } from '@renderer/components/detail/ContextBackButton'
import { DetailHero } from '@renderer/components/detail/DetailHero'
import { AboutPanel } from '@renderer/components/detail/AboutPanel'
import { EpisodesSection } from '@renderer/components/detail/EpisodesSection'
import type { EpisodeResume } from '@renderer/components/detail/EpisodesSection'
import { RatingsPanel } from '@renderer/components/detail/RatingsPanel'
import { RequestPanel } from '@renderer/components/detail/RequestPanel'
import { CollectionPanel } from '@renderer/components/detail/CollectionPanel'
import { ProgressPanel } from '@renderer/components/detail/ProgressPanel'
import { GenresPanel } from '@renderer/components/detail/GenresPanel'
import { SimilarPanel } from '@renderer/components/detail/SimilarPanel'
import { AnimeStoryPanel } from '@renderer/components/detail/AnimeStoryPanel'
import { readStoryOrder, writeStoryOrder } from '@renderer/lib/mediaHub/storyOrder'
import styles from './MediaDetailPage.module.css'
import { playableEpisodesInOrder } from '@shared/media-hub/nextEpisode'
import { isRegularEpisode } from '@shared/media-hub/catalog-logic'
import { isUpcomingEpisode } from '@renderer/lib/mediaHub/releaseDate'
import { resolveArtwork } from '@renderer/lib/artwork'

type FetchStatus = 'loading' | 'ready' | 'error'

const NO_HISTORY: HistoryEntry[] = []

function episodeKey(season: number | null | undefined, episode: number | null | undefined): string {
  return `${season ?? ''}:${episode ?? ''}`
}

/** Adds or removes one (season, episode) row from a local `history` snapshot
 *  without a round trip — the mark/unmark IPC call writes the real row
 *  synchronously before it ever awaits Simkl/Trakt/MAL, so by the time that
 *  call resolves the local database already agrees with this. Applying it
 *  here too means the grid updates the instant a click happens rather than
 *  after a second `tracking:list` fetch, which matters most exactly when
 *  someone is marking a run of episodes watched back to back. `watchedAt`
 *  is a local guess (now) — close enough for the tile's own watched/
 *  unwatched styling, which is all this optimistic copy is read for; the
 *  background refresh below still fetches the real value. */
function applyOptimisticMark(
  history: HistoryEntry[],
  id: string,
  type: MediaKind,
  season: number | null,
  episode: number | null,
  watched: boolean
): HistoryEntry[] {
  const matches = (h: HistoryEntry) => h.id === id && h.season === season && h.episode === episode
  if (!watched) return history.filter((h) => !matches(h))
  if (history.some(matches)) return history
  return [...history, { id, type, season, episode, watchedAt: new Date().toISOString() }]
}

export function MediaDetailPage({ kind }: { kind: MediaKind }) {
  const { id } = useParams<{ id: string }>()
  const navigate = useNavigate()
  const config = DETAIL_CONFIGS[kind]
  const {
    browsingOrigin,
    popBrowsingOrigin,
    myList,
    continueWatching,
    startPartyPlayback,
    playbackMedia,
    catalog,
    pushNotification,
    openDetail,
    watchStatusVersion,
    refreshWatchStatus
  } = useAppState()

  const [catalogItem, setCatalogItem] = useState<CatalogItem | null>(null)
  const [metaStatus, setMetaStatus] = useState<FetchStatus>('loading')

  const [related, setRelated] = useState<MediaItem[]>([])
  const [relatedStatus, setRelatedStatus] = useState<FetchStatus>('loading')

  const [storyLinks, setStoryLinks] = useState<AnimeStoryLink[]>([])
  const [storyTimeline, setStoryTimeline] = useState<AnimeTimelineEntry[]>([])
  const [storyTimelineChecked, setStoryTimelineChecked] = useState(true)
  const [storyStatus, setStoryStatus] = useState<FetchStatus>('loading')
  const [storyChecked, setStoryChecked] = useState(false)
  // Release or story order for the franchise guide, as last chosen here.
  const [storyOrder, setStoryOrder] = useState<AnimeStoryOrder>(readStoryOrder)

  const [historyRows, setHistory] = useState<HistoryEntry[]>([])
  // Which title `historyRows` belongs to. This page is reused across titles
  // (see the primary fetch below), so until the new title's rows arrive the
  // old title's would otherwise tick the new grid's tiles. A refetch for the
  // SAME title (watchStatusVersion) keeps showing the current rows instead
  // of blanking them.
  const [historyLoadedFor, setHistoryLoadedFor] = useState<string | null>(null)
  const historyReady = historyLoadedFor === id
  const history = historyReady ? historyRows : NO_HISTORY

  // Resume bookmarks for every episode of this title, in one call (see
  // EpisodePlaybackPosition's doc comment) — what the episode grid draws
  // its per-tile "N min left" slivers from. Purely decorative: no loading
  // state and no error surface, since a tile without a sliver is exactly
  // what an episode nobody has started looks like anyway.
  const [positions, setPositions] = useState<EpisodePlaybackPosition[]>([])

  const [showTrailer, setShowTrailer] = useState(false)
  // null means "no explicit choice yet" — falls back to the season
  // containing the next-to-play episode (or the first season) below,
  // computed at render time rather than synced via an effect so picking
  // a season doesn't cost an extra render pass, and so it stays correct
  // if `nextEpisode` itself changes later (e.g. after marking an episode
  // watched) without needing to explicitly reset anything.
  const [selectedSeasonOverride, setSelectedSeasonOverride] = useState<number | null>(null)
  // The season a link to a LATER season of a merged anime asked for — the
  // primary fetch below sends such a link on to the show's page and leaves
  // this behind in the navigation state. It ranks under an explicit pick
  // and over the next-to-play default, and only while it names a season
  // this title really has.
  const location = useLocation()
  const openedSeason = (location.state as { season?: number } | null)?.season ?? null
  // A navigation that names a season outranks a pick made before it. The title
  // may be the one already open (a link from outside the app), and then the
  // reset in the primary fetch below never runs.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- a new navigation is the event being answered
    if (openedSeason !== null) setSelectedSeasonOverride(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- per navigation, also when it names the same season again
  }, [location.key])

  // Primary fetch — the one thing the page genuinely can't render without.
  useEffect(() => {
    if (!id) return
    let cancelled = false
    // eslint-disable-next-line react-hooks/set-state-in-effect -- same "reset loading before the fetch starts" pattern hooks.ts's useMediaHubBrowseCatalog/useMediaHubHomeFeed already use
    setMetaStatus('loading')
    setCatalogItem(null)
    setShowTrailer(false)
    // MediaDetailPage is reused across titles (App.tsx's route has no
    // `key={id}`, so navigating from one detail page to another re-renders
    // this same instance rather than remounting it) — without this, a
    // season explicitly picked on the PREVIOUS title survives into this
    // one. If that stale season number doesn't exist here (e.g. leaving a
    // title with a season-0 "Specials" entry for one that starts at season
    // 1, such as BLEACH: Sennen Kessen-hen), the episode grid renders empty
    // and no season pill shows active until the person clicks one by hand.
    setSelectedSeasonOverride(null)
    const api = window.api?.mediaHub
    if (!api) {
      setMetaStatus('error')
      return
    }
    api.catalog
      .meta(kind, id)
      .then((item) => {
        if (cancelled) return
        // A later season of a merged anime, opened by its own id (a plan
        // card pulled from a service, a sequel link): the show's page, at
        // that season. A merged season has no page of its own — anything
        // watched from one was saved under an id the show never read. In
        // place of this entry, so Back still leaves the title.
        if (item.seasonOf) {
          navigate(`/${config.path}/${item.seasonOf.id}`, {
            replace: true,
            state: { season: item.seasonOf.season }
          })
          return
        }
        setCatalogItem(item)
        setMetaStatus('ready')
      })
      .catch(() => {
        if (cancelled) return
        setMetaStatus('error')
      })
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- config.path follows kind, and navigate's identity changes with the location: as a dep it would refetch the title on every navigation that keeps this page
  }, [kind, id])

  // Finished describes this release. A direct story lookup makes the
  // next/previous title explicit instead of hiding it from Similar.
  useEffect(() => {
    if (!id || kind !== 'anime') return
    let cancelled = false
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setStoryStatus('loading')
    setStoryChecked(false)
    const api = window.api?.mediaHub
    if (!api) {
      setStoryStatus('error')
      return
    }
    api.catalog
      .story(kind, id, storyOrder)
      .then((result) => {
        if (cancelled) return
        setStoryLinks(result.links)
        setStoryTimeline(result.timeline ?? [])
        setStoryTimelineChecked(result.timelineChecked !== false)
        setStoryChecked(result.checked)
        setStoryStatus('ready')
      })
      .catch(() => {
        if (!cancelled) setStoryStatus('error')
      })
    return () => {
      cancelled = true
    }
  }, [kind, id, storyOrder])

  // Secondary fetches — independent of the primary one and of each other,
  // so a failure (or, for series, a known-unsupported backend gap) in
  // either never blocks the hero/about/episode sections from rendering.
  useEffect(() => {
    if (!id) return
    // Every kind goes through this now. catalog:related used to return []
    // unconditionally for series, so this skipped the call entirely and
    // rendered a "not supported yet" note; similarTitles ranks series the
    // same way it ranks everything else (see catalog.ts).
    let cancelled = false
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setRelatedStatus('loading')
    const api = window.api?.mediaHub
    if (!api) {
      setRelatedStatus('error')
      return
    }
    api.catalog
      .related(kind, id)
      .then((items) => {
        if (cancelled) return
        setRelated(items.map((item) => catalogItemToMediaItem(item, { trackedIds: myList })))
        setRelatedStatus('ready')
      })
      .catch(() => {
        if (cancelled) return
        setRelatedStatus('error')
      })
    return () => {
      cancelled = true
    }
    // myList intentionally excluded — this only needs to seed inMyList
    // once per item fetch, not refetch every time a My List toggle
    // happens anywhere in the app.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kind, id])

  useEffect(() => {
    if (!id) return
    let cancelled = false
    const api = window.api?.mediaHub
    if (!api) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- nothing to wait for without a bridge
      setHistoryLoadedFor(id)
      return
    }
    // tracking:title-state, not tracking:list: the database rows for this
    // one title. tracking:list resolves metadata for EVERY tracked series
    // before it answers (for its newEpisodeCount/airing fields), which on a
    // long list left the grid unticked for seconds after the page opened.
    api.tracking
      .titleState(id)
      .then((state) => {
        if (cancelled) return
        setHistory(
          state.watched.map((w) => ({
            id,
            type: kind,
            season: w.season,
            episode: w.episode,
            watchedAt: null
          }))
        )
        setHistoryLoadedFor(id)
      })
      .catch(() => {
        // Stop saying "checking"; tiles read as unwatched, as before.
        if (!cancelled) setHistoryLoadedFor(id)
      })
    return () => {
      cancelled = true
    }
    // watchStatusVersion: this page's own history fetch is scoped to just
    // `id` and has no other way to learn about a mark-watched that happened
    // elsewhere (PlaybackOverlay's 80%-progress auto-mark, in particular) —
    // see AppStateContext's watchStatusVersion doc comment.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- kind follows the route with id; only labels the optimistic rows
  }, [id, watchStatusVersion])

  // Two triggers, because a bookmark and a watch are saved by different
  // things. watchStatusVersion covers the watch (PlayerOverlay's 80%
  // auto-mark bumps it), same as the history fetch above.
  //
  // `isPlaying` covers the bookmark. Stopping an episode BELOW that 80%
  // threshold saves a position without ever touching watch status — and
  // the player is its own window, so this page stays mounted throughout
  // and would otherwise keep showing no sliver on the episode just
  // stopped until something else happened to re-render it. playbackMedia
  // going back to null is the one signal that means "playback is over"
  // (see AppStateContext's stopPlayback), and PlayerOverlayWindow's
  // closePlayer now saves before raising the stop that clears it, so the
  // bookmark is already written by the time this re-reads. Narrowed to a
  // boolean so the fetch fires on the two edges rather than on every
  // playbackMedia identity change.
  const isPlaying = playbackMedia != null
  useEffect(() => {
    if (!id) return
    let cancelled = false
    const api = window.api?.mediaHub
    if (!api) return
    api.tracking
      .listPositions({ id })
      .then((result) => {
        if (!cancelled) setPositions(result)
      })
      .catch(() => {
        if (!cancelled) setPositions([])
      })
    return () => {
      cancelled = true
    }
  }, [id, watchStatusVersion, isPlaying])

  const media = useMemo<MediaItem | null>(() => {
    if (catalogItem) return catalogItemToMediaItem(catalogItem, { trackedIds: myList })
    // Graceful degradation (no bridge, or the fetch failed): whatever's
    // already in the globally-loaded catalog is still real data, just a
    // narrower slice of it (no episode list, no trailers) — better than a
    // hard failure for a title the person was just looking at a card for.
    return catalog.find((m) => m.id === id) ?? null
  }, [catalogItem, catalog, id, myList])

  // The show art every episode tile falls back to when its episode has no
  // still of its own — see EpisodesSection.showArtwork.
  const showArtwork = useMemo(() => {
    if (!media) return undefined
    const art = resolveArtwork(media)
    return art.backdropUrl ?? art.posterUrl
  }, [media])

  // `kind` is Kitsu's kind of entry (a film, an OVA...), which the panel
  // names and a MediaItem does not carry.
  const storyItems = useMemo(
    () =>
      storyLinks.map((link) => ({
        ...link,
        kind: link.item.subtype,
        item: catalogItemToMediaItem(link.item, { trackedIds: myList })
      })),
    [storyLinks, myList]
  )
  const storyEntries = useMemo(
    () =>
      storyTimeline.map((entry) => ({
        ...entry,
        kind: entry.item.subtype,
        item: catalogItemToMediaItem(entry.item, { trackedIds: myList })
      })),
    [storyTimeline, myList]
  )

  const episodes = useMemo<Episode[]>(() => {
    if (!catalogItem?.videos?.length) return []
    return [...catalogItem.videos].sort((a, b) => a.season - b.season || a.episode - b.episode)
  }, [catalogItem])

  const seasons = useMemo<number[]>(() => {
    const set = new Set(episodes.map((e) => e.season))
    return Array.from(set).sort((a, b) => a - b)
  }, [episodes])

  // An anime's seasons that no entry at a connected Simkl or MyAnimeList
  // can be shown to be, so they are not sent there (tracking:unsent-seasons).
  // Asked of the id the page was built for, the show's.
  const [unsentSeasons, setUnsentSeasons] = useState<ReadonlyMap<number, UnsentService[]>>(
    () => new Map()
  )
  const showId = catalogItem?.id ?? ''
  const seasonsKey = seasons.join(',')
  useEffect(() => {
    let cancelled = false
    const api = window.api?.mediaHub
    if (kind !== 'anime' || !showId || !seasonsKey || !api?.tracking.unsentSeasons) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- nothing to ask for this page
      setUnsentSeasons(new Map())
      return
    }
    api.tracking
      .unsentSeasons(showId, seasonsKey.split(',').map(Number))
      .then((list) => {
        if (!cancelled) setUnsentSeasons(new Map(list.map((s) => [s.season, s.services])))
      })
      .catch(() => {
        if (!cancelled) setUnsentSeasons(new Map())
      })
    return () => {
      cancelled = true
    }
  }, [kind, showId, seasonsKey])

  // Real per-episode watched state from tracking history — a strictly
  // more accurate source than assuming "the first N in order" the way
  // continueWatchingEntryToItem's synthesized progress bar has to (see
  // that function's own comment on why: the backend only ever gave it an
  // aggregate watchedCount/totalCount, not which specific episodes).
  const watchedKeys = useMemo(() => {
    const set = new Set<string>()
    for (const h of history) {
      if (h.season != null && h.episode != null) set.add(episodeKey(h.season, h.episode))
    }
    return set
  }, [history])

  // Real per-episode resume state, keyed the same way watchedKeys is.
  // A bookmark with no duration recorded (savePlaybackPosition stores
  // duration as nullable) still gets a tile badge-less entry rather than
  // being dropped: "started, unknown how far" is worth showing, it just
  // can't say how much is left, and its percent falls back to the show's
  // own per-episode runtime when there is one.
  const resumeByKey = useMemo(() => {
    const map = new Map<string, EpisodeResume>()
    for (const p of positions) {
      if (p.season == null || p.episode == null) continue
      const duration =
        p.durationSeconds && p.durationSeconds > 0
          ? p.durationSeconds
          : media?.runtimeMinutes
            ? media.runtimeMinutes * 60
            : null
      if (!duration || p.positionSeconds <= 0) continue
      const percent = Math.min(100, Math.max(0, Math.round((p.positionSeconds / duration) * 100)))
      const remaining = Math.max(0, duration - p.positionSeconds)
      map.set(episodeKey(p.season, p.episode), {
        percent,
        // Rounded up, so the last 30 seconds read "1m left" rather than
        // "0m left" — which would look like a finished episode.
        remainingMinutes: Math.max(1, Math.ceil(remaining / 60))
      })
    }
    return map
  }, [positions, media?.runtimeMinutes])

  /** Watched-vs-total across this title's real episode list — the numbers
   *  the Tracked & Progress panel shows. Derived from the same
   *  (episodes, watchedKeys) pair the grid itself renders from, so the
   *  panel and the tiles can never disagree. Null when there's no episode
   *  list at all (a movie, or the degraded no-bridge path where `media`
   *  came from the cached catalog), leaving the panel on its old
   *  continueEntry-based fallback for those.
   *
   *  airedEpisodes, not a plain !unplayable filter: it's the same
   *  denominator adapters.ts's isSeriesCompleted uses for the "Completed"
   *  badge on a catalog card, so a currently-airing show someone is fully
   *  caught up on reads 100% here AND completed there. Counting the
   *  future-dated episodes Cinemeta/TMDB ship in `videos` would have left
   *  it short of 100% with episodes that don't exist yet sitting in the
   *  Unwatched total. The grid itself still shows them — what's coming is
   *  worth seeing, it just isn't progress.  */
  const episodeStats = useMemo(() => {
    const countable = airedEpisodes(episodes)
    if (countable.length === 0) return null
    return {
      watchedCount: countable.filter((e) => watchedKeys.has(episodeKey(e.season, e.episode)))
        .length,
      total: countable.length
    }
  }, [episodes, watchedKeys])

  const continueEntry = useMemo(
    () => (id ? continueWatching.find((c) => c.media.id === id) : undefined),
    [continueWatching, id]
  )

  // media.watched/completed come from catalogItemToMediaItem(catalogItem,
  // {trackedIds: myList}) above, which — unlike the full context the home/
  // category grids build with — never passes watchedIds/history, so those
  // fields are unconditionally false here. `history` (this page's own
  // tracking:title-state fetch, already this exact id's rows) is the real
  // source of truth for a movie's watched state instead.
  const movieWatched = history.length > 0

  // The same rule every card's Play uses (playableEpisodesInOrder: no
  // synthetic entries, no season-0 specials, nothing unaired), so this
  // page's Play and Next badge can never name an episode a card would not.
  // It used to re-derive the rule inline and missed two of those three.
  const playableInOrder = useMemo(() => playableEpisodesInOrder(episodes), [episodes])
  const nextEpisode = useMemo(
    () => playableInOrder.find((e) => !watchedKeys.has(episodeKey(e.season, e.episode))) ?? null,
    [playableInOrder, watchedKeys]
  )

  /** The earliest upcoming episode's own air date, for DetailHero's
   *  "Releases <date>" gate on a title that hasn't started airing at all
   *  yet. playableInOrder (nextEpisode's source) excludes every unaired
   *  episode by construction, so a show still fully in the future always
   *  has nextEpisode === null with nothing in it to read a date off of —
   *  the exact case this gate exists for. Only computed when there is no
   *  playable episode at all: once even one has aired, nextEpisode (or
   *  allEpisodesWatched) already answers the question correctly and this
   *  would just be redundant work re-sorting the full episode list. */
  const nextAiringDate = useMemo(() => {
    if (playableInOrder.length > 0) return undefined
    const upcoming = episodes
      .filter((e) => isRegularEpisode(e) && Number.isFinite(e.season) && Number.isFinite(e.episode))
      .slice()
      .sort((a, b) => a.season - b.season || a.episode - b.episode)[0]
    return upcoming?.released || undefined
  }, [playableInOrder, episodes])

  /** The same "nothing has aired" fact for a list whose upcoming episodes
   *  carry no date (every tile TBA — see Episode.upcoming): nextAiringDate
   *  is undefined for it, and without this the hero offered Play. Real
   *  episodes only, for the reason playableEpisodesInOrder skips specials:
   *  a title that is nothing but season-0 extras has playable tiles and is
   *  not "unreleased". */
  const notYetAired = useMemo(
    () =>
      playableInOrder.length === 0 &&
      episodes.some(
        (e) => isRegularEpisode(e) && Number.isFinite(e.season) && Number.isFinite(e.episode)
      ),
    [playableInOrder, episodes]
  )

  // The first REAL season, so a show that opens with a Specials block lands
  // on season 1 rather than on the OVAs.
  const selectedSeason =
    selectedSeasonOverride ??
    (openedSeason != null && seasons.includes(openedSeason) ? openedSeason : null) ??
    (seasons.length
      ? ((nextEpisode ?? playableInOrder[0] ?? episodes[0])?.season ?? seasons[0])
      : null)

  useRestoreBrowsingOrigin(metaStatus !== 'loading')

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key !== 'Escape') return
      // A fullscreen trailer (DetailHero): Escape leaves fullscreen and
      // nothing more. The page still receives the key, so without this it
      // also went back and took the trailer with it.
      if (document.fullscreenElement) {
        e.preventDefault()
        void document.exitFullscreen().catch(() => undefined)
        return
      }
      handleBack()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- handleBack is stable enough in intent; redefining it as a dep would just re-bind this listener every render for no behavioral difference
  }, [browsingOrigin, config.path])

  function handleBack(): void {
    // Pops as it goes, so a chain opened through the Rest of the series /
    // Similar panels unwinds one step per press all the way back to the
    // grid it started from. Reading the top without popping left the
    // button pointed at the page it had just returned to — /movies/:id
    // does not remount when only the id changes, so nothing downstream
    // ever consumed the entry.
    const origin = popBrowsingOrigin()
    navigate(origin ? origin.route : `/${config.path}`)
  }

  function handlePlay(season?: number, episode?: number): void {
    if (!media) return
    startPartyPlayback(
      config.isEpisodic
        ? {
            ...media,
            seasonNumber: season ?? nextEpisode?.season ?? 1,
            episodeNumber: episode ?? nextEpisode?.episode ?? 1,
            // Coordinates chosen here override whatever the media object
            // carried; a stale name must not ride along with them.
            episodeTitle: undefined
          }
        : media
    )
  }

  // handleWatchTogether lived here. The button that called it is gone
  // while rooms are reworked, and a room-joining code path with no way
  // to reach it is worse than none: it still compiles, still looks
  // maintained, and quietly rots against whatever rooms become.

  function handleGenreSelect(genre: string): void {
    navigate(`/${config.path}?genre=${encodeURIComponent(genre)}`)
  }

  async function handleMarkEpisodeWatched(episode: Episode, watched: boolean): Promise<void> {
    const api = window.api?.mediaHub
    if (!api || !media) return
    const item = {
      id: media.id,
      type: kind,
      title: media.title,
      poster: media.posterUrl ?? '',
      year: media.releaseYear ? String(media.releaseYear) : '',
      ...(media.totalEpisodes != null ? { totalEpisodes: media.totalEpisodes } : {})
    }
    const previous = history
    setHistory((h) =>
      applyOptimisticMark(h, media.id, kind, episode.season, episode.episode, watched)
    )
    const call = watched ? api.tracking.markWatched : api.tracking.unmarkWatched
    try {
      await call({ item, playback: { season: episode.season, episode: episode.episode } })
      // The optimistic setHistory above already shows the right state
      // instantly; this reconciles it with the real record (real
      // watchedAt, any server-side correction) and — via
      // watchStatusVersion — propagates to the catalog grids and
      // personalized rails, which have no other way to learn of this.
      // One bump, not a second manual tracking.list() read: refreshWatchStatus
      // re-runs this page's own history effect on its own.
      refreshWatchStatus()
    } catch {
      setHistory(previous)
      pushNotification({ tone: 'error', message: 'Could not update watched status.' })
    }
  }

  /** Bulk equivalent of handleMarkEpisodeWatched for a shift/ctrl-selected
   *  run of episodes (EpisodesSection's own selection UI) — same optimistic-
   *  then-reconcile shape, just applied to every selected episode at once so
   *  marking 7-8 episodes reads as one instant update instead of a visible
   *  step per click. Selection only ever holds episodes from the single
   *  season currently on screen (EpisodesSection resets it on season
   *  change), so the real batch IPC (one Simkl call for the whole set) can
   *  be used for the watched direction exactly as handleMarkSeasonWatched
   *  already does; unwatched has no batch endpoint, so those go out in
   *  parallel the same way that function's own unwatched branch does. */
  async function handleMarkManyWatched(eps: Episode[], watched: boolean): Promise<void> {
    const api = window.api?.mediaHub
    if (!api || !media || eps.length === 0) return
    const item = {
      id: media.id,
      type: kind,
      title: media.title,
      poster: media.posterUrl ?? '',
      year: media.releaseYear ? String(media.releaseYear) : '',
      ...(media.totalEpisodes != null ? { totalEpisodes: media.totalEpisodes } : {})
    }
    const previous = history
    setHistory((h) =>
      eps.reduce(
        (acc, ep) => applyOptimisticMark(acc, media.id, kind, ep.season, ep.episode, watched),
        h
      )
    )
    try {
      if (watched) {
        await api.tracking.markSeasonWatched({
          item,
          season: eps[0].season,
          episodes: eps.map((e) => ({ season: e.season, episode: e.episode }))
        })
      } else {
        await Promise.all(
          eps.map((e) =>
            api.tracking.unmarkWatched({ item, playback: { season: e.season, episode: e.episode } })
          )
        )
      }
      refreshWatchStatus()
    } catch {
      setHistory(previous)
      pushNotification({ tone: 'error', message: 'Could not update watched status.' })
    }
  }

  /**
   * "Mark season watched" has a real batch IPC (tracking:mark-season-watched
   * — one Simkl sync call for every episode in the season, see
   * main/media-hub/tracking.ts). "Mark season unwatched" has no batch
   * equivalent on the backend, so it's real per-episode
   * tracking:unmark-watched calls run in parallel instead — same
   * underlying primitive handleMarkEpisodeWatched above uses one at a
   * time, just fired for the whole season at once here.
   */
  async function handleMarkSeasonWatched(season: number, watched: boolean): Promise<void> {
    const api = window.api?.mediaHub
    if (!api || !media) return
    // e.unplayable (see disambiguateVideos in core.ts) has no real
    // (season, episode) coordinate — sending it through markSeasonWatched/
    // unmarkWatched would push a fabricated (0, -N) pair into local
    // history and Simkl sync for a promotional clip that was never a real
    // episode. An episode that has not aired (isUpcomingEpisode — the same
    // test that hides its tile's Play and menu) is left out of the WATCHED
    // direction for a related reason: nobody has seen next week's episode,
    // and "Mark season watched" on a season still airing means "everything
    // out so far", not a history entry Simkl would carry for something that
    // does not exist yet. Unwatched still sweeps the whole season, so a mark
    // that landed on such an episode before this rule existed can be undone.
    const seasonEpisodes = episodes.filter(
      (e) => e.season === season && !e.unplayable && (!watched || !isUpcomingEpisode(e))
    )
    if (seasonEpisodes.length === 0) return
    const item = {
      id: media.id,
      type: kind,
      title: media.title,
      poster: media.posterUrl ?? '',
      year: media.releaseYear ? String(media.releaseYear) : ''
    }
    const previous = history
    setHistory((h) =>
      seasonEpisodes.reduce(
        (acc, ep) => applyOptimisticMark(acc, media.id, kind, ep.season, ep.episode, watched),
        h
      )
    )
    try {
      if (watched) {
        await api.tracking.markSeasonWatched({
          item,
          season,
          episodes: seasonEpisodes.map((e) => ({ season: e.season, episode: e.episode }))
        })
      } else {
        await Promise.all(
          seasonEpisodes.map((e) =>
            api.tracking.unmarkWatched({ item, playback: { season: e.season, episode: e.episode } })
          )
        )
      }
      refreshWatchStatus()
    } catch {
      setHistory(previous)
      pushNotification({ tone: 'error', message: 'Could not update the season’s watched status.' })
    }
  }

  if (metaStatus === 'loading' && !media) {
    return (
      <div className={styles.page}>
        <ContextBackButton
          origin={browsingOrigin}
          fallbackLabel={config.label}
          onBack={handleBack}
        />
        <div
          className={styles.loadingState}
          aria-busy="true"
          aria-label={`Loading ${config.label.toLowerCase()} details`}
        >
          <div className={styles.loadingBackdrop} />
          <div className={styles.loadingLine} style={{ width: '38%' }} />
          <div className={styles.loadingLine} style={{ width: '58%' }} />
          <div className={styles.loadingLine} style={{ width: '24%' }} />
        </div>
      </div>
    )
  }

  if (!media) {
    return (
      <div className={styles.page}>
        <ContextBackButton
          origin={browsingOrigin}
          fallbackLabel={config.label}
          onBack={handleBack}
        />
        <div className={styles.errorState} role="alert">
          <h1>Couldn&apos;t load this title</h1>
          <p>
            It may no longer be in your catalog, or the media hub backend couldn&apos;t be reached.
          </p>
        </div>
      </div>
    )
  }

  return (
    <div className={styles.page}>
      <ContextBackButton origin={browsingOrigin} fallbackLabel={config.label} onBack={handleBack} />

      <DetailHero
        media={media}
        config={config}
        continueEntry={continueEntry}
        nextEpisode={nextEpisode}
        // Judged against the episodes that have AIRED and count: a show
        // whose every episode is still to come has nothing to play next,
        // but nobody has watched it either.
        allEpisodesWatched={playableInOrder.length > 0 && !nextEpisode}
        nextAiringDate={nextAiringDate}
        notYetAired={notYetAired}
        trailer={catalogItem?.trailers?.[0]}
        showTrailer={showTrailer}
        onToggleTrailer={() => setShowTrailer((v) => !v)}
        onPlay={() =>
          handlePlay(continueEntry?.media.seasonNumber, continueEntry?.media.episodeNumber)
        }
        onPlayEpisode={(ep) => handlePlay(ep.season, ep.episode)}
      />

      <div className={styles.main}>
        {config.isEpisodic ? (
          <>
            {/* About runs the full width of this column now — the
                Next-to-Play panel that used to sit beside it lives in the
                hero (see DetailHero's next-up card), so the synopsis, cast
                and story tags get the whole width instead of ~60% of it. */}
            <AboutPanel media={media} config={config} metaLoaded={metaStatus !== 'loading'} />
            {/* Genres stays ahead of the episode grid: a long-running
                series can have hundreds of episode cards below it, and a
                genre chip is a navigation control, not something to read
                at the end. Similar goes below the grid instead, per the
                request — it's the "what next, after this one" row, which
                belongs at the end of the page. */}
            <GenresPanel genres={media.genres} onSelectGenre={handleGenreSelect} />
            <EpisodesSection
              mediaId={media.id}
              showTitle={media.title}
              showArtwork={showArtwork}
              episodes={episodes}
              seasons={seasons}
              selectedSeason={selectedSeason}
              onSelectSeason={setSelectedSeasonOverride}
              watchedKeys={watchedKeys}
              resumeByKey={resumeByKey}
              runtimeMinutes={media.runtimeMinutes}
              nextEpisode={nextEpisode}
              onPlay={(ep) => handlePlay(ep.season, ep.episode)}
              onMarkWatched={handleMarkEpisodeWatched}
              onMarkMany={handleMarkManyWatched}
              onMarkSeason={handleMarkSeasonWatched}
              watchedLoading={!historyReady}
              unsentSeasons={unsentSeasons}
              status={metaStatus}
            />
            <SimilarPanel
              status={relatedStatus}
              items={related}
              config={config}
              onSelect={(item) => openDetail(item, media.title)}
            />
          </>
        ) : (
          <>
            <AboutPanel media={media} config={config} metaLoaded={metaStatus !== 'loading'} />
            <GenresPanel genres={media.genres} onSelectGenre={handleGenreSelect} />
            <SimilarPanel
              status={relatedStatus}
              items={related}
              config={config}
              onSelect={(item) => openDetail(item, media.title)}
            />
          </>
        )}
      </div>

      <div className={styles.sidebar}>
        <ProgressPanel
          config={config}
          media={media}
          episodeStats={episodeStats}
          continueEntry={continueEntry}
          onOpenLastWatched={() =>
            handlePlay(continueEntry?.media.seasonNumber, continueEntry?.media.episodeNumber)
          }
          movieWatched={movieWatched}
        />
        <RatingsPanel media={media} />
        <CollectionPanel media={media} />
        {/* Where to watch is gone. It was a TMDB round trip per title
            for a JustWatch panel of rent-and-buy links — a request and
            a render on every detail page, for the one thing somebody
            using this app is least likely to want. */}
        <RequestPanel media={media} />
        {kind === 'anime' && (
          <AnimeStoryPanel
            status={storyStatus}
            checked={storyChecked}
            links={storyItems}
            timeline={storyEntries}
            timelineChecked={storyTimelineChecked}
            currentId={media.id}
            order={storyOrder}
            onOrderChange={(order) => {
              writeStoryOrder(order)
              setStoryOrder(order)
            }}
            onSelectSeason={setSelectedSeasonOverride}
            currentStatus={catalogItem?.status ?? media.status}
            episodeCount={media.totalEpisodes}
            onSelect={(item) => openDetail(item, media.title)}
          />
        )}
      </div>
    </div>
  )
}
