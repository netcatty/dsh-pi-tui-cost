/**
 * dsh-pi-tui-cost 的数据层：会话日志 → token 用量 → 金额；magpie 额度板 → 余额。
 *
 * 这些都是纯函数或只读缓存，不依赖 host 服务，便于单测和 pi-tui 的
 * client 扩展进程直接调用。
 *
 * @module @netcatty/dsh-pi-tui-cost/data
 */

import { readFileSync, statSync, writeFileSync, mkdirSync, readdirSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import * as zlib from 'node:zlib'

/** 插件数据根：`$DSH_HOME/dsh-plugins/dsh-pi-tui-cost`。 */
export function pluginDataDir() {
  const home = process.env.DSH_HOME && process.env.DSH_HOME !== '' ? process.env.DSH_HOME : join(homedir(), '.dsh')
  return join(home, 'dsh-plugins', 'dsh-pi-tui-cost')
}

/**
 * dsh-tui-cost 的数据目录。单价表、models.dev 目录与汇率缓存默认复用它的
 * 文件，两个前端看同一份价格，不用维护两套。
 */
export function tuiCostDataDir() {
  const home = process.env.DSH_HOME && process.env.DSH_HOME !== '' ? process.env.DSH_HOME : join(homedir(), '.dsh')
  return join(home, 'dsh-plugins', 'dsh-tui-cost')
}

const DEFAULT_PRICES_FILE = () => join(tuiCostDataDir(), 'prices.json')
const DEFAULT_CATALOG_CACHE = () => join(pluginDataDir(), 'models-dev.json')
const DEFAULT_CATALOG_URL = 'https://models.dev/api.json'
const DEFAULT_FX_URL = 'https://open.er-api.com/v6/latest/USD'
const DEFAULT_FX_CACHE = () => join(pluginDataDir(), 'fx-usd-cny.json')
const DEFAULT_LOG_ROOT = () => join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'sessions')
const BUCKETS = ['peak', 'idle']
const EMPTY_BUCKET = () => ({ input: 0, cacheRead: 0, cacheWrite: 0, output: 0 })
const BEIJING_OFFSET_MS = 8 * 3_600_000

/**
 * DeepSeek 峰谷规则（以官方口径为准，按事件时刻判档）：
 * - 2026-08-17 00:00（北京）起才有峰/谷两档，此前只有基础价一档。
 * - 2026-08-23 00:00 起周六/周日与法定节假日全天平价；此前周末仍按 v1 分峰谷。
 * - 工作日峰段：09:00–12:00、14:00–18:00（北京时间，无夏令时）。
 * - 峰价 = 谷价 × 2；谷价即单价表的基价。
 */
const PEAK_ERA_START_MS = Date.parse('2026-08-16T16:00:00Z')
const WEEKEND_OFFPEAK_START_MS = Date.parse('2026-08-22T16:00:00Z')
/** 峰段边界的当日分钟数：09:00 / 12:00 / 14:00 / 18:00。 */
const TIER_BOUNDARY_MINUTES = [540, 720, 840, 1080]
/** 已收录的中国法定节假日（北京时间日期，YYYYMMDD）；仅覆盖峰谷计费起点之后。 */
const CHINA_HOLIDAYS = '20260925 20260926 20260927 20261001 20261002 20261003 20261004 20261005 20261006 20261007'

function beijingDateKey(timeMs) {
  return new Date(timeMs + BEIJING_OFFSET_MS).toISOString().slice(0, 10).replace(/-/gu, '')
}

function isBeijingWeekend(timeMs) {
  const day = new Date(timeMs + BEIJING_OFFSET_MS).getUTCDay()
  return day === 0 || day === 6
}

function isBeijingHoliday(timeMs) {
  return CHINA_HOLIDAYS.includes(beijingDateKey(timeMs))
}

/**
 * 一个时刻的计费档位：
 * - `flat`：2026-08-17 之前，官方只有基础价一档；
 * - `peak` / `offPeak`：峰谷时代的工作日峰段与其余时段。
 * 未知时刻按峰计（保守：不低估成本）。
 */
