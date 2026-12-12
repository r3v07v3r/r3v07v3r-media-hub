// The single owner of the upstream connection to a debrid/streaming link.
// TorBox (like most debrid sources) caps concurrent connections per link —
// every other consumer that used to open its own connection to the same
// remote URL (ffmpeg's `-i`, the direct-mode Range proxy, embedded-subtitle
// extraction, thumbnail capture) now reads from the local chunk cache this
// module builds instead. A confirmed, reproduced bug motivated this: opening
// a second connection (extracting an embedded subtitle track) while a first
// was already live (video playing) either hung forever or evicted the live
// connection, which the <video> element's onError handler treats as fatal
// and closes the whole player mid-movie. Local disk reads never compete for
// that connection cap, no matter how many of them happen or how often ffmpeg
// restarts against them.
//
// Storage is a directory of fixed-size chunk files, not one big sparse file
// — avoids needing OS-level sparse-file/hole-punch APIs for eviction; a
// chunk that falls outside the retention window is just deleted. A chunk is
// only marked 'ready' after it's fully written and closed (never read while
// still being appended), so there's no Windows file-locking race between
// this module's writer and its own local server's reader.
//
// Three regions are pinned resident, not a pure FIFO window: the file's
// HEAD (container header/metadata — MKV's EBML/Segment/Tracks, or a
// faststart MP4's front-loaded moov) and TAIL (a non-faststart MP4's
// moov-at-end, or MKV's Cues-at-end — common on scene/P2P releases; a
// front-only design would regress these), plus a rolling window around
// every position currently being READ.
//
// One connection also means the readers have to take turns on it, and a
// turn has to END. An out-of-window read repositions the fetch to serve
// itself; left unbounded, it then keeps streaming sequentially from there
// until something else drags it back — a tail probe on a 4K episode pulled
// 340MB to EOF while the playhead sat at 33 seconds with an empty buffer,
// and playback starved to a stop. So a fill that is nobody's playhead is a
// bounded excursion: it gets EXCURSION_MAX_BYTES and then hands the
// connection back (see fillBudgetBytes). Reconnects are not free — 4-12s
// against TorBox — which is the whole reason the bound is on bytes rather
// than on repositioning more eagerly.
//
// That bound only holds while "who is the playhead" cannot be answered by
// the reader being served the detour. The adoption bar below
// (PLAYHEAD_MIN_SERVED_BYTES, 8MB) is smaller than one excursion budget
// (16MB), so a probe crosses it partway through its own excursion and, left
// unguarded, becomes the playhead every later fill is classified against —
// handing the connection straight back to itself, unbounded. See
// shouldAdoptAsPlayhead: a reader cannot be both the detour and the
// playhead.
//
// "Every position being read", not one global high-water mark. That
// high-water mark was a real, reproduced bug: it only ever moved FORWARD
// (Math.max), so the single incidental tail read every MKV demux does —
// ffmpeg (or Chromium) jumping to the Cues/SeekHead near EOF before
// playback even starts — permanently pinned the retention centre at the
// end of the file. From then on evictOutsideRetained() deleted chunks
// around the actual playhead as fast as the fill wrote them, so a title
// played for as long as the pinned 16MB head lasted (a few seconds) and
// then died: the reader's next chunk was gone, the fill kept re-fetching
// and losing it, and the local server eventually answered 502 mid-body —
// which the <video> element reports as a fatal error. Retaining a window
// around each LIVE reader instead means the position actually being played
// is never the one evicted, no matter what else reads the file.

import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import path from 'node:path'

import { assertPublicMediaUrl, defaultResolveHost, fetchMediaWithRetry } from './playback'
import { electronModule } from './electronModule'
import { logError } from './logger'
import { formatMegabytes, reportPreparation } from './playbackProgress'
import { readSettings } from './settingsStore'
import { assertCurrent, createSupersession } from './playbackSupersession'
import { effectiveCacheMode } from './preferences'
import type {
  CacheSessionMeta,
  CacheSourceRef,
  StreamCacheEntry
} from '../../shared/media-hub/types'

const CHUNK_BYTES = 4 * 1024 * 1024
const HEAD_BYTES = 16 * 1024 * 1024
const TAIL_BYTES = 4 * 1024 * 1024
const DEFAULT_BEHIND_SECONDS = 30
const DEFAULT_AHEAD_SECONDS = 300
/** Hard floor regardless of what the settings UI offers — see settingsStore.ts's streamCacheMaxGb. Computed from head+tail+behind+ahead at ~25Mbps with headroom for chunk-boundary rounding. */
export const MIN_CACHE_BYTES = 1.5 * 1024 * 1024 * 1024
const DISK_SAFETY_MARGIN_BYTES = 2 * 1024 * 1024 * 1024
/** Memory mode's own cap, in MB. RAM is not disk: MIN_CACHE_BYTES (1.5GB)
 *  is a sensible floor for a file on a drive and an unacceptable resident
 *  set for a desktop app, so the memory store is bounded separately and
 *  never clamped up to that floor. */
const MEMORY_CACHE_DEFAULT_MB = 512
const MEMORY_CACHE_MIN_MB = 256
const MEMORY_CACHE_MAX_MB = 4096
const DISK_CHECK_INTERVAL_MS = 15_000
/** How far past the current fill frontier a request can land before it's treated as "just wait a beat" rather than "reposition the whole fetch." */
const REPOSITION_THRESHOLD_BYTES = CHUNK_BYTES * 2
const CHUNK_WAIT_TIMEOUT_MS = 20_000
/** How much one connection must have actually streamed before its position
 *  is trusted as the fallback retention centre for when no reader is live
 *  at all. A container-metadata probe (MKV Cues near EOF, an MP4 moov)
 *  reads a few MB and disconnects; real playback streams continuously —
 *  this is what tells them apart, and it's why the old forward-only
 *  high-water mark (see the module header) can no longer be dragged to the
 *  end of the file by a probe. */
const PLAYHEAD_MIN_SERVED_BYTES = CHUNK_BYTES * 2
/** Same TorBox-connection-teardown grace delay as playbackSession.ts's closeDirectProxyBeforeTranscode — the local proxy/fetch closing doesn't guarantee the upstream fetch has actually torn down on TorBox's end yet. */
const RECONNECT_GRACE_MS = 500
/**
 * How much one out-of-window excursion may fetch before the single upstream
 * connection is handed back to the playhead. Sized to cover what the reads
 * that cause an excursion actually want — an MKV Cues/SeekHead block, a
 * non-faststart MP4's moov — which is the same order as HEAD_BYTES (16MB),
 * not the hundreds of megabytes an unbounded sequential fill will happily
 * keep pulling once it is already connected there.
 */
const EXCURSION_MAX_BYTES = CHUNK_BYTES * 4
/**
 * How far past the byte the playhead needs NEXT a fill may start and still
 * count as the playhead's own rather than an excursion.
 *
 * Deliberately not the retention ahead-window (300s — hundreds of MB at a
 * 4K bitrate): a probe landing anywhere inside that window would read as
 * the playhead's fill and could still run to EOF while the buffer in front
 * of the playhead drains, which is the whole failure this bound exists to
 * stop. This only has to cover a demuxer reading a little in front of the
 * render position; a real seek is identified by seekHint moving the
 * playhead first, not by landing near it.
 */
const PLAYHEAD_FILL_TOLERANCE_BYTES = CHUNK_BYTES * 8

/**
 * Where the whole chunk cache lives on disk. Defaults to
 * app.getPath('userData'), same as every other on-disk cache in this app
 * (subtitleCacheDir, the settings file) — but honors settingsStore.ts's
 * streamCacheDir override (e.g. a secondary drive with more free space)
 * when one is configured. Always nests a 'stream-cache' subfolder inside
 * whatever base directory this resolves to, so a user-chosen folder's
 * OTHER contents are never something this module reads, writes, or
 * deletes — only its own subfolder.
 */
/**
 * Electron resolved on use rather than at import — see logger.ts for the
 * full reasoning. Short version: a top-level electron import throws when
 * the binary is absent, taking down every module that transitively
 * mentions this one, and CI installs without that binary on purpose.
 * electronModule() is the guarded require: see electronModule.ts.
 */
function electron(): typeof import('electron') {
  return electronModule()
}

/** Where sessions live: the configured folder, or userData. Exported so
 *  the Downloads page can say which drive its space figure is about. */
export function cacheRootDir(): string {
  const configured = readSettings().streamCacheDir
  const base =
    typeof configured === 'string' && configured.trim()
      ? configured
      : electron().app.getPath('userData')
  return path.join(base, 'stream-cache')
}

// Take `root` explicitly rather than calling cacheRootDir() themselves:
// a StreamCache instance captures its own root ONCE per start() (see
// `cacheRoot` in the closure below) rather than re-reading the setting on
// every single file operation — if the person changes the configured
// folder mid-download, a session already in flight must keep writing to
// wherever it started, not split its chunks across two directories.
// Changing the folder only takes effect for the NEXT title played.
//
// The token is the only part of the path that ever comes from outside this
// module (play:stream hands one back from the renderer), and everything
// under it gets a recursive rm on delete. So it must be exactly the
// 64-hex shape start() mints, and the joined path must still sit directly
// inside root — a "../.." token would otherwise point the delete at any
// directory the user can write to.
export function sessionDir(root: string, token: string): string {
  if (!isSessionToken(token)) throw new Error('Invalid cache session token.')
  const resolvedRoot = path.resolve(root)
  const dir = path.resolve(resolvedRoot, token)
  if (path.dirname(dir) !== resolvedRoot) throw new Error('Invalid cache session token.')
  return dir
}

export function isSessionToken(token: unknown): token is string {
  return typeof token === 'string' && SESSION_TOKEN_RE.test(token)
}

function chunkFilePath(root: string, token: string, index: number): string {
  return path.join(sessionDir(root, token), `chunk-${index}.bin`)
}

function metaFilePath(root: string, token: string): string {
  return path.join(sessionDir(root, token), 'meta.json')
}

/**
 * Where a session's chunks physically live.
 *
 * Exists so "stream to memory only" is one swapped implementation rather
 * than a conditional at every I/O site. Everything else in this file —
 * the retention window, the fill loop, the range server — is written
 * against chunk indices and does not care which of these is underneath.
 */
interface ChunkStore {
  /** Whether chunks outlive the process. False for the memory store, and
   *  that single fact is what makes session reuse, chunk adoption, meta
   *  files and the Downloads listing all meaningless for it. */
  readonly persistent: boolean
  write(root: string, token: string, index: number, data: Buffer): Promise<void>
  read(root: string, token: string, index: number): Promise<Buffer>
  remove(root: string, token: string, index: number): Promise<void>
  /** Drops everything held for a token. A no-op on disk, where the whole
   *  session directory is removed at once elsewhere. */
  clear(token: string): void
}

const diskChunkStore: ChunkStore = {
  persistent: true,
  async write(root, token, index, data) {
    // Same refusal as read() below, and the one that matters more: an
    // empty token here writes the chunk into the cache root itself, where
    // no listing or cleanup ever looks (see STRAY_CHUNK_RE).
    if (!token) throw new Error('No cache session is open.')
    await fsp.mkdir(sessionDir(root, token), { recursive: true })
    const finalPath = chunkFilePath(root, token, index)
    const tmpPath = `${finalPath}.tmp`
    await fsp.writeFile(tmpPath, data)
    await fsp.rename(tmpPath, finalPath)
  },
  read(root, token, index) {
    // An empty token is never a legitimate read — it is what a session
    // becomes after stop(). Resolving it to a path would point at the
    // cache ROOT (root/chunk-N.bin), which is the ENOENT a stopped session's
    // still-draining reader used to log. Refuse it as such instead.
    if (!token) return Promise.reject(new Error('No cache session is open.'))
    return fsp.readFile(chunkFilePath(root, token, index))
  },
  async remove(root, token, index) {
    if (!token) return
    await fsp.unlink(chunkFilePath(root, token, index))
  },
  clear() {
    // Disk sessions are cleaned up by deleteCacheSession/pruneIdleSessions.
  }
}

/**
 * The "never store media on this machine" store. Nothing is written to
 * disk at any point — not chunks, not the meta file — so there is nothing
 * to delete afterwards and nothing to recover if the app dies mid-play.
 */
export function createMemoryChunkStore(): ChunkStore {
  const buffers = new Map<string, Buffer>()
  const keyFor = (token: string, index: number): string => `${token}:${index}`
  return {
    persistent: false,
    async write(_root, token, index, data) {
      // Copied rather than stored by reference. `data` arrives as a
      // subarray of runFill's rolling buffer, and a Buffer view keeps its
      // entire parent ArrayBuffer alive — retaining views here would pin
      // far more memory than the cap accounts for.
      buffers.set(keyFor(token, index), Buffer.from(data))
    },
    async read(_root, token, index) {
      const found = buffers.get(keyFor(token, index))
      if (!found) {
        // Shaped like a missing file so serveRange's existing
        // evicted-under-us recovery path handles it identically.
        const error = new Error('That part of the stream is no longer in memory.')
        throw error
      }
      return found
    },
    async remove(_root, token, index) {
      buffers.delete(keyFor(token, index))
    },
    clear(token) {
      const prefix = `${token}:`
      for (const existing of [...buffers.keys()]) {
        if (existing.startsWith(prefix)) buffers.delete(existing)
      }
    }
  }
}

