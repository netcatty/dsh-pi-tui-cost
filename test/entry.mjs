/**
 * 入口冒烟：用 stub 的 `piTuiExtensions` 调 apply，验证注册、订阅、
 * 日志解析、计价、余额拼装这条链路真的跑通。
 *
 *   node test/entry.mjs
 */

import { strict as assert } from 'node:assert'
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, name, inject } from '../lib/tui.mjs'
import { normalizeConfig, findSessionLog } from '../lib/data.mjs'

assert.equal(name, 'pi-tui-cost')
assert.deepEqual(inject, ['piTuiExtensions'])

// 诊断文件写到临时目录，测试不碰真实插件目录（也不会触发旧文件清理）。
const tmpDir = mkdtempSync(join(tmpdir(), 'pi-tui-cost-client-'))
const debugFile = join(tmpDir, 'client-debug.json')

// 找一份最新的真实会话日志，把它的 id 当作 pi-tui 的 sessionId。
const config = normalizeConfig({})
let newest
for (const workspace of readdirSync(config.logRoot, { withFileTypes: true })) {
  if (!workspace.isDirectory()) continue
  for (const id of readdirSync(join(config.logRoot, workspace.name), { withFileTypes: true })) {
    if (!id.isDirectory()) continue
    const path = findSessionLog(config.logRoot, id.name)
    if (path === undefined) continue
    const mtime = statSync(path).mtimeMs
    if (newest === undefined || mtime > newest.mtime) newest = { id: id.name, mtime }
  }
}
assert.ok(newest !== undefined, 'no session log to test against')

const log = []
const current = { session: { sessionId: newest.id, turns: 1, steps: 1, busy: false } }
let contribution

const service = {
  api: () => ({ apiVersion: 2, hostVersion: '0.5.8', capabilities: new Set(['slot.chrome.footer.item']), deprecations: new Map() }),
  register: (slot, spec, value) => {
    log.push({ kind: 'register', slot, spec })
    contribution = value
    return {
      id: spec.id,
      invalidate: () => {},
      replace: next => { contribution = next; log.push({ kind: 'replace', text: next.segment.spans.map(s => s.text).join('') }) },
      dispose: () => { log.push({ kind: 'dispose' }) },
    }
  },
  subscribeState: listener => {
    listener(current)
    return () => { log.push({ kind: 'unsubscribe' }) }
  },
}

const cleanups = []
const ctx = {
  piTuiExtensions: service,
  effect: cb => { cleanups.push(cb()) },
}

// 旧 per-pid 诊断文件只保留 5 个（其余走回收站）。
for (let i = 0; i < 7; i += 1) writeFileSync(join(tmpDir, `debug-${1000 + i}.json`), '{}')

apply(ctx, { maxCells: 40, pollMs: 60_000, balanceRefreshMs: 60_000, debugFile })

assert.equal(log[0].kind, 'register')
assert.equal(log[0].slot, 'chrome.footer.item')
assert.equal(log[0].spec.id, 'cost')

const painted = () => log.filter(entry => entry.kind === 'replace').at(-1)?.text
assert.ok(typeof painted() === 'string' && painted().length > 0, `nothing painted: ${JSON.stringify(log)}`)

// 等余额请求落地（本机 magpie 冷缓存要 10 秒以上）。
const paintedNow = () => log.filter(entry => entry.kind === 'replace').at(-1)?.text
for (let i = 0; i < 40; i += 1) {
  if (typeof paintedNow() === 'string' && paintedNow().includes('余额')) break
  await new Promise(resolve => setTimeout(resolve, 500))
}

const last = painted()
assert.ok(/(turn|sess|bal|本轮|会话|余额)/u.test(last), `unexpected text: ${last}`)
console.log('ok 入口链路 ·', last)
console.log('   注册', log[0].spec.id, '| replace', log.filter(e => e.kind === 'replace').length, '次')

for (const cleanup of cleanups) cleanup()

// 旧诊断文件的回收站清理是异步子进程，等它落地再断言。
if (process.platform === 'win32') {
  await new Promise(resolve => setTimeout(resolve, 1500))
  const legacyLeft = readdirSync(tmpDir).filter(name => /^debug-\d+\.json$/u.test(name)).length
  assert.ok(legacyLeft <= 5, `旧诊断文件应只留 5 个，实际 ${legacyLeft}`)
  console.log('ok 诊断清理 · 旧 per-pid 文件剩', legacyLeft)
}

rmSync(tmpDir, { recursive: true, force: true })
assert.ok(log.some(entry => entry.kind === 'dispose'), 'handle was not disposed on cleanup')
console.log('ok 清理 · 定时器与 handle 已释放')
