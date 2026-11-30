// The quick status actions on a card — Plan to watch and Not interested —
// and what keeps them easy to take back.
//
// Pinned here: the toast each one raises carries an Undo that runs exactly
// the reversal it was given, and it goes away by itself after a few seconds
// rather than waiting to be dismissed like the whole-show Undo does
// (statusToasts.ts, notificationTtl.ts). An Undo pressed after the title
// already went back another way does nothing (toggleApplies). Remove from
// plan, from the card menu or the library side panel, has the same Undo,
// and an Undo raises no toast of its own. Removing a dislike offers no
// Undo: Not interested is already the way back.
//
// The Movies, Series and Anime grids (LibraryTile in AnimeLibraryPage.tsx)
// open the same card menu as MediaCard, on right-click and on a "..."
// button that also works from the keyboard, and a right-click does not
// also select the tile; the side panel
// can take a title off the plan without the pill's trip through watched.
// Those are read from the source: the components need the CSS-module
// build to render, and what matters is which handler each event reaches.
//
// Disliked titles are hidden from browsing unless the person switched Hide
// Disliked off (preferences.ts's hideDislikedDefault; a false stored before
// that default is turned on once, by upgradeHideDislikedDefault at startup,
// and a choice made after it sticks), a page can still
// show them with its own toggle, and a disliked card is marked wherever it
// is shown: MediaCard, a library tile, the detail page's More like this
// cards, the hero and the assistant's title tiles. My Stuff's Planned and
// Lists tabs never hide one: a title planned and also disliked stays there,
// marked.
//
// A card acted on from Home's Recommended row, a For You rail or the hero
// keeps its slot, with its new state, until the route moves to a different
// top-level page; a title's page opened on top and the way back keep it
// (heldFeed.ts): the fresh feed has the title back at its old index, the
// other entries keep their order, and the snapshot remembered for the next
// launch is the fresh answer. The library side panel keeps the title it
// was showing when that title leaves every shelf (librarySelection.ts).
//
// The phone and TV Title screen has a Not interested button beside My
// List, on the bridge's disliked:add / disliked:remove (the same preload
// api app-ui is typed against), with a one-tap Undo after a dislike.
//
// Run with: npx tsx tests/statusActions.test.ts

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import {
  dislikedToast,
  planToastAfterStatus,
  plannedToast,
  QUICK_UNDO_MS,
  readShowsAnnouncedAt,
  rememberShowsAnnounced,
  showsToAnnounce,
  toastAfterPlanToggle,
  toggleApplies,
  unplannedToast
} from '../src/renderer/src/lib/mediaHub/statusToasts'
import {
  addNotification,
  MAX_NOTIFICATIONS,
  notificationTtlMs
} from '../src/renderer/src/lib/notificationTtl'
import {
  hideDislikedDefault,
  logoutSettings,
  upgradeHideDislikedDefault
} from '../src/main/media-hub/preferences'
import {
  heldPageAfterRoute,
  holdEntries,
  holdTouchedEntries
} from '../src/renderer/src/lib/mediaHub/heldFeed'
import {
  libraryMembershipKey,
  resolveLibrarySelection,
  stampLibrarySelection
} from '../src/renderer/src/lib/mediaHub/librarySelection'
import type { HomeRail, MediaItem, Recommendation } from '../src/renderer/src/types'
import { createApi, type ApiTransport } from '../src/preload/api'
import { MEDIA_HUB_CHANNELS } from '../src/shared/media-hub/ipc-channels'
import {
  applyWatchStateFilters,
  filterStateFromSearchParams
} from '../src/renderer/src/lib/mediaHub/categoryFilters'

let pass = 0
function check(name: string, fn: () => void): void {
  try {
    fn()
    pass++
    console.log(`  ok  ${name}`)
  } catch (error) {
    console.log(`FAIL  ${name}\n      ${(error as Error).message}`)
    process.exitCode = 1
  }
}

// --- undo toasts -------------------------------------------------------------

check('a plan toast names the title, is bound to the profile and undoes the plan', () => {
  let undone = 0
  const toast = plannedToast({ title: 'Dune' }, 'p1', () => undone++)
  assert.match(toast.message, /"Dune" is on your plan/)
  assert.equal(toast.profileId, 'p1')
  assert.equal(toast.action?.label, 'Undo')
  toast.action?.run()
  assert.equal(undone, 1)
})

check('a removal from the plan names the title and its Undo puts it back', () => {
  let undone = 0
  const toast = unplannedToast({ title: 'Dune' }, 'p1', () => undone++)
  assert.match(toast.message, /"Dune" is off your plan/)
  assert.equal(toast.profileId, 'p1')
  assert.equal(toast.action?.label, 'Undo')
  assert.equal(notificationTtlMs(toast), QUICK_UNDO_MS)
  toast.action?.run()
  assert.equal(undone, 1)
})

