import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import vm from 'node:vm'

/** Minimal React stand-in: createElement returns a tree we can walk. */
const React = {
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }),
  // Hooks as used by the page: state never changes in this render, effects never run.
  useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
  useEffect: () => {},
}
const named = name => Object.assign(function Component() {}, { displayName: name })
const ui = {
  Switch: named('Switch'), Checkbox: named('Checkbox'), SegmentedControl: named('SegmentedControl'), Tag: named('Tag'), Toast: named('Toast'),
  SettingsForm: named('SettingsForm'), SettingsValueField: named('SettingsValueField'),
  settingsNumberField: field => ({ field, format: v => (typeof v === 'number' ? String(v) : ''), parse: t => (t.trim() === '' ? { kind: 'clear' } : { kind: 'set', value: Number(t) }) }),
  settingsTextField: field => ({ field, format: v => (typeof v === 'string' ? v : ''), parse: t => (t.trim() === '' ? { kind: 'clear' } : { kind: 'set', value: t.trim() }) }),
  SettingsFormModel: class {
    constructor(scope, specs) { this.scope = scope; this.specs = new Map(specs.map(s => [s.field, s])); this.staged = new Map() }
    bind(project) { const store = { getSnapshot: () => project() }; return store }
    shell() { return { available: true, writable: true, dirty: this.staged.size > 0, invalid: false, saving: false, failed: false } }
    field(name) { const spec = this.specs.get(name); const staged = this.staged.get(name); return { text: staged ?? spec.format(this.scope.getSnapshot().value[name]), overridden: staged !== undefined, invalid: false } }
    actions() { return { edit: (f, text) => this.staged.set(f, text), resetField: f => this.staged.delete(f), save: () => {}, discard: () => {} } }
    dispose() {}
  },
}

/** Render our createElement tree by calling function components until only strings/tags remain. */
function render(node, depth = 0) {
  if (node === null || node === undefined || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(n => render(n, depth))
  const { type, props, children } = node
  if (typeof type === 'function' && !type.displayName) return render(type({ ...props, children: children.length === 1 ? children[0] : children }), depth + 1)
  return { type: typeof type === 'function' ? type.displayName : type, props, children: children.map(c => render(c, depth + 1)) }
}
const collect = (tree, out = []) => { if (tree && typeof tree === 'object') { if (!Array.isArray(tree)) out.push(tree); for (const c of Array.isArray(tree) ? tree : tree.children ?? []) collect(c, out) } return out }

const CLIENT_SOURCE = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

/** Evaluate lib/client.js in a browser-ish sandbox; `globals` (and `window`) override the stubs. */
function loadClient({ window = {}, asset = path => path, ...globals } = {}) {
  let factory
  vm.runInNewContext(CLIENT_SOURCE, {
    console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {},
    localStorage: { getItem: () => null, setItem() {} },
    fetch: () => Promise.reject(new Error('offline')),
    ...globals,
    window: { __ModuleLoader__: { load: module => { factory = module.factory } }, ...window },
  })
  const require = name => ({ react: React, '@deepseek-ai/dsh-client-ui-primitives': ui })[name]
  return factory(Object.assign(require, { asset }))
}

/** A client ctx whose slots, settings namespace and dictionaries are all ready at once. */
function readyCtx(values) {
  const registrations = []
  const disposers = []
  const dictionaries = {}
  const ctx = {
    uiWorkspace: { openSession() {} },
    sessions: { list: { getSnapshot: () => ({ byId: {} }) } },
    effect: fn => { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose) },
    locale: { register: (ns, dict) => { dictionaries[ns] = dict; return () => {} }, bind: ns => key => dictionaries[ns]?.zh?.[key] ?? `?${key}` },
    configForms: { get: () => ({ getSnapshot: () => ({ status: 'ready', writable: true, value: values }), subscribe: () => () => {} }), whileServed: (_ns, fn) => fn() },
    slots: { inject: (_name, fn) => fn(), register: (options, Component) => { registrations.push({ options, Component }); return () => {} } },
  }
  const entry = (name, id) => registrations.find(r => r.options.name === name && (!id || r.options.id === id))
  return { ctx, disposers, dictionaries, entry }
}

/** The props DSH's slot host hands a registered page. */
const pageProps = (face, extra) => ({ useNotifyTray: select => select(face.hooks.notifyTray.getSnapshot()), useNotifyUpdate: select => select(face.hooks.notifyUpdate.getSnapshot()), useNotifyHealth: select => select(face.hooks.notifyHealth.getSnapshot()), ...extra, ...face })

