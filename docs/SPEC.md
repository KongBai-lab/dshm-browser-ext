# DSHM Local Bridge — 实现规格

> 本文件是扩展的实现契约：协议、工具、错误模型与安全约束以本文件为准。
> 面向使用者/贡献者的安装与排障说明见 [README](../README.md)。

---

## 0. 目标与边界

- **目标**：作为 DSHM 官方 `19390` 浏览器桥的兼容客户端，让内置 `browser_*` 工具直接可用（不经过 Python 中转）。
- **范围外**：宿主桥自身的安全模型（固定 token、无 Origin 校验、僵尸连接无淘汰、回执可伪造、
  `close` 无 `tabId`、工具不可取消）不属于本扩展可修范围；扩展侧只做**防御性规避**，并如实记录。
- **不做**：`browser_eval`、截图、`chrome.debugger`（首版不引入，风险未知）。

---

## 1. 文件布局

```
manifest.json          MV3 清单；background.type 必须为 module（为了 import selftest.js）
background.js          主实现（协议 + 工具 + 队列 + 日志 + 自测钩子）
selftest.js            纯逻辑自测，导出 run(hooks)；由 background.js import
popup.html / .js       状态 / 重连 / 设置入口 / 自测按钮
options.html / .js     wsUrl + token 配置 / 测试连接
docs/SPEC.md           本文件
tests/                 静态检查、假宿主、验收清单
```

约定：`background.js` 不实现自测用例，只负责调用 `selftest.js` 导出的 `run`；`selftest.js` 保持纯逻辑
（不访问 `chrome.*`、不发网络请求），以便在没有浏览器的环境下也能被静态检查覆盖。

---

## 2. 协议契约

### 2.1 连接

- URL：`ws://127.0.0.1:19390/browser-bridge?token=dshm-browser-beta`
- 配置存 `chrome.storage.local`：`wsUrl`（默认上述）、`token`（默认 `dshm-browser-beta`，可被 options 覆盖）。
  拼接 URL 时用 `new URL` + `searchParams.set('token', token)`，**不要字符串拼接 token**。
- 连上（`onopen`）立即发：
  `{ method:'extensionInfo', params:{ displayName:'DSHM Local Bridge', extensionVersion:'0.4.0', ua:navigator.userAgent } }`
- 收 `{method:'ping'}` → 回 `{method:'pong'}`。
- 收 `{id, method:'tools/invoke', params:{tool, arguments}}` → 执行 → 回：
  - 成功：`{ id, result }`
  - 失败：`{ id, error: { code: '<ERROR_CODE>', message: '<可读文案>' } }`
- 只发**单个文本帧**：`ws.send(JSON.stringify(msg))` 一次发完；禁止 `ArrayBuffer` / 分片。
- 单条消息（含 result）序列化后 **≤ 256KB**；超限必须先截断（工具内截断）或返回 `TOO_LARGE`。发送前做 `JSON.stringify` 长度检查作为兜底。
- **禁止主动发 `ping`**（宿主每 5s 发一次，扩展只回 pong）；禁止发未知 method。

### 2.2 重连与保活

- `onclose` / `onerror`：指数退避 `3s → 6s → 12s → 30s`（封顶 30s）；`onopen` 重置退避。
- `chrome.alarms` 周期 1 分钟兜底：未连接则 `connect()`。
- `chrome.runtime.onInstalled` / `onStartup` 都触发 `connect()`。
- 同一时刻只允许一个 WS：`connect()` 入口先判断 `OPEN`/`CONNECTING` 则 return；旧 socket 先 `close()`。
- 配置变更（options 保存）→ 关闭旧连接并按新配置重连。

---

## 3. 工具契约（9 个 tool）

> 宿主调用名即 tool 名（**大小写敏感**）。每个 handler 返回 **plain JSON 对象**（不要返回 `undefined`/`null`）。
> 所有 handler 都可能抛 `ToolError`。

### 3.1 公共规则

- 参数校验失败 → `BAD_ARG`。
- 所有异步操作有内部超时：`navigate` 10s（超时 → `NAV_TIMEOUT`，见 §3.3）；其余 8s（超时 → `TIMEOUT`）。
- 页面注入函数必须**自包含**（只能引用参数与浏览器 API），不能引用外部变量/闭包。
- 同一时刻的**写操作**（`navigate`/`click`/`type`/`select_tab`）串行（全局 promise 队列）；
  读操作（`text`/`tree`/`tabs`/`network`/`status`）可并行，但同样受超时保护。
- 需要当前页的 handler（`navigate`/`get_text`/`get_tree`/`click`/`type`/`network`）先 `getActiveTab()`
  （`chrome.tabs.query({active:true, currentWindow:true})`，空则 fallback `lastFocusedWindow`，再空则任意窗口）。
  无 tab → `NO_ACTIVE_TAB`；`tabs`/`select_tab`/`close` 不强制。

### 3.2 各工具

