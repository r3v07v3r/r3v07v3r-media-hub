// The contract between the app and the r3-cache daemon — service identity
// and the JSON shapes both sides exchange. Lives in shared/
// because the daemon (electron-free, runs anywhere) and the app's main
// process both import it, and a drift between their views of this protocol
// is exactly the class of bug a shared module exists to prevent.

/** mDNS service type the daemon announces and the app browses for. */
export const LANCACHE_SERVICE_TYPE = '_r3cache._tcp.local'

/** The daemon's default HTTP port. One fixed default so mDNS, the app's
 *  subnet probe and manual entry all agree on where to look; a server
 *  moved off it by r3-cache.json is still found over mDNS, which carries
 *  the port in its SRV record. */
export const LANCACHE_DEFAULT_PORT = 8945

export interface LanCachePingResponse {
  product: 'r3-cache'
  serverName: string
  version: string
  /** True while no device administers this server. On the UNAUTHENTICATED
   *  ping on purpose: an app that has just found a daemon over mDNS has to
   *  decide whether to offer the claim button before it holds any
   *  credential. */
  unclaimed?: boolean
  /** Whether this daemon can carry room subscriptions as the LAN's single
   *  relay connection per room. Absent on daemons from before the hop
   *  existed, which is exactly the signal to connect direct. */
  roomsHop?: boolean
  /** Pairing/transport contract version (shared/lancache/pairingProof.ts).
   *  Absent on daemons from before HTTPS and pinned certificates; the app
   *  refuses to join those. */
  protocol?: number
}

/** What POST /api/pair/commit answers: the first half of a join. The
 *  daemon's nonce is fixed (and hashed into `commitment`) before it sees
 *  the app's. */
export interface LanCachePairCommitResponse {
  commitId?: string
  commitment?: string
}

/** What POST /api/pair answers. The request carries a device name, the
 *  app's join nonce and the commitId (for the verification code) — there is
 *  no code any more. The token that comes back authorises NOTHING until an
 *  administrator approves it, so the app must store it and then poll GET
 *  /api/pair/status. */
export interface LanCachePairResponse {
  token?: string
  serverName?: string
  status?: 'approved' | 'pending'
  /** When the daemon stops honouring the token (the app renews it first). */
  expiresAt?: number
  /** The nonce committed to by /api/pair/commit, revealed now. */
  serverNonce?: string
}

export interface LanCacheDevice {
  /** Hash of the device's token — safe to show, never the credential. */
  id: string
  deviceName: string
  createdAt: number
  status: 'approved' | 'pending'
  approvedAt: number
  /** null means no allocation of its own; the server default applies. */
  quotaBytes: number | null
  isAdmin: boolean
  isYou: boolean
  /** The six-digit code the daemon computed for this device's join. The
   *  administrator compares it with the code the joining device shows
   *  before approving; '' for a join made by an older app. */
  verification?: string
  /** The address the join request came from. */
  source?: string
  /** When this device's token stops working unless it is renewed. */
  expiresAt?: number
}

/** One title this device fetched onto the cache server. Only ever the
 *  CALLER's own — see the daemon's /api/items/mine and why the unfiltered
 *  catalog was deleted. */
export interface LanCacheOwnItem {
  infoHash: string
  contentKey: string
  title: string
  sizeBytes: number
  complete: boolean
  lastAccessAt: number
  visibility: 'private' | 'shared'
  /** How many OTHER devices are entitled to it. A count, not ids: the owner
   *  needs to know whether anyone else can reach it, and naming who would
   *  describe households the caller is not part of. */
  sharedWith: number
}

export interface LanCacheDevicesResponse {
  devices: LanCacheDevice[]
  openJoin: boolean
  defaultQuotaPercent: number
  /** What that percentage comes to on this disk, so the admin chooses
   *  against a real figure rather than a ratio. null when no default. */
  defaultQuotaBytes: number | null
  diskBudgetBytes: number
}

export interface LanCacheCatalogItem {
  contentKey: string
  infoHash: string
  title: string
  /** The file the daemon actually stored — the release as the torrent
   *  named it. `title` is the catalog title the feeder queued it under,
   *  which names no release group and is not what the Info panel should
   *  show. Absent from a daemon older than this field. */
  fileName?: string
  resolution?: number
  sizeBytes?: number
  complete: boolean
}

export interface LanCacheCatalogResponse {
  items: LanCacheCatalogItem[]
  inFlight: Array<{
    contentKey: string
    state: string
    progressBytes: number
    sizeBytes?: number
  }>
  /** Recently TTL-evicted contentKeys the feeder must NOT immediately
   *  re-queue — see the daemon's tombstone rules. */
  tombstoned: string[]
}