test('DSH Settings and the sidebar shortcut edit the same whale preferences', async () => {
  const client = loadClient()
  const values = { notifyCompleted: true, notifyChoice: true, notifyInput: false, notifyApproval: true, notifyFailed: true, suppressWhenFocused: true, sound: true, tray: true, showSpendInTitle: false, channel: 'auto', titleStyle: 'text', spendSource: 'auto', currency: 'CNY', errorHoldMinutes: 10, balancePollMinutes: 5, priceSource: 'auto', customPriceCurrency: 'CNY', exchangeRate: 7.2, planProvider: 'none', planId: '', planPeriod: 'month', planCurrency: 'CNY', planAutoQuota: true, quotaPollMinutes: 10 }
  const { ctx: cctx, disposers, dictionaries, entry } = readyCtx(values)
  client.apply(cctx)

  const { options, Component } = entry('settings.section')
  const main = entry('main')
  assert.equal(options.id, entry('settings.section.icon').options.id)
  assert.equal(options.label(), '小鲸鱼通知站')
  assert.equal(entry('settings.section.icon').Component({ size: 18 }).props.width, 18)
  const face = options.inject()
  const t = cctx.locale.bind(options.locale)
  let closed = 0
  const props = pageProps(face, { t, close: () => closed++ })
  assert.equal(main.options.inject().hooks.notifyTray, face.hooks.notifyTray)
  const mainIds = collect(render(main.Component({ ...props, close: undefined }))).map(node => node.props.id).filter(Boolean)
  const sectionIds = collect(render(Component(props))).map(node => node.props.id).filter(Boolean)
  assert.ok(sectionIds.length > 0 && sectionIds.every(id => !mainIds.includes(id)))

  const zhDict = dictionaries[options.locale].zh
  // The first screen: three module tiles and Appearance on top, the notifications tab below them.
  const count = (nodes, type) => nodes.filter(n => n.type === type).length
  const live = client.__settingsLive
  let nodes = collect(render(Component(props)))
  const heading = nodes.find(n => n.type === 'h1')
  assert.deepEqual(heading.children, [zhDict.title], 'a plain DSH-style title')
  assert.ok(nodes.some(n => n.type === 'p' && n.children.includes(zhDict.subtitle)), 'one short subtitle')
  assert.equal(count(collect(nodes.find(n => n.type === 'header')), 'img'), 0, 'no hero artwork')
  assert.equal(count(nodes, 'SettingsForm'), 0, 'no manual-save footer or discard-on-unmount wrapper')
  assert.ok(nodes.some(n => n.props.className === 'dnt-label' && n.children.includes(zhDict.version)), 'the version is the last row')
  const tabs = nodes.filter(n => n.props.role === 'tab')
  assert.deepEqual(tabs.map(n => n.props['aria-selected']), [true, false, false, false], 'notifications open first')
  assert.deepEqual(nodes.filter(n => n.props.className === 'dnt-tile-label').map(n => n.children[0]), [zhDict.notify, zhDict.tray, zhDict.spend, zhDict.appearance], 'three modules and Appearance side by side')
  assert.equal(count(nodes, 'Checkbox'), 5, 'five notify checkboxes in one row')
  assert.equal(count(nodes, 'Switch'), 5, 'three modules, sound and quiet-while-focused')
  assert.equal(count(nodes, 'SegmentedControl'), 0)
  assert.equal(count(nodes, 'select'), 0, 'spend options live in their own tab')
  assert.ok(nodes.every(n => !JSON.stringify(n.props).includes('"?')), 'every label has a translation')
  const input = nodes.find(n => n.type === 'Checkbox' && n.props.label === zhDict.notifyInput)
  assert.equal(input.props.checked, false)
  input.props.onChange(true)
  assert.equal(main.options.inject().hooks.notifyTray.getSnapshot().fields.notifyInput.text, 'on')
  const sound = nodes.find(n => n.type === 'Switch' && n.props.label === zhDict.sound)
  assert.equal(sound.props.checked, true)
  sound.props.onChange(false)
  assert.equal(face.hooks.notifyTray.getSnapshot().fields.sound.text, 'off')
  assert.equal(face.hooks.notifyTray.getSnapshot().dirty, true)

  // Clicking a tile opens its tab; the whale's few options sit right in it.
  tabs[1].props.onClick()
  assert.equal(live.open.tab, 'tray')
  nodes = collect(render(Component(props)))
  assert.equal(count(nodes, 'Checkbox'), 0)
  assert.equal(count(nodes, 'SegmentedControl'), 1, 'menu-bar label style')
  assert.equal(count(nodes, 'Switch'), 4, 'three modules and spend beside the icon')
  assert.equal(count(nodes, 'SettingsValueField'), 1, 'failure hold')
  const tray = { supported: true, enabled: true, shown: false, failed: true }
  live.live.state = { platform: 'darwin', tray }
  const hasRetry = () => collect(render(Component(props))).some(n => n.type === 'button' && n.children.includes(zhDict.trayRetry))
  assert.ok(hasRetry(), 'a failed helper offers a retry in the tray tab')
  tray.shown = true
  tray.failed = false
  assert.equal(hasRetry(), false, 'the retry disappears once the helper is back')

  // Spend: today's card and the plan picker; the rest folded under Advanced.
  live.open.tab = 'spend'
  nodes = collect(render(Component(props)))
  assert.equal(count(nodes, 'select'), 1, 'provider picker')
  assert.equal(count(nodes, 'SettingsValueField'), 0, 'no value fields until unfolded')
  live.open.advanced = true
  nodes = collect(render(Component(props)))
  assert.equal(count(nodes, 'SegmentedControl'), 4, 'spend source, currency, price source, custom currency')
  assert.equal(count(nodes, 'SettingsValueField'), 5, 'balance poll, exchange rate, three custom prices')
  assert.ok(nodes.every(n => !JSON.stringify(n.props).includes('"?')), 'every label has a translation')
  live.open.advanced = false

  // A tile's switch turns its module off and shows that tab, now empty.
  live.open.tab = 'notify'
  nodes = collect(render(Component(props)))
  const traySwitch = nodes.find(n => n.type === 'Switch' && n.props.label === zhDict.tray)
  traySwitch.props.onChange(false)
  assert.equal(live.open.tab, 'tray')
  assert.equal(face.hooks.notifyTray.getSnapshot().fields.tray.text, 'off')
  nodes = collect(render(Component(props)))
  assert.ok(nodes.some(n => n.props.className === 'dnt-empty' && n.children.includes(zhDict.moduleOff)))
  assert.equal(nodes.find(n => n.props.className === 'dnt-tile' && n.props['data-on'] === false) !== undefined, true, 'the tile reads as off')
  live.open.tab = 'notify'
  // The settings dialog closes only after a successful jump to the Plugins panel.
  for (const opened of [false, true]) {
    const updateProps = { ...props, useNotifyUpdate: select => select({ phase: 'available' }), openPluginUpdate: async () => opened }
    const button = collect(render(Component(updateProps))).find(node => node.type === 'button' && node.children.includes(t('openPluginUpdate')))
    await button.props.onClick()
    assert.equal(closed, opened ? 1 : 0)
  }
  for (const dispose of disposers) dispose()
})

