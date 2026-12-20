/**
 * 数据层冒烟：不依赖 pi-tui 运行时，只验证纯函数与真实会话日志的解析。
 *
 *   node test/smoke.mjs
 */

import { strict as assert } from 'node:assert'
import {
  stateSession,
  foldEvent,
  summarize,
  buildFooterText,
  formatBalanceShort,
  formatMoney,
  parseMagpieQuotas,
  normalizeConfig,
  matchRate,
  vendorOf,
  findSessionLog,
  readSessionEvents,
  cellWidth,
  pricingPhase,
  tierAt,
  formatCountdown,
  detectAsciiTerminal,
} from '../lib/data.mjs'

const config = normalizeConfig({})

// 1. 事件折叠：turn 边界重置「本轮」，total 累计整场。
{
  const state = stateSession()
  foldEvent(state, { type: 'request/context', data: { provider: 'magpie', model: 'deepseek/deepseek-flash' } })
  foldEvent(state, { type: 'turn/start', data: {} })
  foldEvent(state, {
    type: 'assistant/message',
    time: Date.UTC(2026, 10, 25, 10, 30, 0),
    data: { usage: { inputTokens: 1_000_000, outputTokens: 0 } },
  })
  foldEvent(state, {
    type: 'assistant/message',
    time: Date.UTC(2026, 10, 25, 10, 30, 1),
    data: { usage: { inputTokens: 0, outputTokens: 1_000_000 } },
  })
  foldEvent(state, { type: 'turn/start', data: {} })
  foldEvent(state, {
    type: 'assistant/message',
    time: Date.UTC(2026, 10, 25, 10, 30, 2),
    data: { usage: { inputTokens: 1000, outputTokens: 0 } },
  })

  const rateFor = () => ({ rate: { inputMiss: 1, inputHit: 0.02, output: 4 }, currency: 'CNY' })
  const total = summarize(state.total, config, rateFor)
  const turn = summarize(state.turn, config, rateFor)
  assert.equal(total.pricedTokens, 2_001_000)
  assert.ok(Math.abs(total.amount - 5.001) < 1e-9, `total ${total.amount}`)
  assert.ok(Math.abs(turn.amount - 0.001) < 1e-9, `turn ${turn.amount}`)
  assert.equal(state.provider, 'magpie')
  assert.equal(state.model, 'deepseek/deepseek-flash')
  console.log('ok 事件折叠 · 会话 ¥' + total.amount.toFixed(3) + ' / 本轮 ¥' + turn.amount.toFixed(3))
}

// 1b. 峰谷档位与倍率：工作日峰段 ×2；周末/节假日/峰谷前/非 DeepSeek ×1。
{
  assert.equal(tierAt(Date.UTC(2026, 10, 25, 2, 0)), 'peak', '周三 10:00 应峰时')
  assert.equal(tierAt(Date.UTC(2026, 10, 25, 10, 30)), 'offPeak', '周三 18:30 应平价')
  assert.equal(tierAt(Date.UTC(2026, 10, 28, 2, 0)), 'offPeak', '周六应全谷')
  assert.equal(tierAt(Date.UTC(2026, 9, 1, 2, 0)), 'offPeak', '国庆应全谷')
  assert.equal(tierAt(Date.UTC(2026, 7, 1, 2, 0)), 'flat', '峰谷时代前应为基础价')

  const rateFor = () => ({ rate: { inputMiss: 1, inputHit: 0.02, output: 4 }, currency: 'CNY' })
  const amountAt = (timeMs, provider = 'magpie', model = 'deepseek/deepseek-flash') => {
    const state = stateSession()
    foldEvent(state, { type: 'request/context', data: { provider, model } })
    foldEvent(state, { type: 'assistant/message', time: timeMs, data: { usage: { inputTokens: 1_000_000 } } })
    return summarize(state.total, config, rateFor).amount
  }
  assert.equal(amountAt(Date.UTC(2026, 10, 25, 2, 0)), 2, '峰时 ×2')
  assert.equal(amountAt(Date.UTC(2026, 10, 25, 10, 30)), 1, '平价 ×1')
  assert.equal(amountAt(Date.UTC(2026, 10, 28, 2, 0)), 1, '周末 ×1')
  assert.equal(amountAt(Date.UTC(2026, 9, 1, 2, 0)), 1, '节假日 ×1')
  assert.equal(amountAt(Date.UTC(2026, 7, 1, 2, 0)), 1, '峰谷时代前 ×1')
  assert.equal(amountAt(Date.UTC(2026, 10, 25, 2, 0), 'magpie', 'grok-4.7'), 1, '非 DeepSeek 不加倍')

  // 15:27（北京）→ 18:00 转平价。
  const phase = pricingPhase(Date.UTC(2026, 10, 25, 7, 27))
  assert.equal(phase.peak, true)
  assert.equal(phase.nextAt, Date.UTC(2026, 10, 25, 10, 0))
  assert.equal(formatCountdown(phase.nextAt - Date.UTC(2026, 10, 25, 7, 27)), '2h33m')
  console.log('ok 峰谷档位 · 峰时 ×2，其余 ×1，15:27 距转平价 2h33m')
}

