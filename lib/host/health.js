/**
 * Self-check: does this plugin still work on the DSH it runs in? A DSH upgrade
 * can change what the plugin relies on without any visible error. Up to
 * `VERIFIED_DSH` nothing is checked; on a newer version the host watches two
 * things once. Both a pass and a fault end the check for this DSH version.
 *
 * - `events`: every live turn runs as status `running` → `turn/end` → status
 *   `idle`. Runs that break that pattern, or events without the fields the
 *   tracker reads, mean notifications and task states can no longer be trusted.
 * - `window`: tasks run, yet the desktop window's browser half never asked for
 *   its state. Before any task the window may rightly be absent: DSH starts its
 *   host behind the sign-in and forced-update screens too.
 *
 * The browser half checks the rest (routes, opening sessions, settings page)
 * and shows `events` too; only `window` needs a system notification from here.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { findDshVersion } from '../pricing.js'
import { desktopHosted, systemAlert } from '../system.js'
import { isTopLevel } from '../tracker.js'

/**
 * The newest DSH version this plugin was run on and found working. Only newer
 * ones are checked. Keep the copy in lib/client.js the same.
 */
export const VERIFIED_DSH = '0.3.0-rc.1'

/** Is `version` newer than `VERIFIED_DSH`? One that cannot be read counts as newer. */
export function newerThanVerified(version) {
  const parse = text => /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/u.exec(String(text))
  const [a, b] = [parse(version), parse(VERIFIED_DSH)]
  if (!a) return true
  for (let i = 1; i <= 3; i += 1) if (a[i] !== b[i]) return Number(a[i]) > Number(b[i])
  // SemVer: a release follows its prereleases, and numeric parts compare as numbers.
  if (!a[4] || !b[4]) return !a[4] && Boolean(b[4])
  const [x, y] = [a[4].split('.'), b[4].split('.')]
  for (let i = 0; i < Math.min(x.length, y.length); i += 1) {
    if (x[i] === y[i]) continue
    const [m, n] = [/^\d+$/u.test(x[i]), /^\d+$/u.test(y[i])]
    return m && n ? Number(x[i]) > Number(y[i]) : m === n ? x[i] > y[i] : n
  }
  return x.length > y.length
}

/** Bound the entire check, even if good and bad runs alternate across restarts. */
const SAMPLE_RUNS = 3
/** One odd run is inconclusive. Two broken samples end the check early. */
const BAD_RUNS = 2
/** The window has this many ticks (1 minute awake) to show up once a task has run. */
const WINDOW_TICKS = 6
const TICK_MS = 10_000
/** Turn endings written into a log afterwards, outside any run. */
const NOT_LIVE = new Set(['interrupted', 'forked'])

const FAULT_TEXT = {
  events: '收不到完整的任务状态，通知和状态显示可能不准确',
  window: 'DSH 窗口没有连上小鲸鱼通知站，通知和点击跳转可能无法使用',
}

/** The fields the tracker reads from each event it acts on. */
const SHAPES = {
  'turn/end': data => typeof data?.reason?.kind === 'string',
  'tool/call': data => typeof data?.name === 'string' && typeof data.callId === 'string',
  'approval/asked': data => data?.id !== undefined && typeof data.toolName === 'string',
  'approval/decided': data => data?.id !== undefined,
}

/** Only completed runs contribute evidence. Never persist session ids or partial turns. */
export class EventWatch {
  constructor(onRun) {
    this.onRun = onRun
    this.runs = new Map()
    this.stopped = false
  }

  /** Nothing is watched from here on. */
  stop() {
    this.stopped = true
    this.runs.clear()
  }

  /** Agents already running when the plugin starts: their turn began unseen. */
  seed(agents) {
    if (this.stopped) return
    for (const agent of agents) {
      if (agent.status === 'running' && isTopLevel(agent.session)) this.runs.set(agent.id, { events: 1 })
    }
  }

  status(agent, status) {
    if ((this.stopped && !this.onStart) || !isTopLevel(agent.session)) return
    if (status === 'running') this.onStart?.()
    if (this.stopped) return
    if (status === 'running') {
      if (!this.runs.has(agent.id)) this.runs.set(agent.id, { events: 0 })
      return
    }
    const run = this.runs.get(agent.id)
    if (!run) return
    this.runs.delete(agent.id)
    if (run.events === 0 || run.malformed || (run.started && !run.ended)) this.onRun(false)
    // A run without a turn (a manual compaction, say) tells nothing either way.
    else if (run.ended) this.onRun(true)
  }