test('settings page: choosing a provider fills the plan preset and shows quota fields', async () => {
  const catalog = { providers: [{ id: 'kimi', name: 'Kimi', keyEnv: 'KIMI_API_KEY', pricingUrl: 'https://k/price', consoleUrl: 'https://k/console', quota: { kind: 'kimi-usage', url: 'https://api.kimi.com/coding/v1/usages' }, plans: [{ id: 'allegro', name: 'Kimi Code · Allegro', price: 199, currency: 'CNY', period: 'month', quotaText: '每 5 小时 ≈ 1000 次' }] }] }
  const state = { pricing: { provider: 'kimi-coding', model: 'kimi-for-coding', name: 'Kimi For Coding', listed: { input: 0.95, cacheRead: 0.19, cacheWrite: 0, output: 4, currency: 'USD' }, effective: { input: 6.84, cacheRead: 1.37, output: 28.8, currency: 'CNY', source: 'catalog' } }, plan: { providerId: 'kimi', planId: '', canFetch: true, fetchKind: 'kimi-usage', fetchUrl: 'https://api.kimi.com/coding/v1/usages', apiKeyEnv: 'KIMI_API_KEY', lines: ['额度 剩余 680 / 1000'], fetch: { ok: true, at: Date.now() }, remaining: '68%', remainingSource: 'api' }, catalogLoaded: true }
  const client = loadClient({
    fetch: url => Promise.resolve({ ok: true, json: () => Promise.resolve(url.startsWith('notify-tray/catalog') ? catalog : { ...state, boot: 'b', seq: 0, focus: [], events: [] }) }),
  })
  const values = { planProvider: 'kimi', planId: '', planPeriod: 'month', planCurrency: 'CNY', planAutoQuota: true, quotaPollMinutes: 10, priceSource: 'auto', customPriceCurrency: 'CNY', exchangeRate: 7.2, channel: 'auto', titleStyle: 'text', spendSource: 'auto', currency: 'CNY', errorHoldMinutes: 10, balancePollMinutes: 5 }
  const { ctx: cctx, disposers, dictionaries, entry } = readyCtx(values)
  client.apply(cctx)
  const { options, Component } = entry('main')
  const face = options.inject()
  const t = cctx.locale.bind(options.locale)
  const props = pageProps(face, { t, view: 'page' })
  // The page loads these from useEffect, which the React stub never runs.
  client.__settingsLive.loadCatalog()
  await client.__settingsLive.loadState()
  await new Promise(resolve => setTimeout(resolve, 0))
  client.__settingsLive.open.tab = 'spend'
  client.__settingsLive.open.advanced = true
  client.__settingsLive.open.plan = true
  const nodes = collect(render(Component(props)))
  assert.ok(nodes.every(n => !JSON.stringify(n.props).includes('"?')), 'every label has a translation')
  const selects = nodes.filter(n => n.type === 'select')
  assert.equal(selects.length, 2, 'provider + plan pickers')
  const text = JSON.stringify(nodes.map(n => n.children.filter(c => typeof c === 'string')))
  assert.ok(text.includes('kimi-coding / kimi-for-coding'), 'current model shown')
  assert.ok(text.includes('¥6.84 / ¥1.37 / ¥28.8'), 'effective price shown')
  assert.ok(text.includes('$0.95 / $0.19 / $4'), 'listed price beside the copy button')
  assert.ok(text.includes('额度 剩余 680 / 1000'), 'fetched quota lines shown')
  assert.ok(text.includes('剩余 68%'), 'remaining quota in the status line')
  const quotaUrl = nodes.find(n => n.type === 'SettingsValueField' && n.props.id === 'notify-tray-planQuotaUrl')
  assert.equal(quotaUrl.props.placeholder, 'https://api.kimi.com/coding/v1/usages', 'quota endpoint shown')
  assert.ok(nodes.some(n => n.type === 'SettingsValueField' && n.props.id === 'notify-tray-planName'), 'plan details unfold')
  // Picking the preset stages its figures; every field stays editable.
  selects[1].props.onChange({ target: { value: 'allegro' } })
  const fields = () => face.hooks.notifyTray.getSnapshot().fields
  assert.equal(fields().planId.text, 'allegro')
  assert.equal(fields().planName.text, 'Kimi Code · Allegro')
  assert.equal(fields().planPrice.text, '199')
  assert.equal(fields().planQuota.text, '每 5 小时 ≈ 1000 次')
  assert.doesNotMatch(JSON.stringify(render(Component(props))), /剩余 68%|剩余 680/, 'a new preset hides the previous quota until the next poll')
  // Both the reference and endpoint can be inherited from the deployment.
  values.planApiKeyEnv = 'PERSONAL_KIMI_KEY'
  values.planQuotaUrl = 'https://previous.example/quota'
  const chooseProvider = value => {
    const picker = collect(render(Component(props))).find(node => node.props?.id === 'notify-tray-planProvider')
    picker.props.onChange({ target: { value } })
  }
  chooseProvider('custom')
  assert.equal(fields().planId.text, '')
  assert.equal(fields().planName.text, '')
  assert.equal(fields().planApiKeyEnv.text, '')
  assert.equal(fields().planQuotaUrl.text, '')
  face.edit('planApiKeyEnv', 'PERSONAL_CUSTOM_KEY')
  face.edit('planQuotaUrl', 'https://custom.example/quota')
  face.edit('planBalance', '42')
  face.edit('planRemaining', '100')
  face.edit('planResetAt', 'tomorrow')
  client.__settingsLive.live.state.plan = { providerId: 'custom', planId: '', remaining: '100', resetAt: 'tomorrow' }
  assert.match(JSON.stringify(render(Component(props))), /剩余 100 · tomorrow 重置/)
  chooseProvider('kimi')
  assert.equal(fields().planApiKeyEnv.text, 'KIMI_API_KEY')
  assert.equal(fields().planQuotaUrl.text, '')
  for (const name of ['planBalance', 'planRemaining', 'planResetAt']) assert.equal(fields()[name].text, '')
  assert.doesNotMatch(JSON.stringify(render(Component(props))), /tomorrow/)
  // "Copy listed price" stages the custom price in the listed currency.
  const copy = nodes.find(n => n.type === 'button' && n.children.includes(dictionaries[options.locale].zh.fillCustom))
  copy.props.onClick()
  assert.equal(fields().customInput.text, '0.95')
  assert.equal(fields().customPriceCurrency.text, 'USD')
  client.__settingsLive.open.advanced = false
  client.__settingsLive.open.plan = false
  client.__settingsLive.open.tab = 'notify'
  for (const dispose of disposers) dispose()
})