export function tierAt(timeMs) {
  if (!Number.isFinite(timeMs)) return 'peak'
  if (timeMs < PEAK_ERA_START_MS) return 'flat'
  if (timeMs >= WEEKEND_OFFPEAK_START_MS && (isBeijingWeekend(timeMs) || isBeijingHoliday(timeMs))) return 'offPeak'
  const shifted = new Date(timeMs + BEIJING_OFFSET_MS)
  const minutes = shifted.getUTCHours() * 60 + shifted.getUTCMinutes()
  for (let i = 0; i + 1 < TIER_BOUNDARY_MINUTES.length; i += 2) {
    if (minutes >= TIER_BOUNDARY_MINUTES[i] && minutes < TIER_BOUNDARY_MINUTES[i + 1]) return 'peak'
  }
  return 'offPeak'
}

/** 该时刻是否在峰段（兼容旧调用点）。 */
export function isPeakHour(timeMs) {
  return tierAt(timeMs) === 'peak'
}

/** 下一个真正切换档位的时刻（跳过周末/节假日整段平价），用于倒计时。 */
export function nextTierBoundary(timeMs) {
  if (!Number.isFinite(timeMs)) return undefined
  const current = tierAt(timeMs)
  const shifted = new Date(timeMs + BEIJING_OFFSET_MS)
  const startOfDay = Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate())
  for (let day = 0; day < 10; day += 1) {
    const base = startOfDay + day * 86_400_000
    for (const minutes of TIER_BOUNDARY_MINUTES) {
      const at = base + minutes * 60_000 - BEIJING_OFFSET_MS
      if (at <= timeMs) continue
      if (tierAt(at) !== current) return at
    }
  }
  return undefined
}

/** 当前峰谷阶段与下一次切换。 */
export function pricingPhase(timeMs) {
  const tier = tierAt(timeMs)
  const at = nextTierBoundary(timeMs)
  return { peak: tier === 'peak', tier, nextAt: at }
}

export function formatCountdown(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '0m'
  const minutes = Math.ceil(ms / 60_000)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest === 0 ? `${hours}h` : `${hours}h${rest}m`
}

/** 终端显示宽度（CJK/全角按 2 格）。 */
export function cellWidth(text) {
  let width = 0
  for (const ch of String(text)) {
    const code = ch.codePointAt(0) ?? 0
    width += (code >= 0x1100 && (code <= 0x115f || (code >= 0x2e80 && code <= 0xa4cf)
      || (code >= 0xac00 && code <= 0xd7a3) || (code >= 0xf900 && code <= 0xfaff)
      || (code >= 0xfe30 && code <= 0xfe4f) || (code >= 0xff00 && code <= 0xff60)
      || (code >= 0xffe0 && code <= 0xffe6) || (code >= 0x20000 && code <= 0x3fffd))) ? 2 : 1
  }
  return width
}

function expandHome(path) {
  if (typeof path !== 'string' || path === '') return undefined
  if (path === '~') return homedir()
  if (path.startsWith('~/') || path.startsWith('~\\')) return join(homedir(), path.slice(2))
  return path
}

function readJson(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    return parsed !== null && typeof parsed === 'object' ? parsed : undefined
  } catch {
    return undefined
  }
}

/** 缓存/诊断写入都是尽力而为。 */
export function writeJson(path, value) {
  try {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify(value))
  } catch {
    // 缓存写失败不影响显示。
  }
}

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

/** 在 `<root>/<workspace>/<id>/` 下找最新的 `session*.jsonl[.zst|.zstd]`。 */
export function findSessionLog(root, id) {
  let best
  try {
    for (const workspace of readdirSync(root, { withFileTypes: true })) {
      if (!workspace.isDirectory()) continue
      const dir = join(root, workspace.name, id)
      if (!existsSync(dir)) continue
      for (const name of readdirSync(dir)) {
        if (!/^session.*\.jsonl(\.zst|\.zstd)?$/u.test(name)) continue
        const path = join(dir, name)
        const mtime = statSync(path).mtimeMs
        if (best === undefined || mtime > best.mtime) best = { path, mtime }
      }
    }
  } catch {
    return undefined
  }
  return best?.path
}

