// End-to-end over a fake cordis context: host apply() → route → client.js poll → Notification.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'dsh-notify-tray-'))

function fakeCtx() {
  const handlers = {}
  const services = {}
  const ctx = {
    handlers,
    services,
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

test('host route feeds client notifications and click opens the session', async () => {
  const { apply } = await import('../lib/index.js')
  const ctx = fakeCtx()
  const routes = {}
  ctx.services.webServer = { register: r => { routes[r.path] = r; return () => {} } }
  ctx.services.connection = { requestRejection: () => undefined }
  apply(ctx, {
    notifyCompleted: vol(true), notifyFailed: vol(true), notifyApproval: vol(true), notifyChoice: vol(true), notifyInput: vol(false),
    channel: vol('auto'), suppressWhenFocused: vol(true), sound: vol(false), tray: vol(false),
    showSpendInTitle: vol(true), spendSource: vol('auto'), currency: vol('CNY'), balancePollMinutes: vol(5), prices: vol({}), errorHoldMinutes: vol(10),
    priceSource: vol('auto'), customPriceCurrency: vol('CNY'), exchangeRate: vol(7), planProvider: vol('kimi'), planId: vol('cn-pro'), planPeriod: vol('month'), planCurrency: vol('CNY'), planRemaining: vol('68%'), planAutoQuota: vol(false), quotaPollMinutes: vol(10),
  })
  const route = routes['/notify-tray/state']
  assert.ok(route)
  assert.ok(routes['/notify-tray/catalog'])
  assert.ok(routes['/notify-tray/refresh'])
  assert.ok(routes['/notify-tray/tray'], 'the settings page can bring a hidden tray icon back')

  const call = (url) => new Promise(resolve => {
    const res = { headers: {}, setHeader(k, v) { this.headers[k] = v }, end(body) { resolve({ status: this.statusCode, body: JSON.parse(body) }) } }
    route.handler({ method: 'GET', url }, res)
  })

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
  // Wording comes from lib/voice.js (the whale speaks); every line names the session.
  assert.deepEqual(shown.map(n => n.title.startsWith('🐳 ')), [true, true, true], 'input disabled by config')
  assert.ok(shown.every(n => n.opts.body.includes('『写周报』')))
  assert.equal(shown.length, 3)
  assert.ok(shown[2].opts.body.includes('网络错误'))
  assert.ok(shown.every(n => n.opts.tag === 'dsh-notify-tray:S1'), 'one notification per session: same tag replaces')

  // No duplicates on the next poll; a click opens the session.
  await tick()
  assert.equal(shown.length, 3)
  shown[0].onclick()
  assert.deepEqual(opened, ['S1'])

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
  const catalog = await new Promise(resolve => {
    const res = { headers: {}, setHeader(k, v) { this.headers[k] = v }, end(body) { resolve(JSON.parse(body)) } }
    routes['/notify-tray/catalog'].handler({ method: 'GET', url: '/notify-tray/catalog' }, res)
  })
  assert.ok(catalog.providers.some(p => p.id === 'kimi' && p.plans.some(x => x.id === 'cn-pro')))
})

test('windows: a window that comes forward after a toast opens the toast\'s session, once', async () => {
  const { apply } = await import('../lib/index.js')
  const real = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { ...real, value: 'win32' })
  try {
    const ctx = fakeCtx()
    const routes = {}
    ctx.services.webServer = { register: r => { routes[r.path] = r; return () => {} } }
    ctx.services.connection = { requestRejection: () => undefined }
    apply(ctx, {
      notifyCompleted: vol(true), notifyFailed: vol(true), notifyApproval: vol(true), notifyChoice: vol(true), notifyInput: vol(true),
      channel: vol('system'), suppressWhenFocused: vol(true), sound: vol(false), tray: vol(false),
      spendSource: vol('auto'), currency: vol('CNY'), balancePollMinutes: vol(5), prices: vol({}), errorHoldMinutes: vol(10),
      priceSource: vol('auto'), planProvider: vol('none'), planAutoQuota: vol(false), quotaPollMinutes: vol(10),
    })
    assert.ok(routes['/notify-tray/raise'], 'in-window clicks can ask the host to raise the window')
    const call = url => new Promise(resolve => {
      const res = { headers: {}, setHeader(k, v) { this.headers[k] = v }, end(body) { resolve(JSON.parse(body)) } }
      routes['/notify-tray/state'].handler({ method: 'GET', url }, res)
    })
    const session = { id: 'W1', header: { cwd: '/w/demo' } }
    ctx.emit('session/event', session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    assert.deepEqual((await call('/notify-tray/state?after=-1')).focus, [], 'a poll that did not just gain focus claims nothing')
    assert.deepEqual((await call('/notify-tray/state?after=-1&claim=1')).focus, ['W1'])
    assert.deepEqual((await call('/notify-tray/state?after=-1&claim=1')).focus, [], 'claimed once')
  } finally {
    Object.defineProperty(process, 'platform', real)
  }
})

test('lite polls skip the money snapshot; the settings page gets `unchanged` for a rev it holds; answered questions are taken back', async () => {
  const { apply } = await import('../lib/index.js')
  const ctx = fakeCtx()
  const routes = {}
  ctx.services.webServer = { register: r => { routes[r.path] = r; return () => {} } }
  ctx.services.connection = { requestRejection: () => undefined }
  apply(ctx, {
    notifyCompleted: vol(true), notifyFailed: vol(true), notifyApproval: vol(true), notifyChoice: vol(true), notifyInput: vol(true),
    channel: vol('client'), suppressWhenFocused: vol(false), sound: vol(false), tray: vol(false),
    spendSource: vol('auto'), currency: vol('CNY'), balancePollMinutes: vol(5), prices: vol({}), errorHoldMinutes: vol(10),
    priceSource: vol('auto'), planProvider: vol('none'), planAutoQuota: vol(false), quotaPollMinutes: vol(10),
  })
  const call = url => new Promise(resolve => {
    const res = { headers: {}, setHeader(k, v) { this.headers[k] = v }, end(body) { resolve(JSON.parse(body)) } }
    routes['/notify-tray/state'].handler({ method: 'GET', url }, res)
  })
  const lite = await call('/notify-tray/state?lite=1&after=-1')
  assert.deepEqual(Object.keys(lite).sort(), ['boot', 'events', 'focus', 'seq', 'suppressWhenFocused', 'titles'])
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
  assert.deepEqual(events.map(e => [e.kind, e.type, e.key]), [['show', 'input', 'Q1'], ['withdraw', undefined, 'Q1']])
  assert.ok(events[0].display.title.startsWith('🐳 '))
})

test.after(() => {
  // Host effects keep timers alive (ledger flush); dispose like cordis would.
  setTimeout(() => process.exit(0), 50).unref()
})

test('a settings snapshot leaves queued tray clicks for the next notification poll', async () => {
  const { createHost } = await import('../lib/host/context.js')
  const { setupRoutes } = await import('../lib/host/routes.js')
  const ctx = fakeCtx()
  const routes = {}
  ctx.services.webServer = { register: route => { routes[route.path] = route } }
  ctx.services.connection = { requestRejection: () => undefined }
  const host = createHost(ctx, {})
  host.notices = { seq: 0 }
  host.trayStatus = () => ({})
  setupRoutes(ctx, host)
  const read = query => {
    const res = { setHeader() {}, end(body) { this.body = JSON.parse(body) } }
    routes['/notify-tray/state'].handler({ method: 'GET', url: '/notify-tray/state?' + query }, res)
    return res.body
  }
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
  const routes = {}
  let rejection
  ctx.services.webServer = { register: route => { routes[route.path] = route; return () => {} } }
  ctx.services.connection = { requestRejection: () => rejection }
  setupRoutes(ctx, { cfg: {}, tracker: {} })
  const request = method => {
    const response = { headers: {}, setHeader(name, value) { this.headers[name] = value }, end(body) { this.body = body } }
    routes['/notify-tray/mascot'].handler({ method, url: '/notify-tray/mascot' }, response)
    return response
  }
  const image = request('GET')
  assert.equal(image.statusCode, 200)
  assert.equal(image.headers['content-type'], 'image/png')
  assert.deepEqual(image.body, readFileSync(new URL('../assets/mascot-peeking.png', import.meta.url)))
  assert.equal(request('POST').statusCode, 405)
  rejection = 403
  const denied = request('GET')
  assert.equal(denied.statusCode, 403)
  assert.equal(denied.body, undefined)
})
