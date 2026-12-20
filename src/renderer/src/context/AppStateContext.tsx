'use client'

import { SIMKL_CONNECTED_APPS_URL, simklLimitMessage } from '@renderer/lib/simklLimit'
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction
} from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import {
  AppNotification,
  AssistantState,
  ContinueWatchingItem,
  MediaItem,
  Recommendation,
  UIActivityState,
  HomeRail
} from '@renderer/types'
import {
  CONTROL_CENTRE_SECTIONS,
  DEFAULT_CONTROL_CENTRE_SECTION,
  type ControlCentreSectionId
} from '@renderer/components/controlcentre/sections'
import { USER_PROFILES } from '@renderer/data/constants'
import type {
  CatalogItem,
  MediaHubSettingsSnapshot,
  OllamaAskResult,
  MediaKind,
  PartyHostResult,
  PartyChatMessage,
  PartyStatusResult,
  PlaybackResult,
  ProfilePublic,
  ReconcileResolution,
  EpisodeSyncService,
  ShowSyncAction,
  ShowSyncRow,
  StreamCandidate,
  StreamResolveResult,
  WatchStatusDiscrepancy
} from '@shared/media-hub/types'
import type { TitleLink } from '@shared/media-hub/titleLink'
import type { ChangedEpisode, ProviderShortfall, TitleStatus } from '@shared/media-hub/types'
import {
  mediaItemToTrackablePayload,
  catalogItemToMediaItem,
  catalogItemToTitleRef,
  indexHistoryById
} from '@renderer/lib/mediaHub/adapters'
import {
  PlaybackPreparationCancelledError,
  playbackPreparationErrorMessage,
  runPlaybackPreparationStage,
  takeoverHeadings,
  type PlaybackTakeoverFailure,
  type ResolvingMedia
} from '@renderer/lib/mediaHub/playbackPreparation'
import {
  clearStartupSnapshot,
  forgetContinueWatching,
  rememberTrackedId
} from '@renderer/lib/mediaHub/startupSnapshot'
import {
  planToastAfterStatus,
  plannedToast,
  readShowsAnnouncedAt,
  rememberShowsAnnounced,
  showsToAnnounce,
  toastAfterPlanToggle,
  toggleApplies,
  unplannedToast,
  QUICK_UNDO_MS
} from '@renderer/lib/mediaHub/statusToasts'
import { heldPageAfterRoute, type HeldChange } from '@renderer/lib/mediaHub/heldFeed'
import {
  startupContinueWatchingFallback,
  startupTrackedIdsFallback,
  useMediaHubBrowseCatalog,
  useMediaHubDislikedIds,
  useMediaHubRatings,
  useMediaHubHomeFeed,
  useMediaHubWatchedIds,
  type CatalogKindState,
  forgetStartupFallbacks
} from '@renderer/lib/mediaHub/hooks'
import type { CategoryKind } from '@renderer/lib/mediaHub/categoryFilters'
import { MAX_PROMPT_TITLES } from '@shared/media-hub/ollama'
import { episodeToStart, episodeWatchKey } from '@shared/media-hub/nextEpisode'
import {
  isNoticeablyBelowCeiling,
  resolutionLabel,
  streamResolution
} from '@shared/media-hub/streamQuality'
import { mediaItemToTitleRef } from '@renderer/lib/mediaHub/adapters'
import {
  recentlyWatchedRefs,
  relatedToItem,
  resolveSimilarTitles,
  searchAppCatalogWithStatus
} from '@renderer/lib/mediaHub/assistantSearch'
import { buildMediaId } from '@renderer/lib/mediaHub/streamId'
import {
  captureBrowsingOrigin,
  deriveBrowsingLabel,
  isDetailRoute,
  type BrowsingOrigin
} from '@renderer/lib/mediaHub/browsingContext'
import { useOverlayActions } from '@renderer/context/OverlayContext'
import type { PlannedServiceId } from '@shared/media-hub/types'

/** How many steps back the contextual trail remembers. A drill-down chain
 *  this long is already pathological (each step is a title opened from
 *  another title's page); the cap exists so the trail cannot grow without
 *  bound, not because anyone is expected to reach it. Oldest entries drop
 *  first, so the most recent steps — the ones anyone actually presses Back
 *  through — always survive. */
const MAX_TRAIL = 20

/** As much of a title as opening its page needs. */
type TitleRef = Pick<MediaItem, 'id' | 'mediaKind' | 'mediaType'>

/** movie/series/anime -> the route each one's detail page lives at — the
 *  same plural/singular forms App.tsx's own /movies, /series, /anime
 *  category routes already use. */
function mediaKindToDetailPath(media: TitleRef): string {
  // Same fallback every other `kind` derivation in the renderer uses:
  // mediaKind is real backend data (undefined for some mock items), and
  // MediaType has no 'anime' member at all (see adapters.ts's toMediaType)
  // so a plain mediaType check can only ever tell movie from everything
  // else.
  const kind = media.mediaKind ?? (media.mediaType === 'series' ? 'series' : 'movie')
  const segment = kind === 'movie' ? 'movies' : kind
  return `/${segment}/${media.id}`
}

/** Only used when window.api.mediaHub is unavailable (e.g. rendered outside
 *  Electron) — real profile data comes from main/media-hub/profiles.ts via
 *  refreshProfiles below, matching every other "real backend, mock
 *  fallback" pattern already used in this file (catalog, home feed, ...). */
const FALLBACK_PROFILES: ProfilePublic[] = USER_PROFILES.map((p) => ({
  id: p.id,
  name: p.name,
  avatarInitial: p.avatarInitial,
  avatarTint: p.avatarTint,
  isKid: Boolean(p.isKid),
  hasPin: false
}))

interface AppStateValue {
  // Profiles — real backend-persisted data (main/media-hub/profiles.ts).
  profiles: ProfilePublic[]
  activeProfileId: string
  /** Non-null while a PIN-locked profile is awaiting its PIN — render a prompt keyed on this. */
  profilePinPrompt: ProfilePublic | null
  switchProfile: (id: string, pin?: string) => void
  cancelProfilePinPrompt: () => void
  createProfile: (payload: { name: string; isKid?: boolean; pin?: string }) => Promise<void>
  updateProfile: (payload: {
    id: string
    name?: string
    isKid?: boolean
    pin?: string | null
    currentPin?: string
  }) => Promise<void>
  deleteProfile: (id: string, currentPin?: string) => Promise<void>

  // Watch Party — one shared slice so the topbar button/panel and the
  // Settings card can never disagree about whether we're in a party (see
  // main/media-hub/watchParty.ts for the real backend this is wired to).
  partyStatus: PartyStatusResult | null
  /** Ephemeral, encrypted room conversation. Cleared when the room ends. */
  partyChat: PartyChatMessage[]
  /** Only known right after hosting (party:host's own response — party:status never returns it) — cleared on leave. */
  partyHostCode: string | null
  /** Whether hosting's own best-effort UPnP router port-mapping succeeded
   *  (see watchParty.ts's attemptPortMapping) — null before/after hosting,
   *  never re-derivable from party:status. false means the party code is
   *  only reachable by someone on this same network; UPnP genuinely fails
   *  on a lot of real routers (disabled, unsupported, or the ISP uses
   *  CGNAT), so this is disclosed rather than silently discovered only
   *  when a remote join times out. */
  partyWanAvailable: boolean | null
  /** The local port the party server is actually listening on — surfaced
   *  alongside partyWanAvailable so a host who wants to try manual router
   *  port-forwarding instead has the number they'd need. */
  partyHostPort: number | null
  partyPanelOpen: boolean
  setPartyPanelOpen: Dispatch<SetStateAction<boolean>>
  refreshPartyStatus: () => void
  hostParty: (name: string) => Promise<PartyHostResult>
  joinParty: (code: string, name: string) => Promise<void>
  leaveParty: () => Promise<void>
  sendPartyChat: (text: string) => Promise<void>

  // My List — a Set of media ids. Kept centrally so the hero, the
  // carousel, continue-watching, and the detail modal all agree on
  // whether something is saved. Backed by the media-hub backend's local
  // tracking store (tracking:toggle) when window.api.mediaHub is
  // available — see the media-hub feed effect below — with an
  // optimistic local update on toggle so the UI doesn't wait on the IPC
  // round trip.
  myList: Set<string>
  /** Plans or un-plans a title. With `to`, a no-op when the title is
   *  already there: what an Undo calls, so a late press cannot flip it the
   *  other way. Putting a title on the plan, or taking it off, raises a
   *  toast with an Undo. */
  toggleMyList: (media: MediaItem, to?: boolean) => void
  /**
   * The one status a title has — not watched, plan to watch, watched —
   * set as a whole. Main decides what that takes (every aired episode of
   * a show, the plan removal that follows a mark) and tells the services;
   * see tracking.ts's set-title-status handler and
   * lib/mediaHub/titleStatus.ts for the display side. The control is
   * components/media/TitleStatusButton.tsx.
   */
  setTitleStatus: (media: MediaItem, status: TitleStatus, episodes?: ChangedEpisode[]) => void
  /**
   * Titles whose status write is in flight, with the status they are on
   * their way to. The control shows this rather than the last-known
   * state, so "Mark watched" never reads "Not watched" for the round
   * trips a whole-show mark takes.
   */
  titleStatusPending: Record<string, TitleStatus>
  /**
   * Which tracking services have each planned title on their own list.
   *
   * Read straight off the home feed rather than kept as state: nothing in
   * the app edits it, so a copy here would only be somewhere for it to go
   * stale. Sparse — an id with no entry is planned here and nowhere else,
   * which is what everything marked in this app looks like.
   */
  plannedSources: Record<string, PlannedServiceId[]>

  // "Not interested" — mirrors myList's shape/optimistic-update pattern
  // exactly, backed by the media-hub backend's local disliked store
  // (disliked:add/remove) instead of tracking:toggle. Drives
  // MediaItem.disliked (see adapters.ts) and the Hide Disliked filter.
  dislikedIds: Set<string>
  /** What the active profile has scored each title, 1-10, keyed by content id.
   *  Absent means unrated — see shared/media-hub/rating.ts on why that is not
   *  the same as a low score. */
  ratings: Map<string, number>
  /** Records a score, or clears it with 0. `media` is optional and only used
   *  to push the score onward to Trakt, which files movies and shows
   *  separately and cannot tell them apart from an IMDb id. */
  rateMedia: (
    id: string,
    score: number,
    media?: { type: MediaKind; title: string }
  ) => Promise<void>
  /**
   * Identifies the library currently on screen — the active profile, plus a
   * counter that moves whenever the rows underneath it are replaced wholesale.
   *
   * Anything reading profile-scoped data through IPC should depend on this
   * rather than on the profile id: restoring a backup replaces every row while
   * usually leaving the id untouched.
   */
  libraryKey: string
  /** Call after replacing the library wholesale (a restore), so every view
   *  derived from it re-reads. */
  reloadLibrary: () => void
  /** Re-reads the profile list. Needed after a restore as well as after a
   *  create/delete: a backup from another machine carries that machine's
   *  profile ids, and they are merged into settings by the import. */
  refreshProfiles: () => void
  /** Same shape as toggleMyList, `to` included. The toast and its Undo are
   *  raised by the caller, which knows which way the click went. */
  toggleDisliked: (media: MediaItem, to?: boolean) => void

  // Continue Watching — seeded from the media-hub backend's
  // home:personalized (episode-level watch tracking, not a mock array —
  // see hooks.ts's useMediaHubHomeFeed) when available, else the row this
  // app last really showed (startupSnapshot.ts), so a relaunch resumes on
  // what you were actually watching instead of a demo placeholder.
  // "mark watched/unwatched" and "remove from row" write through to the
  // real tracking:mark-watched/tracking:toggle handlers (best-effort —
  // local state updates immediately either way).
  continueWatching: ContinueWatchingItem[]
  /** `media` is required for anything not currently sitting in the
   *  Continue Watching row (a fully-watched title, or one never started)
   *  — see markContinueWatching's own implementation comment for why. */
  markContinueWatching: (id: string, watched: boolean, media?: MediaItem) => void
  removeContinueWatching: (id: string) => void
  /** Started and not going to be finished: Not interested, so it stays out
   *  of Continue Watching and recommendations. Raises a toast with Undo. */
  dropContinueWatching: (media: MediaItem) => void

  // Watch-status reconciliation — see tracking.ts's own header comment.
  // Movies only, surfaced a few seconds after startup when the local and
  // Simkl records disagree; never auto-applied in either direction.
  syncDiscrepancies: WatchStatusDiscrepancy[]
  syncReviewOpen: boolean
  setSyncReviewOpen: Dispatch<SetStateAction<boolean>>
  /** The control centre — the settings/system surface that folds down from
   *  the top bar (see components/controlcentre/ControlCentre.tsx). Global
   *  rather than local to the top bar because two other things open it: the
   *  sidebar's Settings entry, and the /settings route, which exists now
   *  only to deep-link into this. */
  controlCentreOpen: boolean
  setControlCentreOpen: Dispatch<SetStateAction<boolean>>
  /** The rail entry the control centre shows. Kept here, not in the face,
   *  so a control anywhere in the app can open the centre AT a section:
   *  the "Set up Simkl" button under a control that needs Simkl
   *  (components/layout/RequiresSetup.tsx). Survives closing, so coming
   *  back lands where you were. */
  controlCentreSection: ControlCentreSectionId
  setControlCentreSection: Dispatch<SetStateAction<ControlCentreSectionId>>
  /** Opens the centre at `section`, scrolled to the heading `anchor`
   *  (an element id, see lib/setupPlaces.ts) once it is showing. */
  openControlCentre: (section: ControlCentreSectionId, anchor?: string) => void
  /** The anchor the face still has to scroll to, and its acknowledgement;
   *  read by ControlCentreFace only. */
  controlCentreAnchor: string | null
  clearControlCentreAnchor: () => void
  resolveSyncDiscrepancy: (
    discrepancy: WatchStatusDiscrepancy,
    resolution: ReconcileResolution
  ) => void
  /** The review panel's shows section: per show, the episodes that arrived
   *  from each service and the ones sent to it, not reviewed yet — see
   *  main/media-hub/episodeSync.ts. */
  syncShows: ShowSyncRow[]
  /** One choice on one show row. The row leaves at once; the changes for
   *  the services go out a few seconds after the last choice. */
  decideSyncShow: (row: ShowSyncRow, action: ShowSyncAction, service?: EpisodeSyncService) => void
  /** Every row at once, as if Use beside `side` were clicked on each: shows
   *  (undo for here, here-match-service for a service) and films (Use Local /
   *  Use Simkl). Decided one at a time, with one message at the end. */
  decideAllSync: (side: 'local' | EpisodeSyncService) => Promise<void>

  // The flat "browse everything" pool (movies + series + anime, real
  // catalog:list data when available, the previous session's remembered
  // catalog otherwise — see hooks.ts's useMediaHubBrowseCatalog) — shared here so
  // MoodBrowser/My Stuff/the AI-recommend actions all fetch it once
  // instead of each mounting their own copy of the hook.
  catalog: MediaItem[]
  /** True once at least one catalog kind has returned real rows this run
   *  — false means `catalog` is entirely remembered from the previous
   *  session (bridge missing, still loading, or every kind's fetch
   *  failed). Not a promise that every item is fresh: a kind that is
   *  still loading contributes its remembered rows. See hooks.ts. */
  /** Per-kind catalog availability — see hooks.ts's CatalogKindState.
   *  There is deliberately no global "the catalog is live" flag: the
   *  three kinds are fetched independently, so one would hide a failed
   *  kind behind a successful one. Ask about the kind you are showing. */
  catalogKindStates: Record<MediaKind, CatalogKindState>
  refreshCatalog: () => void
  /** Adapts backend CatalogItems with this context's own watch/list/
   *  dislike state — see the useCallback of the same name. Pages that
   *  fetch their own rows (catalog:query) MUST use this rather than
   *  calling the adapter bare, or their badges drift from the app's. */
  adaptCatalogItems: (items: CatalogItem[], completedIds?: string[]) => MediaItem[]
  /** Ids with any watched history — exposed for the id-matching
   *  surfaces (My Stuff's Watched tab) that fetch rows from the index
   *  by id since stage 4 instead of scanning a loaded array for its
   *  baked-in flags. */
  watchedIds: Set<string>

  // home:personalized's recommendations/featured pool (see
  // useMediaHubHomeFeed) — `homeFeedLive` tells a consumer whether these
  // are real or should fall back to its own mock data, since (unlike
  // `catalog` above) there's no mock blended in here.
  recommendations: Recommendation[]
  /** The anime from the whole ranking, for the Anime library's shelf. Empty
   *  from a backend that predates it. */
  animeRecommendations: Recommendation[]
  /** The ranking shelved by reason — the For You page's rows. */
  recommendationRails: HomeRail[]
  /** The best of each kind, for the Movies/Series/Anime shelf. A kind with
   *  no entry has not been answered yet; fall back to `recommendations`. */
  recommendationsByKind: Partial<Record<MediaKind, Recommendation[]>>
  featured: MediaItem[]
  homeFeedLive: boolean
  /** The home:personalized fetch is still out. Distinct from
   *  `homeFeedLive`, which stays false for a remembered-but-not-yet-
   *  refetched feed — a consumer with nothing to show needs to know
   *  whether to render a loading placeholder or an honest empty state,
   *  and those are two different questions. */
  homeFeedLoading: boolean
  /** The last home:personalized attempt threw — see hooks.ts's
   *  HomeFeedResult.error for why an empty feed alone can't be read as
   *  "nothing to recommend yet". */
  homeFeedError: boolean
  /** Retries home:personalized. */
  refreshHomeFeed: () => void

  // Snapshot of the media-hub backend's settings (torboxConnected,
  // simklClientId, theme, ...) — read by playback's quality prompt and by
  // the Settings page's TorBox/Simkl/MAL/... sections. `null` until the
  // first fetch resolves (or forever, if window.api.mediaHub is absent).
  mediaHubSettings: MediaHubSettingsSnapshot | null
  refreshMediaHubSettings: () => void

  // Global AI assistant state machine, shared between the top-bar search
  // field and the compact assistant panel so only one "listens" at a
  // time.
  assistantState: AssistantState
  setAssistantState: (s: AssistantState) => void
  assistantResponse: string | null
  /** What the app's OWN catalog search found for the current question —
   *  real, openable titles, filled in before the model has said anything
   *  and shown whether or not one is connected. This is the answer to
   *  "which film is that": the model's prose is commentary on top of it. */
  assistantResults: MediaItem[]
  /** Titles the model suggested next, each one looked up in the catalog so
   *  it can actually be opened. Falls back to the first result's own
   *  related titles when the model named nothing this app has. */
  assistantSimilar: MediaItem[]
  /** Which of those two things assistantSimilar actually is. The row says
   *  so out loud, in the same spirit as the Recommend Next buttons
   *  labelling a random pick as random — "the model suggested these" and
   *  "these are related to the first result" are different claims, and
   *  only one of them is about you. */
  assistantSimilarSource: 'model' | 'catalog' | null
  /** The catalog search is still out. Distinct from assistantState
   *  'processing', which covers the model — the results row and the prose
   *  arrive separately and each shows its own waiting state. */
  assistantSearching: boolean
  /** One of the online catalogs could not be reached for the current
   *  question, so assistantResults holds only titles already in the
   *  library. The panel says so rather than letting a missing title read
   *  as one that does not exist. */
  assistantProviderUnreachable: boolean
  /** Set with assistantProviderUnreachable: 'slow' when every catalog that
   *  fell short was still answering as the search stopped waiting for it,
   *  so the note can say it did not answer in time rather than that it
   *  could not be reached (see combinedShortfall). */
  assistantProviderReason?: ProviderShortfall
  /** The model half could not run because no local model is set up (main's
   *  requireConfig refusal, or no bridge at all). The panel shows the
   *  RequiresSetup notice for Ollama in place of the sentence; the search
   *  results stay. */
  assistantNeedsModel: boolean
  runAssistantQuery: (query: string) => void
  closeAssistant: () => void

