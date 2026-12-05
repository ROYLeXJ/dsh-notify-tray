/** Filter session events, fold completion bursts, then deliver through the native OS notifier. */
import { join } from 'node:path'
import { DONE_HOLD_MS } from '../format.js'
import { Notices } from '../notices.js'
import { consumeClicks, systemNotify, systemWithdraw, terminalNotifier } from '../system.js'
import { readWindowsClicks } from '../windows-toast.js'
import { speak } from '../voice.js'

/** The whale's shape on a notification of each kind. */
const EVENT_STATE = { completed: 'done', failed: 'error', approval: 'attention', choice: 'attention', input: 'attention' }
export const EVENT_SWITCH = {
  completed: 'notifyCompleted',
  failed: 'notifyFailed',
  approval: 'notifyApproval',
  choice: 'notifyChoice',
  input: 'notifyInput',
}

export function setupNotifications(ctx, host, { send = systemNotify, withdraw = systemWithdraw } = {}) {
  const { cfg, logger, tracker, debug } = host
  const burstMs = Number(process.env.DSH_NOTIFY_TRAY_BURST_MS)
  const notices = new Notices(Number.isFinite(burstMs) && burstMs >= 0 ? { windowMs: burstMs } : {})
  host.notices = notices
  ctx.effect(() => () => notices.dispose(), 'notify-tray: notice queue')

  // A clicked macOS notification (sent through terminal-notifier) drops a file
  // named after its session here; the host opens that session.
  const clickDir = join(host.dir, 'clicks')
  if (process.platform === 'darwin') {
    ctx.effect(() => {
      consumeClicks(clickDir) // stale clicks from an earlier run open nothing
      const timer = setInterval(() => {
        if (!terminalNotifier()) return
        for (const id of consumeClicks(clickDir)) host.onAction(`open:${id}`)
      }, 1000)
      return () => clearInterval(timer)
    }, 'notify-tray: notification clicks')
  }

  if (process.platform === 'win32') ctx.effect(() => {
    const clean = () => readWindowsClicks(host.dir, { prune: true })
    clean()
    const timer = setInterval(clean, 24 * 3600_000)
    timer.unref?.()
    return () => clearInterval(timer)
  }, 'notify-tray: expire native notification tickets')

  tracker.onEvent(event => {
    debug('event', event)
    // The celebration / error pose expires on its own: refresh once it does.
    if (event.type === 'completed') setTimeout(host.refresh, DONE_HOLD_MS + 200).unref?.()
    if (event.type === 'failed') setTimeout(host.refresh, Math.max(0, cfg.errorHoldMinutes) * 60_000 + 200).unref?.()
    if (host.modules().notify && cfg[EVENT_SWITCH[event.type]]) notices.push(event)
  })
  // A question answered, an approval decided, a turn over: its "needs you" notification goes.
  tracker.onChange(() => notices.settle(tracker.waitingSessions()))

  /** Keys the OS currently shows a notification of ours for. */
  const shownBySystem = new Set()
  // Serialize replacement and withdrawal even while the sender is registering.
  const pending = new Map()
  function enqueue(key, action) {
    const next = (pending.get(key) || Promise.resolve()).then(action).catch(error => logger.warn('系统通知失败', error))
    pending.set(key, next)
    next.then(() => { if (pending.get(key) === next) pending.delete(key) })
  }
  notices.onNotice(notice => {
    if (notice.kind === 'withdraw') {
      if (!shownBySystem.delete(notice.key)) return
      enqueue(notice.key, () => withdraw(notice.key))
      return
    }
    // A burst gathered before the module was switched off is not shown either.
    if (cfg.channel === 'off' || !host.modules().notify) return
    if (cfg.suppressWhenFocused && host.isViewing(notice.sessionId)) return
    const said = speak(notice)
    shownBySystem.add(notice.key)
    enqueue(notice.key, () => send({
      title: said.title,
      body: said.body,
      sound: cfg.sound,
      webOrigin: host.webOrigin,
      state: EVENT_STATE[notice.type],
      iconDir: join(host.dir, 'icons'),
      sessionId: notice.sessionId,
      key: notice.key,
      storageDir: host.dir,
      clickDir,
      onClick: () => host.onAction(`open:${notice.sessionId}`),
    }).then(ok => {
      if (!ok) logger.warn('系统未接受通知')
      else debug('system notify', true)
    }))
  })

  // Switching the module off takes back what is still on screen.
  ctx.effect(() => host.onModules((now, before) => {
    if (now.notify || !before.notify) return
    for (const key of [...shownBySystem]) {
      shownBySystem.delete(key)
      enqueue(key, () => withdraw(key))
    }
  }), 'notify-tray: notification module')
}
