# dsh-pi-tui-cost

dsh-pi-tui（`dsh --profile pi-tui`）底栏的「本轮 / 会话花费 + 余额」字段：

```
本轮 ¥0.064 · 会话 ¥0.15 · 余额 ¥12.8万
```

宽度不够时逐级压缩：`本轮¥0.064 会话¥0.15 余额¥12.8万` →
`会话¥0.15 余额¥12.8万` → `余额¥12.8万`。它是 pi-tui 的可配置 footer item，
可在 `/footer`、`/settings` 里开关、排序、换区。

- `本轮`：自上一次 `turn/start` 以来累计的用量；`会话`：整场会话累计。
- `余额`：读 llm-pi-ai 里配置的厂商路由，走**厂商官方余额接口**或**第三方中转站额度**；
  不依赖 magpie（magpie 额度板只作兜底）。
- 只有模型真实返回的 `assistant/message.usage` 才计入，没有用量就不显示金额。
- 金额是**估算**，不是账单。

## 安装

```bash
dsh plugin --profile pi-tui add link:D:/code/dsh-plugins/dsh-pi-tui-cost
```

重启 TUI 后底栏出现字段。包里有**两个半区**，bundle patch 会一起挂上：

1. **host 半区**（`./host`，普通 Cordis 插件行）：读 llm-pi-ai 的 provider 配置与
   `ctx.credentials`，查余额 / 额度，写成 `billing.json`（纯数字，不含 key）。
2. **client 半区**（`./tui`，pi-tui 的 Client-local 扩展）：注册
   `chrome.footer.item`，算会话金额、读 `billing.json` 的余额并渲染。

Client 侧拿不到凭据明文（只有 `remote.credentials.set|unset|describe`），所以
余额必须在 host 半区查；两半区通过 `$DSH_HOME/dsh-plugins/dsh-pi-tui-cost/billing.json`
交接。client 半区还要求 profile 里有一行
`pi-tui-extcfg-<sha256(包名)前32位>` 的 `@xmoon76/dsh-pi-tui/extension-config`
Config carrier（patch 已带）。

## 它怎么算

- 会话用量来自 `$DSH_HOME/sessions/<workspace>/<sessionId>/session*.jsonl[.zst|.zstd]`，
  逐帧解压 zstd，按 `seq` 去重；`request/context` 提供 provider/model，
  `turn/start` 重置「本轮」桶，`assistant/message.usage` 累加。
- 四类 token 的计价口径：`input` 走未命中价、`cacheRead` 走命中价、
  `cacheWrite` 走未命中价（缺省回落未命中价）、`output` 走输出价。
- 单价解析顺序：**你的单价表** → **models.dev 目录** → 「未计价」，绝不借用别的路由价格。
### 峰谷定价（DeepSeek）

以官方口径为准，**按每个事件发生的时刻**判档，回填历史会话时也如此：

| 规则 | 生效范围 |
|---|---|
| 峰段：工作日 09:00–12:00、14:00–18:00（北京时间） | 2026-08-17 00:00（北京）起 |
| 峰价 = 谷价 × 2 | 同上 |
| 周六/周日与法定节假日全天平价 | 2026-08-23 00:00（北京）起；此前周末仍分峰谷 |
| 峰谷时代之前只有基础价一档 | 2026-08-17 之前，按谷价近似（不 ×2） |

单价表与 models.dev 目录里的数字都按**谷价**理解，峰时自动 ×2；`prices.json` 条目可用
`peakMultiplier` / `idleMultiplier` 覆盖。只有 `phaseApplies` 判为 DeepSeek 的路由
（官方 provider，或模型 id 含 `deepseek`）才加倍，`showPhase: never` 可整体关闭。

底栏会显示档位与倒计时：`峰时 2h33m 后转平价 · 本轮 … · 会话 … · 余额 …`，
宽度不够时先压成 `峰时2h33m后转平 本轮¥0.28 会话¥0.73 余额¥12.8万`，再不够就丢掉
峰谷段。时段整段不变时（周末、节假日）不倒计时。


### 余额与额度（不依赖 magpie）

