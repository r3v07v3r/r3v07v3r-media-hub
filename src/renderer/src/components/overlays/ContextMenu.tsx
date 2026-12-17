'use client'

import { useEffect, useRef } from 'react'
import { useAppState } from '@renderer/context/AppStateContext'
import { useOverlayActions, useOverlayState } from '@renderer/context/OverlayContext'
import { Icon } from '@renderer/components/icons/Icon'
import { positionFloatingPanel } from '@renderer/lib/floatingPanel'
import { titleStatusOf, TITLE_STATUS_ACTION } from '@renderer/lib/mediaHub/titleStatus'
import { dislikedToast } from '@renderer/lib/mediaHub/statusToasts'
import { titleUnreleased } from '@renderer/lib/mediaHub/releaseDate'
import styles from './Overlays.module.css'

export function ContextMenu() {
  // The open menu itself comes from the overlay context — see
  // OverlayContext.tsx for why it no longer lives in the app-wide one.
  const { contextMenu } = useOverlayState()
  const { closeContextMenu } = useOverlayActions()
  const {
    startPartyPlayback,
    toggleMyList,
    myList,
    toggleDisliked,
    dislikedIds,
    markContinueWatching,
    continueWatching,
    dropContinueWatching,
    setTitleStatus,
    pushNotification,
    openDetail,
    activeProfileId
  } = useAppState()
  const menuRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!contextMenu) return
    function onDown(e: MouseEvent) {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        closeContextMenu()
      }
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') closeContextMenu()
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [contextMenu, closeContextMenu])

  if (!contextMenu) return null
  const { media, x, y } = contextMenu
  const saved = myList.has(media.id)
  const disliked = dislikedIds.has(media.id)

  const { left, top } = positionFloatingPanel(x, y, 224, 320, window.innerWidth, window.innerHeight)

  // A movie's watched state is a single toggle with no season/episode
  // needed. A series/anime card only carries real season/episode numbers
  // when it came from Continue Watching (see continueWatchingEntryToItem in
  // lib/mediaHub/adapters.ts) — a plain browse-grid card never has them.
  // Marking watched/unwatched without them used to write a bogus
  // `id:movie:movie` history row (and push an equally bogus "season 1,
  // episode undefined" entry to Simkl) instead of tracking anything real —
  // found live. Per-episode marking already exists and works correctly on
  // the title's own detail page (EpisodesSection); this menu item is
  // limited to the cases it can actually represent correctly rather than
  // silently corrupting the rest.
  // Two marks, said apart. A card that names an episode (Continue
  // Watching's do) marks THAT episode, as it always has; the whole-title
  // mark is its own item, worded as one, and main resolves the show's
  // episode list for it — so a series card without an episode number is
  // no longer a card that cannot be marked at all.
  const status = titleStatusOf(media, { planned: saved })
  const watched = status === 'watched'
  const episode =
    media.mediaType !== 'movie' && media.seasonNumber != null && media.episodeNumber != null
      ? `S${media.seasonNumber} E${media.episodeNumber}`
      : null

  // No Play on a title that is not out yet, the same gate the card applies
  // (titleUnreleased): the card shows when it releases where Play would be,
  // and offering Play here offered a stream nothing can resolve.
  const unreleased = titleUnreleased(media)

  const items: { icon: string; label: string; onSelect: () => void }[] = [
    ...(unreleased
      ? []
      : [{ icon: 'play', label: 'Play', onSelect: () => startPartyPlayback(media) }]),
    {
      icon: saved ? 'x' : 'clock',
      label: saved ? 'Remove from plan' : TITLE_STATUS_ACTION.planned,
      onSelect: () => toggleMyList(media)
    },
    ...(episode
      ? [
          {
            icon: media.watched ? 'eye-off' : 'check',
            label: media.watched ? `Mark ${episode} unwatched` : `Mark ${episode} watched`,
            onSelect: () => markContinueWatching(media.id, !media.watched, media)
          }
        ]
      : []),
    {
      icon: watched ? 'eye-off' : 'check',
      label: watched
        ? TITLE_STATUS_ACTION.unwatched
        : media.mediaType === 'movie'
          ? TITLE_STATUS_ACTION.watched
          : 'Mark all watched',
      onSelect: () => setTitleStatus(media, watched ? 'unwatched' : 'watched')
    },
    // Started and not going to be finished: Not interested, said the way a
    // title in progress means it, with its own toast.
    ...(!disliked && continueWatching.some((c) => c.media.id === media.id)
      ? [{ icon: 'x', label: 'Drop (stop watching)', onSelect: () => dropContinueWatching(media) }]
      : []),
    {
      icon: 'thumbs-down',
      label: disliked ? 'Remove dislike' : 'Not interested',
      onSelect: () => {
        toggleDisliked(media)
        // The Undo takes exactly this dislike back, and does nothing if it
        // has been taken back some other way since. See statusToasts.ts.
        pushNotification(
          dislikedToast(media, !disliked, activeProfileId, () => toggleDisliked(media, false))
        )
      }
    },
    {
      icon: 'grid',
      label: 'More like this',
      onSelect: () => openDetail(media)
    }
    // "Why recommended?" is gone. It invented a genre-shaped reason on the
    // spot; the real one is the chip on the card (see MediaCard).
  ]

  return (
    <div
      ref={menuRef}
      className={`${styles.contextMenu} glass-panel`}
      style={{ left, top }}
      role="menu"
      aria-label={`Actions for ${media.title}`}
    >
      {items.map((item) => (
        <button
          key={item.label}
          type="button"
          role="menuitem"
          className={styles.contextMenuItem}
          onClick={() => {
            item.onSelect()
            closeContextMenu()
          }}
        >
          <Icon name={item.icon} />
          {item.label}
        </button>
      ))}
    </div>
  )
}
