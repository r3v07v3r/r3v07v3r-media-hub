// Gets the next episode ready while the current one is still playing, so a
// press of Next (or the Up next countdown) starts from this disk instead of
// from a stream search.
//
// Starting an episode is a chain, each link waiting on the one before:
// stream:resolve (two add-on searches and a TorBox checkcached), play:stream
// minting a TorBox link (the library lookup, maybe a createtorrent, then
// requestdl), the stream cache opening it (a HEAD for the length, then the
// first 4MB chunk), and only then the player reading the header and the first
// seconds of picture — over the network, chunk by chunk. Every link of that
// chain can be done minutes early except the last one:
//
//  1. RESOLVE. The same resolveStreams the window calls, for the same
//     episode with the same ids, so the answer lands in the hour cache under
//     the key the window's own resolve reads. Every rule of a real resolve
//     comes with it: wrong-copy bans, the quality and size limits, the
//     source preference, the requires-setup gates (no source, no prefetch).
//  2. LINK. For a TorBox copy, the link is minted now and kept for the play
//     that follows (torbox.ts's warm link, tried once, then the ordinary
//     mint). A LAN cache or media-server copy has no link to mint.
//  3. BYTES. The head of the file (WARM_HEAD_BYTES) and its last chunk go
//     into a cache session of their own, written with the manifest play:stream
//     would write. The play then finds it two ways: the resolve's tier 1 sees
//     a partial session of that release and resumes it, and the stream
//     cache's findReusableSession adopts its chunks, so the player's opening
//     reads are served from disk.
//
// What it must not do, and how it doesn't:
//
//  - Starve the film on screen. It starts only when the playing file is on
//    disk from the playhead to its end (StreamCache.isCachedToEnd), i.e. when
//    the film's own connection has nothing left to fetch, and every chunk it
//    writes re-checks that, so a seek back that needs the network again
//    stops it where it is.
//  - Fight the one stream cache. It never touches the playing StreamCache;
//    it writes another session directory over its own connection to a
//    different link. Any new open (playbackSession.openPlayback) and every
//    stop cancels it and waits for its writes to settle before the stream
//    cache starts, so the two never write the same chunk files at once.
//  - Outlive what it was for. It is bound to one open: a stop, a newer
//    title, or the next episode starting ends it, and its timer with it.
//
// Not for a memory-mode cache ("do not keep media on this device"): steps 1
// and 2 still run, the bytes are not kept.

import type { StreamCandidate } from '../../shared/media-hub/types'
import { lanCacheStreamUrl } from './lanCache'
import { logError } from './logger'
import { mediaServerStreamUrl } from './mediaSources'
import { setNextEpisodePrefetcher, type NextEpisodeWatch } from './playbackSession'
import { playbackClock } from './playerBridge'
import { warmSessionStart } from './streamCache'
import { keepWarmLink, mintTorBoxLink, playbackCacheMeta, resolveStreams } from './torbox'
import { WARM_HEAD_BYTES, nextEpisodeIds, prefetchDue } from './nextEpisodePrefetchRules'

const POLL_MS = 5_000

interface Run {
  key: string
  controller: AbortController
  done: Promise<void>
}

let watching: (NextEpisodeWatch & { key: string }) | null = null
let timer: ReturnType<typeof setInterval> | undefined
let running: Run | null = null
/** The warm-up's disk writes, while they run — the one part of a run a
 *  starting stream cache has to wait for. The resolve and the TorBox mint
 *  before it are not waited on: they write nothing the cache reads, and an
 *  add-on search can take its full 30 s timeout. */
let writing: Promise<void> | null = null
/** The episode already got ready, so the timer does not do it twice. */
let finishedKey = ''

function stopTimer(): void {
  if (timer) clearInterval(timer)
  timer = undefined
}

function watch(target: NextEpisodeWatch): void {
  const key = `${target.media.id}:${target.next.season}:${target.next.episode}`
  watching = { ...target, key }
  if (!timer) {
    timer = setInterval(tick, POLL_MS)
    timer.unref?.()
  }
}