host 半区遍历 llm-pi-ai 的 `providers`，每个路由：

1. 解析 key：显式 `apiKeyEnv` → 路由约定名 `<ROUTE>_API_KEY`
   （`kimi-coding` 补 `KIMI_API_KEY`，`opencode-go` 补 `OPENCODE_API_KEY`），
   经 `ctx.credentials.resolve` 取值；拿不到就记 `unconfigured`，不发请求。
2. 若有官方适配器且 baseURL 没被改成第三方，查厂商端点：

   | 路由 | 端点 | 币种 |
   |---|---|---|
   | `deepseek` / `deepseek-official` | `api.deepseek.com/user/balance` | CNY |
   | `moonshot` / `kimi` / `kimi-coding` | `api.moonshot.cn/v1/users/me/balance` | CNY |
   | `zhipu` / `glm` / `bigmodel` / `zai-coding-cn` | `open.bigmodel.cn/api/paas/v4/balance` | CNY |
   | `siliconflow` | `api.siliconflow.cn/v1/user/info` | CNY |
   | `stepfun` | `api.stepfun.com/v1/accounts` | CNY |
   | `xai` / `grok` | `api.x.ai/v1/billing/credits` | USD |
   | `openrouter` | `openrouter.ai/api/v1/credits` | USD |

3. 否则按第三方中转站探测：先 Sub2API `GET /v1/usage`（钱包余额 + 额度窗口），
   再 New API `GET /api/status`（已用比例窗口）；404 视为不是该程序，401/403
   记 `unauthorized`，网络失败记 `unreachable`。读不出就报状态，绝不猜金额。
4. 结果每 5 分钟（`balanceRefreshMs`）重查一次，改 key 会立刻触发重查。

没有配置路由、但凭据里已经有厂商 key 时（手动填模型参数、用内置目录直连），
host 会按固定厂商列表试约定 ref，**命中才查**，不会给没配的厂商刷空行。也就是
说：只要 `DEEPSEEK_API_KEY` 之类的 ref 能解析出值，不启动 magpie 也能看到余额。

底栏按当前会话的 provider / 模型命名空间匹配余额行（`magpie` + `deepseek/deepseek-flash`
匹配 `deepseek` 账户）；`billing.json` 里没有该厂商时才回退到本机 magpie 额度板。

## 配置

bundle patch 里的 `config.data`（client 半区）与 `config`（host 半区）：

**client 半区**

| 键 | 默认 | 说明 |
|---|---|---|
| `maxCells` | `48` | 底栏文本宽度上限（8–60），超过就压缩；小于 43 会先丢掉峰谷段 |
| `pollMs` | `2000` | 会话日志轮询间隔（毫秒） |
| `balance` | `true` | 是否读余额（含 magpie 兜底） |
| `balanceRefreshMs` | `300000` | magpie 兜底刷新间隔 |
| `magpie.enabled` / `magpie.origin` | `true` / `http://127.0.0.1:3425` | 不跑 magpie 时设 `magpie.enabled: false` |
| `magpie.keyEnv` | `MAGPIE_GATEWAY_KEY` | 可选；设了才带 `Authorization` |
| `prices` | `{}` | 内联单价表（CNY/百万 token） |
| `pricesFile` | `$DSH_HOME/dsh-plugins/dsh-tui-cost/prices.json` | 外部单价 JSON，按 mtime 热读；`false` 关闭 |
| `modelsDev` | `true` | 是否用 models.dev 目录兜底 |
| `modelsDevUrl` | `https://models.dev/api.json` | 目录地址 |
| `catalogCache` | `$DSH_HOME/dsh-plugins/dsh-pi-tui-cost/models-dev.json` | 目录缓存（缺失时回退读 dsh-tui-cost 的那份） |
| `fxUrl` / `fxCacheFile` | open.er-api.com / 本插件目录 | USD→CNY 汇率来源与缓存 |
| `usdToCny` | 未设置 | 固定汇率，设置后不再联网取汇率 |
| `currency` | `auto` | `auto` / `CNY` / `USD` |
| `showPhase` | `auto` | 峰谷标签：`auto`（官方 provider 或模型名含 deepseek）/ `official` / `always` / `never` |
| `showCountdown` | `true` | 是否显示「平价 32h20m 后转…」 |
| `ascii` | `auto` | 底栏文案：`auto`（Windows 且 locale 未声明 UTF-8 时用纯 ASCII）/ `always` / `never`。见「乱码」一节 |
| `unpriced` | `label` | 无单价时显示「未计价」，`hide` 则不显示 |
| `logRoot` | `$DSH_HOME/sessions` | 会话日志根目录 |
| `debugFile` | `$DSH_HOME/dsh-plugins/dsh-pi-tui-cost/client-debug.json` | 诊断输出（固定名，每次覆盖） |