| tool | 参数 | 成功 result | 失败码 |
|---|---|---|---|
| `navigate` | `{url:string}` | `{ok:true, tabId, url, finalUrl, title, status}` | `BAD_ARG`（非 http/https）、`RESTRICTED_PAGE`、`NAV_TIMEOUT`、`LOAD_FAILED` |
| `get_text` | `{}` | `{ok:true, text, total, truncated, url, title}` | `RESTRICTED_PAGE`、`TIMEOUT` |
| `get_tree` | `{}` | `{ok:true, tree:string, total, truncated, url}` | `RESTRICTED_PAGE`、`TIMEOUT` |
| `click` | `{ref:string}` | `{ok:true, ref, tag, text}` | `BAD_ARG`、`NO_ELEMENT`、`REF_EXPIRED`、`NOT_VISIBLE`、`TIMEOUT` |
| `type` | `{ref:string, text:string}` | `{ok:true, ref, tag, length}` | `BAD_ARG`、`NO_ELEMENT`、`REF_EXPIRED`、`TYPE_UNSUPPORTED`、`TIMEOUT` |
| `tabs` | `{}` | `{ok:true, tabs:[{id,title,url,active,windowId}], total}`（≤50） | `TIMEOUT` |
| `select_tab` | `{tabId:number}` | `{ok:true, active:true, tabId}` | `BAD_ARG`、`NO_ELEMENT`、`TIMEOUT` |
| `network` | `{}` | `{ok:true, entries:[{name,initiatorType,duration,transferSize}], total}`（≤200） | `RESTRICTED_PAGE`、`TIMEOUT` |
| `close` | `{reason:string}` | **必须失败** —— 统一走错误 `NOT_SUPPORTED`（message 说明 autoClose 设计上不关闭用户页面） | `NOT_SUPPORTED` |

> 结果对象可额外携带 `truncated:boolean`（尺寸/元数据截断标记，按 §6 预算策略）；宿主只按字段取值，未知字段不影响。

### 3.3 navigate 细节（关键）

1. 校验 `^https?://`，否则 `BAD_ARG`。
2. 取当前 tab；若 `tab.url` 以 `chrome://` / `chrome-extension://` / `edge://` / `about:` 开头或为空
   → `chrome.tabs.create({url})`，否则 `chrome.tabs.update(tab.id, {url})`。create 失败 → `RESTRICTED_PAGE`。
3. **等加载完成**：监听 `chrome.tabs.onUpdated`（`status === 'complete'` 或 `url` 变化且 complete），
   同时用 200ms 轮询 `chrome.tabs.get(tabId)` 兜底；超时 10s → `NAV_TIMEOUT`（但保留 finalUrl/status 供诊断）。
   `beforeunload` 取消导航时以实际 `tabs.get` 结果为准。
4. 返回 `finalUrl = tabs.get(tabId).url`、`title`、`status`。

### 3.4 get_tree 细节（ref 设计）

- 注入脚本：
  - 先删除页面内旧的 `[data-dshm-ref]` 属性；
  - 选择器：`a,button,input,textarea,select,[role=button],[role=link],[contenteditable=""],[contenteditable=true],[tabindex]`；
  - 过滤不可见元素（`offsetParent === null` 且 `getClientRects().length === 0` 的跳过）；
  - 最多 400 个；为每个元素设置 `data-dshm-ref='ref_<序号>'`；
  - 输出行格式：`ref_N <tag> "<text 前 80 字>" <attr 摘要>`，attr 摘要含 `type/name/placeholder/aria-label/role/disabled`；
  - 返回 `{tree, total, truncated}`；`total` = 实际参与编号的可见元素数；
    `truncated` = 选择器匹配总数 > 实际入树数量（或正文/URL 被截断）。
- `click`/`type` 按 `[data-dshm-ref="ref_N"]` 查；不存在 → `REF_EXPIRED`（提示模型重新 get_tree）。
  若存在但不可见/被遮挡 → `NOT_VISIBLE`。

### 3.5 type 细节

- `input`：**仅文本类**（text/search/tel/url/email/password/number）用 `HTMLInputElement.prototype` 原生 setter；
  checkbox/radio/file/submit/date/color/range 等返回 `TYPE_UNSUPPORTED`；
  `textarea`：`HTMLTextAreaElement.prototype` setter；
  `contenteditable`：`document.execCommand('insertText')` + `InputEvent`（失败回退 `innerText` + input 事件）。
- 写值后派发 `input` + `change`（`{bubbles:true}`）；再派发 `keydown`/`keyup`（Enter 可选，不在契约内）。
- 无法分派类型 → `TYPE_UNSUPPORTED`。

### 3.6 tabs / select_tab / network

- `tabs`：`chrome.tabs.query({})` 映射后按 active 优先排序，≤50 条。
- `select_tab`：`chrome.tabs.update(tabId,{active:true})` + `chrome.windows.update(windowId,{focused:true})`；
  更新失败 → `NO_ELEMENT`。
- `network`：`performance.getEntriesByType('resource')`，映射 name/initiatorType/duration/transferSize，≤200 条。

---

## 4. 错误模型

```js
class ToolError extends Error { constructor(code, message) { super(message); this.code = code; } }
```