  // The top-bar search field's category-page mode (see topbar/
  // AIAssistantInput.tsx, which is route-aware): when the current route is
  // /movies, /series, or /anime, typing + Enter calls catalog:search(kind,
  // query) — a real backend search (main/media-hub/catalog.ts's
  // searchCatalog handler, Cinemeta for movies/series, Kitsu for anime) —
  // instead of the fake assistant response Home's search still uses.
  // `kind` doubles as "is a category search currently active" — a
  // CategoryPage only renders the search-results view when this matches
  // its own kind, so navigating away from the page that started the
  // search implicitly stops that search from affecting anything.
  categorySearch: {
    kind: CategoryKind | null
    query: string
    results: MediaItem[]
    loading: boolean
    error: boolean
    /** The online catalog for this kind could not be reached, so `results`
     *  holds only what the library already had (see catalog.ts's
     *  searchCatalog). */
    providerUnreachable: boolean
    /** Set with providerUnreachable: 'slow' when the catalog was still
     *  answering as the library's hits stopped waiting for it. */
    providerReason?: ProviderShortfall
  }
  runCategorySearch: (kind: CategoryKind, query: string) => void
  clearCategorySearch: () => void

  // Toasts
  pushNotification: (n: Omit<AppNotification, 'id' | 'createdAt'>) => void
  dismissNotification: (id: string) => void

  // "Opening a title" navigates to its real detail page (/movies/:id,
  // /series/:id, /anime/:id) rather than opening a modal over the current
  // page — openDetail captures a BrowsingOrigin snapshot of wherever it
  // was called from (current route+filters, scroll position, focused
  // card, any visible rail's scroll position) before navigating, so the
  // detail page's contextual back control can return to exactly that
  // spot. See lib/mediaHub/browsingContext.ts and
  // lib/mediaHub/useRestoreBrowsingOrigin.ts (the page-side half of this).
  //
  // Those snapshots form a TRAIL, not a single slot, because a title page
  // can open another title page (Rest of the series, Similar, Story) — so
  // "where Back goes" is a stack that unwinds one step per press, and
  // popBrowsingOrigin is how a page takes that step.
  /** The top of the trail — where a Back press goes next, and the title it
   *  is labelled with. Null once the chain is fully unwound. */
  browsingOrigin: BrowsingOrigin | null
  /** `originLabelOverride`: only needed when opening a title from within
   *  another detail page — see the implementation's own comment. `season`
   *  opens a series on that season's tab (a collection's season stop). */
  openDetail: (media: TitleRef, originLabelOverride?: string, season?: number) => void
  /** Opens what else this catalog has of one person's — see routes/PersonPage.
   *  A drill-down from a title page, not a nav destination. */
  openPerson: (name: string) => void
  /** Steps one level back out, returning where to navigate to (null when
   *  there is nowhere left, so the caller can fall back to its category
   *  page). Also parks that entry as `pendingRestore` for the destination. */
  popBrowsingOrigin: () => BrowsingOrigin | null
  /** What the last Back press stepped out of, for the page it landed on to
   *  restore its scroll/rail/focus from. Consumed once, then cleared. */
  pendingRestore: BrowsingOrigin | null
  clearPendingRestore: () => void

  // Resolving a stream (stream:resolve, "searching" for a cached source)
  // and starting it (play:stream, "buffering" — opening a StreamCache
  // session and handing it to the embedded mpv player) both take a real
  // network round trip.
  // Previously the player opened immediately on click and did this
  // work itself, showing a mostly-blank full-screen takeover the whole
  // time (and, on a no-source/error outcome, staying open just to show
  // that one line of text) — now startPlayback does the resolving here,
  // BEFORE the player ever opens, so any Play button can show its own
  // inline "Searching…"/"Buffering…" state instead, and a failure never
  // opens anything at all (just a notification, staying on whatever page
  // the person was already looking at). `resolvingMedia` is a single
  // shared slot (only one title can be starting at a time) — a Play
  // button anywhere in the app compares its own media.id against it to
  // know whether IT is the one currently loading.
  // `detail` is main's live narration of whatever the current stage is
  // actually doing right now (see PlaybackPrepareProgress) — the stage
  // labels alone can't say "downloading 2.4 MB of 4 MB" or "converting
  // TRUEHD audio", and the buffering stage in particular can legitimately
  // run for a minute or more, which without this reads as a hang.
  resolvingMedia: ResolvingMedia | null
  cancelPlaybackPreparation: () => void
  /** A title started over another that could not start — shown on the
   *  full-window loading screen, which turns into this rather than vanishing.
   *  Null otherwise. */
  playbackTakeoverFailure: PlaybackTakeoverFailure | null
  dismissPlaybackTakeoverFailure: () => void
  playbackMedia: MediaItem | null
  startPlayback: (media: MediaItem) => Promise<boolean>
  /** `watched` deletes this title's local stream cache outright on close instead of leaving it for the idle sweep — see usePlayerTracking's markedWatchedRef, which PlayerOverlayWindow reads when it asks to stop and is the only thing that should ever pass true. */
  stopPlayback: (watched?: boolean) => void
  /** Re-fetches both watch-status sources (tracking:list's history and home:personalized's continueWatching) — call after anything changes what tracking:list reports for an id, so grids/badges/Continue Watching/next-episode don't go stale until some unrelated refetch happens to pick it up. Same pair markContinueWatching below already refreshes after a manual toggle. */
  refreshWatchStatus: () => void
  /** Bumped every time refreshWatchStatus() runs — MediaDetailPage keeps its own separate per-episode `history` fetch (tracking:list scoped to just the current id, for its watchedKeys/nextEpisode computation) and has no other way to know a mark-watched happened elsewhere, e.g. the player's 80%-progress auto-mark (usePlayerTracking). Depend on this in any effect that needs to re-fetch when watch status changes anywhere in the app. */
  watchStatusVersion: number
  /** Same as startPlayback, but (host only) also announces the title to the party so followers resolve their own stream of it. */
  startPartyPlayback: (
    media: MediaItem,
    opts?: { season?: number; episode?: number }
  ) => Promise<void>
  /** Follower-only: the title the host is currently getting ready, from the moment they pick it until this member's own stream actually starts. Null when nothing is pending. Drives PartyLoadingOverlay. */
  partyPreparing: { title: string; poster: string } | null
  /** Host-only, broadcast to every member: unlocks everyone's own play/pause/seek controls instead of just the host's. */
  setPartyMemberControl: (allow: boolean) => Promise<void>

  openContextMenu: (x: number, y: number, media: MediaItem) => void
  closeContextMenu: () => void

  activeMood: string | null
  setActiveMood: (moodId: string | null) => void
  combinedMoods: string[]
  toggleCombinedMood: (moodId: string) => void

  // Single global "what is the system doing" signal for the motion
  // system — derived from assistantState/playback rather than tracked
  // separately, so nothing can drift out of sync with the state it's
  // supposed to reflect. Components read this instead of inventing their
  // own idle/active interpretation.
  uiActivity: UIActivityState
}

// Generous on purpose: this is not "how long a load should take", it's
// the point past which a follower is certainly waiting on a host that is
// never going to answer. A cold stream search plus a buffer wait can
// legitimately run well over a minute on a slow link, and cutting the
// card off early would be worse than leaving it a while — it would look
// like the party had started without them.
const PARTY_PREPARING_TIMEOUT_MS = 3 * 60 * 1000
// How long a room member's "can I join?" prompt stays up. Matches the
// asker's own give-up time (RoomsSection's JOIN_REQUEST_TIMEOUT_MS).
const ROOM_JOIN_PROMPT_MS = 20_000

/** The most extra opens play:stream can make past the pick when it lacks
 *  the wanted audio: main's LANGUAGE_RETRY_LIMIT (3) untried copies, the
 *  closest known copy as a last resort, and one reopen of the copy it
 *  settles on. Sizes the buffering deadline only — every alternate is sent,
 *  since main drops the ones it already knows about before it caps. */
const LANGUAGE_EXTRA_OPENS = 5

/** How long the second, fresh search for other copies may take — see its
 *  call in runPlayback. */
const FRESH_RESOLVE_DEADLINE_MS = 75_000

/** Structural equality for the small, flat IPC payloads this file holds in
 *  state (party status, party queue). Deliberately not a deep-equality
 *  library: these are plain JSON round-tripped across the process
 *  boundary, so key order is stable and a stringify comparison is both
 *  correct and cheaper than the re-render it prevents. */
function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

const AppStateContext = createContext<AppStateValue | null>(null)

