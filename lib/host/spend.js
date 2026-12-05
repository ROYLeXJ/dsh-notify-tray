/**
 * Money: the spend ledger on disk, the price catalog it is priced with, the
 * plan's quota reading, and the DeepSeek account balance.
 *
 * All of it is the `spend` module: switched off, nothing is looked up, polled
 * or requested; switched back on, every part starts again at once.
 */
import { findDshVersion, findPiCatalogFile, loadPiCatalog, npmGlobalDshDir } from '../pricing.js'
import { fetchQuota, runQuotaPlan } from '../quota.js'

/** Harness version sent as account client metadata when the installed one cannot be read. */
const DSH_VERSION_FALLBACK = '0.2.1-rc.2'
/** How often a price catalog that was not found is looked for again. */
const CATALOG_RETRY_MS = 10 * 60_000

export function setupSpend(ctx, host) {
  const { cfg, logger, ledger, debug } = host

  // ---- ledger persistence -------------------------------------------------
  ctx.effect(() => {
    const save = () => ledger.save().catch(error => logger.warn('保存花费账本失败', error))
    const timer = setInterval(save, 30_000)
    return () => {
      clearInterval(timer)
      return save()
    }
  }, 'notify-tray: ledger')

  // ---- pi-ai price catalog (the one DSH's model selector reads) -------------
  // Not found at startup (an install layout we do not guess, npm still busy…):
  // ask npm once, then keep looking every few minutes until it turns up.
  ctx.effect(() => {
    let disposed = false
    let started = false
    let timer
    let askedNpm = false
    const attempt = async () => {
      let loaded = await loadPiCatalog()
      if (!loaded && !askedNpm) {
        askedNpm = true
        const dir = await npmGlobalDshDir()
        const file = dir ? findPiCatalogFile([dir]) : undefined
        if (file) loaded = await loadPiCatalog({ file })
      }
      if (disposed) return
      if (!loaded) {
        timer = setTimeout(() => attempt().catch(() => {}), CATALOG_RETRY_MS)
        timer.unref?.()
        return
      }
      host.pi = loaded
      debug('pi catalog', loaded.file)
      host.refresh()
    }
    // Looked for only once the spend module wants prices.
    const start = () => {
      if (started || disposed || !host.modules().spend) return
      started = true
      attempt().catch(() => {})
    }
    start()
    const stopWatching = host.onModules(start)
    return () => {
      disposed = true
      stopWatching()
      clearTimeout(timer)
    }
  }, 'notify-tray: price catalog')

  // ---- plan quota polling ---------------------------------------------------
  let polling
  host.pollQuota = async (force = false) => {
    const spec = host.quotaSpec()
    const ref = (cfg.planApiKeyEnv ?? '').trim()
    const signature = host.quotaSignature()
    if (!host.modules().spend || !spec || !ref || (!force && !cfg.planAutoQuota)) {
      if (polling?.signature !== signature) polling = undefined
      if (host.quota !== undefined) { host.quota = undefined; host.refresh() }
      return undefined
    }
    if (polling?.signature === signature) return polling.result
    const request = { signature }
    polling = request
    request.result = (async () => {
      // The key DSH's Models page saved first, then the environment variable of the same name.
      let saved
      const reading = await runQuotaPlan([
        {
          id: 'saved',
          label: 'DSH 保存的 Key',
          available: async () => {
            const credentials = ctx.get('credentials')
            if (!credentials) return '这个 DSH 没有 Key 存储'
            try {
              saved = (await credentials.resolve(ref))?.value
            } catch (error) {
              debug('credential', String(error))
              return '读取失败'
            }
            return saved ? true : `没有保存 ${ref}`
          },
          fetch: () => fetchQuota(spec, saved),
        },
        {
          id: 'env',
          label: '环境变量',
          available: () => {
            const value = process.env[ref]
            if (!value) return `没有设置 ${ref}`
            return value === saved ? '和保存的 Key 相同，不再重试' : true
          },
          fetch: () => fetchQuota(spec, process.env[ref]),
        },
      ], { noneError: `没找到 API Key：${ref} 没有保存，也没有设置为环境变量` })
      if (polling !== request || host.quotaSignature() !== signature) return undefined
      host.quota = { ...reading, signature, spec: { kind: spec.kind, url: spec.url } }
      debug('quota', host.quota)
      host.refresh()
      return host.quota
    })().finally(() => {
      if (polling === request) polling = undefined
    })
    return request.result
  }
  ctx.effect(() => {
    let timer
    let lastSignature = host.quotaSignature()
    let lastSpend = host.modules().spend
    let lastPoll = 0
    const tick = () => {
      const signature = host.quotaSignature()
      const spend = host.modules().spend
      const due = Date.now() - lastPoll >= Math.max(1, cfg.quotaPollMinutes) * 60_000
      // Switching the module either way polls now: on fetches, off forgets the reading.
      if (signature !== lastSignature || spend !== lastSpend || due) {
        lastSignature = signature
        lastSpend = spend
        lastPoll = Date.now()
        host.pollQuota().catch(() => {})
      }
      timer = setTimeout(tick, 15_000)
    }
    tick()
    return () => clearTimeout(timer)
  }, 'notify-tray: quota poll')

  // ---- DeepSeek account balance (optional service) ------------------------
  ctx.inject(['deepseekAccount'], (ctx) => {
    const client = {
      // Mirrors DSH's own settings page: the installed harness version and the UI locale.
      version: findDshVersion() ?? DSH_VERSION_FALLBACK,
      locale: 'zh-CN',
      timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
    }
    let disposed = false
    let pollingBalance = false
    let pollAgain = false
    let idleTimer
    const poll = async () => {
      if (disposed || !host.modules().spend) return
      if (pollingBalance) {
        pollAgain = true
        return
      }
      pollingBalance = true
      try {
        const balance = await ctx.deepseekAccount.getBalance(client)
        if (disposed || !host.modules().spend) return
        if (balance?.status === 'ready') ledger.balance(balance.value)
        if (host.account.usageUrl === undefined) {
          const state = await ctx.deepseekAccount.getState?.()
          if (!disposed) host.account.usageUrl = state?.links?.usageUrl
        }
      } catch (error) {
        logger.debug?.('读取账户余额失败', error)
      } finally {
        pollingBalance = false
        if (pollAgain && !disposed) {
          pollAgain = false
          poll()
        }
      }
    }
    ctx.effect(() => {
      let timer
      const loop = () => {
        poll()
        timer = setTimeout(loop, Math.max(1, cfg.balancePollMinutes) * 60_000)
      }
      loop()
      // Back on: read the balance now instead of at the next interval.
      const stopWatching = host.onModules((now, before) => { if (now.spend && !before.spend) poll() })
      return () => {
        disposed = true
        stopWatching()
        clearTimeout(timer)
        clearTimeout(idleTimer)
      }
    }, 'notify-tray: balance poll')
    // A finished turn is when spend lands; refresh shortly after.
    ctx.on('agent/status', ({ status }) => {
      if (status !== 'idle' || idleTimer || disposed || !host.modules().spend) return
      idleTimer = setTimeout(() => {
        idleTimer = undefined
        poll()
      }, 5000)
    })
  })
}
