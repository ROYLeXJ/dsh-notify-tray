import assert from 'node:assert/strict'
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

test('DSH Settings and the sidebar shortcut edit the same whale preferences', async () => {
  let factory
  const sandbox = { window: { __ModuleLoader__: { load: ({ factory: f }) => { factory = f } } }, console, fetch: () => Promise.reject(new Error('offline')), setTimeout, clearTimeout, localStorage: { getItem: () => null, setItem() {} } }
  vm.runInNewContext(readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8'), sandbox)
  const client = factory(name => ({ react: React, '@deepseek-ai/dsh-client-ui-primitives': ui })[name])

  const registrations = []
  const disposers = []
  const dictionaries = {}
  const values = { notifyCompleted: true, notifyChoice: true, notifyInput: false, notifyApproval: true, notifyFailed: true, suppressWhenFocused: true, sound: true, tray: true, showSpendInTitle: false, channel: 'auto', titleStyle: 'text', spendSource: 'auto', currency: 'CNY', errorHoldMinutes: 10, balancePollMinutes: 5, priceSource: 'auto', customPriceCurrency: 'CNY', exchangeRate: 7.2, planProvider: 'none', planId: '', planPeriod: 'month', planCurrency: 'CNY', planAutoQuota: true, quotaPollMinutes: 10 }
  const cctx = {
    uiWorkspace: { openSession() {} },
    sessions: { list: { getSnapshot: () => ({ byId: {} }) } },
    effect: fn => { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose) },
    locale: { register: (ns, dict) => { dictionaries[ns] = dict; return () => {} }, bind: ns => key => dictionaries[ns]?.zh?.[key] ?? `?${key}` },
    configForms: { get: () => ({ getSnapshot: () => ({ status: 'ready', writable: true, value: values }), subscribe: () => () => {} }), whileServed: (_ns, fn) => fn() },
    slots: { inject: (_name, fn) => fn(), register: (options, Component) => { registrations.push({ options, Component }); return () => {} } },
  }
  client.apply(cctx)

  const entry = name => registrations.find(r => r.options.name === name)
  const { options, Component } = entry('settings.section')
  const main = entry('main')
  assert.equal(options.id, entry('settings.section.icon').options.id)
  assert.equal(options.label(), '小鲸鱼通知站')
  assert.equal(entry('settings.section.icon').Component({ size: 18 }).props.width, 18)
  const face = options.inject()
  const t = cctx.locale.bind(options.locale)
  let closed = 0
  const props = { t, close: () => closed++, useNotifyTray: select => select(face.hooks.notifyTray.getSnapshot()), useNotifyUpdate: select => select(face.hooks.notifyUpdate.getSnapshot()), ...face }
  assert.equal(main.options.inject().hooks.notifyTray, face.hooks.notifyTray)
  const mainIds = collect(render(main.Component({ ...props, close: undefined }))).map(node => node.props.id).filter(Boolean)
  const sectionIds = collect(render(Component(props))).map(node => node.props.id).filter(Boolean)
  assert.ok(sectionIds.length > 0 && sectionIds.every(id => !mainIds.includes(id)))

  assert.ok(JSON.stringify(render(Component(props))).includes(dictionaries[options.locale].zh.summary))
  // Folded: the first screen is the five notify checkboxes, sound, the whale, its label and the plan picker.
  const count = (nodes, type) => nodes.filter(n => n.type === type).length
  let nodes = collect(render(Component(props)))
  const mascot = nodes.find(n => n.type === 'img' && n.props.className === 'dnt-mascot-sprite')
  assert.equal(mascot.props.src, 'notify-tray/mascot?v=peeking-2', 'header uses the upper-body peeking sprite, not the cropped package icon')
  assert.equal(mascot.props.draggable, false)
  assert.equal(count(nodes, 'SettingsForm'), 0, 'no manual-save footer or discard-on-unmount wrapper')
  assert.ok(nodes.some(n => n.type === 'h2' && n.children.includes('版本更新')))
  assert.equal(count(nodes, 'Checkbox'), 5, 'five notify checkboxes in one row')
  assert.equal(count(nodes, 'Switch'), 2, 'sound + tray')
  assert.equal(count(nodes, 'SegmentedControl'), 1, 'menu-bar label style')
  assert.equal(count(nodes, 'SettingsValueField'), 0, 'no value fields on the first screen')
  assert.equal(count(nodes, 'select'), 1, 'provider picker')
  assert.ok(nodes.every(n => !JSON.stringify(n.props).includes('"?')), 'every label has a translation')
  const input = nodes.find(n => n.type === 'Checkbox' && n.props.label === dictionaries[options.locale].zh.notifyInput)
  assert.equal(input.props.checked, false)
  input.props.onChange(true)
  assert.equal(main.options.inject().hooks.notifyTray.getSnapshot().fields.notifyInput.text, 'on')
  // Unfolded: every other option is still there.
  client.__settingsLive.open.advanced = true
  nodes = collect(render(Component(props)))
  assert.equal(count(nodes, 'Switch'), 4, 'plus quiet-while-focused + spend in title')
  assert.equal(count(nodes, 'SegmentedControl'), 6, 'plus channel, spend source, currency, price source, custom currency')
  assert.equal(count(nodes, 'SettingsValueField'), 6, 'failure hold, balance poll, three custom prices, exchange rate')
  assert.ok(nodes.every(n => !JSON.stringify(n.props).includes('"?')), 'every label has a translation')
  client.__settingsLive.open.advanced = false
  const sound = nodes.find(n => n.type === 'Switch' && n.props.label === dictionaries[options.locale].zh.sound)
  assert.equal(sound.props.checked, true)
  sound.props.onChange(false)
  assert.equal(face.hooks.notifyTray.getSnapshot().fields.sound.text, 'off')
  assert.equal(face.hooks.notifyTray.getSnapshot().dirty, true)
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
  let factory
  const catalog = { providers: [{ id: 'kimi', name: 'Kimi', keyEnv: 'KIMI_API_KEY', pricingUrl: 'https://k/price', consoleUrl: 'https://k/console', quota: { kind: 'kimi-usage', url: 'https://api.kimi.com/coding/v1/usages' }, prices: [], plans: [{ id: 'allegro', name: 'Kimi Code · Allegro', price: 199, currency: 'CNY', period: 'month', quotaText: '每 5 小时 ≈ 1000 次' }] }] }
  const state = { pricing: { provider: 'kimi-coding', model: 'kimi-for-coding', name: 'Kimi For Coding', listed: { input: 0.95, cacheRead: 0.19, cacheWrite: 0, output: 4, currency: 'USD' }, effective: { input: 6.84, cacheRead: 1.37, output: 28.8, currency: 'CNY', source: 'catalog' } }, plan: { canFetch: true, fetchKind: 'kimi-usage', fetchUrl: 'https://api.kimi.com/coding/v1/usages', apiKeyEnv: 'KIMI_API_KEY', lines: ['额度 剩余 680 / 1000'], fetch: { ok: true, at: Date.now() }, remaining: '68%', remainingSource: 'api' }, catalogLoaded: true }
  const sandbox = {
    window: { __ModuleLoader__: { load: ({ factory: f }) => { factory = f } } }, console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {},
    localStorage: { getItem: () => null, setItem() {} },
    fetch: url => Promise.resolve({ ok: true, json: () => Promise.resolve(url.startsWith('notify-tray/catalog') ? catalog : { ...state, boot: 'b', seq: 0, focus: [], events: [] }) }),
  }
  vm.runInNewContext(readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8'), sandbox)
  const client = factory(name => ({ react: React, '@deepseek-ai/dsh-client-ui-primitives': ui })[name])
  const registrations = []
  const disposers = []
  const dictionaries = {}
  const values = { planProvider: 'kimi', planId: '', planPeriod: 'month', planCurrency: 'CNY', planAutoQuota: true, quotaPollMinutes: 10, priceSource: 'auto', customPriceCurrency: 'CNY', exchangeRate: 7.2, channel: 'auto', titleStyle: 'text', spendSource: 'auto', currency: 'CNY', errorHoldMinutes: 10, balancePollMinutes: 5 }
  const cctx = {
    uiWorkspace: { openSession() {} },
    sessions: { list: { getSnapshot: () => ({ byId: {} }) } },
    effect: fn => { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose) },
    locale: { register: (ns, dict) => { dictionaries[ns] = dict; return () => {} }, bind: ns => key => dictionaries[ns]?.zh?.[key] ?? `?${key}` },
    configForms: { get: () => ({ getSnapshot: () => ({ status: 'ready', writable: true, value: values }), subscribe: () => () => {} }), whileServed: (_ns, fn) => fn() },
    slots: { inject: (_name, fn) => fn(), register: (options, Component) => { registrations.push({ options, Component }); return () => {} } },
  }
  client.apply(cctx)
  const { options, Component } = registrations.find(r => r.options.name === 'main')
  assert.equal(options.name, 'main')
  const face = options.inject()
  const t = cctx.locale.bind(options.locale)
  const props = { t, view: 'page', useNotifyTray: select => select(face.hooks.notifyTray.getSnapshot()), useNotifyUpdate: select => select(face.hooks.notifyUpdate.getSnapshot()), ...face }
  // The page loads these from useEffect, which the React stub never runs.
  client.__settingsLive.loadCatalog()
  await client.__settingsLive.loadState()
  await new Promise(resolve => setTimeout(resolve, 0))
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
  chooseProvider('kimi')
  assert.equal(fields().planApiKeyEnv.text, 'KIMI_API_KEY')
  assert.equal(fields().planQuotaUrl.text, '')
  // "Copy listed price" stages the custom price in the listed currency.
  const copy = nodes.find(n => n.type === 'button' && n.children.includes(dictionaries[options.locale].zh.fillCustom))
  copy.props.onClick()
  assert.equal(fields().customInput.text, '0.95')
  assert.equal(fields().customPriceCurrency.text, 'USD')
  client.__settingsLive.open.advanced = false
  client.__settingsLive.open.plan = false
  for (const dispose of disposers) dispose()
})