check('a dislike toast carries an Undo that takes the dislike back', () => {
  let undone = 0
  const toast = dislikedToast({ title: 'Dune' }, true, 'p1', () => undone++)
  assert.equal(toast.action?.label, 'Undo')
  assert.equal(toast.profileId, 'p1')
  assert.match(toast.message, /won't be recommended/)
  toast.action?.run()
  assert.equal(undone, 1)
})

check('removing a dislike says so and offers no Undo', () => {
  const toast = dislikedToast({ title: 'Dune' }, false, 'p1', () => {
    throw new Error('not offered')
  })
  assert.equal(toast.action, undefined)
  assert.match(toast.message, /see "Dune" again/)
})

check('the quick Undo toasts leave by themselves; other Undo toasts still wait', () => {
  const planned = plannedToast({ title: 'Dune' }, 'p1', () => {})
  const disliked = dislikedToast({ title: 'Dune' }, true, 'p1', () => {})
  assert.equal(notificationTtlMs(planned), QUICK_UNDO_MS)
  assert.equal(notificationTtlMs(disliked), QUICK_UNDO_MS)
  // The whole-show mark's Undo names no duration and stays until used.
  assert.equal(
    notificationTtlMs({ tone: 'success', action: { label: 'Undo', run: () => {} } }),
    null
  )
  assert.ok((notificationTtlMs({ tone: 'info' }) ?? 0) > 0)
})

check('a repeated toast replaces the one it repeats', () => {
  const retry = (id: string) => ({
    id,
    tone: 'error' as const,
    message: 'No source found for Dune.',
    action: { label: 'Retry', run: () => {} }
  })
  const other = { id: 'b', tone: 'error' as const, message: 'No source found for Alien.' }
  const first = addNotification([], retry('a'))
  const second = addNotification([...first.kept, other], retry('c'))
  assert.deepEqual(
    second.kept.map((x) => x.id),
    ['b', 'c']
  )
  assert.deepEqual(
    second.dropped.map((x) => x.id),
    ['a']
  )
  // The same words with another action, or for another profile, are not a repeat.
  const undo = { id: 'd', tone: 'error' as const, message: retry('').message }
  assert.equal(addNotification(second.kept, undo).dropped.length, 0)
  assert.equal(addNotification([retry('e')], { ...retry('f'), profileId: 'p2' }).dropped.length, 0)
})

check('a failed Play is a repeat only of the same title, whatever the words', () => {
  // The failed-Play message names the reason, never the title, so two titles
  // failing alike say the same thing; the key is what tells them apart.
  const failed = (id: string, title: string) => ({
    id,
    tone: 'error' as const,
    message: 'Finding the best source timed out. Check the connection and try again.',
    key: `play-failed:${title}`,
    action: { label: 'Retry', run: () => {} }
  })
  const two = addNotification([failed('a', 'dune')], failed('b', 'alien'))
  assert.deepEqual(
    two.kept.map((x) => x.id),
    ['a', 'b']
  )
  assert.equal(two.dropped.length, 0)
  const again = addNotification(two.kept, failed('c', 'dune'))
  assert.deepEqual(
    again.kept.map((x) => x.id),
    ['b', 'c']
  )
  assert.deepEqual(
    again.dropped.map((x) => x.id),
    ['a']
  )
  // A keyed toast and an unkeyed one in the same words are not a repeat.
  const unkeyed = { ...failed('d', 'dune'), key: undefined }
  assert.equal(addNotification(again.kept, unkeyed).dropped.length, 0)
  // The same title failing for another reason, in other words, is still a
  // repeat: one Retry per title, saying the latest reason.
  const otherReason = { ...failed('e', 'dune'), message: 'No playable source was found.' }
  const latest = addNotification(again.kept, otherReason)
  assert.deepEqual(
    latest.kept.map((x) => x.id),
    ['b', 'e']
  )
  assert.deepEqual(
    latest.dropped.map((x) => x.id),
    ['c']
  )
})

check('the launch toast names only show rows added to since the last toast, per profile', () => {
  const store = new Map<string, string>()
  const g = globalThis as { window?: unknown }
  const before = g.window
  g.window = {
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value)
    }
  }
  try {
    const rows = [
      { id: 'a', at: 100 },
      { id: 'b', at: 200 }
    ]
    // Nothing announced yet: every row is new.
    assert.deepEqual(showsToAnnounce(rows, readShowsAnnouncedAt('p1')), rows)
    rememberShowsAnnounced('p1', 200)
    // The next launch, the same rows: nothing to say.
    assert.deepEqual(showsToAnnounce(rows, readShowsAnnouncedAt('p1')), [])
    // A pass adds to one row (its `at` moves on): only that one is named.
    const later = [rows[0], { id: 'b', at: 300 }]
    assert.deepEqual(
      showsToAnnounce(later, readShowsAnnouncedAt('p1')).map((row) => row.id),
      ['b']
    )
    // Another profile keeps its own record.
    assert.equal(readShowsAnnouncedAt('p2'), 0)
  } finally {
    g.window = before
  }
  // No storage at all: everything is named, nothing throws.
  assert.equal(readShowsAnnouncedAt('p1'), 0)
  rememberShowsAnnounced('p1', 5)
})

check('the toast column is capped, and a toast that waits is kept over one that passes', () => {
  const waiting = (id: string) => ({
    id,
    tone: 'success' as const,
    message: `Marked show ${id}`,
    action: { label: 'Undo', run: () => {} }
  })
  let list = Array.from({ length: MAX_NOTIFICATIONS - 1 }, (_, i) => waiting(`w${i}`))
  list = addNotification(list, { id: 'synced', tone: 'info' as const, message: 'Synced' }).kept
  assert.equal(list.length, MAX_NOTIFICATIONS)
  // Full: the passing "Synced" goes before any Undo.
  const next = addNotification(list, waiting('new'))
  assert.equal(next.kept.length, MAX_NOTIFICATIONS)
  assert.deepEqual(
    next.dropped.map((x) => x.id),
    ['synced']
  )
  // Nothing passing left: the oldest goes, and the new one is always kept.
  const after = addNotification(next.kept, waiting('newer'))
  assert.deepEqual(
    after.dropped.map((x) => x.id),
    ['w0']
  )
  assert.equal(after.kept.at(-1)?.id, 'newer')
})

check('an Undo reverses only a change that is still there', () => {
  // A plain click (no target) always toggles.
  assert.equal(toggleApplies(false), true)
  assert.equal(toggleApplies(true), true)
  // An Undo names the state it restores and runs only if the title is not
  // already in it.
  assert.equal(toggleApplies(true, false), true)
  assert.equal(toggleApplies(false, false), false)
  assert.equal(toggleApplies(false, true), true)
  assert.equal(toggleApplies(true, true), false)
  // The sequence it guards: Plan, then Remove from plan from the card
  // menu, then the plan toast's Undo. The Undo must not plan it again.
  let planned = new Set<string>()
  const toggle = (id: string, to?: boolean): void => {
    if (!toggleApplies(planned.has(id), to)) return
    planned = new Set(planned)
    if (planned.has(id)) planned.delete(id)
    else planned.add(id)
  }
  toggle('dune')
  toggle('dune')
  toggle('dune', false)
  assert.equal(planned.has('dune'), false)
  // And while the plan is still there, the Undo takes it off.
  toggle('dune')
  toggle('dune', false)
  assert.equal(planned.has('dune'), false)
})

