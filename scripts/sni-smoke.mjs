// Smoke-test the Linux StatusNotifierItem + dbusmenu export against a private
// dbus-daemon (works on macOS with `brew install dbus`; the bundled
// dbus-session.conf avoids the launchd-only session config there). Plays the
// roles of the desktop panel and notification server on a real session bus.
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import dbus from '@deltachat/dbus-next'
import { clientBusAddress, linuxNotify, linuxWithdraw, startLinuxTray } from '../lib/tray/linux.js'

const config = process.env.DBUS_CONFIG ?? fileURLToPath(new URL('./dbus-session.conf', import.meta.url))
const args = [`--config-file=${config}`, '--nofork', '--print-address']
const abstract = process.argv.includes('--abstract')
if (abstract) args.push(`--address=unix:abstract=dsh-tray-${randomUUID()}`)
const daemon = spawn('dbus-daemon', args, { stdio: ['ignore', 'pipe', 'inherit'] })
process.once('exit', () => daemon.kill())
setTimeout(() => { throw new Error('D-Bus smoke test timed out') }, 20_000).unref()
const [chunk] = await once(daemon.stdout, 'data')
process.env.DBUS_SESSION_BUS_ADDRESS = String(chunk).trim()
if (abstract) assert.match(process.env.DBUS_SESSION_BUS_ADDRESS, /^unix:abstract=/u)

const { Interface } = dbus.interface

// Fake panel: a StatusNotifierWatcher that records registrations.
const registered = []
class Watcher extends Interface {
  RegisterStatusNotifierItem(service) { registered.push(service) }
}
Watcher.configureMembers({ methods: { RegisterStatusNotifierItem: { inSignature: 's' } } })
const panel = dbus.sessionBus({ busAddress: await clientBusAddress() })
await panel.requestName('org.kde.StatusNotifierWatcher', 0)
panel.export('/StatusNotifierWatcher', new Watcher('org.kde.StatusNotifierWatcher'))

const actions = []
const tray = await startLinuxTray({ onAction: a => actions.push(a), logger: console })
assert.equal(registered.length, 1, 'item registered with the watcher')

const { buildView } = await import('../lib/format.js')
const view = buildView(
  { running: 1, runningList: [{ sessionId: 's1', title: '重构' }], waiting: [{ sessionId: 's2', title: '周报', kind: 'choice', text: '发给谁？', since: 1 }], recent: [], today: { completed: 2, failed: 0, aborted: 0 } },
  { tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 1200, total: 52000 }, balance: 88.5, balanceSpend: 1.5, currency: 'CNY' },
  { spendSource: 'auto' },
)
tray.update(view)

const obj = await panel.getProxyObject(registered[0], '/StatusNotifierItem')
const props = obj.getInterface('org.freedesktop.DBus.Properties')
const status = await props.Get('org.kde.StatusNotifierItem', 'Status')
assert.equal(status.value, 'NeedsAttention')
const pix = await props.Get('org.kde.StatusNotifierItem', 'IconPixmap')
assert.deepEqual(pix.value.map(([w, h, data]) => [w, h, data.length]), [[22, 22, 22 * 22 * 4], [32, 32, 32 * 32 * 4], [48, 48, 48 * 48 * 4]])
const tip = await props.Get('org.kde.StatusNotifierItem', 'ToolTip')
assert.equal(tip.value[2], 'DeepSeek Harness')
assert.match(tip.value[3], /今日花费 ¥1.50/u)
const menuPath = await props.Get('org.kde.StatusNotifierItem', 'Menu')
assert.equal(menuPath.value, '/MenuBar')

