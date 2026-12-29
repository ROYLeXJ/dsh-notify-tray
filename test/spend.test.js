import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setupSpend } from '../lib/host/spend.js'
import { Ledger } from '../lib/ledger.js'

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'notify-tray-spend-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

const now = () => new Date(2026, 10, 28, 12).getTime()
const wallet = balance => [{ currency: 'CNY', balance }]
const nextTurn = () => new Promise(resolve => setImmediate(resolve))
/** The module switches a hand-built host needs; `state.spend` flips the spend module. */
function modulesFor(state = { spend: true }) {
  const listeners = new Set()
  return {
    state,
    modules: () => ({ notify: true, tray: false, spend: state.spend }),
    onSettings: fn => { listeners.add(fn); return () => listeners.delete(fn) },
    flip(spend) { const before = { notify: true, tray: false, spend: state.spend }; state.spend = spend; for (const fn of listeners) fn({ ...before, spend }, before) },
  }
}

test('startup usage and balance readings apply on top of the saved ledger', async t => {
  const file = join(await tempDir(t), 'ledger.json')
  const sample = inputTokens => ({ type: 'assistant/message', data: { turn: 1, step: 0, usage: { inputTokens } } })
  const before = new Ledger({ file, now })
  before.sessionEvent({ id: 'first' }, sample(100))
  before.balance(wallet(100))
  await before.save()

  const after = new Ledger({ file, now })
  const loading = after.load()
  after.sessionEvent({ id: 'next' }, sample(7))
  after.balance(wallet(92))
  await loading
  const summary = after.summary({}, 'CNY')
  assert.equal(summary.tokens.total, 107)
  assert.equal(summary.balanceSpend, 8)
})

test('a failed ledger write is retried without new events and overlapping saves keep the latest reading', async t => {
  const dir = await tempDir(t)
  const parent = join(dir, 'storage')
  const file = join(parent, 'ledger.json')
  await writeFile(parent, 'temporarily blocking the storage directory')
  const ledger = new Ledger({ file, now })
  ledger.balance(wallet(100))
  await assert.rejects(ledger.save())
  await rm(parent)
  await mkdir(parent)
  await ledger.save()
  const savedDay = async () => Object.values(JSON.parse(await readFile(file, 'utf8')).days)[0]
  assert.equal((await savedDay()).balanceLast.CNY, 100)

  ledger.balance(wallet(95))
  const firstSave = ledger.save()
  await Promise.resolve() // The first snapshot is now writing.
  ledger.balance(wallet(90))
  await Promise.all([firstSave, ledger.save()])
  const day = await savedDay()
  assert.equal(day.balanceLast.CNY, 90)
  assert.equal(day.balanceSpend.CNY, 10)
})

test('quota refreshes share matching requests and discard a late reading after a settings change', async t => {
  const requests = []
  t.mock.method(globalThis, 'fetch', url => new Promise(resolve => requests.push({ url, resolve })))
  const cfg = { planAutoQuota: true, planApiKeyEnv: 'FIRST' }
  const host = {
    ...modulesFor(),
    cfg, debug() {}, refresh() {},
    quotaSpec: () => ({ kind: 'generic', url: 'https://quota.example/' + cfg.planApiKeyEnv }),
    quotaSignature: () => cfg.planApiKeyEnv,
  }
  const ctx = { effect() {}, inject() {}, get: () => ({ resolve: () => ({ value: 'test-key' }) }) }
  setupSpend(ctx, host)
  const first = host.pollQuota()
  await nextTurn() // The first request has left before the provider changes.
  cfg.planApiKeyEnv = 'SECOND'
  const second = host.pollQuota(true)
  const duplicate = host.pollQuota()
  await nextTurn()
  assert.deepEqual(requests.map(r => r.url), ['https://quota.example/FIRST', 'https://quota.example/SECOND'])
  requests[1].resolve(new Response('{"remaining":42}'))
  const reading = await second
  assert.equal(reading.signature, 'SECOND')
  assert.deepEqual(reading.data, { remaining: 42, lines: [] })
  assert.equal(await duplicate, reading)
  requests[0].resolve(new Response('{"remaining":17}'))
  assert.equal(await first, undefined)
  assert.equal(host.quota, reading)
})

