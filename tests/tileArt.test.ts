// Card tiles draw a poster in place of a banner strip (tileArt.ts), so an
// anime card is not a thin slice of AniList's banner blown up to fill it.
// Run with: npx tsx tests/tileArt.test.ts

import assert from 'node:assert/strict'

import { isBannerStrip, tileArtUrl } from '../src/renderer/src/lib/artwork/tileArt'

const banner = 'https://s4.anilist.co/file/anilistcdn/media/anime/banner/21-wf37VakJmZqs.jpg'
const cover = 'https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/bx21-ELSYx3yMPcKM.jpg'
const kitsuCover = 'https://media.kitsu.app/anime/cover_images/12/original.jpg'
const backdrop = 'https://image.tmdb.org/t/p/w1280/abc.jpg'

assert.equal(isBannerStrip(banner), true, 'an AniList banner is a strip')
assert.equal(isBannerStrip(kitsuCover), true, 'so is a Kitsu cover image')
assert.equal(isBannerStrip(cover), false, 'an AniList cover is a poster')
assert.equal(isBannerStrip(backdrop), false, 'a TMDB backdrop is not a strip')
assert.equal(isBannerStrip(undefined), false)
assert.equal(isBannerStrip('not a url'), false)

assert.equal(
  tileArtUrl({ backdropUrl: backdrop, posterUrl: cover }),
  backdrop,
  'backdrops still lead'
)
assert.equal(tileArtUrl({ backdropUrl: banner, posterUrl: cover }), cover, 'a banner gives way')
assert.equal(tileArtUrl({ backdropUrl: banner }), banner, 'unless there is no poster')
assert.equal(tileArtUrl({ posterUrl: cover }), cover)
assert.equal(tileArtUrl({}), undefined)

console.log('tileArt: ok')