/** Mount the page with the host reporting `platform`, and return what it renders. */
async function renderFor(platform, navigatorPlatform) {
  let factory
  const sandbox = {
    window: { __ModuleLoader__: { load: ({ factory: f }) => { factory = f } }, navigator: navigatorPlatform ? { platform: navigatorPlatform } : undefined },
    console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {},
    localStorage: { getItem: () => null, setItem() {} },
    fetch: url => (platform === undefined
      ? Promise.reject(new Error('offline'))
      : Promise.resolve({ ok: true, json: () => Promise.resolve(url.startsWith('notify-tray/catalog') ? { providers: [] } : { platform, boot: 'b', seq: 0, focus: [], events: [] }) })),
  }
  vm.runInNewContext(readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8'), sandbox)
  const client = factory(name => ({ react: React, '@deepseek-ai/dsh-client-ui-primitives': ui })[name])
  const registrations = []
  const dictionaries = {}
  const values = { tray: true, sound: true, channel: 'auto', titleStyle: 'text', spendSource: 'auto', currency: 'CNY', errorHoldMinutes: 10, planProvider: 'none' }
  client.apply({
    uiWorkspace: { openSession() {} },
    sessions: { list: { getSnapshot: () => ({ byId: {} }) } },
    effect: fn => { fn() },
    locale: { register: (ns, dict) => { dictionaries[ns] = dict; return () => {} }, bind: ns => key => dictionaries[ns]?.zh?.[key] ?? `?${key}` },
    configForms: { get: () => ({ getSnapshot: () => ({ status: 'ready', writable: true, value: values }), subscribe: () => () => {} }), whileServed: (_ns, fn) => fn() },
    slots: { inject: (_name, fn) => fn(), register: (options, Component) => { registrations.push({ options, Component }); return () => {} } },
  })
  if (platform !== undefined) await client.__settingsLive.loadState()
  const { options, Component } = registrations.find(r => r.options.name === 'settings.section')
  const face = options.inject()
  const zh = dictionaries[options.locale].zh
  const props = { t: key => zh[key] ?? `?${key}`, view: 'page', useNotifyTray: select => select(face.hooks.notifyTray.getSnapshot()), useNotifyUpdate: select => select(face.hooks.notifyUpdate.getSnapshot()), ...face }
  // Platform checks look at every option, folded or not.
  client.__settingsLive.open.advanced = true
  const nodes = collect(render(Component(props)))
  const labels = nodes.filter(n => n.type === 'Switch' || n.type === 'SegmentedControl' || n.type === 'SettingsValueField').map(n => n.props.label)
  const texts = JSON.stringify(nodes.map(n => [n.props.hint, ...n.children.filter(c => typeof c === 'string')]))
  return { zh, labels, texts, summary: nodes.find(n => n.type === 'p').children[0], platform: client.__settingsLive.currentPlatform() }
}

test('settings page on Windows: no status-bar section at all', async () => {
  const { zh, labels, texts, summary, platform } = await renderFor('win32')
  assert.equal(platform, 'win32')
  for (const key of ['tray', 'titleStyle', 'showSpendInTitle', 'errorHoldMinutes']) assert.ok(!labels.includes(zh[key]), `${key} hidden`)
  assert.ok(!texts.includes(zh.sectionTray), 'no status-bar section title')
  assert.ok(labels.includes(zh.sound) && texts.includes(zh.soundHint_win32), 'sound explained for Windows')
  assert.equal(summary, zh.summary_win32)
  assert.ok(!summary.includes('状态栏里显示什么'))
})

test('settings page on Linux: tray toggle and failure hold, no menu-bar label options', async () => {
  const { zh, labels, texts } = await renderFor('linux')
  assert.ok(labels.includes(zh.tray) && texts.includes(zh.trayHint_linux))
  assert.ok(labels.includes(zh.errorHoldMinutes_linux))
  assert.ok(!labels.includes(zh.titleStyle) && !labels.includes(zh.showSpendInTitle))
})

test('settings page on macOS: the whole status-bar section', async () => {
  const { zh, labels, texts } = await renderFor('darwin')
  for (const key of ['tray', 'titleStyle', 'showSpendInTitle', 'errorHoldMinutes']) assert.ok(labels.includes(zh[key]), `${key} shown`)
  assert.ok(texts.includes(zh.soundHint_darwin))
})

test('settings page guesses the OS from the browser until the host answers', async () => {
  assert.equal((await renderFor(undefined, 'Win32')).platform, 'win32')
  assert.equal((await renderFor(undefined, 'MacIntel')).platform, 'darwin')
  assert.equal((await renderFor(undefined, 'Linux x86_64')).platform, 'linux')
  const unknown = await renderFor(undefined)
  assert.equal(unknown.platform, undefined)
  assert.ok(unknown.labels.includes(unknown.zh.titleStyle), 'unknown OS shows everything')
})

test('host: no status-bar whale on Windows', async () => {
  const { TRAY_PLATFORMS } = await import('../lib/index.js')
  assert.equal(TRAY_PLATFORMS.has('win32'), false)
  assert.ok(TRAY_PLATFORMS.has('darwin') && TRAY_PLATFORMS.has('linux'))
})

test('settings entries follow slot availability, language and host enablement', () => {
  let factory
  const registrations = new Map()
  const dictionaries = {}
  const disposers = []
  const readySlots = new Set(['settings.section', 'settings.section.icon'])
  const slotMounts = new Map()
  let syncSettings
  let served = false
  let currentLanguage = 'zh'
  let namespace
  const ctx = {
    uiWorkspace: { openSession() {} },
    sessions: { list: { getSnapshot: () => ({ byId: {} }) } },
    effect: fn => { const dispose = fn(); if (dispose) disposers.push(dispose) },
    locale: {
      register: (ns, dict) => { dictionaries[ns] = dict; return () => { delete dictionaries[ns] } },
      bind: ns => key => dictionaries[ns][currentLanguage][key],
    },
    configForms: {
      get: ns => { namespace = ns; return { getSnapshot: () => ({ value: {}, status: 'ready', writable: true }) } },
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
  vm.runInNewContext(readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8'), {
    window: { __ModuleLoader__: { load: module => { factory = module.factory } } },
    console, fetch: () => Promise.reject(new Error('offline')), setTimeout, clearTimeout,
    localStorage: { getItem: () => null, setItem() {} },
  })
  const client = factory(name => ({ react: React, '@deepseek-ai/dsh-client-ui-primitives': ui })[name])
  client.apply(ctx)
  assert.equal(namespace, 'notify-tray', 'existing saved settings namespace is reused')
  assert.equal(registrations.size, 0, 'host settings not served')
  served = true
  syncSettings()
  const section = registrations.get('settings.section:notify-tray')
  assert.equal(section.options.label(), '小鲸鱼通知站', 'settings can open before the main sidebar mounts')
  assert.equal(registrations.size, 2)
  for (const slot of ['main', 'sidebar.panellist']) {
    readySlots.add(slot)
    slotMounts.get(slot)()
  }
  const sidebar = registrations.get('sidebar.panellist:notify-tray')
  assert.ok(registrations.has(`main:${sidebar.options.id}`), 'sidebar navigates to a registered main panel')
  assert.equal(sidebar.options.label(), '小鲸鱼通知站')
  currentLanguage = 'en'
  assert.equal(section.options.label(), 'Whale Notify Station')
  assert.equal(sidebar.options.label(), 'Whale Notify Station', 'sidebar follows live language changes')
  served = false
  syncSettings()
  assert.equal(registrations.size, 0, 'disabling the host removes its settings and shortcuts')
  served = true
  syncSettings()
  assert.equal(registrations.size, 4, 're-enabling restores each entry once')
  for (const dispose of disposers.reverse()) dispose()
  assert.equal(registrations.size, 0, 'client unload removes all entries')
  assert.equal(slotMounts.size, 0)
  assert.equal(syncSettings, undefined, 'client unload stops the host namespace watch')
})
