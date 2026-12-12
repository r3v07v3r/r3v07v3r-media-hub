// Off-screen loading shimmers must not animate.
//
// Every ArtworkImage shows a sweeping skeleton until its <img> loads, and the
// cards use loading="lazy" — so a poster past the right edge of a shelf, or in
// a grid row below the fold, is never requested and its shimmer sweeps for as
// long as the page is open. Measured on the anime page (2026-12-12): 97 of the
// page's 115 running animations were these shimmers, none of them on screen,
// and they alone cost the renderer about a quarter of a core at idle.
//
// One shared observer marks each skeleton `data-in-view` while it is on (or
// near) screen; the CSS runs the sweep only then. A shimmer scrolled into view
// starts sweeping as before, so nothing visible changes.

let observer: IntersectionObserver | null = null

function shared(): IntersectionObserver | null {
  if (typeof IntersectionObserver === 'undefined') return null
  observer ??= new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        const el = entry.target as HTMLElement
        if (entry.isIntersecting) el.dataset.inView = 'true'
        else delete el.dataset.inView
      }
    },
    // A little ahead of the edge, so a shimmer is already moving when it
    // scrolls in.
    { rootMargin: '200px' }
  )
  return observer
}

/** Ref callback for a skeleton element (React 19 ref cleanup). Without
 *  IntersectionObserver the sweep simply always runs, as before. */
export function observeSkeleton(el: HTMLElement | null): (() => void) | undefined {
  if (!el) return undefined
  const io = shared()
  if (!io) {
    el.dataset.inView = 'true'
    return undefined
  }
  io.observe(el)
  return () => io.unobserve(el)
}