test('balance polling serializes periodic and idle refreshes and ignores responses after unload', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const requests = []
  const ledger = new Ledger({ now })
  const host = { ...modulesFor(), cfg: { balancePollMinutes: 1 }, ledger, account: {}, logger: {} }
  let status
  let dispose
  const ctx = {
    deepseekAccount: { getBalance: () => new Promise(resolve => requests.push(resolve)) },
    inject: (_, fn) => fn(ctx),
    effect: (fn, label) => { if (label === 'notify-tray: balance poll') dispose = fn() },
    on: (_, fn) => { status = fn },
  }
  setupSpend(ctx, host)
  status({ status: 'idle' })
  status({ status: 'idle' })
  t.mock.timers.tick(5000)
  t.mock.timers.tick(55_000)
  assert.equal(requests.length, 1)
  requests[0]({ status: 'ready', value: wallet(100) })
  await nextTurn()
  assert.equal(requests.length, 2)
  requests[1]({ status: 'ready', value: wallet(90) })
  await nextTurn()
  assert.equal(ledger.summary({}, 'CNY').balanceSpend, 10)
  t.mock.timers.tick(60_000)
  assert.equal(requests.length, 3)
  status({ status: 'idle' })
  dispose()
  requests[2]({ status: 'ready', value: wallet(80) })
  await nextTurn()
  t.mock.timers.tick(60_000)
  assert.equal(requests.length, 3)
  assert.equal(ledger.summary({}, 'CNY').balance, 90)
})

test('the spend module off polls no balance or quota; switched back on it reads both at once', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const fetched = []
  t.mock.method(globalThis, 'fetch', async url => { fetched.push(url); return new Response('{"remaining":5}') })
  const requests = []
  const ledger = new Ledger({ now })
  const switches = modulesFor({ spend: false })
  const cfg = { balancePollMinutes: 1, quotaPollMinutes: 10, planAutoQuota: true, planApiKeyEnv: 'KEY' }
  const host = {
    ...switches, cfg, ledger, account: {}, logger: {}, debug() {}, refresh() {},
    quota: { ok: true, signature: 'KEY' },
    quotaSpec: () => ({ kind: 'generic', url: 'https://quota.example/' }),
    quotaSignature: () => cfg.planApiKeyEnv,
  }
  let status
  const ctx = {
    deepseekAccount: { getBalance: () => new Promise(resolve => requests.push(resolve)) },
    inject: (_, fn) => fn(ctx),
    effect: (fn, label) => { if (label === 'notify-tray: balance poll' || label === 'notify-tray: quota poll') fn() },
    get: () => ({ resolve: () => ({ value: 'test-key' }) }),
    on: (_, fn) => { status = fn },
  }
  setupSpend(ctx, host)
  status({ status: 'idle' })
  t.mock.timers.tick(5000)
  t.mock.timers.tick(60_000)
  await nextTurn()
  assert.equal(requests.length, 0, 'no balance request while off')
  assert.deepEqual(fetched, [], 'no quota request while off')
  assert.equal(host.quota, undefined, 'a reading from before is forgotten')
  assert.equal(await host.pollQuota(true), undefined, 'not even a manual refresh')

  switches.flip(true)
  assert.equal(requests.length, 1, 'balance read as soon as the module is back')
  await nextTurn()
  assert.deepEqual(fetched, ['https://quota.example/'], 'quota read as soon as the module is back')
})

