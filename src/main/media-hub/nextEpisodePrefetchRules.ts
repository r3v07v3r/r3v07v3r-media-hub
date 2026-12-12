// When the next-episode prefetch fires and which ids it resolves with —
// alone in a module with no Electron, player or network in reach, so tests
// can pin them (tests/nextEpisodePrefetch.test.ts). The prefetch itself is
// nextEpisodePrefetch.ts.

import type { NextEpisodeRef } from '../../shared/media-hub/nextEpisode'
import type { PlayerSessionMedia } from '../../shared/media-hub/player'

/** How long before the end of an episode the next one is got ready. Long
 *  enough to cover the Up next card's lead (at most two minutes, see
 *  upNextLeadSeconds) with room for a slow search, short enough that the
 *  person is plainly on their way to the end. */
export const PREFETCH_LEAD_SECONDS = 5 * 60
/** How much of the front of the next file is fetched: the header and the
 *  first seconds of picture at a high bitrate — what the player reads before
 *  it shows a frame and starts its own readahead. */
export const WARM_HEAD_BYTES = 32 * 1024 * 1024

/** The ids a play of `next` would use — the same ones runPlayback builds in
 *  the window (AppStateContext), or the hour-cache key and the cache
 *  session's content key would not match the play that follows. */
export function nextEpisodeIds(
  media: Pick<PlayerSessionMedia, 'id' | 'kind'>,
  next: NextEpisodeRef
): { type: string; resolveId: string; mediaId: string } {
  const mediaId = `${media.id}:${next.season}:${next.episode}`
  const resolveId = media.kind === 'anime' ? `${media.id}:${next.episode}` : mediaId
  return { type: media.kind, resolveId, mediaId }
}

/** True when it is time to prefetch: inside the lead, and the playing file's
 *  own download has nothing left to fetch. Pure, for tests. */
export function prefetchDue(
  position: number,
  duration: number,
  cachedToEnd: boolean,
  lead = PREFETCH_LEAD_SECONDS
): boolean {
  if (!(duration > 0) || !(position >= 0)) return false
  if (duration - position > lead) return false
  return cachedToEnd
}