/** Reads the person's storage choice. 'memory' keeps every byte in RAM;
 *  anything else (including an unset value) is the disk default. */
export function memoryModeEnabled(): boolean {
  try {
    // Through effectiveCacheMode, not the raw field: this is the function
    // that decides whether a byte reaches the disk, so it has to honour a
    // stream-only answer even though that answer lives in a different
    // setting. Reading cacheMode directly here was the gap that would have
    // made "stream only" a label on a checkbox.
    return effectiveCacheMode(readSettings()) === 'memory'
  } catch {
    return false
  }
}

/** The memory cap in bytes, clamped to a range that is actually sane for
 *  a resident set. */
export function memoryCacheMaxBytes(): number {
  let configured = MEMORY_CACHE_DEFAULT_MB
  try {
    const raw = Number(readSettings().memoryCacheMaxMb)
    if (Number.isFinite(raw) && raw > 0) configured = raw
  } catch {
    // Unreadable settings fall back to the default rather than failing.
  }
  const clamped = Math.min(MEMORY_CACHE_MAX_MB, Math.max(MEMORY_CACHE_MIN_MB, configured))
  return clamped * 1024 * 1024
}

interface StoredMeta extends CacheSessionMeta {
  totalBytes: number | null
  createdAt: number
}

/**
 * Identity of the CONTENT a cache session holds, as opposed to the session.
 *
 * The remote link cannot be the key: TorBox mints a fresh, expiring
 * `requestdl` URL every play, so the same film has a different URL every time.
 * The catalog id (plus season/episode for an episode) is stable, which is what
 * makes reuse possible at all. Title is the fallback for a session written
 * before a catalog id was recorded.
 */
export function cacheContentKey(meta: CacheSessionMeta | undefined): string {
  if (!meta) return ''
  const id = String(meta.catalogId || meta.title || '')
    .trim()
    .toLowerCase()
  if (!id) return ''
  return `${id}:${meta.seasonNumber ?? ''}:${meta.episodeNumber ?? ''}`
}

/**
 * Finds an existing session on disk holding the same content, so a replay
 * continues the download instead of starting a second copy.
 *
 * The bar for adopting one is deliberately high, because the failure mode of
 * getting it wrong is silent corruption — playing one film's bytes believing
 * they are another's. Two independent things must agree: the content key, and
 * the exact total byte length of the remote file. A different release of the
 * same title has a different length and is correctly rejected.
 *
 * Returns the session's directory name (its token), or '' when nothing matches.
 */
export async function findReusableSession(
  root: string,
  meta: CacheSessionMeta | undefined,
  remoteTotalBytes: number | null,
  excludeToken = ''
): Promise<string> {
  const key = cacheContentKey(meta)
  if (!key || remoteTotalBytes === null) return ''
  let entries: fs.Dirent[]
  try {
    entries = await fsp.readdir(root, { withFileTypes: true })
  } catch {
    return ''
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !SESSION_TOKEN_RE.test(entry.name)) continue
    if (entry.name === excludeToken) continue
    try {
      const stored = JSON.parse(
        await fsp.readFile(metaFilePath(root, entry.name), 'utf8')
      ) as StoredMeta
      if (stored.totalBytes !== remoteTotalBytes) continue
      if (cacheContentKey(stored) !== key) continue
      return entry.name
    } catch {
      // A session without readable meta cannot be identified, so it is not a
      // candidate. It stays on disk for pruneIdleSessions to deal with.
    }
  }
  return ''
}

export function chunkIndexForByte(byte: number, chunkBytes = CHUNK_BYTES): number {
  return Math.floor(byte / chunkBytes)
}

interface RangeReplyVerdict {
  /** Why the reply must NOT be written as chunk data, or null when it may. */
  problem: string | null
  /** The file length the reply declared, when it declared one. */
  total: number | null
}

/**
 * Whether a range fetch's reply is actually the bytes that were asked for.
 *
 * The fill used to check exactly one thing about a reply — that it had a
 * body — and then cut whatever arrived into 4MB chunks and marked each
 * one ready at the requested offset. Nothing forced those bytes to BE the
 * requested offset: a server that ignores the Range header and streams
 * from byte 0, a debrid link answering with a 200 error page after it
 * expired, or a 206 for a different file after a link refresh, all went to
 * disk as if they were the film. What the player then decoded was real
 * video data at the wrong position — frames referencing pictures that were
 * never sent, which is exactly the "blurry image jumping across the frame"
 * a person reported, with a clean-looking picture either side of it.
 *
 * A 200 is accepted only for a request from byte 0, where a whole-file
 * reply happens to be the same bytes. Pure, so the rules are testable
 * without a server: tests/streamCache.test.ts.
 */
export function inspectRangeReply(
  status: number,
  contentRange: string | null | undefined,
  requestedStart: number,
  knownTotal: number | null
): RangeReplyVerdict {
  if (status === 200) {
    return requestedStart === 0
      ? { problem: null, total: null }
      : {
          problem: `answered a request for bytes ${requestedStart}- with a whole-file 200`,
          total: null
        }
  }
  if (status !== 206) {
    return { problem: `answered with HTTP ${status} instead of partial content`, total: null }
  }
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(String(contentRange ?? '').trim())
  if (!match) {
    return {
      problem: `sent a 206 without a usable content-range (${contentRange || 'none'})`,
      total: null
    }
  }
  const start = Number(match[1])
  const total = match[3] === '*' ? null : Number(match[3])
  if (start !== requestedStart) {
    return { problem: `sent bytes from ${start} when ${requestedStart} was asked for`, total }
  }
  if (knownTotal !== null && total !== null && total !== knownTotal) {
    return {
      problem: `reported a ${total}-byte file where ${knownTotal} bytes were expected`,
      total
    }
  }
  return { problem: null, total }
}

interface RetentionParams {
  /** Every chunk index currently on disk — in fullRetention mode nothing is ever evicted, so the retained set is just this, verbatim. */
  presentChunkIndices: Iterable<number>
  fullRetention: boolean
  totalBytes: number | null
  /** Every position currently being read, in bytes — one per live reader,
   *  plus the last known playhead as a fallback centre (see the module
   *  header on why this is a set of positions and not one forward-only
   *  high-water mark). Each gets its own behind/ahead window; the retained
   *  set is their union with the pinned head/tail regions. */
  centerBytes: number[]
  behindSeconds: number
  aheadSeconds: number
  /** undefined when duration/totalBytes aren't known yet — falls back to a fixed chunk-count window rather than a time-based one. */
  bytesPerSecond: number | undefined
  headBytes?: number
  tailBytes?: number
  chunkBytes?: number
}

/**
 * Pure retention-window math, factored out of the StreamCache closure
 * specifically so it's unit-testable without mocking Electron's `app` (see
 * tests/streamCache.test.ts) — every other piece of this module needs a
 * real filesystem/HTTP server, but the "which chunks survive eviction"
 * decision itself doesn't, and it's the one part most worth pinning down
 * with real test cases (pinned regions never evicted, ahead-window shrinks
 * under pressure, etc.).
 */
export function computeRetainedChunkIndices(params: RetentionParams): Set<number> {
  const {
    presentChunkIndices,
    fullRetention,
    totalBytes,
    centerBytes,
    behindSeconds,
    aheadSeconds,
    bytesPerSecond,
    headBytes = HEAD_BYTES,
    tailBytes = TAIL_BYTES,
    chunkBytes = CHUNK_BYTES
  } = params
  if (fullRetention) return new Set(presentChunkIndices)

  const out = new Set<number>()

  const headCount = Math.ceil(headBytes / chunkBytes)
  for (let i = 0; i < headCount; i++) out.add(i)

  if (totalBytes) {
    const lastIndex = chunkIndexForByte(totalBytes - 1, chunkBytes)
    const tailCount = Math.ceil(tailBytes / chunkBytes)
    const first = Math.max(0, lastIndex - tailCount + 1)
    for (let i = first; i <= lastIndex; i++) out.add(i)
  }

  const behindBytes =
    bytesPerSecond !== undefined ? Math.floor(bytesPerSecond * behindSeconds) : chunkBytes * 4
  const aheadBytes =
    bytesPerSecond !== undefined ? Math.floor(bytesPerSecond * aheadSeconds) : chunkBytes * 32
  // One window per centre, unioned. Two readers (e.g. the <video> element
  // playing while ffmpeg's demuxer probes elsewhere in the container) are
  // both real positions someone is waiting on — keeping only one of them
  // means the other's next chunk is evicted out from under it.
  for (const centerByte of centerBytes) {
    const windowStart = Math.max(0, centerByte - behindBytes)
    const windowEnd = totalBytes
      ? Math.min(totalBytes - 1, centerByte + aheadBytes)
      : centerByte + aheadBytes
    for (
      let i = chunkIndexForByte(windowStart, chunkBytes);
      i <= chunkIndexForByte(windowEnd, chunkBytes);
      i++
    ) {
      out.add(i)
    }
  }

  return out
}

/**
 * How many bytes a fill starting at `targetByte` may pull before the single
 * upstream connection has to go back to the playhead. `null` means
 * unbounded — this fill IS the playhead's own.
 *
 * That one connection (a second is the bug this module exists to prevent —
 * see the module header) is shared by the playhead and by every incidental
 * reader: ffmpeg jumping to Matroska Cues near EOF for its own seek index,
 * a moov at the end of a non-faststart MP4, an embedded-subtitle pass.
 * reposition() hands the connection to whichever read missed most recently,
 * and before this bound existed the excursion then ran sequentially until
 * something else dragged it back. Captured from a real stall: serving a
 * tail probe on a 4K episode pulled 340MB straight to EOF while the
 * playhead sat at 33 seconds with nothing queued, which starved playback to
 * a stop. Four such excursions took 114 chunks of a 79-second window that
 * only ever delivered 26 chunks to the playhead.
 *
 * The reference point is `playheadFillByte` — the first byte the playhead
 * actually needs next (nextPlayheadFillByte), NOT the playhead's own
 * position. Those differ whenever the buffer in front of the playhead is
 * already partly cached, and using the position with a window wide enough
 * to cover that gap would readmit exactly what this bounds: a probe landing
 * anywhere in a 300-second ahead-window would read as the playhead's fill
 * and could still run to EOF while the playhead starved.
 *
 * `seekHint` moves the playhead synchronously before it repositions, so a
 * deliberate seek resolves to the byte it is about to need and stays
 * unbounded. Null means the playhead needs nothing right now (its window is
 * fully cached), so any fill is by definition somebody else's detour.
 *
 * One chunk of slack behind: a reader mid-chunk asks for the chunk it is
 * already inside, which floors to just below the byte it needs next.
 */
export function fillBudgetBytes({
  targetByte,
  playheadFillByte,
  toleranceBytes = PLAYHEAD_FILL_TOLERANCE_BYTES,
  excursionBytes = EXCURSION_MAX_BYTES,
  chunkBytes = CHUNK_BYTES
}: {
  targetByte: number
  playheadFillByte: number | null
  toleranceBytes?: number
  excursionBytes?: number
  chunkBytes?: number
}): number | null {
  if (playheadFillByte === null) return excursionBytes
  const windowStart = playheadFillByte - chunkBytes
  const windowEnd = playheadFillByte + toleranceBytes
  if (targetByte >= windowStart && targetByte <= windowEnd) return null
  return excursionBytes
}

/**
 * Whether a local-server connection that has streamed `servedBytes` should
 * be adopted as the fallback playhead (highWatermarkByte) — the retention
 * centre used when nothing is actively reading, and the reference every
 * fill is classified against.
 *
 * Two conditions, and the second is the one that has bitten twice:
 *
 * `servedBytes` alone is the original test (see PLAYHEAD_MIN_SERVED_BYTES):
 * a container-metadata probe reads a few MB and disconnects, real playback
 * streams continuously. But that bar (8MB) is smaller than one excursion
 * budget (16MB), so a probe being served a detour crosses it partway
 * through and becomes the playhead. Its next miss then resolves the
 * playhead from the value it just corrupted, classifies itself as the
 * playhead's own fill, and takes the single connection unbounded — exactly
 * the starvation fillBudgetBytes exists to prevent.
 *
 * So a reader the fill is currently treating as a detour is never the
 * playhead. It cannot be both. Raising the byte bar instead would only
 * delay this: a long enough read crosses any fixed threshold.
 */
export function shouldAdoptAsPlayhead({
  servedBytes,
  servingExcursion,
  minServedBytes = PLAYHEAD_MIN_SERVED_BYTES
}: {
  servedBytes: number
  servingExcursion: boolean
  minServedBytes?: number
}): boolean {
  if (servingExcursion) return false
  return servedBytes >= minServedBytes
}

