import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import vm from 'node:vm'

// Mirrors the DSH model's public contract, including clearing all staged edits
// after a successful asynchronous save (the race the autosaver must handle).
class SettingsModel {
  constructor(scope, specs) {
    this.scope = scope
    this.specs = new Map(specs.map(s => [s.field, s]))
    this.staged = new Map()
    this.listeners = new Set()
    this.saving = false
    this.failed = false
  }
  bind(project) {
    return { getSnapshot: project, subscribe: fn => { this.listeners.add(fn); return () => this.listeners.delete(fn) } }
  }
  publish() { for (const fn of this.listeners) fn() }
  shell() {
    return { available: this.scope.ready !== false, writable: this.scope.writable !== false, dirty: this.staged.size > 0, invalid: [...this.staged].some(([key, value]) => value !== null && this.specs.get(key).parse(value) === undefined), saving: this.saving, failed: this.failed }
  }
  field(key) {
    const text = this.staged.has(key) ? this.staged.get(key) ?? this.specs.get(key).format(this.scope.base[key]) : this.specs.get(key).format(this.scope.value[key])
    return { text, invalid: this.specs.get(key).parse(text) === undefined, overridden: this.staged.has(key) }
  }
  actions() {
    return {
      edit: (key, value) => { this.staged.set(key, value); this.failed = false; this.publish() },
      resetField: key => { this.staged.set(key, null); this.failed = false; this.publish() },
    }
  }
  async save() {
    const staged = new Map(this.staged)
    this.saving = true
    this.failed = false
    this.publish()
    try {
      const result = await this.scope.mutate(staged)
      this.failed = !result
      if (result) {
        for (const [key, value] of staged) this.scope.value[key] = value === null ? this.scope.base[key] : this.specs.get(key).parse(value)?.value
        this.staged.clear()
      }
    } catch { this.failed = true }
    finally { this.saving = false; this.publish() }
  }
  dispose() { this.listeners.clear() }
}

function controllers() {
  let factory
  const timers = new Map()
  let seq = 0
  const numberField = field => ({ field, format: n => typeof n === 'number' ? String(n) : '', parse: text => text === '' ? { kind: 'clear' } : Number.isFinite(Number(text)) ? { kind: 'set', value: Number(text) } : undefined })
  const sandbox = {
    window: { __ModuleLoader__: { load: module => { factory = module.factory } } },
    console, fetch: () => new Promise(() => {}),
    setTimeout: (fn, ms) => { const id = ++seq; timers.set(id, { fn, ms }); return id },
    clearTimeout: id => timers.delete(id),
  }
  vm.runInNewContext(readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8'), sandbox)
  const client = factory(name => name === 'react' ? { createElement() {} } : { SettingsFormModel: SettingsModel, settingsNumberField: numberField })
  const scope = { value: {}, base: {} }
  client.apply({
    effect() {}, inject() {}, uiWorkspace: {}, sessions: {},
    slots: {}, locale: { bind: () => () => '', register() {} }, configForms: { get: () => scope },
  })
  return { Settings: client.__SettingsController, Updates: client.__UpdateController, timers }
}

const microtasks = async () => { for (let i = 0; i < 8; i++) await Promise.resolve() }
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r }); return { promise, resolve } }

test('clearing quota credentials and endpoint overrides deployment values in the saved settings', async () => {
  const { Settings } = controllers()
  const base = { planApiKeyEnv: 'PREVIOUS_KEY', planQuotaUrl: 'https://previous.example/quota' }
  const scope = { base, value: { ...base }, mutate: () => true }
  const card = new Settings(scope)
  card.change('planApiKeyEnv', '')
  card.change('planQuotaUrl', '')
  assert.equal(await card.flush(), true)
  for (const field of Object.keys(base)) assert.equal(scope.value[field], '')
  card.dispose()
})

