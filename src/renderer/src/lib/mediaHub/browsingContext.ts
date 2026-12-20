// Where a title was opened from, for its page's "Back to X" control: the
// route to go back to and what to call it. Where on that page the person was
// is pagePosition.ts's, remembered for every page by route.

export interface BrowsingOrigin {
  /** pathname + search this came from, e.g. "/movies?genre=Sci-Fi&sort=rating-desc" — where "Back" navigates to. */
  route: string
  /** Human-readable back-button label, e.g. "Trending Movies", "Sci-Fi Series", "Search Results". */
  label: string
}

/** The detail routes — the ones a title page lives at, as opposed to a
 *  browse page a drill-down chain starts from. App.tsx registers exactly
 *  these three patterns (`/movies/:id`, `/series/:id`, `/anime/:id`); a
 *  bare `/movies` is a browse page, `/movies/tt0111161` is a title.
 *
 *  Used to tell "opening a title from a grid" (the start of a new trail)
 *  apart from "opening a title from another title" (a step deeper into
 *  the one already in progress) — see AppStateContext's openDetail.  */
export function isDetailRoute(pathname: string): boolean {
  return /^\/(movies|series|anime)\/[^/]+$/.test(pathname)
}

/** Pages reached from inside another one: a title, or a person's. Opened
 *  afresh they start at the top, where a browse page comes back to its place. */
export function isDrillDownRoute(pathname: string): boolean {
  return isDetailRoute(pathname) || /^\/people\/[^/]+$/.test(pathname)
}

/**
 * Best-effort human-readable label for the back button — covers the
 * common cases (plain category browse, a genre or sort applied, an
 * active search, Home, My List) rather than every possible filter
 * combination. Falls back to "Browse" for anything unanticipated so the
 * back button is never blank.
 */
export function deriveBrowsingLabel(params: {
  pathname: string
  searchParams: URLSearchParams
  categorySearch: { kind: string | null; query: string }
  activeMood: string | null
}): string {
  const { pathname, searchParams, categorySearch, activeMood } = params

  if (pathname === '/my-stuff') return 'My List'
  if (pathname === '/downloads') return 'Downloads'

  const kindLabel: Record<string, string> = {
    '/movies': 'Movies',
    '/series': 'Series',
    '/anime': 'Anime'
  }
  const base = kindLabel[pathname]

  if (base) {
    const kindForSearch =
      pathname === '/movies' ? 'movie' : pathname === '/series' ? 'series' : 'anime'
    if (categorySearch.kind === kindForSearch && categorySearch.query.trim()) {
      return 'Search Results'
    }
    const genre = searchParams.get('genre')
    if (genre) return `${genre} ${base}`
    const sort = searchParams.get('sort')
    if (sort === 'rating-desc') return `Top Rated ${base}`
    if (sort === 'year-desc') return `Newest ${base}`
    return `Trending ${base}`
  }

  if (pathname === '/') {
    return activeMood ? `Home · ${activeMood}` : 'Home'
  }

  return 'Browse'
}