// Tokens minted by THIS module's own crypto.randomBytes calls, currently
// backing a live session — the registry buildFfmpegArguments's guard checks
// against. Deliberately never satisfied by a bare shape/regex match alone:
// isOwnCacheUrl below requires the token to actually be registered here.
// This is the one boundary in this feature that touches the app's SSRF
// defense (see playback.ts's header comment) — a main-process-internal
// loopback handle StreamCache itself minted is a different trust boundary
// than the renderer-/TorBox-supplied strings that guard defends against,
// but the check still has to be for real, not just "looks like our URL."
const activeCacheTokens = new Set<string>()
/** Sessions warmSessionStart is writing into right now. Kept apart from
 *  activeCacheTokens, which also vouches for a token's loopback URL — a
 *  warming session has no server behind it — but spared by every sweep the
 *  same way, so a Clear or prune cannot remove the directory mid-write. */
const warmingTokens = new Set<string>()

// `?cached=1` is the thumbnail reader's mark — see serveRange's cachedOnly.
const OWN_CACHE_URL_RE = /^http:\/\/127\.0\.0\.1:\d+\/stream\/([a-f0-9]{64})(?:\?cached=1)?$/

// Same shape as the tokens minted above (crypto.randomBytes(32).toString
// ('hex')) — pruneIdleSessions/clearAllSessions both walk whatever
// directory the person has streamCacheDir pointed at, which (per the
// folder picker's own validation) can be ANY writable directory of their
// choosing, not necessarily one this app created from scratch. Without
// this check, a chosen folder that happens to already contain its own
// unrelated 'stream-cache' subfolder (someone else's data, a leftover
// from something else entirely) would have every child directory treated
// as a deletable session. Only ever touch entries that are actually
// shaped like a token this module would have minted.
const SESSION_TOKEN_RE = /^[a-f0-9]{64}$/
/**
 * A chunk file sitting directly in the cache ROOT rather than inside a
 * session directory. Never legitimate: it is what an empty token resolved
 * to before the disk store refused one (sessionDir(root, '') === root).
 * Builds before #153 wrote gigabytes of these — a stopped session's
 * still-draining fill landing its chunks at root/chunk-N.bin — and every
 * listing and cleanup here walks session directories only, so they were
 * invisible on the Downloads page and survived every Delete, Clear and
 * prune. Matched by exact shape for the same reason as SESSION_TOKEN_RE.
 */
const STRAY_CHUNK_RE = /^chunk-\d+\.bin(?:\.tmp)?$/

export function isOwnCacheUrl(url: unknown): boolean {
  const match = OWN_CACHE_URL_RE.exec(String(url))
  return Boolean(match && activeCacheTokens.has(match[1]))
}

interface StreamCacheStartResult {
  url: string
  totalBytes: number | null
  /** True when the configured cache size is large enough to eventually hold
   *  the whole file (cap is 0/unbounded, or >= totalBytes) — i.e. whether
   *  embedded-subtitle extraction will EVER become available for this
   *  title, regardless of whether the download has actually finished yet
   *  (see fullRetentionReady for that). The renderer uses this to grey out
   *  the "Embedded" subtitle menu upfront rather than only discovering it
   *  can't extract after the person has already clicked. */
  fullRetention: boolean
  /** Tier 1 only: the session's own manifest, as written when the bytes
   *  were first fetched. It knows things the caller replaying the session
   *  does not — which release these bytes ARE, for the Info panel — so the
   *  player snapshot reads from it rather than from the thinner metadata
   *  a local-cache candidate carries. */
  meta?: CacheSessionMeta
}

export interface StreamCache {
  start(
    remoteUrl: string,
    durationSeconds: number | undefined,
    maxBytes: number,
    meta?: CacheSessionMeta
  ): Promise<StreamCacheStartResult>
  /** Bare hex token of whatever session is currently loaded ('' when none) — lets the Downloads page's list/delete IPC handlers tell the live session apart from idle ones on disk (see listCacheSessions/deleteCacheSession below). */
  getActiveToken(): string
  /** Whether the bytes AROUND this playback position are probably on disk,
   *  by the file's average rate — an estimate, since a timestamp does not
   *  say which byte a seek lands on in a variable-bitrate file. Cheap
   *  enough to spare spawning a thumbnail mpv that would fail anyway; the
   *  guarantee that a thumbnail read never costs the film anything is
   *  serveRange's cachedOnly mode, not this. False whenever the answer
   *  cannot be estimated at all (no duration or length yet). */
  isPositionCached(seconds: number): boolean
  /** Whether every byte from about this playback position to the end of the
   *  file is already here — the moment the upstream connection has nothing
   *  left to do for this title. The next-episode prefetch waits for it, so
   *  warming the next file never takes bandwidth the film still needs. A
   *  couple of chunks before the estimated byte are included, since a
   *  timestamp only says roughly where a variable-bitrate file is. False
   *  while the length or rate is unknown. */
  isCachedToEnd(seconds: number): boolean
  /**
   * Supplies the media duration after start(), which is what the retention
   * window needs to convert its behind/ahead *seconds* into bytes.
   *
   * This exists because the duration now arrives later than it used to. ffprobe
   * ran against the remote link BEFORE the cache opened, so start() already had
   * a duration; mpv only reports one once it has opened the file, which is
   * after. Until this is called, bytesPerSecond() returns undefined and
   * computeRetainedChunkIndices falls back to its fixed chunk-count window
   * (see its `bytesPerSecond !== undefined` branches) — correct, just less
   * precisely sized, and only for the second or two before the file loads.
   *
   * Ignores anything that isn't a real positive number, so a live stream (mpv
   * reports no duration at all) simply leaves the fallback in place.
   */
  setDuration(durationSeconds: number | undefined): void
  /** Called before every ffmpeg restart (a seek/track/quality change) — proactively repositions the sequential fetch so the new position is ready by the time the restarted reader asks for it, instead of reacting only once the request itself lands. Best-effort/non-blocking by design. */
  seekHint(targetSeconds: number): void
  isOwnCacheUrl(url: string): boolean
  /** True once fullRetention mode (see start) has verified full byte-range coverage — the whole file is locally cached, so a single batched all-tracks subtitle extraction pass can run against it. */
  fullRetentionReady(): boolean
  /** Waits (bounded by timeoutMs) for fullRetentionReady() to become true, resolving true as soon as it does rather than only checking once. Resolves false immediately if this title was never in fullRetention mode to begin with. */
  waitForFullRetentionReady(timeoutMs: number): Promise<boolean>
  /** Aborts the fetch and closes the local server; chunk files stay on disk (see pruneIdleSessions for the actual cleanup backstop). */
  stop(): Promise<void>
  /** stop() + delete the session's chunk directory. */
  deleteSession(): Promise<void>
  /** Tier 1: open an already-complete session from disk, with no network.
   *  See startLocal's own comment for why this is separate from start(). */
  startLocal(
    sessionToken: string,
    durationSeconds: number | undefined,
    meta?: CacheSessionMeta
  ): Promise<StreamCacheStartResult>
  /** Re-reads the storage answer and applies it to the session already
   *  playing — see the implementation for why that cannot wait for the
   *  next start(). A no-op unless a disk session is running and the
   *  answer is now "stream only". */
  applyStoragePolicy(): Promise<void>
}

interface CreateStreamCacheOptions {
  fetchImpl?: typeof fetch
  resolveHost?: (host: string) => Promise<string[]>
  randomBytesImpl?: typeof crypto.randomBytes
}

type ChunkStatus = 'pending' | 'ready' | 'failed'

interface ChunkWaiter {
  resolve: (status: ChunkStatus) => void
}