**host 半区**

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 关掉后不再查余额（只剩 client 的历史 billing.json 与 magpie 兜底） |
| `balanceRefreshMs` | `300000` | 余额 / 额度重查间隔 |
| `timeoutMs` | `8000` | 单次上游请求超时 |
| `billingFile` | `$DSH_HOME/dsh-plugins/dsh-pi-tui-cost/billing.json` | 结果文件 |
| `debugFile` | `$DSH_HOME/dsh-plugins/dsh-pi-tui-cost/host-debug.json` | 诊断输出 |
| `balanceProviders` | `{}` | 自定义余额端点（`{ route: { url, label, currency } }`） |

单价表结构（人民币元 / 百万 token）：

```json
{
  "magpie/*": { "inputMiss": 1.0, "inputHit": 0.02, "output": 4.0 },
  "magpie/deepseek/deepseek-flash": { "inputMiss": 2.0, "inputHit": 0.04, "output": 8.0, "peakMultiplier": 2 }
}
```

键匹配顺序：`provider/model` → `provider/*` → `*/model` → `*`，先中先用。
默认直接复用 dsh-tui-cost 的 `prices.json`，两个前端看同一份价格。

## 已知边界

- pi-tui 的 Stable 面没有 usage 事件流，只能轮询会话日志：字段比模型回复晚
  一个 `pollMs`（默认 2 秒）更新。
- 余额来自 host 半区的 5 分钟轮询，不是实时；`billing.json` 里带 `at` 时间戳。
- 超过 64MB 的会话日志不解析（保护内存），那种会话不显示金额。
- 峰谷切换没有 toast（Stable 面没有通知通道）。
- 余额接口失败时只显示本轮/会话，不猜余额；失败原因写在 `host-debug.json`。
- 峰谷按事件时刻判档，但两处历史价没有回算：2026-08-17 之前的会话按现行谷价估算
  （当时是基础价一档，flash 输出价曾为 2 元/M，可能偏高），2026-09-10 12:00 前的
  flash 旧谷价（1.5 / 0.05 / 4.5）统一按现行的 1 / 0.02 / 4 计。当前时段的计价不受影响。
- 子代理会话的用量不并入主会话；切到子会话查看时，显示的是该子会话自己的花费。
- key 只在 host 进程里从凭据 seam 读出、发给对应厂商端点；不写日志、不落盘。

## 排障

两个诊断文件：

1. `$DSH_HOME/dsh-plugins/dsh-pi-tui-cost/host-debug.json`：host 半区是否启动、
   读到几个 provider、每个路由的 `route:status`（`ok` / `unconfigured` /
   `unauthorized` / `unreachable` / `invalid` / `skipped`）。没有这个文件说明
   host 行没挂上。
2. `$DSH_HOME/dsh-plugins/dsh-pi-tui-cost/client-debug.json`：client 半区
   最近一次绘制的文本、ascii 状态、priced/unpriced token、sessionId、余额来源。
   没有这个文件说明 Client 没加载 `./tui` 扩展。
   旧版每进程一个的 `debug-<pid>.json` 会在启动时保留最近 5 个，其余走回收站。

底栏完全没有字段时，先看这两个文件是否存在，再按 `status` 定位：
`unconfigured` = 没配 key；`unauthorized` = key 不对；`unreachable` = 网络或
端点不通；`invalid` = 响应结构漂移。