/** Mount the page with the host reporting `platform`, and return what it renders. */
async function renderFor(platform, navigatorPlatform, overrides = {}) {
  const client = loadClient({
    window: { navigator: navigatorPlatform ? { platform: navigatorPlatform } : undefined },
    ...(platform !== undefined && {
      fetch: url => Promise.resolve({ ok: true, json: () => Promise.resolve(url.startsWith('notify-tray/catalog') ? { providers: [] } : { platform, boot: 'b', seq: 0, focus: [], events: [] }) }),
    }),
  })
  const { ctx, dictionaries, entry } = readyCtx({ tray: true, sound: true, channel: 'auto', titleStyle: 'text', spendSource: 'auto', currency: 'CNY', errorHoldMinutes: 10, planProvider: 'none', ...overrides })
  client.apply(ctx)
  if (platform !== undefined) await client.__settingsLive.loadState()
  const { options, Component } = entry('settings.section')
  const face = options.inject()
  const zh = dictionaries[options.locale].zh
  const props = pageProps(face, { t: key => zh[key] ?? `?${key}`, view: 'page' })
  // Platform checks look at every option, in every tab, folded or not.
  client.__settingsLive.open.advanced = true
  const nodes = []
  for (const tab of ['notify', 'tray', 'spend']) {
    client.__settingsLive.open.tab = tab
    nodes.push(...collect(render(Component(props))))
  }
  const labels = nodes.filter(n => n.type === 'Switch' || n.type === 'SegmentedControl' || n.type === 'SettingsValueField').map(n => n.props.label)
  const texts = JSON.stringify(nodes.map(n => [n.props.hint, ...n.children.filter(c => typeof c === 'string')]))
  return { zh, labels, texts, subtitle: nodes.find(n => n.type === 'p').children[0], platform: client.__settingsLive.currentPlatform() }
}

test('settings page on Windows: no status-bar section at all', async () => {
  const { zh, labels, texts, subtitle, platform } = await renderFor('win32')
  assert.equal(platform, 'win32')
  for (const key of ['tray', 'titleStyle', 'showSpendInTitle', 'errorHoldMinutes']) assert.ok(!labels.includes(zh[key]), `${key} hidden`)
  assert.ok(!texts.includes(zh.groupTray), 'no status-bar group in Advanced')
  assert.equal(subtitle, zh.subtitle_win32, 'no status bar on Windows: the subtitle never promises one')
  assert.ok(labels.includes(zh.notify) && labels.includes(zh.spend) && labels.includes(zh.sound), 'notify and spend switches stay')
})

test('settings page on Linux: tray toggle and failure hold, no menu-bar label options', async () => {
  const { zh, labels, texts, subtitle } = await renderFor('linux')
  assert.ok(labels.includes(zh.tray) && texts.includes(zh.trayHint_linux))
  assert.ok(labels.includes(zh.errorHoldMinutes), 'the same failure mark as macOS, no colour wording')
  assert.ok(!labels.includes(zh.titleStyle) && !labels.includes(zh.showSpendInTitle))
  assert.equal(subtitle, zh.subtitle)
})

test('settings page on macOS: the whole status-bar section', async () => {
  const { zh, labels, texts } = await renderFor('darwin')
  for (const key of ['tray', 'titleStyle', 'showSpendInTitle', 'errorHoldMinutes']) assert.ok(labels.includes(zh[key]), `${key} shown`)
  assert.ok(texts.includes(zh.titleStyleHint_text), 'a sample of the label beside the icon')
})

/** Which module rows, switches and folds a macOS page shows for one combination. */
async function modulesView(notify, tray, spend) {
  const view = await renderFor('darwin', undefined, { notify, tray, spend })
  const { zh, labels, texts } = view
  return {
    ...view,
    switches: ['notify', 'tray', 'spend'].filter(key => labels.includes(zh[key])),
    // Each module is told by a row only it shows while switched on.
    sections: { notify: texts.includes(JSON.stringify(zh.notifyWhen)), money: texts.includes(JSON.stringify(zh.today)), advanced: texts.includes(JSON.stringify(zh.advanced)) },
    has: key => labels.includes(zh[key]),
  }
}

test('modules: all three on show every section, and spend beside the whale', async () => {
  const v = await modulesView(true, true, true)
  assert.deepEqual(v.switches, ['notify', 'tray', 'spend'])
  assert.deepEqual(v.sections, { notify: true, money: true, advanced: true })
  for (const key of ['sound', 'titleStyle', 'showSpendInTitle', 'errorHoldMinutes', 'suppressWhenFocused', 'spendSource']) assert.ok(v.has(key), key)
})

test('modules: any two on hide the third one\'s rows and every option that needs it', async () => {
  // Notifications + whale: no money anywhere.
  let v = await modulesView(true, true, false)
  assert.deepEqual(v.sections, { notify: true, money: false, advanced: false }, 'Advanced belongs to the spend tab')
  assert.ok(v.has('titleStyle') && v.has('errorHoldMinutes') && v.has('suppressWhenFocused'))
  for (const key of ['showSpendInTitle', 'spendSource', 'currency', 'priceSource']) assert.ok(!v.has(key), `${key} hidden`)

  // Notifications + spend: no whale options.
  v = await modulesView(true, false, true)
  assert.deepEqual(v.sections, { notify: true, money: true, advanced: true })
  for (const key of ['titleStyle', 'showSpendInTitle', 'errorHoldMinutes']) assert.ok(!v.has(key), `${key} hidden`)
  assert.ok(v.switches.includes('tray'), 'the whale can be switched back on')

  // Whale + spend: no notification options.
  v = await modulesView(false, true, true)
  assert.deepEqual(v.sections, { notify: false, money: true, advanced: true })
  for (const key of ['sound', 'suppressWhenFocused']) assert.ok(!v.has(key), `${key} hidden`)
  assert.ok(v.has('showSpendInTitle') && v.has('titleStyle'))
})

test('modules: one on shows only its own tab; none on leaves just the tiles', async () => {
  let v = await modulesView(true, false, false)
  assert.deepEqual(v.sections, { notify: true, money: false, advanced: false })
  assert.ok(v.has('sound') && v.has('suppressWhenFocused'))
  for (const key of ['titleStyle', 'errorHoldMinutes', 'spendSource']) assert.ok(!v.has(key), `${key} hidden`)

  v = await modulesView(false, true, false)
  assert.deepEqual(v.sections, { notify: false, money: false, advanced: false })
  assert.ok(v.has('titleStyle') && v.has('errorHoldMinutes') && !v.has('showSpendInTitle'))

  v = await modulesView(false, false, true)
  assert.deepEqual(v.sections, { notify: false, money: true, advanced: true })
  assert.ok(v.has('spendSource') && !v.has('errorHoldMinutes') && !v.has('suppressWhenFocused'))

  v = await modulesView(false, false, false)
  assert.deepEqual(v.switches, ['notify', 'tray', 'spend'], 'every switch stays to turn things back on')
  assert.deepEqual(v.sections, { notify: false, money: false, advanced: false })
  assert.ok(v.texts.includes(JSON.stringify(v.zh.moduleOff)), 'each tab says its module is off')
})