export function createStreamCache({
  fetchImpl = globalThis.fetch,
  resolveHost = defaultResolveHost,
  randomBytesImpl = crypto.randomBytes
}: CreateStreamCacheOptions = {}): StreamCache {
  let token = ''
  // Captured once per start() — see sessionDir/chunkFilePath's own comment
  // on why this isn't just re-read from settings on every file operation.
  let cacheRoot = ''
  let server: http.Server | null = null
  let origin = ''
  let remoteUrl = ''
  let durationSeconds: number | undefined
  let totalBytes: number | null = null
  let maxBytes = MIN_CACHE_BYTES
  let fullRetention = false
  // Chosen per session in start(); every chunk read/write/evict goes
  // through it. Disk unless the person asked for memory-only playback.
  let store: ChunkStore = diskChunkStore
  let downloadComplete = false
  let behindSeconds = DEFAULT_BEHIND_SECONDS
  let aheadSeconds = DEFAULT_AHEAD_SECONDS
  // Bumped on every stop()/reposition — lets a superseded fill loop
  // recognize itself as stale instead of racing a newer one for the same
  // chunk files. The ordering is the point: bumped BEFORE the abort, so
  // the old loop's own catch block already sees the new generation when
  // it wakes up.
  let generation = 0
  let currentAbort: AbortController | null = null
  let fillFrontierByte = 0
  let highWatermarkByte = 0
  let diskCheckTimer: ReturnType<typeof setInterval> | undefined
  // One ticket per start()/startLocal(); the next one, or a stop(), makes
  // it stale. Every await in those two is followed by a check, so a start
  // that has been overtaken gives up instead of writing its title's state
  // over the session that replaced it — see playbackSupersession.ts.
  const starts = createSupersession()

  const chunks = new Map<number, ChunkStatus>()
  const waiters = new Map<number, ChunkWaiter[]>()
  // Where each live reader of the local server currently is, keyed by a
  // per-connection id (see serveRange). Every one of these is a retention
  // centre for as long as that connection is open, and the entry is
  // removed the moment it closes — which is what keeps an incidental
  // metadata probe from having any lasting effect on what's retained.
  const readerPositions = new Map<number, number>()
  let readerSequence = 0
  // Resolved once fullRetentionReady() actually becomes true (ready=true)
  // OR once it's known that it never will for this session — torn down
  // (a title change/stop) or downgraded out of fullRetention by disk
  // pressure (ready=false in both cases) — see waitForFullRetentionReady,
  // which playbackExtractSubtitle uses instead of failing immediately just
  // because the whole file hasn't finished caching yet. The bool param
  // matters: resolving every pending waiter as if it were a genuine
  // success, even during teardown, would let playbackExtractSubtitle
  // proceed against a session that's already gone or been replaced.
  let fullRetentionWaiters: Array<(ready: boolean) => void> = []

  /** The one place any of these waiters are ever resolved — keeps every call site honest about which outcome it's actually reporting. */
  function settleFullRetentionWaiters(ready: boolean): void {
    if (!fullRetentionWaiters.length) return
    const pending = fullRetentionWaiters
    fullRetentionWaiters = []
    for (const resolve of pending) resolve(ready)
  }

  function bytesPerSecond(): number | undefined {
    if (!durationSeconds || durationSeconds <= 0 || !totalBytes) return undefined
    return totalBytes / durationSeconds
  }

  // Lowest chunk index in [0, totalBytes) that ISN'T 'ready' yet, or null
  // if totalBytes is unknown or every chunk in range already is. Only ever
  // called right as a fill reaches EOF (not per-chunk), so the O(chunk
  // count) scan is fine. Shared by hasFullCoverage (is there a gap at
  // all) and runFill's own post-EOF continuation (where is the gap, so it
  // can be filled instead of left behind).
  function firstMissingChunkIndex(): number | null {
    if (totalBytes === null) return null
    const lastIndex = chunkIndexForByte(totalBytes - 1)
    for (let i = 0; i <= lastIndex; i++) {
      if (chunks.get(i) !== 'ready') return i
    }
    return null
  }

  // Whether EVERY chunk from byte 0 through totalBytes-1 is actually
  // 'ready' — not just "the most recent fill reached EOF". A seek that
  // aborts the initial front-to-back fill before it finishes, followed by
  // a later ranged fill that reaches EOF from its own (later) starting
  // point, must NOT be read as "the whole file is cached": the skipped
  // middle chunks are still missing.
  function hasFullCoverage(): boolean {
    return totalBytes !== null && firstMissingChunkIndex() === null
  }

  /** The ahead-window in bytes, by the same rule (and same no-duration
   *  fallback) computeRetainedChunkIndices uses — what's retained ahead of
   *  the playhead is exactly what counts as still being the playhead's own
   *  fill rather than an excursion. */
  function aheadWindowBytes(): number {
    const rate = bytesPerSecond()
    return rate !== undefined ? Math.floor(rate * aheadSeconds) : CHUNK_BYTES * 32
  }

  /**
   * The first byte at or after `fromByte` that isn't cached yet — what the
   * playhead needs next, and so both where a finished excursion hands the
   * connection back to and what fillBudgetBytes classifies against.
   *
   * `fromByte` is passed explicitly by an excursion rather than read from
   * highWatermarkByte, because an excursion's own reader can move that: a
   * probe served more than PLAYHEAD_MIN_SERVED_BYTES (8MB) — well inside a
   * 16MB excursion budget — is adopted by serveRange as the fallback
   * playhead. Resuming from a re-read of it would hand the connection
   * straight back to the probe and rebuild the starvation this bounds.
   *
   * The scan stops at the retention ahead-window unless the whole file is
   * being kept: past that edge evictOutsideRetained deletes chunks as fast
   * as the fill writes them, so aiming there spends a reconnect on bytes
   * that cannot survive, and the same gap would be chosen again on the next
   * resume. Null means the playhead's window is fully cached and there is
   * genuinely nothing to fetch for it — the connection parks until playback
   * advances far enough to miss, which is the correct idle state.
   */
  function nextPlayheadFillByte(fromByte: number = highWatermarkByte): number | null {
    if (totalBytes === null) return fromByte
    const lastIndex = chunkIndexForByte(totalBytes - 1)
    const windowEnd = fullRetention
      ? lastIndex
      : Math.min(lastIndex, chunkIndexForByte(fromByte + aheadWindowBytes()))
    for (let i = chunkIndexForByte(fromByte); i <= windowEnd; i++) {
      if (chunks.get(i) !== 'ready') return i * CHUNK_BYTES
    }
    // Only fullRetention has a stake in gaps outside the window — it is the
    // mode whose downloadComplete waits on whole-file coverage. In windowed
    // mode a gap out there is intentional (evicted), not work to chase.
    if (!fullRetention) return null
    const gap = firstMissingChunkIndex()
    return gap === null ? null : gap * CHUNK_BYTES
  }

  function notifyFullRetentionReady(): void {
    if (!fullRetention || !downloadComplete) return
    settleFullRetentionWaiters(true)
  }

  function byteForSeconds(seconds: number): number | undefined {
    const rate = bytesPerSecond()
    if (rate === undefined) return undefined
    return Math.max(0, Math.floor(seconds * rate))
  }

  function retainedChunkIndices(): Set<number> {
    return computeRetainedChunkIndices({
      presentChunkIndices: chunks.keys(),
      fullRetention,
      totalBytes,
      // highWatermarkByte is always a centre, not just a fallback for when
      // nothing is reading: seekHint() writes the intended NEW playhead
      // there while the OLD ffmpeg process is still connected and reading
      // the old position (the restart kills it moments later). Both have
      // to be retained across that handover, or the chunks being fetched
      // for the seek target are evicted before the restarted reader ever
      // asks for them — the exact failure seekHint itself exists to fix.
      centerBytes: [highWatermarkByte, ...readerPositions.values()],
      behindSeconds,
      aheadSeconds,
      bytesPerSecond: bytesPerSecond()
    })
  }

  async function evictOutsideRetained(): Promise<void> {
    if (fullRetention) return
    const retained = retainedChunkIndices()
    const toEvict: number[] = []
    for (const index of chunks.keys()) {
      if (!retained.has(index)) toEvict.push(index)
    }
    for (const index of toEvict) {
      chunks.delete(index)
      try {
        await store.remove(cacheRoot, token, index)
      } catch {
        // Already gone, or never fully written — either way, nothing to clean up.
      }
    }
  }

  /**
   * Shrinks the ahead-window (never the pinned regions or the behind-window
   * — rewind capability is worth more than look-ahead depth) when either
   * the configured cap or actual free disk space is under pressure. Called
   * proactively so playback degrades to a smaller buffer instead of pausing.
   */
  async function squeezeForPressure(): Promise<void> {
    const residentBytes = chunks.size * CHUNK_BYTES
    let freeBytes = Number.POSITIVE_INFINITY
    try {
      // Free disk space is not the constraint in memory mode — the
      // configured cap is the only limit that means anything there.
      if (!store.persistent) throw new Error('memory mode')
      const stat = await fsp.statfs(cacheRoot)
      freeBytes = stat.bavail * stat.bsize
    } catch {
      // statfs unsupported/unavailable on this platform — fall back to the
      // configured cap alone rather than blocking the feature entirely.
    }
    const lowOnDisk = freeBytes < DISK_SAFETY_MARGIN_BYTES
    // fullRetention (an unbounded/large-enough cap) means evictOutsideRetained
    // is normally a deliberate no-op — the whole point is to keep everything
    // for a later batched subtitle extraction. But that must never win over
    // actually running out of disk: with nothing ever evicted, a title
    // bigger than the free space left the fill downloading straight through
    // the safety margin with no way to reclaim space or even stop. Once
    // disk pressure hits, permanently drop out of fullRetention for this
    // session — the ordinary windowed retention below then evicts normally,
    // and fullRetentionReady() (fullRetention && downloadComplete) correctly
    // stops promising whole-file coverage, which this session can no longer
    // guarantee anyway.
    if (fullRetention && lowOnDisk) {
      fullRetention = false
      // Readiness is now provably impossible for this session — anyone
      // already waiting in waitForFullRetentionReady must find out right
      // now, not sit until their own (up to 20-minute) timeout expires
      // when the outcome is already known.
      settleFullRetentionWaiters(false)
      await evictOutsideRetained()
      return
    }
    const overCap = residentBytes > maxBytes
    if ((overCap || lowOnDisk) && aheadSeconds > 5) {
      // Never touched: pinned head/tail regions, or behindSeconds — rewind
      // capability is worth more than look-ahead depth, so ahead-window is
      // always the first (and only) thing shrunk under pressure. Resets to
      // the default on the next start() — this is a within-session
      // degrade, not a permanent regression.
      aheadSeconds = Math.max(5, Math.floor(aheadSeconds / 2))
      await evictOutsideRetained()
    }
  }

  function notifyWaiters(index: number, status: ChunkStatus): void {
    const list = waiters.get(index)
    if (!list) return
    waiters.delete(index)
    for (const w of list) w.resolve(status)
  }

  /**
   * Marks every chunk already on disk for the current session as ready.
   *
   * Only a file of exactly the expected size counts. A short chunk is a
   * half-written file from a session that was killed mid-write, and trusting it
   * would serve a hole in the middle of the film; leaving it unmarked means the
   * fill simply overwrites it. The final chunk is legitimately short, so its
   * expected size is computed from totalBytes rather than assumed.
   */
  async function adoptExistingChunks(): Promise<void> {
    if (totalBytes === null) return
    const lastIndex = chunkIndexForByte(totalBytes - 1)
    let files: string[]
    try {
      files = await fsp.readdir(sessionDir(cacheRoot, token))
    } catch {
      return
    }
    let adopted = 0
    for (const file of files) {
      const match = /^chunk-(\d+)\.bin$/.exec(file)
      if (!match) continue
      const index = Number(match[1])
      if (!Number.isInteger(index) || index < 0 || index > lastIndex) continue
      const expected = index === lastIndex ? totalBytes - index * CHUNK_BYTES : CHUNK_BYTES
      try {
        const stat = await fsp.stat(chunkFilePath(cacheRoot, token, index))
        if (stat.size !== expected) continue
      } catch {
        continue
      }
      chunks.set(index, 'ready')
      adopted += 1
    }
    if (adopted > 0) {
      reportPreparation(
        'buffer',
        `Reusing ${formatMegabytes(adopted * CHUNK_BYTES)} already downloaded`
      )
    }
  }

  function markChunk(index: number, status: ChunkStatus): void {
    chunks.set(index, status)
    notifyWaiters(index, status)
  }

  // Deliberately generation-agnostic: a chunk index is a content-addressed
  // byte position, ready under any generation's fill loop is still exactly
  // the bytes a caller waiting on that index wants — which generation
  // produced it doesn't matter. (Superseded-fetch detection lives inside
  // runFill itself, not here.)
  async function waitForChunk(index: number): Promise<ChunkStatus> {
    const existing = chunks.get(index)
    if (existing === 'ready' || existing === 'failed') return existing
    return new Promise<ChunkStatus>((resolve) => {
      const timer = setTimeout(() => {
        const list = waiters.get(index)
        if (list) {
          const i = list.findIndex((w) => w.resolve === resolveOnce)
          if (i >= 0) list.splice(i, 1)
        }
        resolve('failed')
      }, CHUNK_WAIT_TIMEOUT_MS)
      const resolveOnce = (status: ChunkStatus): void => {
        clearTimeout(timer)
        resolve(status)
      }
      const list = waiters.get(index) ?? []
      list.push({ resolve: resolveOnce })
      waiters.set(index, list)
    })
  }

  // Takes root/tok explicitly rather than reading the shared cacheRoot/
  // token closure vars itself — see runFill's own comment on why: a
  // superseded generation's in-flight write must land in (or be skippable
  // against) whatever session WAS active when IT started, never whatever
  // start()/reposition() has since reassigned those shared vars to.
  async function writeChunk(root: string, tok: string, index: number, data: Buffer): Promise<void> {
    await store.write(root, tok, index, data)
  }

  /**
   * Sequentially downloads from startByte onward, one connection, until
   * aborted (reposition/stop), EOF, or — for an excursion serving a read
   * that is nobody's playhead — `budgetBytes` written, at which point the
   * connection goes back to the playhead. Null budget is unbounded; see
   * fillBudgetBytes for which fills get which.
   */
  async function runFill(
    startByte: number,
    myGeneration: number,
    budgetBytes: number | null,
    /** Where the playhead was when this excursion was decided — see
     *  nextPlayheadFillByte on why it is captured rather than re-read.
     *  Unused by an unbounded fill, which never hands the connection on. */
    resumeFromByte = 0
  ): Promise<void> {
    const controller = new AbortController()
    currentAbort = controller
    let fetchedBytes = 0
    fillFrontierByte = startByte
    let index = chunkIndexForByte(startByte)
    // A mid-chunk start (a reposition landing inside an already-partially-
    // downloaded region) still re-fetches that whole chunk from its aligned
    // boundary — simpler than stitching partial chunk buffers, and the
    // redundant handful of KB is negligible against the connection saved.
    const alignedStart = index * CHUNK_BYTES
    // Captured once, right now — not re-read from the shared closure vars
    // at write time. abort() on generation change doesn't guarantee an
    // in-flight reader.read() rejects promptly: a stale read can resolve
    // with real data after start()/reposition() has already reassigned
    // token/cacheRoot/cleared chunks for a NEW session (flagged in review,
    // not something caught live — but a real race given read() isn't
    // rechecked against generation until it resolves). Every generation
    // check below re-verifies before touching shared state, and every
    // write uses THESE captured values so even a late-resolving stale
    // write can only ever land in the session it actually belongs to,
    // never silently corrupt whatever session is active by the time it
    // finally settles.
    const myToken = token
    const myCacheRoot = cacheRoot
    try {
      const headers: Record<string, string> = { Range: `bytes=${alignedStart}-` }
      const response = await fetchMediaWithRetry(
        remoteUrl,
        { headers, signal: controller.signal },
        fetchImpl,
        resolveHost
      )
      if (generation !== myGeneration) return
      // Refused BEFORE a byte of it is kept — see inspectRangeReply for what
      // used to happen to a reply that was not the bytes asked for. A
      // refused reply marks its first chunk failed, which is the same
      // outcome as a dropped connection: serveRange clears the mark and
      // refetches once, and only gives up if that fails too.
      const verdict = inspectRangeReply(
        response.status,
        response.headers.get('content-range'),
        alignedStart,
        totalBytes
      )
      if (verdict.problem) {
        logError(
          'streamCache:rangeReply',
          new Error(`Upstream ${verdict.problem} (asked for bytes=${alignedStart}-)`)
        )
        await response.body?.cancel().catch(() => {})
        if (generation !== myGeneration) return
        markChunk(index, 'failed')
        return
      }
      // A ranged reply declares the file's length. Learning it here covers
      // the session whose HEAD probe failed: without a total, serveRange
      // has no end-of-file condition at all (see its zero-byte guard).
      if (totalBytes === null && verdict.total !== null) totalBytes = verdict.total
      if (!response.body) return
      const reader = response.body.getReader()
      // Socket reads accumulate as a LIST of pieces and each 4MB chunk is
      // assembled with one concat. The single-Buffer accumulator this
      // replaces (`buffered = Buffer.concat([buffered, value])` per read)
      // re-allocated and copied everything already held on EVERY ~64KB
      // read — O(n²) per chunk, which at a debrid link's initial burst
      // speed is multiple GB/s of memcpy demand on the main thread, for
      // exactly the seconds the playback start is doing everything else
      // too. Measured symptom of that busy window: system-wide cursor
      // hitching while the overlay's low-level mouse hook waited on this
      // very thread.
      const pieces: Buffer[] = []
      let bufferedLength = 0
      let bytePos = alignedStart
      /** Removes exactly CHUNK_BYTES from the front of `pieces`, copying
       *  once. Callers guarantee bufferedLength >= CHUNK_BYTES. */
      const takeChunk = (): Buffer => {
        const parts: Buffer[] = []
        let need = CHUNK_BYTES
        while (need > 0) {
          const head = pieces[0]
          if (head.length <= need) {
            parts.push(head)
            pieces.shift()
            need -= head.length
          } else {
            parts.push(head.subarray(0, need))
            pieces[0] = head.subarray(need)
            need = 0
          }
        }
        bufferedLength -= CHUNK_BYTES
        return Buffer.concat(parts, CHUNK_BYTES)
      }
      for (;;) {
        if (generation !== myGeneration) return
        const { done, value } = await reader.read()
        if (generation !== myGeneration) return
        if (done) {
          if (bufferedLength > 0) {
            const tailEnd = index * CHUNK_BYTES + bufferedLength
            if (totalBytes !== null && tailEnd < totalBytes) {
              // The body ended before the file did. Writing what arrived
              // as a ready chunk would hand serveRange a short chunk in the
              // middle of the file — which it can neither serve past nor
              // recognise as an error — so this is a failed chunk, exactly
              // as a dropped connection would have been.
              logError(
                'streamCache:fill',
                new Error(`Upstream closed the body at byte ${tailEnd} of ${totalBytes}`)
              )
              pieces.length = 0
              bufferedLength = 0
              markChunk(index, 'failed')
            } else {
              // A short final chunk is what the END of a file looks like.
              // When nothing had told this session how long the file is,
              // this is the moment it finds out.
              if (totalBytes === null) totalBytes = tailEnd
              const tail = Buffer.concat(pieces, bufferedLength)
              pieces.length = 0
              bufferedLength = 0
              await writeChunk(myCacheRoot, myToken, index, tail)
              if (generation !== myGeneration) return
              markChunk(index, 'ready')
            }
          }
          if (hasFullCoverage()) {
            downloadComplete = true
            notifyFullRetentionReady()
            return
          }
          // An excursion that ran into EOF (a tail probe is already near
          // it) is still an excursion — the playhead gets the connection
          // back. The gap-chase below is completeness work for
          // fullRetention, and the playhead's own unbounded fill reaches
          // this same branch when it finishes, so nothing is lost by not
          // starting it from here.
          if (budgetBytes !== null) {
            resumePlayheadFill(myGeneration, resumeFromByte)
            return
          }
          // Reached EOF without full coverage — a seek aborted the
          // original front-to-back fill before it got here, so an earlier
          // range is still missing (that's exactly what hasFullCoverage
          // caught). Only worth chasing down in fullRetention mode: that's
          // the only case anything (whole-file subtitle extraction) is
          // actually waiting on full coverage ever being reached — for an
          // ordinary windowed cache, gaps outside the retention window are
          // intentional (evicted), not a bug to fix. Continuing under the
          // SAME generation (not through reposition(), which exists for
          // the abort-then-reconnect case — this fetch just completed
          // cleanly, nothing to wait out) means one more contiguous read
          // from the gap through EOF, which covers every later gap too
          // since a fill is sequential once started. If another seek
          // interrupts this pass, its own reposition() bumps generation
          // and this continuation naturally stops at the next check, same
          // as any other superseded fill.
          if (fullRetention) {
            const gapIndex = firstMissingChunkIndex()
            if (gapIndex !== null) {
              void runFill(gapIndex * CHUNK_BYTES, myGeneration, null)
            }
          }
          return
        }
        // A view, not a copy: the fetch stream allocates a fresh buffer per
        // read and never touches it again once handed over.
        pieces.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
        bufferedLength += value.byteLength
        bytePos += value.byteLength
        fillFrontierByte = bytePos
        while (bufferedLength >= CHUNK_BYTES) {
          if (generation !== myGeneration) return
          const chunkData = takeChunk()
          await writeChunk(myCacheRoot, myToken, index, chunkData)
          if (generation !== myGeneration) return
          markChunk(index, 'ready')
          await evictOutsideRetained()
          await squeezeForPressure()
          index += 1
          fetchedBytes += CHUNK_BYTES
          // The excursion has what it came for. Hand the one connection
          // back rather than letting a metadata probe keep streaming (it
          // would happily run to EOF) while the playhead waits on it.
          if (budgetBytes !== null && fetchedBytes >= budgetBytes) {
            resumePlayheadFill(myGeneration, resumeFromByte)
            return
          }
        }
      }
    } catch (error) {
      if (generation !== myGeneration) return
      if ((error as { name?: string } | undefined)?.name === 'AbortError') return
      logError('streamCache:fill', error)
      markChunk(index, 'failed')
    }
  }

  /**
   * Aborts whatever fetch is running, waits the TorBox teardown grace
   * delay, then starts a fresh fill at targetByte.
   *
   * Returns how that fill was classified — null for the playhead's own,
   * a byte budget for an excursion — so the caller in serveRange can tell
   * whether IT is the reader being served a detour. See the promotion
   * guard at the bottom of serveRange for why that matters.
   */
  async function reposition(
    targetByte: number,
    /** Supplied only by resumePlayheadFill, which already resolved the
     *  target against the pre-excursion playhead — re-deriving it here
     *  from a possibly-hijacked highWatermarkByte would classify the
     *  hand-back itself as another excursion and loop. */
    playheadOverride?: number
  ): Promise<number | null> {
    // Decided here, not at the call sites: every one of them is a read that
    // missed, and whether that read is the playhead or an incidental probe
    // is the same question in each. seekHint moves the playhead before it
    // calls this, so a deliberate seek reads as the playhead's own fill.
    //
    // Both reads of the playhead happen NOW, before any await and before
    // the excursion's own reader can be adopted as the fallback playhead
    // (serveRange does that at 8MB, inside a 16MB budget).
    const playheadByte = playheadOverride ?? highWatermarkByte
    const budgetBytes = fillBudgetBytes({
      targetByte,
      playheadFillByte: nextPlayheadFillByte(playheadByte)
    })
    const myGeneration = ++generation
    const hadOpenFetch = Boolean(currentAbort)
    currentAbort?.abort()
    currentAbort = null
    if (hadOpenFetch) await new Promise((resolve) => setTimeout(resolve, RECONNECT_GRACE_MS))
    if (generation !== myGeneration) return budgetBytes
    void runFill(targetByte, myGeneration, budgetBytes, playheadByte)
    return budgetBytes
  }

  /**
   * Ends a bounded excursion by pointing the one upstream connection back at
   * the playhead. Goes through reposition() so the TorBox teardown grace
   * delay is honoured exactly as it is for any other connection switch.
   *
   * Resolves the target from the playhead as it was when the excursion was
   * decided, so a probe that served enough to be adopted as the fallback
   * playhead mid-excursion cannot redirect the hand-back to itself.
   */
  function resumePlayheadFill(myGeneration: number, fromByte: number): void {
    if (generation !== myGeneration) return
    const target = nextPlayheadFillByte(fromByte)
    if (target === null) return
    void reposition(chunkIndexForByte(target) * CHUNK_BYTES, fromByte)
  }

  /**
   * Applies the storage answer to the session ALREADY playing.
   *
   * The store is chosen once, in start(), which meant somebody who turned
   * storage off halfway through a film had the REST of that film written to
   * their disk anyway. The promise was broken at the exact moment it was
   * being made, and the setting is most likely to be changed precisely when
   * somebody has noticed what is happening and wants it to stop.
   *
   * So the live session is swapped onto a memory store and what it has
   * already written is deleted. Playback continues: reads for those chunks
   * now miss, which is a case serveRange already recovers from by
   * refetching, the same as a chunk evicted under disk pressure.
   *
   * reposition() first, and that ordering matters — it bumps the generation
   * and aborts the open fetch, so a disk write already in flight cannot
   * land after the delete and quietly recreate the files just removed.
   */
  async function applyStoragePolicy(): Promise<void> {
    if (!token || !store.persistent || !memoryModeEnabled()) return
    const root = cacheRoot
    const previous = token
    store = createMemoryChunkStore()
    // THE LIMITS COME WITH THE STORE. maxBytes and fullRetention were set
    // for a session on a disk: a 10 GB cap is reasonable there and is not a
    // resident set anybody wants, and fullRetention makes
    // evictOutsideRetained a deliberate no-op — so a film smaller than the
    // disk cap would have been held whole, in RAM, with nothing allowed to
    // evict it. start() derives both from the store for exactly this
    // reason, and swapping the store without re-deriving them turned a
    // privacy setting into an out-of-memory bug.
    maxBytes = memoryCacheMaxBytes()
    fullRetention = false
    // Whole-file coverage is now provably impossible for this session, so
    // anyone waiting on it hears that at once instead of sitting out their
    // own timeout -- the same courtesy the disk-pressure downgrade pays.
    settleFullRetentionWaiters(false)
    await reposition(fillFrontierByte)
    await fsp.rm(sessionDir(root, previous), { recursive: true, force: true })
  }

  function isNearFillFrontier(byte: number): boolean {
    return (
      byte >= fillFrontierByte - CHUNK_BYTES &&
      byte <= fillFrontierByte + REPOSITION_THRESHOLD_BYTES
    )
  }

  async function fetchTotalBytes(): Promise<number | null> {
    try {
      const head = await fetchMediaWithRetry(remoteUrl, { method: 'HEAD' }, fetchImpl, resolveHost)
      const len = head.headers.get('content-length')
      if (len) return Number(len)
    } catch {
      // Some hosts reject HEAD — fall through to a tiny ranged GET below.
    }
    try {
      const ranged = await fetchMediaWithRetry(
        remoteUrl,
        { headers: { Range: 'bytes=0-0' } },
        fetchImpl,
        resolveHost
      )
      const contentRange = ranged.headers.get('content-range')
      const match = /\/(\d+)$/.exec(contentRange ?? '')
      if (match) return Number(match[1])
    } catch (error) {
      logError('streamCache:fetchTotalBytes', error)
    }
    return null
  }

  // Not generation-gated: a reposition this SAME request triggers (to fetch
  // the bytes it itself needs) must not look like this request being
  // superseded — only the client actually disconnecting (aborted.flag,
  // e.g. ffmpeg getting killed as part of a restart, or the <video>
  // element aborting its own pending request on a seek) ends this loop.
  /**
   * `cachedOnly` is the scrub-bar thumbnail's mode: serve what is on disk
   * and nothing else. A read it makes of bytes that are not there — and
   * which bytes an mpv seek touches (header, cues, the keyframe before the
   * target) cannot be predicted from a timestamp — ends the response
   * instead of repositioning the one upstream connection away from the
   * film. The capture fails fast and quietly; the playhead never notices.
   * Such a reader is also never adopted as the playhead.
   */
  async function serveRange(
    req: IncomingMessage,
    res: ServerResponse,
    cachedOnly = false
  ): Promise<void> {
    const rangeHeader = String(req.headers.range || '')
    const rangeMatch = /bytes=(\d+)-/.exec(rangeHeader)
    const startByte = rangeMatch ? Number(rangeMatch[1]) : 0
    // Captured once, the same way runFill captures its own — every read
    // below goes through THESE, never the live closure vars. stopInternal
    // clears `token` while a reader can still be draining, and a read
    // taken against the live value then resolved to the cache root with no
    // session directory at all: the 'stream-cache\chunk-N.bin' ENOENT in a
    // person's log, with no 64-hex token segment, is exactly that.
    const myToken = token
    const myCacheRoot = cacheRoot

    /**
     * Whether this connection's most recent miss was served as an excursion
     * — i.e. the fill it triggered was a detour, not the playhead's own.
     *
     * Reassigned on every miss rather than latched, so a connection that
     * genuinely becomes the playhead (a seek: seekHint moves the playhead
     * first, so its next miss classifies as the playhead's fill) clears
     * itself and can be adopted normally.
     *
     * Declared up here, above the entry miss, because that one counts too:
     * a probe whose very first request is served by an excursion can then
     * read the whole 16MB it just cached without missing again, crossing
     * the 8MB adoption bar with no later miss to mark it.
     */
    let servingExcursion = false
    if (cachedOnly && chunks.get(chunkIndexForByte(startByte)) !== 'ready') {
      // Before the header, so a status can still say it: not now.
      res.writeHead(503, { 'cache-control': 'no-store' })
      res.end()
      return
    }
    if (!chunks.has(chunkIndexForByte(startByte)) && !isNearFillFrontier(startByte)) {
      servingExcursion = (await reposition(chunkIndexForByte(startByte) * CHUNK_BYTES)) !== null
    }

    const totalLabel = totalBytes !== null ? String(totalBytes) : '*'
    res.writeHead(totalBytes !== null ? 206 : 200, {
      'content-type': 'application/octet-stream',
      'accept-ranges': 'bytes',
      'cache-control': 'no-store',
      'content-range': `bytes ${startByte}-${totalBytes !== null ? totalBytes - 1 : ''}/${totalLabel}`,
      // Declared so that a body which stops short is DETECTABLE. Without
      // it the reply is chunked, and an early end is a syntactically
      // complete body — mpv reads it as the end of the film and parks on
      // the last frame with nothing to say, which is how a title "stopped
      // at 80%" for someone with no line in the log to explain it.
      ...(totalBytes !== null ? { 'content-length': String(totalBytes - startByte) } : {})
    })

    let bytePos = startByte
    /**
     * Gives up on this response in the only way that is honest once the
     * header is out. A status code can no longer say anything (every
     * `writeHead(502)` that used to sit here was unreachable for that
     * reason — headers are sent on the first line of the body above), and
     * ending the body cleanly tells the player the film is over. Breaking
     * the connection instead is what ffmpeg's HTTP layer can act on: mpv
     * reconnects at its current byte offset and this server gets another
     * chance to have the bytes ready, and only a region that stays
     * unfillable ends playback, as an error rather than as a credits roll.
     */
    const abandon = (why: string): void => {
      logError(
        'streamCache:starved',
        new Error(`${why} at byte ${bytePos} (chunk ${chunkIndexForByte(bytePos)})`)
      )
      res.destroy()
    }

    let servedBytes = 0
    /** Which chunk index this connection has already re-fetched once after a
     *  failed read — see the readFile catch below. */
    let retriedIndex = -1
    const readerId = ++readerSequence
    const aborted = { flag: false }
    req.on('close', () => {
      aborted.flag = true
      // Dropped from the retention centres immediately, not only when the
      // loop below next wakes up — it can be parked in a 20s waitForChunk,
      // and a closed connection's position must not keep chunks pinned
      // (or, worse, keep dragging the window away from a live reader).
      readerPositions.delete(readerId)
    })
    try {
      while (!aborted.flag) {
        // This connection's own window, kept alive for exactly as long as
        // it is — see retainedChunkIndices.
        readerPositions.set(readerId, bytePos)
        const index = chunkIndexForByte(bytePos)
        if (totalBytes !== null && bytePos >= totalBytes) {
          res.end()
          return
        }
        let status = chunks.get(index)
        if (cachedOnly && status !== 'ready') {
          // The thumbnail reader ran off the end of what is on disk. Quiet:
          // it is the expected outcome of hovering ahead of the download.
          res.destroy()
          return
        }
        if (status === undefined) {
          if (!isNearFillFrontier(bytePos)) {
            servingExcursion = (await reposition(index * CHUNK_BYTES)) !== null
          }
          status = await waitForChunk(index)
        } else if (status === 'pending') {
          status = await waitForChunk(index)
        }
        if (status === 'failed' && !aborted.flag) {
          // A 'failed' mark is sticky (waitForChunk returns it instantly),
          // so a single transient upstream error — one dropped connection,
          // one 20s wait that just missed — used to poison that byte range
          // for the rest of the session: every later read of it hard-failed
          // the stream even though a retry would have succeeded. Clear the
          // mark and genuinely refetch once before giving up.
          chunks.delete(index)
          servingExcursion = (await reposition(index * CHUNK_BYTES)) !== null
          status = await waitForChunk(index)
        }
        if (aborted.flag) {
          res.end()
          return
        }
        if (status !== 'ready') {
          // Genuinely stuck (fetch failing repeatedly for this region) —
          // surface as a real error rather than hanging the client forever.
          abandon('No bytes could be fetched for the region being played')
          return
        }
        // The session this reader belongs to has been stopped (or replaced
        // by start()'s own stopInternal) while it was parked in a wait
        // above. Nothing it could serve now would be this session's bytes.
        // Quiet, because it is the ordinary wake of a stop, not a fault.
        if (token !== myToken) {
          res.destroy()
          return
        }
        const chunkStartByte = index * CHUNK_BYTES
        const offsetInChunk = bytePos - chunkStartByte
        let data: Buffer
        try {
          data = await store.read(myCacheRoot, myToken, index)
        } catch (error) {
          logError('streamCache:readChunk', error)
          // This chunk was 'ready' a moment ago, so the file went away
          // under us — an eviction landing between the check and the read.
          // Refetching once is far better than failing the stream: a 502
          // here is fatal to the <video> element, and the bytes are
          // trivially re-obtainable. Bounded to one retry per position so a
          // genuinely unreadable cache still fails instead of spinning.
          if (retriedIndex !== index) {
            retriedIndex = index
            chunks.delete(index)
            servingExcursion = (await reposition(index * CHUNK_BYTES)) !== null
            continue
          }
          abandon('A cached chunk could not be read back, twice')
          return
        }
        const slice = offsetInChunk > 0 ? data.subarray(offsetInChunk) : data
        if (slice.length === 0) {
          // A ready chunk with nothing at this offset is a chunk shorter
          // than the position being read. With the file's length known that
          // is a truncated chunk, and serving it would loop here forever,
          // writing nothing and never advancing. Without a known length it
          // is simply the end of the file — the only end-of-file this loop
          // has when no HEAD or ranged reply ever declared a total.
          if (totalBytes !== null && bytePos < totalBytes) {
            abandon('A cached chunk is shorter than the file needs it to be')
            return
          }
          res.end()
          return
        }
        const canContinue = res.write(slice)
        bytePos = chunkStartByte + data.length
        servedBytes += slice.length
        // The fallback centre for when nothing is reading at all (between
        // an ffmpeg restart's kill and reconnect, or between two of
        // Chromium's own connections). Only adopted from a connection that
        // has actually streamed a real amount, so a container-metadata
        // probe — which reads a few MB near EOF and disconnects — can't
        // leave the retention centre stranded at the end of the file the
        // way the old forward-only high-water mark did.
        if (!cachedOnly && shouldAdoptAsPlayhead({ servedBytes, servingExcursion })) {
          highWatermarkByte = bytePos
        }
        if (!canContinue) {
          await new Promise<void>((resolve) => res.once('drain', () => resolve()))
        }
      }
      res.end()
    } finally {
      readerPositions.delete(readerId)
    }
  }

  async function listen(): Promise<void> {
    if (server) return
    server = http.createServer((req, res) => {
      const match = /^\/stream\/([a-f0-9]{64})$/.exec(
        new URL(req.url ?? '', 'http://127.0.0.1').pathname
      )
      if (!match || match[1] !== token || !['GET', 'HEAD'].includes(req.method ?? '')) {
        res.writeHead(404, { 'cache-control': 'no-store' })
        res.end()
        return
      }
      if (req.method === 'HEAD') {
        res.writeHead(totalBytes !== null ? 200 : 204, {
          'accept-ranges': 'bytes',
          ...(totalBytes !== null ? { 'content-length': String(totalBytes) } : {})
        })
        res.end()
        return
      }
      const cachedOnly =
        new URL(req.url ?? '', 'http://127.0.0.1').searchParams.get('cached') === '1'
      serveRange(req, res, cachedOnly).catch((error) => {
        logError('streamCache:serve', error)
        // Before the header: a status the client can act on. After it: the
        // only honest signal left is a broken transfer — see abandon().
        if (res.headersSent) {
          res.destroy()
          return
        }
        res.writeHead(502, { 'cache-control': 'no-store' })
        res.end()
      })
    })
    await new Promise<void>((resolve, reject) => {
      const activeServer = server as http.Server
      activeServer.once('error', reject)
      activeServer.listen(0, '127.0.0.1', () => {
        activeServer.off('error', reject)
        const address = activeServer.address()
        const port = typeof address === 'object' && address ? address.port : 0
        origin = `http://127.0.0.1:${port}`
        resolve()
      })
    })
  }

  // Takes root/tok explicitly, same reasoning as writeChunk above — called
  // fire-and-forget from start() right after cacheRoot/token are assigned
  // for the new session, so a late-resolving call from a superseded
  // generation must still only ever touch the session it was minted for.
  async function writeMeta(
    meta: CacheSessionMeta | undefined,
    root: string,
    forToken: string
  ): Promise<void> {
    if (!meta) return
    try {
      await fsp.mkdir(sessionDir(root, forToken), { recursive: true })
      const stored: StoredMeta = { ...meta, totalBytes, createdAt: Date.now() }
      await fsp.writeFile(metaFilePath(root, forToken), JSON.stringify(stored))
    } catch (error) {
      logError('streamCache:writeMeta', error)
    }
  }

  /**
   * Opens an already-complete session straight from disk — tier 1.
   *
   * No remote URL, no assertPublicMediaUrl, no fetch, no fill loop: every
   * byte is already here, so this plays with the network unplugged. That
   * is the whole reason tier 1 exists ahead of everything else.
   *
   * fullRetention is forced on, which is what stops evictOutsideRetained
   * deleting chunks of a file we deliberately hold complete. Only ever
   * called for a session findLocalCacheCandidate reported `complete`.
   */
  async function startLocal(
    sessionToken: string,
    inputDurationSeconds: number | undefined,
    meta?: CacheSessionMeta
  ): Promise<StreamCacheStartResult> {
    if (!isSessionToken(sessionToken)) throw new Error('Invalid cache session token.')
    const current = starts.take()
    await stopInternal(false)
    assertCurrent(current)
    // Read and check the session's meta BEFORE adopting its token: if the
    // token named no real session, nothing (deleteSession included) must
    // ever act on it.
    const localRoot = cacheRootDir()
    const stored = JSON.parse(
      await fsp.readFile(metaFilePath(localRoot, sessionToken), 'utf8')
    ) as StoredMeta
    assertCurrent(current)
    if (stored.totalBytes === null) throw new Error('That cached copy has no recorded length.')
    // Always the disk store: a memory session cannot have survived to be
    // adopted, so a local candidate is by definition on disk.
    store = diskChunkStore
    token = sessionToken
    activeCacheTokens.add(token)
    cacheRoot = localRoot
    remoteUrl = ''
    durationSeconds = inputDurationSeconds
    maxBytes = Number.POSITIVE_INFINITY
    downloadComplete = true
    behindSeconds = DEFAULT_BEHIND_SECONDS
    aheadSeconds = DEFAULT_AHEAD_SECONDS
    chunks.clear()
    waiters.clear()
    readerPositions.clear()

    await listen()
    assertCurrent(current)

    totalBytes = stored.totalBytes

    await adoptExistingChunks()
    assertCurrent(current)
    // Everything is present by contract, so the fill frontier is the end of
    // the file — serveRange's isNearFillFrontier checks must not think
    // there is a download still catching up.
    fillFrontierByte = totalBytes
    highWatermarkByte = totalBytes
    fullRetention = true
    settleFullRetentionWaiters(true)
    generation += 1
    // Refresh the meta so the session's own record stays current (an
    // adopted session keeps its original sourceRef and resolution).
    void writeMeta({ ...stored, ...meta }, cacheRoot, token)

    reportPreparation('buffer', 'Playing from this computer — already downloaded')
    return { url: `${origin}/stream/${token}`, totalBytes, fullRetention: true, meta: stored }
  }

  async function start(
    inputRemoteUrl: string,
    inputDurationSeconds: number | undefined,
    inputMaxBytes: number,
    meta?: CacheSessionMeta
  ): Promise<StreamCacheStartResult> {
    const current = starts.take()
    await assertPublicMediaUrl(inputRemoteUrl, resolveHost)
    assertCurrent(current)
    await stopInternal(false)
    assertCurrent(current)
    // Chosen before anything else in the session exists, because it
    // decides whether half the machinery below (reuse, adoption, the meta
    // file) applies at all.
    store = memoryModeEnabled() ? createMemoryChunkStore() : diskChunkStore
    token = randomBytesImpl(32).toString('hex')
    activeCacheTokens.add(token)
    // Captured once here, not re-read per file operation — see
    // sessionDir/chunkFilePath's own comment.
    cacheRoot = cacheRootDir()
    remoteUrl = inputRemoteUrl
    durationSeconds = inputDurationSeconds
    // 0 from the settings UI means "unbounded/drive-limited" — represented
    // as Infinity here (not clamped to the floor) so squeezeForPressure's
    // cap comparison and the fullRetention check below both read naturally;
    // only actual free-disk-space pressure ever squeezes an unbounded cache.
    maxBytes = !store.persistent
      ? // Memory mode ignores both the disk cap and MIN_CACHE_BYTES: a
        // 1.5GB floor is reasonable for a file on a drive and is not a
        // resident set anyone wants. Never unbounded, for the same reason.
        memoryCacheMaxBytes()
      : inputMaxBytes === 0
        ? Number.POSITIVE_INFINITY
        : Math.max(MIN_CACHE_BYTES, inputMaxBytes)
    downloadComplete = false
    behindSeconds = DEFAULT_BEHIND_SECONDS
    aheadSeconds = DEFAULT_AHEAD_SECONDS
    fillFrontierByte = 0
    highWatermarkByte = 0
    chunks.clear()
    waiters.clear()
    readerPositions.clear()

    await listen()
    assertCurrent(current)
    reportPreparation('connect', 'Connecting to the source')
    const fetchedTotal = await fetchTotalBytes()
    assertCurrent(current)
    totalBytes = fetchedTotal

    // REUSE AN EXISTING CACHE FOR THIS CONTENT, if there is one.
    //
    // Without this, replaying a title downloaded a second full copy while the
    // first sat on disk beside it. stopPlayback deliberately KEEPS the cache
    // for "a likely near-term resume", and the Downloads page lists it, but
    // nothing ever read it back — the retention had no consumer.
    //
    // Adoption is gated on two independent things agreeing (see
    // findReusableSession): the content key, and the exact total byte length of
    // the remote file. Length is what makes this safe rather than merely
    // convenient — a different release of the same title is a different length
    // and is rejected, so the cache cannot be crossed with the wrong bytes.
    // Both of these are disk-only by nature: there is no previous memory
    // session to find (the Map died with the last one) and nothing on disk
    // for a meta file to describe. Skipping them is also what keeps the
    // promise — memory mode must not write anything, including metadata.
    if (store.persistent) {
      const reusableToken = await findReusableSession(cacheRoot, meta, totalBytes, token)
      assertCurrent(current)
      if (reusableToken) {
        activeCacheTokens.delete(token)
        token = reusableToken
        activeCacheTokens.add(token)
        await adoptExistingChunks()
        assertCurrent(current)
      }
    }

    // A memory session can never hold a whole film, so full retention is
    // off by construction. The renderer already greys out the "Embedded"
    // subtitle option from this flag, so that follows automatically.
    fullRetention = store.persistent && totalBytes !== null && maxBytes >= totalBytes
    if (store.persistent) void writeMeta(meta, cacheRoot, token)

    const myGeneration = ++generation
    // Start at the first byte NOT already on disk. The fill is sequential from
    // there, and the existing gap-chase (see runFill's fullRetention branch)
    // picks up anything further along, so a resumed title downloads only what
    // it is missing.
    const firstGap = firstMissingChunkIndex()
    // Unbounded, explicitly: this is the fill the playhead is about to read
    // from, whatever highWatermarkByte happens to say on a resumed session.
    void runFill(firstGap === null ? 0 : firstGap * CHUNK_BYTES, myGeneration, null)
    // Wait for at least the first chunk so mpv's very first read from the
    // local server doesn't land on nothing.
    //
    // On a slow link that first 4MB is a real wait with nothing else to
    // show for it, so it's reported as it fills (fillFrontierByte is the
    // live download position) rather than as one silent pause.
    const firstChunk = waitForChunk(0)
    const fillTicker = setInterval(() => {
      reportPreparation(
        'buffer',
        `Downloading the start of the file — ${formatMegabytes(Math.min(fillFrontierByte, CHUNK_BYTES))} of ${formatMegabytes(CHUNK_BYTES)}`
      )
    }, 700)
    fillTicker.unref?.()
    try {
      await firstChunk
    } finally {
      clearInterval(fillTicker)
    }
    // A stop or a newer start while the first chunk was coming: the token
    // in hand has been revoked, and handing it to the player is what used to
    // end in "Playback requires a valid HTTPS media URL".
    assertCurrent(current)

    if (diskCheckTimer) clearInterval(diskCheckTimer)
    diskCheckTimer = setInterval(() => {
      void squeezeForPressure()
    }, DISK_CHECK_INTERVAL_MS)

    return { url: `${origin}/stream/${token}`, totalBytes, fullRetention }
  }

  function seekHint(targetSeconds: number): void {
    const targetByte = byteForSeconds(targetSeconds)
    if (targetByte === undefined) return
    // Move the retention window's center to the intended new playhead
    // RIGHT NOW, synchronously — not only once ffmpeg's restarted process
    // eventually issues a request that lands in serveRange. Without this,
    // chunks runFill downloads at the new target get deleted by
    // evictOutsideRetained() (still centered on the OLD position, since
    // nothing told it the playhead is about to move) almost as fast as
    // they're written. Found live: seeking forward played video but lost
    // audio — video kept retrying its way to a chunk that survived just
    // long enough, audio apparently didn't. Deliberately NOT done inside
    // reposition() itself: that function also runs for incidental
    // out-of-window reads (e.g. ffmpeg jumping to read Matroska Cues near
    // EOF for its OWN seek-index purposes) that are not the real playhead
    // and must not drag the retention window away from it.
    highWatermarkByte = targetByte
    if (chunks.get(chunkIndexForByte(targetByte)) === 'ready') return
    if (isNearFillFrontier(targetByte)) return
    void reposition(chunkIndexForByte(targetByte) * CHUNK_BYTES)
  }

  function fullRetentionReady(): boolean {
    return fullRetention && downloadComplete
  }

  /**
   * Waits for fullRetentionReady() to become true, up to timeoutMs, instead
   * of the caller failing immediately just because the whole file hasn't
   * finished caching yet. playbackExtractSubtitle uses this rather than
   * checking fullRetentionReady() once and giving up — the renderer already
   * shows a real "Extracting… this can take a while" busy state for the
   * whole duration of that call, so waiting here (bounded) turns what used
   * to be an immediate, misleading "no subtitle data was found" error into
   * the same wait the person already expects, or a real failure only if
   * caching genuinely never finishes (a small/capped cache, or a title too
   * big to ever qualify for fullRetention at all).
   */
  function waitForFullRetentionReady(timeoutMs: number): Promise<boolean> {
    if (fullRetentionReady()) return Promise.resolve(true)
    if (!fullRetention) return Promise.resolve(false)
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        const i = fullRetentionWaiters.indexOf(resolveWith)
        if (i >= 0) fullRetentionWaiters.splice(i, 1)
        resolve(fullRetentionReady())
      }, timeoutMs)
      // `ready` here is exactly what settleFullRetentionWaiters passed —
      // true only from notifyFullRetentionReady's genuine success path;
      // false from teardown (title changed/stopped) or a disk-pressure
      // downgrade out of fullRetention, both of which mean this session
      // will never become ready and the caller must not proceed as if it
      // had (see settleFullRetentionWaiters' own comment).
      const resolveWith = (ready: boolean): void => {
        clearTimeout(timer)
        resolve(ready)
      }
      fullRetentionWaiters.push(resolveWith)
    })
  }

  async function stopInternal(closeServer: boolean): Promise<void> {
    generation += 1
    currentAbort?.abort()
    currentAbort = null
    // This session's readers are no longer anything to retain around —
    // whatever is still draining belongs to a session that's ending.
    readerPositions.clear()
    if (diskCheckTimer) {
      clearInterval(diskCheckTimer)
      diskCheckTimer = undefined
    }
    // Nobody waiting on THIS (now-ending) session's full-retention state
    // should hang until their own timeout — and it must resolve as NOT
    // ready: the session this waiter cares about is gone (title changed)
    // or about to be (stop()), so proceeding as if it had actually
    // finished caching would mean extracting against activeCacheUrl/track
    // state that's already been cleared or replaced by the next title.
    settleFullRetentionWaiters(false)
    // A memory session ends when playback does — there is no "keep it for
    // a likely resume" for something that only ever existed in RAM, and
    // holding it would be both a leak and a broken promise.
    if (token && !store.persistent) store.clear(token)
    if (token) activeCacheTokens.delete(token)
    // Cleared here, not just removed from activeCacheTokens above —
    // getActiveToken() otherwise kept reporting this now-stopped session as
    // the active one forever (until the next start() happened to overwrite
    // it), which made listCacheSessions() mislabel a title that was merely
    // closed-but-kept-for-resume as "Playing now" and made the Downloads
    // page's delete handler refuse to delete it. Safe to clear
    // unconditionally: start()'s own stopInternal(false) call immediately
    // reassigns token on the very next line, so this is never observably
    // empty there — only a real stop()/deleteSession() (closeServer: true,
    // no follow-up start()) leaves it cleared.
    token = ''
    if (closeServer && server) {
      const active = server
      server = null
      origin = ''
      await new Promise<void>((resolve) => active.close(() => resolve()))
    }
  }

  async function stop(): Promise<void> {
    // Before the teardown: a start() waiting on the network must already
    // see itself overtaken when it wakes.
    starts.supersede()
    await stopInternal(true)
  }

  async function deleteSession(): Promise<void> {
    let dir = ''
    try {
      dir = token ? sessionDir(cacheRoot, token) : ''
    } catch (error) {
      // Not a session this module could have created: stop it, delete nothing.
      logError('streamCache:deleteSession', error)
    }
    await stop()
    if (dir) {
      try {
        await fsp.rm(dir, { recursive: true, force: true })
      } catch (error) {
        logError('streamCache:deleteSession', error)
      }
    }
  }

  return {
    start,
    getActiveToken: () => token,
    isPositionCached: (seconds) => {
      const rate = bytesPerSecond()
      if (!token || !rate || !Number.isFinite(seconds) || seconds < 0) return false
      return chunks.get(chunkIndexForByte(Math.floor(seconds * rate))) === 'ready'
    },
    isCachedToEnd: (seconds) => {
      if (!token || totalBytes === null) return false
      if (downloadComplete) return true
      const rate = bytesPerSecond()
      if (!rate || !Number.isFinite(seconds) || seconds < 0) return false
      const from = Math.max(0, chunkIndexForByte(Math.floor(seconds * rate)) - 2)
      const last = chunkIndexForByte(totalBytes - 1)
      for (let i = from; i <= last; i++) {
        if (chunks.get(i) !== 'ready') return false
      }
      return true
    },
    setDuration: (value: number | undefined) => {
      const seconds = Number(value)
      if (Number.isFinite(seconds) && seconds > 0) durationSeconds = seconds
    },
    seekHint,
    isOwnCacheUrl,
    fullRetentionReady,
    waitForFullRetentionReady,
    stop,
    deleteSession,
    startLocal,
    applyStoragePolicy
  }
}