/** 解析会话日志，逐帧解压 zstd（会话文件是拼接的多帧流）。 */
export function readSessionEvents(path, maxBytes = 64 * 1024 * 1024) {
  try {
    const raw = readFileSync(path)
    if (raw.length > maxBytes) return []
    let text = ''
    if (path.endsWith('.zst') || path.endsWith('.zstd')) {
      const decompress = zlib.zstdDecompressSync
      if (typeof decompress !== 'function') return []
      const starts = []
      for (let i = 0; i + 4 <= raw.length; i += 1) {
        if (raw[i] === ZSTD_MAGIC[0] && raw[i + 1] === ZSTD_MAGIC[1]
          && raw[i + 2] === ZSTD_MAGIC[2] && raw[i + 3] === ZSTD_MAGIC[3]) starts.push(i)
      }
      if (starts.length === 0) return []
      for (let k = 0; k < starts.length; k += 1) {
        const slice = raw.subarray(starts[k], k + 1 < starts.length ? starts[k + 1] : raw.length)
        try {
          text += decompress(slice).toString('utf8')
        } catch {
          // 会话正在写，尾部截断帧是正常现象。
        }
      }
    } else {
      text = raw.toString('utf8')
    }
    const events = []
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue
      try {
        events.push(JSON.parse(line))
      } catch {
        // 尾部半行。
      }
    }
    return events
  } catch {
    return []
  }
}

/** 按 mtime 缓存的价格文件；坏文件保留上一份快照。 */
export function createFilePrices(path) {
  const resolved = expandHome(path)
  if (resolved === undefined) return () => undefined
  let stamp
  let value
  return () => {
    try {
      const info = statSync(resolved)
      const next = `${info.mtimeMs}:${info.size}`
      if (next !== stamp) {
        stamp = next
        const parsed = JSON.parse(readFileSync(resolved, 'utf8'))
        value = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined
      }
      return value
    } catch {
      return value
    }
  }
}

function isRate(entry) {
  return entry !== null && typeof entry === 'object'
    && Number.isFinite(entry.inputMiss) && Number.isFinite(entry.inputHit) && Number.isFinite(entry.output)
}

/** 精确路由 → provider 通配 → model 通配 → `*`。 */
export function matchRate(prices, provider, model) {
  if (prices === undefined) return undefined
  const keys = []
  if (provider !== undefined && model !== undefined) keys.push(`${provider}/${model}`)
  if (provider !== undefined) keys.push(`${provider}/*`)
  if (model !== undefined) keys.push(`*/${model}`)
  keys.push('*')
  for (const key of keys) {
    const entry = prices[key]
    if (isRate(entry)) return { key, rate: entry }
  }
  return undefined
}

/**
 * 一个 harness model 字符串在 models.dev 里的候选 id：厂商命名空间选 provider，
 * 剩余段与 basename 依次当 model id 试。
 */
export function catalogCandidates(provider, model) {
  if (typeof model !== 'string' || model === '') return { vendor: provider, ids: [] }
  const parts = model.split('/').filter(Boolean)
  const vendor = parts.length > 1 ? parts[0].toLowerCase() : provider
  const ids = []
  const push = id => { if (id !== '' && !ids.includes(id)) ids.push(id) }
  push(model)
  if (parts.length > 1) push(parts.slice(1).join('-'))
  push(parts[parts.length - 1])
  return { vendor, ids }
}

/** 在 models.dev 目录里查一条路由。 */
export function catalogHit(catalog, provider, model) {
  const { vendor, ids } = catalogCandidates(provider, model)
  const lookup = providerId => {
    const models = catalog?.[providerId]?.models
    if (models === null || typeof models !== 'object') return undefined
    for (const id of ids) {
      const entry = models[id]
      if (entry !== undefined && entry.cost !== undefined) return { providerId, modelId: id, entry }
    }
    return undefined
  }
  if (typeof vendor === 'string') {
    const direct = lookup(vendor)
    if (direct !== undefined) return direct
  }
  for (const providerId of Object.keys(catalog ?? {})) {
    const hit = lookup(providerId)
    if (hit !== undefined) return hit
  }
  return undefined
}

/** models.dev 的 USD/百万 token 成本块 → 单价行。 */
export function rateFromCatalogCost(cost) {
  if (cost === null || typeof cost !== 'object') return undefined
  const input = Number.isFinite(cost.input) ? cost.input : undefined
  const output = Number.isFinite(cost.output) ? cost.output : undefined
  if (input === undefined || output === undefined) return undefined
  const cacheRead = Number.isFinite(cost.cache_read) ? cost.cache_read : input
  const cacheWrite = Number.isFinite(cost.cache_write) ? cost.cache_write : input
  return { inputMiss: input, inputHit: cacheRead, cacheWrite, output }
}

