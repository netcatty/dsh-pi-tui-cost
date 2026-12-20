/**
 * 余额与额度查询（host 侧用）：不依赖 magpie。
 *
 * 两种来源，按 llm-pi-ai 路由的形态选择：
 * - 官方端点：DeepSeek / 月之暗面 / 智谱 / 硅基流动 / 阶跃星辰 / xAI / OpenRouter，
 *   都是 Bearer + 固定 JSON 形状。
 * - 第三方中转站（baseURL 指向非官方域）：探测 Sub2API `/v1/usage` 与
 *   New API `/api/status`，读出余额或滚动额度窗口；读不出就报状态，绝不猜金额。
 *
 * key 一律由调用方通过凭据 seam 解析后传入，这里不碰存储。
 *
 * @module @netcatty/dsh-pi-tui-cost/billing
 */

const FETCH_TIMEOUT_MS = 8_000

function toNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

function round1(value) {
  return Math.round(value * 10) / 10
}

function clampPercent(value) {
  return Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : undefined
}

/** 一个额度窗口。 */
function windowOf(kind, usedPercent, resetsAt) {
  const used = clampPercent(usedPercent)
  if (used === undefined) return undefined
  return {
    kind,
    usedPercent: round1(used),
    remainingPercent: round1(Math.max(0, 100 - used)),
    ...(resetsAt === undefined ? {} : { resetsAt }),
  }
}

/** 官方余额适配器：路由名 → 端点与响应解析。 */
export const OFFICIAL_ADAPTERS = {
  deepseek: {
    displayName: 'DeepSeek',
    url: 'https://api.deepseek.com/user/balance',
    keys: ['deepseek', 'deepseek-official'],
    parse: data => {
      const info = Array.isArray(data?.balance_infos) ? data.balance_infos[0] : undefined
      return {
        currency: typeof info?.currency === 'string' ? info.currency : 'CNY',
        totalBalance: toNumber(info?.total_balance),
        grantedBalance: toNumber(info?.granted_balance),
        toppedUpBalance: toNumber(info?.topped_up_balance),
        isAvailable: typeof data?.is_available === 'boolean' ? data.is_available : undefined,
      }
    },
  },
  moonshot: {
    displayName: '月之暗面',
    url: 'https://api.moonshot.cn/v1/users/me/balance',
    keys: ['moonshot', 'kimi', 'kimi-coding'],
    parse: data => ({
      currency: 'CNY',
      totalBalance: toNumber(data?.data?.available_balance),
      grantedBalance: toNumber(data?.data?.voucher_balance),
      toppedUpBalance: toNumber(data?.data?.cash_balance),
    }),
  },
  zhipu: {
    displayName: '智谱 AI',
    url: 'https://open.bigmodel.cn/api/paas/v4/balance',
    keys: ['zhipu', 'glm', 'bigmodel', 'zai-coding-cn'],
    parse: data => ({
      currency: 'CNY',
      totalBalance: toNumber(data?.balance?.available) ?? toNumber(data?.balance?.total),
    }),
  },
  siliconflow: {
    displayName: '硅基流动',
    url: 'https://api.siliconflow.cn/v1/user/info',
    keys: ['siliconflow', 'silicon'],
    parse: data => ({
      currency: 'CNY',
      totalBalance: toNumber(data?.data?.balance ?? data?.balance ?? data?.data?.balance_cny),
    }),
  },
  stepfun: {
    displayName: '阶跃星辰',
    url: 'https://api.stepfun.com/v1/accounts',
    keys: ['stepfun'],
    parse: data => ({
      currency: 'CNY',
      totalBalance: toNumber(data?.balance),
      toppedUpBalance: toNumber(data?.total_cash_balance),
      grantedBalance: toNumber(data?.total_voucher_balance),
    }),
  },
  xai: {
    displayName: 'xAI',
    url: 'https://api.x.ai/v1/billing/credits',
    keys: ['xai', 'grok'],
    parse: data => {
      const cents = toNumber(data?.total?.val)
      return {
        currency: 'USD',
        // 接口给的是美分。
        totalBalance: cents === undefined ? undefined : Math.abs(cents) / 100,
      }
    },
  },
  openrouter: {
    displayName: 'OpenRouter',
    url: 'https://openrouter.ai/api/v1/credits',
    keys: ['openrouter'],
    parse: data => {
      const total = toNumber(data?.data?.total_credits ?? data?.total_credits)
      const used = toNumber(data?.data?.total_usage ?? data?.total_usage)
      if (total === undefined) return { currency: 'USD' }
      return { currency: 'USD', totalBalance: used === undefined ? total : total - used }
    },
  },
}