/** What warmSessionStart did, for the log and the measurement. */
export interface WarmSessionResult {
  /** The session directory written into ('' when nothing was). */
  token: string
  totalBytes: number | null
  /** Chunks fetched by this call; chunks already on disk are not counted. */
  chunksWritten: number
  /** Why nothing (more) was fetched, when that is the answer. */
  skipped?: 'memory-mode' | 'no-length' | 'already-cached' | 'cancelled'
}

interface WarmSessionOptions {
  /** How much of the front of the file to fetch: the container header and
   *  the first seconds of picture, which is what the player reads before
   *  it shows a frame. Rounded up to whole chunks. */
  headBytes: number
  /** Also fetch the last chunk — an MKV's Cues or a non-faststart MP4's moov
   *  live there, and the player reads them while opening. */
  tail: boolean
  /** Checked between chunks: false stops the warm-up where it is, keeping
   *  what has been written. */
  proceed: () => boolean
  signal: AbortSignal
  fetchImpl?: typeof fetch
  resolveHost?: (host: string) => Promise<string[]>
  randomBytesImpl?: typeof crypto.randomBytes
}

/**
 * Fetches the first and last chunks of a file into a cache session of its
 * own on disk, ahead of anyone playing it — the next-episode prefetch.
 *
 * Nothing here touches the playing session: there is one StreamCache and one
 * upstream connection for the film on screen, and this writes a separate
 * session directory with its own token over its own connection to a
 * different link. What makes the bytes useful is the reuse path that already
 * exists. The manifest is the one play:stream would write (same content key,
 * same release, same length), so when the episode is played its
 * StreamCache.start finds this session through findReusableSession, adopts
 * the chunks, and the first read the player makes is served from disk. When
 * a session for the same content and length is already on disk it is warmed
 * in place rather than duplicated, so the two cannot disagree about which
 * one is adopted.
 *
 * Disk only. Memory mode ("do not keep media on this device") means exactly
 * that, and a session in RAM cannot outlive the one before it anyway.
 *
 * The caller must stop this (signal) before a StreamCache.start for the same
 * content runs: both write chunk files by the same names.
 */
