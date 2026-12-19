/**
 * Routes for the browser half.
 *
 * `GET notify-tray/state` has two weights:
 * - `?lite=1` — what every DSH window polls every two seconds: session presence
 *   and explicit notification / tray clicks, plus window notices on macOS.
 * - the full state for the settings page, with a `rev`: a page that sends
 *   back the `rev` it holds gets `unchanged: true` instead of the same
 *   snapshot again.
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { publicCatalog } from '../catalog.js'
import { spendOf } from '../format.js'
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
    // Up to DSH 0.2.2-rc.2 every handler authenticates for itself through
    // `requestRejection`. Later versions removed it: the web server admits the
    // request first (`auth: 'required'`) and passes the signed-in peer along.
    // With neither, the request is refused as a fault (the window warns), not as a missing sign-in.
    const rejectionOf = (req, peer) => {
      if (typeof ctx.connection.requestRejection === 'function') return ctx.connection.requestRejection(req)
      return peer === undefined ? 503 : undefined
    }
    const guard = (req, res, method, peer) => {
      const rejection = rejectionOf(req, peer)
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
    /** Register one guarded exact-path route for the lifetime of the plugin. */
    const serve = (method, path, handler) => ctx.effect(() => ctx.webServer.register({
      kind: 'exact',
      path,
      auth: 'required',
      handler: (req, res, peer) => {
        // Before the guard: a browser half that gets an error back reports that by itself.
        if (path === STATE_PATH) host.windowSeen?.()
        if (guard(req, res, method, peer)) handler(req, res)
      },
    }), `notify-tray: ${method} ${path}`)

    // The peeking sprite includes the neck, shoulders and hands.
    const mascot = readFileSync(new URL('../../assets/mascot-peeking.png', import.meta.url))
    serve('GET', MASCOT_PATH, (req, res) => {
      res.statusCode = 200
      res.setHeader('content-type', 'image/png')
      res.setHeader('cache-control', 'private, max-age=3600')
      res.end(mascot)
    })
    /** Everything the settings page shows; only computed when a page asks. */
    const snapshot = () => {
      const modules = host.modules()
      const base = {
        // The settings page shows only what this OS has (no status-bar section on Windows).
        platform: process.platform,
        modules,
        summary: tracker.summary(),
        tray: host.trayStatus(),
      }
      // The spend module off: nothing about money is computed or sent.
      if (!modules.spend) return { ...base, usage: null, spend: null, pricing: null, plan: null, catalogLoaded: Boolean(host.pi) }
      const currentUsage = host.usage()
      return {
        ...base,
        usage: currentUsage,
        // Today's figure exactly as the tray shows it, for the settings page's spend card.
        spend: spendOf(currentUsage, cfg.spendSource) ?? null,
        pricing: host.pricing(),
        plan: host.plan(),
        catalogLoaded: Boolean(host.pi),
      }
    }
    serve('GET', STATE_PATH, (req, res) => {
      const url = new URL(String(req.url), 'http://localhost')
      const lite = url.searchParams.get('lite') === '1'
      const windowId = url.searchParams.get('window')
      const foreground = url.searchParams.get('foreground') === '1'
      if (lite) host.lastWindowPoll = Date.now()
      if (lite && windowId) host.reportView(windowId, foreground ? url.searchParams.get('view') : undefined)
      if (lite && foreground && process.platform === 'win32') host.focusQueue.push(...readWindowsClicks(host.dir))
      const body = {
        boot: host.boot,
        seq: host.notices.seq,
        events: [],
        focus: lite && (!windowId || foreground || process.platform !== 'win32') ? host.focusQueue.splice(0) : [],
      }
      if (lite) {
        const faults = host.faults?.() ?? []
        if (faults.length) body.faults = faults
        if (host.windowNotifications) {
          body.windowNotifications = true
          const after = Number(url.searchParams.get('after') ?? -1)
          if (after >= 0) body.events = host.notices.after(after)
        }
        return void json(res, body)
      }
      const snap = snapshot()
      const rev = revOf(snap)
      if (url.searchParams.get('rev') === rev) return void json(res, { ...body, rev, unchanged: true })
      json(res, { ...body, ...snap, rev })
    })
    serve('GET', CATALOG_PATH, (req, res) => {
      json(res, { providers: publicCatalog(), piLoaded: Boolean(host.pi), piFile: host.pi?.file })
    })
    serve('POST', REFRESH_PATH, (req, res) => {
      host.pollQuota(true)
        .then(result => json(res, { quota: result ?? null, plan: host.plan() }))
        .catch(error => json(res, { quota: { ok: false, at: Date.now(), error: String(error?.message ?? error) }, plan: host.plan() }))
    })
    // The settings page's "show the whale again": undoes the tray menu's hide.
    serve('POST', TRAY_PATH, (req, res) => {
      Promise.resolve(host.showTrayAgain())
        .catch(() => {})
        .then(() => json(res, { tray: host.trayStatus() }))
    })
  })
}