/** 金额文本：小额保留更多位，末尾零去掉。 */
export function formatMoney(value, symbol = '¥', digits) {
  const places = digits ?? (value < 0.01 ? 4 : value < 10 ? 3 : 2)
  const fixed = value.toFixed(places).replace(/0+$/u, '').replace(/\.$/u, '')
  return `${symbol}${fixed}`
}

/** 最紧的金额形式：非零值绝不显示成 ¥0。 */
export function compactMoney(value, symbol) {
  return value > 0 && value < 0.01 ? formatMoney(value, symbol) : formatMoney(value, symbol, 2)
}

/**
 * 底栏用的余额短形式：中文数量级（万/亿），英文 k/M。
 * 128146.77 CNY -> ¥12.8万；361.14 USD -> $361。
 */
export function formatBalanceShort(value, currency) {
  const symbol = currency === 'CNY' ? '¥' : '$'
  if (currency === 'CNY') {
    if (value >= 1e8) return `${symbol}${(value / 1e8).toFixed(2)}亿`
    if (value >= 1e4) return `${symbol}${(value / 1e4).toFixed(1)}万`
    if (Math.abs(value) >= 100) return `${symbol}${Math.round(value)}`
    return formatMoney(value, symbol, 2)
  }
  if (value >= 1e6) return `${symbol}${(value / 1e6).toFixed(1)}M`
  if (value >= 1e4) return `${symbol}${Math.round(value / 1e3)}k`
  if (Math.abs(value) >= 100) return `${symbol}${Math.round(value)}`
  return formatMoney(value, symbol, 2)
}

/** 计费厂商：model 命名空间优先，否则 provider 本身。 */
export function vendorOf(provider, model) {
  const text = String(model ?? '')
  if (text.includes('/')) return text.split('/')[0].toLowerCase()
  const lower = text.toLowerCase()
  return lower !== '' ? lower : String(provider ?? '').toLowerCase()
}

/** 余额样本的陈旧度标签。 */
export function formatAge(timeMs, nowMs = Date.now()) {
  if (!Number.isFinite(timeMs)) return undefined
  const minutes = Math.floor(Math.max(0, nowMs - timeMs) / 60_000)
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes}m 前`
  const hours = Math.floor(minutes / 60)
  return hours < 24 ? `${hours}h 前` : `${Math.floor(hours / 24)}d 前`
}

function formatTokens(tokens) {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`
  return String(tokens)
}

export function stateSession() {
  return { provider: undefined, model: undefined, total: new Map(), turn: new Map() }
}

function addTo(groups, provider, model, usage, timeMs) {
  const key = `${provider ?? '*'}/${model ?? '*'}`
  let group = groups.get(key)
  if (group === undefined) {
    group = { provider, model, peak: EMPTY_BUCKET(), idle: EMPTY_BUCKET() }
    groups.set(key, group)
  }
  const bucket = isPeakHour(timeMs) ? group.peak : group.idle
  bucket.input += Number.isFinite(usage.inputTokens) ? Math.max(0, usage.inputTokens) : 0
  bucket.output += Number.isFinite(usage.outputTokens) ? Math.max(0, usage.outputTokens) : 0
  bucket.cacheRead += Number.isFinite(usage.cacheReadTokens) ? Math.max(0, usage.cacheReadTokens) : 0
  bucket.cacheWrite += Number.isFinite(usage.cacheWriteTokens) ? Math.max(0, usage.cacheWriteTokens) : 0
}

