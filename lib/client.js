// dsh-notify-tray, browser half (hand-written in DSH's client module format,
// so no build step is needed).
//
// The window reports its visible session, opens explicit clicks, and shows notices for macOS hosts.
window.__ModuleLoader__.load({
  id: 'dsh-notify-tray',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    var ROUTE = 'notify-tray/state'
    var POLL_MS = 2000
    var SEEN_KEY = 'dsh-notify-tray:seen'

    function mainSessionId(sessions) {
      try {
        var byId = sessions.list.getSnapshot().byId
        for (var id in byId) {
          var row = byId[id]
          if (row && row.retainedBy && (row.retainedBy.mainView || 0) > 0) return row.id
        }
      } catch (e) {}
      return undefined
    }

    /** Failed polls in a row (two seconds apart) before the window says so: long enough for a restarting host. */
    var FAULT_POLLS = 5

    /**
     * The newest DSH version this plugin was run on and found working: only newer
     * ones are checked. This and the function below repeat lib/host/health.js,
     * because a broken host cannot pass them on.
     */
    var VERIFIED_DSH = '0.4.0-rc.2'

    function newerThanVerified(version) {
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

    /** The DSH version that served this page, from its boot graph. */
    function dshVersion() {
      var graph = window.__DSH_BOOT__
      return graph && graph.release ? graph.release.version : undefined
    }

    // Keep the first verdict even if the host never answers. A later report
    // from the host's own task check is independent of a good window connection.
    var HEALTH_KEY = 'dsh-notify-tray:health'
    var RESULTS = ['ok', 'host', 'events', 'window', 'open', 'page']

    function createHealth() {
      var version = dshVersion()
      var enabled = newerThanVerified(version)
      var remember = enabled && /^\d+\.\d+\.\d+/u.test(version)
      function read() {
        if (!remember) return
        try {
          var entry = JSON.parse(localStorage.getItem(HEALTH_KEY))
          if (entry && entry.version === version && RESULTS.includes(entry.result)) return entry.result
        } catch (e) {}
      }
      var saved = read()
      var failures = 0
      var kind = saved === 'ok' ? undefined : saved
      var snapshot = { broken: Boolean(kind), kind: kind, dismissed: Boolean(kind) }
      var listeners = new Set()
      function publish(next) {
        snapshot = next
        listeners.forEach(function (fn) { fn() })
      }
      var health = {
        store: {
          getSnapshot: function () { return snapshot },
          subscribe: function (fn) { listeners.add(fn); return function () { listeners.delete(fn) } },
        },
        checking: enabled && !saved,
        onFault: undefined,
        finish: function (result) {
          if (!enabled || snapshot.broken) return
          health.checking = false
          // Another window may have finished first. Never overwrite its fault
          // with a pass, or repeat the host's own missing-window notification.
          var previous = read()
          if (previous === 'ok' && result !== 'events' && result !== 'window') return
          var recorded = previous && previous !== 'ok'
          if (recorded) result = previous
          else if (remember && result !== previous) {
            try { localStorage.setItem(HEALTH_KEY, JSON.stringify({ version: version, result: result })) } catch (e) {}
          }
          if (result === 'ok') return
          var silent = Boolean(recorded) || result === 'window'
          publish({ broken: true, kind: result, dismissed: silent })
          if (!silent && health.onFault) health.onFault(result)
        },
        failed: function () {
          if (health.checking && ++failures >= FAULT_POLLS) health.finish('host')
        },
        dismiss: function () { publish(Object.assign({}, snapshot, { dismissed: true })) },
      }
      return health
    }

    // Settings entries mount when their slots and the host namespace are ready.
    var inject = ['uiWorkspace', 'sessions', 'slots', 'locale', 'configForms']

    // ------------------------------------------------------------------------
    // Settings and the main sidebar share a form over the `notify-tray`
    // settings namespace (the `.volatile()` fields of
    // lib/index.js Config, served by @deepseek-ai/dsh-settings), grouped into
    // sections with toggles, segmented choices and number fields, saved automatically.
    // Plain React.createElement, so no build step is needed.
    // ------------------------------------------------------------------------
    function mountSettingsPage(ctx, require, health) {
      const React = require('react')
      const ui = require('@deepseek-ai/dsh-client-ui-primitives')
      const h = React.createElement

      /** Settings namespace = this plugin's profile entry id (cordis.patch.yml). */
      const NS = 'notify-tray'
      /** Dictionary namespace owned by this page. */
      const LOCALE_NS = 'notify-tray.settings'
      /** The sidebar id and main slot key must match for layout navigation. */
      const PANEL_ID = 'notify-tray'
      const CATALOG_ROUTE = 'notify-tray/catalog'
      const REFRESH_ROUTE = 'notify-tray/refresh'
      const TRAY_ROUTE = 'notify-tray/tray'
      // DSH serves package assets with immutable caching. Keep the content revision in each filename.
      const bellIcon = require.asset?.('plugins/dsh-notify-tray/assets/bell-3f4f7b4c6bcd.svg')
      const peekIcon = require.asset?.('plugins/dsh-notify-tray/assets/mascot-peeking-27956d226e9c.webp')
      /** How often the page re-reads the host's live state (current model, plan quota). */
      const LIVE_MS = 5000

      // ---- which OS this is --------------------------------------------------------
      // The host reports `process.platform` in its state (authoritative: with
      // `dsh web` the browser may run elsewhere); until that arrives the
      // browser's own platform is the guess. Each OS only gets what it has:
      // Windows has no status bar, so no status-bar section at all; only the
      // macOS menu bar shows text beside the whale.
      function normalizePlatform(p) {
        if (p === 'darwin' || p === 'win32') return p
        if (p === 'linux' || p === 'freebsd' || p === 'openbsd') return 'linux'
        return undefined
      }
      function guessPlatform() {
        try {
          const nav = window.navigator || {}
          const text = String((nav.userAgentData && nav.userAgentData.platform) || nav.platform || nav.userAgent || '')
          // Mac first: "Darwin" contains "win".
          if (/mac|iphone|ipad|darwin/iu.test(text)) return 'darwin'
          if (/win/iu.test(text)) return 'win32'
          if (/linux|x11|bsd|cros/iu.test(text)) return 'linux'
        } catch (e) {}
        return undefined
      }
      /** What each OS shows; an unknown OS shows everything. */
      const FEATURES = {
        darwin: { tray: true, menuBarTitle: true },
        linux: { tray: true, menuBarTitle: false },
        win32: { tray: false, menuBarTitle: false },
      }
      const ALL_FEATURES = { tray: true, menuBarTitle: true }
      /** A translator that prefers `<key>_<platform>` when this page defines one. */
      function platformT(t, platform) {
        if (!platform) return t
        return key => (zh[`${key}_${platform}`] !== undefined ? t(`${key}_${platform}`) : t(key))
      }

      // ---- copy ----------------------------------------------------------------------------
      // Keep these short: the page follows DSH's own settings, a label per row and
      // a hint only where the control cannot speak for itself.
      const zh = {
        title: '小鲸鱼通知站',
        subtitle: '任务通知、状态栏与花费',
        subtitle_win32: '任务通知与花费',
        appearance: '外观',
        showInSidebar: '在左侧边栏显示',
        showInSidebarHint: '关闭后仅隐藏入口，可在「设置 → 小鲸鱼通知站」恢复。',
        animatedIcon: '动态探头图标',
        animatedIconHint: '默认显示铃铛，开启后小鲸鱼探头。',
        saved: '已保存',
        saving: '保存中…',
        pendingSave: '待保存',
        fixSettings: '请修正输入',
        saveFailed: '保存失败，修改已保留',
        retrySave: '重试',
        readOnly: '当前设置为只读',
        unavailable: '插件尚未就绪',
        invalidNumber: '请输入有效数字',
        overridden: '已修改',
        reset: '恢复默认',
        layout: '排列',
        layout_combined: '一起显示',
        layout_modules: '按模块显示',

        version: '版本',
        checkUpdate: '检查更新',
        openPluginUpdate: '更新',
        update_checking: '检查中…',
        update_available: '有新版本',
        update_current: '已是最新',
        update_blocked: '暂无兼容版本',
        update_unavailable: '请在「插件」页更新',
        update_manual: '请在「插件 → 小鲸鱼通知站」更新',
        update_local: '本地安装，不支持在线更新',
        update_opening: '正在打开…',
        update_error: '检查失败',
        updateSaveFirst: '请先保存设置',
        brokenTitle: '🐳 小鲸鱼通知站异常',
        broken_host: '后台无响应，通知、点击跳转和花费可能已失效。',
        broken_events: '任务状态接收不全，通知和状态显示可能不准确。',
        broken_open: '无法打开会话，点击通知或状态栏任务不会跳转。',
        broken_page: '设置页无法显示。',
        broken_window: 'DSH 窗口未连接，通知和点击跳转可能不可用。',
        lastCheck: '上次自检',
        brokenHint: '请更新兼容版本，暂无更新可稍后再看。',
        brokenUpdate: '检查更新',
        brokenDismiss: '知道了',

        notify: '通知',
        notifyWhen: '通知时机',
        notifyCompleted: '完成',
        notifyFailed: '失败',
        notifyApproval: '待批准',
        notifyChoice: '待选择',
        notifyInput: '待输入',
        sound: '提示音',
        moduleOff: '已关闭，可在上方卡片开启',

        tray: '状态栏小鲸鱼',
        trayHint_linux: '在系统托盘查看状态，GNOME 需 AppIndicator',
        titleStyle: '图标旁显示',
        titleText: '文字',
        titleCount: '数字',
        titleIcon: '无',
        titleStyleHint_text: '🐳 待处理 1',
        titleStyleHint_count: '🐳 1',
        titleStyleHint_icon: '🐳',
        trayHiddenNote: '图标已隐藏',
        trayFailedNote: '图标启动失败',
        trayShowAgain: '重新显示',
        trayRetry: '重试',
        trayShowing: '处理中…',

        spend: '花费与套餐',
        today: '今日花费',
        spendNone: '暂无记录',
        currentModelNone: '暂无模型请求',
        perMillion: '每百万 token',
        offPeakNow: '闲时半价',
        noListedPrice: '暂无目录价',
        catalogOff: '未找到 DSH 模型目录，使用内置价',
        myPlan: '当前套餐',
        planProvider: '平台',
        planId: '套餐',
        providerNone: '未设置',
        providerCustom: '自定义',
        planCustom: '其他',
        pricingPage: '定价',
        consolePage: '用量',
        quota: '剩余额度',
        quotaUnsupported: '该平台不支持自动查询',
        quotaCustom: '在高级设置填写查询地址',
        refreshNow: '刷新',
        refreshing: '刷新中…',
        updatedAt: '更新',
        fetchFailed: '查询失败',
        attemptSkipped: '已跳过',
        attemptFailed: '失败',
        noFetchYet: '尚未查询',
        resetsAt: '重置',
        remainingShort: '剩余',
        planDetails: '套餐详情',
        planApiKeyEnv: 'API 密钥名称',
        planApiKeyEnvHint: '只填 DSH「模型」密钥名或环境变量名',
        planName: '名称',
        planPrice: '价格',
        planPeriod: '计费周期',
        periodMonth: '月',
        periodYear: '年',
        periodWeek: '周',
        periodOnce: '一次性',
        periodFree: '按量',
        planCurrency: '币种',
        planQuota: '额度说明',
        planBalance: '余额',
        planRemaining: '剩余额度',
        planResetAt: '重置时间',

        advanced: '高级设置',
        advancedChanged: '已修改 {n} 项',
        groupSpend: '花费',
        groupPrice: '自定义单价 · 每百万 token',
        groupQuota: '额度查询',
        suppressWhenFocused: '当前会话不提醒',
        showSpendInTitle: '图标旁显示花费',
        errorHoldMinutes: '失败标记保留时长',
        errorHoldMinutesHint: '单位为分钟，0 表示不保留',
        spendSource: '花费来源',
        spendAuto: '自动',
        spendBalance: '余额变化',
        spendEstimate: '单价估算',
        currency: '显示币种',
        balancePollMinutes: '余额刷新分钟数',
        priceSource: '单价来源',
        priceAuto: '自动',
        priceCatalog: '目录',
        priceCustom: '自定义',
        fillCustom: '填入目录价',
        customInput: '输入',
        customCacheRead: '缓存命中',
        customOutput: '输出',
        customPriceCurrency: '单价币种',
        exchangeRate: '美元汇率',
        planAutoQuota: '自动刷新额度',
        quotaPollMinutes: '额度刷新分钟数',
        planQuotaUrl: '查询地址',

        srcTable: '价格表',
        srcCustom: '自定义',
        srcCatalog: '目录价',
        srcStatic: '内置价',
        srcModelsDev: 'models.dev',
      }
      const en = {
        title: 'Whale Notify Station',
        subtitle: 'Task notifications, status bar, and spend',
        subtitle_win32: 'Task notifications and spend',
        appearance: 'Appearance',
        showInSidebar: 'Show in left sidebar',
        showInSidebarHint: 'Hides the shortcut only. Restore in Settings → Whale Notify Station.',
        animatedIcon: 'Animated peek icon',
        animatedIconHint: 'Shows a bell by default, or a peeking little whale when on.',
        saved: 'Saved',
        saving: 'Saving…',
        pendingSave: 'Unsaved',
        fixSettings: 'Fix invalid input',
        saveFailed: 'Save failed, changes kept',
        retrySave: 'Retry',
        readOnly: 'Settings are read-only',
        unavailable: 'Plugin is not ready yet',
        invalidNumber: 'Enter a valid number',
        overridden: 'Changed',
        reset: 'Reset',
        layout: 'Layout',
        layout_combined: 'Show all',
        layout_modules: 'By module',

        version: 'Version',
        checkUpdate: 'Check for updates',
        openPluginUpdate: 'Update',
        update_checking: 'Checking…',
        update_available: 'Update available',
        update_current: 'Up to date',
        update_blocked: 'No compatible update',
        update_unavailable: 'Update in Plugins',
        update_manual: 'Update in Plugins → Whale Notify Station',
        update_local: 'Local install, online updates unavailable',
        update_opening: 'Opening…',
        update_error: 'Check failed',
        updateSaveFirst: 'Save settings first',
        brokenTitle: '🐳 Whale Notify Station isn\'t working',
        broken_host: 'Host unresponsive. Notifications, click-to-open, and spend may not work.',
        broken_events: 'Task states incomplete. Notifications and status may be inaccurate.',
        broken_open: 'Cannot open sessions. Clicking notifications or status bar tasks won\'t open them.',
        broken_page: 'Cannot display the settings page.',
        broken_window: 'DSH window not connected. Notifications and click-to-open may not work.',
        lastCheck: 'Last self-check',
        brokenHint: 'Update to a compatible version, or check back later.',
        brokenUpdate: 'Check for updates',
        brokenDismiss: 'Dismiss',

        notify: 'Notifications',
        notifyWhen: 'Notify on',
        notifyCompleted: 'Done',
        notifyFailed: 'Failed',
        notifyApproval: 'Approval',
        notifyChoice: 'Choice',
        notifyInput: 'Input',
        sound: 'Sound',
        moduleOff: 'Off. Enable in the card above.',

        tray: 'Status-bar whale',
        trayHint_linux: 'Show status in system tray. GNOME needs AppIndicator.',
        titleStyle: 'Beside icon',
        titleText: 'Text',
        titleCount: 'Count',
        titleIcon: 'None',
        titleStyleHint_text: '🐳 待处理 1',
        titleStyleHint_count: '🐳 1',
        titleStyleHint_icon: '🐳',
        trayHiddenNote: 'Icon hidden',
        trayFailedNote: 'Icon failed to start',
        trayShowAgain: 'Show again',
        trayRetry: 'Retry',
        trayShowing: 'Working…',

        spend: 'Spend & plan',
        today: 'Today\'s spend',
        spendNone: 'No spend yet',
        currentModelNone: 'No model requests yet',
        perMillion: 'per 1M tokens',
        offPeakNow: 'off-peak half price',
        noListedPrice: 'No catalog price',
        catalogOff: 'DSH model catalog not found. Using built-in prices.',
        myPlan: 'Current plan',
        planProvider: 'Provider',
        planId: 'Plan',
        providerNone: 'None',
        providerCustom: 'Custom',
        planCustom: 'Other',
        pricingPage: 'Pricing',
        consolePage: 'Usage',
        quota: 'Remaining quota',
        quotaUnsupported: 'Not supported by this provider',
        quotaCustom: 'Set quota URL in Advanced',
        refreshNow: 'Refresh',
        refreshing: 'Refreshing…',
        updatedAt: 'updated',
        fetchFailed: 'Fetch failed',
        attemptSkipped: 'skipped',
        attemptFailed: 'failed',
        noFetchYet: 'Not fetched yet',
        resetsAt: 'resets',
        remainingShort: 'Remaining',
        planDetails: 'Plan details',
        planApiKeyEnv: 'API key name',
        planApiKeyEnvHint: 'Only enter a DSH Models key name or env variable name',
        planName: 'Name',
        planPrice: 'Price',
        planPeriod: 'Billing cycle',
        periodMonth: 'Month',
        periodYear: 'Year',
        periodWeek: 'Week',
        periodOnce: 'Once',
        periodFree: 'Usage',
        planCurrency: 'Currency',
        planQuota: 'Quota',
        planBalance: 'Balance',
        planRemaining: 'Remaining',
        planResetAt: 'Reset time',

        advanced: 'Advanced',
        advancedChanged: '{n} changed',
        groupSpend: 'Spend',
        groupPrice: 'Custom prices · per 1M tokens',
        groupQuota: 'Quota',
        suppressWhenFocused: 'Mute focused session',
        showSpendInTitle: 'Show daily spend beside icon',
        errorHoldMinutes: 'Failure mark duration',
        errorHoldMinutesHint: 'In minutes, 0 to disable',
        spendSource: 'Spend source',
        spendAuto: 'Auto',
        spendBalance: 'Balance',
        spendEstimate: 'Estimate',
        currency: 'Currency',
        balancePollMinutes: 'Balance refresh (min)',
        priceSource: 'Price source',
        priceAuto: 'Auto',
        priceCatalog: 'Catalog',
        priceCustom: 'Custom',
        fillCustom: 'Use catalog price',
        customInput: 'Input',
        customCacheRead: 'Cache hit',
        customOutput: 'Output',
        customPriceCurrency: 'Price currency',
        exchangeRate: 'USD rate',
        planAutoQuota: 'Auto-refresh quota',
        quotaPollMinutes: 'Quota refresh (min)',
        planQuotaUrl: 'Quota URL',

        srcTable: 'price table',
        srcCustom: 'custom',
        srcCatalog: 'catalog',
        srcStatic: 'built-in',
        srcModelsDev: 'models.dev',
      }

      // ---- field specs for SettingsFormModel ---------------------------------------
      // The model stages text; these say how a field's value becomes text and back.
      const boolField = field => ({
        field,
        format: v => (v === true ? 'on' : v === false ? 'off' : ''),
        parse: text => (text === '' ? { kind: 'clear' } : { kind: 'set', value: text === 'on' }),
      })
      const choiceField = field => ({
        field,
        format: v => (typeof v === 'string' ? v : ''),
        parse: text => (text === '' ? { kind: 'clear' } : { kind: 'set', value: text }),
      })
      const textField = field => (typeof ui.settingsTextField === 'function' ? ui.settingsTextField(field) : {
        field,
        format: v => (typeof v === 'string' ? v : ''),
        parse: text => (text.trim() === '' ? { kind: 'clear' } : { kind: 'set', value: text.trim() }),
      })
      const NOTIFY_FIELDS = ['notifyCompleted', 'notifyChoice', 'notifyInput', 'notifyApproval', 'notifyFailed']
      const BOOLS = ['notify', 'spend', 'showInSidebar', 'animatedIcon', ...NOTIFY_FIELDS, 'suppressWhenFocused', 'sound', 'tray', 'showSpendInTitle', 'planAutoQuota']
      const CHOICES = ['channel', 'titleStyle', 'spendSource', 'currency', 'priceSource', 'customPriceCurrency', 'planPeriod', 'planCurrency']
      const NUMBERS = ['errorHoldMinutes', 'balancePollMinutes', 'customInput', 'customCacheRead', 'customOutput', 'exchangeRate', 'planPrice', 'planBalance', 'quotaPollMinutes']
      const TEXTS = ['planProvider', 'planId', 'planName', 'planQuota', 'planRemaining', 'planResetAt']
      const QUOTA_FIELDS = ['planApiKeyEnv', 'planQuotaUrl']
      const FIELDS = [...BOOLS, ...CHOICES, ...NUMBERS, ...TEXTS, ...QUOTA_FIELDS]
      /** Spend fields behind its "Advanced" fold (counted for the fold's "n changed" tag). */
      const SPEND_ADVANCED_FIELDS = ['spendSource', 'currency', 'balancePollMinutes', 'priceSource', 'customInput', 'customCacheRead', 'customOutput', 'customPriceCurrency', 'exchangeRate', 'planAutoQuota', 'quotaPollMinutes', 'planQuotaUrl']
      /** The module tabs, in the order the page lists them. */
      const MODULE_TABS = ['notify', 'tray', 'spend']
      /**
       * Which modules are on, as the page should show them. A module is on unless
       * switched off (blank means the schema default, which is on); the status
       * bar only counts where this OS has one; the old master mute means no
       * notifications.
       */
      function modulesOf(f, features) {
        const on = name => f[name].text !== 'off'
        return { notify: on('notify'), tray: features.tray && on('tray'), spend: on('spend') }
      }
      /**
       * How the page lays the modules out: `combined` stacks every module on one
       * page under its own switch; `modules` shows them as tiles with one tab open.
       */
      const LAYOUTS = ['combined', 'modules']
      const DEFAULT_LAYOUT = 'modules'
      /** A view preference, kept per browser: it needs no save and works on read-only settings. */
      const LAYOUT_KEY = 'dsh-notify-tray.settings.layout'
      function readLayout() {
        try {
          const saved = localStorage.getItem(LAYOUT_KEY)
          if (LAYOUTS.includes(saved)) return saved
        } catch (e) {}
        return DEFAULT_LAYOUT
      }
      const PLAN_FIELDS = ['planName', 'planPrice', 'planCurrency', 'planPeriod', 'planQuota', 'planBalance', 'planRemaining', 'planResetAt']
      /** How long a refused save waits before its one automatic retry. */
      const RETRY_MS = 800

      // The form model clears staged edits when a save resolves. Keep edits made
      // during that request and replay them before submitting the next batch.
      class Controller {
        constructor(scope) {
          this.form = new ui.SettingsFormModel(scope, [
            ...BOOLS.map(boolField),
            ...CHOICES.map(choiceField),
            ...NUMBERS.map(f => ui.settingsNumberField(f)),
            ...TEXTS.map(textField),
            // An explicit blank masks a credential or endpoint inherited from the deployment.
            ...QUOTA_FIELDS.map(field => ({ ...textField(field), parse: text => ({ kind: 'set', value: text.trim() }) })),
          ])
          this.actions = this.form.actions()
          this.listeners = new Set()
          this.pending = new Map()
          this.notice = null
          this.noticeSeq = 0
          this.disposed = false
          this.inFlight = false
          this.formStore = this.form.bind(() => this.projection())
          this.unsubscribe = this.formStore.subscribe?.(() => this.publish())
          this.store = {
            getSnapshot: () => this.snapshot,
            subscribe: listener => { this.listeners.add(listener); return () => this.listeners.delete(listener) },
          }
          this.publish()
        }

        projection() {
          const fields = {}
          for (const f of FIELDS) fields[f] = this.form.field(f)
          if (fields.channel.text === 'off') {
            for (const key of NOTIFY_FIELDS) fields[key] = { ...fields[key], text: 'off' }
            fields.notify = { ...fields.notify, text: 'off' }
          }
          const shell = this.form.shell()
          // Saving covers the whole cycle, including the pause before an automatic retry.
          return { ...shell, saving: shell.saving || this.inFlight, fields, notice: this.notice }
        }

        publish() {
          if (this.disposed) return
          this.snapshot = this.projection()
          for (const listener of this.listeners) listener()
        }

        change(field, text, reset = false) {
          if (this.disposed || !this.form.shell().writable) return
          this.notice = null
          // Convert the legacy master mute to independent switches in the same save.
          if (NOTIFY_FIELDS.includes(field) && this.form.field('channel').text === 'off') {
            this.change('channel', 'system')
            for (const key of NOTIFY_FIELDS) if (key !== field) this.change(key, 'off')
          }
          // The old master mute shows as the notify module off; switching it on lifts the mute.
          if (field === 'notify' && text === 'on' && this.form.field('channel').text === 'off') this.change('channel', 'system')
          if (this.inFlight) this.pending.set(field, { text, reset })
          if (reset) this.actions.resetField(field)
          else this.actions.edit(field, text)
          this.publish()
          this.schedule()
        }

        schedule() {
          clearTimeout(this.timer)
          this.timer = setTimeout(() => { this.flush() }, 500)
        }

        async flush() {
          clearTimeout(this.timer)
          if (this.disposed) return false
          // Used by refresh/update actions to wait for every pending setting.
          if (this.inFlight) {
            await this.saving
            return this.flush()
          }
          const state = this.form.shell()
          if (!state.available || !state.writable || state.invalid) return false
          if (!state.dirty) return true
          this.inFlight = true
          this.notice = null
          this.pending.clear()
          this.saving = (async () => {
            try {
              // actions().save() returns void in DSH; save() is the awaitable method.
              await this.form.save()
              if (this.disposed) return false
              let failed = this.form.shell().failed
              if (failed) {
                // A save that follows our own previous write can be refused as stale
                // before the settings scope has caught up with the new revision.
                // The failed save keeps its edits staged: try once more, a moment later.
                await new Promise(resolve => setTimeout(resolve, RETRY_MS))
                if (this.disposed) return false
                await this.form.save()
                if (this.disposed) return false
                failed = this.form.shell().failed
                if (failed) console.warn('[dsh-notify-tray] 设置保存被拒绝', this.form.shell())
              }
              const pending = [...this.pending]
              this.pending.clear()
              for (const [field, change] of pending) {
                if (change.reset) this.actions.resetField(field)
                else this.actions.edit(field, change.text)
              }
              const after = this.form.shell()
              this.notice = failed ? { id: ++this.noticeSeq, kind: 'saveFailed' }
                : !after.dirty ? { id: ++this.noticeSeq, kind: 'saved' } : null
              // Do not loop on a rejection. An explicit retry or a new edit retries.
              if (!failed && after.dirty && !after.invalid) this.schedule()
              return !failed && !after.dirty
            } catch (error) {
              console.warn('[dsh-notify-tray] 设置保存失败', error)
              if (!this.disposed) this.notice = { id: ++this.noticeSeq, kind: 'saveFailed' }
              return false
            } finally {
              this.inFlight = false
              this.publish()
            }
          })()
          return this.saving
        }

        inject() {
          return {
            hooks: { notifyTray: this.store },
            edit: (field, text) => this.change(field, text),
            resetField: field => this.change(field, '', true),
            flush: () => this.flush(),
            retrySave: () => this.flush(),
            dismissNotice: id => { if (this.notice?.id === id) { this.notice = null; this.publish() } },
          }
        }

        dispose() {
          this.disposed = true
          clearTimeout(this.timer)
          this.unsubscribe?.()
          this.listeners.clear()
          this.form.dispose()
        }
      }
      exports.__SettingsController = Controller

      // All update decisions and package mutations belong to DSH's plugin manager.
      // The browser never runs a shell or chooses an unverified registry version.
      class UpdateController {
        constructor(getManager, flush, openBundle) {
          this.getManager = getManager
          this.openBundle = openBundle
          this.flush = flush
          this.listeners = new Set()
          this.snapshot = { phase: 'idle' }
          this.disposed = false
          this.store = {
            getSnapshot: () => this.snapshot,
            subscribe: listener => { this.listeners.add(listener); return () => this.listeners.delete(listener) },
          }
        }

        patch(change) {
          if (this.disposed) return
          this.snapshot = { ...this.snapshot, ...change }
          for (const listener of this.listeners) listener()
        }

        /**
         * DSH's client api insists on the exact argument count, optional ones
         * included: newer versions take `{ names }`, older ones take nothing.
         */
        async inventory(manager) {
          try {
            return await manager.listBundles({ names: ['dsh-notify-tray'] })
          } catch (error) {
            try { return await manager.listBundles() } catch (e) { throw error }
          }
        }

        async check() {
          if (this.disposed || ['checking', 'opening'].includes(this.snapshot.phase)) return
          const manager = this.getManager()
          this.patch({ phase: 'checking', candidate: undefined, error: undefined })
          if (!manager?.listBundles || !manager.listVersions) return this.patch({ phase: 'unavailable' })
          try {
            const inventory = await this.inventory(manager)
            if (!inventory.ok) throw new Error(inventory.error?.message || 'Plugin inventory unavailable')
            const pkg = inventory.value.find(pkg => pkg.name === 'dsh-notify-tray')
            if (!pkg) return this.patch({ phase: 'unavailable' })
            this.patch({ installed: pkg.version })
            const registry = pkg.update === undefined ? pkg.updatable === true : pkg.update === 'registry'
            if (!registry) {
              const local = pkg.update === 'git' || /^(?:link:|file:|git|https?:|\/)/u.test(pkg.source || '')
              return this.patch({ phase: local ? 'local' : 'unavailable' })
            }
            const answer = await manager.listVersions('dsh-notify-tray', {})
            if (!answer.ok) throw new Error(answer.error?.message || 'Version check failed')
            const list = answer.value
            if (list.status !== 'listed') throw new Error(list.reason || 'Version check refused')
            const candidate = list.versions.find(v => v.bundle && !v.incompatible && !v.deprecated && !v.prerelease)
            this.patch({ phase: candidate ? 'available' : list.versions.length ? 'blocked' : 'current', installed: list.installed, candidate: candidate?.version })
          } catch (error) {
            this.patch({ phase: 'error', error: String(error.message || error) })
          }
        }

        async open() {
          if (this.disposed || this.snapshot.phase !== 'available') return
          this.patch({ phase: 'opening', error: undefined })
          try {
            if (!await this.flush()) return this.patch({ phase: 'available', error: 'updateSaveFirst' })
            if (this.disposed) return
            if (!this.openBundle()) return this.patch({ phase: 'manual' })
            this.patch({ phase: 'available' })
            return true
          } catch (error) {
            this.patch({ phase: 'manual', error: String(error.message || error) })
          }
        }

        dispose() { this.disposed = true; this.listeners.clear() }
      }
      exports.__UpdateController = UpdateController

      // ---- live data: catalog once, host state while the page is open ------------------
      const live = { catalog: undefined, state: undefined, listeners: new Set() }
      /** Which folds are open; kept while the page is closed and reopened. */
      const open = { plan: false, advanced: false, tab: 'notify', layout: readLayout() }
      /** The chosen layout; remembered in this browser across restarts. */
      function useLayout() {
        const [, bump] = React.useState(0)
        return [open.layout, layout => {
          if (!LAYOUTS.includes(layout)) return
          open.layout = layout
          try { localStorage.setItem(LAYOUT_KEY, layout) } catch (e) {}
          bump(n => n + 1)
        }]
      }
      /** The selected module tab; like the folds, it survives closing and reopening the page. */
      function useTab() {
        const [, bump] = React.useState(0)
        return [open.tab, tab => { open.tab = tab; bump(n => n + 1) }]
      }
      function useOpen(key) {
        const [, bump] = React.useState(0)
        return [open[key], () => { open[key] = !open[key]; bump(n => n + 1) }]
      }
      function publishLive() { for (const fn of live.listeners) fn() }
      function fetchJson(url, init) {
        return fetch(url, { headers: { accept: 'application/json' }, cache: 'no-store', ...init }).then(res => (res.ok ? res.json() : undefined))
      }
      function loadCatalog() {
        if (live.catalog || live.loadingCatalog) return
        live.loadingCatalog = true
        fetchJson(CATALOG_ROUTE).then(body => {
          if (body) { live.catalog = body; publishLive() }
        }).catch(() => {}).finally(() => { live.loadingCatalog = false })
      }
      function loadState() {
        // Sending back the rev we hold: an unchanged snapshot comes back as `unchanged` only.
        const rev = live.state && live.state.rev ? '&rev=' + encodeURIComponent(live.state.rev) : ''
        return fetchJson(ROUTE + '?after=-2' + rev).then(body => {
          if (!body || body.unchanged) return
          live.state = body
          publishLive()
        }).catch(() => {})
      }
      // Test seam: lets a test drive the loaders without React effects.
      const currentPlatform = () => normalizePlatform(live.state && live.state.platform) || guessPlatform()
      exports.__settingsLive = { live, open, loadCatalog, loadState, currentPlatform }
      function useLive() {
        const [, bump] = React.useState(0)
        React.useEffect(() => {
          const fn = () => bump(n => n + 1)
          live.listeners.add(fn)
          if (live.listeners.size === 1) {
            loadState()
            live.timer = setInterval(loadState, LIVE_MS)
          }
          return () => {
            live.listeners.delete(fn)
            if (!live.listeners.size) clearInterval(live.timer)
          }
        }, [])
        return live
      }

      // ---- presentation -------------------------------------------------------------------
      // Laid out like DSH's own settings: a title, then flat rows (label, optional
      // one-line hint, control on the right) split by hairlines; each module's
      // switch heads its own rows.

      /** One settings row; `children` render under the label line. */
      function Row({ label, hint, control, lead, children }) {
        return h('div', { className: lead ? 'dnt-row dnt-lead' : 'dnt-row' },
          h('div', { className: 'dnt-row-head' },
            h('div', { className: 'dnt-row-text' },
              h('div', { className: 'dnt-label' }, label),
              hint ? h('div', { className: 'dnt-hint' }, hint) : null),
            control ? h('div', { className: 'dnt-control' }, control) : null),
          children || null)
      }

      function ToggleRow({ t, name, field, disabled, edit, defaultOn, hint, preview }) {
        const checked = field.text === 'on' || (defaultOn === true && field.text === '')
        return h(Row, {
          label: t(name),
          hint,
          control: [preview, h(ui.Switch, { key: name, checked, disabled, label: t(name), onChange: next => edit(name, next ? 'on' : 'off') })],
        })
      }

      function ChoiceRow({ t, name, idPrefix, field, options, disabled, edit, hint }) {
        return h(Row, {
          label: t(name),
          hint: hint ? t(hint) : undefined,
          control: h(ui.SegmentedControl, {
            id: `${idPrefix}-${name}`,
            label: t(name),
            value: field.text,
            disabled,
            options: options.map(([value, key]) => ({ value, label: t(key) })),
            onChange: value => edit(name, value),
          }),
        })
      }

      /** Several on/off fields as one row of checkboxes (a Switch per field where the host has no Checkbox). */
      function CheckRow({ t, label, names, f, disabled, edit }) {
        const Box = ui.Checkbox || ui.Switch
        return h(Row, {
          label: t(label),
          control: h('div', { className: 'dnt-checks' }, names.map(name => h('label', { key: name, className: 'dnt-check' },
            h(Box, { checked: f[name].text === 'on', disabled, label: t(name), onChange: next => edit(name, next ? 'on' : 'off') }),
            ui.Checkbox ? null : h('span', null, t(name))))),
        })
      }

      function ValueField({ t, name, idPrefix, field, disabled, edit, resetField, numeric, placeholder, hint }) {
        return h(ui.SettingsValueField, {
          id: `${idPrefix}-${name}`,
          label: t(name),
          hint: hint || '',
          overriddenLabel: t('overridden'),
          resetLabel: t('reset'),
          invalidLabel: t('invalidNumber'),
          numeric: numeric !== false,
          placeholder,
          disabled,
          text: field.text,
          overridden: field.overridden,
          invalid: field.invalid,
          onEdit: text => edit(name, text),
          onReset: () => resetField(name),
        })
      }
      const NumberField = props => h(ValueField, { numeric: true, ...props })
      const TextField = props => h(ValueField, { ...props, numeric: false })

      /** A bare dropdown (its row carries the label). */
      function Select({ t, name, idPrefix, field, options, disabled, onChange }) {
        return h('select', {
          id: `${idPrefix}-${name}`,
          className: 'dnt-select',
          value: field.text,
          disabled,
          'aria-label': t(name),
          onChange: event => onChange(event.target.value),
        }, options.map(([value, label]) => h('option', { key: value, value }, label)))
      }

      function Chevron() {
        return h('svg', { width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true }, h('path', { d: 'm6 9 6 6 6-6' }))
      }

      /** A collapsible group, like DSH's own plugin groups: a chevron, a title, its rows while open. */
      function Disclosure({ id, title, badge, children }) {
        const [isOpen, toggle] = useOpen(id)
        return h('div', { className: 'dnt-fold-wrap' },
          h('button', { type: 'button', className: 'dnt-fold', 'aria-expanded': isOpen, onClick: toggle },
            h(Chevron),
            h('span', null, title),
            badge ? h('span', { className: 'dnt-fold-badge' }, badge) : null),
          isOpen ? h('div', { className: 'dnt-fold-body' }, ...[].concat(children)) : null)
      }

      const TAB_ICON = {
        notify: 'M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4',
        spend: 'M4 3v17h17M8 15v-4m5 4V7m5 8V4',
        appearance: 'M12 2a10 10 0 1 0 0 20c.93 0 1.65-.75 1.65-1.69 0-.44-.18-.83-.44-1.12-.29-.29-.44-.65-.44-1.13a1.64 1.64 0 0 1 1.67-1.67h2c3.05 0 5.56-2.5 5.56-5.55C22 6 17.5 2 12 2ZM6.5 12.5h.01M8.5 7.5h.01M13.5 6.5h.01M17.5 10.5h.01',
      }
      function TabIcon({ name, size = 18 }) {
        if (name === 'tray') return h(WhaleIcon, { size })
        return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true }, h('path', { d: TAB_ICON[name] }))
      }

      function PluginIcon({ size = 16 }) {
        if (!bellIcon) return h(TabIcon, { name: 'notify', size })
        return h('img', { className: 'dnt-plugin-icon', src: bellIcon, width: size, height: size, alt: '', draggable: false })
      }

      // Plugins renders the manifest icon itself, even outside the settings page.
      // Limit the override to our navigation icons and DSH's decorative package artwork.
      function IconStyle({ useNotifyTray }) {
        const animated = useNotifyTray(state => state.fields.animatedIcon.text === 'on')
        if (!animated) return null
        // Match the crop to the downward travel so the sill stays fixed at every icon size.
        return h('style', null, `
          .dnt-plugin-icon,
          :is([data-plugin-package="dsh-notify-tray"], [data-plugin-detail="dsh-notify-tray"]) [aria-hidden="true"] > img[src^="data:image/svg+xml"] {
            content: url("${peekIcon}");
            @media (prefers-reduced-motion: no-preference) {
              animation: dnt-peek 7s cubic-bezier(.22, 1, .36, 1) infinite;
            }
          }
          @keyframes dnt-peek {
            0%, 6%, 80%, 100% { transform: translateY(34%); clip-path: inset(0 0 34%); }
            14%, 26%, 52% { transform: translateY(0); clip-path: inset(0); }
            19% { transform: translateY(3%); clip-path: inset(0 0 3%); }
          }
        `)
      }

      /** The modules side by side, like DSH's appearance picker: each tile opens its tab and carries its switch. Appearance has nothing to switch off. */
      function ModuleTabs({ t, names, tab, onTab, modules, disabled, edit, idPrefix }) {
        return h('div', { className: 'dnt-tabs', role: 'tablist', 'data-count': names.length, style: { '--dnt-cols': names.length } },
          names.map(name => h('div', { key: name, className: 'dnt-tile', 'data-on': modules[name] },
            h('button', {
              type: 'button',
              role: 'tab',
              id: `${idPrefix}-tab-${name}`,
              className: 'dnt-tile-btn',
              'aria-selected': tab === name,
              'aria-controls': `${idPrefix}-panel`,
              onClick: () => onTab(name),
            },
              h('span', { className: 'dnt-tile-icon' }, h(TabIcon, { name })),
              h('span', { className: 'dnt-tile-label' }, t(name))),
            name in modules ? h('span', { className: 'dnt-tile-switch' },
              h(ui.Switch, { checked: modules[name], disabled, label: t(name), onChange: next => { edit(name, next ? 'on' : 'off'); onTab(name) } })) : null)))
      }

      const LAYOUT_ICON = {
        combined: 'M4 6h16M4 12h16M4 18h16',
        modules: 'M4 5h4v14H4zM10 5h4v14h-4zM16 5h4v14h-4z',
      }
      /** The arrangement switch at the page's top right: all modules together, or one module per tab. */
      function LayoutToggle({ t, layout, onLayout }) {
        return h('div', { className: 'dnt-layout', role: 'group', 'aria-label': t('layout') },
          LAYOUTS.map(name => h('button', {
            key: name,
            type: 'button',
            className: 'dnt-layout-btn',
            title: t(`layout_${name}`),
            'aria-label': t(`layout_${name}`),
            'aria-pressed': layout === name,
            onClick: () => onLayout(name),
          }, h('svg', { width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true }, h('path', { d: LAYOUT_ICON[name] })))))
      }

      /** The combined layout: each module under its own switch, its rows while it is on. Without `on` there is no switch. */
      function ModuleSection({ t, name, on, disabled, edit, children }) {
        return h('section', { className: 'dnt-group dnt-module', 'data-on': on },
          h(Row, {
            lead: true,
            label: h('span', { className: 'dnt-lead-label' }, h(TabIcon, { name }), t(name)),
            control: on === undefined ? null : h(ui.Switch, { checked: on, disabled, label: t(name), onChange: next => edit(name, next ? 'on' : 'off') }),
          }),
          ...(on !== false ? [].concat(children) : []))
      }

      function SubGroup({ title, children }) {
        return h('div', null, h('div', { className: 'dnt-subhead' }, title), ...[].concat(children))
      }

      const SYM = { CNY: '¥', USD: '$' }
      const fmt = (n, currency) => (typeof n === 'number' ? `${SYM[currency] ?? ''}${Number.isInteger(n) ? n : (n < 1 ? n.toFixed(4).replace(/0+$/u, '').replace(/\.$/u, '') : n.toFixed(2))}` : '—')
      const priceLine = (p, currency) => `${fmt(p.input, currency)} / ${fmt(p.cacheRead, currency)} / ${fmt(p.output, currency)}`
      const SOURCE_KEY = { table: 'srcTable', custom: 'srcCustom', catalog: 'srcCatalog', static: 'srcStatic', modelsDev: 'srcModelsDev' }
      const clock = at => {
        const d = new Date(at)
        return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
      }

      /** Read-only: today's spend, the model in use and the unit price behind the estimate. */
      function SpendCard({ t, state }) {
        const spend = state && state.spend
        const currency = (state && state.usage && state.usage.currency) || 'CNY'
        const pricing = state && state.pricing
        const foot = []
        if (!pricing) {
          foot.push(h('div', { key: 'none' }, t('currentModelNone')))
        } else {
          foot.push(h('div', { key: 'route', className: 'dnt-mono' }, `${pricing.provider ? `${pricing.provider} / ` : ''}${pricing.model}`))
          const price = pricing.effective
          if (price) {
            const bits = [`${priceLine(price, price.currency)} ${t('perMillion')}`, SOURCE_KEY[price.source] ? t(SOURCE_KEY[price.source]) : price.source]
            if (price.offPeakFactor !== undefined && price.offPeakNow) bits.push(t('offPeakNow'))
            foot.push(h('div', { key: 'price' }, bits.join(' · ')))
          } else if (!pricing.listed) {
            foot.push(h('div', { key: 'nolisted' }, t('noListedPrice')))
          }
        }
        if (spend && spend.label) foot.push(h('div', { key: 'how' }, spend.label))
        if (state && state.catalogLoaded === false) foot.push(h('div', { key: 'catalog' }, t('catalogOff')))
        return h('div', { className: 'dnt-card' },
          h('div', { className: 'dnt-card-row' },
            h('span', { className: 'dnt-label' }, t('today')),
            spend ? h('span', { className: 'dnt-amount' }, `${SYM[currency] ?? ''}${spend.value.toFixed(2)}`) : h('span', { className: 'dnt-hint' }, t('spendNone'))),
          h('div', { className: 'dnt-card-foot' }, foot))
      }

      /** The last quota fetch as one hint line, plus the fetched lines or what was tried. */
      function quotaStatus(t, plan, emptyHint) {
        if (plan?.fetch && !plan.fetch.ok) {
          // What was tried, in order, and what to fix (lib/quota.js runQuotaPlan).
          const tried = (plan.fetch.attempts || []).filter(a => a.outcome !== 'ok')
          return {
            hint: h('span', { className: 'dnt-error' }, `${t('fetchFailed')} · ${clock(plan.fetch.at)} · ${plan.fetch.error}`),
            lines: tried.length > 1 || tried.some(a => a.hint)
              ? tried.map(a => `${a.label} · ${a.outcome === 'skipped' ? t('attemptSkipped') : t('attemptFailed')} · ${a.hint || a.detail}`)
              : [],
          }
        }
        const bits = []
        if (plan?.remaining !== undefined) bits.push(`${t('remainingShort')} ${plan.remaining}`)
        if (plan?.resetAt) bits.push(`${plan.resetAt} ${t('resetsAt')}`)
        if (plan?.fetch) bits.push(`${clock(plan.fetch.at)} ${t('updatedAt')}`)
        return { hint: bits.join(' · ') || t(emptyHint), lines: plan?.lines?.slice(0, 4) }
      }

      /** Brings back a status-bar icon hidden from its own menu (or one that failed to start). */
      function TrayStatus({ t, state }) {
        const tray = state && state.tray
        const [busy, setBusy] = React.useState(false)
        if (!tray || !tray.supported || !tray.enabled || tray.shown || !(tray.hidden || tray.failed)) return null
        const show = () => {
          setBusy(true)
          fetchJson(TRAY_ROUTE, { method: 'POST' }).then(() => loadState()).catch(() => {}).then(() => setBusy(false))
        }
        return h(Row, {
          label: h('span', { className: tray.failed && !tray.hidden ? 'dnt-error' : undefined }, t(tray.hidden ? 'trayHiddenNote' : 'trayFailedNote')),
          control: h('button', { type: 'button', className: 'dnt-btn', disabled: busy, onClick: show }, busy ? t('trayShowing') : t(tray.hidden ? 'trayShowAgain' : 'trayRetry')),
        })
      }

      /** What the plan rows and the advanced section both need to know about the chosen plan. */
      function planContext(f, state, catalog) {
        const providers = (catalog && catalog.providers) || []
        const providerId = f.planProvider.text || 'none'
        const provider = providers.find(p => p.id === providerId)
        const plans = (provider && provider.plans) || []
        const preset = plans.find(p => p.id === f.planId.text)
        // A saved snapshot can lag the picker by one poll.
        const plan = state?.plan
        const livePlan = plan?.providerId === providerId && plan.planId === f.planId.text ? plan : undefined
        const quotaSpec = livePlan && livePlan.canFetch ? { kind: livePlan.fetchKind, url: livePlan.fetchUrl } : ((preset && preset.quotaApi) || (provider && provider.quota))
        return { providers, providerId, provider, plans, preset, livePlan, quotaSpec }
      }

      function PlanSection({ t, f, common, state, catalog }) {
        React.useEffect(loadCatalog, [])
        const { edit, resetField, disabled } = common
        const { providers, providerId, provider, plans, preset, livePlan, quotaSpec } = planContext(f, state, catalog)
        const [busy, setBusy] = React.useState(false)
        const refresh = () => {
          setBusy(true)
          common.flush().then(saved => saved ? fetchJson(REFRESH_ROUTE, { method: 'POST' }).then(() => loadState()) : undefined).catch(() => {}).then(() => setBusy(false))
        }
        const choosePlan = id => {
          edit('planId', id)
          const next = plans.find(p => p.id === id)
          if (!next) return
          edit('planName', next.name)
          edit('planPrice', String(next.price))
          edit('planCurrency', next.currency)
          edit('planPeriod', next.period)
          edit('planQuota', next.quotaText ?? '')
          edit('planQuotaUrl', '')
        }
        const chooseProvider = id => {
          edit('planProvider', id)
          for (const name of ['planId', ...PLAN_FIELDS]) resetField(name)
          const nextProvider = providers.find(p => p.id === id)
          edit('planApiKeyEnv', nextProvider?.keyEnv ?? '')
          edit('planQuotaUrl', '')
        }
        const providerOptions = [['none', t('providerNone')], ...providers.map(p => [p.id, p.name]), ['custom', t('providerCustom')]]
        const planOptions = [...plans.map(p => [p.id, `${p.name}${p.price ? ` · ${SYM[p.currency] ?? ''}${p.price}` : ''}`]), ['', t('planCustom')]]
        const links = provider ? [['pricing', provider.pricingUrl], ['console', provider.consoleUrl]].filter(([, url]) => url) : []

        const rows = [h(Row, {
          key: 'pick',
          label: t('myPlan'),
          hint: links.length ? links.map(([key, url], i) => h('span', { key }, i ? ' · ' : '', h('a', { href: url, target: '_blank', rel: 'noreferrer', className: 'dnt-link' }, `${t(`${key}Page`)} ↗`))) : undefined,
          control: [
            h(Select, { key: 'provider', ...common, name: 'planProvider', field: f.planProvider, options: providerOptions, onChange: chooseProvider }),
            providerId !== 'none' && plans.length ? h(Select, { key: 'plan', ...common, name: 'planId', field: f.planId, options: planOptions, onChange: choosePlan }) : null,
          ],
        })]
        if (providerId === 'none') return rows

        // ---- remaining quota, with a refresh when the provider has an endpoint ----
        const canFetch = Boolean(quotaSpec || f.planQuotaUrl.text)
        const status = quotaStatus(t, livePlan, canFetch ? 'noFetchYet' : providerId === 'custom' ? 'quotaCustom' : 'quotaUnsupported')
        rows.push(h(Row, {
          key: 'quota',
          label: t('quota'),
          hint: status.hint,
          control: canFetch && livePlan && livePlan.apiKeyEnv ? h('button', { type: 'button', className: 'dnt-btn', disabled: disabled || busy, onClick: refresh }, busy ? t('refreshing') : t('refreshNow')) : null,
        }, status.lines && status.lines.length ? h('ul', { className: 'dnt-list' }, status.lines.map((line, i) => h('li', { key: i }, line))) : null))

        // ---- the key reference and everything a preset fills in, folded away ----
        const detailsChanged = ['planApiKeyEnv', ...PLAN_FIELDS].filter(name => f[name].overridden).length
        rows.push(h(Disclosure, { key: 'details', id: 'plan', title: t('planDetails'), badge: detailsChanged ? t('advancedChanged').replace('{n}', String(detailsChanged)) : undefined },
          canFetch ? h('div', { className: 'dnt-grid' },
            h(TextField, { name: 'planApiKeyEnv', field: f.planApiKeyEnv, hint: t('planApiKeyEnvHint'), placeholder: provider?.keyEnv ?? 'XXX_API_KEY', ...common })) : null,
          h('div', { className: 'dnt-grid' },
            h(TextField, { name: 'planName', field: f.planName, placeholder: preset?.name ?? '', ...common }),
            h(NumberField, { name: 'planPrice', field: f.planPrice, placeholder: preset ? String(preset.price) : '', ...common }),
            h(TextField, { name: 'planQuota', field: f.planQuota, placeholder: preset?.quotaText ?? '', ...common })),
          h(ChoiceRow, { name: 'planPeriod', field: f.planPeriod, ...common, options: [['month', 'periodMonth'], ['year', 'periodYear'], ['week', 'periodWeek'], ['once', 'periodOnce'], ['free', 'periodFree']] }),
          h(ChoiceRow, { name: 'planCurrency', field: f.planCurrency, ...common, options: [['CNY', 'CNY'], ['USD', 'USD']] }),
          h('div', { className: 'dnt-grid' },
            h(NumberField, { name: 'planBalance', field: f.planBalance, placeholder: livePlan?.balance !== undefined && livePlan.remainingSource !== 'manual' ? fmt(livePlan.balance, livePlan.balanceCurrency) : '', ...common }),
            h(TextField, { name: 'planRemaining', field: f.planRemaining, placeholder: livePlan?.remaining && livePlan.remainingSource === 'api' ? String(livePlan.remaining) : '', ...common }),
            h(TextField, { name: 'planResetAt', field: f.planResetAt, placeholder: livePlan?.resetAt && !f.planResetAt.text ? String(livePlan.resetAt) : '', ...common }))))
        return rows
      }

      /** The spend options most people never touch, behind one fold. */
      function SpendAdvanced({ t, f, common, state, catalog }) {
        const { disabled, edit } = common
        const { providerId, quotaSpec } = planContext(f, state, catalog)
        const pricing = state && state.pricing
        const changed = SPEND_ADVANCED_FIELDS.filter(name => f[name].overridden).length
        return h('section', { className: 'dnt-group dnt-advanced' },
          h(Disclosure, { id: 'advanced', title: t('advanced'), badge: changed ? t('advancedChanged').replace('{n}', String(changed)) : undefined },
            h(SubGroup, { title: t('groupSpend') },
              h(ChoiceRow, { name: 'spendSource', field: f.spendSource, ...common, options: [['auto', 'spendAuto'], ['balance', 'spendBalance'], ['estimate', 'spendEstimate']] }),
              h(ChoiceRow, { name: 'currency', field: f.currency, ...common, options: [['CNY', 'CNY'], ['USD', 'USD']] }),
              h('div', { className: 'dnt-grid' },
                h(NumberField, { name: 'balancePollMinutes', field: f.balancePollMinutes, ...common }),
                h(NumberField, { name: 'exchangeRate', field: f.exchangeRate, ...common }))),
            h(SubGroup, { title: t('groupPrice') },
              h(ChoiceRow, { name: 'priceSource', field: f.priceSource, ...common, options: [['auto', 'priceAuto'], ['catalog', 'priceCatalog'], ['custom', 'priceCustom']] }),
              h(ChoiceRow, { name: 'customPriceCurrency', field: f.customPriceCurrency, ...common, options: [['CNY', 'CNY'], ['USD', 'USD']] }),
              h('div', { className: 'dnt-grid' },
                h(NumberField, { name: 'customInput', field: f.customInput, ...common }),
                h(NumberField, { name: 'customCacheRead', field: f.customCacheRead, ...common }),
                h(NumberField, { name: 'customOutput', field: f.customOutput, ...common })),
              pricing && pricing.listed ? h(Row, {
                label: h('span', { className: 'dnt-mono' }, priceLine(pricing.listed, pricing.listed.currency)),
                control: h('button', {
                  type: 'button',
                  className: 'dnt-btn',
                  disabled,
                  onClick: () => {
                    edit('customInput', String(pricing.listed.input))
                    edit('customCacheRead', String(pricing.listed.cacheRead))
                    edit('customOutput', String(pricing.listed.output))
                    edit('customPriceCurrency', pricing.listed.currency)
                  },
                }, t('fillCustom')),
              }) : null),
            providerId !== 'none' ? h(SubGroup, { title: t('groupQuota') },
              h(ToggleRow, { name: 'planAutoQuota', field: f.planAutoQuota, ...common }),
              h('div', { className: 'dnt-grid' },
                h(NumberField, { name: 'quotaPollMinutes', field: f.quotaPollMinutes, ...common }),
                h(TextField, { name: 'planQuotaUrl', field: f.planQuotaUrl, placeholder: quotaSpec?.url ?? 'https://…', ...common }))) : null))
      }

      const PAGE_CSS = `
        .dnt-page { --dnt-muted: var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 50%, transparent)); --dnt-line: var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 9%, transparent)); --dnt-line-strong: var(--dsw-alias-border-l3, color-mix(in srgb, currentColor 14%, transparent)); --dnt-fill: color-mix(in srgb, currentColor 5%, transparent); color: var(--dsw-alias-label-primary, inherit); font-size: 14px; }
        .dnt-panel { flex: 1; min-height: 0; overflow-y: auto; }
        html[data-platform='darwin'] .dnt-panel { margin-top: var(--dsh-frame-top-clearance, 0px); }
        .dnt-content { max-width: 720px; margin: 0 auto; padding: 32px 24px 48px; }
        .dnt-settings .dnt-content { padding: 0; }
        .dnt-bundle .dnt-content { max-width: none; padding: 0; }
        .dnt-bundle .dnt-head { align-items: center; }
        .dnt-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; margin-bottom: 4px; }
        .dnt-title { margin: 0; font-size: 16px; font-weight: 600; line-height: 24px; }
        .dnt-sub { margin: 4px 0 0; font-size: 12px; line-height: 18px; color: var(--dnt-muted); }
        .dnt-status { flex: none; font-size: 12px; line-height: 24px; color: var(--dnt-muted); }
        .dnt-head-side { flex: none; display: flex; align-items: center; gap: 10px; }
        .dnt-layout { display: inline-flex; gap: 2px; padding: 2px; border-radius: 9px; background: var(--dnt-fill); }
        .dnt-layout-btn { display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 24px; padding: 0; border: 0; border-radius: 7px; background: none; color: var(--dnt-muted); cursor: pointer; transition: background .15s, color .15s; }
        .dnt-layout-btn:hover { color: inherit; }
        .dnt-layout-btn[aria-pressed='true'] { background: var(--dsw-alias-bg-layer-1, #fff); color: inherit; box-shadow: 0 1px 2px rgba(0, 0, 0, .08); }
        .dnt-lead-label { display: inline-flex; align-items: center; gap: 8px; }
        .dnt-lead-label svg { flex: none; color: var(--dnt-muted); }
        .dnt-module[data-on='false'] .dnt-lead-label { color: var(--dnt-muted); }
        .dnt-module + .dnt-module { margin-top: 12px; }
        .dnt-group { margin-top: 8px; }
        .dnt-row { padding: 14px 0; border-bottom: 1px solid var(--dnt-line); }
        .dnt-row-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 16px; }
        .dnt-row-text { flex: 1 1 180px; min-width: 0; }
        .dnt-label { font-size: 14px; font-weight: 500; line-height: 22px; }
        .dnt-lead { padding-top: 18px; }
        .dnt-lead .dnt-label { font-size: 15px; font-weight: 600; }
        .dnt-hint { margin-top: 2px; font-size: 12px; line-height: 18px; color: var(--dnt-muted); overflow-wrap: anywhere; }
        .dnt-control { flex: none; display: flex; flex-wrap: wrap; align-items: center; gap: 8px; max-width: 100%; }
        .dnt-checks { display: flex; flex-wrap: wrap; gap: 6px 16px; }
        .dnt-check { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; cursor: pointer; }
        .dnt-select { appearance: none; -webkit-appearance: none; box-sizing: border-box; height: 36px; max-width: 220px; padding: 0 30px 0 12px; border: 0; border-radius: 10px; font: inherit; font-size: 14px; color: inherit; cursor: pointer; background: var(--dnt-fill) url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%23888' stroke-width='2.4' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E") no-repeat right 11px center; }
        .dnt-btn { box-sizing: border-box; height: 32px; padding: 0 14px; border: 1px solid var(--dnt-line-strong); border-radius: 10px; background: var(--dsw-alias-bg-layer-1, transparent); color: inherit; font: inherit; font-size: 13px; white-space: nowrap; cursor: pointer; }
        .dnt-btn-primary { border-color: transparent; background: var(--dsw-alias-label-primary, #111); color: var(--dsw-alias-bg-layer-1, #fff); }
        .dnt-btn:disabled { opacity: .5; cursor: default; }
        .dnt-btn:hover:not(:disabled) { background: var(--dnt-fill); }
        .dnt-btn-primary:hover:not(:disabled) { background: var(--dsw-alias-label-primary, #111); opacity: .86; }
        .dnt-card { margin: 14px 0 0; padding: 14px 16px; border: 1px solid var(--dnt-line-strong); border-radius: 14px; }
        .dnt-card-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
        .dnt-amount { font-size: 20px; font-weight: 600; line-height: 28px; font-variant-numeric: tabular-nums; }
        .dnt-card-foot { display: flex; flex-direction: column; gap: 2px; margin-top: 10px; padding-top: 10px; border-top: 1px solid var(--dnt-line); font-size: 12px; line-height: 18px; color: var(--dnt-muted); overflow-wrap: anywhere; }
        .dnt-mono { font-family: var(--ds-font-family-code, ui-monospace, monospace); font-size: 12px; }
        .dnt-link { color: inherit; text-decoration: none; }
        .dnt-link:hover { text-decoration: underline; }
        .dnt-list { margin: 6px 0 0; padding-left: 18px; font-size: 12px; line-height: 18px; color: var(--dnt-muted); }
        .dnt-error { color: var(--dsw-alias-state-error-primary, #e5484d); }
        .dnt-fold { display: flex; align-items: center; gap: 6px; width: 100%; padding: 14px 0; border: 0; background: none; font: inherit; font-size: 14px; font-weight: 500; color: inherit; text-align: left; cursor: pointer; }
        .dnt-fold svg { flex: none; color: var(--dnt-muted); transition: transform .15s; }
        .dnt-fold[aria-expanded='false'] svg { transform: rotate(-90deg); }
        .dnt-fold-badge { font-size: 12px; font-weight: 400; color: var(--dnt-muted); }
        .dnt-fold-wrap { border-bottom: 1px solid var(--dnt-line); }
        .dnt-fold-body > :last-child { border-bottom: 0; }
        .dnt-advanced .dnt-fold { padding-top: 18px; font-size: 15px; font-weight: 600; }
        .dnt-advanced .dnt-fold-wrap { border-bottom: 0; }
        .dnt-subhead { margin-top: 14px; font-size: 12px; line-height: 18px; color: var(--dnt-muted); }
        .dnt-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 120px), 1fr)); gap: 12px 16px; padding: 14px 0; border-bottom: 1px solid var(--dnt-line); }
        .dnt-tabs { display: grid; grid-template-columns: repeat(var(--dnt-cols), minmax(0, 1fr)); gap: 10px; margin: 18px 0 6px; }
        .dnt-tile { position: relative; min-width: 0; }
        .dnt-tile-btn { box-sizing: border-box; display: flex; flex-direction: column; align-items: flex-start; gap: 10px; width: 100%; padding: 14px; border: 1px solid var(--dnt-line-strong); border-radius: 14px; background: var(--dsw-alias-bg-layer-1, transparent); font: inherit; color: inherit; text-align: left; cursor: pointer; transition: background .15s, border-color .15s; }
        .dnt-tile-btn:hover { background: var(--dnt-fill); }
        .dnt-tile-btn[aria-selected='true'] { background: var(--dnt-fill); border-color: color-mix(in srgb, currentColor 26%, transparent); }
        .dnt-tile-icon { display: inline-flex; height: 20px; align-items: center; color: var(--dnt-muted); }
        .dnt-tile-btn[aria-selected='true'] .dnt-tile-icon { color: inherit; }
        .dnt-tile-label { max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 14px; font-weight: 500; line-height: 20px; }
        .dnt-tile[data-on='false'] .dnt-tile-label { color: var(--dnt-muted); }
        .dnt-tile-switch { position: absolute; top: 12px; right: 12px; display: inline-flex; }
        .dnt-empty { margin: 0; padding: 36px 0; border-bottom: 1px solid var(--dnt-line); text-align: center; font-size: 13px; color: var(--dnt-muted); }
        .dnt-note { margin: 12px 0 0; font-size: 12px; line-height: 18px; color: var(--dnt-muted); }
        .dnt-alert { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 12px; margin: 12px 0 0; padding: 10px 14px; border-radius: 10px; background: color-mix(in srgb, #e5484d 8%, transparent); font-size: 13px; }
        .dnt-page button:focus-visible, .dnt-page select:focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }
        @media (max-width: 720px) { .dnt-tabs[data-count='4'] { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
        @media (max-width: 600px) { .dnt-content { padding: 20px 14px 32px; } }
        @media (prefers-reduced-motion: reduce) { .dnt-page * { transition: none !important; } }
      `

      function Page(props) {
        const liveData = useLive()
        const state = props.useNotifyTray(snapshot => snapshot)
        const platform = currentPlatform()
        const t = platformT(props.t, platform)
        const status = state.available && state.writable && (state.invalid ? 'fixSettings' : state.saving ? 'saving' : state.dirty ? 'pendingSave' : null)
        const [layout, setLayout] = useLayout()
        return h('div', { className: props.embedded ? 'dnt-page dnt-bundle' : props.close ? 'dnt-page dnt-settings' : 'dnt-page dnt-panel' },
          h('style', null, PAGE_CSS),
          h('div', { className: 'dnt-content' },
            h('header', { className: 'dnt-head' },
              props.embedded ? h('span', { className: 'dnt-label' }, t('layout')) : h('div', null,
                h('h1', { className: 'dnt-title' }, t('title')),
                h('p', { className: 'dnt-sub' }, t('subtitle'))),
              h('div', { className: 'dnt-head-side' },
                h('span', { className: 'dnt-status', role: 'status' }, status ? t(status) : ''),
                state.available ? h(LayoutToggle, { t, layout, onLayout: setLayout }) : null)),
            h(FullPage, { ...props, liveData, layout, state, platform, t }),
            !props.embedded && h(UpdateRow, props)))
      }

      // Plugins already owns the bundle heading, scroll container and version tab.
      function BundleSettings(props) {
        return h(Page, { ...props, embedded: true })
      }

      /** The installed version, as the last row: DSH's plugin manager does the actual update. */
      function UpdateRow(props) {
        const t = props.t
        const state = props.useNotifyUpdate(snapshot => snapshot)
        React.useEffect(() => { props.checkUpdate() }, [])
        const openUpdate = async () => {
          if (await props.openPluginUpdate()) props.close?.()
        }
        const busy = state.phase === 'checking' || state.phase === 'opening'
        const bits = []
        if (state.installed) bits.push(state.candidate && state.phase === 'available' ? `${state.installed} → ${state.candidate}` : state.installed)
        if (state.phase && state.phase !== 'idle') bits.push(t(`update_${state.phase}`))
        const error = state.error ? (state.error === 'updateSaveFirst' ? t(state.error) : state.error) : null
        return h('section', { className: 'dnt-group' },
          h(Row, {
            label: t('version'),
            hint: bits.length || error ? h('span', { role: 'status' }, bits.join(' · '), error ? h('span', { className: 'dnt-error', role: 'alert' }, `${bits.length ? ' · ' : ''}${error}`) : null) : undefined,
            control: state.phase === 'available'
              ? h('button', { type: 'button', className: 'dnt-btn dnt-btn-primary', onClick: openUpdate }, t('openPluginUpdate'))
              : h('button', { type: 'button', className: 'dnt-btn', disabled: busy, onClick: props.checkUpdate }, t('checkUpdate')),
          }))
      }

      function WhaleIcon({ size = 16 }) {
        return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true },
          h('path', { d: 'M3 12c0-3.3 2.7-6 6-6s6 2.7 6 6h2c0-2 1.5-3.5 4-4v5c0 4-4 7-9 7s-9-3-9-8Z M8.5 11a1 1 0 1 0-2 0 1 1 0 0 0 2 0Z', fill: 'currentColor', fillRule: 'evenodd' }),
          h('path', { d: 'M10 5V2m0 3 3-2', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }))
      }

      function FullPage(props) {
        const { state, liveData, platform, t } = props
        const features = (platform && FEATURES[platform]) || ALL_FEATURES
        const disabled = !state.writable
        const idPrefix = props.embedded ? 'notify-tray-bundle' : props.close ? 'notify-tray-settings' : 'notify-tray'
        const common = { t, disabled, idPrefix, edit: props.edit, resetField: props.resetField, flush: props.flush }
        const f = state.fields
        // Hooks before any early return, so every render calls the same ones.
        const [picked, setTab] = useTab()
        // The banner covers this page's top, so the page takes over once it is dismissed.
        const health = props.useNotifyHealth(snapshot => snapshot)
        if (!state.available) return h('p', { role: 'status', className: 'dnt-alert' }, t('unavailable'))
        const titleStyle = f.titleStyle.text || 'text'
        const modules = modulesOf(f, features)
        const names = [...MODULE_TABS.filter(name => name !== 'tray' || features.tray), 'appearance']
        /** One group's own rows (a module's show only while it is on). */
        const rowsOf = name => name === 'notify' ? [
          h(CheckRow, { key: 'when', label: 'notifyWhen', names: NOTIFY_FIELDS, f, ...common }),
          h(ToggleRow, { key: 'sound', name: 'sound', field: f.sound, ...common }),
          h(ToggleRow, { key: 'focused', name: 'suppressWhenFocused', field: f.suppressWhenFocused, ...common }),
        ]
          : name === 'tray' ? [
            h(TrayStatus, { key: 'status', t, state: liveData.state }),
            features.menuBarTitle ? h(ChoiceRow, { key: 'style', name: 'titleStyle', field: f.titleStyle, hint: `titleStyleHint_${titleStyle}`, ...common, options: [['text', 'titleText'], ['count', 'titleCount'], ['icon', 'titleIcon']] }) : null,
            features.menuBarTitle && modules.spend ? h(ToggleRow, { key: 'spend', name: 'showSpendInTitle', field: f.showSpendInTitle, ...common }) : null,
            h('div', { key: 'hold', className: 'dnt-grid' }, h(NumberField, { name: 'errorHoldMinutes', field: f.errorHoldMinutes, hint: t('errorHoldMinutesHint'), ...common })),
            platform === 'linux' ? h('p', { key: 'linux', className: 'dnt-note' }, t('trayHint_linux')) : null,
          ]
          : name === 'appearance' ? [
            peekIcon ? h(ToggleRow, { key: 'icon', name: 'animatedIcon', field: f.animatedIcon, hint: t('animatedIconHint'), preview: h(PluginIcon, { key: 'icon', size: 28 }), ...common }) : null,
            h(ToggleRow, { key: 'sidebar', name: 'showInSidebar', field: f.showInSidebar, defaultOn: true, hint: t('showInSidebarHint'), ...common }),
          ]
          : [
            h(SpendCard, { key: 'card', t, state: liveData.state }),
            h(PlanSection, { key: 'plan', t, f, common, state: liveData.state, catalog: liveData.catalog }),
            h(SpendAdvanced, { key: 'advanced', t, f, common, state: liveData.state, catalog: liveData.catalog }),
          ]
        let body
        if (props.layout === 'combined') {
          body = names.map(name => h(ModuleSection, { key: name, t, name, on: modules[name], disabled, edit: props.edit }, rowsOf(name)))
        } else {
          const tab = names.includes(picked) ? picked : names[0]
          body = [
            h(ModuleTabs, { key: 'tabs', t, names, tab, onTab: setTab, modules, disabled, edit: props.edit, idPrefix }),
            h('div', { key: 'panel', id: `${idPrefix}-panel`, role: 'tabpanel', 'aria-labelledby': `${idPrefix}-tab-${tab}`, className: 'dnt-panel-body' },
              ...(modules[tab] !== false ? rowsOf(tab) : [h('p', { key: 'off', className: 'dnt-empty' }, t('moduleOff'))])),
          ]
        }
        return h('div', null,
          health.broken && health.dismissed ? h('div', { role: 'alert', className: 'dnt-alert' }, h('strong', null, t('lastCheck')), ' ', t(`broken_${health.kind}`),
            h('button', { type: 'button', className: 'dnt-btn', onClick: () => { if (props.openPlugins()) props.close?.() } }, t('brokenUpdate'))) : null,
          !state.writable ? h('p', { role: 'status', className: 'dnt-alert' }, t('readOnly')) : null,
          state.notice?.kind === 'saveFailed' ? h('div', { role: 'alert', className: 'dnt-alert' }, t('saveFailed'),
            h('button', { type: 'button', className: 'dnt-btn', disabled: state.saving || !state.writable || state.invalid, onClick: props.retrySave }, t('retrySave'))) : null,
          state.notice ? h(ui.Toast, { key: state.notice.id, text: t(state.notice.kind), tone: state.notice.kind === 'saved' ? 'success' : undefined, holdMs: 2200, onDone: () => { if (state.notice.kind === 'saved') props.dismissNotice(state.notice.id) } }) : null,
          ...body)
      }

      /**
       * The one-time warning over the window. The page's stylesheet is not mounted here.
       */
      function BrokenBanner(props) {
        const state = props.useNotifyHealth(snapshot => snapshot)
        if (!state.broken || state.dismissed) return null
        const button = { flex: 'none', padding: 0, border: 0, background: 'none', font: 'inherit', cursor: 'pointer', whiteSpace: 'nowrap' }
        return h('div', {
          role: 'alert',
          style: {
            position: 'fixed', top: 40, left: '50%', transform: 'translateX(-50%)', zIndex: 1100, pointerEvents: 'auto', WebkitAppRegion: 'no-drag',
            boxSizing: 'border-box', display: 'flex', alignItems: 'center', gap: 14, width: 'max-content', maxWidth: 'min(640px, calc(100vw - 48px))',
            padding: '12px 16px', borderRadius: 12, fontSize: 14, lineHeight: '22px',
            background: 'var(--dsw-alias-toast-bg, #2b2d33)', color: 'var(--dsw-alias-toast-label, #fff)', boxShadow: 'var(--dsw-shadow-lv3, 0 8px 24px rgba(0, 0, 0, .2))',
          },
        },
        h('span', { style: { minWidth: 0 } }, props.t(`broken_${state.kind}`), ' ', props.t('brokenHint')),
        h('button', { type: 'button', style: { ...button, color: 'var(--dsw-alias-toast-action, #7aa7ff)' }, onClick: () => { if (props.openPlugins()) props.dismissBroken() } }, props.t('brokenUpdate')),
        h('button', { type: 'button', style: { ...button, color: 'inherit', opacity: .7 }, onClick: props.dismissBroken }, props.t('brokenDismiss')))
      }

      // ---- mount ------------------------------------------------------------------------------
      const t = ctx.locale.bind(LOCALE_NS)
      ctx.effect(() => ctx.locale.register(LOCALE_NS, { zh: { ...zh, CNY: '¥ 人民币', USD: '$ 美元' }, en: { ...en, CNY: '¥ CNY', USD: '$ USD' } }), 'notify-tray: settings dictionaries')
      // The native Plugins panel outlives this bundle when DSH unloads it mid-update.
      const openPlugins = () => {
        const navigation = ctx.get?.('pluginNavigation')
        if (!navigation?.openBundle) return false
        navigation.openBundle('dsh-notify-tray')
        return true
      }
      // Before anything that depends on the settings service: a broken host may not serve it.
      ctx.effect(() => ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay', id: 'notify-tray.broken', locale: LOCALE_NS,
        inject: () => ({ hooks: { notifyHealth: health.store }, openPlugins, dismissBroken: health.dismiss }),
      }, BrokenBanner)), 'notify-tray: self-check warning')
      // The banner is enough for someone looking at DSH; anyone else gets one notification.
      health.onFault = kind => {
        if (typeof Notification === 'undefined' || Notification.permission !== 'granted' || document.hasFocus()) return
        const notification = new Notification(t('brokenTitle'), { body: t(`broken_${kind}`) + ' ' + t('brokenHint'), tag: HEALTH_KEY })
        notification.onclick = () => {
          notification.close()
          try { window.focus() } catch (e) {}
          openPlugins()
        }
      }
      const scope = ctx.configForms.get(NS)
      const card = new Controller(scope)
      // Cordis 4.3 uses ':' for associated services. Older windows use '.'.
      const getManager = () => ctx.get?.('remote:pluginManager') ?? ctx.get?.('remote.pluginManager') ?? ctx.remote?.pluginManager
      const updater = new UpdateController(getManager, () => card.flush(), openPlugins)
      ctx.effect(() => () => updater.dispose(), 'notify-tray: updates')
      ctx.effect(() => () => card.dispose(), 'notify-tray: settings form')
      const injectPage = () => {
        const face = card.inject()
        return { ...face, hooks: { ...face.hooks, notifyUpdate: updater.store, notifyHealth: health.store }, openPlugins, checkUpdate: () => updater.check(), openPluginUpdate: () => updater.open() }
      }
      const label = () => t('title')
      // Follow the saved preference across windows. A refused edit must never
      // remove the shortcut, and the panel being edited stays mounted.
      function watchSidebar() {
        let remove
        function sync() {
          const visible = scope.getSnapshot().value?.showInSidebar !== false
          if (visible && !remove) {
            remove = ctx.slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 11, label }, PluginIcon)
          } else if (!visible && remove) {
            remove()
            remove = undefined
          }
        }
        sync()
        const unsubscribe = scope.subscribe?.(sync)
        return () => { unsubscribe?.(); remove?.() }
      }
      ctx.effect(() => ctx.configForms.whileServed([NS], () => {
        const register = (options, component) => ctx.slots.inject(options.name, () => ctx.slots.register(options, component))
        const stops = [
          register({ name: 'settings.section', id: PANEL_ID, order: 8, label, locale: LOCALE_NS, inject: injectPage }, Page),
          register({ name: 'settings.section.icon', id: PANEL_ID }, PluginIcon),
          register({ name: 'plugins.bundle.config', key: 'dsh-notify-tray', locale: LOCALE_NS, inject: injectPage }, BundleSettings),
          register({ name: 'main', key: PANEL_ID, locale: LOCALE_NS, inject: injectPage }, Page),
          ctx.slots.inject('sidebar.panellist', watchSidebar),
        ]
        if (peekIcon) stops.push(register({ name: 'shell.overlay', id: 'notify-tray.icon', inject: () => ({ hooks: { notifyTray: card.store } }) }, IconStyle))
        return () => { for (const stop of stops.reverse()) stop() }
      }), 'notify-tray: settings entries')
    }


    function apply(ctx) {
      var viewId = Math.random().toString(36).slice(2)
      var boot
      var cursor = -1
      var windowNotifications = false
      var shown = new Map()
      var stopped = false
      var timer
      var health = createHealth()
      function open(sessionId) {
        try { window.focus() } catch (e) {}
        try { ctx.uiWorkspace.openSession(sessionId) } catch (e) {
          console.warn('[dsh-notify-tray] 打开会话失败', e)
        }
      }

      function claim(seq) {
        try {
          var seen = JSON.parse(localStorage.getItem(SEEN_KEY))
          if (seen && seen.boot === boot && seen.seq >= seq) return false
          localStorage.setItem(SEEN_KEY, JSON.stringify({ boot: boot, seq: seq }))
        } catch (e) {}
        return true
      }

      function withdraw(key) {
        var n = shown.get(key)
        if (n) {
          shown.delete(key)
          try { n.close() } catch (e) {}
        }
      }

      function show(event) {
        if (event.kind === 'withdraw') return withdraw(event.key)
        if (event.kind !== 'show' || typeof Notification === 'undefined' || Notification.permission !== 'granted') return
        if (!claim(event.seq)) return
        withdraw(event.key)
        var n = new Notification(event.display.title, {
          body: event.display.body, tag: 'dsh-notify-tray:' + event.key, renotify: true, silent: event.silent,
        })
        shown.set(event.key, n)
        n.onclose = function () { if (shown.get(event.key) === n) shown.delete(event.key) }
        n.onclick = function () {
          n.close()
          open(event.sessionId)
        }
      }

      function requestPermission() {
        if (windowNotifications && Notification.permission === 'default') Notification.requestPermission().catch(function () {})
      }

      function poll() {
        var focused = typeof document !== 'undefined' && document.hasFocus && document.hasFocus()
        var session = focused && mainSessionId(ctx.sessions)
        var query = '?lite=1&window=' + viewId + (focused ? '&foreground=1' : '') + (session ? '&view=' + encodeURIComponent(session) : '')
        query += '&after=' + cursor
        fetch(ROUTE + query, { headers: { accept: 'application/json' }, cache: 'no-store' })
          .then(function (res) {
            if (res.ok) return res.json().catch(function () { return {} })
            // An expired sign-in is DSH's to report; an unreachable DSH rejects the fetch and is no fault either.
            return res.status === 401 || res.status === 403 ? undefined : {}
          })
          .then(function (state) {
            if (!state || stopped) return
            if (!Array.isArray(state.focus) || !Array.isArray(state.events)) return health.failed()
            var fault = Array.isArray(state.faults) && state.faults[0]
            if ((fault === 'events' || fault === 'window') && !health.store.getSnapshot().broken) health.finish(fault)
            else if (health.checking) health.finish('ok')
            // Tray clicks first: the host hands each one out once, even on our first poll.
            for (var j = 0; j < state.focus.length; j += 1) open(state.focus[j])
            var supported = state.windowNotifications === true
            if (supported && !windowNotifications && typeof Notification !== 'undefined' && Notification.permission === 'default'
                && typeof document !== 'undefined' && document.addEventListener) {
              document.addEventListener('click', requestPermission, { once: true })
            }
            windowNotifications = supported
            // On startup or host restart, adopt the cursor without replaying old notices.
            if (!supported || state.boot !== boot || !state.events.length) {
              boot = state.boot
              cursor = state.seq
              return
            }
            function displayEvents() {
              if (stopped) return
              state.events.forEach(show)
              cursor = state.seq
            }
            // Serialize the localStorage claim across Electron renderers when they poll together.
            if (typeof navigator !== 'undefined' && navigator.locks) return navigator.locks.request(SEEN_KEY, displayEvents)
            displayEvents()
          })
          .catch(function () {})
          .then(function () { if (!stopped) timer = setTimeout(poll, POLL_MS) })
      }

      poll()
      ctx.effect(function () {
        return function () {
          stopped = true
          clearTimeout(timer)
          if (typeof document !== 'undefined' && document.removeEventListener) document.removeEventListener('click', requestPermission)
          shown.forEach(function (n) { n.close() })
        }
      }, 'notify-tray: poll')

      if (ctx.slots && ctx.locale && ctx.configForms) {
        try { mountSettingsPage(ctx, require, health) } catch (e) {
          console.warn('[dsh-notify-tray] 设置页挂载失败', e)
          if (health.checking) health.finish('page')
        }
      }
      if (health.checking && typeof ctx.uiWorkspace.openSession !== 'function') health.finish('open')
    }

    exports.apply = apply
    exports.inject = inject
    return module.exports
  },
})
