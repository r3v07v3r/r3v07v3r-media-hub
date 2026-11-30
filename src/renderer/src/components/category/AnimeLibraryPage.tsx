'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useLocation, useSearchParams } from 'react-router-dom'
import { useAppState } from '@renderer/context/AppStateContext'
import { useOverlayActions } from '@renderer/context/OverlayContext'
import { Icon } from '@renderer/components/icons/Icon'
import { RequiresSetup } from '@renderer/components/layout/RequiresSetup'
import { useServiceReadiness } from '@renderer/hooks/useServiceReadiness'
import { ArtworkImage } from '@renderer/components/media/ArtworkImage'
import { resolveArtwork } from '@renderer/lib/artwork'
import { mergedSeasonsLabel, parseRating } from '@shared/media-hub/catalogFields'
import type { MediaItem } from '@renderer/types'
import {
  applyCategoryFilters,
  applyWatchStateFilters,
  filterStateFromSearchParams,
  filterStateToSearchParams,
  matchesCategoryKind,
  sortMediaItems,
  type HideStateDefaults
} from '@renderer/lib/mediaHub/categoryFilters'
import { usePlannedTitles } from '@renderer/lib/mediaHub/usePlannedTitles'
import {
  CATALOG_BRIDGE_AVAILABLE,
  useCatalogBrowse,
  useCatalogKindTotals
} from '@renderer/lib/mediaHub/useCatalogBrowse'
import type { CatalogFacets, CatalogItem, DeepScanEvent, MediaKind } from '@shared/media-hub/types'
import { episodeToStart, episodeWatchKey } from '@shared/media-hub/nextEpisode'
import { ANIME_CONFIG, type CategoryConfig } from '@renderer/lib/mediaHub/categoryConfig'
import { useRestoreBrowsingOrigin } from '@renderer/lib/mediaHub/useRestoreBrowsingOrigin'
import { useBatchReveal } from '@renderer/lib/mediaHub/useBatchReveal'
import { titleUnreleased } from '@renderer/lib/mediaHub/releaseDate'
import { CategoryFilterBar } from './CategoryFilterBar'
import { TitleStatusButton } from '@renderer/components/media/TitleStatusButton'
import { titleStatusOf } from '@renderer/lib/mediaHub/titleStatus'
import {
  libraryMembershipKey,
  resolveLibrarySelection,
  stampLibrarySelection
} from '@renderer/lib/mediaHub/librarySelection'
import { passOverVisible } from '@renderer/lib/mediaHub/passOver'
import styles from './AnimeLibraryPage.module.css'
import { RatingBadge } from '@renderer/components/detail/RatingBadge'
import { ratingSourceFor } from '@renderer/components/detail/ratingSource'

/** EverythingSection's reveal batch size — how many more tiles mount each
 *  time the scroll sentinel comes into view. */
const EVERYTHING_BATCH = 24

function formatLibraryMeta(media: MediaItem): string {
  if (media.mediaKind === 'movie' || media.mediaType === 'movie') {
    return media.runtimeMinutes ? `${media.runtimeMinutes} min` : 'Feature film'
  }
  if (media.totalEpisodes) return `${media.totalEpisodes} episodes`
  if (media.seasonNumber && media.episodeNumber)
    return `S${media.seasonNumber} · E${media.episodeNumber}`
  return media.status
    ? media.status.replace(/\b\w/g, (letter) => letter.toUpperCase())
    : mediaKindLabel(media)
}

function score(media: MediaItem): string | null {
  return media.communityRating !== undefined ? media.communityRating.toFixed(1) : null
}

function mediaKindLabel(media: MediaItem): string {
  if (media.mediaKind === 'anime') return 'Anime'
  if (media.mediaKind === 'movie' || media.mediaType === 'movie') return 'Movie'
  return 'Series'
}

/** The one thing about a title worth reading off the grid at a glance:
 *  have I seen this, or is it on the list to see. Both facts are already on
 *  every MediaItem the shelves render (watched/completed from tracking
 *  history, inMyList from My List), so no tile needs to fetch anything to
 *  say so. Watched wins over planned when a title is somehow both — having
 *  seen it is the more final of the two. */
function watchState(media: MediaItem): 'watched' | 'planned' | null {
  // The one precedence rule, from titleStatus.ts; a show part-way through
  // carries no corner mark here — Continue watching is where that shows.
  const status = titleStatusOf(media)
  return status === 'watched' || status === 'planned' ? status : null
}

/** Case- and accent-blind form of a title, for matching a typed search
 *  against a list the page already holds. */
function foldTitle(text: string): string {
  return text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
}

function uniqueItems(items: MediaItem[]): MediaItem[] {
  const seen = new Set<string>()
  return items.filter((item) => {
    if (seen.has(item.id)) return false
    seen.add(item.id)
    return true
  })
}

function EmptyShelf({ message, icon = 'grid' }: { message: string; icon?: string }) {
  return (
    <div className={styles.emptyShelf}>
      <Icon name={icon} size={18} />
      {message}
    </div>
  )
}

interface ShelfProps {
  title: string
  icon: string
  items: MediaItem[]
  selectedId: string | null
  onSelect: (media: MediaItem) => void
  onOpen: (media: MediaItem) => void
  emptyMessage: string
  collapseWhenEmpty?: boolean
  /** Offers "Show me others" (lib/mediaHub/passOver.ts) and is called once
   *  the tiles on screen have been passed over — the suggestion shelf only. */
  onPassedOver?: () => void
}

function LibraryShelf({
  title,
  icon,
  items,
  selectedId,
  onSelect,
  onOpen,
  emptyMessage,
  collapseWhenEmpty = false,
  onPassedOver
}: ShelfProps) {
  const scroller = useRef<HTMLUListElement>(null)
  const isCollapsed = collapseWhenEmpty && items.length === 0
  const [passing, setPassing] = useState(false)

  async function showOthers() {
    const el = scroller.current
    if (!el || passing) return
    setPassing(true)
    const passed = await passOverVisible(el)
    setPassing(false)
    if (!passed) return
    el.scrollLeft = 0
    onPassedOver?.()
  }

  function nudge(direction: -1 | 1) {
    scroller.current?.scrollBy({ left: direction * 460, behavior: 'smooth' })
  }

  return (
    <section
      className={`${styles.shelf} ${isCollapsed ? styles.shelfCollapsed : ''}`}
      aria-label={title}
    >
      <div className={styles.shelfHeading}>
        <h2>
          <Icon name={icon} size={17} />
          {isCollapsed ? emptyMessage : title}
        </h2>
        {items.length > 0 && (
          <div className={styles.shelfControls}>
            <span>{items.length} titles</span>
            {onPassedOver && (
              <button
                type="button"
                className={styles.shelfShowOthers}
                onClick={() => void showOthers()}
                disabled={passing}
                aria-busy={passing}
                title="Move these to the back of the row for a few weeks"
              >
                <Icon name="refresh" size={14} />
                Show me others
              </button>
            )}
            <button type="button" onClick={() => nudge(-1)} aria-label={`Scroll ${title} left`}>
              <Icon name="chevron-left" size={16} />
            </button>
            <button type="button" onClick={() => nudge(1)} aria-label={`Scroll ${title} right`}>
              <Icon name="chevron" size={16} />
            </button>
          </div>
        )}
      </div>

      {isCollapsed ? null : items.length === 0 ? (
        <EmptyShelf message={emptyMessage} icon={icon} />
      ) : (
        <ul className={styles.shelfScroller} ref={scroller}>
          {items.map((media) => (
            <LibraryTile
              key={media.id}
              media={media}
              selected={media.id === selectedId}
              onSelect={onSelect}
              onOpen={onOpen}
            />
          ))}
        </ul>
      )}
    </section>
  )
}

