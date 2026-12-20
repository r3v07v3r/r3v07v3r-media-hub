// Channel names for the media-hub backend integration — a straight port of
// r3v07v3r-media-hub's channel strings (kept identical, not renamed) so the
// mapping back to the original app's main.cjs is traceable channel-for-
// channel while reviewing/debugging this port. Separate const map from
// ipc-types.ts's IPC_CHANNELS (this project's existing Jellyfin/Sonarr/
// Radarr/qBittorrent + telemetry + settings channels) — intentionally not
// merged into one object, since these two backends are unrelated and this
// keeps a clean "which backend does this channel belong to" boundary.

export const MEDIA_HUB_CHANNELS = {
  // Bootstrap / account / settings
  bootstrap: 'mediahub:app:bootstrap',
  settingsGet: 'mediahub:settings:get',
  settingsSetTheme: 'mediahub:settings:set-theme',
  settingsSetSubtitleLanguage: 'mediahub:settings:set-subtitle-language',
  settingsSetAudioLanguage: 'mediahub:settings:set-audio-language',
  settingsSetPlaybackBuffer: 'mediahub:settings:set-playback-buffer',
  settingsSetVideoScaling: 'mediahub:settings:set-video-scaling',
  /** Anime4K shader pack — fetched on demand, see main/media-hub/anime4kInstall.ts. */
  anime4kStatusGet: 'mediahub:anime4k:status',
  anime4kInstall: 'mediahub:anime4k:install',
  anime4kRemove: 'mediahub:anime4k:remove',
  anime4kStatus: 'mediahub:anime4k:status-event', // push event
  settingsSetAnime4kEnabled: 'mediahub:settings:set-anime4k-enabled',
  settingsSetAnime4kMode: 'mediahub:settings:set-anime4k-mode',
  settingsSetAutoSubtitles: 'mediahub:settings:set-auto-subtitles',
  settingsSetAutoplayNext: 'mediahub:settings:set-autoplay-next',
  settingsSetWatchRegion: 'mediahub:settings:set-watch-region',
  settingsSetNotifications: 'mediahub:settings:set-notifications',
  /** Named filter combinations for the browse pages — see SavedFilter. */
  settingsSaveFilter: 'mediahub:settings:save-filter',
  settingsDeleteFilter: 'mediahub:settings:delete-filter',
  settingsSetUiAnimations: 'mediahub:settings:set-ui-animations',
  settingsSetPerformancePanelVisible: 'mediahub:settings:set-performance-panel-visible',
  settingsSetSourcePreference: 'mediahub:settings:set-source-preference',
  settingsSetCacheMode: 'mediahub:settings:set-cache-mode',
  /** The one-time storage question, answerable again from Settings. */
  settingsSetStoreMedia: 'mediahub:settings:set-store-media',
  /** Linking a phone: the desktop shows a one-time code, the phone redeems
   *  it. See main/media-hub/devicePairingCore.ts. */
  devicePairingStart: 'mediahub:device-pairing:start',
  devicePairingStatus: 'mediahub:device-pairing:status',
  devicePairingCancel: 'mediahub:device-pairing:cancel',
  devicePairingRedeem: 'mediahub:device-pairing:redeem',
  lanCacheDiscover: 'mediahub:lancache:discover',
  lanCachePair: 'mediahub:lancache:pair',
  lanCacheUnpair: 'mediahub:lancache:unpair',
  lanCacheStatus: 'mediahub:lancache:status',
  /** Push event: see LanCacheAppEvent. */
  lanCacheEvent: 'mediahub:lancache:event',
  /** Poll while a pairing request waits for the server's administrator. */
  lanCachePairStatus: 'mediahub:lancache:pair-status',
  /** Take Super Admin of an unclaimed cache server. */
  lanCacheClaim: 'mediahub:lancache:claim',
  /** Admin only: end a --claim-admin reopening without handing the role on. */
  lanCacheCloseClaim: 'mediahub:lancache:close-claim',
  /** Save this device's TorBox key on the cache server. */
  lanCacheShareKey: 'mediahub:lancache:share-key',
  /** Admin only: the device list, one device's approve/deny/revoke/quota,
   *  and the server-wide join and allocation settings. */
  lanCacheDevices: 'mediahub:lancache:devices',
  lanCacheDeviceAction: 'mediahub:lancache:device-action',
  lanCacheAdminSettings: 'mediahub:lancache:admin-settings',
  /** Admin only: check the update feed now and install as soon as nobody
   *  is watching, instead of waiting for the server's own poll. */
  lanCacheUpdateNow: 'mediahub:lancache:update-now',
  lanCacheTitlesState: 'mediahub:lancache:titles-state',
  lanCacheTitlesRefresh: 'mediahub:lancache:titles-refresh',
  /** Pull plan-to-watch from every connected tracking service and fold it
   *  into the local list. */
  trackingPlannedSync: 'mediahub:tracking:planned-sync',
  /** What the last watchlist pull did, per service. */
  trackingPlannedReport: 'mediahub:tracking:planned-report',
  /** Turn two-way watchlist sync on or off. */
  trackingSetTwoWay: 'mediahub:tracking:set-two-way',
  /** Turn the player's scrobbles to Simkl and Trakt on or off. */
  trackingSetScrobble: 'mediahub:tracking:set-scrobble',
  /** Named lists somebody built in Trakt or Simkl, read-only. */
  listsRemote: 'mediahub:lists:remote',
  /** The Collections page: lists added from Trakt and collections taken
   *  off the page; searching Trakt's public lists; add, remove, restore. */
  collectionsState: 'mediahub:collections:state',
  collectionsSearch: 'mediahub:collections:search',
  collectionsAdd: 'mediahub:collections:add',
  collectionsRemove: 'mediahub:collections:remove',
  collectionsRestore: 'mediahub:collections:restore',
  /** The caller's own cached titles, and the sharing control over them. */
  lanCacheMyItems: 'mediahub:lancache:my-items',
  lanCacheSetSharing: 'mediahub:lancache:set-sharing',
  /** Remove one of your own cached titles, or cancel one of your own
   *  fetches. Both scoped to the caller by the daemon, not by the UI. */
  lanCacheRemoveItem: 'mediahub:lancache:remove-item',
  lanCacheCancelJob: 'mediahub:lancache:cancel-job',
  settingsSetStreamLimits: 'mediahub:settings:set-stream-limits',
  settingsSetStreamCacheSize: 'mediahub:settings:set-stream-cache-size',
  settingsChooseStreamCacheDir: 'mediahub:settings:choose-stream-cache-dir',
  settingsResetStreamCacheDir: 'mediahub:settings:reset-stream-cache-dir',
  settingsSetPartyDisplayName: 'mediahub:settings:set-party-display-name',
  settingsSetHideDefaults: 'mediahub:settings:set-hide-defaults',
  settingsCompleteSetup: 'mediahub:settings:complete-setup',
  settingsCacheDiskProbe: 'mediahub:settings:cache-disk-probe',
  /** True once after the app key could not be unsealed and was replaced, so
   *  every saved sign-in reads as empty; cleared as it is answered. See
   *  main/media-hub/secretStorage.ts's takeSecretsResetNotice. */
  settingsTakeSecretsNotice: 'mediahub:settings:take-secrets-notice',
  /** Write every profile's library out to a JSON file the person picks, and
   *  read one back. See main/media-hub/backup.ts for what a backup carries. */
  backupExport: 'mediahub:backup:export',
  backupImport: 'mediahub:backup:import',
  /** Reads IMDb's "export your ratings" CSV — a file the person downloads
   *  from IMDb themselves, picked with a native file dialog. See
   *  shared/media-hub/importCsv.ts for why this needs no title matching. */
  importImdbRatings: 'mediahub:import:imdb-ratings',
  /** Reads a Letterboxd "Export Your Data" zip, picked with a native file
   *  dialog. See main/media-hub/letterboxdImport.ts for the title/year
   *  resolution this needs that IMDb's import does not. */
  importLetterboxd: 'mediahub:import:letterboxd',
  logout: 'mediahub:account:logout',
  torboxConnect: 'mediahub:torbox:connect',
  torboxDisconnect: 'mediahub:torbox:disconnect',
  torboxUnauthorized: 'mediahub:torbox:unauthorized', // push event
  tmdbConnect: 'mediahub:tmdb:connect',
  tmdbDisconnect: 'mediahub:tmdb:disconnect',
  omdbConnect: 'mediahub:omdb:connect',
  omdbDisconnect: 'mediahub:omdb:disconnect',
  clipboardWrite: 'mediahub:clipboard:write',
  openExternal: 'mediahub:open:external',
  updateCheck: 'mediahub:update:check',
  updateInstall: 'mediahub:update:install',
  /** The short 'what changed' note for the running build, and for an
   *  offered update once one is known. See media-hub/releaseNotes.ts. */
  updateNotes: 'mediahub:update:notes',
  updateSetChannel: 'mediahub:update:set-channel',
  updateStatus: 'mediahub:update:status', // push event

  // Catalog / search / metadata
  catalogList: 'mediahub:catalog:list',
  /** One filtered, sorted, paged slice of the library, straight out of
   *  catalog_index — the browse grid's data source once it stops holding the
   *  whole catalog in memory. Returns the page AND the total number of
   *  matches, which is what the category hero quotes. */
  catalogQuery: 'mediahub:catalog:query',
  /** The genre/year/status values that actually occur for one kind, for the
   *  filter bar's dropdowns. Over the whole library, not over the slice that
   *  happens to be loaded. */
  catalogFacets: 'mediahub:catalog:facets',
  catalogByIds: 'mediahub:catalog:by-ids',
  catalogDeepScan: 'mediahub:catalog:deep-scan',
  catalogDeepScanEvent: 'mediahub:catalog:deep-scan-event', // push event
  catalogMeta: 'mediahub:catalog:meta',
  catalogSearch: 'mediahub:catalog:search',
  catalogRelated: 'mediahub:catalog:related',
  catalogStory: 'mediahub:catalog:story',
  /** Everything in the catalog this person appears in, from the credits cache
   *  — see main/media-hub/credits.ts's titlesFeaturing on why it is local. */
  catalogPerson: 'mediahub:catalog:person',
  /** The film series a title belongs to — see main/media-hub/collection.ts. */
  catalogCollection: 'mediahub:catalog:collection',
  /** The age certificate for a title in the person's region — see
   *  main/media-hub/contentRating.ts. */
  catalogRating: 'mediahub:catalog:rating',
  /** Episodes of tracked shows around now — see main/media-hub/calendar.ts. */
  calendarGet: 'mediahub:calendar:get',
  homePersonalized: 'mediahub:home:personalized',
  /** Pushed when the stored suggestion list has been rebuilt — see
   *  main/media-hub/recommendations.ts. The Home feed refetches on it
   *  rather than polling, so a rebuild that finishes mid-session reaches
   *  the row without waiting for the next launch. */
  recommendationsChanged: 'mediahub:recommendations:changed', // push event
  /** "Show me others": the suggestions on screen go to the back of the row
   *  for a few weeks — see main/media-hub/recommendations.ts. */
  recommendationsPassOver: 'mediahub:recommendations:pass-over',
  trackingList: 'mediahub:tracking:list',
  /** tracking:list's history alone, from the database — see TrackingHistoryResult. */
  trackingHistory: 'mediahub:tracking:history',
  trackingToggle: 'mediahub:tracking:toggle',
  /** The Undo on the "off your plan" toast: puts back the tracked row the
   *  toggle just removed, its date, episode baseline and details as they
   *  were, rather than planning the title afresh. See tracking.ts. */
  trackingRestorePlan: 'mediahub:tracking:restore-plan',
  /** Bring this device up to date with the tracking services: the watchlist
   *  pull, then Simkl's watched history taken into the local record. Asked
   *  for by every interface: the phone and TV app, and the desktop on window
   *  open, focus and a profile switch (useServiceCatchUp, which leaves the
   *  lists to the job) —
   *  see main/media-hub/simklCatchUp.ts. */
  trackingCatchUp: 'mediahub:tracking:catch-up',
  /** Whether one title is on the list and which of it has been watched,
   *  from the database alone — see TitleWatchState. */
  trackingTitleState: 'mediahub:tracking:title-state',
  /** The seasons of one merged anime that are not sent to a connected
   *  Simkl or MyAnimeList — see UnsentAnimeSeason. */
  trackingUnsentSeasons: 'mediahub:tracking:unsent-seasons',
  trackingAccounts: 'mediahub:tracking:accounts',
  trackingMarkWatched: 'mediahub:tracking:mark-watched',
  trackingUnmarkWatched: 'mediahub:tracking:unmark-watched',
  trackingMarkSeasonWatched: 'mediahub:tracking:mark-season-watched',
  /** One title, one status — see SetTitleStatusPayload. The whole-title
   *  form of mark/unmark, so a card with no episode list can still say
   *  "watched" about a show. */
  trackingSetTitleStatus: 'mediahub:tracking:set-title-status',
  trackingGetPosition: 'mediahub:tracking:get-position',
  trackingSavePosition: 'mediahub:tracking:save-position',
  /** Remove from Continue Watching: the title stays out of the row until an
   *  episode is watched after this moment. Lists and history are untouched. */
  trackingDismissContinue: 'mediahub:tracking:dismiss-continue',
  trackingListPositions: 'mediahub:tracking:list-positions',
  trackingReconcileCheck: 'mediahub:tracking:reconcile-check',
  trackingReconcileResolve: 'mediahub:tracking:reconcile-resolve',
  /** The review panel's shows section: what was merged show by show (see
   *  main/media-hub/episodeSync.ts), and one choice on one show. */
  trackingEpisodeReview: 'mediahub:tracking:episode-review',
  trackingEpisodeDecide: 'mediahub:tracking:episode-decide',
  trackingEpisodeReviewChanged: 'mediahub:tracking:episode-review-changed', // push event — a pass after launch changed the shows section
  trackingReconcileSync: 'mediahub:tracking:reconcile-sync', // push event — a queued "keep local" batch went out (or didn't)
  /** Pushed when MAIN wrote library rows of its own accord — a background
   *  watchlist pull, a MAL reconcile, an id repair, the household title
   *  sync. Every renderer-initiated write already refetches from its own
   *  call site; these are the writes no call site could know about, and
   *  before this channel they reached the screen only by luck. See
   *  rendererBridge.ts's notifyLibraryChanged and AppStateContext's
   *  listener for what each scope refreshes. */
  libraryChanged: 'mediahub:library:changed', // push event
  /** A personal 1-10 score. Sending 0 clears it — see database.ts's `rate`
   *  and shared/media-hub/rating.ts on why "no opinion" is an absence rather
   *  than a zero. */
  ratingSet: 'mediahub:rating:set',
  /** The append-only viewing record — one entry per play, so a rewatch is
   *  listed twice. See main/media-hub/database.ts's `plays`. */
  playsList: 'mediahub:plays:list',
  playDelete: 'mediahub:plays:delete',
  /** What the viewing adds up to — see database.ts's `viewingStats`. */
  statsGet: 'mediahub:stats:get',
  /** Named collections somebody made themselves — distinct from My List,
   *  which is the watchlist the tracking services sync against. */
  listsList: 'mediahub:lists:list',
  listsCreate: 'mediahub:lists:create',
  listsRename: 'mediahub:lists:rename',
  listsDelete: 'mediahub:lists:delete',
  listsItems: 'mediahub:lists:items',
  listsAdd: 'mediahub:lists:add',
  listsRemove: 'mediahub:lists:remove',
  listsContaining: 'mediahub:lists:containing',
  ratingsList: 'mediahub:ratings:list',
  dislikedList: 'mediahub:disliked:list',
  dislikedAdd: 'mediahub:disliked:add',
  dislikedRemove: 'mediahub:disliked:remove',

  // Streaming / playback
  streamResolve: 'mediahub:stream:resolve',
  playStream: 'mediahub:play:stream',
  streamRejectCurrent: 'mediahub:stream:reject-current',
  streamRejectedCount: 'mediahub:stream:rejected-count',
  streamRejectedForget: 'mediahub:stream:rejected-forget',
  playbackStop: 'mediahub:playback:stop',
  playbackLanguageSettle: 'mediahub:playback:language-settle',
  playbackHoldForNext: 'mediahub:playback:hold-for-next',
  playbackPrepareProgress: 'mediahub:playback:prepare-progress', // push event
  playbackThumbnail: 'mediahub:playback:thumbnail',
  playbackSkipTimes: 'mediahub:playback:skip-times',
  streamCacheClear: 'mediahub:playback:stream-cache-clear',

  // Embedded player (mpv) — see main/media-hub/playerBridge.ts.
  //
  // These exist because the player UI no longer lives in the main window.
  // mpv renders into a native child window, which on Windows always sits
  // above Chromium's web content, so the controls have to be a second,
  // transparent BrowserWindow layered over it. That window is a
  // separate renderer process with its own React tree and therefore no access
  // to AppStateContext, so everything it needs crosses this boundary instead.
  /** Overlay -> main. One request/response channel for every player operation
   *  (pause, seek, track selection, volume, speed, subtitle add). Deliberately
   *  a single discriminated-union channel rather than one channel per verb:
   *  every one of them is validated in the same place before reaching mpv. */
  playerCommand: 'mediahub:player:command',
  /** Main -> overlay push. Observed mpv properties (time-pos, pause, duration,
   *  cache state, track-list). Replaces the reads the renderer used to get for
   *  free off the <video> element. */
  playerState: 'mediahub:player:state', // push event
  /** Main -> overlay push. The session snapshot the overlay cannot derive on
   *  its own: which title is playing, its tracks, the settings that affect
   *  playback, and the party status. */
  playerSession: 'mediahub:player:session', // push event
  /** Overlay -> main, request/response. The overlay mounts *after* the session
   *  is already established, so it pulls the current session and player state
   *  once on mount rather than waiting for the next change to be pushed.
   *  Separate from playerSession above so no channel name is both an
   *  ipcMain.handle target and a webContents.send target. */
  playerSnapshot: 'mediahub:player:snapshot',
  /** Overlay -> main -> main window. Actions whose effect belongs to the main
   *  window's own state (close the player, raise a toast, refresh watch
   *  status, open the party panel). */
  playerUiEvent: 'mediahub:player:ui-event',
  /** Main -> overlay push. An input that landed on mpv's own window instead of
   *  the controls, handed over so the overlay applies it with its own party
   *  rules rather than main acting on mpv behind the party's back. */
  playerInput: 'mediahub:player:input', // push event
  /** Main -> overlay push. The controls window has just been put on screen.
   *
   *  Reported rather than observed because the overlay genuinely cannot see it:
   *  measured on Electron 39, a window created with `show: false` reports
   *  `document.visibilityState === 'visible'` the entire time it is hidden and
   *  fires no `visibilitychange` when it is finally shown. (The documented cure,
   *  `paintWhenInitiallyHidden: false`, is not available here — it suppresses
   *  `ready-to-show`, which is what the reveal itself waits on.) Without this the
   *  controls' idle countdown ran during the load and a cold stream slower than
   *  it started the film with the bar already faded out. */
  playerControlsShown: 'mediahub:player:controls-shown', // push event
  /** The session ended, however it ended — only where the host shows the
   *  video (the Android app), whose player screen leaves on this. See
   *  playerWindow.ts's HOST MODE. */
  playerHostClosed: 'mediahub:player:host-closed', // push event
  streamCacheList: 'mediahub:stream-cache:list',
  /** One line of arithmetic for the Downloads page: what the cache holds
   *  and what is left on the drive it sits on. */
  streamCacheUsage: 'mediahub:stream-cache:usage',
  streamCacheDelete: 'mediahub:stream-cache:delete',

  // What the central work manager is doing right now — see
  // taskScheduler.ts and backgroundJobs.ts. Pushed rather than polled, so
  // a panel nobody has open costs nothing.
  activityGet: 'mediahub:activity:get',
  activityChanged: 'mediahub:activity:changed', // push event

  // Simkl
  simklStatus: 'mediahub:simkl:status',
  simklStart: 'mediahub:simkl:start',
  simklPoll: 'mediahub:simkl:poll',
  simklDisconnect: 'mediahub:simkl:disconnect',
  simklLimitChanged: 'mediahub:simkl:limit-changed', // push event
  /** start / pause / stop, which is the shape Simkl's scrobble endpoints
   *  actually are — a state machine rather than a heartbeat. */
  simklScrobble: 'mediahub:simkl:scrobble',

  // Trakt — device-code sign-in, mirroring Simkl's PIN flow. See
  // main/media-hub/traktClient.ts.
  traktStatus: 'mediahub:trakt:status',
  traktConfigure: 'mediahub:trakt:configure',
  traktStart: 'mediahub:trakt:start',
  traktPoll: 'mediahub:trakt:poll',
  /** Pulls a connected Trakt account's history and ratings into this profile. */
  traktImport: 'mediahub:trakt:import',
  /** Reads the zip from Trakt's Settings → Data → Export, chosen in a native
   *  picker. Needs no connection. Null when the picker was cancelled. */
  traktImportExport: 'mediahub:trakt:import-export',
  traktDisconnect: 'mediahub:trakt:disconnect',

  // MyAnimeList
  malStatus: 'mediahub:mal:status',
  malStart: 'mediahub:mal:start',
  malDisconnect: 'mediahub:mal:disconnect',
  malReconcilePreview: 'mediahub:mal:reconcile-preview',
  malReconcileApply: 'mediahub:mal:reconcile-apply',

  // OpenSubtitles
  osConnect: 'mediahub:os:connect',
  osDisconnect: 'mediahub:os:disconnect',
  subdlConnect: 'mediahub:subdl:connect',
  subdlDisconnect: 'mediahub:subdl:disconnect',
  subtitlesSearch: 'mediahub:subtitles:search',
  subtitlesApply: 'mediahub:subtitles:apply',
  subtitlesClearCache: 'mediahub:subtitles:clear-cache',

  // Local AI (Ollama) — see main/media-hub/ollamaService.ts
  ollamaStatus: 'mediahub:ollama:status',
  ollamaConnect: 'mediahub:ollama:connect',
  ollamaDisconnect: 'mediahub:ollama:disconnect',
  ollamaAsk: 'mediahub:ollama:ask',
  ollamaCancel: 'mediahub:ollama:cancel',
  ollamaRecommend: 'mediahub:ollama:recommend',
  /** Pushed when the answer to "is a local model connected?" changed on its
   *  own — i.e. auto-detection found (or lost) an Ollama at the default
   *  address after the renderer had already read its settings snapshot. */
  ollamaChanged: 'mediahub:ollama:changed',

  // Network
  networkInfo: 'mediahub:network:info',
  networkSpeedTest: 'mediahub:network:speed-test',

  // Watch Party
  partyHost: 'mediahub:party:host',
  partyJoin: 'mediahub:party:join',
  partyLeave: 'mediahub:party:leave',
  partyStatus: 'mediahub:party:status',
  partyPreparing: 'mediahub:party:preparing',
  partyNowPlaying: 'mediahub:party:now-playing',
  partyPlaybackAction: 'mediahub:party:playback-action',
  partySetMemberControl: 'mediahub:party:set-member-control',
  partyChat: 'mediahub:party:chat',
  roomsStatus: 'mediahub:rooms:status',
  roomsCreate: 'mediahub:rooms:create',
  roomsJoin: 'mediahub:rooms:join',
  roomsLeave: 'mediahub:rooms:leave',
  roomsRename: 'mediahub:rooms:rename',
  roomsKick: 'mediahub:rooms:kick',
  roomsSetSharing: 'mediahub:rooms:set-sharing',
  roomsSetActivity: 'mediahub:rooms:set-activity',
  roomsSend: 'mediahub:rooms:send',
  roomsEvent: 'mediahub:rooms:event', // push event
  roomsMessage: 'mediahub:rooms:message', // push event — peer-to-peer requests
  partySyncConnect: 'mediahub:party-sync:connect',
  partySyncDisconnect: 'mediahub:party-sync:disconnect',
  partyEvent: 'mediahub:party:event', // push event

  // Window
  windowToggleFullscreen: 'mediahub:window:toggle-fullscreen',
  windowExitFullscreen: 'mediahub:window:exit-fullscreen',
  windowIsFullscreen: 'mediahub:window:is-fullscreen',
  windowFullscreenChanged: 'mediahub:window:fullscreen-changed', // push event
  // The player overlay asks for the control centre in the main window (a setup
  // button); main focuses that window and pushes the same channel to it.
  uiOpenControlCentre: 'mediahub:ui:open-control-centre', // invoke + push event
  // A link from outside the app (main/titleLinks.ts): the invoke collects one that
  // arrived before the renderer did, the push delivers every later one.
  uiOpenTitle: 'mediahub:ui:open-title', // invoke + push event

  // Downloads
  downloadBlocked: 'mediahub:download:blocked', // push event — a file was refused
  downloadBlockedList: 'mediahub:download:blocked-list',

  // Tester feedback and automatic diagnostics — see main/media-hub/feedback/.
  feedbackSend: 'mediahub:feedback:send',
  feedbackReportProblem: 'mediahub:feedback:report-problem',
  feedbackStatus: 'mediahub:feedback:status',
  feedbackSetDiagnostics: 'mediahub:feedback:set-diagnostics',
  feedbackPreview: 'mediahub:feedback:preview',

  // Profiles
  profilesList: 'mediahub:profiles:list',
  profilesGetActive: 'mediahub:profiles:get-active',
  profilesSetActive: 'mediahub:profiles:set-active',
  profilesCreate: 'mediahub:profiles:create',
  profilesUpdate: 'mediahub:profiles:update',
  profilesDelete: 'mediahub:profiles:delete',
  profilesVerifyPin: 'mediahub:profiles:verify-pin'
} as const

export type MediaHubChannel = (typeof MEDIA_HUB_CHANNELS)[keyof typeof MEDIA_HUB_CHANNELS]
