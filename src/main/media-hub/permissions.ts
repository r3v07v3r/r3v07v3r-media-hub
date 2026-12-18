import type { Session } from 'electron'
import { is } from '@electron-toolkit/utils'
import { APP_SCHEME } from '../appProtocol'

/** True for a page of the app's own renderer: the dev server's origin in
 *  dev, app://index.html in a build. */
export function isOwnRendererUrl(value: string): boolean {
  try {
    const url = new URL(value)
    if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
      return url.origin === new URL(process.env['ELECTRON_RENDERER_URL']).origin
    }
    return url.protocol === `${APP_SCHEME}:` && url.hostname === 'index.html'
  } catch {
    return false
  }
}

/**
 * Deny every permission request (camera/mic/notifications/etc.) except
 * Element fullscreen asked for by the app's own top-level page — the
 * detail page's trailer goes fullscreen with requestFullscreen(), which
 * Electron routes through this handler. An embedded frame (the YouTube
 * trailer iframe) or any other origin still gets nothing.
 *
 * One handler for the whole session: the main window and the player
 * overlay share the default session, so each installing its own
 * deny-everything handler meant whichever window was created last decided
 * for both. Both install this one instead.
 */
export function installPermissionHandler(session: Session): void {
  session.setPermissionRequestHandler((_contents, permission, callback, details) => {
    const allowed =
      permission === 'fullscreen' &&
      details.isMainFrame !== false &&
      isOwnRendererUrl(details.requestingUrl ?? '')
    callback(allowed)
  })
}
