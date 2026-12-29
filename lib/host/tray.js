/**
 * The status-bar whale: keeps the per-platform tray helper running while the
 * `tray` setting asks for it, feeds it views, and turns its menu clicks into
 * actions. Windows has no status bar to live in (and the desktop app keeps a
 * tray icon of its own): there the plugin is notifications only.
 */
import { poseEndsAt } from '../format.js'
import { openUrl, showApp } from '../system.js'
import { startTray } from '../tray/index.js'

/** Platforms with a status bar the whale can live in. */
export const TRAY_PLATFORMS = new Set(['darwin', 'linux', 'freebsd'])

export function setupTray(ctx, host, { start = startTray } = {}) {
  const { cfg, logger, tracker, ledger } = host
  let tray
  let refreshTimer
  let tick
  const draw = () => {
    clearTimeout(tick)
    const tasks = tracker.summary()
    const view = host.view(tasks)
    tray.update(view)
    // One wake-up for the next visible change, including midnight while idle.
    let next = new Date().setHours(24, 0, 0, 0)
    if (tasks.running) next = Math.min(next, Date.now() + 60_000)
    if (view.state === 'done' || view.state === 'error') next = Math.min(next, poseEndsAt(tasks.recent[0], cfg))
    tick = setTimeout(host.refresh, Math.max(0, next - Date.now()))
    tick.unref?.()
  }
  host.refresh = () => {
    if (!tray || refreshTimer) return
    // Coalesce bursts (streaming usage samples) into one tray update.
    refreshTimer = setTimeout(() => {
      refreshTimer = undefined
      try { draw() } catch (error) { logger.warn('更新状态栏失败', error) }
    }, 300)
  }
  tracker.onChange(host.refresh)
  ledger.onChange(host.refresh)

  host.open = () => showApp(host).catch(() => false)
  // A hidden Linux desktop window can keep polling. It still needs activation.
  const reuseTab = !host.desktop && (host.platform === 'linux' || host.platform === 'freebsd')
  host.onAction = action => {
    if (action === 'show-app') return void host.open()
    if (action === 'usage-page' && host.account.usageUrl) return void openUrl(host.account.usageUrl)
    if (action === 'refresh-quota') return void host.pollQuota(true)
    if (action.startsWith('url:')) return void openUrl(action.slice(4))
    if (action === 'hide-tray') {
      // Hidden for this run only: the settings page offers to bring it back.
      trayHidden = true
      host.syncTray()
      return
    }
    if (action.startsWith('open:')) {
      host.focusQueue.push(action.slice(5))
      if (!reuseTab || !host.windowOpen()) host.open()
    }
  }

  // The icon follows the `tray` setting live, and "隐藏状态栏图标" in its menu
  // hides it until the settings page (or a restart) brings it back.
  let trayHidden = false
  let trayStarting
  let trayDisposed = false
  /** A start that failed (no D-Bus, no tray host…) is not retried until the setting or the page asks again. */
  let trayFailed = false
  const trayWanted = () => Boolean(cfg.tray) && !trayHidden && !trayDisposed && TRAY_PLATFORMS.has(host.platform)
  const stopTray = () => {
    clearTimeout(tick)
    clearTimeout(refreshTimer)
    refreshTimer = undefined
    const t = tray
    tray = undefined
    return t?.stop()
  }
  const failed = error => {
    trayFailed = true
    logger.warn('状态栏图标不可用，只保留通知功能', error)
    return stopTray()
  }
  host.syncTray = () => {
    if (trayStarting) return trayStarting
    if (!trayWanted()) return stopTray()
    if (tray) return undefined
    trayStarting = start({ stateDir: host.dir, onAction: host.onAction, onFailure: failed, logger })
      .then(t => {
        if (!trayWanted()) return t.stop()
        tray = t
        draw()
      })
      .catch(failed)
      .finally(() => {
        trayStarting = undefined
        // The setting may have flipped while the helper was starting.
        if (!trayFailed && Boolean(tray) !== trayWanted()) host.syncTray()
      })
    return trayStarting
  }
  /** The settings page's "show the whale again": undoes the tray menu's hide. */
  host.showTrayAgain = () => {
    trayHidden = false
    trayFailed = false
    return host.syncTray()
  }
  host.trayStatus = () => ({
    supported: TRAY_PLATFORMS.has(host.platform),
    enabled: Boolean(cfg.tray),
    hidden: trayHidden,
    shown: Boolean(tray),
    failed: trayFailed,
  })
  ctx.effect(() => {
    trayDisposed = false
    host.syncTray()
    const unsubscribe = host.onSettings((now, before) => {
      if (now.tray === before.tray) return
      trayFailed = false
      if (now.tray) trayHidden = false
      host.syncTray()
    })
    return () => {
      trayDisposed = true
      unsubscribe()
      return stopTray()
    }
  }, 'notify-tray: tray')
}
