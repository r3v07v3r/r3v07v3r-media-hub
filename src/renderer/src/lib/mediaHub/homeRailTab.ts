// Which of Home's two rails — Recommended or Planned — is the open tab.
//
// Module-level rather than component state, for the same reason
// hooks.ts's startup fallbacks are: Home UNMOUNTS when a title is opened
// from it, so anything held in a useState is gone by the time the person
// presses Back. The remembered place (pagePosition.ts) holds the `planned`
// rail's offset and the card focused in it, and neither is on the page if
// Home comes back with Recommended selected.
//
// Deliberately not persisted to storage: this is "where you were a moment
// ago", not a preference. A cold start opens on Recommended.

export type HomeRailTab = 'picks' | 'planned'

let active: HomeRailTab = 'picks'

/** Read at mount. Changes only through a click, which re-renders the carousel
 *  that made it — nothing else subscribes, so there is no torn state. */
export function activeHomeRailTab(): HomeRailTab {
  return active
}

export function setActiveHomeRailTab(tab: HomeRailTab): void {
  active = tab
}