const menuObj = await panel.getProxyObject(registered[0], '/MenuBar')
const menu = menuObj.getInterface('com.canonical.dbusmenu')
const [revision, layout] = await menu.GetLayout(0, -1, [])
assert.ok(revision > 1)
const rows = layout[2].map(v => v.value)
const labels = rows.map(([, p]) => p.label?.value ?? (p.type?.value === 'separator' ? '---' : ''))
console.log('menu:', labels)
const target = rows.find(([, p]) => p.label?.value?.includes('周报'))
await menu.Event(target[0], 'clicked', new dbus.Variant('s', ''), 0)
await new Promise(r => setTimeout(r, 50))
assert.deepEqual(actions, ['open:s2'])

const item = obj.getInterface('org.kde.StatusNotifierItem')
await item.Activate(0, 0)
await new Promise(r => setTimeout(r, 50))
assert.deepEqual(actions, ['open:s2', 'show-app'])

// Exercise changes on the same exported item, including clearing NeedsAttention.
for (const state of ['idle', 'running', 'attention', 'done', 'error', 'idle']) {
  tray.update({ ...view, state })
  const status = await props.Get('org.kde.StatusNotifierItem', 'Status')
  assert.equal(status.value, state === 'attention' ? 'NeedsAttention' : 'Active', state)
  const icons = await props.Get('org.kde.StatusNotifierItem', 'IconPixmap')
  assert.ok(icons.value.length > 0 && icons.value.every(([w, h, pixels]) =>
    pixels.length === w * h * 4 && pixels.some(byte => byte !== 0)), state)
}

const sent = []
const closed = []
class Notifications extends Interface {
  Notify(_app, replaces, _icon, title, body, buttons, hints) {
    sent.push({ replaces, title, body, buttons, hints })
    return replaces || 42
  }
  CloseNotification(id) {
    closed.push(id)
    this.NotificationClosed(id, 3)
  }
  ActionInvoked(id, action) { return [id, action] }
  NotificationClosed(id, reason) { return [id, reason] }
}
Notifications.configureMembers({
  methods: {
    Notify: { inSignature: 'susssasa{sv}i', outSignature: 'u' },
    CloseNotification: { inSignature: 'u' },
  },
  signals: {
    ActionInvoked: { signature: 'us' },
    NotificationClosed: { signature: 'uu' },
  },
})
const server = new Notifications('org.freedesktop.Notifications')
panel.export('/org/freedesktop/Notifications', server)
await panel.requestName('org.freedesktop.Notifications', 0)

const notice = { key: 's2', title: '周报', body: '需要选择' }
const id = await linuxNotify(notice)
assert.equal(sent[0].replaces, 0)
assert.equal(sent[0].title, notice.title)
assert.equal(sent[0].body, notice.body)
assert.deepEqual(sent[0].buttons, ['default', '打开'])
assert.equal(sent[0].hints['image-data'].signature, '(iiibiiay)')
let onClick
const clicked = new Promise(resolve => { onClick = resolve })
assert.equal(await linuxNotify({ ...notice, body: '已更新', onClick }), id)
assert.equal(sent[1].replaces, id)
assert.equal(sent[1].body, '已更新')
server.ActionInvoked(id, 'default')
await clicked
assert.equal(await linuxWithdraw(notice.key), true)
assert.deepEqual(closed, [id])
assert.equal(await linuxWithdraw(notice.key), false)

await tray.stop()
// A disabled tray shares the notification bus but must no longer re-register.
const reopened = await startLinuxTray({ onAction: a => actions.push(a), logger: console })
assert.equal(registered.length, 2)
await panel.releaseName('org.kde.StatusNotifierWatcher')
await panel.requestName('org.kde.StatusNotifierWatcher', 0)
for (let i = 0; i < 40 && registered.length < 3; i++) await new Promise(resolve => setTimeout(resolve, 25))
await new Promise(resolve => setTimeout(resolve, 50))
assert.equal(registered.length, 3, 'only the current tray registers when the panel restarts')
await reopened.stop()
console.log(`D-Bus tray and notification smoke test passed (${abstract ? 'abstract' : 'filesystem'} socket)`)
process.exit(0)
