/**
 * dsh-pi-tui-cost — dsh-pi-tui 底栏的「本轮 / 会话花费 + 余额」字段。
 *
 * 形态（宽度不够时逐级压缩）：
 *   `本轮 ¥0.064 · 会话 ¥0.15 · 余额 ¥12.8万`
 *   → `本轮¥0.064 会话¥0.15 余额¥12.8万`
 *   → `会话¥0.15 余额¥12.8万`
 *   → `余额¥12.8万`
 *
 * - 本入口是 pi-tui 的 Client-local `./tui` 扩展（`dshPiTui.entrypoints`），
 *   通过 `piTuiExtensions` 服务注册 `chrome.footer.item`；登记后可在
 *   `/footer`、`/settings` 里开关、排序、换区。
 * - 用量只来自会话日志里模型真实返回的 `assistant/message.usage`，按
 *   `request/context` 的 provider/model 计价；`turn/start` 之后的累计算「本轮」。
 * - 余额取本机 magpie 额度板 `/v1/magpie/quotas`，按模型厂商前缀匹配账户。
 * - 金额是估算，不是账单。
 *
 * @module @netcatty/dsh-pi-tui-cost
 */

import { readdirSync, statSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { dirname, join } from 'node:path'
import {
  normalizeConfig,
  createFilePrices,
  matchRate,
  catalogHit,
  rateFromCatalogCost,
  findSessionLog,
  readSessionEvents,
  foldEvent,
  stateSession,
  summarize,
  buildFooterText,
  formatMoney,
  vendorOf,
  parseMagpieQuotas,
  phaseApplies,
  pricingPhase,
  formatCountdown,
  detectAsciiTerminal,
  readJson,
  writeJson,
  expandHome,
  tuiCostDataDir,
  pluginDataDir,
} from './data.mjs'

/** Cordis 插件名。 */
export const name = 'pi-tui-cost'

/** 依赖 pi-tui 的扩展宿主服务。 */
export const inject = ['piTuiExtensions']

const SLOT = 'chrome.footer.item'
const CAPABILITY = 'slot.chrome.footer.item'
const ITEM_ID = 'cost'
/** 旧的 per-pid 诊断文件最多保留几个。 */
const MAX_DEBUG_FILES = 5

/** 给 footer 项一个稳定的默认形态；后续只换 segment。 */
function contributionOf(text, tone, minWidth) {
  return {
    label: '花费',
    description: '本轮 / 会话花费与 magpie 余额（按单价估算）',
    defaultZone: 'right',
    importance: 40,
    segment: { spans: [{ text, tone }], minWidth },
  }
}

export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  const debugFile = expandHome(config.debugFile)
  const trace = (stage, detail = {}) => {
    if (debugFile === undefined) return
    writeJson(debugFile, { at: Date.now(), pid: process.pid, stage, ...detail })
  }
  trace('apply-enter')
  const service = ctx.piTuiExtensions
  if (service === undefined || service === null) {
    trace('apply-skip', { reason: 'piTuiExtensions service unavailable' })
    return
  }
  let api
  try {
    api = service.api()
  } catch (error) {
    trace('apply-skip', { reason: 'service.api() threw', error: String(error) })
    return
  }
  if (api === undefined || api === null) {
    trace('apply-skip', { reason: 'service.api() unavailable' })
    return
  }
  const capabilities = api.capabilities
  if (capabilities?.has?.(CAPABILITY) !== true) {
    trace('apply-skip', {
      reason: 'footer item capability unavailable',
      capability: CAPABILITY,
      capabilities: capabilities?.size === undefined ? [] : [...capabilities],
    })
    return
  }

  const readFilePrices = createFilePrices(config.pricesFile)
  // Windows 终端把 UTF-8 当 GBK 解时，中文会变成「宄版椂」；此时整体切 ASCII。
  const useAscii = () => config.ascii === 'always' || (config.ascii === 'auto' && detectAsciiTerminal())
  const catalogPath = expandHome(config.catalogCache)
  const catalogFallback = expandHome(join(tuiCostDataDir(), 'models-dev.json'))
  const fxPath = expandHome(config.fxCacheFile)
  const fxFallbackPath = expandHome(join(tuiCostDataDir(), 'fx-usd-cny.json'))
  const billingPath = expandHome(join(pluginDataDir(), 'billing.json'))

  let catalog
  let fx = config.usdToCny
    ?? readJson(fxPath)?.rate
    ?? readJson(fxFallbackPath)?.rate
  let current
  let magpieQuotas
  let handle
  let pollTimer
  let balanceTimer
  let catalogTimer
  let offState
  let lastEmit = ''
  let lastPhase = undefined
  let billingCache = { stamp: '', data: undefined }

  const logCache = new Map()

  const debug = info => {
    if (debugFile === undefined) return
    const previous = readJson(debugFile) ?? {}
    writeJson(debugFile, { ...previous, at: Date.now(), pid: process.pid, ...info })
  }

  /**
   * 旧版每个进程一个 `debug-<pid>.json`，会越积越多。改成固定
   * `client-debug.json` 后不再增长；这里把同目录下旧的 per-pid 文件保留最近
   * `MAX_DEBUG_FILES` 个，其余走回收站（不直接 unlink）。
   */
  const pruneLegacyDebugFiles = () => {
    if (debugFile === undefined) return
    const dir = dirname(debugFile)
    const items = []
    try {
      for (const name of readdirSync(dir)) {
        if (!/^debug-\d+\.json$/u.test(name)) continue
        const path = join(dir, name)
        try {
          items.push({ path, at: statSync(path).mtimeMs })
        } catch {
          // 文件刚被删/占用，跳过。
        }
      }
    } catch {
      return
    }
    if (items.length <= MAX_DEBUG_FILES) return
    items.sort((a, b) => b.at - a.at)
    const stale = items.slice(MAX_DEBUG_FILES).map(item => item.path)
    if (process.platform === 'win32') {
      const quoted = stale.map(path => `'${path.replace(/'/gu, "''")}'`).join(',')
      try {
        // Windows PowerShell 5.1 需要显式加载 VB 程序集才有 FileSystem 类型。
        const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
          `Add-Type -AssemblyName Microsoft.VisualBasic; foreach ($p in @(${quoted})) { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p, 'OnlyErrorDialogs', 'SendToRecycleBin') }`],
        { windowsHide: true, stdio: 'ignore' })
        child.on('error', () => {})
        child.unref?.()
      } catch {
        // 清理失败不影响显示。
      }
      return
    }
    if (process.platform === 'linux') {
      try {
        const child = spawn('gio', ['trash', ...stale], { stdio: 'ignore' })
        child.on('error', () => {})
        child.unref?.()
      } catch {
        // 没有 gio 时跳过清理，不影响显示。
      }
    }
  }

  /** host 半区写出的余额文件；按 mtime:size 缓存，改一次读一次。 */
  const readBilling = () => {
    if (billingPath === undefined) return undefined
    try {
      const info = statSync(billingPath)
      const stamp = `${info.mtimeMs}:${info.size}`
      if (stamp !== billingCache.stamp) {
        billingCache = { stamp, data: readJson(billingPath) }
      }
      return billingCache.data
    } catch {
      return undefined
    }
  }

  const configuredPrices = () => {
    const file = readFilePrices()
    return file === undefined ? config.prices : { ...config.prices, ...file }
  }

  const rateFor = (provider, model) => {
    const configured = matchRate(configuredPrices(), provider, model)
    if (configured !== undefined) {
      return { rate: configured.rate, currency: config.currency === 'USD' ? 'USD' : 'CNY' }
    }
    if (catalog === undefined) return undefined
    const hit = catalogHit(catalog, provider, model)
    if (hit === undefined) return undefined
    const rate = rateFromCatalogCost(hit.entry.cost)
    if (rate === undefined) return undefined
    if (config.currency === 'USD' || fx === undefined) return { rate, currency: 'USD' }
    return {
      rate: {
        ...rate,
        inputMiss: rate.inputMiss * fx,
        inputHit: rate.inputHit * fx,
        cacheWrite: (rate.cacheWrite ?? 0) * fx,
        output: rate.output * fx,
      },
      currency: 'CNY',
    }
  }

  /** 当前展示的会话 id：看子会话时优先 displaySubject。 */
  const subjectId = () => {
    const session = current?.session
    if (session === undefined || session === null) return undefined
    const id = session.displaySubject?.sessionId ?? session.sessionId
    return typeof id === 'string' && id !== '' ? id : undefined
  }

  /** 解析一个会话的日志（按 mtime:size 缓存，日志没写就不解析）。 */
  const stateFor = id => {
    const path = findSessionLog(config.logRoot, id)
    if (path === undefined) return undefined
    let info
    try {
      info = statSync(path)
    } catch {
      return undefined
    }
    const stamp = `${info.mtimeMs}:${info.size}`
    const cached = logCache.get(id)
    if (cached !== undefined && cached.stamp === stamp) return cached.state
    const state = stateSession()
    const events = readSessionEvents(path)
    for (const event of events) foldEvent(state, event)
    logCache.set(id, { stamp, state })
    return state
  }

  /**
   * 当前会话的余额：
   * 1. host 半区写出的 `billing.json`（官方端点 / 中转站，不依赖 magpie）；
   * 2. magpie 额度板兜底。
   */
  const balanceFor = state => {
    if (state === undefined) return undefined
    const candidates = new Set()
    const pushKey = key => {
      if (typeof key === 'string' && key !== '') candidates.add(key.toLowerCase())
    }
    pushKey(state.provider)
    pushKey(vendorOf(state.provider, state.model))
    for (const part of String(state.model ?? '').split('/')) pushKey(part)

    const billing = readBilling()
    const rows = Array.isArray(billing?.rows) ? billing.rows : []
    for (const row of rows) {
      if (row === null || typeof row !== 'object') continue
      if (row.status !== 'ok' || !Number.isFinite(row.totalBalance)) continue
      const keys = [row.route, ...(Array.isArray(row.keys) ? row.keys : [])]
      if (!keys.some(key => typeof key === 'string' && candidates.has(key.toLowerCase()))) continue
      return {
        value: row.totalBalance,
        currency: row.currency === 'USD' ? 'USD' : 'CNY',
        label: typeof row.displayName === 'string' && row.displayName !== '' ? row.displayName : String(row.route ?? ''),
        source: 'billing',
        at: Number.isFinite(billing.at) ? billing.at : undefined,
        windows: Array.isArray(row.windows) ? row.windows : [],
        quota: row.kind,
      }
    }

    if (magpieQuotas === undefined) return undefined
    const provider = String(state.provider ?? '').toLowerCase()
    const vendor = vendorOf(state.provider, state.model)
    const keys = []
    if (provider !== '' && provider !== 'magpie') keys.push(provider)
    if (vendor !== '') keys.push(vendor)
    for (const key of keys) {
      const row = magpieQuotas.get(key)
      if (row !== undefined) return { ...row, label: row.label ?? key, source: 'magpie' }
    }
    return undefined
  }

  /** 画一次底栏；文本与上一次相同就不触发重绘。 */
  const paint = state => {
    if (handle === undefined) return
    const total = state === undefined ? undefined : summarize(state.total, config, rateFor)
    const turn = state === undefined ? undefined : summarize(state.turn, config, rateFor)
    let text = ''
    let tone = 'textDim'
    if (state !== undefined && total !== undefined && total.pricedTokens + total.unpricedTokens > 0) {
      if (total.pricedTokens <= 0) {
        text = config.unpriced === 'hide' ? '' : '未计价'
        tone = 'warning'
      } else {
        const phase = pricingPhase(Date.now())
        // `flat` = 2026-08-17 之前，官方只有基础价一档，不显示峰谷。
        const phaseOn = config.showCountdown === false
          ? false
          : (phase.tier !== 'flat' && phaseApplies(state.provider, state.model, config.showPhase))
        const countdown = phaseOn && phase.nextAt !== undefined
          ? formatCountdown(phase.nextAt - Date.now())
          : undefined
        const balance = balanceFor(state)
        text = buildFooterText({
          turn: turn !== undefined && turn.pricedTokens > 0 ? turn.amount : 0,
          session: total.amount,
          currency: total.currency,
          balance: balance === undefined ? undefined : { value: balance.value, currency: balance.currency },
          tier: phaseOn ? (phase.peak ? 'peak' : 'offpeak') : undefined,
          countdown,
        }, config.maxCells, useAscii())
        if (text === '' && balance !== undefined) {
          text = `余额 ${balance.currency === 'CNY' ? '¥' : '$'}${balance.value.toFixed(2)}`
        }
        if (text === '' && total.amount > 0) {
          text = `会话 ${formatMoney(total.amount, total.currency === 'CNY' ? '¥' : '$')}`
        }
        // 峰谷切换的 toast 不做了：pi-tui 的 Stable 面没有通知通道。
        lastPhase = phaseOn ? (phase.peak ? 'peak' : 'idle') : lastPhase
      }
    }
    const key = `${text}|${tone}`
    if (key === lastEmit) return
    lastEmit = key
    const minWidth = text === '' ? 0 : 12
    handle.replace(contributionOf(text, tone, minWidth))
    debug({
      text,
      ascii: useAscii(),
      // 日志已就绪时清掉上一次「no session log yet」的残留。
      reason: undefined,
      priced: total?.pricedTokens,
      unpriced: total?.unpricedTokens,
      sessionId: subjectId(),
      balance: balanceFor(state)?.value,
      log: logCache.size,
      fx,
      catalog: catalog !== undefined,
    })
  }

  const refreshUsage = () => {
    const id = subjectId()
    if (id === undefined) {
      paint(undefined)
      return
    }
    const state = stateFor(id)
    if (state === undefined) {
      debug({ reason: 'no session log yet', sessionId: id })
      paint(undefined)
      return
    }
    paint(state)
  }

  const refreshBalance = async (force = false) => {
    if (!config.balance || !config.magpieEnabled) return
    try {
      const key = process.env[config.magpieKeyEnv]
      const response = await fetch(`${config.magpieOrigin}/v1/magpie/quotas`, {
        headers: key === undefined || key === '' ? {} : { Authorization: `Bearer ${key}` },
        // 额度板冷缓存时要 10 秒以上，超时给足。
        signal: AbortSignal.timeout(30_000),
      })
      if (!response.ok) {
        debug({ balanceError: `http ${response.status}` })
        return
      }
      magpieQuotas = parseMagpieQuotas(await response.json())
      debug({ balanceOk: true, vendors: [...magpieQuotas.keys()] })
      const id = subjectId()
      if (id !== undefined) paint(stateFor(id))
    } catch (error) {
      debug({ balanceError: String(error) })
    }
  }

  /** 单价目录与汇率：缓存先上，联网结果覆盖。 */
  const loadRemote = async () => {
    if (config.modelsDev) {
      const cached = readJson(catalogPath) ?? readJson(catalogFallback)
      if (cached !== undefined) {
        catalog = cached
        const id = subjectId()
        if (id !== undefined) paint(stateFor(id))
      }
      try {
        const response = await fetch(config.modelsDevUrl, { signal: AbortSignal.timeout(20_000) })
        if (response.ok) {
          const fresh = await response.json()
          if (fresh !== null && typeof fresh === 'object') {
            catalog = fresh
            if (catalogPath !== undefined) writeJson(catalogPath, fresh)
          }
        }
      } catch {
        // 离线：继续用缓存。
      }
    }
    if (config.usdToCny === undefined) {
      try {
        const response = await fetch(config.fxUrl, { signal: AbortSignal.timeout(15_000) })
        if (response.ok) {
          const payload = await response.json()
          const rate = payload?.rates?.CNY
          if (Number.isFinite(rate) && rate > 0) {
            fx = rate
            writeJson(fxPath, { rate, fetchedAt: Date.now() })
          }
        }
      } catch {
        // 离线：保留缓存汇率，或显示美元。
      }
    }
    const id = subjectId()
    if (id !== undefined) paint(stateFor(id))
  }

  try {
    handle = service.register(SLOT, {
      id: ITEM_ID,
      order: 200,
      description: '本轮 / 会话花费与余额（估算）',
    }, contributionOf('待计价', 'textDim', 8))
  } catch (error) {
    debug({ stage: 'register-error', registerError: String(error) })
    return
  }

  ctx.effect(() => () => {
    if (pollTimer !== undefined) clearInterval(pollTimer)
    if (balanceTimer !== undefined) clearInterval(balanceTimer)
    if (catalogTimer !== undefined) clearInterval(catalogTimer)
    offState?.()
    handle?.dispose()
    handle = undefined
  }, 'dsh-pi-tui-cost footer item')

  offState = service.subscribeState(state => {
    current = state
    refreshUsage()
  })

  refreshUsage()
  pruneLegacyDebugFiles()
  pollTimer = setInterval(refreshUsage, config.pollMs)
  if (config.balance) {
    void refreshBalance()
    balanceTimer = setInterval(() => { void refreshBalance() }, config.balanceRefreshMs)
  }
  if (config.catalogRefreshMs > 0) catalogTimer = setInterval(() => { void loadRemote() }, config.catalogRefreshMs)
  void loadRemote()
  debug({ stage: 'running', started: true, config: { pollMs: config.pollMs, maxCells: config.maxCells } })
}