test('autosave batches rapid changes, waits for host confirmation and dismisses only its own toast', async () => {
  const { Settings, timers } = controllers()
  const gate = deferred()
  const writes = []
  const scope = { value: {}, base: {}, mutate: patch => { writes.push(patch); return gate.promise } }
  const card = new Settings(scope)
  const face = card.inject()
  face.edit('sound', 'on')
  face.edit('sound', 'off')
  face.edit('titleStyle', 'count')
  assert.equal(timers.size, 1, 'rapid changes share one debounce timer')
  assert.equal([...timers.values()][0].ms, 500)
  assert.equal(writes.length, 0)
  const done = card.flush()
  assert.equal(writes.length, 1)
  assert.equal(writes[0].get('sound'), 'off')
  assert.equal(writes[0].get('titleStyle'), 'count')
  assert.equal(card.store.getSnapshot().notice, null, 'no success until the host confirms')
  gate.resolve(true)
  await done
  const notice = card.store.getSnapshot().notice
  assert.equal(notice.kind, 'saved')
  face.dismissNotice(notice.id - 1)
  assert.equal(card.store.getSnapshot().notice.id, notice.id)
  face.dismissNotice(notice.id)
  assert.equal(card.store.getSnapshot().notice, null)
  card.dispose()
})

test('edits and resets during an in-flight save survive and are saved in the next batch', async () => {
  const { Settings } = controllers()
  const gate = deferred()
  const writes = []
  const scope = { value: { titleStyle: 'text' }, base: { titleStyle: 'text' }, mutate: patch => { writes.push(patch); return writes.length === 1 ? gate.promise : Promise.resolve(true) } }
  const card = new Settings(scope)
  const face = card.inject()
  face.edit('sound', 'on')
  face.edit('titleStyle', 'count')
  const first = card.flush()
  face.edit('sound', 'off')
  face.resetField('titleStyle')
  face.edit('planProvider', 'kimi')
  gate.resolve(true)
  await first
  assert.equal(card.store.getSnapshot().notice, null, 'no misleading saved toast with newer edits pending')
  assert.equal(card.store.getSnapshot().fields.sound.text, 'off')
  await card.flush()
  assert.equal(writes.length, 2)
  assert.equal(writes[1].get('titleStyle'), null)
  assert.deepEqual(scope.value, { titleStyle: 'text', sound: false, planProvider: 'kimi' })
  assert.equal(card.store.getSnapshot().notice.kind, 'saved')
  card.dispose()
})

test('invalid or read-only settings are never submitted; failures retain edits and allow retry', async () => {
  const { Settings, timers } = controllers()
  let writes = 0
  let succeed = false
  const scope = { value: {}, base: {}, mutate: async () => { writes++; return succeed } }
  const card = new Settings(scope)
  const face = card.inject()
  face.edit('exchangeRate', 'nope')
  assert.equal(await card.flush(), false)
  assert.equal(writes, 0)
  face.edit('exchangeRate', '7.3')
  const saving = card.flush()
  await microtasks()
  assert.equal(writes, 1)
  assert.equal(card.store.getSnapshot().notice, null, 'a refusal is retried before it is reported')
  assert.equal(card.store.getSnapshot().saving, true, 'the pause before the retry still reads as saving')
  const [[retryId, retry]] = [...timers]
  assert.equal(retry.ms, 800)
  timers.delete(retryId)
  retry.fn()
  await saving
  assert.equal(writes, 2, 'one automatic retry')
  assert.equal(card.store.getSnapshot().notice.kind, 'saveFailed')
  assert.equal(card.store.getSnapshot().fields.exchangeRate.text, '7.3')
  assert.equal(timers.size, 0, 'failed saves do not retry forever')
  succeed = true
  await face.retrySave()
  assert.equal(scope.value.exchangeRate, 7.3)
  assert.equal(card.store.getSnapshot().notice.kind, 'saved')
  scope.writable = false
  face.edit('sound', 'off')
  assert.equal(await card.flush(), false)
  assert.equal(writes, 3)
  card.dispose()
})