export function AppStateProvider({ children }: { children: React.ReactNode }) {
  // Safe to call here: App.tsx nests <AppStateProvider> inside <HashRouter>,
  // so this provider always renders within a Router context.
  const location = useLocation()
  const navigate = useNavigate()
  const [profiles, setProfiles] = useState<ProfilePublic[]>(FALLBACK_PROFILES)
  const [activeProfileId, setActiveProfileIdState] = useState(FALLBACK_PROFILES[0].id)
  const [profilePinPrompt, setProfilePinPrompt] = useState<ProfilePublic | null>(null)
  const [partyStatus, setPartyStatus] = useState<PartyStatusResult | null>(null)
  const [partyChat, setPartyChat] = useState<PartyChatMessage[]>([])
  const [partyHostCode, setPartyHostCode] = useState<string | null>(null)
  const [partyWanAvailable, setPartyWanAvailable] = useState<boolean | null>(null)
  const [partyHostPort, setPartyHostPort] = useState<number | null>(null)
  const [partyPanelOpen, setPartyPanelOpen] = useState(false)
  const [partyPreparing, setPartyPreparing] = useState<{ title: string; poster: string } | null>(
    null
  )
  // Seeded from the remembered set, not empty — see startupHomeFeedFallback
  // in hooks.ts. An empty My List alongside remembered titles is not a
  // neutral starting point: it renders saved titles as unsaved, and the
  // Add control it produces calls a toggle that removes them.
  const [myList, setMyList] = useState<Set<string>>(startupTrackedIdsFallback)
  // What toggleMyList's `to` is checked against. An Undo runs seconds after
  // the render that created it, so it reads the plan from here rather than
  // from the closure.
  const myListRef = useRef(myList)
  useEffect(() => {
    myListRef.current = myList
  }, [myList])
  const [dislikedIds, setDislikedIds] = useState<Set<string>>(new Set())
  // Seeded from the same remembered feed useMediaHubHomeFeed falls back
  // to, so the row this component owns and the row that hook reports
  // agree from the first frame rather than the panel showing demo titles
  // until home:personalized answers. See hooks.ts.
  const [continueWatching, setContinueWatching] = useState<ContinueWatchingItem[]>(
    startupContinueWatchingFallback
  )
  // Bumped by reloadLibrary below. Part of the key rather than a separate
  // dependency so there is one value to pass around and one thing to get
  // wrong — see the note above useMediaHubWatchedIds.
  const [libraryEpoch, setLibraryEpoch] = useState(0)
  const libraryKey = `${activeProfileId}:${libraryEpoch}`
  // Bumped by every watch-state write the renderer makes (see
  // refreshWatchStatus further down, and markContinueWatching) — declared
  // up here so the mutation actions between can bump it too. MediaDetailPage
  // and My Stuff key their own history reads on it.
  const [watchStatusVersion, setWatchStatusVersion] = useState(0)
  const reloadLibrary = useCallback(() => setLibraryEpoch((n) => n + 1), [])

  // Titles whose status was changed on the page now on screen, with what
  // the change did to them. The home feed keeps them at their place until
  // the route changes, so a card acted on from Home's Recommended row, a
  // For You rail or the hero does not vanish under the click. Filled by
  // holdInFeed below; see lib/mediaHub/heldFeed.ts.
  const heldFeedRef = useRef<Map<string, HeldChange>>(new Map())
  const holdInFeed = useCallback((id: string, change: HeldChange = {}) => {
    const held = heldFeedRef.current
    held.set(id, { ...held.get(id), ...change })
  }, [])
  const homeFeed = useMediaHubHomeFeed(libraryKey, heldFeedRef)
  // Leaving the page for another top-level page lets them go: the set is
  // cleared and the feed refetched, so the next page shows the ranking as
  // it stands. A title's page opened on top of it, and the way back, keep
  // them (heldPageAfterRoute). Keyed on the path alone, so a library page's
  // filter changes, which only touch the query string, keep them too.
  const heldPageRef = useRef<string | null>(null)
  const refreshHomeFeedForHeld = homeFeed.refresh
  useEffect(() => {
    const { page, release } = heldPageAfterRoute(heldPageRef.current, location.pathname)
    heldPageRef.current = page
    if (!release || heldFeedRef.current.size === 0) return
    heldFeedRef.current.clear()
    refreshHomeFeedForHeld()
  }, [location.pathname, refreshHomeFeedForHeld])
  // Another profile's library is not this page's: drop them without the
  // refetch, which the new library key brings anyway.
  useEffect(() => {
    heldFeedRef.current.clear()
  }, [libraryKey])
  const watchedIdsResult = useMediaHubWatchedIds(libraryKey)
  const dislikedIdsResult = useMediaHubDislikedIds(libraryKey)
  // Ratings have no refresh() of their own (the hook adopts what the backend
  // reports per rate call), so a write main makes to them — a MAL reconcile
  // pulling scores down — is answered by re-keying the hook. Folded into its
  // key rather than added as a second argument so the hook keeps the one
  // contract every library hook has: "is this still the same library".
  const [ratingsEpoch, setRatingsEpoch] = useState(0)
  const ratingsResult = useMediaHubRatings(`${libraryKey}:r${ratingsEpoch}`)
  const browseCatalog = useMediaHubBrowseCatalog(
    myList,
    watchedIdsResult.watchedIds,
    watchedIdsResult.history,
    dislikedIds,
    // Whether those two sets are answers yet or just their initial
    // emptiness — see WatchedIdsResult.loaded. Only the remembered rows
    // care, and only so an unread set can't wipe a badge they already had.
    { watched: watchedIdsResult.loaded, disliked: dislikedIdsResult.loaded }
  )

  // Reseeds local optimistic state whenever a fresh disliked:list fetch
  // resolves (initial load, or a manual dislikedIdsResult.refresh()) — same
  // "backend snapshot resets local optimistic edits" tradeoff myList/
  // homeFeed above already accepts, not treated differently here.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setDislikedIds(dislikedIdsResult.dislikedIds)
  }, [dislikedIdsResult.dislikedIds])
  const [mediaHubSettings, setMediaHubSettings] = useState<MediaHubSettingsSnapshot | null>(null)
  const [assistantState, setAssistantState] = useState<AssistantState>('idle')
  const [assistantResponse, setAssistantResponse] = useState<string | null>(null)
  const [assistantNeedsModel, setAssistantNeedsModel] = useState(false)
  // The RAW rows behind the assistant's two title rows, for the same reason
  // categorySearchRaw below keeps rows rather than MediaItems: the watched/
  // My List/disliked badges are baked in at conversion time, and an answer
  // panel that outlives a mark-watched made from the title it opened would
  // otherwise keep showing the old badge.
  const [assistantFindings, setAssistantFindings] = useState<{
    results: CatalogItem[]
    similar: CatalogItem[]
    similarSource: 'model' | 'catalog' | null
    searching: boolean
    providerUnreachable?: boolean
    providerReason?: ProviderShortfall
  }>({ results: [], similar: [], similarSource: null, searching: false })
  // A STACK, not a slot. Opening a title from another title (the Rest of
  // the series / Similar / Story panels) pushes a second origin, and a
  // single slot meant the first one was simply overwritten: after
  // Movie 1 -> its sequel, backing out of the sequel returned to Movie 1
  // and then pointed the button at Movie 1's own route, so pressing Back
  // again navigated to the page already on screen. The trail was one deep
  // and the way out of a franchise was a loop.
  const [browsingTrail, setBrowsingTrail] = useState<BrowsingOrigin[]>([])
  // The entry a Back press just consumed, handed to the destination page
  // so it can restore scroll/rail/focus. Separate from the trail because
  // the trail is "where Back goes next" while this is "what just
  // happened" — and because it is only ever written by an actual Back,
  // never by openDetail, which is what keeps a page from matching an
  // origin captured for itself (see useRestoreBrowsingOrigin's own note
  // on the self-consumption bug that shape used to cause).
  const [pendingRestore, setPendingRestore] = useState<BrowsingOrigin | null>(null)
  const browsingOrigin = browsingTrail.length > 0 ? browsingTrail[browsingTrail.length - 1] : null
  // Titles the person has already agreed to watch below their quality
  // ceiling. Session-scoped and deliberately not persisted: it exists so a
  // 480p series does not re-ask on every autoplayed episode, not to record
  // a preference.
  const acceptedLowQuality = useRef<Set<string>>(new Set())
  const [resolvingMedia, setResolvingMedia] = useState<ResolvingMedia | null>(null)
  const [playbackTakeoverFailure, setPlaybackTakeoverFailure] =
    useState<PlaybackTakeoverFailure | null>(null)
  const dismissPlaybackTakeoverFailure = useCallback(() => setPlaybackTakeoverFailure(null), [])
  const playbackPreparationRef = useRef<{ generation: number; controller: AbortController } | null>(
    null
  )
  const playbackPreparationGeneration = useRef(0)
  const [playbackMedia, setPlaybackMedia] = useState<MediaItem | null>(null)
  // Read by runPlayback to tell a title started over another (the full-window
  // loading screen) from one started from the library (the corner card).
  const playingForTakeoverRef = useRef<MediaItem | null>(null)
  useEffect(() => {
    playingForTakeoverRef.current = playbackMedia
  }, [playbackMedia])
  const [activeMood, setActiveMood] = useState<string | null>(null)
  const [combinedMoods, setCombinedMoods] = useState<string[]>([])
  // The RAW backend rows behind categorySearch, not the MediaItems the rest
  // of the app reads. Those carry watched/completed/disliked/inMyList flags
  // baked in at the moment they were mapped, and a search now outlives the
  // detail page opened from it — so a result marked watched on that page and
  // returned to would otherwise still show its old badge, and still slip
  // past Hide Watched, until the search was retyped. Keeping the rows and
  // re-deriving below is the same shape useMediaHubBrowseCatalog already
  // uses for the browse grid, and for the same reason.
  const [categorySearchRaw, setCategorySearchRaw] = useState<{
    kind: CategoryKind | null
    query: string
    items: CatalogItem[]
    loading: boolean
    error: boolean
    /** Set only by an answered search; absent reads as reachable. */
    providerUnreachable?: boolean
    providerReason?: ProviderShortfall
  }>({
    kind: null,
    query: '',
    items: [],
    loading: false,
    error: false
  })

  // Grouped once per history change rather than re-scanned per item — see
  // CatalogItemAdapterContext.historyById.
  const searchHistoryById = useMemo(
    () => indexHistoryById(watchedIdsResult.history),
    [watchedIdsResult.history]
  )

  // What every conversion below reads a title's state from. Built once, so
  // the four of them cannot come to disagree about a title.
  const adapterContext = useMemo(
    () => ({
      trackedIds: myList,
      watchedIds: watchedIdsResult.watchedIds,
      historyById: searchHistoryById,
      seasonEpisodesById: watchedIdsResult.seasonEpisodes,
      dislikedIds
    }),
    [
      myList,
      watchedIdsResult.watchedIds,
      searchHistoryById,
      watchedIdsResult.seasonEpisodes,
      dislikedIds
    ]
  )

  // The one sanctioned way for a page to turn backend CatalogItems into
  // MediaItems: the adapter plus THIS context's id-sets, so watched/list/
  // disliked badges on a paged grid agree with every other surface. The
  // optional completedIds are the catalog:query result's own — computed
  // in SQL against the aired-episode counts only the database holds — and
  // when present they OVERRIDE the adapter's history-derived guess, which
  // is precisely why the backend returns them.
  const adaptCatalogItems = useCallback(
    (items: CatalogItem[], completedIds?: string[]): MediaItem[] => {
      const completedSet = completedIds ? new Set(completedIds) : null
      return items.map((item) => {
        const adapted = catalogItemToMediaItem(item, adapterContext)
        return completedSet ? { ...adapted, completed: completedSet.has(item.id) } : adapted
      })
    },
    [adapterContext]
  )

  // Re-derived whenever the watch/dislike/My List state behind it moves, so
  // a standing search's badges and the Hide Watched/Completed/Disliked
  // filters always reflect what is true now rather than what was true when
  // the person pressed Enter. Every dependency is a useState value or a memo
  // of one, so this recomputes when the data actually changes and not on
  // every render — which matters, because MediaGrid resets its lazy reveal
  // batch whenever its `items` array identity changes.
  const categorySearch = useMemo<AppStateValue['categorySearch']>(
    () => ({
      kind: categorySearchRaw.kind,
      query: categorySearchRaw.query,
      results: categorySearchRaw.items.map((item) => catalogItemToMediaItem(item, adapterContext)),
      loading: categorySearchRaw.loading,
      error: categorySearchRaw.error,
      providerUnreachable: categorySearchRaw.providerUnreachable === true,
      providerReason: categorySearchRaw.providerReason
    }),
    [categorySearchRaw, adapterContext]
  )
  // Same derivation, and the same reasoning, as categorySearch just above.
  const assistantResults = useMemo(
    () => assistantFindings.results.map((item) => catalogItemToMediaItem(item, adapterContext)),
    [assistantFindings.results, adapterContext]
  )
  const assistantSimilar = useMemo(
    () => assistantFindings.similar.map((item) => catalogItemToMediaItem(item, adapterContext)),
    [assistantFindings.similar, adapterContext]
  )

  // Which assistant question is the current one. A local model can take a
  // while to answer, so an answer that lands after the person has asked
  // something else — or closed the panel — must be dropped rather than
  // shown. Same guard, same reason, as searchGeneration just below; it
  // replaces the ref that used to hold a fake think-time timer.
  const assistantGeneration = useRef(0)
  // The id main is currently generating an answer under, so it can be told
  // to stop (see abandonAssistantRequest). null whenever nothing is in
  // flight. Derived from assistantGeneration, which only ever counts up
  // within one mount of this provider — that is the whole lifetime of the
  // app, and the only thing a repeat could do is abandon a request whose
  // answer was already going to be discarded.
  const assistantRequestId = useRef<string | null>(null)
  // Guards against an in-flight search resolving after a newer one
  // started (or after clearCategorySearch) — only the most recent call's
  // result is ever applied.
  const searchGeneration = useRef(0)

  // Seed myList/continueWatching from the real backend once
  // home:personalized actually resolves — before that (bridge missing,
  // still loading, or the fetch failed) both keep whatever they already
  // had, which is the empty Set / the remembered Continue Watching row
  // they were initialized with, per "keep dashboard visible" (see
  // hooks.ts).
  useEffect(() => {
    if (!homeFeed.live) return
    // Deliberate effect-based sync, not derivable inline: myList/
    // continueWatching are locally mutable (toggleMyList/markContinueWatching
    // apply optimistic updates on top of whatever was last seeded here), so
    // they can't just be `= homeFeed.trackedIds` on every render — only
    // reseeded when a fresh backend snapshot actually arrives.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setMyList(homeFeed.trackedIds)

    setContinueWatching(homeFeed.continueWatching)
  }, [homeFeed.live, homeFeed.trackedIds, homeFeed.continueWatching])

  const refreshMediaHubSettings = useCallback(() => {
    const api = window.api?.mediaHub
    if (!api) return
    api.settings
      .get()
      .then(setMediaHubSettings)
      .catch(() => {})
  }, [])

  useEffect(() => {
    refreshMediaHubSettings()
    // A TorBox 401 anywhere in the backend clears the stored token — pull
    // a fresh settings snapshot so `torboxConnected` (what Settings and
    // the Control Centre show) flips back to false instead of staying
    // stale. Playback does not read it: stream:resolve in main refuses,
    // and only after the local-cache and LAN-cache tiers miss.
    return window.api?.mediaHub?.torbox.onUnauthorized(() => refreshMediaHubSettings())
  }, [refreshMediaHubSettings])

  // Main looks for an Ollama at its default address on its own, and that
  // look can land after this snapshot was read — so the answer to "is a
  // model connected?" changes underneath us, and every AI surface gates on
  // it. Without this the assistant would keep saying nothing is connected
  // with a model sitting ready behind it.
  useEffect(() => {
    return window.api?.mediaHub?.ollama?.onChanged(() => refreshMediaHubSettings())
  }, [refreshMediaHubSettings])

  const refreshProfiles = useCallback(() => {
    const api = window.api?.mediaHub?.profiles
    if (!api) return
    api
      .list()
      .then(({ profiles: list, activeProfileId: active }) => {
        setProfiles(list)
        setActiveProfileIdState(active)
      })
      .catch(() => {})
  }, [])

  useEffect(() => {
    refreshProfiles()
  }, [refreshProfiles])

  const refreshPartyStatus = useCallback(() => {
    const api = window.api?.mediaHub?.party
    if (!api) return
    // Keep the previous object when nothing actually changed. This refetches
    // on EVERY incoming party-state message (see the effect below for why
    // refetching beats merging), and each response is freshly deserialized
    // from IPC — so without this comparison an unchanged party still handed
    // down a new identity, re-rendering every consumer and tearing down and
    // re-establishing two IPC subscriptions each time. During an active
    // party that churn runs continuously, which is exactly when the machine
    // is already busy decoding video. The payloads are small flat objects,
    // so stringifying them is far cheaper than the render it avoids.
    api
      .status()
      .then((next) => {
        setPartyStatus((prev) => (prev && sameJson(prev, next) ? prev : next))
        // A party hosted from the player rail never went through hostParty
        // below, so its invite comes from the status: the Party panel's
        // Invite and a Rooms join request both need it, and the rail's copy
        // goes when the player closes.
        if (next.inParty && next.role === 'host' && next.inviteCode) {
          setPartyHostCode(next.inviteCode)
          setPartyWanAvailable(next.beyondLan ?? null)
          setPartyHostPort(next.port ?? null)
        } else if (!next.inParty || next.role !== 'host') {
          // Not hosting: a party left from the player rail ends without
          // leaveParty below, so its code would otherwise still be offered
          // as the Invite of whatever party this window shows next.
          setPartyHostCode(null)
          setPartyWanAvailable(null)
          setPartyHostPort(null)
        }
      })
      .catch(() => {})
  }, [])

  // Toasts and the card menu live in OverlayProvider (see
  // context/OverlayContext.tsx). These four are stable for the life of the
  // app, so re-exporting them in this context keeps every existing
  // `useAppState().pushNotification` call site working, without putting the
  // notifications array — which changes constantly — back into this
  // context’s value and re-rendering all 43 subscribers for a toast.
  // Declared here (rather than right before its first use further down) so
  // every effect in this component, including the party-status one right
  // below, can reference pushNotification — the lint rule that enforces
  // hook-result declare-before-use ordering doesn't care that a closure
  // only actually reads it later, at event time.
  const {
    pushNotification,
    dismissNotification,
    dismissNotificationsOutside,
    openContextMenu,
    closeContextMenu
  } = useOverlayActions()

  // A person's toasts go with them. Whatever changed the active profile —
  // the avatar menu, a restored backup — every toast bound to another
  // profile is dropped once this one is on screen, its Undo with it. Main
  // refuses that undo anyway; this keeps the title it names off the other
  // person's screen.
  useEffect(() => {
    dismissNotificationsOutside(activeProfileId)
  }, [activeProfileId, dismissNotificationsOutside])

  useEffect(() => {
    const api = window.api?.mediaHub?.party
    if (!api) return
    refreshPartyStatus()
    return api.onEvent((event) => {
      if (event.type === 'party-state') {
        // Was a local merge keyed off the previous state (`prev ? {...} :
        // prev`) — silently a no-op whenever `partyStatus` hadn't finished
        // its first load yet (a real window: refreshPartyStatus() below is
        // itself async, and a party-state push — e.g. the host toggling
        // "anyone can control playback" moments after someone joins — can
        // easily land before that first fetch resolves). The dropped
        // update was never retried, so allowMemberControl could stay wrong
        // client-side for the rest of the session even though the host's
        // own toggle and the main process's own party state were both
        // correct — confirmed as the real cause of a live report where a
        // member couldn't seek despite the host having enabled it.
        // Refetching the authoritative status instead of merging a partial
        // event locally is a few hundred ms slower but can't go stale this
        // way, and also picks up every other field (role, selfId, ...)
        // consistently rather than only members/allowMemberControl.
        refreshPartyStatus()
      } else if (event.type === 'chat') {
        setPartyChat((previous) => {
          // Relay rooms can echo a local host's message back after the local
          // confirmation. The message id makes that harmless instead of
          // rendering a duplicate line in the room conversation.
          if (previous.some((message) => message.id === event.chat.id)) return previous
          return [...previous, event.chat].slice(-200)
        })
      } else if (event.type === 'host-disconnected') {
        setPartyHostCode(null)
        setPartyWanAvailable(null)
        setPartyHostPort(null)
        refreshPartyStatus()
        // Found live: this silently dropped a member back to the "Host a
        // party / Join a party" form with zero indication anything had
        // happened — the analogous 'preparing-cancelled' failure below
        // already does the right thing here.
        pushNotification({ tone: 'warning', message: 'Lost connection to the watch party host.' })
      }
    })
  }, [refreshPartyStatus, pushNotification])

  // The plan toasts' Undo calls toggleMyList from inside toggleMyList, so
  // it goes through a ref, filled in once toggleMyList exists just below.
  const toggleMyListRef = useRef<(media: MediaItem, to?: boolean, fromUndo?: boolean) => void>(
    () => {}
  )
  const toggleMyList = useCallback(
    (media: MediaItem, to?: boolean, fromUndo = false) => {
      if (!toggleApplies(myListRef.current.has(media.id), to)) return
      holdInFeed(media.id)
      // This used to refuse the click outright when `media.id` was not
      // expressible to a tracking service, on the grounds that such an id
      // could only have come from mockData's demo pool (the source of the
      // m-* ghosts written into watch_history on Aug 24). The demo pool is
      // gone, so that inference no longer holds and the refusal was only
      // ever reaching real titles — a tracked show with a real IMDb id was
      // told it was a demo title. Following is a LOCAL act; whether the
      // library can also tell Simkl about it is a separate question the
      // push path answers on its own (see hasExpressibleSimklId's
      // remaining callers in tracking.ts).
      setMyList((prev) => {
        const next = new Set(prev)
        if (next.has(media.id)) next.delete(media.id)
        else next.add(media.id)
        return next
      })
      // Bug fix: this used to skip the homeFeed.refresh() every other
      // tracking mutation here (toggleDisliked, markContinueWatching,
      // refreshWatchStatus) calls after its own write. Without it, a
      // home:personalized fetch already in flight for an unrelated reason
      // (e.g. another tab's mount, a mark-watched refresh) has nothing to
      // supersede it — useMediaHubHomeFeed only cancels a stale in-flight
      // fetch when refresh() bumps its generation. That stale fetch can
      // resolve *after* this toggle's own optimistic Set update, and the
      // "reseed myList from homeFeed.trackedIds" effect above then
      // overwrites the optimistic change back to the pre-toggle value —
      // found live as "clicking Follow doesn't stick." Calling refresh()
      // here, same as the sibling mutations, ensures any such stale fetch
      // gets cancelled and a fresh one (reflecting this toggle's already-
      // completed, synchronous db write) supersedes it.
      // The Undo on the "off your plan" toast puts back the row the removal
      // took out (when it was planned, the episode count it runs from, its
      // details) rather than planning the title afresh; it reaches the
      // services as an add either way. Every other press is the toggle.
      const tracking = window.api?.mediaHub?.tracking
      const payload = mediaItemToTrackablePayload(media)
      const write =
        fromUndo && to === true ? tracking?.restorePlan(payload) : tracking?.toggle(payload)
      write
        ?.then((result) => {
          // Persisted from the toggle's own answer rather than waiting for
          // the refresh below to carry it. That refresh throws whenever
          // every catalog source is down — precisely when someone is most
          // likely to restart mid-outage and find this title offering the
          // opposite action, which reverses the write that just succeeded.
          if (typeof result?.tracked === 'boolean') rememberTrackedId(media.id, result.tracked)
          // Untracking is also what drops a title out of Continue Watching
          // (see removeContinueWatching, which has no other channel to
          // call). So unfollowing something in progress has to clear it
          // from that row too — the same write, reached from a different
          // control. Left behind, it came back on the next launch and its
          // Remove button toggled tracking the other way, re-adding what
          // was just untracked.
          if (result?.tracked === false) {
            setContinueWatching((prev) => prev.filter((c) => c.media.id !== media.id))
            forgetContinueWatching(media.id)
          }
          homeFeed.refresh()
          // A plan is one click from a card's menu, and on a recommendation
          // row it is also what takes the card out of the row; Remove from
          // plan is one click too. Each toast's Undo is the one-click way
          // back, and an Undo raises no toast of its own. See statusToasts.ts.
          const toast = toastAfterPlanToggle(result?.tracked, fromUndo)
          if (toast === 'planned') {
            pushNotification(
              plannedToast(media, activeProfileId, () =>
                toggleMyListRef.current(media, false, true)
              )
            )
          } else if (toast === 'unplanned') {
            pushNotification(
              unplannedToast(media, activeProfileId, () =>
                toggleMyListRef.current(media, true, true)
              )
            )
          }
        })
        .catch(() => {
          // Best-effort — the optimistic local toggle above already reflects
          // the user's intent; a failed write just means it won't survive a
          // refresh, not a broken UI in the moment.
        })
    },
    [homeFeed, pushNotification, activeProfileId, holdInFeed]
  )
  useEffect(() => {
    toggleMyListRef.current = toggleMyList
  }, [toggleMyList])

  const toggleDisliked = useCallback(
    (media: MediaItem, to?: boolean) => {
      const api = window.api?.mediaHub
      // The write goes out once the optimistic set is decided, then the hook
      // is re-read so its own copy — the one that reseeds this state on the
      // next library re-key — matches what was actually stored. Without that
      // read the two copies drifted until a profile switch or restore.
      const settle = (write: Promise<unknown> | undefined): void => {
        void write?.then(() => dislikedIdsResult.refresh()).catch(() => {})
      }
      holdInFeed(media.id)
      setDislikedIds((prev) => {
        if (!toggleApplies(prev.has(media.id), to)) return prev
        const next = new Set(prev)
        if (next.has(media.id)) {
          next.delete(media.id)
          settle(api?.disliked.remove(media.id))
        } else {
          next.add(media.id)
          const payload = mediaItemToTrackablePayload(media)
          settle(api?.disliked.add(payload))
        }
        return next
      })
      // Recommendations exclude disliked ids server-side (see tracking.ts's
      // home:personalized) — refresh so a newly-disliked item actually drops
      // out of the rail instead of lingering until some unrelated refetch.
      homeFeed.refresh()
    },
    [homeFeed, dislikedIdsResult, holdInFeed]
  )

  const markContinueWatching = useCallback(
    (id: string, watched: boolean, media?: MediaItem) => {
      const entry = continueWatching.find((c) => c.media.id === id)
      setContinueWatching((prev) =>
        prev.map((c) =>
          c.media.id === id
            ? {
                ...c,
                media: {
                  ...c.media,
                  watched,
                  completed: watched,
                  progressPercentage: watched ? 100 : c.media.progressPercentage
                }
              }
            : c
        )
      )
      const api = window.api?.mediaHub
      // `entry` only exists for a title currently "in progress" — the
      // Continue Watching row DROPS a title the moment it's fully
      // watched, so the single most common reason to call this
      // (un-marking something you didn't actually finish, exactly the
      // reported case) is also the one where `entry` is guaranteed
      // absent. Before this, that meant the whole call silently no-op'd
      // below — the optimistic update above updated nothing real (no
      // matching row to map over) and the IPC call never fired, so
      // nothing anywhere ever actually changed. `media`, passed by every
      // caller that already has the full item in hand (ContextMenu.tsx),
      // covers exactly that gap.
      const source = media ?? entry?.media
      if (!api || !source) return
      // A series/anime title has no single valid watched/unwatched key
      // without a real episode to attach it to — see ContextMenu.tsx's own
      // guard on this, which is the normal caller and where the person
      // actually gets told why (this function runs well before
      // pushNotification is in scope in this component — see its own
      // comment further down — so this backstop stays silent, same as the
      // `!api || !source` guard right above it). Without this, a future
      // caller missing that same check would write a bogus `id:movie:movie`
      // history row (and an equally bogus Simkl entry) instead of tracking
      // anything real. Movies are unaffected — season/episode were never
      // meaningful for them.
      if (
        source.mediaType !== 'movie' &&
        (source.seasonNumber == null || source.episodeNumber == null)
      ) {
        return
      }
      const item = mediaItemToTrackablePayload(source)
      const playback = { season: source.seasonNumber, episode: source.episodeNumber }
      const call = watched ? api.tracking.markWatched : api.tracking.unmarkWatched
      call({ item, playback })
        .then(() => {
          homeFeed.refresh()
          // Watching/unwatching here changes what tracking:list's history
          // reports for this id too — refresh so the plain catalog grids'
          // own watched/completed badges (see watchedIdsResult, threaded
          // into browseCatalog above) don't go stale until some unrelated
          // catalog refetch happens to pick it up.
          watchedIdsResult.refresh()
          // And the version the detail page and My Stuff key their own
          // history reads on — the one thing refreshWatchStatus does that
          // the two refreshes above do not. Left out, a mark made from a
          // card's context menu never reached the open detail page.
          setWatchStatusVersion((v) => v + 1)
        })
        .catch(() => {})
    },
    [continueWatching, homeFeed, watchedIdsResult]
  )

  const removeContinueWatching = useCallback(
    (id: string) => {
      const entry = continueWatching.find((c) => c.media.id === id)
      setContinueWatching((prev) => prev.filter((c) => c.media.id !== id))
      const api = window.api?.mediaHub
      if (!api || !entry) return
      // A film is in the row because of its resume bookmark, not the list:
      // Remove clears the bookmark (a position under 20 seconds is stored as
      // none) and leaves a planned film planned.
      if (entry.media.mediaType === 'movie') {
        api.tracking
          .savePosition({ id, positionSeconds: 0 })
          .then(() => {
            forgetContinueWatching(id)
            homeFeed.refresh()
          })
          .catch(() => {})
        return
      }
      // A show leaves the row until an episode of it is watched after now.
      // Its list and history are left alone: the row holds started shows
      // that are on no list too, so untracking (what Remove used to do)
      // would not keep those out, and took a planned show off the plan.
      api.tracking
        .dismissContinue({ id })
        .then(() => {
          forgetContinueWatching(id)
          homeFeed.refresh()
        })
        .catch(() => {})
    },
    [continueWatching, homeFeed]
  )

  // Drop: started, and not going to be finished. Marked Not interested, which
  // keeps it out of Continue Watching for good (not only until the next
  // episode, as Remove does) and out of recommendations; undone from the
  // toast or from My Stuff > Not for me.
  const dropContinueWatching = useCallback(
    (media: MediaItem) => {
      setContinueWatching((prev) => prev.filter((c) => c.media.id !== media.id))
      forgetContinueWatching(media.id)
      toggleDisliked(media, true)
      pushNotification({
        tone: 'info',
        message: `Dropped "${media.title}". It won't come back to Continue Watching or your recommendations.`,
        profileId: activeProfileId,
        durationMs: QUICK_UNDO_MS,
        action: { label: 'Undo', run: () => toggleDisliked(media, false) }
      })
    },
    [toggleDisliked, pushNotification, activeProfileId]
  )

  // A refused download is never routine — it's either something hostile
  // reaching for the disk or a bug in this app, and both are worth saying
  // out loud rather than only writing to a log nobody reads. Warning tone
  // rather than error: nothing is broken, the guard did its job.
  useEffect(() => {
    return window.api?.mediaHub?.downloads?.onBlocked((item) => {
      pushNotification({
        tone: 'warning',
        message: `Blocked a download: "${item.filename}" from ${item.host}. ${item.reason}`
      })
    })
  }, [pushNotification])

  // The control centre, and opening it at a section and heading. Declared
  // ahead of the toasts below, whose Set up actions open it.
  const [controlCentreOpen, setControlCentreOpen] = useState(false)
  const [controlCentreSection, setControlCentreSection] = useState<ControlCentreSectionId>(
    DEFAULT_CONTROL_CENTRE_SECTION
  )
  const [controlCentreAnchor, setControlCentreAnchor] = useState<string | null>(null)
  // The party panel and the assistant panel paint above the cube, so a Set
  // up button inside either would open the centre underneath it. Both close
  // first. closeAssistant is declared further down, hence the ref.
  const closeAssistantRef = useRef<() => void>(() => {})
  const openControlCentre = useCallback((section: ControlCentreSectionId, anchor?: string) => {
    closeAssistantRef.current()
    setPartyPanelOpen(false)
    setControlCentreSection(section)
    setControlCentreAnchor(anchor ?? null)
    setControlCentreOpen(true)
  }, [])
  const clearControlCentreAnchor = useCallback(() => setControlCentreAnchor(null), [])

  // The cache server, found or followed by the main process on its own (see
  // lanCache.ts's runLanCacheAutoConnect), and, on the administrator's
  // device, another device asking to join. The request waits on the server
  // whatever happens to this toast: dismissing it leaves the answer to the
  // Caching section of the control centre.
  useEffect(() => {
    const lanCache = window.api?.mediaHub?.lanCache
    return lanCache?.onEvent((event) => {
      if (event.kind === 'join-request') {
        const answer = (action: 'approve' | 'deny'): void => {
          void lanCache
            .deviceAction({ id: event.id, action })
            .then((result) => {
              pushNotification(
                result.ok
                  ? {
                      tone: 'success',
                      message:
                        action === 'approve'
                          ? `${event.deviceName} can now use ${event.serverName}. It downloads with its own TorBox key, never yours.`
                          : `${event.deviceName} was turned away.`
                    }
                  : {
                      tone: 'error',
                      message: result.message || 'The cache server did not take that answer.'
                    }
              )
            })
            .catch(() => {})
        }
        pushNotification({
          tone: 'info',
          message: event.verification
            ? `${event.deviceName} on your network wants to use ${event.serverName}. Allow it only if that device shows the code ${event.verification.slice(0, 3)} ${event.verification.slice(3)}.`
            : `${event.deviceName} on your network wants to use ${event.serverName}. Allow it?`,
          action: { label: 'Allow', run: () => answer('approve') },
          secondaryAction: { label: 'Deny', run: () => answer('deny') }
        })
        return
      }
      if (event.kind === 'key-required') {
        pushNotification({
          tone: 'info',
          message:
            'The LAN cache needs your TorBox key before it can fetch for you. Set up TorBox, or wait for the cache to have it.',
          action: {
            label: 'Set up TorBox',
            run: () => openControlCentre('media-services', 'settings-torbox')
          }
        })
        return
      }
      // Each person's requests are fetched with their own key, so a join
      // says where this device's key now is.
      const keyNote =
        (event.kind === 'joined' || event.kind === 'approved') && event.keySaved
          ? ' Your TorBox key is saved on the cache and used only for your own requests.'
          : ''
      const message =
        event.kind === 'asked'
          ? `Found ${event.serverName} on your network and asked to use it. Its administrator has to allow this device.`
          : event.kind === 'joined'
            ? `Found ${event.serverName} on your network and joined it.${keyNote}`
            : event.kind === 'approved'
              ? `${event.serverName} let this device in.${keyNote}`
              : `${event.serverName} moved to ${event.url}. Following it there.`
      pushNotification({ tone: event.kind === 'asked' ? 'info' : 'success', message })
    })
  }, [pushNotification, openControlCentre])

  // Simkl's daily allowance ran out (main stops sending until the reset and
  // keeps what was changed meanwhile). Said once when it happens; the Simkl
  // card in Settings carries it for as long as it lasts.
  useEffect(() => {
    const mediaHub = window.api?.mediaHub
    return mediaHub?.simkl.onLimitChanged((event) => {
      if (!event.limitedUntil) return
      pushNotification({
        tone: 'warning',
        message: simklLimitMessage(event.limitedUntil),
        action: {
          label: 'See usage',
          run: () => void mediaHub.openExternal(SIMKL_CONNECTED_APPS_URL)
        }
      })
    })
  }, [pushNotification])

  // Watch-status reconciliation — see tracking.ts's own header comment on
  // why this only ever runs occasionally and never on the critical path
  // of opening the app: fired once, a few seconds after mount, so it
  // never competes with the app actually becoming usable, and the main
  // process itself enforces a cooldown between real attempts (see
  // RECONCILE_COOLDOWN_MS) regardless of how often this effect happens to
  // run — repeatedly closing and reopening the app can't turn into
  // repeated Simkl requests.
  const [syncDiscrepancies, setSyncDiscrepancies] = useState<WatchStatusDiscrepancy[]>([])
  const [syncShows, setSyncShows] = useState<ShowSyncRow[]>([])
  const [syncReviewOpen, setSyncReviewOpen] = useState(false)

  // Discarded when the library underneath them changes — a profile switch, or
  // a restore. A discrepancy is a claim about ONE profile's history against
  // Simkl's, and resolving a stale one would either rewrite the newly active
  // profile's history or push the previous profile's decision to the account.
  // Reset during render rather than from an effect, which would cascade a
  // render and leave one frame in which the panel could still be acted on.
  const [discrepanciesFor, setDiscrepanciesFor] = useState(libraryKey)
  if (discrepanciesFor !== libraryKey) {
    setDiscrepanciesFor(libraryKey)
    setSyncDiscrepancies([])
    setSyncShows([])
    setSyncReviewOpen(false)
  }
  // The library a bulk choice (decideAllSync) checks before each row: a
  // switch part way stops it, so the previous profile's rows are never
  // decided against the new one's history.
  const libraryKeyRef = useRef(libraryKey)
  useEffect(() => {
    libraryKeyRef.current = libraryKey
  }, [libraryKey])

  // The launch check below runs once, 8 s in; by then the profile has loaded,
  // and the record of which rows were already announced is that profile's.
  const launchProfileRef = useRef(activeProfileId)
  useEffect(() => {
    launchProfileRef.current = activeProfileId
  }, [activeProfileId])

  useEffect(() => {
    const api = window.api?.mediaHub?.tracking
    if (!api) return
    const timer = setTimeout(() => {
      api
        .reconcileCheck()
        .then((result) => {
          const listed = result.shows ?? []
          setSyncShows(listed)
          // Only rows a pass added to since the last toast are named; the
          // rest are still in the panel, behind the bell (statusToasts.ts).
          const profileId = launchProfileRef.current
          const shows = showsToAnnounce(listed, readShowsAnnouncedAt(profileId))
          if (!result.discrepancies.length && !shows.length) return
          setSyncDiscrepancies(result.discrepancies)
          if (shows.length) {
            rememberShowsAnnounced(profileId, Math.max(...shows.map((row) => row.at)))
          }
          const said: string[] = []
          if (result.discrepancies.length) {
            said.push(
              result.discrepancies.length === 1
                ? `"${result.discrepancies[0].title}" is out of sync with Simkl.`
                : `${result.discrepancies.length} titles are out of sync with Simkl.`
            )
          }
          if (shows.length) {
            said.push(
              shows.length === 1
                ? `Episodes of "${shows[0].title}" were synced with your tracking services.`
                : `Episodes of ${shows.length} shows were synced with your tracking services.`
            )
          }
          pushNotification({
            tone: 'info',
            message: said.join(' '),
            action: { label: 'Review', run: () => setSyncReviewOpen(true) }
          })
        })
        .catch(() => {})
    }, 8000)
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- deliberately once per app session, not re-armed by pushNotification identity
  }, [])

  // The app key could not be unsealed at startup and was replaced (see
  // secretStorage.ts), so every saved sign-in now reads as empty. Main
  // answers true only once, so this is said once and not at every launch;
  // no cancel on cleanup, since the answer is used up as it is given. The
  // action keeps the toast up until it is dealt with.
  useEffect(() => {
    window.api?.mediaHub?.settings
      .takeSecretsResetNotice()
      .then((reset) => {
        if (!reset) return
        pushNotification({
          tone: 'warning',
          message:
            'Saved sign-ins could not be unlocked. Reconnect your services under Control centre → Accounts.',
          action: { label: 'Open Accounts', run: () => openControlCentre('accounts') }
        })
      })
      .catch(() => {})
  }, [pushNotification, openControlCentre])

  const resolveSyncDiscrepancy = useCallback(
    (discrepancy: WatchStatusDiscrepancy, resolution: ReconcileResolution) => {
      // Optimistic — the list is meant to shrink as each item is handled,
      // and there is no useful "undo" state to roll back to. A "keep
      // local" pick is now recorded in main before this call returns and
      // pushed out to the tracking services as a batch a few seconds
      // later (see tracking.ts's pending queue), so the row leaving here
      // means the decision is kept, not that the push already succeeded —
      // the push's real outcome arrives on the onReconcileSync effect
      // below.
      setSyncDiscrepancies((prev) => prev.filter((d) => d.id !== discrepancy.id))
      window.api?.mediaHub?.tracking
        .reconcileResolve({ discrepancy, resolution })
        .then((result) => {
          // A "keep local" pick that main couldn't record is the one case
          // where the optimism above is wrong: nothing is queued, nothing
          // will retry, and staying quiet would put us right back to a
          // choice silently going nowhere. Put the row back and say so.
          if (resolution === 'use-local' && !result?.queued) {
            setSyncDiscrepancies((prev) =>
              prev.some((d) => d.id === discrepancy.id) ? prev : [...prev, discrepancy]
            )
            // Main refuses a keep-local pick outright when there is no Simkl
            // token to deliver it with (tracking.ts), and "try again" could
            // never succeed then. Asked rather than inferred from the answer,
            // which is the same for an id Simkl cannot be told about. Token
            // presence, not simkl.status(): that answers "not connected" for
            // an offline Simkl too, and offline is not "not set up".
            void (async () => {
              const accounts = await window.api?.mediaHub?.tracking.accounts().catch(() => null)
              if (accounts && !accounts.simkl) {
                pushNotification({
                  tone: 'error',
                  message: `Keeping your choice for "${discrepancy.title}" requires Simkl to be set up. Nothing was changed.`,
                  action: {
                    label: 'Set up Simkl',
                    run: () => openControlCentre('accounts', 'settings-simkl')
                  }
                })
                return
              }
              pushNotification({
                tone: 'error',
                // With a token, main queues the pick without asking Simkl
                // (the queue retries delivery itself), so a refusal here is
                // a title Simkl cannot be told about or a failed disk write,
                // never Simkl being offline.
                message: `Could not keep your choice for "${discrepancy.title}". Nothing was changed — try again.`
              })
            })()
            return
          }
          watchedIdsResult.refresh()
          homeFeed.refresh()
        })
        .catch(() => {})
    },
    [watchedIdsResult, homeFeed, pushNotification, openControlCentre]
  )

  // Rows a pass adds after the launch check (the catch-up on focus, the
  // half-hourly job, or the launch check's own comparison, which it does
  // not wait for) are pushed from main, so the top bar's button counts
  // them even when launch found nothing.
  useEffect(() => {
    const api = window.api?.mediaHub?.tracking
    if (!api?.onEpisodeReview) return
    return api.onEpisodeReview((event) => setSyncShows(event.shows))
  }, [])

  // And read again whenever the panel opens.
  useEffect(() => {
    if (!syncReviewOpen) return
    const api = window.api?.mediaHub?.tracking
    if (!api?.episodeReview) return
    let current = true
    api
      .episodeReview()
      .then((result) => {
        if (current) setSyncShows(result.shows)
      })
      .catch(() => {})
    return () => {
      current = false
    }
  }, [syncReviewOpen])

  const decideSyncShow = useCallback(
    (row: ShowSyncRow, action: ShowSyncAction, service?: EpisodeSyncService) => {
      const api = window.api?.mediaHub?.tracking
      if (!api?.episodeDecide) return
      // Optimistic, like the film rows: the row leaves now. The choice is
      // recorded in main before the call returns; one that could not be is
      // put back below and said out loud.
      setSyncShows((prev) => prev.filter((r) => r.id !== row.id))
      const putBack = (error?: string): void => {
        setSyncShows((prev) => (prev.some((r) => r.id === row.id) ? prev : [...prev, row]))
        pushNotification({
          tone: 'error',
          message: `Could not keep your choice for "${row.title}". ${error ?? 'Nothing was changed.'}`
        })
      }
      api
        .episodeDecide({ id: row.id, action, ...(service ? { service } : {}) })
        .then((result) => {
          if (!result.ok) {
            putBack(result.error)
            return
          }
          for (const { service: blocked, seasons } of result.cannotSend) {
            const name = blocked === 'simkl' ? 'Simkl' : 'Trakt'
            pushNotification({
              tone: 'info',
              message: `"${row.title}": ${seasons.length === 1 ? `season ${seasons[0]}` : `seasons ${seasons.join(', ')}`} cannot be sent to ${name}, so it was left as it is there.`
            })
          }
          // What is left of the row (another service's part) comes back.
          void api
            .episodeReview()
            .then((next) => setSyncShows(next.shows))
            .catch(() => {})
          if (result.removedHere) {
            watchedIdsResult.refresh()
            homeFeed.refresh()
          }
        })
        // A call that failed outright (a database error part way) is said,
        // and the section is read again for where it now stands; the row
        // comes back if even that cannot be read.
        .catch(() => {
          pushNotification({
            tone: 'error',
            message: `Something went wrong with your choice for "${row.title}".`
          })
          api
            .episodeReview()
            .then((next) => setSyncShows(next.shows))
            .catch(() =>
              setSyncShows((prev) => (prev.some((r) => r.id === row.id) ? prev : [...prev, row]))
            )
        })
    },
    [watchedIdsResult, homeFeed, pushNotification]
  )

  const decideAllSync = useCallback(
    async (side: 'local' | EpisodeSyncService): Promise<void> => {
      const api = window.api?.mediaHub?.tracking
      if (!api) return
      const name = side === 'local' ? 'Here' : side === 'simkl' ? 'Simkl' : 'Trakt'
      // What this side's Use would do on each row, the same choices the
      // per-row buttons make; a row this side has no part in is left.
      const shows = syncShows.filter((row) => side === 'local' || row.services[side])
      const films =
        side === 'local'
          ? syncDiscrepancies.filter((d) => d.pushable !== false)
          : side === 'simkl'
            ? syncDiscrepancies
            : []
      if (shows.length === 0 && films.length === 0) return
      const showIds = new Set(shows.map((r) => r.id))
      const filmIds = new Set(films.map((d) => d.id))
      setSyncShows((prev) => prev.filter((r) => !showIds.has(r.id)))
      setSyncDiscrepancies((prev) => prev.filter((d) => !filmIds.has(d.id)))

      // One at a time: each decision writes the same tables in main, and a
      // list of a hundred shows should not be a hundred racing writes.
      const failedShows: ShowSyncRow[] = []
      const failedFilms: WatchStatusDiscrepancy[] = []
      const cannotSend = new Map<EpisodeSyncService, number>()
      let removedHere = false
      // Checked before every call and before anything is put back: after a
      // profile switch the rest is dropped, not sent to the new profile.
      const startedFor = libraryKey
      const switched = (): boolean => libraryKeyRef.current !== startedFor
      for (const row of shows) {
        if (switched()) return
        try {
          const result = await api.episodeDecide(
            side === 'local'
              ? { id: row.id, action: 'undo' }
              : { id: row.id, action: 'here-match-service', service: side }
          )
          if (!result.ok) {
            failedShows.push(row)
            continue
          }
          for (const blocked of result.cannotSend) {
            cannotSend.set(blocked.service, (cannotSend.get(blocked.service) ?? 0) + 1)
          }
          if (result.removedHere) removedHere = true
        } catch {
          failedShows.push(row)
        }
      }
      for (const d of films) {
        if (switched()) return
        try {
          const result = await api.reconcileResolve({
            discrepancy: d,
            resolution: side === 'local' ? 'use-local' : 'use-remote'
          })
          if (side === 'local' && !result?.queued) failedFilms.push(d)
        } catch {
          failedFilms.push(d)
        }
      }

      if (switched()) return
      // Read the shows section again: a row with another service's part
      // comes back with only that part, and a failed one where it stands.
      await api
        .episodeReview()
        .then((next) => setSyncShows(next.shows))
        .catch(() =>
          setSyncShows((prev) => [
            ...prev,
            ...failedShows.filter((r) => !prev.some((p) => p.id === r.id))
          ])
        )
      if (switched()) return
      if (failedFilms.length > 0) {
        setSyncDiscrepancies((prev) => [
          ...prev,
          ...failedFilms.filter((d) => !prev.some((p) => p.id === d.id))
        ])
      }
      if (removedHere || films.length > 0) {
        watchedIdsResult.refresh()
        homeFeed.refresh()
      }

      const failed = failedShows.length + failedFilms.length
      const done = shows.length + films.length - failed
      pushNotification({
        tone: failed > 0 ? 'error' : 'info',
        message:
          failed > 0
            ? `Used ${name} for ${done} of ${done + failed}; ${failed} could not be changed and stay in the list.`
            : `Used ${name} for ${done} ${done === 1 ? 'title' : 'titles'}.`
      })
      for (const [service, count] of cannotSend) {
        pushNotification({
          tone: 'info',
          message: `${count} ${count === 1 ? 'show has' : 'shows have'} seasons that cannot be sent to ${service === 'simkl' ? 'Simkl' : 'Trakt'}, so those were left as they are there.`
        })
      }
    },
    [syncShows, syncDiscrepancies, libraryKey, watchedIdsResult, homeFeed, pushNotification]
  )

  // The other half of that: a queued batch going out (or not) is the only
  // moment anyone can find out whether their decision actually reached
  // the services. Silence here is what let the same titles come back on
  // every launch, so each outcome gets said out loud — including the
  // "still retrying" case, which is genuinely fine but shouldn't look
  // like success.
  useEffect(() => {
    const api = window.api?.mediaHub?.tracking
    if (!api?.onReconcileSync) return
    return api.onReconcileSync((report) => {
      const list = (titles: string[]): string =>
        titles.length === 1 ? `"${titles[0]}"` : `${titles.length} titles`
      // Not an else-if chain: one batch can carry both, and hearing only
      // about the titles that were given up on leaves the others looking
      // like they went through.
      if (report.abandoned.length) {
        pushNotification({
          tone: 'error',
          message: `Could not sync ${list(report.abandoned)} to your tracking services after several tries — no longer flagging ${report.abandoned.length === 1 ? 'it' : 'them'}.${report.error ? ` ${report.error}` : ''}`
        })
      }
      if (report.retrying.length) {
        pushNotification({
          tone: 'warning',
          message: `${list(report.retrying)} could not be synced yet — this will be retried.${report.error ? ` ${report.error}` : ''}`
        })
      }
      if (report.pushed.length) {
        pushNotification({
          tone: 'success',
          message: `Synced ${list(report.pushed)} to your tracking services.`
        })
      }
    })
  }, [pushNotification])

  const cancelProfilePinPrompt = useCallback(() => setProfilePinPrompt(null), [])

  const switchProfile = useCallback(
    (id: string, pin?: string) => {
      const target = profiles.find((p) => p.id === id)
      if (!target) return
      const api = window.api?.mediaHub?.profiles
      if (!api) {
        // No bridge (e.g. rendered outside Electron) — nothing to persist,
        // just reflect the choice locally like every other mock fallback.
        setActiveProfileIdState(id)
        setProfilePinPrompt(null)
        return
      }
      if (target.hasPin && pin === undefined) {
        setProfilePinPrompt(target)
        return
      }
      api
        .setActive(id, pin)
        .then(({ activeProfileId: active }) => {
          // The startup snapshot is one file for the whole app, written by
          // whichever profile was active. Left in place across a switch it
          // seeds the NEXT launch — and the fallbacks already resolved from
          // it seed this session's loading states — with the previous
          // person's rows under this person's name. Cleared before the
          // library is re-keyed, so nothing remembered outlives its owner;
          // this profile's own live data rewrites it within the session.
          clearStartupSnapshot()
          forgetStartupFallbacks()
          setActiveProfileIdState(active)
          setProfilePinPrompt(null)
        })
        .catch((error: unknown) => {
          pushNotification({
            tone: 'error',
            message: error instanceof Error ? error.message : 'Could not switch profile.'
          })
        })
    },
    [profiles, pushNotification]
  )

  const createProfile = useCallback(
    async (payload: { name: string; isKid?: boolean; pin?: string }) => {
      const api = window.api?.mediaHub?.profiles
      if (!api) throw new Error("Profiles aren't available outside the desktop app.")
      await api.create(payload)
      refreshProfiles()
    },
    [refreshProfiles]
  )

  const updateProfile = useCallback(
    async (payload: {
      id: string
      name?: string
      isKid?: boolean
      pin?: string | null
      currentPin?: string
    }) => {
      const api = window.api?.mediaHub?.profiles
      if (!api) throw new Error("Profiles aren't available outside the desktop app.")
      await api.update(payload)
      refreshProfiles()
    },
    [refreshProfiles]
  )

  const deleteProfile = useCallback(
    async (id: string, currentPin?: string) => {
      const api = window.api?.mediaHub?.profiles
      if (!api) throw new Error("Profiles aren't available outside the desktop app.")
      await api.remove(id, currentPin)
      refreshProfiles()
    },
    [refreshProfiles]
  )

  const hostParty = useCallback(
    async (name: string) => {
      const api = window.api?.mediaHub?.party
      if (!api) throw new Error("Watch Party isn't available outside the desktop app.")
      // No transport choice: hosting opens the direct listener and, when
      // R3-Party-Sync is configured, the relay too — one code, every door.
      const result = await api.host(name)
      setPartyHostCode(result.code)
      // "Reachable beyond the LAN", not literally "WAN port mapped": the
      // relay attaching makes the hybrid invite work across the internet
      // even when UPnP failed, and the reachability banner must not tell a
      // host to configure the relay they are already attached to.
      setPartyWanAvailable((result.wanAvailable ?? false) || (result.relayAttached ?? false))
      setPartyHostPort(result.port ?? null)
      setPartyChat([])
      setPartyPanelOpen(true)
      refreshPartyStatus()
      return result
    },
    [refreshPartyStatus]
  )

  const joinParty = useCallback(
    async (code: string, name: string) => {
      const api = window.api?.mediaHub?.party
      if (!api) throw new Error("Watch Party isn't available outside the desktop app.")
      await api.join(code, name)
      setPartyHostCode(null)
      setPartyWanAvailable(null)
      setPartyHostPort(null)
      setPartyChat([])
      setPartyPanelOpen(true)
      refreshPartyStatus()
    },
    [refreshPartyStatus]
  )

  const leaveParty = useCallback(async () => {
    const api = window.api?.mediaHub?.party
    if (!api) throw new Error("Watch Party isn't available outside the desktop app.")
    await api.leave()
    setPartyHostCode(null)
    setPartyWanAvailable(null)
    setPartyHostPort(null)
    setPartyChat([])
    setPartyPanelOpen(false)
    setPartyStatus(null)
    setPartyChat([])
  }, [])

  const sendPartyChat = useCallback(async (text: string) => {
    const api = window.api?.mediaHub?.party
    if (!api) throw new Error("Watch Party isn't available outside the desktop app.")
    const trimmed = text.trim()
    if (!trimmed) return
    await api.chat({ id: crypto.randomUUID(), text: trimmed, sentAt: Date.now() })
  }, [])

  // Stops main generating an answer nobody is waiting for any more. The
  // generation counter alone only discards the answer when it eventually
  // arrives; the model keeps running for up to two minutes on the person's
  // own hardware, and a replacement question ends up queued behind work
  // that was explicitly dismissed. See ollamaService.ts's inFlightAsks.
  const abandonAssistantRequest = useCallback(() => {
    const pending = assistantRequestId.current
    if (!pending) return
    assistantRequestId.current = null
    window.api?.mediaHub?.ollama?.cancel(pending).catch(() => {})
  }, [])

  const closeAssistant = useCallback(() => {
    // Abandons any answer still being generated, or a closed panel reopens
    // itself with the answer to a question nobody is waiting for any more.
    assistantGeneration.current += 1
    abandonAssistantRequest()
    setAssistantState('idle')
    setAssistantResponse(null)
    setAssistantNeedsModel(false)
    setAssistantFindings({ results: [], similar: [], similarSource: null, searching: false })
  }, [abandonAssistantRequest])
  useEffect(() => {
    closeAssistantRef.current = closeAssistant
  }, [closeAssistant])

  // Centralized here (every "open a title" call site — card, hero,
  // continue-watching row, context menu — already just calls
  // openDetail(media) with no extra args) rather than threading capture
  // logic through each of them individually: this one place can read
  // "where are we right now" (location, active category search/mood) and
  // "what's on screen right now" (focused card, rail scroll positions,
  // via captureBrowsingOrigin's own DOM inspection) without every caller
  // needing to know or supply any of it.
  //
  // `originLabelOverride` is the one exception: when a detail page opens
  // ANOTHER title (the Similar Content panel), the current location is
  // itself a detail route (/movies/abc123), which deriveBrowsingLabel
  // can't turn into a meaningful label on its own (a URL has the id, not
  // the title) — the caller supplies just this title (e.g. "Attack on
  // Titan") in that one case, same as the plain kind/genre/sort labels
  // deriveBrowsingLabel itself returns — ContextBackButton is what prepends
  // "Back to " for every label, override or not, so this must NOT include
  // that prefix itself (it doubled up as "Back to Back to X" before this
  // comment was written). Every other call site omits it and gets the
  // auto-derived label, same as before.
  //
  // Both read where we are through a ref rather than closing over it, so
  // they keep one identity for the whole session. react-router hands out a
  // new `navigate` and `location` on every route change, and these two sit
  // in the context value: closing over them re-rendered every useAppState
  // consumer on every navigation, for a function nobody calls until a
  // click. Updated in a layout effect, which runs before any click on the
  // new page can reach these.
  const navigationRef = useRef({ location, navigate, categorySearch, activeMood })
  useLayoutEffect(() => {
    navigationRef.current = { location, navigate, categorySearch, activeMood }
  })

  const openPerson = useCallback((name: string) => {
    const trimmed = String(name || '').trim()
    if (trimmed) navigationRef.current.navigate(`/people/${encodeURIComponent(trimmed)}`)
  }, [])

  const openDetail = useCallback(
    (media: TitleRef, originLabelOverride?: string, season?: number) => {
      const { location, navigate, categorySearch, activeMood } = navigationRef.current
      const route = `${location.pathname}${location.search}`
      const label =
        originLabelOverride ??
        deriveBrowsingLabel({
          pathname: location.pathname,
          searchParams: new URLSearchParams(location.search),
          categorySearch,
          activeMood
        })
      const captured = captureBrowsingOrigin(route, label)
      setBrowsingTrail((trail) =>
        // Opening a title from ANOTHER title extends the chain already in
        // progress; opening one from a grid, Home or search starts a fresh
        // chain, which is also what keeps the trail from accumulating
        // stale entries across a session when someone leaves a detail page
        // by the nav rail instead of the back button.
        (isDetailRoute(location.pathname) ? [...trail, captured] : [captured]).slice(-MAX_TRAIL)
      )
      // A new drill-down invalidates any restore the last Back left pending.
      setPendingRestore(null)
      closeContextMenu()
      // The same navigation state a later-season anime link leaves behind,
      // which the detail page already reads (MediaDetailPage's openedSeason).
      navigate(mediaKindToDetailPath(media), season != null ? { state: { season } } : undefined)
    },
    [closeContextMenu]
  )

  /**
   * Takes one step back out: pops the trail and returns the entry that was
   * on top, having also parked it as `pendingRestore` for the page about to
   * mount. Null when the trail is empty — the caller (a detail page opened
   * by deep link, or one whose chain has been fully unwound) falls back to
   * its own category route.
   *
   * The pop and the navigate are deliberately one action. Leaving the entry
   * on the trail until the destination "used" it worked for a browse page,
   * which remounts and consumes it, but not for a destination that is
   * itself a detail page: /movies/:id does not remount when only the id
   * changes, so nothing ever consumed it and Back stayed pointed at the
   * page it had just returned to.
   */
  const popBrowsingOrigin = useCallback((): BrowsingOrigin | null => {
    if (!browsingOrigin) return null
    setBrowsingTrail((trail) => trail.slice(0, -1))
    setPendingRestore(browsingOrigin)
    return browsingOrigin
  }, [browsingOrigin])

  const clearPendingRestore = useCallback(() => setPendingRestore(null), [])

  // No playback gate here (spec decision: keep the dashboard visible
  // without a TorBox connection). The renderer cannot see what is on this
  // disk or on the paired cache server, so it never refuses for want of a
  // source: stream:resolve in main does, and only after the local-cache
  // and LAN-cache tiers have both missed. Its sentence reaches the person
  // through the catch below.
  //
  // Does the actual stream:resolve ("searching") + stream:play
  // ("buffering") round trip itself now, rather than handing an
  // unresolved title straight to the player and letting IT show a
  // full-screen "resolving"/"no source" state — see resolvingMedia's own
  // doc comment on the AppStateValue interface for why. playbackMedia
  // (and therefore the overlay) is only ever set once there's a real,
  // playable PlaybackResult in hand; a no-source or error outcome just
  // pushes a notification and leaves the person exactly where they were.
  const cancelPlaybackPreparation = useCallback(() => {
    const pending = playbackPreparationRef.current
    if (!pending) return
    pending.controller.abort()
    playbackPreparationRef.current = null
    setResolvingMedia(null)
    // A play:stream IPC request may have reached the main process already.
    // Stop is idempotent and prevents a late result leaving an orphan
    // stream-cache session and mpv load behind after the UI has cancelled
    // it.
    window.api?.mediaHub?.playback.stop().catch(() => {})
    // The stop above ends whatever is in the player, including a title the
    // cancelled one was started over (held off screen since — see
    // runPlayback's takeover), so nothing is playing any more.
    setPlaybackMedia(null)
  }, [])

  // Main narrates the long stages as it works through them (see
  // PlaybackPrepareProgress). Subscribed for the app's whole lifetime
  // rather than per-preparation: these arrive from a session that's
  // already in flight, and a subscription set up alongside it would race
  // the first few events. Progress that arrives while nothing is being
  // prepared falls through the `prev ? ... : prev` and changes nothing.
  useEffect(() => {
    return window.api?.mediaHub?.playback.onPrepareProgress((payload) => {
      setResolvingMedia((prev) => (prev ? { ...prev, detail: payload.message } : prev))
    })
  }, [])

  // Continue Watching, readable from a callback without making that callback
  // change identity every time the home feed refreshes. resolvePlaybackTarget
  // below is the only reader, and it wants the latest row, not the one that
  // existed when it was last rebuilt.
  const continueWatchingRef = useRef<ContinueWatchingItem[]>(continueWatching)
  useEffect(() => {
    continueWatchingRef.current = continueWatching
  }, [continueWatching])

  /**
   * Which episode a bare "play this" actually means.
   *
   * A title card carries a SHOW, not an episode: nothing on it says where in
   * the show you are. Everything downstream of here needs a coordinate, and
   * the one it used to get was buildMediaId's `?? 1` fallback — so pressing
   * Play on a series card you were four seasons into started season 1,
   * episode 1. The detail page never had that problem because it computes
   * first-unwatched itself; the cards, the hero and the context menu did.
   *
   * THE EPISODE LIST IS THE SOURCE OF TRUTH, not the Continue Watching row,
   * even though the row is already in memory and free to read. The row's
   * `continueSeason/continueEpisode` is core.ts's first-unwatched over the
   * WHOLE of `videos`, future-dated entries included — so for a show still
   * airing that somebody is caught up on, it names next week's episode. That
   * is a real answer to "where are you in this show" and the wrong one for
   * "what should start now": nothing has been released, so the stream search
   * would find nothing and give up. episodeToStart applies the same aired
   * rule the progress bars count by, and needs the list to do it.
   *
   * So the row is the FALLBACK, taken only when the metadata or history call
   * fails, where a possibly-unaired coordinate still beats S1E1.
   *
   * An explicit coordinate from the caller always wins — the detail page, the
   * episode grid and party follow-along all know exactly what they mean and
   * must not be second-guessed. Movies are returned untouched.
   *
   * Total failure is not fatal either: the media comes back as it went in and
   * the old `?? 1` fallback applies exactly as before.
   */
  const resolvePlaybackTarget = useCallback(async (media: MediaItem): Promise<MediaItem> => {
    const kind = media.mediaKind ?? (media.mediaType === 'series' ? 'series' : 'movie')
    if (kind === 'movie') return media
    if (media.seasonNumber != null && media.episodeNumber != null) {
      // The caller named its coordinates — respect them. But a coordinate
      // without the episode's NAME leaves the player badge half-blank, so
      // when the name is missing it is looked up from the (cached)
      // metadata: a map lookup in the common case, and a failure returns
      // the media untouched rather than delaying playback.
      if (media.episodeTitle) return media
      try {
        const meta = await window.api?.mediaHub?.catalog.meta(kind, media.id)
        const picked = meta?.videos?.find(
          (video) => video.season === media.seasonNumber && video.episode === media.episodeNumber
        )
        // The record's alternate title rides along too: an index-backed
        // card has none, and the resolver's release guard needs it.
        return {
          ...media,
          episodeTitle: picked?.title || media.episodeTitle,
          originalTitle: media.originalTitle ?? meta?.originalTitle
        }
      } catch {
        return media
      }
    }

    const api = window.api?.mediaHub
    if (api) {
      try {
        // tracking:history, not tracking:list: the database rows only.
        // tracking:list resolves metadata for every tracked series before it
        // answers, and Play waited on all of it to find one episode.
        const [asked, tracking] = await Promise.all([
          api.catalog.meta(kind, media.id),
          api.tracking.history()
        ])
        // A later season of a merged anime, played from its own card (a
        // plan card pulled from a service). What is played is the SHOW, at
        // that season: its viewings are kept under the show, so that is
        // where "what has been watched" has to be read, and the id the
        // player, the bookmark and the scrobble go out under. Asked under
        // the card's own id, every press would start at its first episode.
        const part = asked?.seasonOf
        const meta = part ? await api.catalog.meta(kind, part.id) : asked
        const titleId = part ? part.id : media.id
        const videos = part
          ? (meta?.videos ?? []).filter((video) => video.season === part.season)
          : meta?.videos
        const watchedKeys = new Set<string>()
        for (const row of tracking.history) {
          if (String(row.id) !== String(titleId)) continue
          if (row.season == null || row.episode == null) continue
          watchedKeys.add(episodeWatchKey(row.season, row.episode))
        }
        if (meta && videos?.length) {
          const target = episodeToStart(videos, watchedKeys)
          // The picked episode's own name rides along — it is what the
          // player's badge shows under "S2 · E5".
          const picked = videos.find(
            (video) => video.season === target.season && video.episode === target.episode
          )
          // The show's own record when it stands in for a later season's
          // card, so what starts is exactly what its page would start.
          const base = part ? catalogItemToMediaItem(meta) : media
          return {
            ...base,
            seasonNumber: target.season,
            episodeNumber: target.episode,
            episodeTitle: picked?.title,
            // See the coordinates branch above — the resolved record's
            // alternate title, which an index-backed card lacks.
            originalTitle: base.originalTitle ?? meta.originalTitle
          }
        }
      } catch {
        // Falls through to the Continue Watching row below.
      }
    }

    const entry = continueWatchingRef.current.find((row) => row.media.id === media.id)
    if (entry?.media.seasonNumber != null && entry.media.episodeNumber != null) {
      return {
        ...media,
        seasonNumber: entry.media.seasonNumber,
        episodeNumber: entry.media.episodeNumber,
        episodeTitle: entry.media.episodeTitle
      }
    }
    return media
  }, [])

  const startPlaybackRef = useRef<(media: MediaItem) => Promise<boolean>>(async () => false)
  // Same forward-reference trick as startPlaybackRef above, for the same
  // reason: the player's ui-event listener is subscribed before
  // startPartyPlayback is defined, and re-subscribing it on every identity
  // change would drop events raised in the gap.
  const startPartyPlaybackRef = useRef<
    (media: MediaItem, opts?: { season?: number; episode?: number }) => Promise<void>
  >(async () => {})
  /**
   * The whole start-a-title path, reporting WHICH title it actually started
   * as well as whether it started.
   *
   * Split out of startPlayback (which is now a thin boolean wrapper over it)
   * so that resolving "which episode" happens INSIDE the cancellation
   * generation established below, not before it. When two bare series cards
   * are pressed in quick succession, each resolution is a metadata + history
   * round trip that can finish out of order; whichever call reaches here
   * second owns the generation, and the first one's late resolution is
   * discarded at the isCurrent() check rather than cancelling the newer
   * preparation and starting the title nobody asked for last.
   *
   * `target` is what the party path needs: it announces a season and episode
   * to followers, and that has to be the episode that actually started.
   */
  const runPlayback = useCallback(
    async (
      requested: MediaItem,
      /** `fresh`: skip the shortcut answers and search — see torbox.ts. */
      options?: { fresh?: boolean }
    ): Promise<{ started: boolean; target: MediaItem }> => {
      const api = window.api?.mediaHub
      if (!api) {
        pushNotification({
          tone: 'error',
          message: "Playback isn't available outside the desktop app."
        })
        return { started: false, target: requested }
      }
      closeContextMenu()
      cancelPlaybackPreparation()
      const generation = ++playbackPreparationGeneration.current
      const controller = new AbortController()
      playbackPreparationRef.current = { generation, controller }
      const isCurrent = (): boolean =>
        playbackPreparationRef.current?.generation === generation && !controller.signal.aborted
      // Started over a title that is playing: that one is put away now, not
      // once this one's first copy opens, and the wait gets the whole window
      // (PlaybackPreparationOverlay's takeover) with the show's page behind
      // it. See holdPlayerForNextTitle in main for what the hold does.
      const outgoing = playingForTakeoverRef.current
      const takeover = outgoing !== null
      setPlaybackTakeoverFailure(null)
      if (takeover) {
        void api.playback.holdForNext().catch(() => {})
        // Behind the loading screen is the show being moved through, not
        // whatever page it was first started from — Home, a search, a list.
        const { location } = navigationRef.current
        const showPath = mediaKindToDetailPath(requested)
        if (location.pathname !== showPath) {
          openDetail(requested, undefined, requested.seasonNumber ?? undefined)
        }
      }
      const announce = (subject: MediaItem, stage: ResolvingMedia['stage']): void =>
        setResolvingMedia({
          id: subject.id,
          title: subject.title,
          stage,
          ...(takeover ? { takeover: true, ...takeoverHeadings(subject) } : {})
        })
      // How a failure is said: on the loading screen when it is up (it turns
      // into the failure instead of vanishing), as a notification otherwise.
      let takeoverFailure: PlaybackTakeoverFailure | null = null
      let started = false
      // Which episode "play this series" means, resolved before anything is
      // built from the coordinate. Inside the spinner rather than before it:
      // this can be a round trip for metadata and history, and a Play button
      // that sits dead for it looks broken. Idempotent — a caller that
      // already named an episode gets its own answer straight back, so the
      // party path below can resolve first and reach here for free.
      announce(requested, 'resolving')
      const media = await resolvePlaybackTarget(requested)
      if (!isCurrent()) return { started: false, target: requested }
      const kind = media.mediaKind ?? (media.mediaType === 'series' ? 'series' : 'movie')
      const mediaId = buildMediaId(kind, media.id, media.seasonNumber, media.episodeNumber)
      // For series, the stream search itself needs to know which episode is
      // wanted, not just which show — passing the bare show id (found
      // live, via a "No matching video file" error) meant the addon had no
      // episode context at all and could rank a completely different
      // season's pack as "best". `mediaId`'s imdbId:season:episode is
      // exactly the convention Cinemeta-style addons expect for this.
      //
      // Anime doesn't work the same way: Kitsu ids are already scoped to a
      // single season/cour (there's no cross-season id the way IMDb has),
      // so anime addons expect kitsuId:episode with NO season segment at
      // all — confirmed live, `mediaId`'s kitsuId:season:episode form
      // returned zero results even for a title with real, cached releases
      // under the correct kitsuId:episode form.
      const resolveId = kind === 'anime' ? `${media.id}:${media.episodeNumber ?? 1}` : mediaId
      try {
        const resolved = await runPlaybackPreparationStage(
          api.stream.resolve(
            kind,
            resolveId,
            media.title,
            {
              catalogId: media.id,
              seasonNumber: media.seasonNumber,
              episodeNumber: media.episodeNumber
            },
            // Releases are named in romaji; the title is not, any more.
            media.originalTitle ? [media.originalTitle] : undefined,
            options?.fresh ? { fresh: true } : undefined
          ),
          'resolving',
          30_000,
          controller.signal
        )
        if (!isCurrent()) return { started: false, target: media }
        announce(media, 'safety-checking')
        if (!resolved.best) {
          // `queued` (see StreamResolveResult's own doc comment) means a
          // real torrent existed but nothing was cached yet, and the
          // backend just submitted it to TorBox to start downloading —
          // genuinely different from "nothing exists for this title
          // anywhere," and worth telling apart rather than one generic
          // failure message for both.
          const message = resolved.queued
            ? "This title wasn't cached yet, so TorBox has started downloading it — try again in a few minutes."
            : 'No sources were found for this title yet — try again later.'
          if (takeover) {
            takeoverFailure = {
              heading: `Couldn't start ${takeoverHeadings(media).heading.replace(/^Loading /, '')}`,
              message,
              retry: () => void startPlaybackRef.current(media)
            }
          } else {
            pushNotification({ tone: resolved.queued ? 'warning' : 'error', message })
          }
          return { started: false, target: media }
        }

        // An old film that only exists at 480p is still worth watching — the
        // player upscales — so a shortfall is never a refusal, only a
        // question. Asked once per title per session: without that, a 480p
        // series would ask again on every autoplayed episode, which is how a
        // useful prompt becomes one nobody reads.
        const ceiling = mediaHubSettings?.maxStreamResolution ?? 0
        const got = streamResolution(resolved.best)
        if (isNoticeablyBelowCeiling(got, ceiling) && !acceptedLowQuality.current.has(media.id)) {
          if (
            !window.confirm(
              `The best copy of ${media.title} available right now is ${resolutionLabel(got)}, ` +
                `below the ${resolutionLabel(ceiling)} you allow. It will be scaled to fit your ` +
                `screen.\n\nPlay it anyway?`
            )
          ) {
            setResolvingMedia(null)
            return { started: false, target: media }
          }
          // Recorded ONLY on a real acceptance. This used to run on every
          // resolve, including the ones that met the ceiling and asked
          // nothing — and since the key is the series rather than the
          // episode, a first episode that played at full quality silently
          // bought consent for a later one that only exists at 480p.
          // Playing a copy that was fine is not agreement to anything.
          acceptedLowQuality.current.add(media.id)
        }

        announce(media, 'buffering')
        // The copies ranked after the pick go along with it: main opens them
        // in turn when the pick turns out to lack the wanted audio (see
        // torbox.ts's playWithLanguageFallback), so an episode from a
        // Japanese-only release does not just play in Japanese.
        const playResolved = (
          from: StreamResolveResult,
          best: StreamCandidate,
          provisional = false
        ): { task: Promise<PlaybackResult>; deadline: number } => {
          const alternates = from.streams.filter((stream) => stream !== best)
          const task = api.stream.play(
            best,
            mediaId,
            kind,
            resolveId,
            {
              catalogId: media.id,
              title: media.title,
              posterUrl: media.posterUrl,
              mediaKind: kind,
              seasonNumber: media.seasonNumber,
              episodeNumber: media.episodeNumber,
              episodeTitle: media.episodeTitle
            },
            alternates,
            { provisional }
          )
          // If cancellation/timeout wins the race, a late successful IPC result
          // must not leave its newly-created backend playback session running.
          // Only ITS session: by the time it lands, a newer play may already
          // own the player, and an untargeted stop ended that one instead.
          void task.then(
            (result) => {
              if (!isCurrent()) api.playback.stop({ onlyUrl: result.url }).catch(() => {})
            },
            () => {
              // The awaited, deadline-bounded branch below owns user feedback.
            }
          )
          // Each extra copy is another link, cache fill and open.
          const extraOpens = Math.min(alternates.length, LANGUAGE_EXTRA_OPENS)
          return { task, deadline: 90_000 + extraOpens * 45_000 }
        }
        // A lone shortcut copy may be replaced below; main holds its
        // subtitle download until that is settled.
        const shortcutOnly = resolved.shortcut === true && resolved.streams.length < 2
        const first = playResolved(resolved, resolved.best, shortcutOnly)
        // This one IPC call (play:stream) covers the whole real critical
        // path for starting a title, not just the player opening: TorBox's
        // own requestdl round trip, torbox.ts's retry-once wrapper around
        // it (a full second attempt, on top of the first, when the initial
        // link comes back not-yet-servable), then preparePlayback opening
        // the StreamCache session and waiting for its first chunk to
        // download (streamCache.ts's start), and finally mpv loading the
        // file from the cache's local server (startPlayerSession). Every
        // one of those is as slow as the link it runs over. The budget
        // here was 45s once, and that was found live as the actual cause
        // of "playback fails and I have to try again": this stage was
        // timing out and showing an error for a start that the backend
        // would have finished seconds later, throwing away real progress
        // and forcing a full from-scratch retry instead of just waiting a
        // bit longer for one already under way. 90s gives real margin
        // over that while the ordinary fast path (a few seconds) is
        // completely unaffected — this is a ceiling, not a typical wait.
        const played = await runPlaybackPreparationStage(
          first.task,
          'buffering',
          first.deadline,
          controller.signal
        )
        if (!isCurrent()) return { started: false, target: media }
        // A shortcut answer (this disk, the copy that played last) is one
        // copy, with nothing to fall back to. When it lacks the wanted
        // audio, search properly once and let main try the others; copies it
        // already knows lack the audio are not opened again.
        if (played.languageFit?.audio === false && shortcutOnly) {
          const wider = await runPlaybackPreparationStage(
            api.stream.resolve(
              kind,
              resolveId,
              media.title,
              {
                catalogId: media.id,
                seasonNumber: media.seasonNumber,
                episodeNumber: media.episodeNumber
              },
              media.originalTitle ? [media.originalTitle] : undefined,
              { fresh: true }
            ),
            'buffering',
            // The whole search, not one request: the add-ons (each up to
            // httpClient's 30s timeout, waited on together), then TorBox's
            // checkcached (another 30s at worst), with margin. The copy is
            // already playing meanwhile, so waiting costs nothing on screen.
            FRESH_RESOLVE_DEADLINE_MS,
            controller.signal
          ).catch(() => null)
          if (!isCurrent()) return { started: false, target: media }
          // Even a single result: it may be the one copy with the audio.
          // Main does not reopen a copy it already knows lacks it.
          if (wider?.best) {
            const retry = playResolved(wider, wider.best)
            await runPlaybackPreparationStage(
              retry.task,
              'buffering',
              retry.deadline,
              controller.signal
            )
            if (!isCurrent()) return { started: false, target: media }
          } else {
            // Nothing else to try: the provisional copy stays.
            void api.playback.settleLanguage().catch(() => {})
          }
        }
        announce(media, 'starting')
        setPlaybackMedia(media)
        started = true
        // The two upfront warnings that used to fire here are gone with the
        // engine, not merely relocated. `videoCodecWarning` existed because
        // video was only ever stream-copied to a <video> element, so an HEVC or
        // VC-1 source could fail to decode minutes in; mpv decodes all of them.
        // `tracksWarning` existed because a failed ffprobe left the session with
        // no track data at all; the player reports its own track list, so if the
        // file opened there is a real list, and if it did not, that is a hard
        // error reported directly rather than a silent degradation.
        return { started: true, target: media }
      } catch (error) {
        if (error instanceof PlaybackPreparationCancelledError)
          return { started: false, target: media }
        // Keyed by title: the message names the reason, not the title, so
        // two titles failing alike would otherwise share one Retry.
        const message = playbackPreparationErrorMessage(error)
        const retry = {
          label: 'Retry',
          run: () => {
            void startPlaybackRef.current(media)
          }
        }
        // Nothing to play from: main's NO_PLAYBACK_SOURCE_MESSAGE
        // (streamTierRules.ts), or the snapshot saying neither TorBox nor a
        // media server is set up. Retry alone could never succeed, so the
        // way to set one up comes first. Every play path lands here: a
        // click, Play next, a party follower's auto-play, Rooms' Watch too
        // and the player's Wrong copy.
        const noSource =
          /(Connect|requires) TorBox or a media server/i.test(message) ||
          (mediaHubSettings !== null &&
            !mediaHubSettings.torboxConnected &&
            !mediaHubSettings.mediaServerConnected)
        const setup = {
          label: 'Set up TorBox',
          run: () => openControlCentre('media-services', 'settings-torbox')
        }
        if (takeover) {
          takeoverFailure = {
            heading: `Couldn't start ${takeoverHeadings(media).heading.replace(/^Loading /, '')}`,
            message,
            retry: retry.run,
            ...(noSource ? { setup } : {})
          }
        } else {
          pushNotification({
            tone: 'error',
            message,
            key: `play-failed:${media.id}`,
            ...(noSource ? { action: setup, secondaryAction: retry } : { action: retry })
          })
        }
        return { started: false, target: media }
      } finally {
        if (playbackPreparationRef.current?.generation === generation) {
          playbackPreparationRef.current = null
          setResolvingMedia(null)
          // Nothing started, and nothing newer has taken over: the title this
          // one was to replace is still in the player, paused and hidden by
          // the hold. Ended rather than brought back — its cache may already
          // have given way to this one's, and the loading screen has said
          // what happened. (A cancel never reaches here: it clears the slot
          // and stops playback itself.)
          if (takeover && !started) {
            window.api?.mediaHub?.playback.stop().catch(() => {})
            setPlaybackMedia((current) => (current === outgoing ? null : current))
            if (takeoverFailure) setPlaybackTakeoverFailure(takeoverFailure)
          }
        }
      }
    },
    [
      mediaHubSettings,
      pushNotification,
      closeContextMenu,
      cancelPlaybackPreparation,
      resolvePlaybackTarget,
      openControlCentre,
      openDetail
    ]
  )
  /** The public shape: everything outside this file only wants to know
   *  whether a title started. */
  const startPlayback = useCallback(
    async (media: MediaItem): Promise<boolean> => (await runPlayback(media)).started,
    [runPlayback]
  )
  useEffect(() => {
    startPlaybackRef.current = startPlayback
  }, [startPlayback])
  /** The player's "Wrong copy" item: main sets the copy playing aside for
   *  this episode for good, then the episode starts again from a fresh
   *  search, so neither this disk nor the remembered pick can hand the same
   *  copy back. */
  const playDifferentCopy = useCallback(
    async (media: MediaItem) => {
      const api = window.api?.mediaHub
      if (!api) return
      const rejected = await api.stream.rejectCurrent().catch(() => null)
      if (!rejected?.ok) {
        pushNotification({
          tone: 'warning',
          message: "Couldn't tell which copy is playing, so nothing was changed."
        })
        return
      }
      const { started } = await runPlayback(media, { fresh: true })
      // That copy has already been stopped; a failed search leaves nothing
      // playing, and its own notification says why. Only while this title is
      // still the one recorded: a title started meanwhile cancels this
      // attempt and must keep its own.
      if (!started) setPlaybackMedia((current) => (current === media ? null : current))
      else
        pushNotification({
          tone: 'success',
          message: `Playing another copy of ${media.title}. The previous one won't be offered again.`
        })
    },
    [pushNotification, runPlayback]
  )
  const playDifferentCopyRef = useRef(playDifferentCopy)
  useEffect(() => {
    playDifferentCopyRef.current = playDifferentCopy
  }, [playDifferentCopy])
  const stopPlayback = useCallback((watched?: boolean) => {
    // The one place that genuinely means "playback is over" — every close
    // path routes through here, by way of the player's 'stop-playback'
    // event (see the onUiEvent listener below). `watched` (usePlayerTracking's
    // markedWatchedRef, as PlayerOverlayWindow reports it) tells the backend
    // whether to delete this title's local stream-cache directory outright
    // rather than leaving it for the idle sweep — see playbackSession.ts's
    // stopPlayback.
    window.api?.mediaHub?.playback.stop({ watched }).catch(() => {})
    setPlaybackMedia(null)
  }, [])

  const refreshWatchStatus = useCallback(() => {
    homeFeed.refresh()
    watchedIdsResult.refresh()
    setWatchStatusVersion((v) => v + 1)
  }, [homeFeed, watchedIdsResult])

  // The main-window half of the player bridge. The controls live in their own
  // window now (mpv's native surface composites above web content, so they
  // cannot be drawn over it in this one — see main/media-hub/playerWindow.ts),
  // and that window has no access to this context. Anything it raises whose
  // effect belongs to THIS window's state arrives here.
  //
  // mark-watched in particular stays on this side because it needs the full
  // MediaItem to build its trackable payload, and that record lives here —
  // shipping it across the boundary and back would be strictly worse.
  // Keeps main's picture of the party panel in step with this window's, by
  // reporting it rather than letting main infer it. Main has to know and cannot
  // see React state: mpv's window sits over this window's content area, so
  // while the panel is up the video has to be handed the back and the app the
  // front, and when the panel goes the video takes the front back. Without this
  // the Party button appeared to do nothing at all.
  //
  // Both edges are reported now, whatever is playing. That is what lets main
  // hold mainWindowUiOpen across a stop rather than clearing it there — see its
  // comment in playerBridge.ts. The old close report only fired during
  // playback, so the flag had to be cleared on every stop to keep it from
  // sticking, and clearing it is what let a title played from the still-open
  // queue cover the panel that started it.
  //
  // The open edge is re-reported whenever the playing title changes, so a flag
  // that has drifted the other way is repaired by the next thing played rather
  // than staying wrong. The first run always reports, even with nothing yet to
  // report: main outlives a renderer reload and this window comes back with the
  // panel closed, and that opening "closed" is what stops a panel that was open
  // before the reload from keeping the video down forever. Between them there
  // is no state main can be left holding that this window does not correct.
  //
  // Outside playback both reports are no-ops on main's side — there is no
  // video child to hide or reveal, and no overlay to go with it.
  const [titleStatusPending, setTitleStatusPending] = useState<Record<string, TitleStatus>>({})
  const setTitleStatus = useCallback(
    (media: MediaItem, status: TitleStatus, episodes?: ChangedEpisode[]) => {
      const api = window.api?.mediaHub
      if (!api?.tracking?.setTitleStatus) {
        pushNotification({ tone: 'error', message: 'The media hub backend is not available.' })
        return
      }
      const id = media.id
      const wasPlanned = myList.has(id)
      // What the change does to the title's own flags, for its held copy
      // in the home feed: watched is every aired episode, not watched is
      // none, and a plan leaves them as they are.
      holdInFeed(
        id,
        status === 'watched'
          ? { watched: true, completed: true }
          : status === 'unwatched'
            ? { watched: false, completed: false }
            : {}
      )
      // Shown as where the write lands: clearing a planned title leaves
      // its plan (titleStatusRules.ts), so what comes back is Planned.
      setTitleStatusPending((prev) => ({
        ...prev,
        [id]: status === 'unwatched' && wasPlanned ? 'planned' : status
      }))
      // The plan set is local state and answers immediately; the watched
      // sets are re-read once the write lands, since "watched" for a show
      // is every aired episode and main is the one that knows them. Clearing
      // to not watched leaves the plan alone — see titleStatusRules.ts.
      if (status === 'planned' || (status === 'watched' && wasPlanned)) {
        setMyList((prev) => {
          const next = new Set(prev)
          if (status === 'planned') next.add(id)
          else next.delete(id)
          return next
        })
      }
      if (status === 'watched') {
        setContinueWatching((prev) => prev.filter((c) => c.media.id !== id))
      }
      const item = mediaItemToTrackablePayload(media)
      const clearPending = (): void =>
        setTitleStatusPending((prev) => {
          if (!(id in prev)) return prev
          const next = { ...prev }
          delete next[id]
          return next
        })
      const settle = (): void => {
        homeFeed.refresh()
        watchedIdsResult.refresh()
        setWatchStatusVersion((v) => v + 1)
      }
      // A rejected invoke arrives prefixed with the channel name; the
      // person gets the handler's own sentence.
      const failureMessage = (error: unknown, fallback: string): string =>
        error instanceof Error && error.message
          ? error.message.replace(/^Error invoking remote method '[^']+': Error: /, '')
          : fallback
      api.tracking
        .setTitleStatus({ item, status, episodes })
        .then((result) => {
          if (status !== 'unwatched') rememberTrackedId(id, status === 'planned')
          if (status === 'watched') forgetContinueWatching(id)
          settle()
          clearPending()
          // A plan from the pill gets the same toast and Undo as one from
          // the card menu; planToastAfterStatus says when.
          if (planToastAfterStatus(status, wasPlanned, episodes)) {
            pushNotification(
              plannedToast(media, result.profileId, () => toggleMyList(media, false, true))
            )
          }
          // A whole show in one click is worth a word, and a way back: the
          // undo replays exactly the rows this change reported, dates and
          // all, and touches nothing else. An undo itself (episodes given)
          // is not offered another.
          const count = result.episodes
          const viewings = result.changed.length
          // A film's own click is its own undo — the next press reverses
          // it — except when marking it watched also took it off the plan,
          // which no single press puts back, and when clearing it dropped
          // every dated viewing, which the next press would replace with
          // one stamped now.
          const worthAToast =
            !episodes &&
            viewings > 0 &&
            (count > 0 || status === 'unwatched' || (status === 'watched' && wasPlanned))
          if (worthAToast) {
            const plural = count === 1 ? '' : 's'
            const reverse: TitleStatus = status === 'watched' ? 'unwatched' : 'watched'
            const verb = status === 'watched' ? 'watched' : 'not watched'
            let summary = 'marked watched and taken off the plan'
            if (count > 0) summary = `${count} episode${plural} marked ${verb}`
            else if (status === 'unwatched')
              summary = viewings === 1 ? 'marked not watched' : `${viewings} viewings cleared`
            pushNotification({
              tone: status === 'watched' ? 'success' : 'info',
              message: `${media.title}: ${summary}.`,
              // Bound to the profile the change was made on: the toast goes
              // with a switch, and main refuses the undo for any other.
              profileId: result.profileId,
              action: {
                label: 'Undo',
                run: () => {
                  api.tracking
                    .setTitleStatus({
                      item,
                      status: reverse,
                      episodes: result.changed,
                      profileId: result.profileId
                    })
                    .then(() => {
                      // Marking watched also took the title off the plan;
                      // its undo puts it back, or "undo" would leave a
                      // planned title neither watched nor planned.
                      // Idempotent: 'planned' is a no-op on a title that was
                      // re-planned meanwhile, where a toggle would have taken
                      // it off again.
                      if (status === 'watched' && wasPlanned) {
                        return api.tracking
                          .setTitleStatus({ item, status: 'planned', profileId: result.profileId })
                          .then(() => {
                            setMyList((prev) => new Set(prev).add(id))
                            rememberTrackedId(id, true)
                          })
                      }
                      return undefined
                    })
                    .then(settle)
                    .catch((error: unknown) => {
                      pushNotification({
                        tone: 'error',
                        message: failureMessage(error, 'Could not undo that change.')
                      })
                    })
                }
              }
            })
          }
        })
        .catch((error: unknown) => {
          clearPending()
          // Nothing changed, so the held copy keeps its own flags.
          heldFeedRef.current.set(id, {})
          // Put the plan set back exactly; the watched sets never moved.
          if (status === 'planned' || (status === 'watched' && wasPlanned)) {
            setMyList((prev) => {
              const next = new Set(prev)
              if (wasPlanned) next.add(id)
              else next.delete(id)
              return next
            })
          }
          settle()
          pushNotification({
            tone: 'error',
            message: failureMessage(error, 'Could not update the status.')
          })
        })
    },
    [homeFeed, watchedIdsResult, pushNotification, myList, toggleMyList, holdInFeed]
  )

  // The control centre opened over a film counts as main-window UI the same
  // way the party panel does: the embedded video covers this whole page, so
  // the picture (and the overlay with it) has to step aside for it to be
  // seen. The only way in while a film plays is the overlay's own Set up
  // buttons (see the onOpenControlCentre effect below).
  const mainWindowUiOpen = partyPanelOpen || (controlCentreOpen && Boolean(playbackMedia))
  const partyPanelReportedOpen = useRef<boolean | null>(null)
  useEffect(() => {
    const reported = partyPanelReportedOpen.current
    partyPanelReportedOpen.current = mainWindowUiOpen
    const player = window.api?.mediaHub?.player
    if (!player) return
    if (mainWindowUiOpen) player.uiEvent({ type: 'party-panel-open' }).catch(() => {})
    else if (reported !== false) player.uiEvent({ type: 'party-panel-closed' }).catch(() => {})
  }, [mainWindowUiOpen, playbackMedia])

  // The player overlay's Set up buttons. The overlay is its own window with
  // no control centre; main brings this window forward and hands the place
  // over. The section is checked against this window's own list, since a
  // stale overlay could name one that has since moved.
  useEffect(() => {
    const api = window.api?.mediaHub?.window
    if (!api?.onOpenControlCentre) return
    return api.onOpenControlCentre((place) => {
      const section = CONTROL_CENTRE_SECTIONS.find((entry) => entry.id === place?.section)?.id
      if (!section) return
      openControlCentre(section, typeof place.anchor === 'string' ? place.anchor : undefined)
    })
  }, [openControlCentre])

  // A link from outside the app (main/titleLinks.ts). Main has already brought
  // the window forward. While something plays or is loading, that is all that
  // happens: the page would change unseen under the film, and a link is never
  // a reason to stop one. Anything else on top closes, so the title is what
  // the click shows.
  const busyWithPlaybackRef = useRef(false)
  useEffect(() => {
    busyWithPlaybackRef.current = Boolean(playbackMedia || resolvingMedia)
  }, [playbackMedia, resolvingMedia])
  useEffect(() => {
    const api = window.api?.mediaHub?.window
    if (!api?.onOpenTitle) return
    const open = (link: TitleLink | null): void => {
      if (!link || busyWithPlaybackRef.current) return
      closeAssistantRef.current()
      setPartyPanelOpen(false)
      setControlCentreOpen(false)
      openDetail(
        {
          id: link.id,
          mediaKind: link.kind,
          mediaType: link.kind === 'movie' ? 'movie' : 'series'
        },
        undefined,
        link.season
      )
    }
    // Listening first: main starts pushing the moment the waiting link is taken.
    const stop = api.onOpenTitle(open)
    api.takeOpenTitle().then(open, () => {})
    return stop
  }, [openDetail])

  // Held in refs, not dependencies: refreshWatchStatus's identity changes
  // whenever the home feed or watched-ids query refreshes, and re-subscribing
  // the IPC listener on every one of those would drop events raised in the gap.
  const playbackMediaForEventsRef = useRef(playbackMedia)
  const stopPlaybackRef = useRef(stopPlayback)
  const refreshWatchStatusRef = useRef(refreshWatchStatus)
  useEffect(() => {
    playbackMediaForEventsRef.current = playbackMedia
    stopPlaybackRef.current = stopPlayback
    refreshWatchStatusRef.current = refreshWatchStatus
  }, [playbackMedia, stopPlayback, refreshWatchStatus])

  // Main wrote library rows on its own — a background watchlist pull, a MAL
  // reconcile, the anime id repair, a restore. Every renderer-initiated
  // write refetches from its own call site; these had no call site here,
  // and the rows they wrote stayed off the screen until something else
  // happened to refetch. One listener answers all of them, by scope:
  // history and planned both come back through the home feed and the
  // watched ids (the feed's trackedIds reseed My List), ratings has no
  // refresh of its own so it is re-keyed, and a wholesale change re-keys
  // everything the way a profile switch does. The index scope is the browse
  // pages' business — they subscribe to it themselves.
  useEffect(() => {
    const api = window.api?.mediaHub?.library
    if (!api?.onChanged) return
    return api.onChanged((event) => {
      const scopes = new Set(event.scopes)
      if (scopes.has('all')) {
        reloadLibrary()
        return
      }
      if (scopes.has('ratings')) setRatingsEpoch((n) => n + 1)
      if (scopes.has('history') || scopes.has('planned')) refreshWatchStatusRef.current()
    })
  }, [reloadLibrary])
  // Whether this session has already been told about a rejected scrobble —
  // see the 'scrobble' case below.
  const scrobbleWarnedRef = useRef(false)
  useEffect(() => {
    const api = window.api?.mediaHub?.player
    if (!api) return
    return api.onUiEvent((event) => {
      switch (event.type) {
        case 'stop-playback':
          stopPlaybackRef.current(event.watched)
          return
        case 'mark-watched': {
          const media = playbackMediaForEventsRef.current
          if (!media) return
          window.api?.mediaHub?.tracking
            .markWatched({
              item: mediaItemToTrackablePayload(media),
              playback: { season: media.seasonNumber, episode: media.episodeNumber }
            })
            .then(() => refreshWatchStatusRef.current())
            .catch(() => {})
          return
        }
        case 'play-next': {
          const media = playbackMediaForEventsRef.current
          if (!media) return
          // Revalidated rather than trusted, even though the only sender is our
          // own overlay: these two numbers go straight into a stream resolve,
          // and a non-integer would produce a mediaId no addon can answer and a
          // failure the person could not explain.
          const season = Number(event.season)
          const episode = Number(event.episode)
          if (!Number.isInteger(season) || !Number.isInteger(episode)) return
          if (season < 0 || episode < 1) return
          // startPartyPlayback, not startPlayback: outside a room it is the
          // same call, and inside one it announces the episode so the room
          // follows the host into it exactly as it would from a click. A
          // follower never reaches here — the overlay does not offer the card.
          void startPartyPlaybackRef.current(media, { season, episode })
          return
        }
        case 'scrobble': {
          // The event's OWN subject, never playbackMedia. During a title
          // change this window's media has usually already been replaced by
          // the time the overlay's stop arrives, so reading it here sent the
          // outgoing title's stop for the incoming episode — ending a scrobble
          // that had just begun and leaving the previous one running.
          const subject = event.media
          if (!subject?.id) return
          // The year comes from this window's MediaItem when the subject is
          // the title playing — the session media the overlay carries has
          // no year of its own. Simkl falls back to title and year when it
          // cannot place the ids, and an empty year made that fallback
          // useless. For an outgoing stop during a title change the subject
          // is already the previous title, so the year is left out rather
          // than borrowed from the wrong film.
          const playing = playbackMediaForEventsRef.current
          const year =
            playing?.id === subject.id && playing.releaseYear ? String(playing.releaseYear) : ''
          // Nothing waits on a scrobble and nothing in it can interrupt
          // playback. A rejection is said ONCE per session, though: two
          // id_err lines in a log nobody reads is how scrobbling silently
          // stopped working for a film with a perfectly good id.
          window.api?.mediaHub?.simkl
            .scrobble(
              event.action,
              { id: subject.id, type: subject.kind, title: subject.title, year },
              { season: subject.seasonNumber, episode: subject.episodeNumber },
              event.progress
            )
            .then((result) => {
              if (!result?.error || scrobbleWarnedRef.current) return
              scrobbleWarnedRef.current = true
              pushNotification({
                tone: 'warning',
                message: `Simkl did not accept a scrobble for "${subject.title}": ${result.error}. Your local history is unaffected; this will not be repeated this session.`
              })
            })
            .catch(() => {})
          return
        }
        case 'resume-title': {
          // The overlay's "ended early" card. The same call a click on the
          // title makes: a fresh resolve, a fresh link, and the bookmark the
          // overlay saved a moment ago picks the position up.
          const media = playbackMediaForEventsRef.current
          if (!media) return
          void startPlaybackRef.current(media)
          return
        }
        case 'different-copy': {
          const media = playbackMediaForEventsRef.current
          if (!media) return
          void playDifferentCopyRef.current(media)
          return
        }
        case 'refresh-watch-status':
          refreshWatchStatusRef.current()
          return
        case 'notify':
          pushNotification({ tone: event.tone, message: event.message })
          return
        case 'set-party-panel-open':
          setPartyPanelOpen(event.open)
          return
        default:
          // set-interactive never reaches the renderer — main handles it on
          // the window itself.
          return
      }
    })
  }, [pushNotification])

  // Host-only: same resolve+play as startPlayback, then (once a real
  // stream is actually playing) announces the title to the party so every
  // follower resolves their OWN independent stream of it — see
  // watchParty.ts's party:now-playing handler, which only ever broadcasts
  // outward and never echoes back to the host's own renderer, so the host
  // applies this to itself via the plain startPlayback call above rather
  // than waiting on its own announcement.
  const startPartyPlayback = useCallback(
    async (media: MediaItem, opts?: { season?: number; episode?: number }) => {
      const target = opts
        ? {
            ...media,
            seasonNumber: opts.season ?? media.seasonNumber,
            episodeNumber: opts.episode ?? media.episodeNumber,
            // The name belonged to the coordinates being REPLACED — the
            // autoplay chain spreads the episode that just ended, and its
            // title must not label the one about to start.
            // resolvePlaybackTarget re-resolves it from cached metadata.
            episodeTitle: undefined
          }
        : media
      const partyApi = window.api?.mediaHub?.party
      // Hosting from a title card can happen in the same click that creates a
      // room. Read main's live snapshot here instead of waiting for React's
      // asynchronous status refresh, otherwise that first title would start
      // locally without announcing itself to the room.
      const livePartyStatus = partyApi
        ? await partyApi.status().catch(() => partyStatus)
        : partyStatus
      const isHosting = !!partyApi && !!livePartyStatus?.inParty && livePartyStatus.role === 'host'
      const partyKind = media.mediaKind ?? (media.mediaType === 'series' ? 'series' : 'movie')
      // Announce BEFORE resolving, not after. runPlayback below is a
      // stream search plus a buffer wait — seconds, sometimes many — and
      // the nowPlaying announcement can only go out once it finishes,
      // because only then is there something real to announce. That left
      // every other member's app completely inert for the whole window
      // with no sign anything was happening. This tells them immediately.
      // Fire-and-forget on purpose: a follower's loading card is not worth
      // delaying or failing the host's own playback over.
      if (isHosting) {
        partyApi
          .preparing({
            item: {
              id: media.id,
              type: partyKind,
              title: media.title,
              poster: media.posterUrl ?? ''
            }
          })
          .catch(() => {})
      }
      // runPlayback rather than startPlayback, for the season and episode it
      // reports back. A bare series card names no episode, and the
      // announcement below has to carry the one that ACTUALLY started or every
      // follower resolves a different stream from the host's. Resolving it
      // here first would have been the obvious way to get it and the wrong
      // one: it would put a metadata round trip in front of the cancellation
      // generation, so two quick clicks could finish out of order and let the
      // older one cancel and replace the newer.
      const { started, target: playing } = await runPlayback(target)
      if (!started) {
        // The host found no source, so no nowPlaying is ever coming —
        // release the followers rather than leaving them spinning.
        if (isHosting) partyApi.preparing({ item: null }).catch(() => {})
        return
      }
      const api = partyApi
      if (!api || !isHosting) return
      const kind = partyKind
      const season = playing.seasonNumber
      const episode = playing.episodeNumber
      api
        .nowPlaying({
          infoHash: '',
          sources: [],
          mediaId: buildMediaId(kind, media.id, season, episode),
          item: { id: media.id, type: kind, title: media.title, poster: media.posterUrl ?? '' },
          season,
          episode,
          position: 0
        })
        .catch(() => {})
    },
    [runPlayback, partyStatus]
  )
  useEffect(() => {
    startPartyPlaybackRef.current = startPartyPlayback
  }, [startPartyPlayback])

  // Read through refs inside the party handlers below, so those
  // subscriptions don't tear down and re-establish every time playback
  // position or settings change — they only care about the values at the
  // moment a message actually arrives.
  const playbackMediaRef = useRef(playbackMedia)
  const hostPartyRef = useRef(hostParty)
  const mediaHubSettingsRef = useRef(mediaHubSettings)
  const partyStatusRef = useRef(partyStatus)
  const partyHostCodeRef = useRef(partyHostCode)
  useEffect(() => {
    playbackMediaRef.current = playbackMedia
    hostPartyRef.current = hostParty
    mediaHubSettingsRef.current = mediaHubSettings
    partyStatusRef.current = partyStatus
    partyHostCodeRef.current = partyHostCode
  }, [playbackMedia, hostParty, mediaHubSettings, partyStatus, partyHostCode])
  // The nowPlaying replay currently being resolved (type:id:season:episode),
  // for the whole gap where playbackMedia is still null — see the follower
  // unwrap's dedupe below.
  const nowPlayingInFlightRef = useRef<string | null>(null)

  // Follower side of the above: unwrap an incoming `nowPlaying` (see
  // watchParty.ts's handlePartyMessage — every message type falls
  // through to the generic `{type:'message', message}`
  // relay, so this is only ever received by clients, never echoed to the
  // host that sent it) into a real MediaItem via the same catalog:meta +
  // catalogItemToMediaItem path MediaDetailPage would use, then plays it
  // through the ordinary startPlayback — each party member genuinely
  // resolves their own stream from their own TorBox account; only this
  // metadata + the play/pause/seek control signals below are ever shared.
  useEffect(() => {
    const api = window.api?.mediaHub?.party
    if (!api) return
    return api.onEvent((event) => {
      if (event.type !== 'message' || partyStatus?.role !== 'client') return
      // preparing/nowPlaying are the host's alone. Main already drops copies
      // from anyone else; this is the last check before we start resolving
      // and streaming a title on this user's own account.
      if (event.from !== 'host') return
      const msg = event.message as {
        type?: string
        item?: { id?: string; type?: string; title?: string; poster?: string }
        season?: number
        episode?: number
        position?: number
      }
      // "The host has picked something and is working on it" — arrives
      // well before nowPlaying (see PartyPreparingPayload). This is the
      // only thing a follower has to go on until their own stream starts,
      // so it stays up across BOTH waits: the host's resolve and then
      // this member's own.
      if (msg?.type === 'preparing' && msg.item?.title) {
        setPartyPreparing({ title: msg.item.title, poster: msg.item.poster || '' })
        return
      }
      if (msg?.type === 'preparing-cancelled') {
        setPartyPreparing(null)
        pushNotification({
          tone: 'warning',
          message: "The host couldn't start that title."
        })
        return
      }
      if (msg?.type !== 'nowPlaying' || !msg.item?.id || !msg.item.type) return
      // nowPlaying is no longer a one-shot: the host replays it to every
      // late joiner and to anyone who asks to resync, and on the relay
      // those replays necessarily reach EVERY member (the worker only fans
      // out). Two duplicate shapes to refuse:
      //  - already PLAYING the exact title it names — this copy is someone
      //    else's catch-up, not an instruction to restart the film;
      //  - already RESOLVING it — another member being admitted while this
      //    one's stream search is still running re-broadcasts the same
      //    event, and playbackMedia is still null for the whole resolve,
      //    so only the in-flight key below can catch it. Without it, two
      //    concurrent catalog lookups + startPlayback races.
      const replayKey = `${msg.item.type}:${msg.item.id}:${msg.season ?? ''}:${msg.episode ?? ''}`
      const playing = playbackMediaRef.current
      if (
        playing &&
        playing.id === msg.item.id &&
        (playing.seasonNumber ?? undefined) === (msg.season ?? undefined) &&
        (playing.episodeNumber ?? undefined) === (msg.episode ?? undefined)
      ) {
        return
      }
      if (nowPlayingInFlightRef.current === replayKey) return
      const catalogApi = window.api?.mediaHub?.catalog
      if (!catalogApi) return
      nowPlayingInFlightRef.current = replayKey
      // Covers the case where a follower joins (or the message is missed)
      // after the host already sent `preparing` — nowPlaying implies a
      // load is in progress regardless of what came before it.
      setPartyPreparing(
        (prev) => prev ?? { title: msg.item?.title || '', poster: msg.item?.poster || '' }
      )
      catalogApi
        .meta(msg.item.type as MediaKind, msg.item.id)
        .then((catalogItem) => {
          const media = catalogItemToMediaItem(catalogItem)
          return startPlayback(
            msg.season !== undefined || msg.episode !== undefined
              ? {
                  ...media,
                  seasonNumber: msg.season,
                  episodeNumber: msg.episode,
                  // New coordinates, so the spread's old name is dropped —
                  // resolvePlaybackTarget names the episode being joined.
                  episodeTitle: undefined
                }
              : media
          )
        })
        .catch(() => {
          pushNotification({ tone: 'error', message: "Couldn't load what the host is playing." })
        })
        // Cleared on EVERY outcome, not just success: startPlayback
        // resolves false for a no-source or TorBox-not-connected result
        // without throwing, and that path has to release the card too.
        // The in-flight key clears the same way — only if it is still this
        // resolve's, so a newer title's key is never wiped by an older
        // resolve finishing late. A finished SUCCESS is covered from then
        // on by the already-playing check above.
        .finally(() => {
          setPartyPreparing(null)
          if (nowPlayingInFlightRef.current === replayKey) nowPlayingInFlightRef.current = null
        })
    })
  }, [partyStatus, startPlayback, pushNotification])

  // Last-resort release. Every ordinary path clears the card explicitly,
  // but all of them depend on the host still being alive to send the
  // message that ends the wait — if it quits or drops mid-resolve, none
  // of them ever fire and the follower is left staring at a spinner.
  useEffect(() => {
    if (!partyPreparing) return
    const timer = setTimeout(() => {
      setPartyPreparing(null)
      // Unlike every other path that clears this card (success, the
      // 'preparing-cancelled' message, a resolve failure), this one has no
      // real explanation to give beyond "it took too long" — but silently
      // vanishing after a 3-minute wait is still worse than saying that.
      pushNotification({
        tone: 'warning',
        message: "The host's title never started — try again."
      })
    }, PARTY_PREPARING_TIMEOUT_MS)
    return () => clearTimeout(timer)
  }, [partyPreparing, pushNotification])

  // Leaving the party (or the host disconnecting) ends any wait too —
  // nothing is coming. Adjusted during render (React's documented
  // "reset state when a prop changes" pattern, same as the More-sheet
  // reset in SidebarNavigation) rather than in an effect: an effect here
  // both costs an extra render pass and trips
  // react-hooks/set-state-in-effect.
  const [preparingInParty, setPreparingInParty] = useState(!!partyStatus?.inParty)
  const inPartyNow = !!partyStatus?.inParty
  if (preparingInParty !== inPartyNow) {
    setPreparingInParty(inPartyNow)
    if (!inPartyNow && partyPreparing) setPartyPreparing(null)
  }

  // Answering "can I watch with you?" from a room member. Lives here
  // rather than in the rooms UI because it needs the things only this
  // context has: whether we're actually playing something, and the
  // ability to start hosting.
  //
  // This is what makes a SOLO watcher joinable at all. Someone watching
  // alone has no party and therefore no code to publish, so a member has
  // nothing to click — the party is created on demand, only when somebody
  // actually asks, rather than forcing everyone to host speculatively.
  // The reply goes back through the room the request arrived on.
  //
  // Created on demand only with the user's say-so: a request becomes an
  // Accept/Decline prompt. Main delivers requests at all only while this
  // device shares its watching in that room — with sharing off a request is
  // dropped unanswered (see main/media-hub/friendJoin.ts).
  useEffect(() => {
    const api = window.api?.mediaHub?.rooms
    if (!api) return
    return api.onMessage(({ roomId, message }) => {
      if (message.type !== 'friend-join-request') return
      const toFriendId = message.fromFriendId
      const requestId = message.requestId
      const decline = (reason: string): void => {
        api
          .send(roomId, {
            type: 'friend-join-declined',
            toFriendId,
            fromFriendId: '',
            requestId,
            reason
          })
          .catch(() => {})
      }
      const offer = (partyCode: string): void => {
        api
          .send(roomId, {
            type: 'friend-join-offer',
            toFriendId,
            fromFriendId: '',
            requestId,
            partyCode
          })
          .catch(() => {})
      }
      // Sharing is on in this room (or main would never have passed this
      // on), so this says nothing their presence doesn't already show.
      if (!playbackMediaRef.current) {
        decline("They aren't watching anything right now.")
        return
      }
      const accept = (): void => {
        // Re-read at the moment of the click: the prompt may have been up
        // for a while.
        if (!playbackMediaRef.current) {
          decline("They aren't watching anything right now.")
          return
        }
        const status = partyStatusRef.current
        const hostCode = partyHostCodeRef.current
        // Already hosting — hand over the code we've got rather than
        // tearing down a party other people may already be in.
        if (status?.inParty && status.role === 'host' && hostCode) {
          offer(hostCode)
          pushNotification({
            tone: 'info',
            message: `${message.fromName} is joining your watch party.`
          })
          return
        }
        // Hosting, but the code has not reached this window yet (the status
        // that carries it is a moment behind a party hosted from the player).
        if (status?.inParty && status.role === 'host') {
          decline("They're starting a watch party. Try again in a moment.")
          return
        }
        if (status?.inParty) {
          decline("They're already in someone else's watch party.")
          return
        }
        hostPartyRef
          .current(mediaHubSettingsRef.current?.partyDisplayName || 'A friend')
          .then((result) => {
            // No nowPlaying announcement here: the party:host handler seeds
            // the new party with the film already playing — at the LIVE
            // playhead — in main, where both the session identity and the
            // observed position actually live. The joiner is then caught up
            // by the ordinary late-join replay.
            offer(result.code)
            pushNotification({
              tone: 'info',
              message: `${message.fromName} is joining your watch party.`
            })
          })
          .catch(() => decline('They could not start a watch party just now.'))
      }
      // Nothing happens without the user saying yes: only Accept hosts a
      // party (which can open a router port) or hands out a code. Letting
      // the prompt lapse answers nothing.
      pushNotification({
        tone: 'info',
        message: `${message.fromName} wants to join what you're watching.`,
        durationMs: ROOM_JOIN_PROMPT_MS,
        action: { label: 'Accept', run: accept },
        secondaryAction: { label: 'Decline', run: () => decline('They said not right now.') }
      })
    })
  }, [pushNotification])

  const setPartyMemberControl = useCallback(async (allow: boolean) => {
    const api = window.api?.mediaHub?.party
    if (!api) return
    await api.setMemberControl(allow)
  }, [])

  const toggleCombinedMood = useCallback((moodId: string) => {
    setCombinedMoods((prev) =>
      prev.includes(moodId) ? prev.filter((m) => m !== moodId) : [...prev, moodId]
    )
  }, [])

  // Asks the local model the person connected in Settings (see
  // main/media-hub/ollamaService.ts). This used to resolve a hardcoded
  // sentence about Dune on a 1.1s timer no matter what was typed; there is
  // no canned answer left, and no model means it says so rather than
  // pretending. A slice of the browse catalog rides along as context so the
  // model can ground an answer in what this app can actually play.
  /**
   * The assistant field, end to end: search this app, then ask the model
   * about what was found.
   *
   * That order is the feature. Typing a title here used to produce three
   * sentences of prose and nothing else — the same answer a general chat
   * box would give, in an app that has the title, its poster, its episodes
   * and a play button. Now the catalog is searched first and its results
   * are what appears; the model's answer arrives underneath as commentary
   * on them, grounded in what this person has actually watched, and ends
   * by naming other titles which are themselves looked up so they can be
   * opened.
   *
   * The two halves are deliberately independent. The search needs no model
   * and lands in well under a second, so a question still gets a real
   * answer with Ollama absent, off, or thinking — the AI is what makes the
   * answer better, not what makes it exist.
   */
  const runAssistantQuery = useCallback(
    (query: string) => {
      const question = query.trim()
      const generation = ++assistantGeneration.current
      // Whatever was still generating is now answering a question that has
      // been replaced — stop it before starting another one, so a small
      // machine isn't running two models at once.
      abandonAssistantRequest()
      setAssistantResponse(null)
      setAssistantNeedsModel(false)
      setAssistantFindings({ results: [], similar: [], similarSource: null, searching: false })

      if (!question) {
        setAssistantState('responding')
        setAssistantResponse("I didn't catch a question there — try a genre, a mood, or a title.")
        return
      }

      // Only the newest question's results may land. Every await below
      // re-checks this, because a slow catalog and a slow model can each
      // outlive the question that started them.
      const current = () => assistantGeneration.current === generation

      setAssistantState('processing')
      setAssistantFindings({ results: [], similar: [], similarSource: null, searching: true })

      void (async () => {
        // --- 1. The app's own answer, with no model involved ------------
        const {
          items: found,
          providerUnreachable,
          providerReason
        } = await searchAppCatalogWithStatus(question).catch(() => ({
          items: [] as CatalogItem[],
          providerUnreachable: false,
          providerReason: undefined
        }))
        if (!current()) return
        setAssistantFindings({
          results: found,
          similar: [],
          similarSource: null,
          searching: false,
          providerUnreachable,
          providerReason
        })

        // --- 2. What the model makes of it ------------------------------
        // Asked unconditionally whenever the bridge exists, and NOT gated
        // on the settings snapshot's `ollamaConnected`.
        //
        // That snapshot is a cached answer to a question whose answer
        // changes on its own. Main looks for an Ollama at the default
        // address on the next question asked (ollamaService's
        // resolveConfig), which is exactly what makes "open R3, then start
        // Ollama" work — and short-circuiting here on a `false` recorded
        // before Ollama was running meant that retry could never happen.
        // The app would sit insisting no model was connected, with one
        // running, until Settings was opened or the app restarted.
        //
        // The round trip costs nothing when there really is no model: main
        // rate-limits its own probing and refuses immediately, and its
        // refusal is the authoritative version of the message this branch
        // used to guess at.
        const api = window.api?.mediaHub?.ollama
        if (!api) {
          // No bridge at all, so there is nothing to ask and nothing that
          // could answer later. The one case the renderer can settle by
          // itself.
          setAssistantState(found.length ? 'responding' : 'error')
          setAssistantNeedsModel(true)
          setAssistantResponse(found.length ? null : 'Nothing in the catalog matched that.')
          return
        }

        const requestId = `ask-${generation}`
        assistantRequestId.current = requestId
        let result: OllamaAskResult
        try {
          result = await api.ask(
            question,
            {
              matches: found.slice(0, 3).map(catalogItemToTitleRef),
              library: browseCatalog.items.slice(0, MAX_PROMPT_TITLES).map(mediaItemToTitleRef),
              watched: recentlyWatchedRefs(watchedIdsResult.history)
            },
            requestId
          )
          if (assistantRequestId.current === requestId) assistantRequestId.current = null
          // `cancelled` is main confirming it stopped; the generation check
          // covers the same case for anything already superseded here.
          if (result.cancelled || !current()) return
          setAssistantState('responding')
          setAssistantResponse(result.reply)
        } catch (error: unknown) {
          if (assistantRequestId.current === requestId) assistantRequestId.current = null
          if (!current()) return
          // The search results stay on screen and stay useful, so a model
          // that could not be reached downgrades the answer rather than
          // replacing it with a failure.
          setAssistantState(found.length ? 'responding' : 'error')
          // No model set up is not a failure to explain in prose: the panel
          // draws the Ollama notice with its button in place of the sentence
          // (main's requireConfig wording; the older wording too, for a main
          // process built before it changed).
          const message = error instanceof Error ? error.message : ''
          if (/requires Ollama to be set up|No local model is connected/i.test(message)) {
            setAssistantNeedsModel(true)
            setAssistantResponse(found.length ? null : 'Nothing in the catalog matched that.')
            return
          }
          setAssistantResponse(message || 'That question did not get through to the model.')
          return
        }

        // --- 3. Turn its suggestions into titles that open --------------
        // After the prose is on screen, never before: this is several more
        // catalog lookups, and holding the answer back until they finish
        // would add seconds to something already written.
        //
        // Outside the try above, and swallowing its own failures, because
        // this stage cannot be allowed to take the answer down with it —
        // catching it alongside the model call meant a catalog hiccup here
        // replaced three good sentences already on screen with an error.
        try {
          const suggested = await resolveSimilarTitles(
            result.similar ?? [],
            found.map((item) => String(item.id))
          )
          if (!current()) return
          // A model that named nothing this app has still leaves a useful
          // row: the catalog's own "more like this" for the top result.
          const similar = suggested.length ? suggested : await relatedToItem(found[0])
          if (!current() || !similar.length) return
          setAssistantFindings((state) => ({
            ...state,
            similar,
            similarSource: suggested.length ? 'model' : 'catalog'
          }))
        } catch {
          // No suggestions row. The answer above it stands.
        }
      })()
    },
    [browseCatalog.items, watchedIdsResult.history, abandonAssistantRequest]
  )

  // The backend itself requires >=2 characters (main/media-hub/catalog.ts's
  // catalogSearch handler returns [] below that) — mirrored here so the UI
  // can show "keep typing" rather than firing a request that's guaranteed
  // to come back empty.
  // Stores what the backend returned and nothing else — the mapping to
  // MediaItem happens in the memo above, so it stays current as watch state
  // moves underneath a search that is still on screen.
  const runCategorySearch = useCallback((kind: CategoryKind, query: string) => {
    const q = query.trim()
    const generation = ++searchGeneration.current
    if (q.length < 2) {
      setCategorySearchRaw({ kind, query, items: [], loading: false, error: false })
      return
    }
    setCategorySearchRaw({ kind, query, items: [], loading: true, error: false })
    const api = window.api?.mediaHub
    if (!api) {
      // No bridge (browser preview) — honest empty state, never a fake
      // result list standing in for a real search.
      setCategorySearchRaw({ kind, query, items: [], loading: false, error: true })
      return
    }
    api.catalog
      .searchWithStatus(kind, q)
      .then(({ items, providerUnreachable, providerReason }) => {
        if (searchGeneration.current !== generation) return
        setCategorySearchRaw({
          kind,
          query,
          items,
          loading: false,
          error: false,
          providerUnreachable,
          providerReason
        })
      })
      .catch(() => {
        if (searchGeneration.current !== generation) return
        setCategorySearchRaw({ kind, query, items: [], loading: false, error: true })
      })
  }, [])

  const clearCategorySearch = useCallback(() => {
    searchGeneration.current += 1
    setCategorySearchRaw({ kind: null, query: '', items: [], loading: false, error: false })
  }, [])

  const uiActivity = useMemo<UIActivityState>(() => {
    if (playbackMedia) return 'playing'
    if (assistantState === 'processing') return 'processing'
    if (assistantState === 'responding') return 'responding'
    if (assistantState === 'error') return 'error'
    return 'idle'
  }, [playbackMedia, assistantState])

  const value = useMemo<AppStateValue>(
    () => ({
      profiles,
      activeProfileId,
      profilePinPrompt,
      switchProfile,
      cancelProfilePinPrompt,
      createProfile,
      updateProfile,
      deleteProfile,
      partyStatus,
      partyChat,
      partyHostCode,
      partyWanAvailable,
      partyHostPort,
      partyPanelOpen,
      setPartyPanelOpen,
      refreshPartyStatus,
      hostParty,
      joinParty,
      leaveParty,
      sendPartyChat,
      myList,
      plannedSources: homeFeed.plannedSources,
      toggleMyList,
      setTitleStatus,
      titleStatusPending,
      dislikedIds,
      toggleDisliked,
      ratings: ratingsResult.ratings,
      rateMedia: ratingsResult.rate,
      libraryKey,
      reloadLibrary,
      refreshProfiles,
      continueWatching,
      markContinueWatching,
      removeContinueWatching,
      dropContinueWatching,
      catalog: browseCatalog.items,
      catalogKindStates: browseCatalog.kindStates,
      refreshCatalog: browseCatalog.refresh,
      adaptCatalogItems,
      watchedIds: watchedIdsResult.watchedIds,
      recommendations: homeFeed.recommendations,
      animeRecommendations: homeFeed.animeRecommendations,
      recommendationRails: homeFeed.rails,
      recommendationsByKind: homeFeed.byKind,
      featured: homeFeed.featured,
      homeFeedLive: homeFeed.live,
      homeFeedLoading: homeFeed.loading,
      homeFeedError: homeFeed.error,
      refreshHomeFeed: homeFeed.refresh,
      mediaHubSettings,
      refreshMediaHubSettings,
      assistantState,
      setAssistantState,
      assistantResponse,
      assistantResults,
      assistantSimilar,
      assistantSimilarSource: assistantFindings.similarSource,
      assistantSearching: assistantFindings.searching,
      assistantProviderUnreachable: assistantFindings.providerUnreachable === true,
      assistantProviderReason: assistantFindings.providerReason,
      assistantNeedsModel,
      runAssistantQuery,
      closeAssistant,
      categorySearch,
      runCategorySearch,
      clearCategorySearch,
      pushNotification,
      dismissNotification,
      browsingOrigin,
      openDetail,
      openPerson,
      popBrowsingOrigin,
      pendingRestore,
      clearPendingRestore,
      resolvingMedia,
      cancelPlaybackPreparation,
      playbackTakeoverFailure,
      dismissPlaybackTakeoverFailure,
      playbackMedia,
      startPlayback,
      stopPlayback,
      refreshWatchStatus,
      watchStatusVersion,
      startPartyPlayback,
      partyPreparing,
      setPartyMemberControl,
      openContextMenu,
      closeContextMenu,
      activeMood,
      setActiveMood,
      combinedMoods,
      toggleCombinedMood,
      uiActivity,
      syncDiscrepancies,
      syncReviewOpen,
      controlCentreOpen,
      setSyncReviewOpen,
      setControlCentreOpen,
      controlCentreSection,
      setControlCentreSection,
      openControlCentre,
      controlCentreAnchor,
      clearControlCentreAnchor,
      resolveSyncDiscrepancy,
      syncShows,
      decideSyncShow,
      decideAllSync
    }),
    [
      profiles,
      activeProfileId,
      profilePinPrompt,
      switchProfile,
      cancelProfilePinPrompt,
      createProfile,
      updateProfile,
      deleteProfile,
      partyStatus,
      partyChat,
      partyHostCode,
      partyWanAvailable,
      partyHostPort,
      partyPanelOpen,
      refreshPartyStatus,
      hostParty,
      joinParty,
      leaveParty,
      sendPartyChat,
      myList,
      homeFeed.plannedSources,
      toggleMyList,
      setTitleStatus,
      titleStatusPending,
      dislikedIds,
      toggleDisliked,
      ratingsResult.ratings,
      ratingsResult.rate,
      libraryKey,
      reloadLibrary,
      refreshProfiles,
      continueWatching,
      markContinueWatching,
      removeContinueWatching,
      dropContinueWatching,
      browseCatalog.items,
      browseCatalog.kindStates,
      browseCatalog.refresh,
      adaptCatalogItems,
      watchedIdsResult.watchedIds,
      homeFeed.recommendations,
      homeFeed.animeRecommendations,
      homeFeed.rails,
      homeFeed.byKind,
      homeFeed.featured,
      homeFeed.live,
      homeFeed.loading,
      homeFeed.error,
      homeFeed.refresh,
      mediaHubSettings,
      refreshMediaHubSettings,
      assistantState,
      assistantResponse,
      assistantResults,
      assistantSimilar,
      assistantFindings.similarSource,
      assistantFindings.searching,
      assistantFindings.providerUnreachable,
      assistantFindings.providerReason,
      assistantNeedsModel,
      runAssistantQuery,
      closeAssistant,
      categorySearch,
      runCategorySearch,
      clearCategorySearch,
      pushNotification,
      dismissNotification,
      browsingOrigin,
      openDetail,
      openPerson,
      popBrowsingOrigin,
      pendingRestore,
      clearPendingRestore,
      resolvingMedia,
      cancelPlaybackPreparation,
      playbackTakeoverFailure,
      dismissPlaybackTakeoverFailure,
      playbackMedia,
      startPlayback,
      stopPlayback,
      refreshWatchStatus,
      watchStatusVersion,
      startPartyPlayback,
      partyPreparing,
      setPartyMemberControl,
      openContextMenu,
      closeContextMenu,
      activeMood,
      combinedMoods,
      toggleCombinedMood,
      uiActivity,
      syncDiscrepancies,
      syncReviewOpen,
      controlCentreOpen,
      controlCentreSection,
      openControlCentre,
      controlCentreAnchor,
      clearControlCentreAnchor,
      resolveSyncDiscrepancy,
      syncShows,
      decideSyncShow,
      decideAllSync
    ]
  )

  return <AppStateContext.Provider value={value}>{children}</AppStateContext.Provider>
}

// The provider component and its paired hook belong in one file (the
// standard React context pattern); splitting them only to satisfy Fast
// Refresh would cost more (an extra file, an extra import everywhere this
// hook is used) than the dev-mode-only HMR nicety this rule protects is
// worth.
// eslint-disable-next-line react-refresh/only-export-components
export function useAppState() {
  const ctx = useContext(AppStateContext)
  if (!ctx) throw new Error('useAppState must be used within AppStateProvider')
  return ctx
}
