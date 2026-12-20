// Links that open the app at a title. Any web page can send one, so what is
// pinned here is mostly what gets refused.
// Run with: npx tsx tests/titleLink.test.ts

import assert from 'node:assert/strict'

import { parseTitleLink, titleLinkInArgs } from '../src/shared/media-hub/titleLink'

assert.deepEqual(parseTitleLink('r3mediahub://anime/kitsu:46556'), {
  kind: 'anime',
  id: 'kitsu:46556'
})
assert.deepEqual(parseTitleLink('r3mediahub://series/tt3322312?season=2'), {
  kind: 'series',
  id: 'tt3322312',
  season: 2
})
// As a browser may rewrite it.
assert.deepEqual(parseTitleLink('R3MediaHub://movie/tmdb%3A603/'), {
  kind: 'movie',
  id: 'tmdb:603'
})

for (const refused of [
  undefined,
  '',
  'https://example.com/anime/kitsu:1',
  'r3mediahub://settings/kitsu:1',
  'r3mediahub://anime/',
  'r3mediahub://anime/../settings',
  'r3mediahub://anime/kitsu:1/../../settings',
  'r3mediahub://anime/kitsu:1%2F..%2Fsettings',
  'r3mediahub://anime/kitsu:1?season=2&play=1',
  'r3mediahub://anime/kitsu:1#/settings',
  'r3mediahub://anime/kitsu:1 --inspect',
  `r3mediahub://anime/kitsu:${'1'.repeat(300)}`
]) {
  assert.equal(parseTitleLink(refused), null, `should refuse ${String(refused).slice(0, 60)}`)
}

assert.deepEqual(
  titleLinkInArgs(['C:\\App\\R3 Media Hub.exe', '--', 'r3mediahub://anime/kitsu:13']),
  { kind: 'anime', id: 'kitsu:13' }
)
assert.equal(titleLinkInArgs(['C:\\App\\R3 Media Hub.exe', '--updated']), null)

console.log('titleLink: ok')