function tick(): void {
  const target = watching
  if (!target || !target.current()) {
    watching = null
    stopTimer()
    return
  }
  if (running || finishedKey === target.key) return
  const { position, duration } = playbackClock()
  if (!prefetchDue(position, duration, target.cachedToEnd(position))) return
  const controller = new AbortController()
  // Still the same open, and the film still has nothing left to fetch.
  const proceed = (): boolean =>
    !controller.signal.aborted && target.current() && target.cachedToEnd(playbackClock().position)
  const run: Run = {
    key: target.key,
    controller,
    done: prefetch(target, controller.signal, proceed)
      .then((finished) => {
        if (finished) finishedKey = target.key
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return
        // Once per episode: a link TorBox will not mint now will not be
        // minted five seconds from now either, and the press of Next goes
        // through the whole ordinary path anyway.
        finishedKey = target.key
        logError('nextEpisodePrefetch', error)
      })
      .finally(() => {
        if (running === run) running = null
      })
  }
  running = run
}

/** Does the three steps. Resolves true once there is nothing more to do for
 *  this episode, false when it stopped early and may be tried again. */
async function prefetch(
  target: NextEpisodeWatch,
  signal: AbortSignal,
  proceed: () => boolean
): Promise<boolean> {
  const { media, next } = target
  const ids = nextEpisodeIds(media, next)
  const started = Date.now()
  const resolved = await resolveStreams({
    type: ids.type,
    id: ids.resolveId,
    title: media.title,
    cacheKey: { catalogId: media.id, seasonNumber: next.season, episodeNumber: next.episode }
  })
  if (!proceed()) return false
  const best = resolved.best
  // Nothing to play (or nothing yet — a TorBox download was queued): the
  // press of Next will say so itself.
  if (!best) return true
  // Already whole on this disk: nothing to fetch.
  if (best.source === 'localcache' && best.complete) return true

  const url = await linkFor(best, ids.mediaId)
  // The copy's source has gone since it was found: nothing to warm.
  if (!url) return true
  if (!proceed()) return false
  const meta = playbackCacheMeta({
    stream: best,
    type: ids.type,
    catalogId: media.id,
    title: media.title,
    posterUrl: media.posterUrl,
    season: next.season,
    episode: next.episode,
    episodeTitle: next.title || undefined
  })
  if (!meta) return true
  const warming = warmSessionStart(url, meta, {
    headBytes: WARM_HEAD_BYTES,
    tail: true,
    proceed,
    signal
  })
  const settled = warming.then(
    () => undefined,
    () => undefined
  )
  writing = settled
  let warmed: Awaited<typeof warming>
  try {
    warmed = await warming
  } finally {
    if (writing === settled) writing = null
  }
  logError(
    'nextEpisodePrefetch',
    `S${next.season}E${next.episode}: ${warmed.chunksWritten} chunk(s) warmed` +
      `${warmed.skipped ? ` (${warmed.skipped})` : ''} in ${Date.now() - started} ms`
  )
  return warmed.skipped !== 'cancelled'
}

/** The URL the copy would be opened from. A TorBox link minted here is
 *  kept for the play that follows. Empty when the copy's source has gone. */
async function linkFor(stream: StreamCandidate, mediaId: string): Promise<string> {
  if (stream.source === 'lancache') return lanCacheStreamUrl(stream) ?? ''
  if (stream.source === 'mediaserver') return mediaServerStreamUrl(stream) ?? ''
  if (stream.source === 'localcache' || !stream.infoHash) return ''
  const url = await mintTorBoxLink(stream, mediaId, false)
  keepWarmLink(stream.infoHash, mediaId, url)
  return url
}

/** Stops whatever is in flight and stops watching. Resolves once its last
 *  disk write has settled, so a stream cache starting next never meets one;
 *  a resolve or mint still in flight finds itself stopped when it returns. */
async function cancel(): Promise<void> {
  watching = null
  stopTimer()
  running?.controller.abort()
  await writing
}

/** Hands playbackSession the prefetcher. Called once, at IPC registration. */
export function registerNextEpisodePrefetch(): void {
  setNextEpisodePrefetcher({ watch, cancel })
}
