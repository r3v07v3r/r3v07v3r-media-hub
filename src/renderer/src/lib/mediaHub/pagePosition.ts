// Where the person was on each page, and putting them back there.
//
// One mechanism for every page, driven from one place (PagePosition in
// components/layout). It replaced a version each page had to opt into, which
// missed in three ways: a title opened from anything that is not a card (the
// library side panel's "Open full details") was remembered as a bare pixel
// offset; that offset was applied once, before the list had loaded, so it
// landed at the top; and only <main> was read, while My Stuff, Calendar,
// Collections and the person pages scroll in a box of their own.

interface Anchor {
  /** data-media-id of the card. */
  id: string
  /** The sideways rail it sat in, if any: the same title can be in a shelf
   *  and in the grid below it. */
  rail: string | null
  /** Its top edge, measured from the scroller's. */
  offset: number
  focused: boolean
}

export interface PagePlace {
  scrollTop: number
  /** The card the place is measured from, so a list that changed above it
   *  (a shelf that grew, a title that left) still comes back to it. */
  anchor: Anchor | null
  /** data-rail-id -> scrollLeft. */
  rails: Record<string, number>
}

/** Navigation state that asks the destination to go back to its place, for
 *  a title page: opening a title otherwise starts at its top. */
export const RETURNING = { returning: true } as const

const places = new Map<string, PagePlace>()

/** Give up here: a list that shrank never reaches its old depth. */
const RESTORE_LIMIT_MS = 10_000
/** In place this long means what was still loading above has arrived. */
const SETTLED_MS = 500
/** Deep enough with the card still missing: it has left the list. */
const ANCHOR_MISSING_MS = 1500

const overflowOf = (el: Element): number => el.scrollHeight - el.clientHeight

/** The element that scrolls the page on screen: <main> itself, or the box a
 *  page fills it with. Null while the page is too short to scroll. */
function pageScroller(): HTMLElement | null {
  const main = document.getElementById('main-content')
  if (!main) return null
  let best: HTMLElement | null = overflowOf(main) > 1 ? main : null
  let level: Element[] = [main]
  for (let depth = 0; depth < 3; depth++) {
    level = level.flatMap((el) => Array.from(el.children))
    for (const el of level) {
      if (!(el instanceof HTMLElement) || overflowOf(el) <= (best ? overflowOf(best) : 1)) continue
      if (el.clientHeight < main.clientHeight / 2) continue
      if (/auto|scroll/.test(getComputedStyle(el).overflowY)) best = el
    }
  }
  return best
}

const railOf = (card: Element): string | null =>
  card.closest('[data-rail-id]')?.getAttribute('data-rail-id') ?? null

function findAnchor(scroller: HTMLElement): Anchor | null {
  const view = scroller.getBoundingClientRect()
  const visible = (el: Element): boolean => {
    const box = el.getBoundingClientRect()
    return box.height > 0 && box.bottom > view.top && box.top < view.bottom
  }
  const focused = document.activeElement?.closest('[data-media-id]') ?? null
  let card = focused && scroller.contains(focused) && visible(focused) ? focused : null
  if (!card) {
    const cards = Array.from(scroller.querySelectorAll('[data-media-id]')).filter(visible)
    // A card in the page's own list first: a rail's contents change more.
    card = cards.find((el) => railOf(el) === null) ?? cards[0] ?? null
  }
  const id = card?.getAttribute('data-media-id')
  if (!card || !id) return null
  return {
    id,
    rail: railOf(card),
    offset: card.getBoundingClientRect().top - view.top,
    focused: card === focused
  }
}

/** Remembers where the page on screen is, under its route. */
export function rememberPlace(route: string): void {
  const scroller = pageScroller()
  const rails: Record<string, number> = {}
  document.querySelectorAll<HTMLElement>('#main-content [data-rail-id]').forEach((el) => {
    const id = el.getAttribute('data-rail-id')
    if (id) rails[id] = el.scrollLeft
  })
  places.set(route, {
    scrollTop: scroller?.scrollTop ?? 0,
    anchor: scroller ? findAnchor(scroller) : null,
    rails
  })
}

export function placeOf(route: string): PagePlace | undefined {
  return places.get(route)
}

export function scrollPageToTop(): void {
  document.getElementById('main-content')?.scrollTo({ top: 0, behavior: 'instant' })
  pageScroller()?.scrollTo({ top: 0, behavior: 'instant' })
}

/**
 * Puts the page back at `place`, holding on while its content arrives.
 *
 * A list is often not there yet when its page mounts, and a long one loads
 * more only as its end comes near. So this goes as far down as the page
 * reaches, which is what asks for the next part, until the card is back
 * where it was. Returns a stop, for when the person takes over.
 */
export function restorePlace(place: PagePlace, onDone: () => void): () => void {
  const started = performance.now()
  const railsLeft = new Map(Object.entries(place.rails).filter(([, left]) => left > 0))
  let inPlaceSince: number | null = null
  let focusDone = !place.anchor?.focused
  let frame = 0
  let height = 0
  let grewFrames = 0

  const step = (): void => {
    const now = performance.now()
    for (const [id, left] of railsLeft) {
      const rail = document.querySelector<HTMLElement>(
        `#main-content [data-rail-id="${CSS.escape(id)}"]`
      )
      if (!rail || rail.scrollWidth - rail.clientWidth < left - 1) continue
      rail.scrollTo({ left, behavior: 'instant' })
      railsLeft.delete(id)
    }

    const scroller = pageScroller()
    const anchor = place.anchor
    const card =
      anchor &&
      Array.from(
        document.querySelectorAll<HTMLElement>(
          `#main-content [data-media-id="${CSS.escape(anchor.id)}"]`
        )
      ).find((el) => railOf(el) === anchor.rail)
    let inPlace = place.scrollTop <= 1
    if (scroller) {
      const wanted = (): number =>
        card && anchor
          ? scroller.scrollTop +
            card.getBoundingClientRect().top -
            scroller.getBoundingClientRect().top -
            anchor.offset
          : place.scrollTop
      // A list asks for its next part when its end comes INTO reach, so it has
      // to be seen out of reach first: following new rows down in the frame
      // they arrive hides that, and the list stops growing.
      if (scroller.scrollHeight > height) grewFrames = 2
      height = scroller.scrollHeight
      if (grewFrames > 0) grewFrames--
      else if (Math.abs(wanted() - scroller.scrollTop) > 1) {
        scroller.scrollTo({ top: wanted(), behavior: 'instant' })
      }
      inPlace = Math.abs(Math.max(0, wanted()) - scroller.scrollTop) <= 2
    }
    if (card && !focusDone) {
      card.focus({ preventScroll: true })
      focusDone = true
    }

    if (!inPlace) inPlaceSince = null
    else inPlaceSince ??= now
    const hold = anchor && !card ? ANCHOR_MISSING_MS : SETTLED_MS
    if (
      (inPlaceSince !== null && now - inPlaceSince >= hold) ||
      now - started >= RESTORE_LIMIT_MS
    ) {
      onDone()
      return
    }
    frame = requestAnimationFrame(step)
  }
  frame = requestAnimationFrame(step)
  return () => cancelAnimationFrame(frame)
}