function LibraryTile({
  media,
  selected,
  onSelect,
  onOpen
}: {
  media: MediaItem
  selected: boolean
  onSelect: (media: MediaItem) => void
  onOpen: (media: MediaItem) => void
}) {
  const artwork = resolveArtwork(media)
  const rating = score(media)
  const state = watchState(media)
  // The card menu MediaCard has (Plan / Remove from plan, Mark watched, Not
  // interested), on right-click and on the "..." button. These grids are
  // where most browsing happens, and without it un-planning a title from
  // here meant marking the whole title watched with the side panel's pill.
  const { openContextMenu } = useOverlayActions()
  // Marked Not interested. Hide Disliked (on by default) keeps these out of
  // the grid; with it switched off on the page they stay, dimmed and named,
  // so a dislike is visible where it was made. From the live set, like
  // MediaCard, so the mark lands with the click rather than the reload.
  const { dislikedIds } = useAppState()
  const disliked = dislikedIds.has(media.id)
  const seasons = mergedSeasonsLabel(media.mediaKind, media.totalSeasons)

  return (
    <li>
      <article
        className={`${styles.tile} ${selected ? styles.tileSelected : ''} ${
          state === 'watched' ? styles.tileWatched : state === 'planned' ? styles.tilePlanned : ''
        } ${disliked ? styles.tileDisliked : ''}`}
        data-media-id={media.id}
        tabIndex={0}
        role="button"
        onClick={() => onSelect(media)}
        onDoubleClick={() => onOpen(media)}
        // A right-click opens the menu and leaves the selection alone: the
        // browser raises no click for the secondary button, so onSelect
        // above never runs for it.
        onContextMenu={(event) => {
          event.preventDefault()
          openContextMenu(event.clientX, event.clientY, media)
        }}
        onKeyDown={(event) => {
          // Only a key pressed on the tile itself. Enter or Space on the
          // play or "..." button bubbles up here, and handling it would
          // cancel that button's click and select the tile instead.
          if (event.target !== event.currentTarget) return
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            onSelect(media)
          }
        }}
        aria-label={`${media.title}.${
          state === 'watched' ? ' Watched.' : state === 'planned' ? ' Planned to watch.' : ''
        }${disliked ? ' Not interested.' : ''} Select for details; double click to open.`}
      >
        <ArtworkImage
          className={styles.tileArtwork}
          src={artwork.posterUrl ?? artwork.backdropUrl}
          alt=""
          fallbackTitle={media.title}
          artTint={media.artTint}
          sizes="190px"
        />
        <div className={styles.tileShade} aria-hidden="true" />
        {/* The state in colour, in the corner — the whole point is that a
            shelf can be read without reading it. Named in the tile's
            aria-label above rather than here, so the corner mark stays one
            glyph rather than a second announcement of the same fact. */}
        {state && (
          <span
            className={`${styles.tileState} ${
              state === 'watched' ? styles.tileStateWatched : styles.tileStatePlanned
            }`}
            aria-hidden="true"
          >
            <Icon name={state === 'watched' ? 'check' : 'clock'} size={11} />
          </span>
        )}
        {(rating || seasons) && (
          <span className={styles.tileBadges}>
            {rating && (
              <span className={styles.tileRating}>
                <Icon name="star" size={11} />
                {rating}
              </span>
            )}
            {seasons && <span className={styles.tileSeasons}>{seasons}</span>}
          </span>
        )}
        <button
          type="button"
          className={styles.tileOpen}
          onClick={(event) => {
            event.stopPropagation()
            onOpen(media)
          }}
          aria-label={`Open ${media.title}`}
        >
          <Icon name="play" size={14} />
        </button>
        <button
          type="button"
          className={`${styles.tileOpen} ${styles.tileMore}`}
          onClick={(event) => {
            event.stopPropagation()
            const rect = event.currentTarget.getBoundingClientRect()
            openContextMenu(rect.left, rect.bottom, media)
          }}
          onDoubleClick={(event) => event.stopPropagation()}
          aria-label={`More actions for ${media.title}`}
        >
          <Icon name="more-horizontal" size={14} />
        </button>
        <div className={styles.tileCopy}>
          {disliked && (
            <em className={styles.tileDislikedNote} aria-hidden="true">
              <Icon name="thumbs-down" size={10} />
              Not interested
            </em>
          )}
          <span>{media.title}</span>
          <small>
            {mediaKindLabel(media)} · {media.releaseYear ?? 'New'} · {formatLibraryMeta(media)}
          </small>
        </div>
      </article>
    </li>
  )
}

/** A deliberately separate grid at the foot of every library page: only its
 * first batch mounts initially, then the sentinel grows it as the person
 * scrolls the app's main pane. This keeps a large catalog from fetching every
 * piece of art merely because one category page opened. */
function EverythingSection({
  title,
  icon,
  items,
  selectedId,
  onSelect,
  onOpen,
  emptyMessage,
  initialVisibleCount,
  viewKey,
  backend
}: ShelfProps & {
  /** Present when the grid pages from the INDEX (catalog:query) instead
   *  of slicing a loaded array — the stage-3 mode, and the default
   *  outside of search. The sentinel then asks the backend for the next
   *  page rather than revealing more of what is already here, and the
   *  count label quotes the exact filtered total instead of the length
   *  of whatever happened to load. */
  backend?: {
    total: number
    hasMore: boolean
    loading: boolean
    onLoadMore: () => void
  }
  /** Seeds the initial reveal batch above EVERYTHING_BATCH — used when
   *  restoring a browsing position (see useRestoreBrowsingOrigin) whose
   *  focused tile was further down the list than one batch would
   *  normally render, so it's actually present in the DOM for the
   *  restore step to find and scroll to. Only matters on this
   *  component's first mount (a plain useState initializer). */
  initialVisibleCount?: number
  /** Identifies the current browse view (filters + sort + search state —
   *  see LibraryPage's own `viewKey`) — the reveal count resets to
   *  EVERYTHING_BATCH only when THIS changes, not on every `items`
   *  reference change. See useBatchReveal's own doc comment for why a
   *  content-only diff can't be trusted to tell a genuine filter/sort/
   *  search change apart from a catalog-side edit (mark one watched,
   *  hide-watched dropping a title) within the same view. */
  viewKey: string
}) {
  const [visibleCount, setVisibleCount] = useBatchReveal(
    items,
    viewKey,
    EVERYTHING_BATCH,
    initialVisibleCount
  )
  // A restore depth that arrives after mount. The seed above is read once,
  // which is enough when the grid's items are there on the first render; the
  // Planned grid's are not — its list is read by id after the page mounts,
  // and the arriving list resets the batch. Raised during render, so the
  // tile is mounted in the same commit that lets the restore scroll to it.
  const [seenInitialCount, setSeenInitialCount] = useState(initialVisibleCount)
  if (seenInitialCount !== initialVisibleCount) {
    setSeenInitialCount(initialVisibleCount)
    if (initialVisibleCount != null && initialVisibleCount > visibleCount) {
      setVisibleCount(initialVisibleCount)
    }
  }
  const itemsLengthRef = useRef(items.length)
  useEffect(() => {
    itemsLengthRef.current = items.length
  }, [items.length])
  const backendRef = useRef(backend)
  useEffect(() => {
    backendRef.current = backend
  }, [backend])
  const observerRef = useRef<IntersectionObserver | null>(null)
  const sentinelRef = useCallback(
    (node: HTMLLIElement | null) => {
      observerRef.current?.disconnect()
      observerRef.current = null
      if (!node) return
      const observer = new IntersectionObserver(
        (entries) => {
          if (!entries[0]?.isIntersecting) return
          // Backend mode fetches the next PAGE; reveal mode mounts more
          // of an array already in memory. Same sentinel, two meanings.
          if (backendRef.current) backendRef.current.onLoadMore()
          else {
            setVisibleCount((count) => Math.min(count + EVERYTHING_BATCH, itemsLengthRef.current))
          }
        },
        { rootMargin: '900px' }
      )
      observer.observe(node)
      observerRef.current = observer
    },
    [setVisibleCount]
  )
  // In backend mode every fetched row renders — arrival is already paged
  // in sixties, so the DOM grows in batches without a second reveal
  // layer on top.
  const visibleItems = backend ? items : items.slice(0, visibleCount)
  const hasMore = backend ? backend.hasMore : visibleCount < items.length
  const countLabel = backend ? backend.total : items.length
  const showLoading = Boolean(backend?.loading) && items.length === 0

  return (
    <section className={styles.everything} aria-label={title}>
      <div className={styles.shelfHeading}>
        <h2>
          <Icon name={icon} size={17} />
          {title}
        </h2>
        {countLabel > 0 && (
          <span className={styles.everythingCount}>{countLabel.toLocaleString()} titles</span>
        )}
      </div>
      {items.length === 0 ? (
        <EmptyShelf
          message={showLoading ? 'Loading the library…' : emptyMessage}
          icon={showLoading ? 'clock' : 'grid'}
        />
      ) : (
        <ul className={styles.everythingGrid}>
          {visibleItems.map((media) => (
            <LibraryTile
              key={media.id}
              media={media}
              selected={media.id === selectedId}
              onSelect={onSelect}
              onOpen={onOpen}
            />
          ))}
          {hasMore && <li ref={sentinelRef} className={styles.loadSentinel} aria-hidden="true" />}
        </ul>
      )}
    </section>
  )
}