/** 把一个持久事件折进会话状态（总账 + 当前轮）。 */
export function foldEvent(state, event) {
  if (event === null || typeof event !== 'object') return false
  if (Number.isFinite(event.seq)) {
    if (event.seq <= (state.seq ?? -1)) return false
    state.seq = event.seq
  }
  const data = event.data
  if (data === null || typeof data !== 'object') return false
  if (event.type === 'request/context') {
    if (typeof data.provider === 'string') state.provider = data.provider
    if (typeof data.model === 'string') state.model = data.model
    return false
  }
  if (event.type === 'turn/start') {
    state.turn = new Map()
    return false
  }
  if (event.type === 'assistant/message') {
    const usage = data.usage
    if (usage === null || typeof usage !== 'object') return false
    if (![usage.inputTokens, usage.outputTokens, usage.cacheReadTokens, usage.cacheWriteTokens]
      .some(value => typeof value === 'number' && value > 0)) return false
    const time = Number.isFinite(event.time) ? event.time : Date.now()
    addTo(state.total, state.provider, state.model, usage, time)
    addTo(state.turn, state.provider, state.model, usage, time)
    return true
  }
  return false
}

/** 一组 token 分桶的金额与 token 汇总。 */
export function summarize(groups, config, rateFor) {
  let amount = 0
  let pricedTokens = 0
  let unpricedTokens = 0
  let currency = 'USD'
  for (const group of groups.values()) {
    const resolved = rateFor(group.provider, group.model)
    for (const bucketName of BUCKETS) {
      const bucket = group[bucketName]
      const tokens = bucket.input + bucket.cacheRead + bucket.cacheWrite + bucket.output
      if (tokens <= 0) continue
      if (resolved === undefined) {
        unpricedTokens += tokens
        continue
      }
      const rate = resolved.rate
      // DeepSeek 的峰价是谷价 × 2；其他厂商默认不分峰谷，显式倍率优先。
      const deepSeek = phaseApplies(group.provider, group.model, config.showPhase)
      const multiplier = bucketName === 'peak'
        ? (Number.isFinite(rate.peakMultiplier) ? rate.peakMultiplier : (deepSeek ? config.peakMultiplier : 1))
        : (Number.isFinite(rate.idleMultiplier) ? rate.idleMultiplier : (deepSeek ? config.idleMultiplier : 1))
      amount += (bucket.input * rate.inputMiss
        + bucket.cacheRead * rate.inputHit
        + bucket.cacheWrite * (Number.isFinite(rate.cacheWrite) ? rate.cacheWrite : rate.inputMiss)
        + bucket.output * rate.output) * multiplier / 1_000_000
      pricedTokens += tokens
      currency = resolved.currency
    }
  }
  return { amount, pricedTokens, unpricedTokens, currency }
}

/** 峰谷单价只对 DeepSeek 官方规则生效，其他路由要显式打开。 */
export function phaseApplies(provider, model, mode = 'auto') {
  if (mode === 'always') return true
  if (mode === 'never') return false
  const normalized = String(provider ?? '').toLowerCase()
  const official = ['deepseek', 'deepseek-official', 'deepseek-vision'].includes(normalized)
  if (mode === 'official') return official
  return official || /deepseek/iu.test(String(model ?? ''))
}

/** 宽容的额度窗口解析：只取能确定的字段。 */
export function parseQuotaWindows(row) {
  const windows = Array.isArray(row?.windows) ? row.windows : []
  const out = []
  for (const window of windows) {
    if (window === null || typeof window !== 'object') continue
    const number = key => {
      const value = window[key]
      const parsed = typeof value === 'string' ? Number(value.replace(/[^\d.-]/gu, '')) : value
      return Number.isFinite(parsed) ? parsed : undefined
    }
    const remaining = number('remaining') ?? number('left') ?? number('available')
    const total = number('total') ?? number('limit') ?? number('quota')
    const label = typeof window.label === 'string' ? window.label : typeof window.window === 'string' ? window.window : undefined
    const resetAt = typeof window.resetAt === 'string' ? window.resetAt : typeof window.resetsAt === 'string' ? window.resetsAt : undefined
    if (remaining === undefined && total === undefined) continue
    out.push({ label, remaining, total, resetAt })
  }
  return out
}

/** 解析 magpie 的 `/v1/magpie/quotas`，返回 provider -> 余额行。 */
export function parseMagpieQuotas(payload) {
  const rows = Array.isArray(payload?.data) ? payload.data : []
  const map = new Map()
  for (const row of rows) {
    if (row === null || typeof row !== 'object' || typeof row.provider !== 'string') continue
    const raw = typeof row.balance === 'string' ? row.balance.trim() : undefined
    if (raw === undefined) continue
    const currency = raw.startsWith('¥') ? 'CNY' : raw.startsWith('$') ? 'USD' : undefined
    const value = Number(raw.replace(/[^\d.-]/gu, ''))
    if (!Number.isFinite(value) || currency === undefined) continue
    const readAt = typeof row.readAt === 'string' ? Date.parse(row.readAt) : undefined
    map.set(row.provider.toLowerCase(), {
      value,
      currency,
      label: typeof row.name === 'string' && row.name !== '' ? row.name : row.provider,
      windows: parseQuotaWindows(row),
      at: Number.isFinite(readAt) ? readAt : undefined,
    })
  }
  return map
}