/** Mount a macOS page whose browser storage holds `stored`; returns the page and what it saved. */
async function layoutPage(stored, values = {}) {
  const saved = []
  const client = loadClient({
    localStorage: { getItem: () => stored, setItem: (key, value) => saved.push([key, value]) },
    fetch: url => Promise.resolve({ ok: true, json: () => Promise.resolve(url.startsWith('notify-tray/catalog') ? { providers: [] } : { platform: 'darwin', boot: 'b', seq: 0, focus: [], events: [] }) }),
  })
  const { ctx, dictionaries, entry } = readyCtx({ tray: true, sound: true, channel: 'auto', titleStyle: 'text', spendSource: 'auto', currency: 'CNY', errorHoldMinutes: 10, planProvider: 'none', ...values })
  client.apply(ctx)
  await client.__settingsLive.loadState()
  const { options, Component } = entry('settings.section')
  const face = options.inject()
  const zh = dictionaries[options.locale].zh
  const props = pageProps(face, { t: key => zh[key] ?? `?${key}` })
  return { client, zh, saved, face, nodes: () => collect(render(Component(props))) }
}

test('layout: the arrangement switch at the top right picks tiles or one combined page, and is remembered', async () => {
  const page = await layoutPage(null)
  const { zh, client } = page
  let nodes = page.nodes()
  const head = nodes.find(n => n.type === 'header')
  const buttons = collect(head).filter(n => n.props.className === 'dnt-layout-btn')
  assert.deepEqual(buttons.map(n => n.props['aria-label']), [zh.layout_combined, zh.layout_modules], 'two choices, in the header')
  assert.deepEqual(buttons.map(n => n.props['aria-pressed']), [false, true], 'module tiles by default')
  assert.ok(nodes.some(n => n.props.role === 'tablist'))

  buttons[0].props.onClick()
  assert.equal(client.__settingsLive.open.layout, 'combined')
  assert.deepEqual(page.saved, [['dsh-notify-tray.settings.layout', 'combined']], 'kept in this browser, not in DSH settings')
  assert.equal(page.face.hooks.notifyTray.getSnapshot().dirty, false, 'switching layout saves no setting')

  // Combined: no tiles, every module under its own switch, all rows on one page.
  nodes = page.nodes()
  assert.ok(!nodes.some(n => n.props.role === 'tablist' || n.props.role === 'tab'))
  const sections = nodes.filter(n => n.props.className === 'dnt-group dnt-module')
  assert.equal(sections.length, 4, 'three modules, then Appearance')
  const labels = nodes.filter(n => n.type === 'Switch' || n.type === 'SegmentedControl' || n.type === 'SettingsValueField').map(n => n.props.label)
  for (const key of ['notify', 'tray', 'spend', 'sound', 'suppressWhenFocused', 'titleStyle', 'showSpendInTitle', 'errorHoldMinutes', 'animatedIcon', 'showInSidebar']) assert.ok(labels.includes(zh[key]), `${key} shown`)
  assert.equal(nodes.filter(n => n.type === 'Checkbox').length, 5)
  assert.equal(nodes.filter(n => n.type === 'select').length, 1, 'plan picker on the same page')
  assert.ok(nodes.every(n => !JSON.stringify(n.props).includes('"?')), 'every label has a translation')

  // A module's switch heads its section; off, only the heading stays.
  const traySwitch = nodes.find(n => n.type === 'Switch' && n.props.label === zh.tray)
  traySwitch.props.onChange(false)
  nodes = page.nodes()
  const after = nodes.filter(n => n.type === 'Switch' || n.type === 'SegmentedControl' || n.type === 'SettingsValueField').map(n => n.props.label)
  assert.ok(after.includes(zh.tray), 'the switch stays to turn it back on')
  assert.ok(!after.includes(zh.titleStyle) && !after.includes(zh.errorHoldMinutes), 'whale rows hidden')
  assert.ok(after.includes(zh.sound), 'other modules untouched')
  assert.ok(!JSON.stringify(nodes).includes(zh.moduleOff), 'no "use the card above" note without cards')

  // Back to tiles.
  collect(nodes.find(n => n.type === 'header')).find(n => n.props['aria-label'] === zh.layout_modules).props.onClick()
  assert.equal(client.__settingsLive.open.layout, 'modules')
  assert.ok(page.nodes().some(n => n.props.role === 'tablist'))
})

test('appearance: the icon and sidebar switches show only in their own group, whatever modules are on', async () => {
  for (const on of [true, false]) {
    const page = await layoutPage(null, { notify: on, tray: on, spend: on })
    const { zh, client } = page
    for (const tab of ['notify', 'tray', 'spend', 'appearance']) {
      client.__settingsLive.open.tab = tab
      const nodes = page.nodes()
      const switches = nodes.filter(n => n.type === 'Switch').map(n => n.props.label)
      for (const key of ['animatedIcon', 'showInSidebar']) assert.equal(switches.includes(zh[key]), tab === 'appearance', `${key} in ${tab}`)
      assert.ok(!switches.includes(zh.appearance), 'Appearance has no switch of its own')
      if (tab === 'appearance') assert.ok(!nodes.some(n => n.props.className === 'dnt-empty'))
    }
    client.__settingsLive.open.layout = 'combined'
    const labels = page.nodes().filter(n => n.type === 'Switch').map(n => n.props.label)
    assert.deepEqual(labels.slice(-2), [zh.animatedIcon, zh.showInSidebar], 'last on the combined page')
    assert.ok(!labels.includes(zh.appearance))
  }
})

test('layout: a stored choice is used on load; anything else falls back to tiles', async () => {
  assert.equal((await layoutPage('combined')).client.__settingsLive.open.layout, 'combined')
  assert.equal((await layoutPage('modules')).client.__settingsLive.open.layout, 'modules')
  assert.equal((await layoutPage('grid')).client.__settingsLive.open.layout, 'modules')
  const broken = loadClient({ localStorage: { getItem() { throw new Error('denied') }, setItem() { throw new Error('denied') } } })
  const { ctx, entry } = readyCtx({ planProvider: 'none' })
  broken.apply(ctx)
  assert.equal(broken.__settingsLive.open.layout, 'modules', 'blocked storage still renders')
  const { options, Component } = entry('settings.section')
  const face = options.inject()
  const nodes = collect(render(Component(pageProps(face, { t: key => key }))))
  nodes.find(n => n.props['aria-label'] === 'layout_combined').props.onClick()
  assert.equal(broken.__settingsLive.open.layout, 'combined', 'still switches for this session')
})