test('disabling spend cancels catalog retries and rejects results from a previous run', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const loads = []
  let npm = 0
  const host = { ...modulesFor(), cfg: {}, debug() {}, refresh() {} }
  const ctx = {
    inject() {},
    effect(fn, label) { if (label === 'notify-tray: price catalog') t.after(fn()) },
  }
  setupSpend(ctx, host, {
    loadCatalog: () => new Promise(resolve => loads.push(resolve)),
    globalDir: async () => { npm++ },
  })
  loads[0]()
  await nextTurn()
  assert.equal(npm, 1)
  host.flip(false)
  t.mock.timers.tick(11 * 60_000)
  assert.equal(loads.length, 1)
  host.flip(true)
  host.flip(false)
  host.flip(true)
  loads[1]({ file: 'stale' })
  await nextTurn()
  assert.equal(host.pi, undefined)
  loads[2]({ file: 'current' })
  await nextTurn()
  assert.equal(host.pi.file, 'current')
  host.flip(false)
  host.flip(true)
  assert.equal(loads.length, 3, 'a loaded catalog can be reused')
})

test('disabling spend during credential lookup or a request blocks fallback and late readings', async t => {
  const requests = []
  t.mock.method(globalThis, 'fetch', () => new Promise(resolve => requests.push(resolve)))
  const cfg = { planAutoQuota: true, planApiKeyEnv: 'DSH_TRAY_TEST_FALLBACK' }
  process.env[cfg.planApiKeyEnv] = 'env-key'
  t.after(() => { delete process.env[cfg.planApiKeyEnv] })
  const host = {
    ...modulesFor(), cfg, refresh() {}, debug() {},
    quotaSpec: () => ({ kind: 'generic', url: 'https://quota.example/' }),
    quotaSignature: () => cfg.planApiKeyEnv,
  }
  setupSpend({ effect() {}, inject() {}, get: () => ({ resolve: async () => ({ value: 'saved-key' }) }) }, host)
  const early = host.pollQuota()
  host.flip(false)
  await nextTurn()
  assert.equal(requests.length, 0, 'no request if the saved key arrives after deactivation')
  assert.equal(await early, undefined)
  host.flip(true)
  const late = host.pollQuota()
  await nextTurn()
  host.flip(false)
  requests[0](new Response('{}', { status: 401 }))
  await nextTurn()
  assert.equal(requests.length, 1, 'no second attempt using the environment')
  assert.equal(await late, undefined)
  assert.equal(host.quota, undefined)
})

test('manual quota survives auto-refresh being off and a changed interval takes effect right away', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const cfg = { planAutoQuota: false, quotaPollMinutes: 10, planApiKeyEnv: 'TEST' }
  let calls = 0
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ remaining: ++calls })))
  const host = {
    ...modulesFor(), cfg, refresh() {}, debug() {},
    quotaSpec: () => ({ kind: 'generic', url: 'https://quota.example/' }),
    quotaSignature: () => cfg.planApiKeyEnv,
  }
  setupSpend({
    effect(fn, label) { if (label === 'notify-tray: quota poll') t.after(fn()) },
    inject() {},
    get: () => ({ resolve: () => ({ value: 'test-key' }) }),
  }, host)
  cfg.planApiKeyEnv = 'NEW'
  const request = host.pollQuota(true)
  host.flip(true) // Settings watcher observes the save just after a manual refresh.
  const manual = await request
  t.mock.timers.tick(11 * 60_000)
  assert.equal(calls, 1)
  assert.equal(manual.ok, true)
  assert.equal(host.quota, manual)
  cfg.planAutoQuota = true
  cfg.quotaPollMinutes = 1
  host.flip(true)
  await nextTurn()
  assert.equal(calls, 2)
  t.mock.timers.tick(60_000)
  await nextTurn()
  assert.equal(calls, 3)
  cfg.planAutoQuota = false
  host.flip(true)
  t.mock.timers.tick(60_000)
  assert.equal(calls, 3)
  assert.equal(host.quota.data.remaining, 3)
})
