// Which image a card tile draws.
//
// Tiles prefer a title's backdrop, which for films and series is a 16:9
// still that crops well into a near-square card. Anime backdrops are often
// AniList's banner instead (animeArtwork.ts files `bannerImage` as the
// background): a strip about five times wider than it is tall. Cropped to
// fill a card, it shows a thin slice blown up — the "zoomed in" anime cards
// on My Stuff. So a banner strip gives way to the portrait poster, which
// fits a card with little lost. The strip is still used where it suits: the
// wide heroes on the detail and library pages.

/** True for an image that is a wide banner strip rather than a backdrop:
 *  AniList's banners and Kitsu's cover images, by where they are hosted. */
export function isBannerStrip(url: string | undefined): boolean {
  if (!url) return false
  try {
    const { hostname, pathname } = new URL(url)
    if (hostname.endsWith('anilist.co') && /\/media\/[a-z]+\/banner\//.test(pathname)) return true
    if (hostname.endsWith('kitsu.app') || hostname.endsWith('kitsu.io')) {
      return pathname.includes('/cover_images/')
    }
    return false
  } catch {
    return false
  }
}

/** The image a card tile should draw: the backdrop, unless it is a banner
 *  strip and there is a poster to use instead. */
export function tileArtUrl(art: { backdropUrl?: string; posterUrl?: string }): string | undefined {
  const { backdropUrl, posterUrl } = art
  if (backdropUrl && !(posterUrl && isBannerStrip(backdropUrl))) return backdropUrl
  return posterUrl ?? backdropUrl
}