test('settings page guesses the OS from the browser until the host answers', async () => {
  assert.equal((await renderFor(undefined, 'Win32')).platform, 'win32')
  assert.equal((await renderFor(undefined, 'MacIntel')).platform, 'darwin')
  assert.equal((await renderFor(undefined, 'Linux x86_64')).platform, 'linux')
  const unknown = await renderFor(undefined)
  assert.equal(unknown.platform, undefined)
  assert.ok(unknown.labels.includes(unknown.zh.titleStyle), 'unknown OS shows everything')
})

test('the plugin list, sidebar and settings share a bell by default and opt into the same peeking icon', () => {
  const { ctx, entry, disposers } = readyCtx({ notify: false, tray: false, spend: false })
  const assets = []
  const client = loadClient({ asset: path => { assets.push(path); return '/mounted/' + path } })
  client.apply(ctx)
  client.__settingsLive.open.tab = 'appearance'
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)))
  const [bell, peek] = assets
  for (const ref of assets) {
    const file = new URL(import.meta.resolve(ref.slice('plugins/'.length)))
    const rev = createHash('sha1').update(readFileSync(file)).digest('hex').slice(0, 12)
    assert.ok(ref.includes('-' + rev + '.'), 'immutable package asset URL matches its bytes')
  }
  assert.equal(bell, 'plugins/dsh-notify-tray/' + manifest.icon.slice('./lib/'.length))
  assert.match(bell, /\/bell-\w+\.svg$/u)
  assert.match(peek, /\/mascot-peeking-\w+\.webp$/u)
  for (const name of ['settings.section.icon', 'sidebar.panellist']) {
    const image = render(entry(name).Component({ size: 20 }))
    assert.equal(image.props.src, '/mounted/' + bell)
    assert.equal(image.props.className, 'dnt-plugin-icon')
    assert.equal(image.props.alt, '')
  }
  const overlay = entry('shell.overlay', 'notify-tray.icon')
  const style = () => overlay.Component(pageProps(overlay.options.inject()))
  const toggle = name => {
    const { options, Component } = entry(name)
    const t = ctx.locale.bind(options.locale)
    const nodes = collect(render(Component(pageProps(options.inject(), { t }))))
    assert.ok(nodes.some(n => n.props.className === 'dnt-plugin-icon'), 'preview beside the switch')
    return nodes.find(n => n.type === 'Switch' && n.props.label === t('animatedIcon')).props
  }
  assert.equal(style(), null)
  assert.equal(toggle('plugins.bundle.config').checked, false)
  toggle('plugins.bundle.config').onChange(true)
  assert.equal(toggle('settings.section').checked, true)
  const css = style().children[0]
  assert.ok(css.includes('/mounted/' + peek))
  assert.ok(css.includes('[data-plugin-package="dsh-notify-tray"]'))
  assert.ok(css.includes('[data-plugin-detail="dsh-notify-tray"]'))
  assert.match(css, /@media \(prefers-reduced-motion: no-preference\)\s*\{\s*animation: dnt-peek/u)
  toggle('main').onChange(false)
  assert.equal(style(), null)
  for (const dispose of disposers.reverse()) dispose()
})

test('windows without package assets keep a usable bell and omit the animation switch', () => {
  const { ctx, entry, disposers } = readyCtx({ animatedIcon: true })
  const client = loadClient({ asset: null })
  client.apply(ctx)
  client.__settingsLive.open.tab = 'appearance'
  const { options, Component } = entry('main')
  const t = ctx.locale.bind(options.locale)
  const nodes = collect(render(Component(pageProps(options.inject(), { t }))))
  assert.equal(nodes.some(n => n.props.label === t('animatedIcon')), false)
  assert.ok(nodes.some(n => n.props.label === t('showInSidebar')), 'the sidebar switch stays')
  assert.equal(entry('shell.overlay', 'notify-tray.icon'), undefined)
  assert.equal(render(entry('sidebar.panellist').Component({ size: 16 })).type, 'svg')
  for (const dispose of disposers.reverse()) dispose()
})

test('the plugin detail embeds the shared form without a second heading or update button', () => {
  const { ctx, entry, disposers } = readyCtx({ notify: false, spend: false, tray: false })
  const client = loadClient()
  client.apply(ctx)
  client.__settingsLive.open.tab = 'appearance'
  const { options, Component } = entry('plugins.bundle.config')
  assert.equal(options.key, 'dsh-notify-tray')
  const face = options.inject()
  const t = ctx.locale.bind(options.locale)
  const nodes = collect(render(Component(pageProps(face, { t, view: 'page' }))))
  assert.equal(nodes.some(node => node.type === 'h1' || node.children.includes(t('checkUpdate'))), false)
  assert.ok(nodes.some(node => node.props.id === 'notify-tray-bundle-panel'))
  const toggle = nodes.find(n => n.type === 'Switch' && n.props.label === t('showInSidebar'))
  assert.equal(toggle.props.checked, true)
  toggle.props.onChange(false)
  for (const name of ['main', 'settings.section']) {
    const store = entry(name).options.inject().hooks.notifyTray
    assert.equal(store, face.hooks.notifyTray)
    assert.equal(store.getSnapshot().fields.showInSidebar.text, 'off')
  }
  for (const dispose of disposers.reverse()) dispose()
})