// 2. 重复 seq 只计一次。
{
  const state = stateSession()
  const event = { seq: 5, type: 'assistant/message', data: { usage: { inputTokens: 1000 } } }
  foldEvent(state, event)
  foldEvent(state, event)
  const group = state.total.get('*/*')
  assert.equal(group.peak.input + group.idle.input, 1000)
  console.log('ok seq 去重')
}

// 3. 底栏文本压缩。
{
  const full = buildFooterText({ turn: 0.0642, session: 0.15, currency: 'CNY', balance: { value: 128146.77, currency: 'CNY' } }, 60)
  const tight = buildFooterText({ turn: 0.0642, session: 0.15, currency: 'CNY', balance: { value: 128146.77, currency: 'CNY' } }, 20)
  const onlyBalance = buildFooterText({ turn: 0.0642, session: 0.15, currency: 'CNY', balance: { value: 128146.77, currency: 'CNY' } }, 12)
  assert.equal(full, '本轮 ¥0.064 · 会话 ¥0.15 · 余额 ¥12.8万')
  assert.ok(cellWidth(tight) <= 20, tight)
  assert.equal(onlyBalance, '余额 ¥12.8万')

  const parts = {
    turn: 0.276, session: 0.733, currency: 'CNY',
    balance: { value: 128146.77, currency: 'CNY' },
    tier: 'peak', countdown: '2h33m',
  }
  const withPhase = buildFooterText(parts, 70)
  const compressed = buildFooterText(parts, 48)
  const noPhase = buildFooterText(parts, 30)
  assert.equal(withPhase, '峰时 2h33m 后转平价 · 本轮 ¥0.276 · 会话 ¥0.733 · 余额 ¥12.8万')
  assert.equal(compressed, '峰时2h33m后转平 本轮¥0.28 会话¥0.73 余额¥12.8万')
  assert.ok(!noPhase.includes('峰时'), noPhase)
  assert.equal(noPhase, '会话 ¥0.733 · 余额 ¥12.8万')

  // 终端编码不安全时的纯 ASCII 形态。
  const asciiParts = {
    turn: 0.45, session: 1.99, currency: 'CNY',
    balance: { value: 128146.77, currency: 'CNY' },
    tier: 'peak', countdown: '1h51m',
  }
  const asciiFull = buildFooterText(asciiParts, 60, true)
  const asciiTight = buildFooterText(asciiParts, 48, true)
  const asciiOnly = buildFooterText(asciiParts, 12, true)
  assert.equal(asciiFull, 'peak 1h51m to offpeak | turn0.45 | sess1.99 | bal128k')
  assert.ok(cellWidth(asciiTight) <= 48, asciiTight)
  assert.ok(!/[^\x20-\x7e]/u.test(asciiFull), 'ASCII 档不能含非 ASCII 字符')
  assert.equal(asciiOnly, 'bal128k')
  assert.equal(detectAsciiTerminal({}, 'win32'), true)
  assert.equal(detectAsciiTerminal({ LANG: 'en_US.UTF-8' }, 'win32'), false)
  assert.equal(detectAsciiTerminal({}, 'linux'), false)
  console.log('ok 底栏压缩 ·', full, '|', compressed, '|', asciiTight)
}

