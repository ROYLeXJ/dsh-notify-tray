/**
 * The state every part of the host half shares: live settings, the session
 * tracker, the spend ledger, and the few mutable facts (price catalog, plan
 * quota, web origin…) one part learns and another shows. Each part
 * (tray.js, notify.js, spend.js, routes.js) gets this one object and adds
 * the functions others call on it.
 */
import { appendFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { planView, quotaSpecFor } from '../catalog.js'
import { buildView } from '../format.js'
import { Ledger } from '../ledger.js'
import { describeRoute, findDshVersion, makeResolver } from '../pricing.js'
import { desktopHosted } from '../system.js'
import { Tracker } from '../tracker.js'

/** Windows poll every 2 s; three missed polls means no window is listening. */
const WINDOW_FRESH_MS = 6000

export function storageDir() {
  const home = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
  return join(home, 'storages', 'dsh-notify-tray')
}

export function createHost(ctx, config, { platform = process.platform } = {}) {
  // Settings-page fields are volatile references (read with `.get()`) so edits
  // apply live; this proxy reads the current value of every field.
  const cfg = new Proxy({}, {
    get: (_, key) => {
      const value = config?.[key]
      return value !== null && typeof value === 'object' && typeof value.get === 'function' ? value.get() : value
    },
  })
  const dir = storageDir()
  const ledger = new Ledger({ file: join(dir, 'ledger.json') })
  ledger.load()
  const profile = ctx.get?.('profileContext')

  const host = {
    ctx,
    cfg,
    dir,
    platform,
    desktop: desktopHosted(profile?.name),
    windowNotifications: platform === 'darwin',
    // A global CLI and the running desktop profile can be different releases.
    dshVersion: profile?.runtimeVersion || findDshVersion(),
    logger: ctx.logger?.('notify-tray') ?? console,
    tracker: new Tracker(),
    ledger,
    account: { usageUrl: undefined },
    /** pi-ai's model catalog (prices), once loaded. */
    pi: undefined,
    /** Latest plan quota reading: { ok, at, data | error, attempts, signature }. */
    quota: undefined,
    /** The web GUI's origin, once the web server is up: where "open DSH" goes when there is no desktop window. */
    webOrigin: () => undefined,
    /** Identifies this host run, so clients reset their cursor after a restart. */
    boot: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    /** Session ids a tray click asked the window to open, consumed by the next poll. */
    focusQueue: [],
    /** When a DSH window last polled `?lite=1`; 0 until one does. */
    lastWindowPoll: 0,
  }
  /** A DSH window polled within the last few seconds, so it will pick up `focusQueue` itself. */
  host.windowOpen = () => Date.now() - host.lastWindowPoll < WINDOW_FRESH_MS

  // Short-lived presence only suppresses alerts. It never selects a session.
  const windows = new Map()
  host.reportView = (windowId, sessionId) => {
    const now = Date.now()
    for (const [id, view] of windows) if (now - view.at >= 6000) windows.delete(id)
    if (sessionId) windows.set(windowId, { sessionId, at: now })
    else windows.delete(windowId)
  }
  host.isViewing = id => [...windows.values()].some(view => view.sessionId === id && Date.now() - view.at < 6000)

  /** Set DSH_NOTIFY_TRAY_DEBUG=1 to trace tracked events into storages/dsh-notify-tray/debug.log. */
  host.debug = process.env.DSH_NOTIFY_TRAY_DEBUG
    ? (...parts) => {
      try {
        mkdirSync(dir, { recursive: true })
        appendFileSync(join(dir, 'debug.log'), `${new Date().toISOString()} ${parts.map(p => typeof p === 'string' ? p : JSON.stringify(p)).join(' ')}\n`)
      } catch {}
    }
    : () => {}

  /**
   * The three independent modules. `notify` and `spend` are on unless set to
   * false (a config written before they existed has neither key); `tray` has
   * always been an explicit setting.
   */
  host.modules = () => ({ notify: cfg.notify !== false, tray: Boolean(cfg.tray), spend: cfg.spend !== false })
  const moduleListeners = new Set()
  /** Called with (now, before) whenever a module is switched; returns an unsubscribe. */
  host.onModules = listener => {
    moduleListeners.add(listener)
    return () => moduleListeners.delete(listener)
  }
  host.emitModules = (now, before) => {
    for (const listener of moduleListeners) {
      try { listener(now, before) } catch (error) { host.logger.warn?.('切换功能模块失败', error) }
    }
  }

  /** Which endpoint the plan's quota comes from, and what identifies one reading as current. */
  host.quotaSpec = () => quotaSpecFor(cfg.planProvider, cfg.planId, cfg.planQuotaUrl)
  host.quotaSignature = () => JSON.stringify([cfg.planProvider, cfg.planId, cfg.planApiKeyEnv, cfg.planQuotaUrl])
  /** The route in use: the latest request header anywhere, else DSH's default model selection. */
  host.currentRoute = () => {
    if (host.ledger.lastRoute) return host.ledger.lastRoute
    try {
      const selection = ctx.get('agentDefaultModel')?.currentSelection?.()
      if (selection?.model) return { provider: selection.provider, model: selection.model }
    } catch {}
    return undefined
  }
  host.usage = () => ({
    ...host.ledger.summary(makeResolver({ cfg, models: host.pi?.models }), cfg.currency),
    usageUrl: host.account.usageUrl,
    route: host.currentRoute(),
  })
  // A reading taken for another provider / key is never shown as this one's.
  host.plan = () => planView(cfg, host.quota && host.quota.signature === host.quotaSignature() ? host.quota : undefined)
  host.pricing = () => describeRoute({ cfg, models: host.pi?.models, route: host.currentRoute() })
  // Without the spend module the whale shows tasks only: nothing about money is computed.
  host.view = () => {
    const spend = host.modules().spend
    const view = buildView(host.tracker.summary(), spend ? host.usage() : undefined, cfg, Date.now(), spend ? host.plan() : undefined)
    const fault = host.faultText?.()
    if (fault) view.menu.unshift({ id: 'fault', icon: 'exclamationmark.triangle', label: `上次自检：${fault}`, enabled: false }, { separator: true })
    return view
  }

  return host
}

/** How often the live settings are checked for a switched module. */
export const MODULE_POLL_MS = 2000

/**
 * Settings fields are read live; a cheap check notices a switched module
 * without a restart and tells every part that cares (notifications withdraw,
 * the spend pollers start or stop, the tray redraws).
 */
export function watchModules(ctx, host, { intervalMs = MODULE_POLL_MS } = {}) {
  ctx.effect(() => {
    let last = host.modules()
    const timer = setInterval(() => {
      const now = host.modules()
      if (now.notify === last.notify && now.tray === last.tray && now.spend === last.spend) return
      const before = last
      last = now
      host.emitModules(now, before)
      host.refresh?.()
    }, intervalMs)
    timer.unref?.()
    return () => clearInterval(timer)
  }, 'notify-tray: modules')
}
