// End-to-end over a fake cordis context: host apply() → route → client.js poll → Notification.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, renameSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'dsh-notify-tray-'))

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
function request(route, url, method = 'GET') {
  const res = { headers: {}, setHeader(name, value) { this.headers[name] = value }, end(body) { this.body = body } }
  route.handler({ method, url }, res)
  return res
}
const getJson = (route, url) => JSON.parse(request(route, url).body)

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

  // Load the hand-written client module in a sandbox with browser stubs.
  const shown = []
  const opened = []
  let factory
  let timer
  const store = new Map()
  const sandbox = {
    window: { __ModuleLoader__: { load: ({ factory: f }) => { factory = f } }, focus() {} },
    localStorage: { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) },
    document: { hasFocus: () => false },
    Notification: class { constructor(title, opts) { this.title = title; this.opts = opts; shown.push(this) } close() {} static permission = 'granted' },
    fetch: async (url) => { const { body } = await call(`/${url}`); return { ok: true, json: async () => body } },
    setTimeout: fn => { timer = fn; return 1 }, clearTimeout() {}, console,
  }
  const flush = () => new Promise(r => setTimeout(r, 10))
  const tick = async () => { const fn = timer; timer = undefined; fn(); await flush() }
  sandbox.window.window = sandbox.window
  const file = join(fileURLToPath(new URL('..', import.meta.url)), 'lib', 'client.js')
  vm.runInNewContext(readFileSync(file, 'utf8'), sandbox)
  const client = factory(() => { throw new Error('no require expected') })
  assert.equal(client.inject.join(','), 'uiWorkspace,sessions,slots,locale,configForms')
  const cctx = {
    uiWorkspace: { openSession: id => opened.push(id) },
    sessions: { list: { getSnapshot: () => ({ byId: {} }) } },
    effect() {},
  }

  const first = await call('/notify-tray/state?after=-1')
  assert.deepEqual({ enabled: first.body.tray.enabled, hidden: first.body.tray.hidden, shown: first.body.tray.shown }, { enabled: false, hidden: false, shown: false })

  client.apply(cctx)
  await flush() // first poll: learns the cursor only
  assert.equal(shown.length, 0)

  const session = { id: 'S1', header: { cwd: '/w/demo' } }
  ctx.emit('session/event', session, { type: 'session/title', data: { title: '写周报' } })
  ctx.emit('session/event', session, { type: 'tool/call', data: { callId: 'c1', name: 'ask_user_question', arguments: JSON.stringify({ questions: [{ question: '发给谁？', options: [{ label: '老板' }] }] }) } })
  ctx.emit('session/event', session, { type: 'tool/call', data: { callId: 'c2', name: 'ask_user_question', arguments: JSON.stringify({ questions: [{ question: '标题？' }] }) } })
  ctx.emit('session/event', session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  ctx.emit('session/event', session, { type: 'turn/end', data: { turn: 2, reason: { kind: 'error', error: { message: '网络错误' } } } })

  await tick()
  assert.equal(shown.length, 0, 'only the host may show notifications')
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
})

test('Windows foreground polls deliver only explicit clicks from the correct profile, once', async () => {
  const { issueWindowsClick, readWindowsClicks } = await import('../lib/windows-toast.js')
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
  assert.deepEqual(Object.keys(lite).sort(), ['boot', 'events', 'focus', 'seq'])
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
  const { createHost } = await import('../lib/host/context.js')
  const { setupRoutes } = await import('../lib/host/routes.js')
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

test('settings mascot serves the upper-body peeking sprite through the guarded host route', async () => {
  const { setupRoutes } = await import('../lib/host/routes.js')
  const ctx = fakeCtx()
  setupRoutes(ctx, { cfg: {}, tracker: {} })
  const mascot = method => request(ctx.routes['/notify-tray/mascot'], '/notify-tray/mascot', method)
  const image = mascot('GET')
  assert.equal(image.statusCode, 200)
  assert.equal(image.headers['content-type'], 'image/png')
  assert.deepEqual(image.body, readFileSync(new URL('../assets/mascot-peeking.png', import.meta.url)))
  assert.equal(mascot('POST').statusCode, 405)
  ctx.rejection = 403
  const denied = mascot('GET')
  assert.equal(denied.statusCode, 403)
  assert.equal(denied.body, undefined)
})

test('legacy channels use native delivery, respect focus and withdraw in order', async () => {
  const { setupNotifications } = await import('../lib/host/notify.js')
  const { createHost } = await import('../lib/host/context.js')
  for (const channel of ['auto', 'client', 'system', 'both', 'off']) {
    const ctx = fakeCtx()
    const host = createHost(ctx, { channel, notifyApproval: true, suppressWhenFocused: true })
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
  const { setupNotifications } = await import('../lib/host/notify.js')
  const { createHost } = await import('../lib/host/context.js')
  const ctx = fakeCtx()
  const settings = { channel: 'system', notifyApproval: true, suppressWhenFocused: false, notify: true }
  const host = createHost(ctx, settings)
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
  host.emitModules(host.modules(), { ...host.modules(), notify: true })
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
