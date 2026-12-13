/**
 * Self-check: does this plugin still work on the DSH it runs in? A DSH upgrade
 * can change what the plugin relies on without any visible error. Up to
 * `VERIFIED_DSH` nothing is checked; on a newer version the host watches two
 * things until they have proved to work, and warns only when they really fail:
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

/** Sound runs in a row that prove `events` works, which ends the check until the next start. */
const SOUND_RUNS = 3
/** Broken runs in a row before `events` is reported: one odd run proves nothing. */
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

/** Judges whole runs; calls `onVerdict(ok, sound)` when `BAD_RUNS` in a row were broken, and on every sound run with how many came in a row. */
export class EventWatch {
  constructor(onVerdict) {
    this.onVerdict = onVerdict
    this.runs = new Map()
    this.bad = 0
    this.sound = 0
    this.stopped = false
    /** Some task has started since the plugin did. */
    this.active = false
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
    if (this.stopped || !isTopLevel(agent.session)) return
    if (status === 'running') {
      this.active = true
      if (!this.runs.has(agent.id)) this.runs.set(agent.id, { events: 0 })
      return
    }
    const run = this.runs.get(agent.id)
    if (!run) return
    this.runs.delete(agent.id)
    if (run.events === 0 || run.malformed || (run.started && !run.ended)) this.judge(false)
    // A run without a turn (a manual compaction, say) tells nothing either way.
    else if (run.ended) this.judge(true)
  }

  event(session, event) {
    if (this.stopped || !isTopLevel(session)) return
    const run = this.runs.get(session.id)
    const sound = SHAPES[event.type]?.(event.data) ?? true
    if (!run) {
      // A live turn cannot end in a session that never entered `running`.
      if (event.type === 'turn/end' && !NOT_LIVE.has(event.data?.reason?.kind)) this.judge(false)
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

  judge(ok) {
    this.bad = ok ? 0 : this.bad + 1
    this.sound = ok ? this.sound + 1 : 0
    if (ok || this.bad >= BAD_RUNS) this.onVerdict(ok, this.sound)
  }
}

export function setupHealth(ctx, host, { desktop = desktopHosted(), send = systemAlert, version = findDshVersion() } = {}) {
  const faults = new Set()
  const mark = (kind, broken) => {
    if (faults.has(kind) === broken) return
    if (broken) faults.add(kind)
    else faults.delete(kind)
    host.debug('health', kind, broken)
    if (broken) host.logger.warn(`小鲸鱼通知站自检异常：${FAULT_TEXT[kind]}`)
    host.refresh?.()
  }
  host.faults = () => [...faults]
  /** One line for the tray menu, or undefined while everything works. */
  host.faultText = () => FAULT_TEXT[host.faults()[0]]
  host.events = new EventWatch((ok, sound) => {
    mark('events', !ok)
    if (sound >= SOUND_RUNS) host.events.stop()
  })
  if (!newerThanVerified(version)) return void host.events.stop()
  host.debug('health', 'checking DSH', version ?? 'unknown')

  let seen = false
  /** A browser half asked for its state: it is loaded, whatever it got back. */
  host.windowSeen = () => {
    seen = true
    mark('window', false)
  }
  // Under `dsh web` nobody may have opened the page, so only the desktop app is expected to connect.
  if (desktop) ctx.effect(() => {
    let ticks = 0
    // Counted in ticks, not by the clock: a machine asleep is not a missing window.
    const timer = setInterval(() => {
      if (!seen && (!host.events.active || ++ticks < WINDOW_TICKS)) return
      clearInterval(timer)
      if (seen) return
      mark('window', true)
      if (!host.modules().notify || host.cfg.channel === 'off') return
      Promise.resolve(send({
        title: '🐳 小鲸鱼通知站工作异常',
        body: `${FAULT_TEXT.window}。可能不兼容当前版本的 DSH，请到「插件」页检查更新。`,
        sound: host.cfg.sound,
        webOrigin: host.webOrigin,
      })).catch(error => host.logger.warn('自检通知失败', error))
    }, TICK_MS)
    timer.unref?.()
    return () => clearInterval(timer)
  }, 'notify-tray: window check')
}