错误码全集（只允许这些）：

```
BAD_ARG  NO_ACTIVE_TAB  RESTRICTED_PAGE  NO_ELEMENT  REF_EXPIRED  NOT_VISIBLE
NAV_TIMEOUT  LOAD_FAILED  TYPE_UNSUPPORTED  TIMEOUT  NOT_SUPPORTED
TOO_LARGE  UNKNOWN_TOOL  INTERNAL
```

`handleInvoke` 必须捕获所有异常：`ToolError` → 原码；其他 → `INTERNAL`
（message 截断 300 字，不泄露页面内容 / token）。

---

## 5. 日志与可观测

- 关键事件（连接/断开/重连/每次工具/错误码/耗时）通过 `{method:'log', params:{m:'[v0.4.0] ...'}}` 上报
  （仅 WS OPEN 时；失败静默）。
- **脱敏**：不写 token、不写页面全文、不写输入文本原文（只写长度）。
- 本地 `chrome.storage.local` 记录 `lastState/lastAt/lastError` 供 popup 显示。

---

## 6. 安全约束（硬性）

1. `navigate` 只允许 `http`/`https`（禁止 `file:` / `about:` / `data:` / `javascript:`）。
2. 禁止 `eval` / `new Function` / 动态 `import` / 远程脚本 / `innerHTML` 赋值。
3. 消息处理只接受 `tools/invoke` 且 `id` 为 number/string；`arguments` 非对象时按 `{}`。
4. 结果大小：text ≤ 100KB、tree ≤ 200KB、tabs ≤ 50 条、network ≤ 200 条；
   序列化后总消息 ≤ 256KB（发送前检查）。
5. token 存 storage，options 里用 password 输入；代码里只允许作为**默认值**出现一次。
6. popup / options 不做任何远程请求（除连接本机 WS 与用户手动「测试连接」）。

---

## 7. 代码结构（background.js）

```
常量（DEFAULT_WS / DEFAULT_TOKEN / LIMITS / TIMEOUTS / ERROR_CODES）
ToolError
state：socket / state / reconnectAttempt / writeQueue / logFn
connect() / scheduleReconnect() / send() / hostLog()
onMessage() → ping/pong | tools/invoke → handleInvoke()
handleInvoke({id, params}) → runTool(tool, args) → 回执（全捕获）
runTool() switch → 9 个 handler
helpers：getActiveTab / execInTab(func,args,timeout) / waitTabComplete(id,timeout) / truncate()
import { run as runSelfTest } from './selftest.js'
chrome.runtime.onMessage：{type:'state'|'reconnect'|'selftest'} → 回复
chrome.alarms / onInstalled / onStartup
connect()
```

`manifest.json` 必须：`"background":{"service_worker":"background.js","type":"module"}`、
`permissions:["tabs","scripting","storage","alarms"]`、`host_permissions:["<all_urls>"]`、
`action.default_popup`、`options_ui`。

---

## 8. 验收标准

真机执行，逐项确认：

1. 扩展重载后 `/dshm-browser/status` → `clients` 含 1 条，`info.displayName` 为 `DSHM Local Bridge`、版本 `0.4.0`。
2. `browser_status` → `connected=1`，且**不触发拉起浏览器**（浏览器本来就开着）。
3. `browser_navigate https://example.com` → 返回 `ok:true`，`finalUrl` 正确。
4. `browser_text` → 含 `Example Domain`。
5. `browser_tree` → 返回 `tree` 字符串且含 `ref_`。
6. `browser_click` 点 example.com 的 "More information..." → 页面跳转成功。
7. `browser_type` 在搜索引擎输入框输入并回车（分步验证）。
8. `browser_tabs` → 返回标签数组。
9. 连续 10 次 `browser_text` 无超时、无错误、无卡顿。
10. 断开重连：重载扩展 → 3–30s 内自动连回。

---

## 9. 测试策略

1. **静态检查** `tests/check_ext.py`：
   - `manifest.json` 合法 JSON + 必需字段；
   - `background.js` 括号 / 字符串 / 注释配对（词法级）；
   - 禁用 API 扫描：`eval(` `new Function` `innerHTML =` `import(`；
   - 协议字段扫描：`extensionInfo` `tools/invoke` `method:'pong'` `{ id` `error` `code`；
   - 错误码全集与 §4 一致；
   - 大小限制常量存在（100KB / 200KB / 256KB）；
   - token 默认值只出现一次（不重复硬编码多处）。
2. **假宿主** `tests/fake_host.py`（Python stdlib 手写 WS 服务端）：监听 `127.0.0.1:19490`，
   实现与官方桥相同的握手/消息协议；自动依次发 9 个 `tools/invoke`，校验回执结构与超时；产出 JSON 报告。
3. **内置自测** `selftest.js`：导出 `run(hooks)`，覆盖纯逻辑用例（消息序列化、错误码映射、截断函数、
   ref 正则、URL 校验），由 popup「自测」按钮触发，结果显示在 popup。
4. **验收清单** `tests/acceptance.md`：把 §8 的 10 条变成可勾选步骤，附命令。