check('both toggles in AppStateContext check the Undo target before acting', () => {
  const context = fs.readFileSync(
    path.resolve(__dirname, '../src/renderer/src/context/AppStateContext.tsx'),
    'utf8'
  )
  assert.match(context, /if \(!toggleApplies\(myListRef\.current\.has\(media\.id\), to\)\) return/)
  assert.match(context, /if \(!toggleApplies\(prev\.has\(media\.id\), to\)\) return prev/)
  assert.match(context, /toastAfterPlanToggle\(result\?\.tracked, fromUndo\)/)
  assert.match(context, /if \(planToastAfterStatus\(status, wasPlanned, episodes\)\)/)
  // Every Undo that runs the plan toggle says so, so it raises no toast.
  assert.match(context, /plannedToast\([^;]*toggleMyListRef\.current\(media, false, true\)/)
  assert.match(context, /unplannedToast\([^;]*toggleMyListRef\.current\(media, true, true\)/)
  // That Undo (fromUndo, back onto the plan) restores the removed row
  // rather than toggling a fresh one in; every other press is the toggle.
  assert.match(
    context,
    /fromUndo && to === true \? tracking\?\.restorePlan\(payload\) : tracking\?\.toggle\(payload\)/
  )
  assert.match(
    context,
    /plannedToast\(media, result\.profileId, \(\) => toggleMyList\(media, false, true\)\)/
  )
})

check('the restore behind that Undo reaches the services as an add', () => {
  // The removal was pushed by the toggle; the Undo must be pushed as an add,
  // as planning the title again would be.
  const tracking = fs.readFileSync(
    path.resolve(__dirname, '../src/main/media-hub/tracking.ts'),
    'utf8'
  )
  const start = tracking.indexOf('MEDIA_HUB_CHANNELS.trackingRestorePlan,')
  assert.ok(start > 0, 'the restore handler is registered')
  const body = tracking.slice(start, tracking.indexOf('MEDIA_HUB_CHANNELS.', start + 40))
  assert.match(body, /pushLocalPlanChange\([\s\S]*,\s*true\s*\)/)
  assert.doesNotMatch(body, /pushLocalPlanChange\([\s\S]*,\s*false\s*\)/)
})

check(
  'the plan toggle raises the plan toast for a plan and the removal toast for a removal',
  () => {
    assert.equal(toastAfterPlanToggle(true, false), 'planned')
    assert.equal(toastAfterPlanToggle(false, false), 'unplanned')
    // No answer from the write (no bridge, or a failed call): no toast.
    assert.equal(toastAfterPlanToggle(undefined, false), null)
    // An Undo is not offered another.
    assert.equal(toastAfterPlanToggle(true, true), null)
    assert.equal(toastAfterPlanToggle(false, true), null)
  }
)

check('the status pill raises the plan toast only for a new plan', () => {
  assert.equal(planToastAfterStatus('planned', false, undefined), true)
  // Already planned: the Undo would take it somewhere it was not.
  assert.equal(planToastAfterStatus('planned', true, undefined), false)
  // Watched and not watched are not plans.
  assert.equal(planToastAfterStatus('watched', false, undefined), false)
  assert.equal(planToastAfterStatus('unwatched', true, undefined), false)
  // A replay of the whole-show Undo is not offered another.
  assert.equal(planToastAfterStatus('planned', false, []), false)
})

// --- the library grids' card menu ------------------------------------------

const libraryPage = fs.readFileSync(
  path.resolve(__dirname, '../src/renderer/src/components/category/AnimeLibraryPage.tsx'),
  'utf8'
)

/** One top-level function's source, up to the next top-level function. */
function functionSource(source: string, name: string): string {
  const start = source.indexOf(`\nfunction ${name}(`)
  assert.ok(start >= 0, `${name} not found`)
  const rest = source.slice(start + 1)
  const end = rest.search(/\n(export )?function /)
  return end < 0 ? rest : rest.slice(0, end)
}

/** The body of the JSX handler `prop={...}` inside `source`. */
function handlerSource(source: string, prop: string): string {
  const start = source.indexOf(`${prop}={`)
  assert.ok(start >= 0, `${prop} not found`)
  let depth = 0
  for (let i = start + prop.length + 1; i < source.length; i++) {
    if (source[i] === '{') depth++
    else if (source[i] === '}' && --depth === 0) return source.slice(start, i + 1)
  }
  throw new Error(`${prop} is not closed`)
}

check('a right-click on a library tile opens the card menu and does not select it', () => {
  const tile = functionSource(libraryPage, 'LibraryTile')
  const handler = handlerSource(tile, 'onContextMenu')
  assert.match(handler, /preventDefault\(\)/)
  assert.match(handler, /openContextMenu\(event\.clientX, event\.clientY, media\)/)
  assert.ok(!handler.includes('onSelect'), 'the right-click handler selects the tile')
})

check('a library tile has a "..." button that opens the menu without selecting', () => {
  const tile = functionSource(libraryPage, 'LibraryTile')
  const at = tile.indexOf('More actions for')
  assert.ok(at >= 0, 'no "..." button on the tile')
  const button = tile.slice(tile.lastIndexOf('<button', at), at)
  assert.match(button, /stopPropagation\(\)[\s\S]*openContextMenu\(/)
})

check('Enter or Space on a tile button reaches the button, and a focused button is shown', () => {
  const tile = functionSource(libraryPage, 'LibraryTile')
  const keys = handlerSource(tile, 'onKeyDown')
  // The tile's own handler steps aside for a key pressed on a child, before
  // it would cancel that key's click and select the tile.
  const guard = keys.indexOf('if (event.target !== event.currentTarget) return')
  assert.ok(guard >= 0, 'the tile handles keys pressed on its buttons')
  assert.ok(guard < keys.indexOf('onSelect(media)'))
  const css = fs.readFileSync(
    path.resolve(__dirname, '../src/renderer/src/components/category/AnimeLibraryPage.module.css'),
    'utf8'
  )
  assert.match(css, /\.tile:has\(\.tileOpen:focus-visible\) \.tileOpen \{\s*opacity: 1;/)
})

check('the library side panel can take a title off the plan on its own', () => {
  const panel = functionSource(libraryPage, 'LibraryDetails')
  assert.match(panel, /myList\.has\(media\.id\) &&/)
  assert.match(panel, /toggleMyList\(media, false\)[\s\S]*Remove from plan/)
})

// --- Hide Disliked on by default --------------------------------------------

check('Hide Disliked is on unless the person turned it off', () => {
  assert.equal(hideDislikedDefault({}), true)
  assert.equal(hideDislikedDefault({ hideDislikedDefault: true }), true)
  assert.equal(hideDislikedDefault({ hideDislikedDefault: false }), false)
  // Signing out keeps the choice, and keeps an unset one unset-and-on.
  assert.equal(logoutSettings({}).hideDislikedDefault, true)
  assert.equal(logoutSettings({ hideDislikedDefault: false }).hideDislikedDefault, false)
})

check('a stored false from before the default is turned on once, then the choice sticks', () => {
  // Switched off in Settings, or written by an earlier version's sign-out.
  const upgraded = upgradeHideDislikedDefault({ theme: 'neon', hideDislikedDefault: false })
  assert.deepEqual(upgraded, {
    theme: 'neon',
    hideDislikedDefault: true,
    hideDislikedDefaultMigrated: true
  })
  assert.equal(hideDislikedDefault(upgraded ?? {}), true)
  // Never stored: nothing to turn on, only the record.
  assert.deepEqual(upgradeHideDislikedDefault({}), { hideDislikedDefaultMigrated: true })
  // Switched off after the upgrade: left alone on every later launch.
  assert.equal(
    upgradeHideDislikedDefault({ hideDislikedDefault: false, hideDislikedDefaultMigrated: true }),
    null
  )
  // A sign-out keeps the record with the choice, or the next launch would
  // turn it on again.
  const signedOut = logoutSettings({
    hideDislikedDefault: false,
    hideDislikedDefaultMigrated: true
  })
  assert.equal(signedOut.hideDislikedDefault, false)
  assert.equal(signedOut.hideDislikedDefaultMigrated, true)
  assert.equal(upgradeHideDislikedDefault(signedOut), null)
  assert.equal('hideDislikedDefaultMigrated' in logoutSettings({}), false)
  // The desktop and the headless backend both start through startBackend,
  // which runs the upgrade before anything reads the setting.
  const backend = fs.readFileSync(path.resolve(__dirname, '../src/main/backend.ts'), 'utf8')
  const start = backend.slice(
    backend.indexOf('export function startBackend('),
    backend.indexOf('export function stopBackend(')
  )
  assert.match(
    start,
    /upgradeHideDislikedDefault\(readSettings\(\)\)[\s\S]*writeSettings\(upgraded\)/
  )
  assert.ok(
    start.indexOf('upgradeHideDislikedDefault(') < start.lastIndexOf('registerMediaHubIpc()')
  )
})

check('a browse page starts from the default and its own toggle can show disliked titles', () => {
  const defaults = { hideWatched: false, hideCompleted: false, hideDisliked: true }
  const fresh = filterStateFromSearchParams(new URLSearchParams(), defaults)
  assert.equal(fresh.hideDisliked, true)
  const shown = filterStateFromSearchParams(new URLSearchParams('hideDisliked=0'), defaults)
  assert.equal(shown.hideDisliked, false)
  const items = [
    { id: 'a', disliked: true },
    { id: 'b', disliked: false }
  ]
  assert.deepEqual(
    applyWatchStateFilters(items as never[], fresh).map((item: { id: string }) => item.id),
    ['b']
  )
  assert.equal(applyWatchStateFilters(items as never[], shown).length, 2)
})

check('My Stuff keeps a disliked title on the Planned and Lists tabs', () => {
  const myStuff = fs.readFileSync(
    path.resolve(__dirname, '../src/renderer/src/routes/MyStuffPage.tsx'),
    'utf8'
  )
  // The one filter those two tabs read, with Hide Disliked off whatever the
  // setting says; the cards they draw are MediaCard, which marks it.
  const filters = myStuff.match(/const hideFilters = useMemo\([\s\S]*?\n {2}\)/)?.[0] ?? ''
  assert.match(filters, /hideDisliked: false/)
  assert.doesNotMatch(filters, /hideDislikedDefault/)
  assert.match(myStuff, /applyWatchStateFilters\(listRows, hideFilters\)/)
  assert.match(myStuff, /tab === 'planned' && <ListsView watchlist=\{listItems\}/)
  assert.match(myStuff, /tab === 'list' && <ListsView watchlist=\{listItems\}/)
  // Not for me lists them all, unfiltered.
  assert.match(myStuff, /useCatalogByIds\(dislikedIds, adaptCatalogItems, indexRevision\)/)
  // The Mood pages keep the setting.
  for (const file of ['components/home/MoodBrowser.tsx', 'routes/MoodExplorePage.tsx']) {
    const source = fs.readFileSync(path.resolve(__dirname, '../src/renderer/src', file), 'utf8')
    assert.match(source, /hideDisliked: mediaHubSettings\?\.hideDislikedDefault \?\? true/, file)
  }
})

check('every renderer reader of the setting falls back to on', () => {
  const root = path.resolve(__dirname, '../src/renderer/src')
  const offenders: string[] = []
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (/\.tsx?$/.test(entry.name)) {
        if (/hideDislikedDefault \?\? false/.test(fs.readFileSync(full, 'utf8')))
          offenders.push(full)
      }
    }
  }
  walk(root)
  assert.deepEqual(offenders, [])
})

check('a disliked card is marked on MediaCard and on a library tile', () => {
  const card = fs.readFileSync(
    path.resolve(
      __dirname,
      '../src/renderer/src/components/home/RecommendationCarousel/MediaCard.tsx'
    ),
    'utf8'
  )
  assert.match(card, /const disliked = dislikedIds\.has\(media\.id\)/)
  assert.match(card, /disliked \? styles\.cardDisliked/)
  assert.match(card, /\{disliked && \([\s\S]*?Not interested/)
  const tile = functionSource(libraryPage, 'LibraryTile')
  assert.match(tile, /const disliked = dislikedIds\.has\(media\.id\)/)
  assert.match(tile, /disliked \? styles\.tileDisliked/)
  assert.match(tile, /\{disliked && \([\s\S]*?Not interested/)
})

check('a disliked title is marked on the More like this cards, the hero and the AI tiles', () => {
  const read = (file: string): string =>
    fs.readFileSync(path.resolve(__dirname, '../src/renderer/src', file), 'utf8')
  const similar = read('components/detail/SimilarPanel.tsx')
  assert.match(similar, /const disliked = dislikedIds\.has\(item\.id\)/)
  assert.match(similar, /disliked \? styles\.cardItemDisliked/)
  assert.match(similar, /\{disliked && \([\s\S]*?Not interested/)
  // The hero: a title disliked from Home stays there until the page is left.
  const hero = read('components/home/FeaturedHero/FeaturedMetadata.tsx')
  assert.match(hero, /const disliked = dislikedIds\.has\(item\.id\)/)
  assert.match(hero, /\{disliked && \([\s\S]*?Not interested/)
  const ai = read('components/overlays/AIResponsePanel.tsx')
  assert.equal(ai.match(/disliked=\{dislikedIds\.has\(media\.id\)\}/g)?.length, 2)
  assert.match(ai, /disliked \? styles\.aiTileDisliked/)
})

// --- a card acted on keeps its slot -----------------------------------------

const ids = (list: readonly { id: string }[]): string[] => list.map((entry) => entry.id)
const same = (entry: { id: string }) => entry

check('a held title goes back to the index it had, the rest keep their order', () => {
  const previous = ['a', 'b', 'c', 'd'].map((id) => ({ id }))
  const next = ['a', 'c', 'd', 'e'].map((id) => ({ id }))
  const held = new Set(['b'])
  assert.deepEqual(ids(holdEntries(previous, next, held, (x) => x.id, same)), [
    'a',
    'b',
    'c',
    'd',
    'e'
  ])
})

check('several held titles, the first one included, each land at their old index', () => {
  const previous = ['a', 'b', 'c', 'd', 'e'].map((id) => ({ id }))
  const next = ['c', 'e', 'f'].map((id) => ({ id }))
  const held = new Set(['a', 'b', 'd'])
  assert.deepEqual(ids(holdEntries(previous, next, held, (x) => x.id, same)), [
    'a',
    'b',
    'c',
    'd',
    'e',
    'f'
  ])
})

check('a held title still in the fresh feed takes its old slot with the fresh copy', () => {
  const previous = [
    { id: 'a', v: 1 },
    { id: 'b', v: 1 }
  ]
  const next = [
    { id: 'b', v: 2 },
    { id: 'a', v: 2 }
  ]
  const result = holdEntries(previous, next, new Set(['a']), (x) => x.id, same)
  assert.deepEqual(result, [
    { id: 'a', v: 2 },
    { id: 'b', v: 2 }
  ])
})

check('a held id that was not on screen is left where the fresh feed put it', () => {
  const previous = [{ id: 'a' }]
  const next = [{ id: 'b' }, { id: 'z' }]
  assert.deepEqual(ids(holdEntries(previous, next, new Set(['z']), (x) => x.id, same)), ['b', 'z'])
})

function media(id: string, extra: Partial<MediaItem> = {}): MediaItem {
  return { id, title: id, mediaType: 'movie', ...extra } as MediaItem
}
function rec(id: string, extra: Partial<MediaItem> = {}): Recommendation {
  return { media: media(id, extra), reasons: [] } as unknown as Recommendation
}

check('the recommendations, the hero pool and the rails all hold the title', () => {
  const previous = {
    recommendations: [rec('a'), rec('b'), rec('c')],
    featured: [media('a'), media('b'), media('c')],
    rails: [{ id: 'genre:x', title: 'X', items: [media('b'), media('c')] }] as HomeRail[]
  }
  const next = {
    recommendations: [rec('a'), rec('c')],
    featured: [media('a'), media('c')],
    rails: [{ id: 'genre:x', title: 'X', items: [media('c')] }] as HomeRail[],
    preferredGenres: []
  }
  const held = new Map([['b', { watched: true, completed: true }]])
  const result = holdTouchedEntries(previous, next, held, new Set(['b']))
  assert.deepEqual(
    result.recommendations.map((r) => r.media.id),
    ['a', 'b', 'c']
  )
  assert.deepEqual(ids(result.featured), ['a', 'b', 'c'])
  assert.deepEqual(ids(result.rails[0].items), ['b', 'c'])
  // The held copy carries the change and the fresh plan state.
  const held0 = result.recommendations[1].media
  assert.equal(held0.completed, true)
  assert.equal(held0.watched, true)
  assert.equal(held0.inMyList, true)
  assert.equal(result.featured[1].completed, true)
  // Other fields of the fresh feed come through untouched.
  assert.deepEqual(result.preferredGenres, [])
})

check("the library pages' per-kind shelves hold the title too", () => {
  const previous = {
    recommendations: [] as Recommendation[],
    featured: [] as MediaItem[],
    rails: [] as HomeRail[],
    byKind: { movie: [rec('a'), rec('b'), rec('c')] }
  }
  const next = {
    recommendations: [] as Recommendation[],
    featured: [] as MediaItem[],
    rails: [] as HomeRail[],
    byKind: { movie: [rec('a'), rec('c')], series: [rec('s')] }
  }
  const held = new Map([['b', {}]])
  const result = holdTouchedEntries(previous, next, held, new Set(['b']))
  assert.deepEqual(
    result.byKind.movie?.map((r) => r.media.id),
    ['a', 'b', 'c']
  )
  assert.equal(result.byKind.movie?.[1].media.inMyList, true)
  assert.deepEqual(
    result.byKind.series?.map((r) => r.media.id),
    ['s']
  )
})

check('with nothing held the fresh feed is returned as it is', () => {
  const next = { recommendations: [rec('a')], featured: [media('a')], rails: [] as HomeRail[] }
  const previous = {
    recommendations: [rec('b')],
    featured: [media('b')],
    rails: [] as HomeRail[]
  }
  assert.equal(holdTouchedEntries(previous, next, new Map(), new Set()), next)
})

const hooksSource = fs.readFileSync(
  path.resolve(__dirname, '../src/renderer/src/lib/mediaHub/hooks.ts'),
  'utf8'
)
const contextSource = fs.readFileSync(
  path.resolve(__dirname, '../src/renderer/src/context/AppStateContext.tsx'),
  'utf8'
)

check('the home feed holds only within one library, and remembers the fresh answer', () => {
  assert.match(hooksSource, /previous && sameLibrary && heldNow\.size > 0/)
  assert.match(hooksSource, /holdTouchedEntries\(previous, next, heldNow, trackedIds\)/)
  assert.match(hooksSource, /rememberHomeFeed\(\{\s*featured: next\.featured,/)
})

check('a title page opened on top keeps the holds; another top-level page lets them go', () => {
  // Home, a title's page, a person's page from it, and back.
  let state = heldPageAfterRoute(null, '/')
  assert.deepEqual(state, { page: '/', release: false })
  for (const pathname of ['/movies/tt0111161', '/people/Frank%20Darabont', '/series/tt1']) {
    state = heldPageAfterRoute(state.page, pathname)
    assert.deepEqual(state, { page: '/', release: false }, pathname)
  }
  state = heldPageAfterRoute(state.page, '/')
  assert.deepEqual(state, { page: '/', release: false })
  // A different top-level page, straight or by way of a title's page.
  assert.deepEqual(heldPageAfterRoute('/', '/movies'), { page: '/movies', release: true })
  state = heldPageAfterRoute('/', '/anime/kitsu:1')
  assert.deepEqual(heldPageAfterRoute(state.page, '/settings'), {
    page: '/settings',
    release: true
  })
  assert.deepEqual(heldPageAfterRoute('/', '/my-stuff'), { page: '/my-stuff', release: true })
  // Opened on a title, then to Home: nothing on screen before to leave.
  state = heldPageAfterRoute(null, '/movies/tt1')
  assert.deepEqual(state, { page: null, release: false })
  assert.deepEqual(heldPageAfterRoute(state.page, '/'), { page: '/', release: false })
})

check('the status actions hold the title, and leaving the page lets it go and refetches', () => {
  for (const name of ['toggleMyList', 'toggleDisliked', 'setTitleStatus']) {
    const start = contextSource.indexOf(`const ${name} = useCallback(`)
    assert.ok(start >= 0, `${name} not found`)
    const body = contextSource.slice(start, contextSource.indexOf('\n  )\n', start))
    assert.match(body, /holdInFeed\(/, `${name} does not hold the title`)
  }
  assert.match(
    contextSource,
    /heldPageAfterRoute\(heldPageRef\.current, location\.pathname\)[\s\S]*?if \(!release \|\| heldFeedRef\.current\.size === 0\) return\s*heldFeedRef\.current\.clear\(\)\s*refreshHomeFeedForHeld\(\)\s*\}, \[location\.pathname,/
  )
})

check(
  "Continue Watching's Remove raises the off-your-plan toast, whose Undo restores the row",
  () => {
    const source = contextSource.replace(/\r\n/g, '\n')
    const start = source.indexOf('const removeContinueWatching = useCallback(')
    assert.ok(start >= 0, 'removeContinueWatching not found')
    const body = source.slice(start, source.indexOf('\n  )\n', start))
    // Only once the toggle answered that the title is off the plan.
    assert.match(body, /if \(result\?\.tracked === false\) \{/)
    // The plan set drops the title first, so the Undo's toggleApplies check
    // sees it unplanned and goes ahead.
    assert.match(body, /setMyList\(\(prev\) => \{[\s\S]*?next\.delete\(trackedId\)/)
    // The Undo is the plan toggle's own (fromUndo, to true), which sends
    // restorePlan rather than planning the title afresh.
    assert.match(
      body,
      /unplannedToast\(removed, activeProfileId, \(\) =>\s*toggleMyListRef\.current\(removed, true, true\)/
    )
    assert.match(source, /fromUndo && to === true \? tracking\?\.restorePlan\(payload\)/)
  }
)

check('a profile switch asks for a catch-up, with the ten minutes counted per profile', () => {
  const hook = fs
    .readFileSync(path.resolve(__dirname, '../src/renderer/src/hooks/useServiceCatchUp.ts'), 'utf8')
    .replace(/\r\n/g, '\n')
  // The gap is read for the profile on screen, and each ask is stamped
  // against that profile.
  assert.match(hook, /lastAsked\.get\(profileRef\.current\) \?\? 0\) >= FOCUS_GAP_MS\) ask\(\)/)
  assert.match(hook, /lastAsked\.set\(profileRef\.current, Date\.now\(\)\)/)
  // A change of profile asks (if that profile is due), and a switch that
  // lands while a pass runs is asked for once the pass ends.
  assert.match(
    hook,
    /if \(profileRef\.current === activeProfileId\) return\s*profileRef\.current = activeProfileId\s*askIfDueRef\.current\?\.\(\)\s*\}, \[activeProfileId\]\)/
  )
  assert.match(hook, /if \(running\) \{\s*askAfter = true/)
  assert.match(hook, /if \(askAfter\) \{\s*askAfter = false\s*askIfDue\(\)/)
})

check('a MyAnimeList Apply that partly fails says why and keeps only the failed rows', () => {
  const sections = fs
    .readFileSync(
      path.resolve(__dirname, '../src/renderer/src/routes/MediaHubSettingsSections.tsx'),
      'utf8'
    )
    .replace(/\r\n/g, '\n')
  const apply = sections.slice(
    sections.indexOf('async function applyReconcile'),
    sections.indexOf(
      'const connected = status?.connected',
      sections.indexOf('async function applyReconcile')
    )
  )
  // Each list keeps the rows an error names, by that list's own id.
  assert.match(
    apply,
    /toLocal: preview\.toLocal\.filter\(\(item\) => failed\('kitsuId', item\.kitsuId\)\)/
  )
  assert.match(apply, /toMal: preview\.toMal\.filter\(\(item\) => failed\('malId', item\.malId\)\)/)
  assert.match(apply, /failed\('targetId', item\.targetId\)/)
  // No failure clears the preview, as before.
  assert.match(apply, /: null\s*\)/)
  // The first reason follows the count.
  assert.match(apply, /const reason = result\.errors\[0\]\?\.error/)
  assert.match(apply, /\}\.\$\{reason \? ` \$\{reason\}` : ''\}`/)
})

check('Sync review asks for at most four shows at once, and only for rows on screen', () => {
  // Read from the source: the panel needs the CSS-module build to render.
  const panel = fs
    .readFileSync(
      path.resolve(__dirname, '../src/renderer/src/components/overlays/SyncReviewPanel.tsx'),
      'utf8'
    )
    .replace(/\r\n/g, '\n')
  assert.match(panel, /const LOOKUPS_AT_ONCE = 4\n/)
  assert.match(panel, /while \(lookupsRunning < LOOKUPS_AT_ONCE && waitingLookups\.length > 0\)/)
  // A slot is given back whether the lookup worked or not.
  assert.match(panel, /lookup\(\)\.then\(done, done\)/)
  const hook = panel.slice(
    panel.indexOf('function useSeasonEpisodes('),
    panel.indexOf('function useSeenOnScreen(')
  )
  // Nothing is asked before the row is seen, or again once it is cached.
  assert.match(hook, /if \(!visible \|\| listedCache\.has\(row\.id\)\) return/)
  // Every lookup goes through the queue, and a row that goes before its
  // turn takes its lookup back out.
  assert.match(hook, /const drop = queueLookup\(\(\) =>\s*api\s*\.meta\(row\.type, row\.id\)/)
  assert.match(hook, /current = false\s*drop\(\)/)
  assert.equal(hook.match(/\.meta\(/g)?.length, 1)
  assert.match(panel, /const listed = useSeasonEpisodes\(row, onScreen\)/)
  assert.match(panel, /<div ref=\{rowRef\} className=\{styles\.showRow\}>/)
  // "On screen" is inside the scrolling list, with a margin there: the
  // viewport's margin never reached rows the list clips.
  assert.match(panel, /\{ root: node\.parentElement, rootMargin: '300px' \}/)
})

// --- the library side panel keeps its title ----------------------------------

check('the side panel keeps the selected title after it leaves every shelf', () => {
  const hero = media('hero')
  const picked = media('picked', { inMyList: false })
  const fresh = media('picked', { inMyList: true })
  assert.equal(resolveLibrarySelection([[hero, fresh]], picked, hero), fresh)
  assert.equal(resolveLibrarySelection([[hero]], picked, hero), picked)
  assert.equal(resolveLibrarySelection([[hero]], null, hero), hero)
})

check('a filter, Hide toggle or search that hides the selected title moves the panel on', () => {
  const hero = media('hero')
  const picked = media('picked')
  const fresh = media('picked', { inMyList: true })
  // The query changed since it was picked, and the title is gone: the hero.
  assert.equal(resolveLibrarySelection([[hero]], picked, hero, true), hero)
  // The query changed, and the title is still on the page: kept, fresh copy.
  assert.equal(resolveLibrarySelection([[hero, fresh]], picked, hero, true), fresh)
  // Nothing selected is unchanged.
  assert.equal(resolveLibrarySelection([[hero]], null, hero, true), hero)
  // The page stamps the query each render (stampLibrarySelection) and
  // compares the stamp with the membership key, not the whole filter state.
  const page = fs
    .readFileSync(
      path.resolve(__dirname, '../src/renderer/src/components/category/AnimeLibraryPage.tsx'),
      'utf8'
    )
    .replace(/\r\n/g, '\n')
  assert.match(page, /const queryKey = libraryMembershipKey\(\s*filters,/)
  assert.match(
    page,
    /const selectionStamp = stampLibrarySelection\(\s*selectedUnder,\s*selectionPools,\s*selection,\s*queryKey\s*\)\s*if \(selectionStamp !== selectedUnder\) setSelectedUnder\(selectionStamp\)/
  )
  assert.match(page, /activeHero,\s*membershipKnown && selectionStamp\.query !== queryKey\s*\)/)
  // "On the page" is what the page draws: Popular too, and under a search
  // only its results and the hero.
  assert.match(
    page,
    /searchActive\s*\?\s*\[browseItems, heroItems\]\s*:\s*\[browseItems, continuing, recommended, popular, heroItems\]/
  )
  // An empty grid while a new query's first page (or the search) loads is
  // not a filter that hid the title. The same for the plan-to-watch list
  // while the Planned filter is reading it.
  assert.match(
    page,
    /const membershipKnown = searchActive\s*\?\s*!categorySearch\.loading\s*:\s*filters\.planned\s*\?\s*!planned\.loading \|\| planned\.failed\s*:\s*arrayFallback \|\| !browse\.loading/
  )
})

check('a title picked from Popular, or a grid still loading, keeps the panel', () => {
  const hero = media('hero')
  const picked = media('picked')
  const base = filterStateFromSearchParams(new URLSearchParams())
  const q1 = libraryMembershipKey(base, '')
  const q2 = libraryMembershipKey({ ...base, genre: 'Drama' }, '')
  let stamp = stampLibrarySelection({ selection: null, query: q1 }, [[hero, picked]], picked, q1)
  // A filter changed and the grid is still empty, loading its first page:
  // nothing is known to have hidden it, so it is held, and the stamp waits.
  stamp = stampLibrarySelection(stamp, [[], [hero]], picked, q2)
  assert.equal(stamp.query, q1)
  const membershipKnown = false
  assert.equal(
    resolveLibrarySelection([[], [hero]], picked, hero, membershipKnown && stamp.query !== q2),
    picked
  )
  // If the page loads without it, the filter hid it: the hero.
  assert.equal(resolveLibrarySelection([[], [hero]], picked, hero, stamp.query !== q2), hero)
  // If it arrives with it (or Popular still shows it), it was seen under
  // the new query, so it is held from here.
  stamp = stampLibrarySelection(stamp, [[], [], [], [picked], [hero]], picked, q2)
  assert.deepEqual(stamp, { selection: picked, query: q2 })
  assert.equal(
    resolveLibrarySelection([[], [hero]], picked, hero, stamp.query !== q2),
    picked,
    'acted on after it was seen, it stays'
  )
})

check('the side panel hold survives a re-sort, and a filter seen after the pick', () => {
  const hero = media('hero')
  const picked = media('picked')
  const base = filterStateFromSearchParams(new URLSearchParams())
  const q1 = libraryMembershipKey(base, '')
  // Sorting reorders the page and hides nothing: the same key.
  assert.equal(libraryMembershipKey({ ...base, sort: 'year-desc' }, ''), q1)
  // A filter, a Hide toggle or a search is a different one.
  const q2 = libraryMembershipKey({ ...base, genre: 'Drama' }, '')
  assert.notEqual(q2, q1)
  assert.notEqual(libraryMembershipKey({ ...base, hideWatched: !base.hideWatched }, ''), q1)
  assert.notEqual(libraryMembershipKey(base, 'dune'), q1)

  // Picked under q1, then acted on and gone from every shelf after a
  // re-sort: still held.
  let stamp = stampLibrarySelection({ selection: null, query: q1 }, [[hero, picked]], picked, q1)
  assert.deepEqual(stamp, { selection: picked, query: q1 })
  const resorted = libraryMembershipKey({ ...base, sort: 'title-asc' }, '')
  stamp = stampLibrarySelection(stamp, [[hero]], picked, resorted)
  assert.equal(resolveLibrarySelection([[hero]], picked, hero, stamp.query !== resorted), picked)

  // A filter changed and the title is still on the page: the stamp moves to
  // the new query, so acting on it afterwards (it leaves the page under the
  // same query) keeps it in the panel.
  const seen = stampLibrarySelection(stamp, [[hero, picked]], picked, q2)
  assert.deepEqual(seen, { selection: picked, query: q2 })
  const after = stampLibrarySelection(seen, [[hero]], picked, q2)
  assert.equal(after, seen, 'nothing changed, the same stamp')
  assert.equal(resolveLibrarySelection([[hero]], picked, hero, after.query !== q2), picked)

  // A filter that hides it once it has been seen: the stamp stays, and the
  // panel moves on.
  const q3 = libraryMembershipKey({ ...base, genre: 'Comedy' }, '')
  const hidden = stampLibrarySelection(after, [[hero]], picked, q3)
  assert.equal(hidden, after)
  assert.equal(resolveLibrarySelection([[hero]], picked, hero, hidden.query !== q3), hero)

  // A new pick is stamped with the query it was made under.
  const other = media('other')
  assert.deepEqual(stampLibrarySelection(hidden, [[hero]], other, q3), {
    selection: other,
    query: q3
  })
})

// --- the phone's Not interested ---------------------------------------------

check('the api app-ui is typed against reaches the disliked channels', () => {
  const calls: { channel: string; args: unknown[] }[] = []
  const transport: ApiTransport = {
    invoke: <T>(channel: string, ...args: unknown[]) => {
      calls.push({ channel, args })
      return Promise.resolve(undefined as T)
    },
    on: () => () => {},
    send: () => {}
  }
  const api = createApi(transport).mediaHub
  const item = { id: 'tt1', type: 'movie', title: 'Dune' } as Parameters<typeof api.disliked.add>[0]
  void api.disliked.add(item)
  void api.disliked.remove('tt1')
  void api.disliked.list()
  assert.deepEqual(
    calls.map((call) => call.channel),
    [
      MEDIA_HUB_CHANNELS.dislikedAdd,
      MEDIA_HUB_CHANNELS.dislikedRemove,
      MEDIA_HUB_CHANNELS.dislikedList
    ]
  )
  assert.deepEqual(calls[1].args, [{ id: 'tt1' }])
})

check('the phone Title screen sets and takes back Not interested, with an Undo', () => {
  const title = fs.readFileSync(path.resolve(__dirname, '../src/app-ui/screens/Title.tsx'), 'utf8')
  assert.match(title, /mediaHub\.disliked\.add\(item\)/)
  assert.match(title, /mediaHub\.disliked\.remove\(item\.id\)/)
  const button = title.slice(title.indexOf('title-screen__dislike'))
  assert.match(button, /onClick=\{\(\) => setDisliked\(!isDisliked\)\}/)
  assert.match(button, /setDisliked\(false\)\}>\s*Undo/)
})

// --- the card menu, the assistant note, Collections ------------------------
//
// Read from the source like the checks above: these need the app's context
// and the CSS-module build to render.

const rendererSource = (file: string): string =>
  fs.readFileSync(path.resolve(__dirname, '../src/renderer/src', file), 'utf8')

check('the card menu offers no Play on a title that is not out yet, as the card does not', () => {
  const menu = rendererSource('components/overlays/ContextMenu.tsx')
  assert.match(menu, /const unreleased = titleUnreleased\(media\)/)
  assert.match(menu, /\.\.\.\(unreleased\s*\?\s*\[\]\s*:\s*\[\{ icon: 'play', label: 'Play'/)
  // Exactly one Play item, and it is the gated one.
  assert.equal(menu.match(/label: 'Play'/g)?.length, 1)
})

check('the assistant panel says a slow catalog did not answer in time', () => {
  const panel = rendererSource('components/overlays/AIResponsePanel.tsx')
  assert.match(
    panel,
    /assistantProviderReason === 'slow'\s*\?\s*'did not answer in time'\s*:\s*'could not be reached'/
  )
})

check('the card buttons show while focus is on any of them, not only on the card', () => {
  const css = rendererSource(
    'components/home/RecommendationCarousel/RecommendationCarousel.module.css'
  )
  assert.match(css, /\.card:focus-within \.moreButton/)
  assert.match(css, /\.card:focus-within \.playButton/)
})

check('the party handover switch has one label in the main window and the player', () => {
  const hub = rendererSource('components/party/SessionHub.tsx')
  const rail = rendererSource('components/party/PlayerSessionRail.tsx')
  assert.match(hub, /<span>Everyone can play, pause and seek<\/span>/)
  assert.match(rail, /<span>Everyone can play, pause and seek<\/span>/)
  assert.doesNotMatch(hub, /Everyone can control playback/)
})

check('a failed collection remove or restore says so, and Browse clears old results', () => {
  const collections = rendererSource('routes/CollectionsPage.tsx')
  assert.match(collections, /message: `Could not restore "\$\{collection\.name\}"\. Try again\.`/)
  assert.match(
    collections,
    /message: `Could not \$\{removed \? 'restore' : 'remove'\} "\$\{universe\.name\}"\. Try again\.`/
  )
  // No catch on this page is left empty any more.
  assert.doesNotMatch(collections, /\.catch\(\(\) => \{\s*\/\/[^\n]*\n\s*\}\)/)
  // A new query empties the list until its own answer, and an answer for
  // older text is dropped by the effect's cancel.
  assert.match(
    collections,
    /setQuery\(event\.target\.value\)\s*setResults\(null\)\s*setSearchError\(''\)/
  )
  assert.match(collections, /if \(!cancelled\) setResults\(answer\.results\)/)
})

console.log(`\n${pass} passed`)
