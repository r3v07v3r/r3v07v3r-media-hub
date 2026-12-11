// The next-episode prefetch: when it fires, which ids it resolves with, and
// that the bytes it warms are the ones the following play adopts — read from
// disk, not fetched again.
//
// The stream cache needs Electron's userData for its root, so this runs on
// the headless stand-in (src/headless/electronShim), as accountMarks.test.ts
// does, with a scratch R3_USER_DATA.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import http from 'node:http'
import { registerHooks } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

process.env.R3_USER_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'r3-next-prefetch-'))
process.env.R3_ELECTRON_SHIM = '1'
const shim = pathToFileURL(
  path.join(__dirname, '..', 'src', 'headless', 'electronShim', 'index.ts')
)
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'electron') return { url: shim.href, shortCircuit: true }
    return next(specifier, context)
  }
})

const MB = 1024 * 1024
const SIZE = 50 * MB + 12345
const FILE = Buffer.alloc(SIZE)
for (let i = 0; i < SIZE; i++) FILE[i] = (i * 7 + (i >> 12)) % 251
const URL_ = 'https://cdn.example.com/dl/next-episode.mkv'

interface Seen {
  method: string
  range: string | null
}

function fakeUpstream(): { fetchImpl: typeof fetch; seen: Seen[] } {
  const seen: Seen[] = []
  const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    const range = new Headers(init?.headers).get('range')
    seen.push({ method, range })
    if (method === 'HEAD') {
      return new Response(null, { status: 200, headers: { 'content-length': String(SIZE) } })
    }
    const match = /bytes=(\d+)-(\d*)/.exec(range ?? '')
    const start = match ? Number(match[1]) : 0
    const end = match && match[2] ? Math.min(SIZE - 1, Number(match[2])) : SIZE - 1
    return new Response(FILE.subarray(start, end + 1), {
      status: 206,
      headers: { 'content-range': `bytes ${start}-${end}/${SIZE}` }
    })
  }) as typeof fetch
  return { fetchImpl, seen }
}

const resolveHost = async (): Promise<string[]> => ['93.184.216.34']

function get(url: string, range: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    http
      .get(url, { headers: { Range: range } }, (res) => {
        const parts: Buffer[] = []
        res.on('data', (part: Buffer) => parts.push(part))
        res.on('end', () => resolve(Buffer.concat(parts)))
        res.on('error', reject)
      })
      .on('error', reject)
  })
}

