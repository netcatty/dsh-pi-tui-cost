/**
 * host 半区测试：stub 凭据/设置面，验证 billing.json 的写入与状态分类，
 * 不产生任何外网请求（key 缺失时直接 unconfigured）。
 *
 *   node test/host.mjs
 */

import { strict as assert } from 'node:assert'
import { readFileSync, rmSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/host.mjs'

const dir = mkdtempSync(join(tmpdir(), 'pi-tui-cost-host-'))
const billingFile = join(dir, 'billing.json')
const debugFile = join(dir, 'host-debug.json')

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const readJson = path => JSON.parse(readFileSync(path, 'utf8'))

function makeCtx(providers) {
  const cleanups = []
  const listeners = []
  return {
    cleanups,
    listeners,
    credentials: { resolve: async () => undefined },
    settings: {
      describe: () => [{ ns: 'llm-pi-ai', value: providers === undefined ? {} : { providers } }],
    },
    effect: callback => { cleanups.push(callback()) },
    on: (event, listener) => { listeners.push({ event, listener }) },
  }
}

// 1. 有 provider 但没配 key：写入 unconfigured 行，不发请求。
{
  const ctx = makeCtx({
    deepseek: { apiKeyEnv: 'DEEPSEEK_API_KEY' },
    'my-relay': { baseURL: 'https://relay.example.com/v1' },
  })
  apply(ctx, { billingFile, debugFile, balanceRefreshMs: 600_000 })
  await sleep(500)
  const billed = readJson(billingFile)
  assert.equal(billed.rows.length, 2)
  const byRoute = new Map(billed.rows.map(row => [row.route, row]))
  assert.equal(byRoute.get('deepseek').status, 'unconfigured')
  assert.equal(byRoute.get('deepseek').source, 'official')
  assert.equal(byRoute.get('my-relay').status, 'unconfigured')
  assert.equal(byRoute.get('my-relay').source, 'relay')
  assert.ok(billed.rows.every(row => row.totalBalance === undefined))
  console.log('ok 未配 key → unconfigured，且 billing.json 不含金额')
  for (const cleanup of ctx.cleanups) cleanup()
}

// 2. 没有 llm-pi-ai 视图：不写 billing.json，debug 记录原因。
{
  const ctx = makeCtx(undefined)
  const billing2 = join(dir, 'billing-empty.json')
  const debug2 = join(dir, 'host-debug-empty.json')
  apply(ctx, { billingFile: billing2, debugFile: debug2, balanceRefreshMs: 600_000 })
  await sleep(300)
  assert.throws(() => readFileSync(billing2, 'utf8'))
  assert.equal(readJson(debug2).providers, 0)
  console.log('ok 无 provider 视图 → 不写 billing.json')
  for (const cleanup of ctx.cleanups) cleanup()
}

// 3. enabled:false 直接不启动。
{
  const ctx = makeCtx({ deepseek: { apiKeyEnv: 'DEEPSEEK_API_KEY' } })
  apply(ctx, { billingFile: join(dir, 'billing-off.json'), debugFile, enabled: false })
  assert.equal(ctx.cleanups.length, 0)
  console.log('ok enabled:false 不挂定时器')
}

rmSync(dir, { recursive: true, force: true })
console.log('全部通过')