/** 底栏用的纯 ASCII 金额：128146 -> 128k，12.3 -> 12.3。 */
function formatAsciiMoney(value) {
  if (value >= 1e6) return `${(value / 1e6).toFixed(1)}M`
  if (value >= 1e3) return `${(value / 1e3).toFixed(0)}k`
  if (value >= 100) return String(Math.round(value))
  return formatMoney(value, '', value > 0 && value < 0.01 ? 4 : 2)
}

/**
 * 终端是否该用纯 ASCII 字段。
 *
 * Windows 的 ACP 常是 936（GBK）：终端本身按 UTF-8 显示正常，但某些复制/粘贴
 * 或剪贴板环节会用 ANSI 代码页把 UTF-8 字节按 GBK 解，得到「宄版椂」这类乱码。
 * 这里只把「非 UTF-8 且非现代终端」判为需要 ASCII；`ascii: always` 可强制
 * ASCII（复制到 GBK 环境也不坏），`never` 强制中文。
 */
export function detectAsciiTerminal(env = process.env, platform = process.platform) {
  if (platform !== 'win32') return false
  const locale = env.LC_ALL ?? env.LC_CTYPE ?? env.LANG ?? ''
  if (/utf-?8/iu.test(locale)) return false
  // 现代终端自己处理 UTF-8。
  if (typeof env.WT_SESSION === 'string' && env.WT_SESSION !== '') return false
  const term = String(env.TERM_PROGRAM ?? '').toLowerCase()
  if (['ghostty', 'vscode', 'wezterm', 'windows-terminal'].includes(term)) return false
  return true
}

/**
 * 底栏文本，按宽度逐级压缩。
 *
 * 中文（`ascii: false`）：
 * `峰时 2h33m 后转平价 · 本轮 ¥0.064 · 会话 ¥0.15 · 余额 ¥12.8万`
 * → `峰时 2h33m · 本轮 ¥0.064 · 会话 ¥0.15 · 余额 ¥12.8万`
 * → `峰时2h33m 本轮¥0.064 会话¥0.15 余额¥12.8万`
 * → `本轮¥0.064 会话¥0.15 余额¥12.8万`
 * → `会话¥0.15 余额¥12.8万` → `余额¥12.8万`
 *
 * 纯 ASCII（`ascii: true`，终端编码不安全时）：
 * `peak 1h51m to offpeak · turn 0.45 · sess 1.99 · bal 128k`
 * → `peak 1h51m>off turn0.45 sess1.99 bal128k`
 * → `turn0.45 sess1.99 bal128k` → `sess1.99 bal128k` → `bal128k`
 *
 * @param parts - `{ turn, session, currency, balance?, tier?, countdown? }`；
 *   `tier` 为 `peak` / `offpeak` / `flat`（flat 不显示峰谷）。
 * @param maxCells - 宽度上限。
 * @param ascii - 是否输出纯 ASCII。
 */