/** 官方端点 host：这些域不当中转站探测。 */
const OFFICIAL_HOSTS = new Set([
  'api.deepseek.com',
  'api.openai.com',
  'open.bigmodel.cn',
  'api.moonshot.cn',
  'api.siliconflow.cn',
  'api.stepfun.com',
  'api.x.ai',
  'api.anthropic.com',
  'generativelanguage.googleapis.com',
  'openrouter.ai',
])

/** 路由 id → 已知官方适配器键（含常见别名）。 */
export function adapterKeyForRoute(route) {
  const normalized = String(route ?? '').toLowerCase()
  for (const [key, adapter] of Object.entries(OFFICIAL_ADAPTERS)) {
    if (adapter.keys.includes(normalized)) return key
  }
  return undefined
}

/** 校验并用新的官方适配器覆盖（配置里的 `balanceProviders`）。 */
export function adapterForRoute(route, custom) {
  const key = adapterKeyForRoute(route)
  if (key !== undefined) {
    const adapter = { ...OFFICIAL_ADAPTERS[key], key }
    const override = custom?.[key]
    if (override !== null && typeof override === 'object' && typeof override.url === 'string') {
      return { ...adapter, url: override.url }
    }
    return adapter
  }
  const raw = String(route ?? '').toLowerCase()
  const override = custom?.[raw]
  if (override !== null && typeof override === 'object' && typeof override.url === 'string') {
    return {
      key: raw,
      displayName: typeof override.label === 'string' ? override.label : raw,
      url: override.url,
      keys: [raw],
      parse: data => ({ currency: typeof override.currency === 'string' ? override.currency : 'CNY', totalBalance: pickAmount(data) }),
    }
  }
  return undefined
}

/** 宽容取数：第一个匹配键名下的有限数。 */
function pickAmount(value, depth = 0) {
  if (value === null || typeof value !== 'object' || depth > 4) return undefined
  const amount = /balance|credit|remaining|available/iu
  for (const [key, item] of Object.entries(value)) {
    if (amount.test(key)) {
      const number = toNumber(item)
      if (number !== undefined) return number
    }
  }
  for (const item of Object.values(value)) {
    if (item !== null && typeof item === 'object') {
      const found = pickAmount(item, depth + 1)
      if (found !== undefined) return found
    }
  }
  return undefined
}

export function originOf(baseURL) {
  try {
    return new URL(baseURL).origin
  } catch {
    return baseURL
  }
}

/** baseURL 是否指向已知官方端点（中转站面板应排除）。 */
export function isOfficialBaseUrl(baseURL) {
  const origin = originOf(baseURL)
  let host
  try {
    host = new URL(origin).host
  } catch {
    return false
  }
  return OFFICIAL_HOSTS.has(host)
}

/** 路由 key 的约定 ref 候选：`<ROUTE>_API_KEY`，外加目录的 ambient 名。 */
export function routeKeyRefCandidates(route) {
  const base = `${String(route).replaceAll('-', '_').toUpperCase()}_API_KEY`
  const extra = { 'kimi-coding': ['KIMI_API_KEY'], 'opencode-go': ['OPENCODE_API_KEY'] }[route] ?? []
  return [base, ...extra]
}

/** 依次解析候选 ref，返回第一个非空值。 */
export async function firstResolvedRef(refs, resolveKey) {
  for (const ref of refs) {
    if (typeof ref !== 'string' || ref === '') continue
    const value = await resolveKey(ref)
    if (typeof value === 'string' && value !== '') return { ref, value }
  }
  return undefined
}

