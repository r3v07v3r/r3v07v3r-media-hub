// Links that open this app at one title: r3mediahub://anime/kitsu:46556,
// optionally with ?season=2. Made for other programs on the same PC (a
// desktop widget, a shortcut).
//
// ANY program or web page can send one, so a link is a place to show and
// nothing more: it never plays, marks or changes anything, and whatever does
// not match the exact shape below is refused rather than repaired.

import type { MediaKind } from './types'

export const TITLE_LINK_SCHEME = 'r3mediahub'

/** A title to open, as a link names it. */
export interface TitleLink {
  kind: MediaKind
  id: string
  season?: number
}

const KINDS: readonly string[] = ['movie', 'series', 'anime'] satisfies MediaKind[]
/** Every id the catalog uses: an IMDb id, or a source and its number. */
const ID = /^(?:tt\d{1,12}|[a-z]{2,10}:\d{1,12})$/

export function parseTitleLink(value: unknown): TitleLink | null {
  if (typeof value !== 'string' || value.length > 200) return null
  const match = /^r3mediahub:\/\/([a-z]+)\/([^/?#]+)\/?(?:\?season=(\d{1,3}))?$/i.exec(value)
  if (!match) return null
  const kind = match[1].toLowerCase()
  // A browser may have encoded the colon on the way here.
  const id = match[2].replace(/%3a/gi, ':')
  if (!KINDS.includes(kind) || !ID.test(id)) return null
  const link: TitleLink = { kind: kind as MediaKind, id }
  if (match[3] !== undefined) link.season = Number(match[3])
  return link
}

/** The link among a process's arguments, which is how Windows delivers one. */
export function titleLinkInArgs(args: readonly string[]): TitleLink | null {
  for (const arg of args) {
    const link = parseTitleLink(arg)
    if (link) return link
  }
  return null
}