export function buildFooterText(parts, maxCells = 48, ascii = false) {
  const isPeak = parts.tier === 'peak'
  const zhPhase = parts.tier === undefined || parts.tier === 'flat' ? undefined : (isPeak ? '峰时' : '平价')
  const zhNext = isPeak ? '平价' : '峰时'
  const zhNextShort = isPeak ? '平' : '峰'

  if (ascii) {
    const turnA = parts.turn > 0 ? `turn${formatAsciiMoney(parts.turn)}` : undefined
    const sessionA = parts.session > 0 ? `sess${formatAsciiMoney(parts.session)}` : undefined
    const balanceA = parts.balance === undefined ? undefined : `bal${formatAsciiMoney(parts.balance.value)}`
    const phaseFullA = zhPhase === undefined
      ? undefined
      : `${isPeak ? 'peak' : 'offpeak'}${parts.countdown === undefined ? '' : ` ${parts.countdown} to ${isPeak ? 'offpeak' : 'peak'}`}`
    const phaseCompactA = zhPhase === undefined
      ? undefined
      : `${isPeak ? 'peak' : 'offpeak'}${parts.countdown === undefined ? '' : `${parts.countdown}>${isPeak ? 'off' : 'peak'}`}`
    const variants = [
      // ASCII 档连分隔符也只能是 ASCII（`·` 是 U+00B7）。
      { items: [phaseFullA, turnA, sessionA, balanceA], join: ' | ' },
      { items: [phaseCompactA, turnA, sessionA, balanceA], join: ' ' },
      { items: [turnA, sessionA, balanceA], join: ' ' },
      { items: [sessionA, balanceA], join: ' ' },
      { items: [balanceA], join: ' ' },
    ]
    for (const { items, join } of variants) {
      const present = items.filter(Boolean)
      if (present.length === 0) continue
      const text = present.join(join)
      if (cellWidth(text) <= maxCells) return text
    }
    return balanceA ?? sessionA ?? turnA ?? ''
  }

  const symbol = parts.currency === 'CNY' ? '¥' : '$'
  const turnText = parts.turn > 0 ? `本轮 ${formatMoney(parts.turn, symbol)}` : undefined
  const sessionText = parts.session > 0 ? `会话 ${formatMoney(parts.session, symbol)}` : undefined
  const balanceText = parts.balance === undefined
    ? undefined
    : `余额 ${formatBalanceShort(parts.balance.value, parts.balance.currency)}`
  const turnCompact = parts.turn > 0 ? `本轮${compactMoney(parts.turn, symbol)}` : undefined
  const sessionCompact = parts.session > 0 ? `会话${compactMoney(parts.session, symbol)}` : undefined
  const balanceCompact = parts.balance === undefined
    ? undefined
    : `余额${formatBalanceShort(parts.balance.value, parts.balance.currency)}`

  const phaseFull = zhPhase === undefined
    ? undefined
    : `${zhPhase}${parts.countdown === undefined ? '' : ` ${parts.countdown} 后转${zhNext}`}`
  const phaseMid = zhPhase === undefined
    ? undefined
    : `${zhPhase}${parts.countdown === undefined ? '' : ` ${parts.countdown}`}`
  const phaseCompact = zhPhase === undefined
    ? undefined
    : `${zhPhase}${parts.countdown === undefined ? '' : `${parts.countdown}后转${zhNextShort}`}`

  const variants = [
    { items: [phaseFull, turnText, sessionText, balanceText], join: ' · ' },
    { items: [phaseMid, turnText, sessionText, balanceText], join: ' · ' },
    { items: [phaseCompact, turnCompact, sessionCompact, balanceCompact], join: ' ' },
    { items: [turnText, sessionText, balanceText], join: ' · ' },
    { items: [turnCompact, sessionCompact, balanceCompact], join: ' ' },
    { items: [sessionText, balanceText], join: ' · ' },
    { items: [sessionCompact, balanceCompact], join: ' ' },
    { items: [balanceText], join: ' · ' },
  ]
  for (const { items, join } of variants) {
    const present = items.filter(Boolean)
    if (present.length === 0) continue
    const text = present.join(join)
    if (cellWidth(text) <= maxCells) return text
  }
  return balanceText ?? sessionText ?? turnText ?? ''
}

/** 明细文本（hover/诊断用）。 */
export function buildFooterDetail(parts) {
  const symbol = parts.currency === 'CNY' ? '¥' : '$'
  const pieces = []
  if (parts.session > 0) pieces.push(`会话 ${formatMoney(parts.session, symbol, 4)}`)
  if (parts.turn > 0) pieces.push(`本轮 ${formatMoney(parts.turn, symbol, 4)}`)
  if (parts.unpricedTokens > 0) pieces.push(`未计价 ${formatTokens(parts.unpricedTokens)} tok`)
  if (parts.model !== undefined) pieces.push(`模型 ${parts.model}`)
  if (parts.balance !== undefined) {
    const balanceSymbol = parts.balance.currency === 'CNY' ? '¥' : '$'
    const age = formatAge(parts.balance.at)
    pieces.push(`余额 ${balanceSymbol}${parts.balance.value.toFixed(2)}（${parts.balance.label}，magpie${age === undefined ? '' : `，${age}`}）`)
    for (const window of parts.balance.windows ?? []) {
      const label = window.label ?? '额度'
      const ratio = window.remaining !== undefined && window.total !== undefined && window.total > 0
        ? ` ${Math.round((window.remaining / window.total) * 100)}%`
        : ''
      pieces.push(`${label} 剩余 ${window.remaining ?? '?'}/${window.total ?? '?'}${ratio}${window.resetAt === undefined ? '' : `，${window.resetAt} 重置`}`)
    }
  }
  pieces.push('按单价估算，非账单')
  return pieces.join('；')
}