type DetailTab = 'details' | 'similar'

/** What "Play now" is going to start, for a series or anime.
 *
 *  Computed with episodeToStart — the SAME function AppStateContext's
 *  resolvePlaybackTarget runs when the button is actually pressed — so the
 *  coordinate this panel shows and the one that plays cannot drift apart.
 *  That also means it names the first episode again for a finished show
 *  rather than showing nothing, because that is what pressing Play there
 *  really does. */
interface NextUpTarget {
  season: number
  episode: number
  title: string
  thumbnail?: string
}

function LibraryDetails({ media, config }: { media: MediaItem | null; config: CategoryConfig }) {
  const {
    startPartyPlayback,
    openDetail,
    resolvingMedia,
    ratings,
    adaptCatalogItems,
    myList,
    toggleMyList
  } = useAppState()

  const [tab, setTab] = useState<DetailTab>('details')
  // The grid row this panel is handed comes from the browse index, which
  // carries no Rotten Tomatoes figure and no episode list — both of those
  // only exist on the full metadata record (see catalog.ts's metadata()).
  // So the panel fetches that for whichever title is selected, and falls
  // back to the row it already has until the fetch lands.
  // Keyed by the id that was REQUESTED, not by the record's own: a title
  // tracked under a Simkl id comes back as its resolved IMDb record (see
  // catalog.ts's metadata()), so `item.id === media.id` is not a reliable
  // "is this the selected title" test. The key also covers the one render
  // between a new selection and the effect below clearing this.
  const [detail, setDetail] = useState<{ id: string; item: CatalogItem } | null>(null)
  const [nextUp, setNextUp] = useState<NextUpTarget | null>(null)
  const [similar, setSimilar] = useState<MediaItem[]>([])
  const [similarStatus, setSimilarStatus] = useState<'loading' | 'ready' | 'error'>('loading')

  const mediaId = media?.id ?? null
  const kind: MediaKind = media?.mediaKind ?? (media?.mediaType === 'movie' ? 'movie' : 'series')

  useEffect(() => {
    if (!mediaId) return
    let cancelled = false
    // eslint-disable-next-line react-hooks/set-state-in-effect -- same "clear before the fetch starts" pattern MediaDetailPage uses, so a slow lookup can never show the previous title's episode against this one's poster
    setDetail(null)
    setNextUp(null)
    const api = window.api?.mediaHub
    if (!api) return
    // Somebody arrowing along a shelf changes the selection several times a
    // second. Without this pause every one of those would be a metadata and
    // history round trip for a card they have already left.
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const item = await api.catalog.meta(kind, mediaId)
          if (cancelled) return
          // Shown before the watched rows are read: the Rotten Tomatoes
          // figure has nothing to do with them.
          setDetail({ id: mediaId, item })
          if (kind === 'movie') return
          // A later season of a merged anime, selected by its own tile. Play
          // on it starts the SHOW at that season, from the show's viewings
          // (resolvePlaybackTarget), so the same is read here: nothing is
          // kept under the tile's own id to find a next episode from.
          const part = item.seasonOf
          const titleId = part ? part.id : mediaId
          // tracking:title-state, the database rows for this one title —
          // tracking:list resolves every tracked series first, seconds on a
          // long list.
          const [shown, state] = await Promise.all([
            part ? api.catalog.meta(kind, part.id) : Promise.resolve(item),
            api.tracking.titleState(titleId)
          ])
          if (cancelled) return
          const videos = part
            ? (shown.videos ?? []).filter((video) => video.season === part.season)
            : (shown.videos ?? [])
          if (!videos.length) return
          const watchedKeys = new Set<string>()
          for (const row of state.watched) {
            if (row.season == null || row.episode == null) continue
            watchedKeys.add(episodeWatchKey(row.season, row.episode))
          }
          const target = episodeToStart(videos, watchedKeys)
          const picked = videos.find(
            (video) => video.season === target.season && video.episode === target.episode
          )
          setNextUp({
            season: target.season,
            episode: target.episode,
            title: String(picked?.title ?? ''),
            thumbnail: picked?.thumbnail
          })
        } catch {
          // Nothing to surface: the panel already renders everything the
          // grid row carried. A failed lookup costs the Rotten Tomatoes
          // figure and the episode card, not the panel.
        }
      })()
    }, 220)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [mediaId, kind])

  // Only once the tab is actually open — a suggestions call per selection
  // would be a request for every card somebody clicks past.
  useEffect(() => {
    if (!mediaId || tab !== 'similar') return
    let cancelled = false
    // eslint-disable-next-line react-hooks/set-state-in-effect -- as above
    setSimilarStatus('loading')
    const api = window.api?.mediaHub
    if (!api) {
      setSimilarStatus('error')
      return
    }
    api.catalog
      .related(kind, mediaId)
      .then((items) => {
        if (cancelled) return
        setSimilar(adaptCatalogItems(items))
        setSimilarStatus('ready')
      })
      .catch(() => {
        if (!cancelled) setSimilarStatus('error')
      })
    return () => {
      cancelled = true
    }
    // adaptCatalogItems intentionally excluded — its identity changes every
    // time a My List/watched id moves anywhere in the app, and refetching
    // suggestions for that would be a request per toggle.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mediaId, kind, tab])

  if (!media) {
    return (
      <aside className={`${styles.details} glass-panel`} aria-label="Title details">
        <EmptyShelf message="Choose a title to inspect it here." icon={config.icon} />
      </aside>
    )
  }

  const artwork = resolveArtwork(media)
  // The two fields carry the same number; prefer the one named for what it
  // is, and fall back so a future item with only the other still shows.
  const crowdRating = media.imdbRating?.toFixed(1) ?? score(media) ?? undefined
  // Only ever on the full metadata record — see the fetch above.
  const rottenTomatoesRating =
    detail?.id === media.id ? parseRating(detail.item.rottenTomatoesRating || '') : undefined
  const yourRating = ratings.get(media.id) ?? 0
  const isResolving = resolvingMedia?.id === media.id
  const episodic = kind !== 'movie'
  // Series/anime key off the next episode's own air date on the detail
  // page (see DetailHero), which this card doesn't have loaded — only a
  // movie's own release date is known here, so only that case is gated.
  //
  // media.releaseDate is undefined on the normal browse path: `media` here
  // comes from the indexed catalog row (catalog:query), which carries no
  // release date at all. `detail.item` — the full metadata this panel
  // already fetches on selection (see the effect above, and
  // rottenTomatoesRating's identical guard just above) — is the one place
  // it actually exists; media.releaseDate is kept only as a fallback for
  // the moment before that fetch resolves.
  // Not only a film's date any more: a season dated next year, or one its
  // source lists as unreleased, is not out whatever kind it is (seen live:
  // "Delicious in Dungeon Season 2 — 2027 · Unreleased" with Play now
  // enabled beside it). The episode-level gate — which episode is next,
  // and whether THAT has aired — still belongs to the detail page.
  const fromDetail = detail?.id === media.id ? detail.item : undefined
  const unreleased = titleUnreleased({
    releaseDate: fromDetail?.releaseDate ?? media.releaseDate,
    releaseYear: media.releaseYear,
    status: fromDetail?.status ?? media.status
  })

  return (
    <aside className={`${styles.details} glass-panel`} aria-label={`${media.title} details`}>
      {/* Real tabs now, not decoration. Story is gone: it was a third label
          with nothing behind it, and the one story surface that does exist
          (the anime story bridge) lives on the full detail page. */}
      <div className={styles.detailTabs} role="tablist" aria-label="Title panel">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'details'}
          className={tab === 'details' ? styles.detailTabActive : undefined}
          onClick={() => setTab('details')}
        >
          Details
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'similar'}
          className={tab === 'similar' ? styles.detailTabActive : undefined}
          onClick={() => setTab('similar')}
        >
          Similar
        </button>
      </div>

      {tab === 'similar' ? (
        <LibrarySimilar
          status={similarStatus}
          items={similar}
          config={config}
          onOpen={(item) => openDetail(item)}
        />
      ) : (
        <>
          <div className={styles.detailHero}>
            <ArtworkImage
              className={styles.detailPoster}
              src={artwork.posterUrl ?? artwork.backdropUrl}
              alt=""
              fallbackTitle={media.title}
              artTint={media.artTint}
              sizes="120px"
            />
            <div>
              <p className={styles.detailKicker}>Selected title</p>
              <h2>{media.title}</h2>
              <p>
                {media.releaseYear ?? '—'} · {formatLibraryMeta(media)}
              </p>
            </div>
          </div>

          {/* ONE crowd figure, not the same one twice. communityRating and
              imdbRating are both filled from CatalogItem.rating (adapters.ts),
              so "Community 7.8" beside "IMDb 7.8" was a single number wearing
              two hats — which reads as two sources agreeing when there is only
              ever one. Labelled by where it actually came from: IMDb for films
              and series, whose ids ARE IMDb ids, and Kitsu for anime, which has
              no IMDb id at all. Rotten Tomatoes joins it when OMDb is connected
              and has an entry; that one is genuinely independent. Your own
              score sits last, and only when you have given one. */}
          <div className={styles.detailScores}>
            {crowdRating && (
              <RatingBadge source={ratingSourceFor(media.mediaKind)} value={crowdRating} />
            )}
            {rottenTomatoesRating !== undefined && (
              <RatingBadge source="rottenTomatoes" value={`${rottenTomatoesRating}%`} />
            )}
            {yourRating > 0 && (
              <span className={styles.yourScore}>
                <Icon name="star" size={13} />
                <b>{yourRating}</b>
                <span className={styles.yourScoreOutOf}>/10</span>
                <span className="visually-hidden">your rating</span>
              </span>
            )}
            {!crowdRating && rottenTomatoesRating === undefined && yourRating === 0 && (
              <span className={styles.noScores}>No ratings for this title yet.</span>
            )}
          </div>

          <p className={styles.detailDescription}>
            {media.description ?? 'No synopsis is available for this title yet.'}
          </p>

          <dl className={styles.detailFacts}>
            <div>
              <dt>Genres</dt>
              <dd>{media.genres.length ? media.genres.slice(0, 3).join(' · ') : '—'}</dd>
            </div>
            <div>
              <dt>Status</dt>
              <dd>{media.status ?? 'Library title'}</dd>
            </div>
            <div>
              <dt>
                {media.mediaKind === 'movie' || media.mediaType === 'movie'
                  ? 'Runtime'
                  : 'Episodes'}
              </dt>
              <dd>{formatLibraryMeta(media)}</dd>
            </div>
          </dl>

          {/* Pressing Play on a series card has always started the episode
              you are actually up to (AppStateContext's resolvePlaybackTarget)
              — it just never said which one, so the button was a guess you
              had to take on trust. This is that episode, named and pictured,
              directly above the button that starts it. */}
          {episodic && nextUp && (
            <div className={styles.nextUp}>
              <ArtworkImage
                className={styles.nextUpThumb}
                src={nextUp.thumbnail || artwork.backdropUrl || artwork.posterUrl}
                alt=""
                fallbackTitle={media.title}
                artTint={media.artTint}
                sizes="120px"
              />
              <div className={styles.nextUpCopy}>
                <span className={styles.nextUpKicker}>
                  Next up · S{nextUp.season} E{nextUp.episode}
                </span>
                <span className={styles.nextUpTitle}>
                  {nextUp.title || `Episode ${nextUp.episode}`}
                </span>
              </div>
            </div>
          )}

          <div className={styles.detailActions}>
            <button
              type="button"
              className={styles.primaryAction}
              onClick={() => startPartyPlayback(media)}
              disabled={isResolving || !!unreleased}
              aria-disabled={!!unreleased}
            >
              <Icon name={unreleased ? 'clock' : 'play'} size={15} />
              {isResolving
                ? 'Preparing…'
                : unreleased
                  ? unreleased
                  : episodic && nextUp
                    ? `Play S${nextUp.season} E${nextUp.episode}`
                    : 'Play now'}
            </button>
            <button type="button" className={styles.action} onClick={() => openDetail(media)}>
              <Icon name="info" size={15} />
              Open full details
            </button>
            {/* One status control in place of the plan and watched pair.
                Its colours are the grid tiles' own — cyan for planned,
                green for seen — so a glance still answers "have I seen
                this" without reading anything. It also works for a show
                now: the old "Mark as watched" needed an episode number this
                panel never had, and quietly did nothing for series. */}
            <TitleStatusButton media={media} variant="action" />
            {/* The pill only moves forward (planned goes to watched), so
                taking a title off the plan from here used to mean marking
                every episode watched and then clearing it. This is the
                plan alone, the same as the card menu's Remove from plan. */}
            {myList.has(media.id) && (
              <button
                type="button"
                className={styles.action}
                onClick={() => toggleMyList(media, false)}
              >
                <Icon name="x" size={15} />
                Remove from plan
              </button>
            )}
          </div>
        </>
      )}
    </aside>
  )
}

