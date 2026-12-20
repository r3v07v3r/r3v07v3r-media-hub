import { useEffect, useLayoutEffect, useRef } from 'react'
import { useLocation, useNavigationType } from 'react-router-dom'
import { isDrillDownRoute } from '@renderer/lib/mediaHub/browsingContext'
import {
  placeOf,
  rememberPlace,
  restorePlace,
  scrollPageToTop
} from '@renderer/lib/mediaHub/pagePosition'

/** Scrolling is remembered once it pauses, not on every event. */
const SCROLL_PAUSE_MS = 150

/**
 * A page opens where the person left it; a title opens at its top.
 *
 * Every routed page is covered from here, so a new one needs nothing of its
 * own. A list comes back to its place however it is reached: Back, Escape, a
 * breadcrumb or the nav rail. A title or person page does so only when it is
 * being gone back to. Pressing the nav item of the page already open is the
 * way to its top (SidebarNavigation).
 */
export function PagePosition(): null {
  const location = useLocation()
  const navigationType = useNavigationType()
  const route = `${location.pathname}${location.search}`
  const routeRef = useRef(route)
  const pathnameRef = useRef<string | null>(null)
  const stopRef = useRef<(() => void) | null>(null)
  const pauseRef = useRef<number | undefined>(undefined)

  useLayoutEffect(() => {
    routeRef.current = route
    // A changed query string alone is the same page with other filters.
    if (pathnameRef.current === location.pathname) return
    pathnameRef.current = location.pathname
    window.clearTimeout(pauseRef.current)
    stopRef.current?.()
    stopRef.current = null
    const returning =
      navigationType === 'POP' ||
      (location.state as { returning?: boolean } | null)?.returning === true ||
      !isDrillDownRoute(location.pathname)
    const place = returning ? placeOf(route) : undefined
    scrollPageToTop()
    if (place) {
      stopRef.current = restorePlace(place, () => {
        stopRef.current = null
      })
    }
  }, [route, location.pathname, location.state, navigationType])

  useEffect(() => {
    // The person moving the page themselves ends a restore still under way.
    const takeOver = (): void => {
      stopRef.current?.()
      stopRef.current = null
    }
    // On the way down, before the press can navigate: scrolling may not have
    // paused yet, and the focused card is only known now.
    const onPress = (): void => {
      if (!stopRef.current) rememberPlace(routeRef.current)
    }
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' || event.key === 'Enter') onPress()
      else if (/^(Page|Arrow|Home|End| )/.test(event.key)) takeOver()
    }
    const onScroll = (): void => {
      window.clearTimeout(pauseRef.current)
      pauseRef.current = window.setTimeout(() => {
        if (!stopRef.current) rememberPlace(routeRef.current)
      }, SCROLL_PAUSE_MS)
    }
    const passive = { capture: true, passive: true }
    document.addEventListener('wheel', takeOver, passive)
    document.addEventListener('touchmove', takeOver, passive)
    document.addEventListener('pointerdown', takeOver, passive)
    document.addEventListener('click', onPress, true)
    document.addEventListener('dblclick', onPress, true)
    document.addEventListener('keydown', onKey, true)
    document.addEventListener('scroll', onScroll, passive)
    return () => {
      window.clearTimeout(pauseRef.current)
      takeOver()
      document.removeEventListener('wheel', takeOver, true)
      document.removeEventListener('touchmove', takeOver, true)
      document.removeEventListener('pointerdown', takeOver, true)
      document.removeEventListener('click', onPress, true)
      document.removeEventListener('dblclick', onPress, true)
      document.removeEventListener('keydown', onKey, true)
      document.removeEventListener('scroll', onScroll, true)
    }
  }, [])
  return null
}
