import { CompactAIAssistant } from './CompactAIAssistant'
import { useOllamaAvailable } from '@renderer/lib/mediaHub/useOllamaAvailable'
import { useServiceReadiness } from '@renderer/hooks/useServiceReadiness'
import { FeaturedHero } from './FeaturedHero/FeaturedHero'
import { ContinueWatchingPanel } from './ContinueWatchingPanel'
import { RecommendationCarousel } from './RecommendationCarousel'
import { PerformanceWidget } from './PerformanceWidget'
import { MoodBrowser } from './MoodBrowser'
import { usePlannedTitles } from '@renderer/lib/mediaHub/usePlannedTitles'
import styles from './HomeDashboard.module.css'

// The reference composition this screen was built against puts the
// telemetry cluster back in its own small column to the right
// of the AI Picks row — not the top bar (see topbar/TopUtilityBar.tsx,
// which no longer renders a system-monitor widget).
export function HomeDashboard() {
  // Home is a common origin for opening a title's detail page too
  // (Continue Watching, AI Picks, Planned, mood results) — restores
  // scroll/rail/focus the same way CategoryPage does.
  //
  // Planned is fetched HERE rather than inside the carousel so the row
  // and the restore gate below read one answer, not two fetches of it.
  // Home's other content is app-level state that is simply there, which
  // is why CategoryPage can pass a bare `true` and this cannot.
  const planned = usePlannedTitles()
  // The Recommend buttons ask a local model, and are not drawn without one
  // reachable (CompactAIAssistant). Their column goes with them: the grid
  // has a named area for them, and an empty 258px track beside the hero is
  // the kind of hole a person notices (HomeDashboard.module.css's
  // .noAssistant hands that width to the hero instead).
  // Once the settings are read, the buttons' place says why they are not
  // there (CompactAIAssistant's notice); .assistantNotice lays that out.
  const assistant = useOllamaAvailable()
  const { loaded } = useServiceReadiness()
  // null = the probe has not answered: the hero keeps the column, and the
  // notice waits, so nothing is drawn that the first answer would remove.
  const decided = assistant !== null && loaded
  const layout = assistant ? '' : decided ? styles.assistantNotice : styles.noAssistant

  return (
    <div className={`${styles.dashboard} ${layout}`}>
      {(assistant || decided) && <CompactAIAssistant />}
      <FeaturedHero />
      <ContinueWatchingPanel />
      {/* Both rails — Planned and Recommended — live in this one cell,
          as tabs. Home is clipped to no scroll (see HomeDashboard.module.css) and
          row 2 is the only place either can go; two sections claiming
          `grid-area: picks` drew one heading over the other. */}
      <RecommendationCarousel planned={planned} />
      <PerformanceWidget />
      <MoodBrowser />
    </div>
  )
}