// 4. 余额短形式。
{
  assert.equal(formatBalanceShort(128146.77, 'CNY'), '¥12.8万')
  assert.equal(formatBalanceShort(361.14, 'USD'), '$361')
  assert.equal(formatBalanceShort(1000, 'CNY'), '¥1000')
  assert.equal(formatBalanceShort(0.5, 'CNY'), '¥0.5')
  console.log('ok 余额格式')
}

// 5. magpie 额度板解析（真实接口形态）。
{
  const map = parseMagpieQuotas({
    data: [
      { provider: 'deepseek', name: 'DeepSeek', kind: 'balance', windows: [], balance: '¥128146.77', readAt: '2026-11-25T14:45:48+08:00' },
      { provider: 'opencode-zen-free', windows: [] },
      { provider: 'bad', balance: 'n/a' },
    ],
  })
  assert.equal(map.get('deepseek').value, 128146.77)
  assert.equal(map.get('deepseek').currency, 'CNY')
  assert.equal(map.has('opencode-zen-free'), false)
  assert.equal(map.has('bad'), false)
  console.log('ok magpie 解析 ·', map.get('deepseek').label)
}

// 6. 价格表匹配与厂商推导。
{
  const prices = { 'deepseek/*': { inputMiss: 1, inputHit: 0.02, output: 4 } }
  assert.equal(matchRate(prices, 'magpie', 'deepseek/deepseek-flash'), undefined)
  assert.equal(matchRate(prices, 'deepseek', 'deepseek-flash').key, 'deepseek/*')
  assert.equal(matchRate({ '*': { inputMiss: 1, inputHit: 0.02, output: 4 } }, 'magpie', 'x/y').key, '*')
  assert.equal(vendorOf('magpie', 'deepseek/deepseek-flash'), 'deepseek')
  assert.equal(vendorOf('ark', 'grok-4.7'), 'grok-4.7')
  console.log('ok 价格匹配')
}

// 7. 真实会话日志（存在就解析；选最新的一份）。
{
  const { readdirSync, statSync } = await import('node:fs')
  const { join } = await import('node:path')
  const root = config.logRoot
  let newest
  try {
    for (const workspace of readdirSync(root, { withFileTypes: true })) {
      if (!workspace.isDirectory()) continue
      for (const id of readdirSync(join(root, workspace.name), { withFileTypes: true })) {
        if (!id.isDirectory()) continue
        const path = findSessionLog(root, id.name)
        if (path === undefined) continue
        const mtime = statSync(path).mtimeMs
        if (newest === undefined || mtime > newest.mtime) newest = { id: id.name, path, mtime }
      }
    }
  } catch {
    newest = undefined
  }
  if (newest === undefined) {
    console.log('skip 真实日志：sessions 目录为空')
  } else {
    const events = readSessionEvents(newest.path)
    assert.ok(events.length > 0, 'events')
    const state = stateSession()
    for (const event of events) foldEvent(state, event)
    assert.ok(state.total.size > 0, 'no usage in newest log')
    const total = summarize(state.total, config, () => ({ rate: { inputMiss: 1, inputHit: 0.02, output: 4 }, currency: 'CNY' }))
    assert.ok(total.pricedTokens > 0)
    const phase = pricingPhase(Date.now())
    assert.equal(typeof phase.peak, 'boolean')
    console.log('ok 真实日志 ·', newest.id.slice(0, 20), '…', events.length, 'events ·', total.pricedTokens, 'tok ·', formatMoney(total.amount))
  }
}

console.log('全部通过')