/** 配置归一化：所有值都有确定的兜底。 */
export function normalizeConfig(raw) {
  const config = raw !== null && typeof raw === 'object' ? raw : {}
  return {
    maxCells: Number.isInteger(config.maxCells) && config.maxCells >= 8 && config.maxCells <= 60 ? config.maxCells : 48,
    unpriced: config.unpriced === 'hide' ? 'hide' : 'label',
    prices: config.prices !== null && typeof config.prices === 'object' && !Array.isArray(config.prices) ? config.prices : {},
    pricesFile: config.pricesFile === false ? undefined : (typeof config.pricesFile === 'string' && config.pricesFile !== '' ? config.pricesFile : DEFAULT_PRICES_FILE()),
    peakMultiplier: Number.isFinite(config.peakMultiplier) ? config.peakMultiplier : 2,
    idleMultiplier: Number.isFinite(config.idleMultiplier) ? config.idleMultiplier : 1,
    modelsDev: config.modelsDev === false ? false : true,
    modelsDevUrl: typeof config.modelsDevUrl === 'string' && config.modelsDevUrl !== '' ? config.modelsDevUrl : DEFAULT_CATALOG_URL,
    catalogCache: typeof config.catalogCache === 'string' && config.catalogCache !== '' ? config.catalogCache : DEFAULT_CATALOG_CACHE(),
    fxUrl: typeof config.fxUrl === 'string' && config.fxUrl !== '' ? config.fxUrl : DEFAULT_FX_URL,
    fxCacheFile: typeof config.fxCacheFile === 'string' && config.fxCacheFile !== '' ? config.fxCacheFile : DEFAULT_FX_CACHE(),
    usdToCny: Number.isFinite(config.usdToCny) && config.usdToCny > 0 ? config.usdToCny : undefined,
    currency: config.currency === 'USD' || config.currency === 'CNY' ? config.currency : 'auto',
    showPhase: ['always', 'never', 'official'].includes(config.showPhase) ? config.showPhase : 'auto',
    showCountdown: config.showCountdown !== false,
    // 终端编码不安全的 Windows 环境用纯 ASCII，避免中文被按 GBK 解释成乱码。
    ascii: config.ascii === true || config.ascii === 'always'
      ? 'always'
      : config.ascii === false || config.ascii === 'never'
        ? 'never'
        : 'auto',
    balance: config.balance !== false,
    balanceRefreshMs: Number.isInteger(config.balanceRefreshMs) && config.balanceRefreshMs >= 10_000 ? config.balanceRefreshMs : 300_000,
    magpieEnabled: config.magpie?.enabled !== false,
    magpieOrigin: typeof config.magpie?.origin === 'string' && config.magpie.origin !== '' ? config.magpie.origin : 'http://127.0.0.1:3425',
    magpieKeyEnv: typeof config.magpie?.keyEnv === 'string' ? config.magpie.keyEnv : 'MAGPIE_GATEWAY_KEY',
    pollMs: Number.isInteger(config.pollMs) && config.pollMs >= 500 ? config.pollMs : 2000,
    logRoot: typeof config.logRoot === 'string' && config.logRoot !== '' ? config.logRoot : DEFAULT_LOG_ROOT(),
    debugFile: typeof config.debugFile === 'string' && config.debugFile !== '' ? config.debugFile : join(pluginDataDir(), 'client-debug.json'),
    catalogRefreshMs: Number.isInteger(config.catalogRefreshMs) && config.catalogRefreshMs >= 0 ? config.catalogRefreshMs : 86_400_000,
  }
}

export { expandHome, readJson }
