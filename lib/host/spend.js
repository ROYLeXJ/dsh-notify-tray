/**
 * Money: the spend ledger on disk, the price catalog it is priced with, the
 * plan's quota reading, and the DeepSeek account balance.
 *
 * All of it is the `spend` module: switched off, nothing is looked up, polled
 * or requested; switched back on, every part starts again at once.
 */
import { findPiCatalogFile, loadPiCatalog, npmGlobalDshDir } from '../pricing.js'
import { fetchQuota, runQuotaPlan } from '../quota.js'

/** Harness version sent as account client metadata when the installed one cannot be read. */
const DSH_VERSION_FALLBACK = '0.2.1-rc.2'
/** How often a price catalog that was not found is looked for again. */
const CATALOG_RETRY_MS = 10 * 60_000

/** Reconfigure a job only when its own settings change. Each run owns its timers. */
function watchSpend(host, options, start) {
  let previous
  let stop
  const sync = () => {
    const values = [host.modules().spend, ...options()]
    if (previous && values.every((value, i) => value === previous[i])) return
    previous = values
    stop?.()
    stop = start(...values)
  }
  sync()
  const unsubscribe = host.onSettings(sync)
  return () => { unsubscribe(); stop?.() }
}

export function setupSpend(ctx, host, { loadCatalog = loadPiCatalog, globalDir = npmGlobalDshDir } = {}) {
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
  let askedNpm = false
  ctx.effect(() => watchSpend(host, () => [], spend => {
    if (!spend || host.pi) return
    let timer
    let stopped = false
    const active = () => !stopped && host.modules().spend
    const attempt = async () => {
      if (!active()) return
      let loaded = await loadCatalog()
      if (!loaded && !askedNpm && active()) {
        askedNpm = true
        const dir = await globalDir()
        if (!active()) return
        const file = dir && findPiCatalogFile([dir])
        if (file) loaded = await loadCatalog({ file })
      }
      if (!active()) return
      if (!loaded) {
        timer = setTimeout(retry, CATALOG_RETRY_MS)
        timer.unref?.()
        return
      }
      host.pi = loaded
      debug('pi catalog', loaded.file)
      host.refresh()
    }
    const retry = () => attempt().catch(error => logger.warn('加载价格目录失败', error))
    retry()
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }), 'notify-tray: price catalog')

  // ---- plan quota polling ---------------------------------------------------
  let polling
  host.pollQuota = async (force = false) => {
    const spec = host.quotaSpec()
    const ref = (cfg.planApiKeyEnv ?? '').trim()
    const signature = host.quotaSignature()
    const enabled = host.modules().spend && spec && ref
    if (!enabled || polling?.signature !== signature || (!cfg.planAutoQuota && !polling?.force)) polling = undefined
    if (host.quota && (!enabled || host.quota.signature !== signature)) {
      host.quota = undefined
      host.refresh()
    }
    if (!enabled || (!force && !cfg.planAutoQuota)) return undefined
    if (polling?.signature === signature) return polling.result
    const request = { signature, force }
    const active = () => polling === request && host.modules().spend && (force || cfg.planAutoQuota) && host.quotaSignature() === signature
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
      ], { active, noneError: `没找到 API Key：${ref} 没有保存，也没有设置为环境变量` })
      if (!active()) return undefined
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
    const options = () => [cfg.planAutoQuota, cfg.quotaPollMinutes, host.quotaSignature()]
    const stop = watchSpend(host, options, (spend, auto, minutes) => {
      const poll = () => host.pollQuota().catch(error => logger.warn('刷新额度失败', error))
      // A manual request can already be running against the newly saved settings.
      poll()
      if (!spend || !auto || !cfg.planApiKeyEnv?.trim() || !host.quotaSpec()) return
      const timer = setInterval(poll, Math.max(1, minutes ?? 10) * 60_000)
      return () => clearInterval(timer)
    })
    return () => {
      polling = undefined
      stop()
    }
  }, 'notify-tray: quota poll')

  // ---- DeepSeek account balance (optional service) ------------------------
  ctx.inject(['deepseekAccount'], (ctx) => {
    const client = {
      // Mirrors DSH's own settings page: the installed harness version and the UI locale.
      version: host.dshVersion ?? DSH_VERSION_FALLBACK,
      locale: 'zh-CN',
      timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
    }
    let idleTimer
    let poll
    ctx.effect(() => watchSpend(host, () => [cfg.balancePollMinutes], (spend, minutes) => {
      if (!spend) return
      let polling = false
      let pollAgain = false
      const active = () => poll === read && host.modules().spend
      const read = async () => {
        if (!active()) return
        if (polling) {
          pollAgain = true
          return
        }
        polling = true
        try {
          const balance = await ctx.deepseekAccount.getBalance(client)
          if (!active()) return
          if (balance?.status === 'ready') ledger.balance(balance.value)
          if (host.account.usageUrl === undefined) {
            const state = await ctx.deepseekAccount.getState?.()
            if (active()) host.account.usageUrl = state?.links?.usageUrl
          }
        } catch (error) {
          logger.debug?.('读取账户余额失败', error)
        } finally {
          polling = false
          if (pollAgain && active()) {
            pollAgain = false
            read()
          }
        }
      }
      poll = read
      read()
      const timer = setInterval(read, Math.max(1, minutes ?? 5) * 60_000)
      return () => {
        poll = undefined
        clearInterval(timer)
        clearTimeout(idleTimer)
        idleTimer = undefined
      }
    }), 'notify-tray: balance poll')
    // A finished turn is when spend lands; refresh shortly after.
    ctx.on('agent/status', ({ status }) => {
      if (status !== 'idle' || idleTimer || !poll || !host.modules().spend) return
      idleTimer = setTimeout(() => {
        idleTimer = undefined
        poll?.()
      }, 5000)
    })
  })
}
