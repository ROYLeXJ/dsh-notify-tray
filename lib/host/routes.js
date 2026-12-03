/**
 * Routes for the browser half.
 *
 * `GET notify-tray/state` has two weights:
 * - `?lite=1` — what every DSH window polls every two seconds: session presence
 *   and explicit notification / tray clicks. Nothing about money is computed.
 * - the full state for the settings page, with a `rev`: a page that sends
 *   back the `rev` it holds gets `unchanged: true` instead of the same
 *   snapshot again.
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { publicCatalog } from '../catalog.js'
import { spendOf, TITLES } from '../format.js'
import { readWindowsClicks } from '../windows-toast.js'

const STATE_PATH = '/notify-tray/state'
const CATALOG_PATH = '/notify-tray/catalog'
const REFRESH_PATH = '/notify-tray/refresh'
const TRAY_PATH = '/notify-tray/tray'
const MASCOT_PATH = '/notify-tray/mascot'

/** Short content hash of a snapshot: equal snapshots, equal rev. */
export function revOf(snapshot) {
  return createHash('sha1').update(JSON.stringify(snapshot)).digest('base64url').slice(0, 12)
}

export function setupRoutes(ctx, host) {
  const { cfg, tracker } = host
  ctx.inject(['webServer', 'connection'], (ctx) => {
    host.webOrigin = () => ctx.webServer.getOrigin?.()
    const guard = (req, res, method) => {
      const rejection = ctx.connection.requestRejection(req)
      if (rejection !== undefined) {
        res.statusCode = rejection
        res.end()
        return false
      }
      if (req.method !== method) {
        res.statusCode = 405
        res.setHeader('allow', method)
        res.end()
        return false
      }
      return true
    }
    const json = (res, body) => {
      res.statusCode = 200
      res.setHeader('content-type', 'application/json; charset=utf-8')
      res.setHeader('cache-control', 'no-store')
      res.end(JSON.stringify(body))
    }
    // The peeking sprite includes the neck, shoulders and hands.
    const mascot = readFileSync(new URL('../../assets/mascot-peeking.png', import.meta.url))
    ctx.effect(() => ctx.webServer.register({
      kind: 'exact',
      path: MASCOT_PATH,
      handler: (req, res) => {
        if (!guard(req, res, 'GET')) return
        res.statusCode = 200
        res.setHeader('content-type', 'image/png')
        res.setHeader('cache-control', 'private, max-age=3600')
        res.end(mascot)
      },
    }), `notify-tray: GET ${MASCOT_PATH}`)
    /** Everything the settings page shows; only computed when a page asks. */
    const snapshot = () => {
      const currentUsage = host.usage()
      return {
        // The settings page shows only what this OS has (no status-bar section on Windows).
        platform: process.platform,
        summary: tracker.summary(),
        usage: currentUsage,
        // Today's figure exactly as the tray shows it, for the settings page's spend card.
        spend: spendOf(currentUsage, cfg.spendSource) ?? null,
        pricing: host.pricing(),
        plan: host.plan(),
        catalogLoaded: Boolean(host.pi),
        tray: host.trayStatus(),
      }
    }
    ctx.effect(() => ctx.webServer.register({
      kind: 'exact',
      path: STATE_PATH,
      handler: (req, res) => {
        if (!guard(req, res, 'GET')) return
        const url = new URL(String(req.url), 'http://localhost')
        const lite = url.searchParams.get('lite') === '1'
        const windowId = url.searchParams.get('window')
        const foreground = url.searchParams.get('foreground') === '1'
        if (lite && windowId) host.reportView(windowId, foreground ? url.searchParams.get('view') : undefined)
        if (lite && foreground && process.platform === 'win32') host.focusQueue.push(...readWindowsClicks(host.dir))
        const body = {
          boot: host.boot,
          seq: host.notices.seq,
          events: [], // Older clients must never duplicate host notifications.
          titles: TITLES,
          suppressWhenFocused: cfg.suppressWhenFocused,
          focus: lite && (!windowId || foreground || process.platform !== 'win32') ? host.focusQueue.splice(0) : [],
        }
        if (lite) return void json(res, body)
        const snap = snapshot()
        const rev = revOf(snap)
        if (url.searchParams.get('rev') === rev) return void json(res, { ...body, rev, unchanged: true })
        json(res, { ...body, ...snap, rev })
      },
    }), `notify-tray: GET ${STATE_PATH}`)
    ctx.effect(() => ctx.webServer.register({
      kind: 'exact',
      path: CATALOG_PATH,
      handler: (req, res) => {
        if (!guard(req, res, 'GET')) return
        json(res, { providers: publicCatalog(), piLoaded: Boolean(host.pi), piFile: host.pi?.file })
      },
    }), `notify-tray: GET ${CATALOG_PATH}`)
    ctx.effect(() => ctx.webServer.register({
      kind: 'exact',
      path: REFRESH_PATH,
      handler: (req, res) => {
        if (!guard(req, res, 'POST')) return
        host.pollQuota(true)
          .then(result => json(res, { quota: result ?? null, plan: host.plan() }))
          .catch(error => json(res, { quota: { ok: false, at: Date.now(), error: String(error?.message ?? error) }, plan: host.plan() }))
      },
    }), `notify-tray: POST ${REFRESH_PATH}`)
    // The settings page's "show the whale again": undoes the tray menu's hide.
    ctx.effect(() => ctx.webServer.register({
      kind: 'exact',
      path: TRAY_PATH,
      handler: (req, res) => {
        if (!guard(req, res, 'POST')) return
        Promise.resolve(host.showTrayAgain())
          .catch(() => {})
          .then(() => json(res, { tray: host.trayStatus() }))
      },
    }), `notify-tray: POST ${TRAY_PATH}`)
  })
}