export async function warmSessionStart(
  url: string,
  meta: CacheSessionMeta,
  {
    headBytes,
    tail,
    proceed,
    signal,
    fetchImpl = globalThis.fetch,
    resolveHost = defaultResolveHost,
    randomBytesImpl = crypto.randomBytes
  }: WarmSessionOptions
): Promise<WarmSessionResult> {
  if (memoryModeEnabled())
    return { token: '', totalBytes: null, chunksWritten: 0, skipped: 'memory-mode' }
  const root = cacheRootDir()
  const totalBytes = await probeTotalBytes(url, signal, fetchImpl, resolveHost)
  if (totalBytes === null || totalBytes <= 0) {
    return { token: '', totalBytes: null, chunksWritten: 0, skipped: 'no-length' }
  }
  const existing = await findReusableSession(root, meta, totalBytes)
  const token = existing || randomBytesImpl(32).toString('hex')
  const lastIndex = chunkIndexForByte(totalBytes - 1)
  const headChunks = Math.min(lastIndex + 1, Math.max(1, Math.ceil(headBytes / CHUNK_BYTES)))
  const wanted: number[] = []
  for (let i = 0; i < headChunks; i++) wanted.push(i)
  if (tail && lastIndex >= headChunks) wanted.push(lastIndex)

  const expectedSize = (index: number): number =>
    index === lastIndex ? totalBytes - index * CHUNK_BYTES : CHUNK_BYTES
  const missing: number[] = []
  for (const index of wanted) {
    try {
      if ((await fsp.stat(chunkFilePath(root, token, index))).size === expectedSize(index)) continue
    } catch {
      // Not there: fetch it.
    }
    missing.push(index)
  }
  if (!missing.length) return { token, totalBytes, chunksWritten: 0, skipped: 'already-cached' }

  warmingTokens.add(token)
  let chunksWritten = 0
  try {
    if (!existing) {
      await fsp.mkdir(sessionDir(root, token), { recursive: true })
      const stored: StoredMeta = { ...meta, totalBytes, createdAt: Date.now() }
      await fsp.writeFile(metaFilePath(root, token), JSON.stringify(stored))
    }
    // Contiguous runs, one ranged request each: the head is one request and
    // the tail another, never a reconnect per chunk.
    const runs: Array<[number, number]> = []
    for (const index of missing) {
      const run = runs.at(-1)
      if (run && run[1] === index - 1) run[1] = index
      else runs.push([index, index])
    }
    for (const [first, last] of runs) {
      if (!proceed() || signal.aborted) {
        return { token, totalBytes, chunksWritten, skipped: 'cancelled' }
      }
      const start = first * CHUNK_BYTES
      const end = Math.min(totalBytes, (last + 1) * CHUNK_BYTES) - 1
      const response = await fetchMediaWithRetry(
        url,
        { headers: { Range: `bytes=${start}-${end}` }, signal },
        fetchImpl,
        resolveHost
      )
      const verdict = inspectRangeReply(
        response.status,
        response.headers.get('content-range'),
        start,
        totalBytes
      )
      if (verdict.problem || !response.body) {
        await response.body?.cancel().catch(() => {})
        throw new Error(`Upstream ${verdict.problem ?? 'sent no body'} (warming bytes=${start}-)`)
      }
      const reader = response.body.getReader()
      const pieces: Buffer[] = []
      let held = 0
      let index = first
      try {
        while (index <= last) {
          if (!proceed() || signal.aborted) {
            return { token, totalBytes, chunksWritten, skipped: 'cancelled' }
          }
          const { done, value } = await reader.read()
          if (value) {
            pieces.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
            held += value.byteLength
          }
          const need = expectedSize(index)
          if (held >= need) {
            const joined = Buffer.concat(pieces, held)
            pieces.length = 0
            const rest = joined.subarray(need)
            if (rest.length) pieces.push(rest)
            held = rest.length
            await diskChunkStore.write(root, token, index, joined.subarray(0, need))
            chunksWritten += 1
            index += 1
            continue
          }
          if (done) break
        }
      } finally {
        await reader.cancel().catch(() => {})
      }
    }
    return { token, totalBytes, chunksWritten }
  } catch (error) {
    if (signal.aborted) return { token, totalBytes, chunksWritten, skipped: 'cancelled' }
    throw error
  } finally {
    warmingTokens.delete(token)
  }
}