test('settings entries follow slot availability, language and host enablement', () => {
  const registrations = new Map()
  const dictionaries = {}
  const disposers = []
  const readySlots = new Set(['settings.section', 'settings.section.icon'])
  const slotMounts = new Map()
  let syncSettings
  let served = false
  let currentLanguage = 'zh'
  let namespace
  let onSettings
  const value = { showInSidebar: false }
  const ctx = {
    uiWorkspace: { openSession() {} },
    sessions: { list: { getSnapshot: () => ({ byId: {} }) } },
    effect: fn => { const dispose = fn(); if (dispose) disposers.push(dispose) },
    locale: {
      register: (ns, dict) => { dictionaries[ns] = dict; return () => { delete dictionaries[ns] } },
      bind: ns => key => dictionaries[ns][currentLanguage][key],
    },
    configForms: {
      get: ns => {
        namespace = ns
        return {
          getSnapshot: () => ({ value, status: 'ready', writable: true }),
          subscribe: fn => { onSettings = fn; return () => { onSettings = undefined } },
        }
      },
      whileServed: (names, register) => {
        assert.deepEqual(Array.from(names), ['notify-tray'])
        let stop
        syncSettings = () => {
          if (served && !stop) stop = register()
          else if (!served && stop) { stop(); stop = undefined }
        }
        syncSettings()
        return () => { stop?.(); stop = undefined; syncSettings = undefined }
      },
    },
    slots: {
      inject: (name, register) => {
        let stop
        const mount = () => { stop = register() }
        slotMounts.set(name, mount)
        if (readySlots.has(name)) mount()
        return () => { stop?.(); slotMounts.delete(name) }
      },
      register: (options, Component) => {
        const key = `${options.name}:${options.key ?? options.id}`
        assert.ok(!registrations.has(key), 'no duplicate slot entries')
        registrations.set(key, { options, Component })
        return () => registrations.delete(key)
      },
    },
  }
  const client = loadClient()
  client.apply(ctx)
  assert.equal(namespace, 'notify-tray', 'existing saved settings namespace is reused')
  assert.equal(registrations.size, 0, 'host settings not served')
  served = true
  syncSettings()
  const section = registrations.get('settings.section:notify-tray')
  assert.equal(section.options.label(), '小鲸鱼通知站', 'settings can open before the main sidebar mounts')
  assert.equal(registrations.size, 2)
  for (const slot of ['main', 'sidebar.panellist', 'plugins.bundle.config']) {
    readySlots.add(slot)
    slotMounts.get(slot)()
  }
  const key = 'sidebar.panellist:notify-tray'
  assert.equal(registrations.has(key), false, 'hidden at startup')
  assert.ok(registrations.has('plugins.bundle.config:dsh-notify-tray'))
  value.showInSidebar = true
  onSettings()
  onSettings()
  const sidebar = registrations.get(key)
  assert.ok(registrations.has(`main:${sidebar.options.id}`), 'sidebar navigates to a registered main panel')
  assert.equal(sidebar.options.label(), '小鲸鱼通知站')
  currentLanguage = 'en'
  assert.equal(section.options.label(), 'Whale Notify Station')
  assert.equal(sidebar.options.label(), 'Whale Notify Station', 'sidebar follows live language changes')
  value.showInSidebar = false
  onSettings()
  assert.equal(registrations.has(key), false)
  assert.ok(registrations.has('main:notify-tray'), 'the open panel stays usable')
  assert.equal(registrations.get('settings.section:notify-tray'), section)
  assert.ok(registrations.has('plugins.bundle.config:dsh-notify-tray'))
  served = false
  syncSettings()
  assert.equal(onSettings, undefined)
  assert.equal(registrations.size, 0, 'disabling the host removes its settings and shortcuts')
  served = true
  syncSettings()
  assert.equal(registrations.size, 4, 're-enabling keeps the sidebar hidden')
  value.showInSidebar = true
  onSettings()
  assert.equal(registrations.size, 5, 'the sidebar can be restored after re-enabling')
  for (const dispose of disposers.reverse()) dispose()
  assert.equal(registrations.size, 0, 'client unload removes all entries')
  assert.equal(slotMounts.size, 0)
  assert.equal(syncSettings, undefined, 'client unload stops the host namespace watch')
})

test('update checks prefer the Cordis 4.3 service key and still work on older DSH windows', async () => {
  for (const key of ['remote:pluginManager', 'remote.pluginManager', 'property']) {
    const { ctx, entry, disposers } = readyCtx({})
    const lookups = []
    const manager = {
      listBundles: async () => ({ ok: true, value: [{ name: 'dsh-notify-tray', version: '0.1.19', update: 'registry' }] }),
      listVersions: async () => ({ ok: true, value: { status: 'listed', installed: '0.1.19', versions: [] } }),
    }
    ctx.get = name => {
      lookups.push(name)
      if (name === key) return manager
    }
    if (key === 'property') ctx.remote = { pluginManager: manager }
    loadClient().apply(ctx)
    const page = entry('settings.section').options.inject()
    await page.checkUpdate()
    assert.equal(page.hooks.notifyUpdate.getSnapshot().phase, 'current', key)
    assert.equal(lookups[0], 'remote:pluginManager')
    if (key === 'remote:pluginManager') assert.equal(lookups.length, 1)
    for (const dispose of disposers.reverse()) dispose()
  }
})

test('a host fault warns once and stays in Settings after dismissal, even when polling recovers', async () => {
  let respond
  let tick
  const notified = []
  class Notification {
    static permission = 'granted'
    constructor(title, options) { notified.push(options.body); this.close = () => {} }
  }
  const client = loadClient({
    setTimeout: fn => { tick = fn }, clearTimeout() {},
    fetch: async () => respond(), Notification, document: { hasFocus: () => false },
  })
  const { ctx, entry } = readyCtx({})
  const visited = []
  ctx.get = name => (name === 'pluginNavigation' ? { openBundle: id => visited.push(id) } : undefined)
  const healthy = () => ({ ok: true, status: 200, json: async () => ({ boot: 'a', seq: 0, events: [], focus: [] }) })
  const refused = status => () => ({ ok: false, status })
  const polls = async (answer, count) => {
    respond = answer
    for (let i = 0; i < count; i += 1) {
      tick()
      await new Promise(resolve => setImmediate(resolve))
    }
  }
  respond = refused(400)
  client.apply(ctx)
  await new Promise(resolve => setImmediate(resolve))
  const { options, Component } = entry('shell.overlay')
  const face = options.inject()
  const banner = () => render(React.createElement(Component, { ...face, t: key => key, useNotifyHealth: select => select(face.hooks.notifyHealth.getSnapshot()) }))
  const button = label => collect(banner()).find(node => node.type === 'button' && node.children.includes(label))

  await polls(refused(401), 8)
  await polls(() => { throw new Error('offline') }, 8)
  await polls(refused(400), 3)
  assert.equal(banner(), null, 'an expired sign-in, a stopped DSH or a short outage is not a plugin fault')
  assert.deepEqual(notified, [])
  await polls(refused(400), 1)
  assert.equal(banner().props.role, 'alert')
  const page = entry('settings.section')
  const pageAlert = () => collect(render(React.createElement(page.Component, pageProps(page.options.inject(), { t: key => key })))).some(node => node.props?.role === 'alert' && node.children.includes('broken_host'))
  assert.equal(pageAlert(), false, 'the banner already says it')

  button('brokenUpdate').props.onClick()
  assert.deepEqual(visited, ['dsh-notify-tray'])
  assert.equal(banner(), null)
  assert.equal(pageAlert(), true, 'the settings page keeps saying so after the banner is dismissed')
  await polls(healthy, 1)
  assert.equal(pageAlert(), true)
  await polls(refused(400), 8)
  await polls(() => ({ ok: true, status: 200, json: async () => ({ boot: 'a', seq: 0, events: [], focus: [], faults: ['events'] }) }), 3)
  assert.equal(banner(), null)
  assert.equal(notified.length, 1, 'the first fault is final')
})

