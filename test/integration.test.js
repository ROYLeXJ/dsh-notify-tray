// End-to-end over a fake cordis context: host apply() → route → client.js poll → Notification.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { createHost, watchSettings } from '../lib/host/context.js'
import { setupNotifications } from '../lib/host/notify.js'
import { setupRoutes } from '../lib/host/routes.js'
import { setupTray } from '../lib/host/tray.js'
import { showApp } from '../lib/system.js'
import { speak } from '../lib/voice.js'
import { activationRoot, issueWindowsClick, readWindowsClicks } from '../lib/windows-toast.js'

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'dsh-notify-tray-'))
process.env.LOCALAPPDATA = mkdtempSync(join(tmpdir(), 'whale-appdata-'))

/** A cordis-like context whose web server records routes by path; set `ctx.rejection` to refuse requests. */
function fakeCtx() {
  const handlers = {}
  const routes = {}
  const services = {
    webServer: { register: route => { routes[route.path] = route; return () => {} } },
    connection: { requestRejection: () => ctx.rejection },
  }
  const ctx = {
    handlers,
    services,
    routes,
    on: (name, fn) => { (handlers[name] ??= []).push(fn) },
    emit: (name, ...args) => (handlers[name] ?? []).forEach(fn => fn(...args)),
    effect: (fn) => { const dispose = fn(); (ctx.disposers ??= []).push(dispose) },
    inject: (names, fn) => { if (names.every(n => services[n])) fn(Object.assign(Object.create(ctx), services)) },
    agents: { list: () => [] },
    logger: () => ({ warn: () => {}, debug: () => {} }),
  }
  return ctx
}

const vol = value => ({ get: () => value })

/** Call a route handler and capture the response it writes (every GET handler answers synchronously). */
function request(route, url, method = 'GET', peer) {
  const res = { headers: {}, setHeader(name, value) { this.headers[name] = value }, end(body) { this.body = body } }
  route.handler({ method, url }, res, peer)
  return res
}
const getJson = (route, url) => JSON.parse(request(route, url).body)
const flush = () => new Promise(resolve => setImmediate(resolve))

/** Run an actual client poll against a supplied route, with a manual clock and browser notifications. */
async function startWindow(read, { store = new Map(), permission = 'granted' } = {}) {
  const shown = []
  const opened = []
  const requests = []
  let factory
  let timer
  const document = new EventTarget()
  document.hasFocus = () => false
  class Notification {
    static permission = permission
    static async requestPermission() { return (this.permission = 'granted') }
    constructor(title, opts) {
      this.title = title
      this.opts = opts
      shown.push(this)
    }
    close() {
      this.closed = true
      this.onclose?.()
    }
  }
  const sandbox = {
    window: { __ModuleLoader__: { load: module => { factory = module.factory } }, focus() {} },
    localStorage: { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) },
    document, Notification, console,
    fetch: async url => {
      requests.push(new URL(url, 'http://localhost'))
      const state = read('/' + url)
      return { ok: true, json: async () => state }
    },
    setTimeout: fn => { timer = fn }, clearTimeout() {},
  }
  vm.runInNewContext(readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8'), sandbox)
  const client = factory(() => { throw new Error('no require expected') })
  assert.equal(client.inject.join(','), 'uiWorkspace,sessions,slots,locale,configForms')
  client.apply({
    uiWorkspace: { openSession: id => opened.push(id) },
    sessions: { list: { getSnapshot: () => ({ byId: {} }) } },
    effect() {},
  })
  await flush()
  return { shown, opened, requests, document, Notification, tick: async () => { timer(); await flush() } }
}