/** The file's length from a HEAD, or from a one-byte ranged GET when the
 *  host refuses HEAD. Null when neither says. */
async function probeTotalBytes(
  url: string,
  signal: AbortSignal,
  fetchImpl: typeof fetch,
  resolveHost: (host: string) => Promise<string[]>
): Promise<number | null> {
  try {
    const head = await fetchMediaWithRetry(url, { method: 'HEAD', signal }, fetchImpl, resolveHost)
    const length = Number(head.headers.get('content-length'))
    if (head.ok && Number.isFinite(length) && length > 0) return length
  } catch (error) {
    if (signal.aborted) throw error
  }
  const ranged = await fetchMediaWithRetry(
    url,
    { headers: { Range: 'bytes=0-0' }, signal },
    fetchImpl,
    resolveHost
  )
  await ranged.body?.cancel().catch(() => {})
  const match = /\/(\d+)$/.exec(ranged.headers.get('content-range') ?? '')
  return match ? Number(match[1]) : null
}

/**
 * Startup + hourly disk-hygiene backstop, independent of the watched-flag
 * deletion in playbackSession.ts's stopPlayback — a title that was closed
 * before being marked watched deliberately keeps its cache around (useful
 * for a near-term resume), but can't be kept forever. 24h is a pragmatic
 * default (this app doesn't currently model real TorBox link-expiry), not
 * a derived constraint — safe to retune later.
 */