/** Load a fresh window with a shared storage area and drive its normal notification poll. */
async function startCheck(storage, version, { missingOpen = false, response = {}, focused = false } = {}) {
  const sent = []
  const opened = []
  let tick
  let answer = response
  const client = loadClient({
    localStorage: storage, window: { __DSH_BOOT__: { release: { version } } },
    setTimeout: fn => { tick = fn }, clearTimeout() {},
    document: { hasFocus: () => focused },
    Notification: class {
      static permission = 'granted'
      constructor(title, options) { sent.push(options.body) }
    },
    fetch: async () => answer === 'error' ? { ok: false, status: 400 }
      : { ok: true, json: async () => ({ boot: 'a', seq: 0, events: [], focus: [], ...answer }) },
  })
  const { ctx, entry } = readyCtx({})
  ctx.uiWorkspace = missingOpen ? {} : { openSession: id => opened.push(id) }
  client.apply(ctx)
  const flush = () => new Promise(resolve => setImmediate(resolve))
  await flush()
  const read = entry('shell.overlay').options.inject().hooks.notifyHealth.getSnapshot
  const poll = async (next, count = 1) => {
    answer = next
    for (let i = 0; i < count; i++) {
      tick()
      await flush()
    }
  }
  return { sent, read, poll, opened }
}

function sharedStorage() {
  const values = new Map()
  return { getItem: k => values.get(k) ?? null, setItem: (k, v) => values.set(k, v) }
}

test('a passed window check skips same-version restarts while session clicks still work', async () => {
  const storage = sharedStorage()
  const first = await startCheck(storage, '9.0.0-rc.4')
  await first.poll('error', 6)
  assert.equal(first.read().broken, false)
  const again = await startCheck(storage, '9.0.0-rc.4', { missingOpen: true })
  assert.equal(again.read().broken, false)
  const working = await startCheck(storage, '9.0.0-rc.4', { response: 'error' })
  await working.poll('error', 6)
  assert.deepEqual(working.sent, [])
  await working.poll({ focus: ['S'] })
  assert.deepEqual(working.opened, ['S'])
  const changed = await startCheck(storage, '9.0.0-rc.5', { missingOpen: true })
  assert.equal(changed.read().kind, 'open')
  assert.equal(changed.sent.length, 1)
})

test('a failed window check survives a restart silently, and another DSH version checks again', async () => {
  const storage = sharedStorage()
  const first = await startCheck(storage, '9.0.0-rc.4', { response: 'error' })
  await first.poll('error', 4)
  assert.equal(first.read().kind, 'host')
  assert.equal(first.sent.length, 1)
  const again = await startCheck(storage, '9.0.0-rc.4', { missingOpen: true })
  assert.equal(again.read().kind, 'host')
  assert.equal(again.read().dismissed, true)
  await again.poll('error', 6)
  assert.deepEqual(again.sent, [])
  const changed = await startCheck(storage, '9.0.0-rc.3')
  assert.equal(changed.read().broken, false)
})

test('a later task fault is shown by only one window, even after the connection check passed', async () => {
  const storage = sharedStorage()
  const one = await startCheck(storage, '9.0.0')
  const two = await startCheck(storage, '9.0.0')
  for (const page of [one, two]) {
    await page.poll({ faults: ['events'] }, 3)
    assert.equal(page.read().kind, 'events')
  }
  assert.equal(one.sent.length, 1)
  assert.equal(one.read().dismissed, false)
  assert.equal(two.read().dismissed, true)
  assert.deepEqual(two.sent, [])
  const again = await startCheck(storage, '9.0.0')
  assert.equal(again.read().kind, 'events')
  assert.equal(again.read().dismissed, true)
  const focused = await startCheck(storage, '9.0.1', { focused: true, response: { faults: ['events'] } })
  assert.equal(focused.read().dismissed, false)
  assert.deepEqual(focused.sent, [], 'the banner is enough when in front')
  const window = await startCheck(storage, '9.0.2', { response: { faults: ['window'] } })
  assert.equal(window.read().dismissed, true)
  assert.deepEqual(window.sent, [], 'the desktop host already sent this notification')
})

test('unavailable browser storage only limits persistence', async () => {
  const storage = { getItem() { throw new Error('denied') }, setItem() { throw new Error('denied') } }
  const page = await startCheck(storage, '9.0.0-rc.4', { missingOpen: true })
  await page.poll('error', 6)
  assert.equal(page.sent.length, 1)
  assert.equal(page.read().kind, 'open')
})

test('a DSH that can no longer open sessions is reported at once', () => {
  const client = loadClient()
  const { ctx, entry } = readyCtx({})
  ctx.uiWorkspace = {}
  client.apply(ctx)
  assert.equal(entry('shell.overlay').options.inject().hooks.notifyHealth.getSnapshot().kind, 'open')
})

test('a page served in place of the route is a fault, but a DSH no newer than the verified one is never checked', async () => {
  for (const [version, kind] of [['9.9.9', 'host'], ['0.4.0-rc.2', undefined], ['0.3.0-rc.5', undefined], ['0.2.2-rc.5', undefined]]) {
    let tick
    const client = loadClient({
      window: { __DSH_BOOT__: { release: { version } } }, setTimeout: fn => { tick = fn }, clearTimeout() {},
      fetch: async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('<!doctype html>') } }),
    })
    const { ctx, entry } = readyCtx({})
    client.apply(ctx)
    for (let i = 0; i < 6; i += 1) {
      await new Promise(resolve => setImmediate(resolve))
      tick()
    }
    assert.equal(entry('shell.overlay').options.inject().hooks.notifyHealth.getSnapshot().kind, kind, version)
  }
})
