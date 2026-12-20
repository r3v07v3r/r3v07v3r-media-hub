'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { MediaItem } from '@renderer/types'
import type { ContinueWatchingItem } from '@renderer/types'
import type { Episode, Trailer } from '@shared/media-hub/types'
import type { DetailAdapterConfig } from '@renderer/lib/mediaHub/detailAdapters'
import { useAppState } from '@renderer/context/AppStateContext'
import { Icon } from '@renderer/components/icons/Icon'
import { resolveArtwork } from '@renderer/lib/artwork'
import { ArtworkImage } from '@renderer/components/media/ArtworkImage'
import { useYoutubeEmbedControls } from '@renderer/hooks/useYoutubeEmbedControls'
import {
  formatReleaseDate,
  isFutureInstant,
  isFutureRelease
} from '@renderer/lib/mediaHub/releaseDate'
import styles from './DetailHero.module.css'

/** Same idle window as the movie player's control bar
 *  (PlayerOverlayWindow's CONTROLS_IDLE_MS) so a trailer and a film feel
 *  like one player. */
const TRAILER_CONTROLS_IDLE_MS = 3200

function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00'
  const total = Math.floor(seconds)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const mm = h > 0 ? String(m).padStart(2, '0') : String(m)
  const ss = String(s).padStart(2, '0')
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`
}

interface DetailHeroProps {
  media: MediaItem
  config: DetailAdapterConfig
  continueEntry: ContinueWatchingItem | undefined
  nextEpisode: Episode | null
  /** True once every aired, playable episode is watched — the state the
   *  hero's next-up card degrades to instead of simply vanishing, so
   *  "there is nothing left to play" stays visible now that the separate
   *  Next-to-Play panel beside About is gone. */
  allEpisodesWatched: boolean
  /** The earliest upcoming episode's own air date, for a title that hasn't
   *  started airing at all — nextEpisode is always null in that case
   *  (playableEpisodesInOrder excludes every unaired episode by
   *  construction, see MediaDetailPage), so it carries no date of its own
   *  to read a release gate off of. Undefined once at least one episode
   *  has aired (nextEpisode or allEpisodesWatched already answer the
   *  question then) or when there's no episode data at all. */
  nextAiringDate: string | undefined
  /** True when the title has real episodes but not one of them has aired —
   *  the same fact as nextAiringDate, for the list that carries no date to
   *  read: every episode flagged `upcoming` (see Episode.upcoming) with an
   *  empty `released`. Without it the hero offered Play for a show whose
   *  every tile says TBA, and Play searched for a stream that does not
   *  exist yet. False when there is no episode data at all, or when the
   *  only entries are specials — those play from the grid on their own. */
  notYetAired: boolean
  trailer: Trailer | undefined
  showTrailer: boolean
  onToggleTrailer: () => void
  onPlay: () => void
  /** Plays one specific episode, as opposed to onPlay's "resume wherever
   *  this title left off" — the next-up card always means that episode. */
  onPlayEpisode: (episode: Episode) => void
}

export function DetailHero({
  media,
  config,
  continueEntry,
  nextEpisode,
  allEpisodesWatched,
  nextAiringDate,
  notYetAired,
  trailer,
  showTrailer,
  onToggleTrailer,
  onPlay,
  onPlayEpisode
}: DetailHeroProps) {
  const { resolvingMedia } = useAppState()
  const artwork = resolveArtwork(media)
  const hasProgress = !!continueEntry && !continueEntry.media.completed
  const isResolving = resolvingMedia?.id === media.id

  // What "Play" would even resolve to right now, so a title/episode that
  // hasn't come out yet doesn't offer a Play button that can only fail.
  // Someone with existing progress is never shown this — they've already
  // watched *something* of this title, so whatever gap remains isn't a
  // "not released yet" gap. Episodic titles key off an actual upcoming
  // episode's own air date rather than the show's premiere: a three-season
  // show that's fully aired must never say "Releases on <2019 premiere>".
  //
  // nextEpisode itself is NEVER unaired (playableEpisodesInOrder excludes
  // every unaired episode before nextEpisode is even derived from it) — so
  // a title that hasn't started airing at all always has nextEpisode ===
  // null here, same as a title that's fully watched. nextAiringDate is
  // what tells those two apart: it only carries a value in the former
  // case (see MediaDetailPage), so checking it after nextEpisode is what
  // actually gates a not-yet-aired show instead of leaving Play enabled
  // and falling back to a stream nothing can resolve. notYetAired is the
  // same gate for a show whose upcoming episodes carry no date at all
  // (TBA on every tile): unreleased, with nothing to print but the fact.
  const unreleased = useMemo<{ date?: string } | null>(() => {
    if (hasProgress) return null
    if (config.isEpisodic) {
      if (nextEpisode) return null
      // An episode's air date is a broadcast moment (isFutureInstant), where
      // a film's release date below is a day (isFutureRelease).
      if (nextAiringDate && isFutureInstant(nextAiringDate)) return { date: nextAiringDate }
      return notYetAired ? {} : null
    }
    return isFutureRelease(media.releaseDate) ? { date: media.releaseDate } : null
  }, [hasProgress, config.isEpisodic, nextEpisode, nextAiringDate, notYetAired, media.releaseDate])

  const trailerFrameRef = useRef<HTMLIFrameElement>(null)
  const trailerActive = showTrailer && !!trailer
  const trailerControls = useYoutubeEmbedControls(trailerFrameRef, trailerActive)
  // Fades the title/description/actions out once the trailer is actually
  // playing (not just open — autoplay takes a beat to actually start) and
  // brings them back on pause, not only on close, since a person pausing
  // to read something is exactly the moment they want this text back too.
  // Closing the trailer (trailerActive turning false) always restores it,
  // both directly here and via the hook resetting `playing` to false.
  const contentFaded = trailerActive && trailerControls.playing

  // The control bar (play/pause + seek) fades out on idle while the trailer
  // is playing, the same as the movie player's bar does — otherwise the
  // seek bar sits over the picture for the whole trailer. Moving the mouse
  // anywhere over the hero brings it back and re-arms the countdown. Only
  // while actually playing: a paused or still-loading trailer keeps its bar
  // up, since that is exactly when someone is about to press something.
  // The countdown is armed on the play transition itself too, not only on
  // mouse movement, so autoplay fades the bar without the mouse ever moving.
  //
  // Keyboard users get the same two paths the movie player gives them: any
  // key press while the trailer is open reveals the bar (a hidden bar is
  // `visibility: hidden`, so it cannot be tabbed into — the key press has
  // to come first, exactly as a key press wakes the movie player's bar),
  // and the bar never fades while focus is inside it, so once reached by
  // Tab it stays put until focus moves on.
  const [trailerIdle, setTrailerIdle] = useState(false)
  const [trailerRevealTick, setTrailerRevealTick] = useState(0)
  const [trailerBarFocused, setTrailerBarFocused] = useState(false)
  const revealTrailerControls = useCallback(() => {
    setTrailerIdle(false)
    setTrailerRevealTick((tick) => tick + 1)
  }, [])
  useEffect(() => {
    if (!contentFaded) return
    const timer = setTimeout(() => setTrailerIdle(true), TRAILER_CONTROLS_IDLE_MS)
    return () => clearTimeout(timer)
  }, [contentFaded, trailerRevealTick])
  useEffect(() => {
    if (!trailerActive) return
    window.addEventListener('keydown', revealTrailerControls)
    return () => window.removeEventListener('keydown', revealTrailerControls)
  }, [trailerActive, revealTrailerControls])
  const trailerControlsHidden = contentFaded && trailerIdle && !trailerBarFocused

  // Fullscreen for the trailer: the hero section itself goes fullscreen
  // (Element fullscreen, which Electron backs by making the window
  // fullscreen), so the iframe and this control bar come along without
  // being moved in the DOM — reparenting an iframe reloads it and would
  // restart the trailer. The iframe already fills the hero, so in
  // fullscreen it fills the screen. Escape leaves it (MediaDetailPage's key handler); closing the
  // trailer leaves it too, so the detail page is never left stretched over
  // the screen with nothing playing.
  const heroRef = useRef<HTMLElement>(null)
  const [trailerFullscreen, setTrailerFullscreen] = useState(false)
  useEffect(() => {
    const sync = (): void => {
      setTrailerFullscreen(!!heroRef.current && document.fullscreenElement === heroRef.current)
    }
    document.addEventListener('fullscreenchange', sync)
    return () => document.removeEventListener('fullscreenchange', sync)
  }, [])
  const toggleTrailerFullscreen = useCallback(() => {
    const hero = heroRef.current
    if (!hero) return
    if (document.fullscreenElement === hero) {
      void document.exitFullscreen().catch(() => undefined)
    } else {
      void hero.requestFullscreen().catch(() => undefined)
    }
  }, [])
  useEffect(() => {
    if (trailerActive) return
    if (heroRef.current && document.fullscreenElement === heroRef.current) {
      void document.exitFullscreen().catch(() => undefined)
    }
  }, [trailerActive])
  // Leaving the page mid-trailer must not strand the window in fullscreen.
  useEffect(() => {
    const hero = heroRef.current
    return () => {
      if (hero && document.fullscreenElement === hero) {
        void document.exitFullscreen().catch(() => undefined)
      }
    }
  }, [])
  // F toggles it, as F does in the movie player. Not while typing in a
  // field (the top bar's search), and not with a modifier held.
  useEffect(() => {
    if (!trailerActive) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'f' && event.key !== 'F') return
      if (event.ctrlKey || event.metaKey || event.altKey || event.repeat) return
      const target = event.target as HTMLElement | null
      if (
        target &&
        (target.isContentEditable ||
          target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT') &&
        !(target instanceof HTMLInputElement && target.type === 'range')
      ) {
        return
      }
      event.preventDefault()
      toggleTrailerFullscreen()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [trailerActive, toggleTrailerFullscreen])

  const playLabel = useMemo(() => {
    if (unreleased) {
      const formatted = formatReleaseDate(unreleased.date)
      return formatted ? `Releases ${formatted}` : 'Not yet released'
    }
    if (isResolving) {
      return resolvingMedia?.stage === 'resolving' ? 'Searching…' : 'Preparing…'
    }
    if (hasProgress) {
      return config.isEpisodic
        ? `Resume S${continueEntry?.media.seasonNumber} E${continueEntry?.media.episodeNumber}`
        : 'Resume'
    }
    if (config.isEpisodic && nextEpisode) {
      return `Play S${nextEpisode.season} E${nextEpisode.episode}`
    }
    return 'Play'
  }, [
    unreleased,
    isResolving,
    resolvingMedia?.stage,
    hasProgress,
    config.isEpisodic,
    continueEntry,
    nextEpisode
  ])

  return (
    <section
      ref={heroRef}
      className={`${styles.hero} ${!config.isEpisodic ? styles.heroMovie : ''} ${
        trailerActive ? styles.heroTrailerOpen : ''
      } ${trailerFullscreen ? styles.heroTrailerFullscreen : ''} ${
        trailerFullscreen && trailerControlsHidden ? styles.heroTrailerIdle : ''
      }`}
      aria-label={`${media.title} details`}
      onMouseMove={trailerActive ? revealTrailerControls : undefined}
    >
      <div
        className={`${styles.artLayer} ${contentFaded ? styles.artLayerUnmasked : ''}`}
        aria-hidden="true"
      >
        {/* controls=0 + our own control bar below (rendered outside this
            aria-hidden layer, since — unlike the backdrop image/raw video
            — those controls are real interactive UI a screen reader needs
            to see). enablejsapi=1 is what makes the embed accept the
            postMessage commands useYoutubeEmbedControls sends; verified
            live against a real embed before wiring this up (see that
            hook's own doc comment). */}
        {showTrailer && trailer ? (
          <iframe
            ref={trailerFrameRef}
            className={styles.trailerFrame}
            src={`https://www.youtube-nocookie.com/embed/${trailer.source}?autoplay=1&enablejsapi=1&controls=0&modestbranding=1&rel=0`}
            title={`${media.title} trailer`}
            allow="autoplay; encrypted-media"
            allowFullScreen
          />
        ) : (
          <ArtworkImage
            src={artwork.backdropUrl ?? artwork.posterUrl}
            alt=""
            fallbackTitle={media.title}
            artTint={media.artTint}
            priority
            className={styles.artImageWrap}
            imageClassName={styles.artImage}
          />
        )}
        <div className={styles.artScrimLeft} />
        <div className={styles.artScrimBottom} />
      </div>

      {trailerActive && (
        <div
          className={`${styles.trailerControls} ${
            trailerControlsHidden ? styles.trailerControlsHidden : ''
          }`}
          onFocus={(event) => {
            // Keyboard focus only: a mouse click focuses the button too, and
            // would otherwise hold the bar over the picture for good.
            if (event.target.matches(':focus-visible')) setTrailerBarFocused(true)
          }}
          onBlur={(event) => {
            // Focus hopping between this bar's own buttons is not leaving.
            if (event.currentTarget.contains(event.relatedTarget as Node | null)) return
            setTrailerBarFocused(false)
          }}
        >
          <button
            type="button"
            className={styles.trailerPlayPause}
            onClick={() => {
              // Resuming from a keyboard press arrives with no mouse
              // movement, so the bar would otherwise fade the instant the
              // old idle state met the new "playing".
              revealTrailerControls()
              trailerControls.togglePlay()
            }}
            disabled={!trailerControls.ready}
            aria-label={trailerControls.playing ? 'Pause trailer' : 'Play trailer'}
          >
            <Icon name={trailerControls.playing ? 'pause' : 'play'} size={15} />
          </button>
          <span className={styles.trailerTime}>{formatTime(trailerControls.currentTime)}</span>
          <input
            type="range"
            className={styles.trailerScrub}
            min={0}
            max={trailerControls.duration || 0}
            step={0.1}
            value={Math.min(trailerControls.currentTime, trailerControls.duration || 0)}
            onChange={(e) => trailerControls.seek(Number(e.target.value))}
            disabled={!trailerControls.ready || !trailerControls.duration}
            aria-label="Seek trailer"
          />
          <span className={`${styles.trailerTime} ${styles.trailerDuration}`}>
            {formatTime(trailerControls.duration)}
          </span>
          {/* .content's own "Close Trailer" button is the only other way
              to exit — but .content gets pointer-events:none while
              contentFaded, so during actual playback that button was
              completely unreachable without first pausing. This control
              bar is never faded (only .content is), so it's the one place
              a close action is guaranteed reachable regardless of
              play/pause state. */}
          <button
            type="button"
            className={styles.trailerClose}
            onClick={() => {
              revealTrailerControls()
              toggleTrailerFullscreen()
            }}
            aria-label={trailerFullscreen ? 'Exit fullscreen' : 'Fullscreen trailer'}
            title={trailerFullscreen ? 'Exit fullscreen (F)' : 'Fullscreen (F)'}
          >
            <Icon name={trailerFullscreen ? 'shrink' : 'expand'} size={13} />
          </button>
          <button
            type="button"
            className={styles.trailerClose}
            onClick={onToggleTrailer}
            aria-label="Close trailer"
          >
            <Icon name="x" size={13} />
          </button>
        </div>
      )}

      <div className={`${styles.content} ${contentFaded ? styles.contentFaded : ''}`}>
        {/* What it is, not "featured": every title's own page said
            Featured, which is only true on the library heroes. */}
        <span className={styles.label}>{config.label}</span>
        <h1 className={styles.title}>
          {/* Clamped on its own, so a four-line title can never spend the
              subtitle's line for it. */}
          <span className={styles.titleText}>{media.title}</span>
          {media.subtitle && <span className={styles.subtitle}>{media.subtitle}</span>}
        </h1>
        {media.episodeTitle && (
          <p className={styles.tagline}>
            S{media.seasonNumber} · E{media.episodeNumber} — {media.episodeTitle}
          </p>
        )}
        {media.description && <p className={styles.description}>{media.description}</p>}

        <div className={styles.metaRow}>
          {media.releaseYear && <span>{media.releaseYear}</span>}
          {media.status && <span className={styles.statusChip}>{media.status}</span>}
          {config.isEpisodic && media.totalSeasons && (
            <span>
              {media.totalSeasons} Season{media.totalSeasons === 1 ? '' : 's'}
            </span>
          )}
          {config.isEpisodic && media.totalEpisodes && <span>{media.totalEpisodes} Episodes</span>}
          {!config.isEpisodic && media.runtimeMinutes && <span>{media.runtimeMinutes}m</span>}
          {media.genres.slice(0, 3).map((g) => (
            <span key={g}>{g}</span>
          ))}
        </div>

        <div className={styles.actions}>
          <button
            type="button"
            className={styles.playButton}
            onClick={onPlay}
            disabled={isResolving || !!unreleased}
            aria-busy={isResolving}
            aria-disabled={!!unreleased}
          >
            {isResolving ? (
              <span className={styles.playSpinner} aria-hidden="true" />
            ) : (
              <Icon name={unreleased ? 'clock' : 'play'} size={16} />
            )}
            {playLabel}
          </button>
          {trailer && (
            <button type="button" className={styles.secondaryButton} onClick={onToggleTrailer}>
              <Icon name={showTrailer ? 'x' : 'play-outline'} size={15} />
              {showTrailer ? 'Close Trailer' : 'Trailer'}
            </button>
          )}
          {/* The list toggle and Watch together used to sit here.
              The first is the same control the right-hand rail already
              carries, and two buttons doing one thing on one screen is a
              question about which is which rather than a convenience.
              The second goes because rooms are being reworked, and an
              entry point into a thing that is changing shape is worse
              than no entry point. Play and Trailer are what this row is
              for. */}
        </div>

        {/* The next unwatched episode, in the hero itself rather than in a
            panel beside About: the whole card is the play control for it,
            directly under the action row where the eye already is. Only
            the "here is the next episode" state and the caught-up note
            moved here — the old panel's third state (a generic play card
            for the title when there is no episode list at all) was pure
            duplication of the Play button immediately above it. */}
        {config.isEpisodic && nextEpisode && (
          <button
            type="button"
            className={styles.nextUpCard}
            onClick={() => onPlayEpisode(nextEpisode)}
            disabled={isResolving}
            aria-busy={isResolving}
          >
            <ArtworkImage
              src={nextEpisode.thumbnail || artwork.thumbnailUrl || artwork.backdropUrl}
              alt=""
              fallbackTitle={media.title}
              artTint={media.artTint}
              className={styles.nextUpThumb}
            />
            <div className={styles.nextUpInfo}>
              <span className={styles.nextUpLabel}>
                <Icon name="play" size={12} />
                Next Up · S{nextEpisode.season} E{nextEpisode.episode}
              </span>
              <span className={styles.nextUpTitle}>
                {nextEpisode.title || `Episode ${nextEpisode.episode}`}
              </span>
              {nextEpisode.description && (
                <span className={styles.nextUpDescription}>{nextEpisode.description}</span>
              )}
            </div>
          </button>
        )}
        {config.isEpisodic && !nextEpisode && allEpisodesWatched && (
          <p className={styles.caughtUp}>
            <Icon name="check" size={13} />
            You&apos;re all caught up — every known episode is watched.
          </p>
        )}
      </div>
    </section>
  )
}