test('a save refused right after the previous one (stale revision) succeeds on its automatic retry', async () => {
  const { Settings, timers } = controllers()
  // DSH refuses a write whose revision is stale until the scope catches up.
  let caughtUp = true
  const writes = []
  const scope = { value: {}, base: {}, mutate: async patch => { writes.push(patch); const ok = caughtUp; caughtUp = false; return ok } }
  const card = new Settings(scope)
  const face = card.inject()
  face.edit('notify', 'off')
  assert.equal(await card.flush(), true)
  face.edit('tray', 'off')
  const second = card.flush()
  await microtasks()
  assert.equal(writes.length, 2)
  assert.equal(card.store.getSnapshot().notice, null, 'no failure shown while the retry is pending')
  caughtUp = true
  const [[retryId, retry]] = [...timers]
  timers.delete(retryId)
  retry.fn()
  assert.equal(await second, true)
  assert.equal(writes.length, 3)
  assert.deepEqual(scope.value, { notify: false, tray: false })
  assert.equal(card.store.getSnapshot().notice.kind, 'saved')
  card.dispose()
})

test('navigation does not discard queued changes; plugin disposal cancels scheduled work', async () => {
  const { Settings, timers } = controllers()
  let writes = 0
  const card = new Settings({ value: {}, base: {}, mutate: async () => { writes++; return true } })
  card.inject().edit('sound', 'on')
  // The page has no discard-on-unmount wrapper; the controller owns this timer.
  const callback = [...timers.values()][0].fn
  callback()
  await microtasks()
  assert.equal(writes, 1)
  card.inject().edit('sound', 'off')
  card.dispose()
  assert.equal(timers.size, 0)
  assert.equal(await card.flush(), false)
  assert.equal(writes, 1)
})

function manager({ origin = { update: 'registry', source: 'dsh-notify-tray@0.1.8' }, versions = [] } = {}) {
  const calls = []
  return {
    calls,
    listBundles: async () => ({ ok: true, value: [{ name: 'dsh-notify-tray', version: '0.1.8', ...origin }] }),
    listVersions: async (...args) => { calls.push(['list', ...args]); return { ok: true, value: { status: 'listed', installed: '0.1.8', registry: 'https://registry.npmjs.org/', versions } } },
    updateBundle: () => assert.fail('only the native Plugins panel can start installation'),
  }
}
const available = { version: '0.1.9', bundle: true, prerelease: false }

test('the update card offers the compatible stable version and only opens the native Plugins panel', async () => {
  const { Updates } = controllers()
  const remote = manager({ versions: [
    { ...available, version: '0.3.0', incompatible: {} },
    { ...available, version: '0.2.0-rc.1', prerelease: true },
    { ...available, version: '0.2.0', deprecated: 'old' },
    { ...available, version: '0.1.10', bundle: false }, available,
  ] })
  const events = []
  const controller = new Updates(() => remote, async () => { events.push('saved'); return true }, () => { events.push('opened'); return true })
  await controller.check()
  assert.equal(controller.snapshot.candidate, '0.1.9')
  assert.deepEqual(events, [])
  await controller.open()
  assert.deepEqual(events, ['saved', 'opened'])
  assert.equal(controller.snapshot.installed, '0.1.8')
  assert.equal(controller.snapshot.phase, 'available')
})

test('the version check satisfies the exact argument count of both newer and older DSH', async () => {
  const { Updates } = controllers()
  for (const expected of [1, 0]) {
    const remote = manager({ versions: [available] })
    const list = remote.listBundles
    remote.listBundles = async (...args) => {
      if (args.length !== expected) throw new Error(`client api: pluginManager/listBundles expected ${expected} argument(s), got ${args.length}`)
      return list()
    }
    const controller = new Updates(() => remote, async () => true)
    await controller.check()
    assert.equal(controller.snapshot.phase, 'available')
    assert.equal(controller.snapshot.candidate, '0.1.9')
  }
  const broken = manager()
  broken.listBundles = async (...args) => { throw new Error(args.length ? 'connection lost' : 'expected 1 argument(s), got 0') }
  const controller = new Updates(() => broken, async () => true)
  await controller.check()
  assert.equal(controller.snapshot.error, 'connection lost')
})