test('health and account requests use the running DSH profile version even with another DSH installed', async t => {
  const { apply } = await import('../lib/index.js')
  const ctx = fakeCtx()
  const version = '9.9.9-rc.1'
  const other = mkdtempSync(join(tmpdir(), 'dsh-other-'))
  writeFileSync(join(other, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.1' }))
  const previous = process.env.DSH_NOTIFY_TRAY_PI_AI
  const home = process.env.DSH_HOME
  process.env.DSH_HOME = other
  process.env.DSH_NOTIFY_TRAY_PI_AI = other
  t.after(() => {
    process.env.DSH_HOME = home
    if (previous === undefined) delete process.env.DSH_NOTIFY_TRAY_PI_AI
    else process.env.DSH_NOTIFY_TRAY_PI_AI = previous
    for (const dispose of ctx.disposers.reverse()) dispose?.()
  })
  ctx.get = key => key === 'profileContext' ? { runtimeVersion: version } : undefined
  let requested
  ctx.services.deepseekAccount = { getBalance: async client => { requested = client.version } }
  apply(ctx, { notify: false, tray: false, balancePollMinutes: 5 })
  assert.equal(requested, version)
  const session = { id: 'check', header: {} }
  const agent = { id: session.id, session }
  for (let i = 0; i < 2; i += 1) {
    ctx.emit('agent/status', { agent, status: 'running' })
    ctx.emit('agent/status', { agent, status: 'idle' })
  }
  assert.deepEqual(getJson(ctx.routes['/notify-tray/state'], '/notify-tray/state?lite=1').faults, ['events'])
})

test('session events update state without emitting browser notifications', async () => {
  const { apply } = await import('../lib/index.js')
  const ctx = fakeCtx()
  const { routes } = ctx
  apply(ctx, {
    notifyCompleted: vol(true), notifyFailed: vol(true), notifyApproval: vol(true), notifyChoice: vol(true), notifyInput: vol(false),
    channel: vol('off'), suppressWhenFocused: vol(true), sound: vol(false), tray: vol(false),
    showSpendInTitle: vol(true), spendSource: vol('auto'), currency: vol('CNY'), balancePollMinutes: vol(5), prices: vol({}), errorHoldMinutes: vol(10),
    priceSource: vol('auto'), customPriceCurrency: vol('CNY'), exchangeRate: vol(7), planProvider: vol('kimi'), planId: vol('cn-pro'), planPeriod: vol('month'), planCurrency: vol('CNY'), planRemaining: vol('68%'), planAutoQuota: vol(false), quotaPollMinutes: vol(10),
  })
  const route = routes['/notify-tray/state']
  assert.ok(route)
  assert.ok(routes['/notify-tray/catalog'])
  assert.ok(routes['/notify-tray/refresh'])
  assert.ok(routes['/notify-tray/tray'], 'the settings page can bring a hidden tray icon back')

  const call = url => ({ body: getJson(route, url) })

  const first = await call('/notify-tray/state?after=-1')
  assert.deepEqual({ enabled: first.body.tray.enabled, hidden: first.body.tray.hidden, shown: first.body.tray.shown }, { enabled: false, hidden: false, shown: false })

  const { shown, opened, tick } = await startWindow(url => getJson(route, url))
  assert.equal(shown.length, 0)

  const session = { id: 'S1', header: { cwd: '/w/demo' } }
  ctx.emit('session/event', session, { type: 'session/title', data: { title: '写周报' } })
  ctx.emit('session/event', session, { type: 'tool/call', data: { callId: 'c1', name: 'ask_user_question', arguments: JSON.stringify({ questions: [{ question: '发给谁？', options: [{ label: '老板' }] }] }) } })
  ctx.emit('session/event', session, { type: 'tool/call', data: { callId: 'c2', name: 'ask_user_question', arguments: JSON.stringify({ questions: [{ question: '标题？' }] }) } })
  ctx.emit('session/event', session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  ctx.emit('session/event', session, { type: 'turn/end', data: { turn: 2, reason: { kind: 'error', error: { message: '网络错误' } } } })

  await tick()
  assert.equal(shown.length, 0, 'the legacy master mute also silences windows')
  await tick()
  assert.deepEqual(opened, [], 'ordinary polling cannot switch sessions')

  // Tray click → focus queue → the window opens that session.
  const state = await call('/notify-tray/state?after=999')
  assert.equal(state.body.summary.today.completed, 1)
  assert.equal(state.body.summary.today.failed, 1)

  // The plan preset merged with the user's overrides rides along for the settings page and the tray.
  assert.equal(state.body.plan.name, 'Kimi 会员 Pro')
  assert.equal(state.body.plan.priceText, '¥199/月')
  assert.equal(state.body.plan.remaining, '68%')
  assert.equal(state.body.plan.remainingSource, 'manual')
  assert.equal(state.body.plan.canFetch, true)
  assert.equal(state.body.plan.fetch, undefined, 'no key reference: nothing fetched')

  // Usage is filed under provider/model and priced from the plugin's catalog, converted to CNY at the configured rate.
  ctx.emit('session/event', session, { type: 'request/header', data: { header: { config: { provider: 'anthropic', model: 'claude-fable-5-1' } }, reason: 'initial' } })
  ctx.emit('session/event', session, { type: 'assistant/message', data: { turn: 3, step: 0, usage: { inputTokens: 1_000_000, outputTokens: 0 } } })
  const priced = await call('/notify-tray/state?after=999')
  assert.equal(priced.body.usage.byModel[0].key, 'anthropic/claude-fable-5-1')
  assert.equal(priced.body.usage.byModel[0].cost, 70, '$10 per million × rate 7')
  assert.equal(priced.body.pricing.model, 'claude-fable-5-1')
  assert.equal(priced.body.pricing.listed.currency, 'USD')
  assert.equal(priced.body.pricing.effective.input, 70)

  // The catalog route serves the plan presets the page's pickers are built from.
  const catalog = getJson(routes['/notify-tray/catalog'], '/notify-tray/catalog')
  assert.ok(catalog.providers.some(p => p.id === 'kimi' && p.plans.some(x => x.id === 'cn-pro')))
  assert.deepEqual(Object.keys(catalog), ['providers'])
  assert.ok(catalog.providers.every(p => !('prices' in p)))
})

function notificationHost(t, platform, profile = 'web') {
  const ctx = fakeCtx()
  ctx.get = key => key === 'profileContext' ? { name: profile, runtimeVersion: '0.4.0-rc.1' } : undefined
  const settings = { channel: 'system', notifyApproval: true, suppressWhenFocused: true, sound: false }
  const host = createHost(ctx, settings, { platform })
  const native = []
  const clicks = new Map()
  setupNotifications(ctx, host, {
    send: async notice => {
      native.push(['show', notice.key])
      clicks.set(notice.key, notice.onClick)
      return true
    },
    withdraw: async key => { native.push(['withdraw', key]); return true },
  })
  setupRoutes(ctx, host)
  t.after(() => { for (const dispose of ctx.disposers) dispose?.() })
  const read = url => getJson(ctx.routes['/notify-tray/state'], url)
  const poll = query => read('/notify-tray/state?lite=1&' + query)
  const approval = (id, action = 'asked') => host.tracker.sessionEvent({ id }, {
    type: 'approval/' + action, data: { id: 'a', reason: '确认操作' },
  })
  return { ctx, host, settings, native, read, poll, approval, clicks }
}

const computerRequest = (id, name = 'Calendar') => ({
  agent: { id: 'S', session: { id: 'S', header: {} } },
  questions: [{ id, intent: { kind: 'approval', subject: { name } } }],
})

test('Computer Use approvals reach the existing notification queue and respect focus and mute', t => {
  const { host, settings, poll } = notificationHost(t, 'darwin')
  const start = id => host.tracker.beginComputerApproval(computerRequest(id))
  const first = start('cua-app-access')
  const second = start('cua-app-access')
  assert.equal(host.tracker.summary().waiting.length, 2)
  first()
  first()
  assert.equal(host.tracker.summary().waiting.length, 1)
  second()
  const third = start('cua-system-input')
  third()
  const { events, seq } = poll('after=0')
  assert.deepEqual(events.map(e => e.type || e.kind), ['approval', 'approval', 'withdraw', 'approval', 'withdraw'])
  assert.match(events[0].display.body, /Calendar/u)
  assert.match(events[3].display.body, /键盘和鼠标/u)
  host.reportView('w', 'S')
  start('cua-app-access')()
  host.reportView('w')
  settings.notifyApproval = false
  start('cua-system-input')()
  assert.deepEqual(poll('after=' + seq).events, [])
})

test('Computer Use passes through answers, cancellation and timeouts without taking over DSH decisions', async t => {
  const { apply } = await import('../lib/index.js')
  const ctx = fakeCtx()
  apply(ctx, { notify: vol(false), tray: vol(false), spend: vol(false) })
  t.after(async () => { for (const dispose of ctx.disposers) await dispose?.() })
  const [ask] = ctx.handlers['user-questions/request']
  const waiting = () => getJson(ctx.routes['/notify-tray/state'], '/notify-tray/state').summary.waiting
  for (const id of ['cua-app-access', 'cua-system-input']) {
    for (const selected of ['Allow for this session', 'Deny']) {
      const answer = { answers: [{ id, selected: [selected] }] }
      let calls = 0
      const result = await ask(computerRequest(id), async () => {
        calls++
        assert.deepEqual(waiting().map(w => w.kind), ['approval'])
        return answer
      })
      assert.equal(calls, 1)
      assert.equal(result, answer)
      assert.deepEqual(waiting(), [])
    }
    const cancelled = new Error('ASK_CANCELLED')
    await assert.rejects(ask(computerRequest(id), () => { throw cancelled }), err => err === cancelled)
    assert.deepEqual(waiting(), [])
    const deadline = new AbortController()
    let finish
    const pending = ask({ ...computerRequest(id), signal: deadline.signal }, () => new Promise(resolve => { finish = resolve }))
    assert.equal(waiting().length, 1)
    deadline.abort(new Error('ASK_TIMED_OUT'))
    assert.deepEqual(waiting(), [], 'even a stalled answerer cannot keep the approval on screen')
    finish()
    await pending
  }
  const child = computerRequest('cua-app-access')
  child.agent.session.header.origin = 'subagent'
  const ordinary = computerRequest('cua-app-access')
  delete ordinary.questions[0].intent
  for (const request of [child, ordinary, computerRequest('other'), { ...computerRequest('cua-system-input'), signal: AbortSignal.abort() }]) {
    assert.equal(await ask(request, () => waiting().length), 0)
  }
})

test('macOS delivers formatted shows and withdrawals by cursor to the listening windows', async t => {
  const { host, native, read, poll, approval } = notificationHost(t, 'darwin')
  const store = new Map()
  const first = await startWindow(read, { store, permission: 'default' })
  const second = await startWindow(read, { store })
  assert.equal(first.Notification.permission, 'default')
  first.document.dispatchEvent(new Event('click'))
  assert.equal(first.Notification.permission, 'granted')
  await first.tick()
  const query = first.requests.at(-1).searchParams
  assert.ok(query.get('window'))
  assert.equal(query.get('after'), '0')

  approval('A')
  const state = poll('after=0')
  assert.equal(state.events.length, 1)
  const [event] = state.events
  assert.equal(event.kind, 'show')
  assert.deepEqual(event.display, speak(event))
  assert.deepEqual(poll('after=' + state.seq).events, [])
  await first.tick()
  await second.tick()
  assert.equal(first.shown.length, 1)
  assert.equal(second.shown.length, 0, 'the second tab cannot show the same event')
  assert.equal(first.shown[0].title, event.display.title)
  assert.equal(first.shown[0].opts.body, event.display.body)
  assert.equal(first.shown[0].opts.silent, true)
  assert.deepEqual(first.opened, [])

  approval('A')
  await first.tick()
  assert.equal(first.shown.length, 2)
  assert.equal(first.shown[0].closed, true)
  assert.equal(first.shown[1].opts.tag, first.shown[0].opts.tag)
  const cursor = host.notices.seq
  approval('A', 'decided')
  const [withdraw] = poll('after=' + cursor).events
  assert.deepEqual(withdraw, { seq: cursor + 1, at: withdraw.at, kind: 'withdraw', key: 'A', sessionId: 'A' })
  await first.tick()
  assert.equal(first.shown[1].closed, true)
  assert.deepEqual(native, [], 'the host neither sends nor withdraws these notifications')

  approval('B')
  await first.tick()
  first.shown.at(-1).onclick()
  assert.deepEqual(first.opened, ['B'])
  assert.ok(first.requests.every(url => url.pathname === '/notify-tray/state'))
  host.boot = 'restarted'
  approval('C')
  await first.tick()
  assert.equal(first.shown.length, 3, 'a new boot adopts the cursor without replay')
  await first.tick()
  assert.equal(first.requests.at(-1).searchParams.get('after'), String(host.notices.seq))
})

test('macOS stays silent with no window or no permission and a newly opened window skips history', async t => {
  const { native, read, approval } = notificationHost(t, 'darwin')
  approval('before')
  approval('before', 'decided')
  await flush()
  assert.deepEqual(native, [])

  const denied = await startWindow(read, { permission: 'denied' })
  approval('during')
  await denied.tick()
  assert.deepEqual(denied.shown, [])
  const granted = await startWindow(read)
  await granted.tick()
  assert.deepEqual(granted.shown, [], 'a new window skips even an outstanding approval')
  approval('during', 'decided')
  await granted.tick()
  assert.deepEqual(native, [])
})

test('macOS filters muted, disabled and focused notices and closes window alerts when the module is disabled', async t => {
  const { host, settings, native, read, poll, approval } = notificationHost(t, 'darwin')
  const page = await startWindow(read)
  poll('window=main&foreground=1&view=A')
  approval('A')
  settings.channel = 'off'
  approval('B')
  settings.channel = 'system'
  settings.notifyApproval = false
  approval('C')
  settings.notifyApproval = true
  assert.deepEqual(poll('after=0').events, [])
  approval('D')
  const state = poll('after=0')
  assert.deepEqual(state.events.map(n => n.key), ['D'])
  await page.tick()
  assert.equal(page.shown.length, 1)
  settings.notify = false
  host.emitSettings(host.modules(), { ...host.modules(), notify: true })
  approval('E')
  assert.deepEqual(poll('after=' + state.seq).events.map(n => [n.kind, n.key]), [['withdraw', 'D']])
  await page.tick()
  assert.equal(page.shown[0].closed, true)
  assert.deepEqual(native, [])
})

for (const platform of ['win32', 'linux']) {
  test(platform + ' reports running, approval, success and failure without browser duplicates', async t => {
    const { ctx, host, settings, read, native, approval } = notificationHost(t, platform, 'desktop')
    setupTray(ctx, host)
    Object.assign(settings, { notifyCompleted: true, notifyFailed: true, errorHoldMinutes: 10 })
    const page = await startWindow(read)
    const session = { id: 'task' }
    const agent = { id: session.id, session }
    const state = () => read('/notify-tray/state')
    const done = kind => {
      host.tracker.sessionEvent(session, { type: 'turn/end', data: { reason: { kind } } })
      host.tracker.agentStatus(agent, 'idle')
    }
    assert.equal(state().tray.supported, platform === 'linux')
    assert.equal(host.view().state, 'idle')
    host.tracker.agentStatus(agent, 'running')
    assert.equal(state().summary.running, 1)
    assert.equal(host.view().state, 'running')
    approval(session.id)
    assert.equal(host.view().state, 'attention')
    approval(session.id, 'decided')
    assert.equal(host.view().state, 'running')
    done('completed')
    assert.equal(host.view().state, 'done')
    host.tracker.agentStatus(agent, 'running')
    done('error')
    assert.equal(host.view().state, 'error')
    await page.tick()
    assert.deepEqual(page.shown, [])
    assert.deepEqual(native, [['show', 'task'], ['withdraw', 'task'], ['show', 'task'], ['show', 'task']])
    assert.equal(state().summary.today.completed, 1)
    assert.equal(state().summary.today.failed, 1)
  })

  test(platform + ' uses only native delivery while an authorized window is open', async t => {
    const { native, read, poll, approval } = notificationHost(t, platform)
    const page = await startWindow(read)
    assert.equal(poll('after=0').windowNotifications, undefined)
    approval('A')
    approval('A', 'decided')
    await page.tick()
    assert.deepEqual(native, [['show', 'A'], ['withdraw', 'A']])
    assert.deepEqual(poll('after=0').events, [])
    assert.deepEqual(page.shown, [])
  })
}

test('a client without the host capability ignores events and never requests permission', async () => {
  const event = { kind: 'show', seq: 1, key: 'A', sessionId: 'A', display: { title: 'A', body: 'done' } }
  const page = await startWindow(() => ({ boot: 'boot', seq: 1, focus: [], events: [event] }), { permission: 'default' })
  page.document.dispatchEvent(new Event('click'))
  assert.equal(page.Notification.permission, 'default')
  page.Notification.permission = 'granted'
  await page.tick()
  assert.deepEqual(page.shown, [])
})

test('Windows click tickets are single-use and scoped to the right profile', () => {
  const root = mkdtempSync(join(tmpdir(), 'whale-clicks-'))
  const dir = join(root, 'profile')
  const ticket = id => issueWindowsClick(dir, id, 'dsh://open', root)
  const first = ticket('A'), latest = ticket('B')
  assert.deepEqual(readWindowsClicks(dir, { root }), [])
  renameSync(join(root, first + '.pending'), join(root, first + '.clicked'))
  assert.deepEqual(readWindowsClicks(dir + '-other', { root }), [])
  assert.deepEqual(readWindowsClicks(dir, { root }), ['A'])
  assert.deepEqual(readWindowsClicks(dir, { root }), [])
  assert.ok(readFileSync(join(root, latest + '.pending'), 'utf8').endsWith('"B"'))
})

// On Windows run the shipped C# handler, replacing only the final ShellExecute
// with a recorder so the test needs no protocol registration or desktop.
function activateToast(ticket) {
  const root = activationRoot()
  if (process.platform !== 'win32') {
    const path = join(root, ticket)
    return renameSync(path + '.pending', path + '.clicked')
  }
  const compiler = join(process.env.SystemRoot, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe')
  const source = fileURLToPath(new URL('../lib/ToastActivator.cs', import.meta.url))
  const recorder = join(root, 'Recorder.cs')
  const exe = join(root, 'activate-test.exe')
  writeFileSync(recorder, `internal static class Process {
    public static void Start(System.Diagnostics.ProcessStartInfo target) {
      System.Console.Write(target.FileName);
    }
  }`)
  execFileSync(compiler, ['/nologo', '/target:exe', '/out:' + exe, source, recorder])
  const click = () => execFileSync(exe, ['dsh-notify-tray://click/' + ticket], { encoding: 'utf8', windowsHide: true })
  assert.equal(click(), 'dsh://open')
  assert.equal(click(), '', 'activating the same toast twice must not launch DSH twice')
}

test('Windows waits for the foreground window and opens only the clicked notification once', async t => {
  const { ctx, host, read, approval, native } = notificationHost(t, 'win32')
  setupTray(ctx, host)
  const page = await startWindow(read)
  const state = read('/notify-tray/state')
  assert.equal(state.platform, 'win32')
  assert.equal(state.tray.supported, false)
  approval('clicked')
  approval('pending')
  await flush()
  assert.deepEqual(native, [['show', 'clicked'], ['show', 'pending']])
  const ticket = issueWindowsClick(host.dir, 'clicked', 'dsh://open')
  issueWindowsClick(host.dir, 'pending', 'dsh://open')
  page.document.hasFocus = () => true
  await page.tick()
  assert.deepEqual(page.opened, [], 'switching back to DSH is not a click')
  page.document.hasFocus = () => false
  activateToast(ticket)
  await page.tick()
  assert.deepEqual(page.opened, [], 'background windows leave clicks for the foreground window')
  page.document.hasFocus = () => true
  await page.tick()
  await page.tick()
  assert.deepEqual(page.opened, ['clicked'])
  assert.deepEqual(page.shown, [])
})

test('lite polls skip the money snapshot; the settings page gets `unchanged` for a rev it holds; answered questions are taken back', async () => {
  const { apply } = await import('../lib/index.js')
  const ctx = fakeCtx()
  apply(ctx, {
    notifyCompleted: vol(true), notifyFailed: vol(true), notifyApproval: vol(true), notifyChoice: vol(true), notifyInput: vol(true),
    channel: vol('off'), suppressWhenFocused: vol(false), sound: vol(false), tray: vol(false),
    spendSource: vol('auto'), currency: vol('CNY'), balancePollMinutes: vol(5), prices: vol({}), errorHoldMinutes: vol(10),
    priceSource: vol('auto'), planProvider: vol('none'), planAutoQuota: vol(false), quotaPollMinutes: vol(10),
  })
  const call = url => getJson(ctx.routes['/notify-tray/state'], url)
  const lite = await call('/notify-tray/state?lite=1&after=-1')
  const { windowNotifications, ...base } = lite
  assert.equal(windowNotifications, process.platform === 'darwin' ? true : undefined)
  assert.deepEqual(Object.keys(base).sort(), ['boot', 'events', 'focus', 'seq'])
  const full = await call('/notify-tray/state?after=-2')
  assert.ok(full.rev && full.usage && full.summary)
  const again = await call(`/notify-tray/state?after=-2&rev=${full.rev}`)
  assert.deepEqual([again.unchanged, again.usage], [true, undefined])

  const session = { id: 'Q1', header: { cwd: '/w/demo' } }
  ctx.emit('session/event', session, { type: 'tool/call', data: { callId: 'c1', name: 'ask_user_question', arguments: JSON.stringify({ questions: [{ question: '标题？' }] }) } })
  const changed = await call(`/notify-tray/state?after=-2&rev=${full.rev}`)
  assert.equal(changed.unchanged, undefined, 'a session now waits: new snapshot')
  ctx.emit('session/event', session, { type: 'tool/result', data: { message: { toolCallId: 'c1' } } })
  const { events } = await call(`/notify-tray/state?lite=1&after=${lite.seq}`)
  assert.deepEqual(events, [], 'native events never replay in browser clients')
})

test('a settings snapshot leaves queued tray clicks for the next notification poll', async () => {
  const ctx = fakeCtx()
  const host = createHost(ctx, {})
  host.notices = { seq: 0 }
  host.trayStatus = () => ({})
  setupRoutes(ctx, host)
  const read = query => getJson(ctx.routes['/notify-tray/state'], '/notify-tray/state?' + query)
  host.focusQueue.push('S1', 'S2')
  const settings = read('after=-2')
  assert.deepEqual(settings.focus, [])
  assert.equal(read('after=-2&rev=' + settings.rev).unchanged, true)
  assert.deepEqual(read('lite=1&after=-1').focus, ['S1', 'S2'])
  assert.deepEqual(read('lite=1&after=-1').focus, [])
})

test('Linux notification clicks reuse a polling DSH tab and open a new one when polling expires', async t => {
  let now = 10_000
  t.mock.method(Date, 'now', () => now)
  const { ctx, host, read, approval, clicks } = notificationHost(t, 'linux')
  setupTray(ctx, host)
  let opened = 0
  host.open = () => { opened += 1 }
  const state = read('/notify-tray/state')
  assert.equal(state.platform, 'linux')
  assert.equal(state.tray.supported, true)
  const click = async id => {
    approval(id)
    await flush()
    clicks.get(id)()
  }
  await click('S1')
  assert.equal(opened, 1, 'no tab has polled yet: open the web GUI')
  const page = await startWindow(read)
  assert.deepEqual(page.opened, ['S1'])
  now += 2000
  await click('S2')
  assert.equal(opened, 1, 'a tab just polled: it switches to the session by itself')
  await page.tick()
  await page.tick()
  assert.deepEqual(page.opened, ['S1', 'S2'])
  assert.deepEqual(page.shown, [])
  now += 6000
  await click('S3')
  assert.equal(opened, 2, 'three missed polls: open a new tab')
  const next = await startWindow(read)
  assert.deepEqual(next.opened, ['S3'])
  host.onAction('show-app')
  assert.equal(opened, 3, 'an explicit request to open DSH still works')
})

test('Linux Desktop activates the client even when a hidden window polls, without opening a web tab', async t => {
  const { ctx, host, read, approval, clicks } = notificationHost(t, 'linux', 'desktop')
  setupTray(ctx, host)
  const page = await startWindow(read)
  const calls = []
  host.webOrigin = () => assert.fail('desktop clicks must not open a browser')
  host.open = () => showApp(host, async (command, args, options) => {
    calls.push([command, ...args])
    assert.equal(options.env.ELECTRON_RUN_AS_NODE, undefined)
    return true
  })
  approval('A')
  await flush()
  clicks.get('A')()
  await page.tick()
  await page.tick()
  assert.deepEqual(page.opened, ['A'])
  host.onAction('show-app')
  assert.deepEqual(calls, [['xdg-open', 'dsh://open'], ['xdg-open', 'dsh://open']])
})

test('Linux Desktop falls back to the desktop executable when the URI handler is unavailable', async t => {
  for (const [key, value] of Object.entries({ ELECTRON_RUN_AS_NODE: '1', DSH_DESKTOP_NODE_EXECUTABLE: '/opt/DeepSeek Harness' })) {
    const previous = process.env[key]
    process.env[key] = value
    t.after(() => {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    })
  }
  const calls = []
  const opened = await showApp({ platform: 'linux', desktop: true }, async (command, args, options) => {
    assert.equal(options.env.ELECTRON_RUN_AS_NODE, undefined)
    calls.push([command, args, !!options.detached])
    return command !== 'xdg-open'
  })
  assert.equal(opened, true)
  assert.deepEqual(calls, [['xdg-open', ['dsh://open'], false], ['/opt/DeepSeek Harness', [], true]])
  assert.equal(process.env.ELECTRON_RUN_AS_NODE, '1')
})

test('on macOS a notification click still brings the desktop window forward', () => {
  const ctx = fakeCtx()
  const host = createHost(ctx, {}, { platform: 'darwin' })
  host.notices = { seq: 0, after: () => [] }
  setupRoutes(ctx, host)
  setupTray(ctx, host)
  let opened = 0
  host.open = () => { opened += 1 }
  getJson(ctx.routes['/notify-tray/state'], '/notify-tray/state?lite=1&after=-1')
  host.onAction('open:S1')
  assert.equal(opened, 1)
  for (const dispose of ctx.disposers) dispose?.()
})

test('legacy DSH checks sign-in and method before serving the settings catalog', () => {
  const ctx = fakeCtx()
  setupRoutes(ctx, { cfg: {}, tracker: {} })
  const route = ctx.routes['/notify-tray/catalog']
  assert.equal(request(route, route.path).statusCode, 200)
  assert.equal(request(route, route.path, 'POST').statusCode, 405)
  ctx.rejection = 403
  const denied = request(route, route.path)
  assert.equal(denied.statusCode, 403)
  assert.equal(denied.body, undefined)
})

test('newer DSH admits requests itself: routes require sign-in and answer only an admitted peer', () => {
  const ctx = fakeCtx()
  ctx.services.connection = {} // `requestRejection` is gone since DSH 0.2.2-rc.3
  setupRoutes(ctx, createHost(ctx, {}))
  for (const route of Object.values(ctx.routes)) assert.equal(route.auth, 'required')
  const route = ctx.routes['/notify-tray/catalog']
  const call = (method, peer) => request(route, route.path, method, peer)
  assert.equal(call('GET', { id: 'peer' }).statusCode, 200)
  assert.equal(call('POST', { id: 'peer' }).statusCode, 405)
  const refused = call('GET')
  assert.equal(refused.statusCode, 503)
  assert.equal(refused.body, undefined)
})

test('legacy channels use native delivery, respect focus and withdraw in order', async () => {
  for (const channel of ['auto', 'client', 'system', 'both', 'off']) {
    const ctx = fakeCtx()
    const host = createHost(ctx, { channel, notifyApproval: true, suppressWhenFocused: true }, { platform: 'linux' })
    const delivered = []
    setupNotifications(ctx, host, {
      send: async n => { delivered.push(['show', n.sessionId]); return true },
      withdraw: async key => { delivered.push(['withdraw', key]); return true },
    })
    const session = { id: 'one' }
    host.reportView('window', session.id)
    const ask = () => host.tracker.sessionEvent(session, { type: 'approval/asked', data: { id: 'approve' } })
    ask()
    host.reportView('window', undefined)
    ask()
    host.tracker.sessionEvent(session, { type: 'approval/decided', data: { id: 'approve' } })
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(delivered, channel === 'off' ? [] : [['show','one'], ['withdraw','one']], channel)
    for (const dispose of ctx.disposers || []) dispose?.()
  }
})

test('the notify module off sends nothing new and takes back what is still shown', async () => {
  const ctx = fakeCtx()
  const settings = { channel: 'system', notifyApproval: true, suppressWhenFocused: false, notify: true }
  const host = createHost(ctx, settings, { platform: 'win32' })
  const delivered = []
  setupNotifications(ctx, host, {
    send: async n => { delivered.push(['show', n.sessionId]); return true },
    withdraw: async key => { delivered.push(['withdraw', key]); return true },
  })
  const settle = () => new Promise(resolve => setImmediate(resolve))
  host.tracker.sessionEvent({ id: 'one' }, { type: 'approval/asked', data: { id: 'a' } })
  await settle()
  assert.deepEqual(delivered, [['show', 'one']])

  settings.notify = false
  host.emitSettings(host.modules(), { ...host.modules(), notify: true })
  await settle()
  assert.deepEqual(delivered, [['show', 'one'], ['withdraw', 'one']])
  host.tracker.sessionEvent({ id: 'two' }, { type: 'approval/asked', data: { id: 'b' } })
  await settle()
  assert.equal(delivered.length, 2, 'nothing new while off')

  settings.notify = true
  host.tracker.sessionEvent({ id: 'three' }, { type: 'approval/asked', data: { id: 'c' } })
  await settle()
  assert.deepEqual(delivered.at(-1), ['show', 'three'])
  for (const dispose of ctx.disposers || []) dispose?.()
})

test('the spend module off files no usage and sends no money to the settings page', async () => {
  const { apply } = await import('../lib/index.js')
  const ctx = fakeCtx()
  apply(ctx, {
    notify: vol(true), spend: vol(false), tray: vol(false), channel: vol('system'),
    spendSource: vol('auto'), currency: vol('CNY'), balancePollMinutes: vol(5), prices: vol({}), errorHoldMinutes: vol(10),
    priceSource: vol('auto'), planProvider: vol('kimi'), planId: vol('cn-pro'), planAutoQuota: vol(false), quotaPollMinutes: vol(10),
  })
  const session = { id: 'M1', header: { cwd: '/w/demo' } }
  ctx.emit('session/event', session, { type: 'request/header', data: { header: { config: { provider: 'anthropic', model: 'claude-fable-5-1' } }, reason: 'initial' } })
  ctx.emit('session/event', session, { type: 'assistant/message', data: { turn: 1, step: 0, usage: { inputTokens: 1000, outputTokens: 0 } } })
  ctx.emit('session/event', session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  const state = getJson(ctx.routes['/notify-tray/state'], '/notify-tray/state?after=-2')
  assert.deepEqual(state.modules, { notify: true, tray: false, spend: false })
  assert.deepEqual([state.usage, state.spend, state.pricing, state.plan], [null, null, null, null])
  assert.equal(state.summary.today.completed, 1, 'tasks are still tracked')
  for (const dispose of ctx.disposers || []) dispose?.()
})

test('the idle tray follows live edits, expires a changed error hold and stops updating when disabled', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: new Date(2026, 11, 29, 12).getTime() })
  const ctx = fakeCtx()
  const config = { tray: true, planProvider: 'custom', planName: vol('Plan A'), errorHoldMinutes: 10 }
  const host = createHost(ctx, config, { platform: 'darwin' })
  const views = []
  let stops = 0
  const start = async () => ({ update: view => views.push(view), stop: () => { stops++ } })
  watchSettings(ctx, host, config)
  setupTray(ctx, host, { start })
  t.after(() => { for (const dispose of ctx.disposers) dispose?.() })
  await host.syncTray()
  assert.match(views.at(-1).tooltip, /Plan A/)
  config.planName = vol('Plan B')
  const tick = ms => t.mock.timers.tick(ms)
  tick(2000)
  tick(300)
  assert.match(views.at(-1).tooltip, /Plan B/)
  const end = kind => host.tracker.sessionEvent({ id: 'test' }, { type: 'turn/end', data: { reason: { kind } } })
  end('error')
  tick(300)
  assert.equal(views.at(-1).state, 'error')
  config.errorHoldMinutes = 1
  tick(2000)
  tick(300)
  tick(58_000)
  tick(300)
  assert.equal(views.at(-1).state, 'idle', 'the new deadline replaces the old ten-minute timer')
  end('completed')
  tick(300)
  assert.equal(views.at(-1).state, 'done')
  config.tray = false
  tick(2000)
  assert.equal(stops, 1)
  const count = views.length
  tick(10_000)
  assert.equal(views.length, count)
  config.tray = true
  tick(2000)
  await host.syncTray()
  assert.equal(views.at(-1).state, 'idle')
})

test('a helper that exhausts its restarts exposes Retry and can be brought back', async t => {
  const ctx = fakeCtx()
  const host = createHost(ctx, { tray: true, spend: false }, { platform: 'darwin' })
  let fail
  let starts = 0
  setupTray(ctx, host, { start: async ({ onFailure }) => {
    fail = onFailure
    starts++
    return { update() {}, stop() {} }
  } })
  t.after(() => { for (const dispose of ctx.disposers) dispose?.() })
  await host.syncTray()
  fail(new Error('helper quit'))
  assert.equal(host.trayStatus().shown, false)
  assert.equal(host.trayStatus().failed, true)
  await host.showTrayAgain()
  assert.equal(starts, 2)
  assert.equal(host.trayStatus().shown, true)
  assert.equal(host.trayStatus().failed, false)
})