/** The Similar tab: the same catalog:related suggestions the full detail
 *  page carousels, as a list sized for the rail. Opening one leaves the
 *  library for that title's own page — a suggestion is usually not in the
 *  shelves behind this panel, so there is nothing here to select it in. */
function LibrarySimilar({
  status,
  items,
  config,
  onOpen
}: {
  status: 'loading' | 'ready' | 'error'
  items: MediaItem[]
  config: CategoryConfig
  onOpen: (media: MediaItem) => void
}) {
  // catalog:related is not filtered by Hide Disliked, so a title marked Not
  // interested can be suggested here. It stays, dimmed and named as the
  // grid's tiles are, so the list does not read as if it were never marked.
  const { dislikedIds } = useAppState()
  if (status === 'loading') {
    return (
      <div className={styles.similarList} aria-busy="true">
        {[0, 1, 2, 3].map((i) => (
          <span key={i} className={styles.similarSkeleton} />
        ))}
      </div>
    )
  }
  if (status === 'error') {
    return <p className={styles.noScores}>Couldn&apos;t load suggestions right now.</p>
  }
  if (items.length === 0) {
    return (
      <p className={styles.noScores}>
        No similar {config.pluralLabel.toLowerCase()} found for this one.
      </p>
    )
  }
  return (
    <ul className={styles.similarList}>
      {items.slice(0, 10).map((item) => {
        const artwork = resolveArtwork(item)
        const disliked = dislikedIds.has(item.id)
        return (
          <li key={item.id}>
            <button
              type="button"
              className={`${styles.similarRow} ${disliked ? styles.similarRowDisliked : ''}`}
              data-media-id={item.id}
              onClick={() => onOpen(item)}
            >
              <ArtworkImage
                className={styles.similarThumb}
                src={artwork.posterUrl ?? artwork.thumbnailUrl}
                alt=""
                fallbackTitle={item.title}
                artTint={item.artTint}
                sizes="46px"
              />
              <span className={styles.similarCopy}>
                {disliked && (
                  <em className={styles.tileDislikedNote}>
                    <Icon name="thumbs-down" size={10} />
                    Not interested
                  </em>
                )}
                <span className={styles.similarTitle}>{item.title}</span>
                <span className={styles.similarMeta}>
                  {item.releaseYear ?? 'New'}
                  {item.communityRating ? ` · ★ ${item.communityRating.toFixed(1)}` : ''}
                </span>
              </span>
            </button>
          </li>
        )
      })}
    </ul>
  )
}