export async function pruneIdleSessions(maxAgeMs = 24 * 60 * 60 * 1000): Promise<void> {
  const cutoff = Date.now() - maxAgeMs
  for (const root of cleanupRoots()) await sweepRoot(root, { cutoff, countBytes: false })
}

/**
 * Every root cleanup should walk: the configured one, plus the default
 * userData location when the cache has been moved off it. The default
 * folder is this app's alone (no person picked it), and once the setting
 * points elsewhere nothing reads it again. The folder-change handler's
 * clearAllSessions was meant to empty it, but before stray chunks were
 * swept it left every one of them behind (6GB on the first machine
 * checked). Deduped so an unmoved cache is walked once.
 */
function cleanupRoots(): string[] {
  const roots: string[] = []
  try {
    roots.push(cacheRootDir())
  } catch {
    return roots
  }
  try {
    const fallback = path.join(electron().app.getPath('userData'), 'stream-cache')
    if (path.resolve(fallback).toLowerCase() !== path.resolve(roots[0]).toLowerCase()) {
      roots.push(fallback)
    }
  } catch {
    // No Electron app (tests): the configured root is all there is.
  }
  return roots
}

/**
 * One pass over a cache root: stray root-level chunks always go (never
 * part of any session, see STRAY_CHUNK_RE); session directories go when
 * idle and, with a cutoff, untouched since it. Returns bytes freed when
 * asked to count (a stat per file, so only for the manual Clear button).
 */
export async function sweepRoot(
  root: string,
  { cutoff, countBytes }: { cutoff: number | null; countBytes: boolean }
): Promise<number> {
  let entries: fs.Dirent[]
  try {
    entries = await fsp.readdir(root, { withFileTypes: true })
  } catch {
    return 0
  }
  let freedBytes = 0
  for (const entry of entries) {
    const target = path.join(root, entry.name)
    try {
      if (entry.isFile() && STRAY_CHUNK_RE.test(entry.name)) {
        if (countBytes) freedBytes += (await fsp.stat(target)).size
        await fsp.unlink(target)
        continue
      }
      if (!entry.isDirectory() || !SESSION_TOKEN_RE.test(entry.name)) continue
      if (activeCacheTokens.has(entry.name) || warmingTokens.has(entry.name)) continue
      if (cutoff !== null) {
        // The directory's own mtime, not a stat of every chunk inside it:
        // chunk writes land by rename-into-directory and evictions remove
        // entries, both of which bump the directory timestamp. (Reads bump
        // neither; the active session is exempted above.)
        const mtime = (await fsp.stat(target)).mtimeMs
        if (mtime !== 0 && mtime >= cutoff) continue
      }
      if (countBytes) {
        for (const file of await fsp.readdir(target)) {
          try {
            freedBytes += (await fsp.stat(path.join(target, file))).size
          } catch {
            // Already gone: nothing to count.
          }
        }
      }
      await fsp.rm(target, { recursive: true, force: true })
    } catch (error) {
      logError('streamCache:sweepRoot', error)
    }
  }
  return freedBytes
}

/**
 * Powers the Downloads page's "Cached Streams" list. Only directories with
 * a readable `meta.json` are included — sessions started before this
 * feature existed have none and are left for pruneIdleSessions' existing
 * 24h backstop to clean up rather than showing up as unlabeled entries.
 * Reads cacheRootDir() fresh (not any single instance's captured
 * `cacheRoot`) so the list always reflects wherever the cache is CURRENTLY
 * configured to live, same as pruneIdleSessions/clearAllSessions below.
 */
/** What a local cache session can offer for a title, decided entirely from
 *  disk — no source contacted, no network touched. */
export interface LocalCacheCandidate {
  token: string
  /** Every byte present: playable offline, and safe to adopt without any
   *  cross-release check because there is nothing left to fetch. */
  complete: boolean
  cachedBytes: number
  totalBytes: number | null
  resolution?: number
  /** Which release these bytes are. Required to resume a partial session;
   *  absent on sessions written before this was recorded. */
  sourceRef?: CacheSourceRef
  title: string
}

/**
 * Tier 1 of the source order: is this title already on this machine?
 *
 * Deliberately does NOT take a remoteTotalBytes argument, which is the
 * whole point — findReusableSession cannot run until a source has been
 * chosen and contacted, so it can never be a first tier. This answers from
 * the filesystem alone, which is what makes "play what we already have
 * before asking anyone" possible on a slow or absent connection.
 *
 * Returns the best match: a complete session beats a partial one, and
 * among partials the one holding the most bytes wins.
 */
/**
 * Bytes held by a session, from one readdir listing — NO per-file stat.
 *
 * Chunks are fixed CHUNK_BYTES; the only partial file a fill ever writes is
 * the final one at EOF, so `count * CHUNK_BYTES` is exact for every session
 * except an at-most-4MB overcount on the tail — capped by totalBytes when
 * known, which also makes the completeness comparison exact (all chunks
 * present ⇔ count * CHUNK_BYTES >= totalBytes). The stat-per-chunk loop this
 * replaces ran on the PLAY CLICK across every session directory: a few
 * cached films is tens of thousands of sequential stat round trips (each
 * one a threadpool hop plus the AV filter driver), a multi-second metadata
 * storm in the exact window the playback start needs the main thread.
 */
function estimatedCachedBytes(files: string[], totalBytes: number | null): number {
  let chunkCount = 0
  for (const file of files) {
    if (file.startsWith('chunk-') && file.endsWith('.bin')) chunkCount += 1
  }
  const estimate = chunkCount * CHUNK_BYTES
  return totalBytes !== null ? Math.min(estimate, totalBytes) : estimate
}

export async function findLocalCacheCandidate(
  meta: CacheSessionMeta | undefined
): Promise<LocalCacheCandidate | null> {
  const key = cacheContentKey(meta)
  if (!key) return null
  // Resolve consults this BEFORE its own try/catch, so a throw here would
  // take the whole resolution down rather than just skipping a tier. It
  // must degrade to "nothing cached" for every failure, including
  // cacheRootDir itself (which needs Electron's app and is absent in
  // tests).
  let root: string
  try {
    root = cacheRootDir()
  } catch {
    return null
  }
  let entries: fs.Dirent[]
  try {
    entries = await fsp.readdir(root, { withFileTypes: true })
  } catch {
    return null
  }

  let best: LocalCacheCandidate | null = null
  for (const entry of entries) {
    if (!entry.isDirectory() || !SESSION_TOKEN_RE.test(entry.name)) continue
    try {
      const stored = JSON.parse(
        await fsp.readFile(metaFilePath(root, entry.name), 'utf8')
      ) as StoredMeta
      if (cacheContentKey(stored) !== key) continue

      const cachedBytes = estimatedCachedBytes(
        await fsp.readdir(path.join(root, entry.name)),
        stored.totalBytes
      )
      if (cachedBytes <= 0) continue

      const candidate: LocalCacheCandidate = {
        token: entry.name,
        complete: stored.totalBytes !== null && cachedBytes >= stored.totalBytes,
        cachedBytes,
        totalBytes: stored.totalBytes,
        resolution: stored.resolution,
        sourceRef: stored.sourceRef,
        title: stored.title
      }
      // A partial session with no recorded release cannot be safely
      // resumed — there is no way to know which encode its bytes are.
      if (!candidate.complete && !candidate.sourceRef) continue
      if (
        !best ||
        (candidate.complete && !best.complete) ||
        (candidate.complete === best.complete && candidate.cachedBytes > best.cachedBytes)
      ) {
        best = candidate
      }
    } catch {
      // Unreadable meta means an unidentifiable session; pruneIdleSessions
      // deals with it. Never a candidate.
    }
  }
  return best
}

export async function listCacheSessions(activeToken: string): Promise<StreamCacheEntry[]> {
  const root = cacheRootDir()
  let entries: fs.Dirent[]
  try {
    entries = await fsp.readdir(root, { withFileTypes: true })
  } catch {
    return []
  }
  const result: StreamCacheEntry[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || !SESSION_TOKEN_RE.test(entry.name)) continue
    const dir = path.join(root, entry.name)
    try {
      const raw = await fsp.readFile(metaFilePath(root, entry.name), 'utf8')
      const meta = JSON.parse(raw) as StoredMeta
      // See estimatedCachedBytes — one listing, no stat-per-chunk.
      const cachedBytes = estimatedCachedBytes(await fsp.readdir(dir), meta.totalBytes)
      result.push({
        token: entry.name,
        title: meta.title,
        posterUrl: meta.posterUrl,
        catalogId: meta.catalogId,
        mediaKind: meta.mediaKind,
        seasonNumber: meta.seasonNumber,
        episodeNumber: meta.episodeNumber,
        cachedBytes,
        totalBytes: meta.totalBytes,
        isActive: entry.name === activeToken
      })
    } catch {
      // No meta.json, or it's unreadable/corrupt — skip rather than show an unlabeled entry.
    }
  }
  return result
}

/** Deletes an idle (non-active) session's directory outright — safe without
 *  going through the live StreamCache instance since an idle directory has
 *  no open server/fetch to tear down. Callers must check the token isn't
 *  the currently active one first (see playbackSession.ts's IPC handler).
 *  Reads cacheRootDir() fresh, same reasoning as listCacheSessions above. */
export async function deleteCacheSession(token: string): Promise<void> {
  await fsp.rm(sessionDir(cacheRootDir(), token), { recursive: true, force: true })
}

/**
 * Manual "Clear cache" button backing (see playbackSession.ts's
 * streamCacheClear handler) — deletes every session directory under the
 * CURRENT streamCacheDir setting except whichever one (if any) is actively
 * playing right now, regardless of age (unlike pruneIdleSessions' 24h
 * threshold). Reads cacheRootDir() fresh rather than any single instance's
 * captured `cacheRoot`, since this is meant to act on wherever the person
 * has the cache configured RIGHT NOW — if they just changed the folder,
 * this clears the NEW location, not a stale one. A custom folder the
 * setting has since moved away from is not tracked; the default userData
 * folder is always swept too (see cleanupRoots).
 */
export async function clearAllSessions(): Promise<number> {
  let freedBytes = 0
  for (const root of cleanupRoots()) {
    freedBytes += await sweepRoot(root, { cutoff: null, countBytes: true })
  }
  return freedBytes
}