  event(session, event) {
    if (this.stopped || !isTopLevel(session)) return
    const run = this.runs.get(session.id)
    const sound = SHAPES[event.type]?.(event.data) ?? true
    if (!run) {
      // A live turn cannot end in a session that never entered `running`.
      if (event.type === 'turn/end' && !NOT_LIVE.has(event.data?.reason?.kind)) this.onRun(false)
      return
    }
    run.events += 1
    if (!sound) run.malformed = true
    if (event.type === 'turn/start') run.started = true
    if (event.type === 'turn/end') run.ended = true
  }

  /** Handling an event of this session threw. */
  failed(session) {
    const run = this.runs.get(session?.id)
    if (run) run.malformed = true
  }

  forget(id) {
    this.runs.delete(id)
  }
}

/** Desktop needs a connected window. A successful web check cannot vouch for that. */
function loadCheck(file, version) {
  if (file) {
    try {
      const saved = JSON.parse(readFileSync(file, 'utf8'))
      if (saved?.version === version && typeof saved.windowSeen === 'boolean'
        && Number.isInteger(saved.runs) && saved.runs >= 0 && saved.runs <= SAMPLE_RUNS
        && Number.isInteger(saved.bad) && saved.bad >= 0 && saved.bad <= saved.runs
        && (saved.fault === undefined || Object.hasOwn(FAULT_TEXT, saved.fault))) return saved
    } catch {} // First start, or a damaged record.
  }
  return { version, runs: 0, bad: 0, windowSeen: false }
}

export function setupHealth(ctx, host, { desktop = desktopHosted(), send = systemAlert, version = findDshVersion() } = {}) {
  const check = newerThanVerified(version)
  const file = check && host.dir && /^\d+\.\d+\.\d+/u.test(version)
    ? join(host.dir, desktop ? 'health-desktop.json' : 'health-web.json') : undefined
  const state = loadCheck(file, version)
  host.faults = () => state.fault ? [state.fault] : []
  host.faultText = () => FAULT_TEXT[state.fault]

  // Only the initial window connection and the first few task outcomes write.
  // Finish each small write before returning so even a quick restart sees it.
  function save() {
    if (!file) return
    try {
      mkdirSync(host.dir, { recursive: true })
      const temp = file + '.' + process.pid + '.tmp'
      writeFileSync(temp, JSON.stringify(state))
      renameSync(temp, file)
    } catch (error) {
      host.debug('health', 'cannot save check', String(error))
    }
  }

  let timer
  function stopWindow() {
    if (timer) clearInterval(timer)
    host.events.onStart = undefined
    host.windowSeen = undefined
  }

  function fail(kind) {
    state.fault = kind
    host.events.stop()
    stopWindow()
    save()
    host.logger.warn(`小鲸鱼通知站自检异常：${FAULT_TEXT[kind]}`)
    host.refresh?.()
  }

  host.events = new EventWatch(ok => {
    state.runs++
    if (!ok) state.bad++
    if (state.bad >= BAD_RUNS) return fail('events')
    if (state.runs >= SAMPLE_RUNS) host.events.stop()
    save()
  })
  if (!check || state.fault) return host.events.stop()
  if (state.runs >= SAMPLE_RUNS) host.events.stop()
  const needWindow = desktop && !state.windowSeen
  if (host.events.stopped && !needWindow) return
  host.debug('health', 'checking DSH', version ?? 'unknown')
  if (!needWindow) return

  // No timer while idle behind sign-in. A connected window cancels it immediately.
  ctx.effect(() => {
    host.windowSeen = () => {
      stopWindow()
      state.windowSeen = true
      save()
    }
    host.events.onStart = () => {
      host.events.onStart = undefined
      let ticks = 0
      timer = setInterval(() => {
        if (++ticks < WINDOW_TICKS) return
        fail('window')
        if (!host.modules().notify || host.cfg.channel === 'off') return
        Promise.resolve(send({
          title: '🐳 小鲸鱼通知站工作异常',
          body: `${FAULT_TEXT.window}。请到「插件」页检查更新，暂无兼容版本时可稍后再看。`,
          sound: host.cfg.sound,
          webOrigin: host.webOrigin,
        })).catch(error => host.logger.warn('自检通知失败', error))
      }, TICK_MS)
      timer.unref?.()
    }
    return stopWindow
  }, 'notify-tray: window check')
}
