// Opening the app at a title from outside it (shared/media-hub/titleLink.ts
// has the link's shape), and the single instance that needs.
//
// Windows delivers a link by starting the app again with the link as an
// argument. So the installed app keeps to one instance: a second launch hands
// its arguments to the first and exits, and the first comes to the front.
// That also ends two copies running over one library when the app is started
// twice.
//
// The installed Windows app only. A development run shares the installed
// app's userData, which is what the lock is keyed on, so taking part would
// make `npm run dev` exit at once whenever the real app is open.

import { app } from 'electron'
import { MEDIA_HUB_CHANNELS } from '../shared/media-hub/ipc-channels'
import { TITLE_LINK_SCHEME, titleLinkInArgs, type TitleLink } from '../shared/media-hub/titleLink'
import { handle } from './media-hub/ipcGuard'
import { getActiveWindow, sendToRenderer } from './media-hub/rendererBridge'

/** A link that arrived before the renderer was there to open it. */
let pending: TitleLink | null = null
/** Whether the renderer has asked for that link, so is listening from now on. */
let rendererReady = false

/**
 * Call before app 'ready'. False means another instance is running and has
 * been handed this launch: the caller must start nothing.
 */
export function claimSingleInstance(): boolean {
  if (!app.isPackaged || process.platform !== 'win32') return true
  if (!app.requestSingleInstanceLock()) return false

  pending = titleLinkInArgs(process.argv)
  app.on('second-instance', (_event, argv) => {
    const window = getActiveWindow()
    if (window && !window.isDestroyed()) {
      if (window.isMinimized()) window.restore()
      window.focus()
    }
    const link = titleLinkInArgs(argv)
    if (!link) return
    if (rendererReady) sendToRenderer(MEDIA_HUB_CHANNELS.uiOpenTitle, link)
    else pending = link
  })
  return true
}

/** Call once the app is ready: registers the scheme for this Windows user and
 *  the channel the renderer collects a waiting link on. */
export function startTitleLinks(): void {
  if (app.isPackaged && process.platform === 'win32') {
    // The "--" makes everything after it an argument and never a switch, so a
    // crafted link cannot reach Chromium's command line.
    app.setAsDefaultProtocolClient(TITLE_LINK_SCHEME, process.execPath, ['--'])
  }
  handle<undefined, TitleLink | null>(MEDIA_HUB_CHANNELS.uiOpenTitle, () => {
    rendererReady = true
    const link = pending
    pending = null
    return link
  })
}