async function main(): Promise<void> {
  const { prefetchDue, nextEpisodeIds, PREFETCH_LEAD_SECONDS, WARM_HEAD_BYTES } =
    await import('../src/main/media-hub/nextEpisodePrefetchRules')
  const { warmSessionStart, createStreamCache, cacheRootDir } =
    await import('../src/main/media-hub/streamCache')

  // ---- when ------------------------------------------------------------------
  assert.equal(prefetchDue(100, 2700, true), false, 'not in the first minutes')
  assert.equal(prefetchDue(2700 - PREFETCH_LEAD_SECONDS, 2700, true), true, 'at the lead')
  assert.equal(prefetchDue(2600, 2700, false), false, 'never while the film still downloads')
  assert.equal(prefetchDue(10, 0, true), false, 'no length yet, no prefetch')

  // ---- which ids: the window's own (AppStateContext runPlayback) -------------
  assert.deepEqual(
    nextEpisodeIds(
      { id: 'tt0903747', title: 'Breaking Bad', kind: 'series' },
      {
        season: 2,
        episode: 4,
        title: ''
      }
    ),
    { type: 'series', resolveId: 'tt0903747:2:4', mediaId: 'tt0903747:2:4' }
  )
  assert.deepEqual(
    nextEpisodeIds(
      { id: 'kitsu:44081', title: 'Solo Leveling', kind: 'anime' },
      {
        season: 2,
        episode: 5,
        title: ''
      }
    ),
    { type: 'anime', resolveId: 'kitsu:44081:5', mediaId: 'kitsu:44081:2:5' },
    'anime resolves without the season, as the window does'
  )

  // ---- the bytes -------------------------------------------------------------
  const meta = {
    title: 'Breaking Bad',
    catalogId: 'tt0903747',
    mediaKind: 'series' as const,
    seasonNumber: 2,
    episodeNumber: 4,
    sourceRef: { source: 'torbox' as const, infoHash: 'a'.repeat(40) }
  }
  const warmUp = fakeUpstream()
  const controller = new AbortController()
  const warmed = await warmSessionStart(URL_, meta, {
    headBytes: WARM_HEAD_BYTES,
    tail: true,
    proceed: () => true,
    signal: controller.signal,
    fetchImpl: warmUp.fetchImpl,
    resolveHost
  })
  const headChunks = WARM_HEAD_BYTES / (4 * MB)
  const lastIndex = Math.floor((SIZE - 1) / (4 * MB))
  assert.equal(warmed.skipped, undefined)
  assert.equal(warmed.chunksWritten, headChunks + 1, 'the head and the last chunk')
  assert.equal(
    warmUp.seen.filter((s) => s.method === 'GET').length,
    2,
    'one ranged request for the head, one for the tail'
  )
  const dir = path.join(cacheRootDir(), warmed.token)
  const files = (await fsp.readdir(dir)).sort()
  assert.ok(files.includes('meta.json'))
  assert.ok(files.includes(`chunk-${lastIndex}.bin`))
  assert.ok(!files.includes(`chunk-${headChunks}.bin`), 'nothing past the head')

  // A second warm-up finds it all there and fetches nothing but the length.
  const again = fakeUpstream()
  const repeat = await warmSessionStart(URL_, meta, {
    headBytes: WARM_HEAD_BYTES,
    tail: true,
    proceed: () => true,
    signal: new AbortController().signal,
    fetchImpl: again.fetchImpl,
    resolveHost
  })
  assert.equal(repeat.skipped, 'already-cached')
  assert.equal(repeat.token, warmed.token, 'warmed in place, never a second copy')
  assert.equal(again.seen.filter((s) => s.method === 'GET').length, 0)

  // The play that follows adopts them: its fill starts past the head, and
  // the head is served from disk, byte for byte.
  const play = fakeUpstream()
  const cache = createStreamCache({ fetchImpl: play.fetchImpl, resolveHost })
  const started = await cache.start(URL_, undefined, 0, meta)
  assert.equal(cache.getActiveToken(), warmed.token, 'the warmed session is the one played')
  const fills = play.seen.filter((s) => s.method === 'GET').map((s) => s.range)
  assert.deepEqual(
    fills,
    [`bytes=${headChunks * 4 * MB}-`],
    'the fill picks up where the warm-up stopped'
  )
  const head = await get(started.url, `bytes=0-${WARM_HEAD_BYTES - 1}`)
  // The local server answers to the end of the file whatever the range's
  // end says; the front of what it sends is what matters here.
  assert.ok(head.length >= WARM_HEAD_BYTES)
  assert.ok(
    head.subarray(0, WARM_HEAD_BYTES).equals(FILE.subarray(0, WARM_HEAD_BYTES)),
    'the warmed bytes are the file'
  )
  const tail = await get(started.url, `bytes=${SIZE - 100}-${SIZE - 1}`)
  assert.ok(tail.equals(FILE.subarray(SIZE - 100)))
  await cache.stop()

  // Stopped part-way (the film needed the network again): what was written
  // is kept, and the call says it was cut short.
  const other = { ...meta, episodeNumber: 5 }
  let allowed = 3
  const cut = await warmSessionStart(URL_, other, {
    headBytes: WARM_HEAD_BYTES,
    tail: true,
    proceed: () => allowed-- > 0,
    signal: new AbortController().signal,
    fetchImpl: fakeUpstream().fetchImpl,
    resolveHost
  })
  assert.equal(cut.skipped, 'cancelled')
  assert.ok(cut.chunksWritten > 0 && cut.chunksWritten < headChunks)

  await fsp.rm(process.env.R3_USER_DATA as string, { recursive: true, force: true })
  console.log('nextEpisodePrefetch tests passed')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
