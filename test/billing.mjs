/**
 * 余额层的纯函数测试：官方响应解析、中转站探测解析、路由匹配。
 *
 *   node test/billing.mjs
 */

import { strict as assert } from 'node:assert'
import {
  OFFICIAL_ADAPTERS,
  adapterKeyForRoute,
  adapterForRoute,
  isOfficialBaseUrl,
  routeKeyRefCandidates,
  parseSub2ApiUsage,
  parseNewApiStatus,
  collectBilling,
} from '../lib/billing.mjs'

// 1. DeepSeek 官方余额。
{
  const parsed = OFFICIAL_ADAPTERS.deepseek.parse({
    is_available: true,
    balance_infos: [{ currency: 'CNY', total_balance: '128.50', granted_balance: '0.00', topped_up_balance: '128.50' }],
  })
  assert.equal(parsed.currency, 'CNY')
  assert.equal(parsed.totalBalance, 128.5)
  assert.equal(parsed.toppedUpBalance, 128.5)
  assert.equal(parsed.isAvailable, true)
  console.log('ok DeepSeek 余额解析')
}

// 2. 月之暗面。
{
  const parsed = OFFICIAL_ADAPTERS.moonshot.parse({
    data: { available_balance: 42.1, voucher_balance: 2, cash_balance: 40.1 },
  })
  assert.equal(parsed.totalBalance, 42.1)
  assert.equal(parsed.grantedBalance, 2)
  console.log('ok 月之暗面余额解析')
}

// 3. 智谱 / 硅基流动 / 阶跃。
{
  assert.equal(OFFICIAL_ADAPTERS.zhipu.parse({ balance: { available: 9.9 } }).totalBalance, 9.9)
  assert.equal(OFFICIAL_ADAPTERS.siliconflow.parse({ data: { balance: 3.5 } }).totalBalance, 3.5)
  assert.equal(OFFICIAL_ADAPTERS.stepfun.parse({ balance: 7, total_cash_balance: 5 }).totalBalance, 7)
  console.log('ok 智谱 / 硅基流动 / 阶跃解析')
}

// 4. xAI 美分 → 美元；OpenRouter 余额 = 总额 − 已用。
{
  assert.equal(OFFICIAL_ADAPTERS.xai.parse({ total: { val: -1234 } }).totalBalance, 12.34)
  assert.equal(OFFICIAL_ADAPTERS.openrouter.parse({ data: { total_credits: 100, total_usage: 30 } }).totalBalance, 70)
  console.log('ok xAI / OpenRouter 解析')
}

// 5. 路由 → 适配器与 ref 候选。
{
  assert.equal(adapterKeyForRoute('deepseek'), 'deepseek')
  assert.equal(adapterKeyForRoute('deepseek-official'), 'deepseek')
  assert.equal(adapterKeyForRoute('kimi-coding'), 'moonshot')
  assert.equal(adapterKeyForRoute('zai-coding-cn'), 'zhipu')
  assert.equal(adapterKeyForRoute('grok'), 'xai')
  assert.equal(adapterKeyForRoute('unknown-route'), undefined)
  assert.deepEqual(routeKeyRefCandidates('my-relay'), ['MY_RELAY_API_KEY'])
  assert.deepEqual(routeKeyRefCandidates('kimi-coding'), ['KIMI_CODING_API_KEY', 'KIMI_API_KEY'])
  console.log('ok 路由匹配与 ref 候选')
}

// 6. 官方域名判定。
{
  assert.equal(isOfficialBaseUrl('https://api.deepseek.com'), true)
  assert.equal(isOfficialBaseUrl('https://api.deepseek.com/v1'), true)
  assert.equal(isOfficialBaseUrl('https://relay.example.com/v1'), false)
  assert.equal(isOfficialBaseUrl('not a url'), false)
  console.log('ok 官方域名判定')
}

// 7. Sub2API 与 New API 解析。
{
  const sub2 = parseSub2ApiUsage({ balance: 12.5, quota: 100, used_quota: 40 })
  assert.equal(sub2.balance, 12.5)
  assert.equal(sub2.windows[0].usedPercent, 40)
  assert.equal(sub2.windows[0].remainingPercent, 60)

  const newApi = parseNewApiStatus({ data: { ratio: 0.25 } })
  assert.equal(newApi.windows[0].kind, 'billing')
  assert.equal(newApi.windows[0].usedPercent, 25)

  assert.equal(parseSub2ApiUsage({ nothing: true }), null)
  assert.equal(parseNewApiStatus({ data: {} }), null)
  console.log('ok 中转站响应解析')
}

// 8. 自定义余额端点覆盖。
{
  const adapter = adapterForRoute('my-relay', { 'my-relay': { url: 'https://relay.example.com/api/me', label: '我的中转', currency: 'CNY' } })
  assert.equal(adapter.url, 'https://relay.example.com/api/me')
  assert.equal(adapter.displayName, '我的中转')
  assert.equal(adapter.parse({ data: { balance: 8.8 } }).totalBalance, 8.8)
  console.log('ok 自定义余额端点')
}

// 9. 没配路由、只有厂商 key：固定列表兜底查官方余额。
await (async () => {
  const originalFetch = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), auth: init?.headers?.authorization })
    if (String(url).includes('api.deepseek.com')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '88.8' }] }),
      }
    }
    return { ok: false, status: 404, json: async () => ({}) }
  }
  try {
    const { rows } = await collectBilling({
      providers: {},
      resolveKey: async ref => (ref === 'DEEPSEEK_API_KEY' ? 'sk-test' : undefined),
      timeoutMs: 1_000,
    })
    assert.equal(rows.length, 1)
    assert.equal(rows[0].route, 'deepseek')
    assert.equal(rows[0].status, 'ok')
    assert.equal(rows[0].totalBalance, 88.8)
    assert.equal(calls.length, 1, '只该请求命中 key 的厂商')
    assert.equal(calls[0].auth, 'Bearer sk-test')
    console.log('ok 无路由但有 key · 官方余额兜底 ¥' + rows[0].totalBalance)
  } finally {
    globalThis.fetch = originalFetch
  }
})()

console.log('全部通过')