test('the legacy updatable flag still permits registry checks', async () => {
  const { Updates } = controllers()
  const remote = manager({ origin: { updatable: true }, versions: [available] })
  const controller = new Updates(() => remote, async () => true)
  await controller.check()
  assert.equal(controller.snapshot.candidate, '0.1.9')
})

test('Git, local, and ineligible installs never request registry versions', async () => {
  const { Updates } = controllers()
  for (const [origin, phase] of [
    [{ update: 'git', source: 'owner/repo#commit' }, 'local'],
    [{ source: 'link:/work/plugin' }, 'local'],
    [{ source: 'dsh-notify-tray@0.1.8' }, 'unavailable'],
  ]) {
    const remote = manager({ origin, versions: [available] })
    const controller = new Updates(() => remote, async () => true)
    await controller.check()
    assert.equal(controller.snapshot.phase, phase)
    await controller.open()
    assert.equal(remote.calls.length, 0)
  }
  const unavailable = new Updates(() => undefined, async () => true)
  await unavailable.check()
  assert.equal(unavailable.snapshot.phase, 'unavailable')
})

test('opening Plugins waits for pending settings, ignores double clicks and cancels on disposal', async () => {
  const { Updates } = controllers()
  const remote = manager({ versions: [available] })
  let opened = 0
  const open = () => { opened++; return true }
  const gate = deferred()
  const controller = new Updates(() => remote, () => gate.promise, open)
  await controller.check()
  const first = controller.open()
  await controller.open()
  assert.equal(opened, 0)
  gate.resolve(true)
  await first
  assert.equal(opened, 1)
  const failedSave = new Updates(() => remote, async () => false, open)
  await failedSave.check()
  await failedSave.open()
  assert.equal(failedSave.snapshot.error, 'updateSaveFirst')

  const saving = deferred()
  const unloaded = new Updates(() => remote, () => saving.promise, open)
  await unloaded.check()
  const pending = unloaded.open()
  unloaded.dispose()
  saving.resolve(true)
  await pending
  assert.equal(opened, 1)
})

test('an unavailable native navigation service gives manual directions; failed checks never open Plugins', async () => {
  const { Updates } = controllers()
  const remote = manager({ versions: [available] })
  const controller = new Updates(() => remote, async () => true, () => false)
  await controller.check()
  await controller.open()
  assert.equal(controller.snapshot.phase, 'manual')
  remote.listVersions = async () => ({ ok: true, value: { status: 'refused', reason: 'network offline' } })
  await controller.check()
  assert.equal(controller.snapshot.phase, 'error')
  assert.equal(controller.snapshot.error, 'network offline')
})

test('a legacy master mute becomes per-event choices when a type is enabled', async () => {
  const { Settings } = controllers()
  const value = { channel: 'off', notifyCompleted: true, notifyInput: true }
  const card = new Settings({ base: {}, value, mutate: async () => true })
  assert.equal(card.projection().fields.notifyCompleted.text, 'off')
  card.change('notifyCompleted', 'on')
  await card.flush()
  assert.equal(value.channel, 'system')
  assert.equal(value.notifyCompleted, true)
  for (const key of ['notifyChoice', 'notifyInput', 'notifyApproval', 'notifyFailed']) assert.equal(value[key], false)
  card.dispose()
})

test('the old master mute reads as the notify module off; switching the module on lifts it', async () => {
  const { Settings } = controllers()
  const value = { channel: 'off', notifyCompleted: true, notifyApproval: true }
  const card = new Settings({ base: {}, value, mutate: async () => true })
  assert.equal(card.projection().fields.notify.text, 'off')
  card.change('notify', 'on')
  await card.flush()
  assert.equal(value.channel, 'system')
  assert.equal(value.notify, true)
  assert.equal(value.notifyCompleted, true, 'event choices kept as they were')
  card.dispose()
})