async function fetchJson(url, apiKey, timeoutMs = FETCH_TIMEOUT_MS) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(url, {
      headers: {
        accept: 'application/json',
        ...(apiKey === undefined ? {} : { authorization: `Bearer ${apiKey}` }),
      },
      signal: controller.signal,
    })
    if (!response.ok) return { ok: false, status: response.status }
    return { ok: true, status: response.status, data: await response.json() }
  } catch (error) {
    return { ok: false, status: 0, error: String(error) }
  } finally {
    clearTimeout(timer)
  }
}

/** 官方余额查询；`apiKey` 缺失时返回 unconfigured。 */
export async function queryOfficial(adapter, apiKey, route, timeoutMs) {
  const row = {
    route,
    displayName: adapter.displayName,
    source: 'official',
    keys: adapter.keys,
  }
  if (typeof apiKey !== 'string' || apiKey === '') return { ...row, status: 'unconfigured' }
  const result = await fetchJson(adapter.url, apiKey, timeoutMs)
  if (!result.ok) {
    const status = result.status === 401 || result.status === 403 ? 'unauthorized' : 'unreachable'
    return { ...row, status, httpStatus: result.status, error: result.error }
  }
  let parsed
  try {
    parsed = adapter.parse(result.data)
  } catch {
    return { ...row, status: 'invalid' }
  }
  if (parsed === undefined || (parsed.totalBalance === undefined && parsed.grantedBalance === undefined && parsed.toppedUpBalance === undefined)) {
    return { ...row, status: 'invalid' }
  }
  return { ...row, status: 'ok', ...parsed }
}

/** 解析 Sub2API `/v1/usage`：窗口优先，其次钱包余额。 */
export function parseSub2ApiUsage(data) {
  if (data === null || typeof data !== 'object') return null
  const balance = toNumber(data.balance)
  const total = toNumber(data.quota ?? data.total_quota ?? data.limit)
  const used = toNumber(data.used_quota ?? data.usage)
  if (balance === undefined && total === undefined) return null
  const windows = []
  if (total !== undefined && used !== undefined && total > 0) {
    const window = windowOf('weekly', (used / total) * 100)
    if (window !== undefined) windows.push(window)
  }
  return {
    ...(balance === undefined ? {} : { balance }),
    ...(windows.length === 0 ? {} : { windows }),
  }
}

/** 解析 New API `/api/status`：只有已用比例，不猜金额。 */
export function parseNewApiStatus(data) {
  if (data === null || typeof data !== 'object') return null
  const inner = data.data
  if (inner === null || typeof inner !== 'object') return null
  const ratio = toNumber(inner.ratio)
  const used = toNumber(inner.used_quota)
  const total = toNumber(inner.total_quota ?? inner.quota)
  let percent
  if (ratio !== undefined) percent = ratio * 100
  else if (total !== undefined && used !== undefined && total > 0) percent = (used / total) * 100
  if (percent === undefined) return null
  const window = windowOf('billing', percent)
  return window === undefined ? null : { windows: [window] }
}

function endpointOf(baseURL, path) {
  try {
    return new URL(path, baseURL).toString()
  } catch {
    return undefined
  }
}