export function LibraryPage({ config }: { config: CategoryConfig }) {
  const {
    catalog,
    catalogKindStates,
    adaptCatalogItems,
    refreshCatalog,
    continueWatching,
    recommendations,
    animeRecommendations,
    recommendationsByKind,
    refreshHomeFeed,
    categorySearch,
    clearCategorySearch,
    mediaHubSettings,
    openDetail,
    pendingRestore,
    dislikedIds,
    myList
  } = useAppState()
  const [searchParams, setSearchParams] = useSearchParams()
  const location = useLocation()
  const [heroIndex, setHeroIndex] = useState(0)
  // The item itself, not only its id, so the panel can keep showing it once
  // it has left every shelf — see librarySelection.ts.
  const [selection, setSelection] = useState<MediaItem | null>(null)

  const paramsString = searchParams.toString()
  const hideDefaults: HideStateDefaults = useMemo(
    () => ({
      hideWatched: mediaHubSettings?.hideWatchedDefault ?? false,
      hideCompleted: mediaHubSettings?.hideCompletedDefault ?? false,
      hideDisliked: mediaHubSettings?.hideDislikedDefault ?? true
    }),
    [mediaHubSettings]
  )
  const filters = useMemo(
    () => filterStateFromSearchParams(searchParams, hideDefaults),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- URL string is the stable dependency.
    [paramsString, hideDefaults]
  )
  const setFilters = (next: typeof filters) =>
    setSearchParams(filterStateToSearchParams(next), { replace: true })

  const library = useMemo(
    () => catalog.filter((item) => matchesCategoryKind(item, config.kind)),
    [catalog, config.kind]
  )
  const kindState = catalogKindStates[config.kind]
  const searchActive = categorySearch.kind === config.kind && categorySearch.query.trim().length > 0
  // How the online catalog fell short of a search, in the notes below: still
  // running when the library's own hits stopped waiting for it is not the
  // same as out of reach.
  const providerShortfall =
    categorySearch.providerReason === 'slow' ? 'did not answer in time' : 'could not be reached'
  // The page's query: its filters, Hide toggles and search, not its sort. A
  // selection last made or seen under another one is shown only while its
  // title is still on the page (librarySelection.ts), so a filter that hides
  // it moves the panel on. Stamped during render below, as AppStateContext
  // resets its review state, so no frame shows a stale stamp.
  const queryKey = libraryMembershipKey(filters, searchActive ? categorySearch.query.trim() : '')
  const [selectedUnder, setSelectedUnder] = useState({ selection, query: queryKey })
  // STAGE 3: the browse grid pages from the index (catalog:query) — SQL
  // filters, SQL sort, exact totals — instead of filtering the loaded
  // array. The array (`library`) remains only for the curated rails and
  // as the option pool nothing below needs it to be complete for.
  // Declared before the browse hook so the scan's completion can reach
  // it: a deep scan grows the index, and a grid whose reader had hit
  // the old end needs a fresh total before hasMore can revive.
  const [scanToken, setScanToken] = useState(0)
  const browse = useCatalogBrowse(
    config.kind,
    filters,
    kindState,
    adaptCatalogItems,
    !searchActive,
    scanToken
  )
  // STAGE 5: the deep scan. One chunk per press, written to the INDEX
  // only — the pool, the blob and this page's memory never grow; what
  // grows is the exact count below and everything the index serves
  // (browse, search, filters). Progress is a page counter, not a
  // spinner of faith.
  const [scanning, setScanning] = useState(false)
  const [scanProgress, setScanProgress] = useState<DeepScanEvent | null>(null)
  const [scanNote, setScanNote] = useState<string | null>(null)
  useEffect(() => {
    const api = window.api?.mediaHub?.catalog
    if (!api?.onDeepScanEvent) return
    return api.onDeepScanEvent((event) => {
      if (event.kind === config.kind) setScanProgress(event)
    })
  }, [config.kind])
  // The household title sync writes the same index rows the deep scan
  // button does, hourly and without a button — and scanToken is the only
  // thing that makes this page re-query the index. Bumping it on the push
  // is what the button's own completion already does at the end of
  // runDeepScan below.
  useEffect(() => {
    const api = window.api?.mediaHub?.library
    if (!api?.onChanged) return
    return api.onChanged((event) => {
      if (event.scopes.includes('index') || event.scopes.includes('all')) {
        setScanToken((token) => token + 1)
      }
    })
  }, [])
  const runDeepScan = useCallback(async () => {
    const api = window.api?.mediaHub?.catalog
    if (!api?.deepScan) return
    setScanning(true)
    setScanNote(null)
    try {
      const report = await api.deepScan(config.kind)
      setScanNote(
        report.exhausted
          ? 'That is the whole catalog — nothing more upstream.'
          : report.added > 0
            ? `+${report.added.toLocaleString()} titles found`
            : 'Nothing new in that stretch.'
      )
      setScanToken((token) => token + 1)
    } catch {
      setScanNote('The scan could not run. Try again.')
    } finally {
      setScanning(false)
      setScanProgress(null)
    }
  }, [config.kind])
  // STAGE 8: the household tier. When a cache server is paired, its
  // full-depth index syncs into this library on a background cadence; the
  // button here only asks the SERVER to re-crawl upstream — the daemon
  // answers started/joined/throttled honestly and the sync pass brings
  // whatever changed on its next run.
  const [householdPaired, setHouseholdPaired] = useState(false)
  const [householdNote, setHouseholdNote] = useState<string | null>(null)
  const [askingHousehold, setAskingHousehold] = useState(false)
  const ready = useServiceReadiness()
  useEffect(() => {
    let cancelled = false
    window.api?.mediaHub?.lanCache
      ?.titlesState?.()
      .then((state) => {
        if (!cancelled) setHouseholdPaired(Boolean(state?.paired))
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [])
  const askHouseholdRefresh = useCallback(async () => {
    const api = window.api?.mediaHub?.lanCache
    if (!api?.titlesRefresh) return
    setAskingHousehold(true)
    try {
      const answer = await api.titlesRefresh(config.kind)
      setHouseholdNote(
        answer.state === 'started'
          ? 'The cache server is re-crawling — new titles sync in the background.'
          : answer.state === 'joined'
            ? 'The cache server is already crawling — joined that run.'
            : answer.state === 'throttled'
              ? `Refreshed recently — next allowed ${
                  answer.nextAllowedAt
                    ? new Date(answer.nextAllowedAt).toLocaleTimeString()
                    : 'soon'
                }.`
              : 'The cache server could not be reached.'
      )
    } catch {
      setHouseholdNote('The cache server could not be reached.')
    } finally {
      setAskingHousehold(false)
    }
  }, [config.kind])
  const kindTotals = useCatalogKindTotals(config.kind, kindState, scanToken, adaptCatalogItems)
  // Dropdown options come from the index too — the library's actual
  // genres/years/statuses, not whatever slice happens to be loaded.
  const [facets, setFacets] = useState<CatalogFacets | null>(null)
  useEffect(() => {
    let cancelled = false
    window.api?.mediaHub?.catalog
      .facets(config.kind)
      .then((result) => {
        if (!cancelled) setFacets(result)
      })
      .catch(() => {
        // The bar renders with empty option lists until a later refresh.
      })
    return () => {
      cancelled = true
    }
    // scanToken: a deep scan can introduce years/genres/statuses the
    // standing crawl never carried — the dropdowns must be able to
    // select what the index now demonstrably holds.
  }, [config.kind, kindState, scanToken])
  // The plan-to-watch list of this kind, from the index by id — the same
  // source My Stuff and Home's Planned tab read, so a planned title outside
  // the loaded catalog still counts and still shows. Read always, not only
  // while the Planned filter is on, because the hero's Planned figure is
  // its count.
  // Asked for this kind's rows, so a title indexed under two kinds is on
  // both pages rather than whichever row a by-id dedupe kept.
  // Re-read when the index grows (scanToken: a deep scan or household sync
  // can add the row for an id already on the list) and when watch state
  // changes (the adapter's identity, as useCatalogBrowse reloads on it):
  // completion comes from the lookup's completedIds, which the adapter
  // cannot recompute, so a history sync would leave stale Completed badges
  // and Hide Completed membership. Counted, so the revision is a plain value.
  const [adaptSeen, setAdaptSeen] = useState({ adapt: adaptCatalogItems, generation: 0 })
  if (adaptSeen.adapt !== adaptCatalogItems) {
    setAdaptSeen({ adapt: adaptCatalogItems, generation: adaptSeen.generation + 1 })
  }
  const planned = usePlannedTitles(config.kind, `${scanToken}:${adaptSeen.generation}`)
  const plannedOfKind = useMemo(
    () => planned.items.filter((item) => matchesCategoryKind(item, config.kind)),
    [planned.items, config.kind]
  )
  // The grid under the Planned filter: the list itself with the page's other
  // filters and sort run in memory. The list is small and has no paging, so
  // this is the whole answer rather than a page of one.
  const plannedItems = useMemo(
    () =>
      filters.planned
        ? sortMediaItems(applyCategoryFilters(plannedOfKind, filters), filters.sort)
        : [],
    [filters, plannedOfKind]
  )
  const searchQuery = categorySearch.query
  const searchResults = useMemo(() => {
    const found = applyWatchStateFilters(categorySearch.results, filters)
    if (!filters.planned) return found
    // Searching under Planned searches the list. The catalog search caps its
    // local candidates, so a planned title ranked past that cap on a broad
    // query is not in its answer at all; filtering that answer alone would
    // say nothing matched. The planned titles whose names contain the query
    // come first, then any planned hit the search found by other means
    // (an alternative title).
    const needle = foldTitle(searchQuery.trim())
    const byName = applyWatchStateFilters(plannedOfKind, filters).filter(
      (item) => needle && foldTitle(item.title).includes(needle)
    )
    const seen = new Set(byName.map((item) => item.id))
    return [...byName, ...found.filter((item) => myList.has(item.id) && !seen.has(item.id))]
  }, [categorySearch.results, searchQuery, filters, myList, plannedOfKind])
  // Two cases slice the loaded array instead of querying the index, the
  // way search mode already does:
  //  - the non-Electron preview, which has no bridge at all;
  //  - a bridge that is present but whose index has NO USABLE ANSWER —
  //    this kind's seeding fetch failed (offline first launch after an
  //    upgrade) and the index is empty, while the context still carries
  //    the remembered snapshot the banner above claims to be showing.
  //    Only the settled index-empty case qualifies: a healthy index
  //    answering "zero titles match your filters" is a real answer and
  //    must never be papered over with unfiltered remembered rows.
  // Genre/year/sort filters are index-side and do not apply in either
  // fallback — a degraded-mode limit, not a product path.
  const arrayFallback =
    !CATALOG_BRIDGE_AVAILABLE ||
    (kindState === 'failed' && !browse.loading && !browse.error && browse.total === 0)
  const fallbackItems = useMemo(
    () => (arrayFallback ? applyWatchStateFilters(library, filters) : []),
    [arrayFallback, library, filters]
  )
  const browseItems = searchActive
    ? searchResults
    : filters.planned
      ? plannedItems
      : arrayFallback
        ? fallbackItems
        : browse.items
  // Identifies the current browse view for EverythingSection's
  // reveal-depth reset (see useBatchReveal's own doc comment) — anything
  // that changes this is a genuine filter/sort/search/kind change the
  // person navigated to, not a catalog-side edit within the view they're
  // already looking at.
  const viewKey = searchActive
    ? `${config.kind}:search:${categorySearch.query}`
    : `${config.kind}:filters:${paramsString}`
  // The curated surfaces (hero, Popular shelf) rank the FULL loaded
  // array WITH the active filters applied in memory — never one SQL
  // page. browse.items is sixty rows in the current sort: ranking that
  // sample meant a top-rated title past page one could never surface,
  // and the shelf reshuffled as pages arrived. The unfiltered array is
  // just as wrong the other way — Hide Disliked must not be undone by
  // the hero featuring a disliked title. applyCategoryFilters is the
  // same in-memory engine the SQL was equivalence-tested against, so
  // membership agrees with the grid; only its bound (the loaded array
  // vs the whole index) differs, and these are curated surfaces of that
  // array by design.
  const filteredLibrary = useMemo(() => applyCategoryFilters(library, filters), [library, filters])
  const heroItems = useMemo(() => {
    // First-run fallback only: the index can answer before the catalog
    // array finishes loading.
    const ranking = [...(filteredLibrary.length ? filteredLibrary : browse.items)]
    ranking.sort((a, b) => (b.communityRating ?? 0) - (a.communityRating ?? 0))
    return ranking.slice(0, 5)
  }, [browse.items, filteredLibrary])
  const activeHero = heroItems[Math.min(heroIndex, Math.max(heroItems.length - 1, 0))] ?? null

  const continuing = useMemo(
    () =>
      uniqueItems(
        continueWatching
          .filter((entry) => matchesCategoryKind(entry.media, config.kind))
          .map((entry) => entry.media)
      ),
    // No cap: every title in progress of this kind (the shelf scrolls).
    [continueWatching, config.kind]
  )
  const popular = useMemo(() => {
    // Same pool as the hero, same reason (see filteredLibrary above) —
    // "Popular in your library" ranks the whole filtered array, not
    // whichever page of it happens to be loaded.
    const pool = filteredLibrary.length ? [...filteredLibrary] : [...browseItems]
    return pool
      .sort(
        (a, b) =>
          (b.matchPercentage ?? b.communityRating ?? 0) -
          (a.matchPercentage ?? a.communityRating ?? 0)
      )
      .slice(0, 18)
  }, [browseItems, filteredLibrary])
  // Recommendations are sourced from the personalised home feed. Each
  // category keeps its own relevant rail: movies on Movies, series on
  // Series, and anime on Anime — drawn from the whole ranking for that kind
  // (recommendationsByKind). Narrowing Home's mixed row instead left the
  // Movies page four films on a mostly-anime evening, the same four for
  // days. Before the feed answers per kind, Anime falls back to its own
  // list from the whole ranking (the anime among the Home row came to a
  // handful of tiles once a merged show's seasons left it), and every kind
  // to the narrowed Home row.
  const recommended = useMemo(
    () =>
      uniqueItems(
        (
          recommendationsByKind[config.kind] ??
          (config.kind === 'anime' && animeRecommendations.length
            ? animeRecommendations
            : recommendations)
        )
          .map((recommendation) => recommendation.media)
          .filter((media) => matchesCategoryKind(media, config.kind))
      ).slice(0, 18),
    [animeRecommendations, recommendations, recommendationsByKind, config.kind]
  )
  // Seeds EverythingSection's reveal batch past wherever the previously-
  // focused tile falls, rounded up to a clean batch boundary, so a
  // contextual back navigation (see useRestoreBrowsingOrigin below) finds
  // that tile already mounted instead of it sitting past the default
  // first-24 cutoff.
  //
  // Reads `pendingRestore` — what a Back press just stepped out of — not
  // the trail's top, which is where the NEXT Back would go. Since Back now
  // pops as it navigates (the back trail is a stack, so a chain of titles
  // opened from one another unwinds a step per press), the entry being
  // restored is no longer on the trail by the time this page mounts.
  //
  // Gated on the origin's own route matching where we actually are, same
  // as useRestoreBrowsingOrigin's own check below — without it, a title
  // opened from Home/Search and then left via a DIFFERENT navigation
  // (the sidebar, not contextual Back) leaves a stale BrowsingOrigin
  // whose focusedItemId can still coincidentally match a catalog id here
  // (Home's items and this library's are the same underlying catalog),
  // seeding an arbitrarily deep reveal batch for a restore that
  // useRestoreBrowsingOrigin correctly never runs.
  const restoreVisibleCount = useMemo(() => {
    // Search and Planned are array-backed: every tile is already in
    // browseItems, only not yet revealed. The index grid pages instead.
    if (!searchActive && !filters.planned) return undefined
    if (!pendingRestore?.focusedItemId) return undefined
    if (`${location.pathname}${location.search}` !== pendingRestore.route) return undefined
    const idx = browseItems.findIndex((item) => item.id === pendingRestore.focusedItemId)
    return idx >= 0 ? Math.ceil((idx + 1) / EVERYTHING_BATCH) * EVERYTHING_BATCH : undefined
  }, [
    searchActive,
    filters.planned,
    pendingRestore,
    browseItems,
    location.pathname,
    location.search
  ])
  // Backend-mode counterpart of restoreVisibleCount: a Back-restored
  // position may sit pages past the first sixty, so the hook pages
  // forward (bounded) until the focused tile exists for
  // useRestoreBrowsingOrigin to scroll to. Same route gate as above —
  // a stale origin from another surface must not trigger a crawl here.
  const ensureItem = browse.ensureItem
  // `restoreEnsured` gates useRestoreBrowsingOrigin below: the restore
  // must not consume its one-shot origin while the target tile is still
  // pages away. On mount the browse hook is loading (its appendPage
  // refuses to run), so this waits for page zero — browse.loading is a
  // dependency — then pages forward, and only THEN reports ready. A
  // target ensureItem cannot find (stale id, cap reached) still reports
  // ready: a best-effort scroll beats an origin that is never consumed.
  // Keyed by origin-object identity, the same guard shape the restore
  // hook itself uses — state only records WHICH origin finished ensuring
  // (written from the promise, never synchronously in the effect);
  // readiness is derived.
  const [ensuredFor, setEnsuredFor] = useState<unknown>(null)
  const browseLoading = browse.loading
  const restorePendingHere =
    !searchActive &&
    Boolean(pendingRestore?.focusedItemId) &&
    `${location.pathname}${location.search}` === pendingRestore?.route
  // The Planned grid has no pages to walk: the whole list arrives in one
  // read, and restoreVisibleCount reveals down to the tile once it has.
  // Its restore waits for that read instead of the index's ensureItem.
  // A refused read is settled too: useCatalogByIds keeps `loading` up after
  // a rejection on purpose, and only `failed` says nothing is in flight.
  const plannedSettled = !planned.loading || planned.failed
  const restoreEnsured =
    !restorePendingHere || (filters.planned ? plannedSettled : ensuredFor === pendingRestore)
  useEffect(() => {
    if (filters.planned) return
    if (!restorePendingHere || browseLoading || !pendingRestore?.focusedItemId) return
    let cancelled = false
    void ensureItem(pendingRestore.focusedItemId).finally(() => {
      if (!cancelled) setEnsuredFor(pendingRestore)
    })
    return () => {
      cancelled = true
    }
  }, [filters.planned, restorePendingHere, browseLoading, pendingRestore, ensureItem])
  // What the page shows, for the side panel's hold: the grid and the shelves
  // drawn beside it, Popular included, since a title picked there and still
  // there after a filter change is still on the page. A search draws only
  // its results and the hero, so a title on a shelf it hides is not.
  const selectionPools = useMemo(
    () =>
      searchActive
        ? [browseItems, heroItems]
        : [browseItems, continuing, recommended, popular, heroItems],
    [searchActive, browseItems, continuing, recommended, popular, heroItems]
  )
  // Which titles are on the page is not known while the grid's first page
  // (or the search) for a new query is loading: the grid is empty then, not
  // filtered. The selection is held through the wait, not handed to the hero
  // and back once the page arrives.
  const membershipKnown = searchActive
    ? !categorySearch.loading
    : filters.planned
      ? !planned.loading || planned.failed
      : arrayFallback || !browse.loading
  const selectionStamp = stampLibrarySelection(selectedUnder, selectionPools, selection, queryKey)
  if (selectionStamp !== selectedUnder) setSelectedUnder(selectionStamp)
  const selected = useMemo(
    () =>
      resolveLibrarySelection(
        selectionPools,
        selection,
        activeHero,
        membershipKnown && selectionStamp.query !== queryKey
      ),
    [activeHero, selectionPools, selection, membershipKnown, selectionStamp.query, queryKey]
  )
  const heroArt = activeHero ? resolveArtwork(activeHero) : null
  // The hero ranks the filtered library, so with Hide Disliked on it never
  // features a title marked Not interested. With it off it can, and then it
  // is dimmed and named like the grid's tiles rather than shown as a pick.
  const heroDisliked = activeHero ? dislikedIds.has(activeHero.id) : false

  // Exact figures from the index, however deep it grows — the loaded
  // array only ever bounded these. Falls back to the array's own counts
  // for the beat before the index has seeded on a first run. Planned is
  // the list read from the index by id, so it counts planned titles the
  // loaded array never carried; the array's figure stands in only until
  // that read lands.
  const libraryTotal = kindTotals.total || library.length
  const completedCount = kindTotals.total
    ? kindTotals.completed
    : library.filter((item) => item.completed).length
  const inListCount = planned.loading
    ? library.filter((item) => item.inMyList).length
    : plannedOfKind.length

  useRestoreBrowsingOrigin(restoreEnsured)

  return (
    <div className={styles.page}>
      <main className={styles.library}>
        <section
          className={`${styles.hero} ${activeHero ? styles.heroClickable : ''} ${
            heroDisliked ? styles.heroDisliked : ''
          } glass-panel`}
          role={activeHero ? 'link' : undefined}
          tabIndex={activeHero ? 0 : undefined}
          aria-label={
            activeHero
              ? `Open full details for ${activeHero.title}${heroDisliked ? ', not interested' : ''}`
              : `${config.label} library spotlight`
          }
          onClick={() => {
            if (activeHero) openDetail(activeHero)
          }}
          onKeyDown={(event) => {
            if (event.target !== event.currentTarget || !activeHero) return
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault()
              openDetail(activeHero)
            }
          }}
        >
          <div className={styles.heroEnergy} aria-hidden="true" />
          {activeHero && heroArt && (
            <ArtworkImage
              className={styles.heroArtwork}
              src={heroArt.backdropUrl ?? heroArt.posterUrl}
              alt=""
              fallbackTitle={activeHero.title}
              artTint={activeHero.artTint}
              sizes="900px"
            />
          )}
          <div className={styles.heroShade} aria-hidden="true" />
          <div className={styles.heroContent}>
            <span className={styles.heroKicker}>
              <Icon name={config.icon} size={18} />
              {config.label} archive
            </span>
            <h1>{config.label}</h1>
            <p className={styles.libraryCount}>
              {libraryTotal.toLocaleString()} {config.pluralLabel} in your library
            </p>
            {/* Inside the clickable hero, so every control stops the
                click from opening the featured title. */}
            <div className={styles.deepScanRow}>
              <button
                type="button"
                className={styles.deepScanButton}
                disabled={scanning}
                onClick={(event) => {
                  event.stopPropagation()
                  void runDeepScan()
                }}
              >
                <Icon name="search" size={12} />
                {scanning
                  ? scanProgress
                    ? `Scanning… ${scanProgress.pagesDone}/${scanProgress.pagesTotal}`
                    : 'Scanning…'
                  : 'Scan deeper'}
              </button>
              {scanNote && !scanning && <span className={styles.deepScanNote}>{scanNote}</span>}
              {householdPaired && (
                <button
                  type="button"
                  className={styles.deepScanButton}
                  disabled={askingHousehold}
                  onClick={(event) => {
                    event.stopPropagation()
                    void askHouseholdRefresh()
                  }}
                >
                  <Icon name="refresh" size={12} />
                  {askingHousehold ? 'Asking…' : 'Refresh household index'}
                </button>
              )}
              {/* Where the button would be, on one line so the hero does not
                  grow. Its own click must not open the featured title. */}
              {!householdPaired && ready.loaded && !ready.lanCache && (
                <span
                  className={styles.householdSetup}
                  // The line is cut to fit; the whole sentence on hover.
                  title="The household index requires a cache server to be set up."
                  onClick={(event) => event.stopPropagation()}
                >
                  <RequiresSetup compact services={['lanCache']} what="The household index" />
                </span>
              )}
              {householdNote && !askingHousehold && (
                <span className={styles.deepScanNote}>{householdNote}</span>
              )}
            </div>
            <div className={styles.stats}>
              <span>
                <b>{continuing.length}</b> Watching
              </span>
              <span>
                <b>{completedCount}</b> Completed
              </span>
              {/* A way in to the list as well as a figure: the same switch as
                  the bar's Planned filter. Inside the clickable hero, so the
                  click must not open the featured title. */}
              <button
                type="button"
                className={`${styles.statButton} ${filters.planned ? styles.statButtonActive : ''}`}
                aria-pressed={filters.planned}
                title={filters.planned ? 'Show everything again' : 'Show only what you planned'}
                onClick={(event) => {
                  event.stopPropagation()
                  setFilters({ ...filters, planned: !filters.planned })
                }}
              >
                <b>{inListCount}</b> Planned
              </button>
            </div>
          </div>

          {activeHero && (
            <div className={styles.featuredCopy}>
              <span>Featured now</span>
              {heroDisliked && (
                <em className={styles.tileDislikedNote} aria-hidden="true">
                  <Icon name="thumbs-down" size={10} />
                  Not interested
                </em>
              )}
              <h2>{activeHero.title}</h2>
              <p>
                <Icon name="star" size={14} />
                {score(activeHero) ?? '—'} · {activeHero.releaseYear ?? 'New'} ·{' '}
                {formatLibraryMeta(activeHero)}
              </p>
            </div>
          )}
          {heroItems.length > 1 && (
            <div className={styles.heroSelector} aria-label={`Featured ${config.pluralLabel}`}>
              {heroItems.map((item, index) => (
                <button
                  type="button"
                  key={item.id}
                  className={index === heroIndex ? styles.heroSelectorActive : ''}
                  onClick={(event) => {
                    event.stopPropagation()
                    setHeroIndex(index)
                    setSelection(item)
                  }}
                  aria-label={`Show ${item.title}`}
                  aria-pressed={index === heroIndex}
                />
              ))}
            </div>
          )}
        </section>

        <div className={styles.filters}>
          <CategoryFilterBar
            config={config}
            facets={facets}
            filters={filters}
            onApplySaved={(query) => setSearchParams(new URLSearchParams(query), { replace: true })}
            onChange={setFilters}
            resultCount={
              searchActive
                ? searchResults.length
                : filters.planned
                  ? plannedItems.length
                  : arrayFallback
                    ? browseItems.length
                    : browse.total
            }
          />
          {kindState === 'failed' && (
            <div className={styles.offlineBanner} role="status">
              <Icon name="wifi-off" size={15} />
              {library.length > 0
                ? `Showing the last ${config.label} library snapshot.`
                : `Couldn't reach the media hub backend.`}
              <button type="button" onClick={refreshCatalog}>
                Retry
              </button>
            </div>
          )}
        </div>

        {/* The online catalog failed or did not answer in time, so the
            results are only what the library already had. Said above a
            short list as well as in place of an empty one: either way the
            missing title may simply not be in the library yet. A slow
            catalog was reached, and is not said to be out of reach. */}
        {searchActive &&
          !categorySearch.loading &&
          categorySearch.providerUnreachable &&
          searchResults.length > 0 && (
            <div className={`${styles.offlineBanner} ${styles.searchBanner}`} role="status">
              <Icon
                name={categorySearch.providerReason === 'slow' ? 'clock' : 'wifi-off'}
                size={15}
              />
              {`The online ${config.pluralLabel} catalog ${providerShortfall}, so only titles already in the library are shown.`}
            </div>
          )}
        {searchActive ? (
          <LibraryShelf
            title={`Search results for “${categorySearch.query}”`}
            icon="search"
            items={searchResults}
            selectedId={selected?.id ?? null}
            onSelect={setSelection}
            onOpen={openDetail}
            emptyMessage={
              categorySearch.loading
                ? `Searching the ${config.pluralLabel} catalog…`
                : categorySearch.error
                  ? `The ${config.pluralLabel} search could not be reached. Try again.`
                  : categorySearch.providerUnreachable
                    ? `The online ${config.pluralLabel} catalog ${providerShortfall}, and nothing already in the library matched.`
                    : `No ${config.pluralLabel} matched that search.`
            }
          />
        ) : (
          <>
            <LibraryShelf
              title="Continue watching"
              icon="clock"
              items={continuing}
              selectedId={selected?.id ?? null}
              onSelect={setSelection}
              onOpen={openDetail}
              emptyMessage="Nothing in progress here yet"
              collapseWhenEmpty
            />
            <LibraryShelf
              title="Recommended for you"
              icon="sparkle"
              items={recommended}
              selectedId={selected?.id ?? null}
              onSelect={setSelection}
              onOpen={openDetail}
              emptyMessage="Watch a few titles and personalised recommendations will appear here."
              onPassedOver={refreshHomeFeed}
            />
            <LibraryShelf
              title="Popular in your library"
              icon="sparkle"
              items={popular}
              selectedId={selected?.id ?? null}
              onSelect={setSelection}
              onOpen={openDetail}
              emptyMessage={
                kindState === 'loading'
                  ? `Loading your ${config.pluralLabel} library…`
                  : kindState === 'failed'
                    ? `The ${config.label} library is unavailable. Retry above.`
                    : `No ${config.pluralLabel} match these filters.`
              }
            />
          </>
        )}

        <EverythingSection
          title={filters.planned ? 'Planned' : 'Everything'}
          icon={filters.planned ? 'clock' : 'grid'}
          items={browseItems}
          selectedId={selected?.id ?? null}
          onSelect={setSelection}
          onOpen={openDetail}
          initialVisibleCount={restoreVisibleCount}
          viewKey={viewKey}
          backend={
            searchActive || filters.planned || arrayFallback
              ? undefined
              : {
                  total: browse.total,
                  hasMore: browse.hasMore,
                  loading: browse.loading,
                  onLoadMore: browse.loadMore
                }
          }
          emptyMessage={
            searchActive
              ? `No ${config.pluralLabel} matched that search.`
              : filters.planned
                ? planned.failed
                  ? 'Your plan-to-watch list could not be read. Try again in a moment.'
                  : planned.loading
                    ? 'Loading your plan-to-watch list…'
                    : plannedOfKind.length
                      ? `None of your planned ${config.pluralLabel} match these filters.`
                      : `Nothing planned in ${config.pluralLabel} yet. Plan a title from its page or card menu and it lands here.`
                : browse.error
                  ? `The library index could not be read. Retry above.`
                  : `Try widening a filter or clearing it to see more ${config.pluralLabel}.`
          }
        />

        {searchActive && (
          <button type="button" className={styles.clearSearch} onClick={clearCategorySearch}>
            <Icon name="x" size={13} />
            Clear {config.label.toLowerCase()} search
          </button>
        )}
      </main>

      <LibraryDetails media={selected} config={config} />
    </div>
  )
}

/** Compatibility entry point for the Anime route. Movies and Series import
 * LibraryPage directly, ensuring all three library views share one layout. */
export function AnimeLibraryPage() {
  return <LibraryPage config={ANIME_CONFIG} />
}
