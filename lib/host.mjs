/**
 * dsh-pi-tui-cost 的 host 半区：把「余额 / 额度」查出来，落到
 * `billing.json`，供 client 侧的 `./tui` 扩展读取。
 *
 * 为什么不放在 client：pi-tui 的 `./tui` 扩展拿不到凭据明文（Client 侧只有
 * `remote.credentials.set|unset|describe`，没有 resolve），而余额接口要 Bearer
 * key。host 侧有 `ctx.credentials` 与 `ctx.settings`，能读到 llm-pi-ai 的
 * provider 配置并按引用解析 key，所以余额在这里查、结果写成纯数字文件。
 *
 * 不依赖 magpie：官方端点和第三方中转站各走各的适配器。
 *
 * @module @netcatty/dsh-pi-tui-cost/host
 */

import { join } from 'node:path'
import { pluginDataDir, expandHome, readJson, writeJson } from './data.mjs'
import { collectBilling } from './billing.mjs'

/** Cordis 插件名。 */
export const name = 'pi-tui-cost-host'

/** 需要凭据 seam 与设置面。 */
export const inject = ['credentials', 'settings']

const REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/

function normalize(raw) {
  const config = raw !== null && typeof raw === 'object' ? raw : {}
  return {
    enabled: config.enabled !== false,
    balanceRefreshMs: Number.isInteger(config.balanceRefreshMs) && config.balanceRefreshMs >= 10_000 ? config.balanceRefreshMs : 300_000,
    timeoutMs: Number.isInteger(config.timeoutMs) && config.timeoutMs >= 1_000 ? config.timeoutMs : 8_000,
    billingFile: typeof config.billingFile === 'string' && config.billingFile !== '' ? config.billingFile : join(pluginDataDir(), 'billing.json'),
    debugFile: typeof config.debugFile === 'string' && config.debugFile !== '' ? config.debugFile : join(pluginDataDir(), 'host-debug.json'),
    balanceProviders: config.balanceProviders !== null && typeof config.balanceProviders === 'object' && !Array.isArray(config.balanceProviders) ? config.balanceProviders : {},
  }
}

export function apply(ctx, rawConfig) {
  if (rawConfig?.enabled === false) return
  const config = normalize(rawConfig)
  const billingFile = expandHome(config.billingFile)
  const debugFile = expandHome(config.debugFile)
  if (billingFile === undefined) return

  let timer
  let running = false
  let lastStatus

  const debug = info => {
    if (debugFile === undefined) return
    const previous = readJson(debugFile) ?? {}
    writeJson(debugFile, { ...previous, at: Date.now(), pid: process.pid, ...info })
  }

  /** 按凭据引用解析 key；一个 key 只在本进程内传给对应厂商端点。 */
  const resolveKey = async ref => {
    if (typeof ref !== 'string' || !REF_PATTERN.test(ref)) return undefined
    try {
      const hit = await ctx.credentials.resolve(ref)
      return typeof hit?.value === 'string' && hit.value !== '' ? hit.value : undefined
    } catch {
      return undefined
    }
  }

  /**
   * 当前 llm-pi-ai 的 provider 配置（设置页与 profile 的合成视图）。
   * `ns` 在不同宿主版本可能是短名、包名或 entry id，按包含关系找，最后退回
   * 「第一个带 providers 的 descriptor」。
   */
  const readProviders = async () => {
    try {
      const descriptors = await ctx.settings.describe({ redactSecrets: true })
      if (!Array.isArray(descriptors)) return undefined
      const named = descriptors.filter(item => typeof item?.ns === 'string' && item.ns.includes('llm-pi-ai'))
      const candidates = named.length > 0 ? named : descriptors
      for (const descriptor of candidates) {
        const providers = descriptor?.value?.providers
        if (providers === null || typeof providers !== 'object' || Array.isArray(providers)) continue
        return providers
      }
      return undefined
    } catch (error) {
      debug({ providersError: String(error) })
      return undefined
    }
  }

  const refresh = async (reason = 'timer') => {
    if (running) return
    running = true
    try {
      const providers = await readProviders()
      if (providers === undefined) {
        lastStatus = { at: Date.now(), providers: 0, rows: 0, reason }
        debug({ ...lastStatus, note: 'no llm-pi-ai providers' })
        return
      }
      const { at, rows } = await collectBilling({
        providers,
        resolveKey,
        customBalances: config.balanceProviders,
        timeoutMs: config.timeoutMs,
      })
      // 只写数字与状态；key 永远不落盘。
      writeJson(billingFile, { at, pid: process.pid, rows })
      lastStatus = { at, providers: Object.keys(providers).length, rows: rows.length, reason }
      debug({
        ...lastStatus,
        statuses: rows.map(row => `${row.route}:${row.status}`),
        failures: rows.filter(row => row.status !== 'ok' && row.status !== 'skipped').map(row => `${row.route}:${row.status}`),
      })
    } catch (error) {
      debug({ reason, error: String(error) })
    } finally {
      running = false
    }
  }

  void refresh('startup')
  timer = setInterval(() => { void refresh() }, config.balanceRefreshMs)
  ctx.effect(() => () => {
    if (timer !== undefined) clearInterval(timer)
  }, 'dsh-pi-tui-cost billing host')

  // 改 key 后立刻重查，不用等定时器。
  try {
    ctx.on('credentials/reference-updated', () => { void refresh('credential-updated') })
  } catch {
    // 事件不可用时只靠定时刷新。
  }
  debug({ started: true, refreshMs: config.balanceRefreshMs, status: lastStatus })
}