export interface LanCacheJobPayload {
  contentKey: string
  infoHash: string
  title: string
  fileIdx?: number
  resolution?: number
  sizeBytes?: number
  sources?: string[]
  /** Why the feeder asked for it — see WantedTitle.reason. Absent on jobs
   *  queued before this existed, and on anything queued by hand. */
  reason?: 'watching' | 'prefetch'
}

/**
 * What an administrator's "update now" did on the cache server.
 *
 * 'restarting' — going down and coming back on the new build.
 * 'waiting'    — staged, but somebody is watching; it installs when they stop.
 * 'current'    — nothing newer to install.
 * 'disabled'   — updates are switched off on that server.
 */
export interface LanCacheUpdateNowResponse {
  outcome: 'restarting' | 'waiting' | 'current' | 'disabled'
  message: string
}

/** One row of the daemon's household title index, as served by
 *  GET /api/titles. `item` is a CatalogItem produced by the app's OWN
 *  normalizers running on the daemon — but the client still validates
 *  every field on ingest (see shared/lancache/titleSync.ts), because a
 *  paired daemon is trusted to serve media, not to inject rows into a
 *  database the renderer reads unescaped ids and URLs from. */
export interface LanCacheTitleRow {
  /** Global change sequence — the sync watermark. */
  seq: number
  kind: 'movie' | 'series' | 'anime'
  /** Absolute position in the daemon's catalog walk (popularity order). */
  rank: number
  item: unknown
}

export interface LanCacheTitlesResponse {
  rows: LanCacheTitleRow[]
  nextSince: number
  more: boolean
  total: number
}

export interface LanCacheTitlesRefreshResponse {
  /** All three are normal answers, not errors: a refresh inside the
   *  cooldown is 'throttled' with when to try again, and N devices asking
   *  at once produce one 'started' and N-1 'joined'. */
  state: 'started' | 'joined' | 'throttled'
  lastRefreshAt: number | null
  nextAllowedAt: number
}

export interface LanCacheStatusResponse {
  serverName: string
  version: string
  usedBytes: number
  budgetBytes: number
  itemCount: number
  /** Household title index freshness — absent on a daemon built before
   *  the title tier existed. */
  titles?: {
    counts: { movie: number; series: number; anime: number }
    lastRefreshAt: { movie: number | null; series: number | null; anime: number | null }
    crawling: boolean
  }
  /** Whether the CALLING device's own TorBox account is linked. */
  torboxLinked: boolean
  /** How many paired devices have linked an account — household total. */
  linkedDevices: number
  /** Streams being served right now — what update restarts wait on. */
  activeStreams: number
  // EVERYTHING BELOW IS OPTIONAL, and that is not laziness. A daemon
  // updates itself on its own schedule, so an app carrying these fields
  // will routinely be talking to a server built before they existed —
  // which answers /api/status without them. Typing them as required made
  // the app render `undefined` as a blank figure and silently omit the
  // controls that depend on them, with nothing to say why. Optional is the
  // truth, and it forces every reader to decide what an older server looks
  // like.

  /** What the CALLING device holds, charged the way the eviction planner
   *  charges it: to the fetcher, once, however many devices share it. */
  usedByMeBytes?: number
  /** The allocation this device is held to, or null when none is set and
   *  the whole-disk budget is the only bound. */
  quotaBytes?: number | null
  /** Whether the CALLER administers this server. Decided by the daemon
   *  from what it has on disk — never by anything the app sends. */
  isAdmin?: boolean
  /** True while nobody administers this server. ABSENT means the server
   *  predates administration entirely, which is a different thing from
   *  false and has to be shown differently: false means 'somebody already
   *  has it', absent means 'this server cannot be claimed at all yet'. */
  unclaimed?: boolean
  /** Jobs belonging to OTHER devices, as a count. Their titles are not
   *  sent: the queue would otherwise say what the household is watching to
   *  anyone paired, which is the hole entitlement closed on the catalog. */
  othersJobCount?: number
  updater: {
    channel: string
    enabled: boolean
    checkedAt: number
    latestSeen: string
    staged: string
    stagedAt: number
    lastError: string
  }
  jobs: Array<{
    contentKey: string
    /** The SERIES title. Two episodes of one show carry the same one, which
     *  is why season/episode below exist — without them a queue of episodes
     *  reads as a list of duplicates. */
    title: string
    state: string
    attempts: number
    progressBytes: number
    sizeBytes?: number
    resolution?: number
    /** Absent for films, and for any key that is not catalogId:season:episode. */
    season?: number
    episode?: number
    /** Why it is queued: 'watching' is the next episode of something
     *  somebody is partway through, 'prefetch' is from a watchlist. Absent
     *  on jobs queued before this existed. */
    reason?: 'watching' | 'prefetch'
    /** The device that queued it. Sent to the ADMIN only — every other
     *  caller sees just its own jobs, so its own name would say nothing. */
    ownerName?: string
    lastError?: string
  }>
}