/** 中转站额度探测：先 Sub2API，再 New API。 */
export async function queryRelay(route, baseURL, apiKey, timeoutMs) {
  const row = {
    route,
    displayName: route,
    source: 'relay',
    origin: originOf(baseURL),
    keys: [route],
  }
  if (typeof apiKey !== 'string' || apiKey === '') return { ...row, status: 'unconfigured' }
  if (isOfficialBaseUrl(baseURL)) return { ...row, status: 'skipped' }
  const sub2 = endpointOf(baseURL, '/v1/usage')
  if (sub2 !== undefined) {
    const result = await fetchJson(sub2, apiKey, timeoutMs)
    if (result.ok) {
      const parsed = parseSub2ApiUsage(result.data)
      if (parsed !== null) {
        return { ...row, kind: 'sub2api', status: 'ok', ...(parsed.balance === undefined ? {} : { totalBalance: parsed.balance }), ...(parsed.windows === undefined ? {} : { windows: parsed.windows }), currency: undefined }
      }
      return { ...row, kind: 'sub2api', status: 'invalid' }
    }
    if (result.status !== 404) {
      return { ...row, kind: 'sub2api', status: result.status === 401 || result.status === 403 ? 'unauthorized' : 'unreachable' }
    }
  }
  const newApi = endpointOf(baseURL, '/api/status')
  if (newApi !== undefined) {
    const result = await fetchJson(newApi, apiKey, timeoutMs)
    if (result.ok) {
      const parsed = parseNewApiStatus(result.data)
      if (parsed !== null) return { ...row, kind: 'new-api', status: 'ok', ...(parsed.windows === undefined ? {} : { windows: parsed.windows }) }
      return { ...row, kind: 'new-api', status: 'invalid' }
    }
    if (result.status !== 404) {
      return { ...row, kind: 'new-api', status: result.status === 401 || result.status === 403 ? 'unauthorized' : 'unreachable' }
    }
  }
  return { ...row, status: 'unreachable' }
}

/**
 * 遍历 llm-pi-ai 的 provider 配置，查每个可解析 key 的路由。
 *
 * @param input.providers - `{ [route]: { apiKeyEnv?, baseURL?, displayName? } }`
 * @param input.resolveKey - `ref => Promise<string | undefined>`
 * @param input.customBalances - 配置里的 `balanceProviders` 覆盖
 */
export async function collectBilling({ providers, resolveKey, customBalances, timeoutMs }) {
  const rows = []
  const entries = Object.entries(providers ?? {})
  const covered = new Set()
  for (const [route, entry] of entries) {
    if (entry === null || typeof entry !== 'object') continue
    // magpie 是本插件余额兜底的那块额度板，不当第三方中转站探测。
    if (/^magpie(?:$|-)/u.test(route)) continue
    covered.add(route.toLowerCase())
    const refs = [typeof entry.apiKeyEnv === 'string' ? entry.apiKeyEnv : undefined, ...routeKeyRefCandidates(route)]
    const hit = await firstResolvedRef(refs, resolveKey)
    const adapter = adapterForRoute(route, customBalances)
    if (adapter !== undefined && isOfficialBaseUrlSafe(entry.baseURL, adapter)) {
      const row = await queryOfficial(adapter, hit?.value, route, timeoutMs)
      rows.push({ ...row, displayName: typeof entry.displayName === 'string' && entry.displayName !== '' ? entry.displayName : row.displayName })
      continue
    }
    if (typeof entry.baseURL === 'string' && entry.baseURL !== '' && !isOfficialBaseUrl(entry.baseURL)) {
      const row = await queryRelay(route, entry.baseURL, hit?.value, timeoutMs)
      rows.push({ ...row, displayName: typeof entry.displayName === 'string' && entry.displayName !== '' ? entry.displayName : row.displayName })
    }
  }

  // 没有配置路由、但凭据里已有厂商 key 的场景（手动填模型参数、内置目录直连）：
  // 按约定 ref 逐个试，命中才查，避免给没配的厂商刷 unconfigured 行。
  for (const [key, adapter] of Object.entries(OFFICIAL_ADAPTERS)) {
    if (adapter.keys.some(alias => covered.has(alias))) continue
    const hit = await firstResolvedRef(routeKeyRefCandidates(key), resolveKey)
    if (hit === undefined) continue
    rows.push(await queryOfficial(adapter, hit.value, key, timeoutMs))
  }
  return { at: Date.now(), rows }
}

/** 有官方适配器且 baseURL 没被改成第三方时走官方端点。 */
function isOfficialBaseUrlSafe(baseURL, adapter) {
  if (typeof baseURL !== 'string' || baseURL === '') return true
  return isOfficialBaseUrl(baseURL) || baseURL === adapter.url
}
