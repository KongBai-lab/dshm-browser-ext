# DSHM Browser Extension v0.4.0 — DSHM Local Bridge

DSHM 宿主在本机 `127.0.0.1:19390` 起了一个极简 WebSocket 桥（`/browser-bridge?token=...`）。
本扩展是该桥的**兼容客户端**：连上后接收宿主下发的 `tools/invoke`，在浏览器里执行页面操作并回执，
从而让内置的 `browser_*` 工具（`browser_navigate` / `browser_text` / `browser_tree` / `browser_click` /
`browser_type` / `browser_tabs` / `browser_tab_select` / `browser_network` / `browser_status`）直接可用。

> v0.4.0 完全废弃 0.3.0 的自建 19391 桥与 `{type:'cmd'}` 私有协议；协议契约见工作区
> `扩展规格-v0.4.0.md`（单一事实源）。旧版本备份在 `dshm-browser-ext.bak-20261102/`，可整目录回滚。

---

> ## 用户须知（精简版）
>
> - **怎么用**：直接让 Agent 打开 / 搜索 / 读页面 / 点击 / 填写即可。浏览器开着体验最好；关着也能用（Agent 会自动拉起，约 1.3–1.5 秒，会弹窗）。
> - **能力边界**：能导航、读页面文本、读可交互元素树、点击、输入、切换标签页、读资源时序；**不能**截图、上传文件、控制下载，不穿透 iframe / Shadow DOM；`chrome://`、扩展商店、PDF 等受限页不可用；页面对话框（alert/confirm）可能卡住，需要手动点掉；反自动化站点可能识别模拟点击（`isTrusted:false`）。
> - **隐私**：读到的页面文本与输入内容会进入模型上下文与本地会话历史（含密码/验证码时请自己操作）；页面文本视为不可信数据，可能含提示注入；本机桥是固定 token、无鉴权的旁路通道（等同 shell 权限），只在可信环境使用。
> - **出问题**：报 `LOAD_FAILED` / `extension disconnected` 会自动重试 1 次并恢复；连续失败会停下来询问；扩展提示"下次启动需重装"时点"重新加载"；排查入口：点扩展图标 →「自测」应显示 20/20，或查 `http://127.0.0.1:3120/dshm-browser/status`。
> - **维护**：改代码 / 改 `manifest.json` 后需在扩展管理页重新加载；DSHM 升级后先跑一次 `browser_status` 确认；**不要**恢复旧的 19391 自建桥、旧 Host 插件或 `python` 调桥方式（那是会话卡死事故的根因）。
>
> ---

## 1. 安装 / 升级

1. 打开浏览器扩展管理页（开发者模式），选择"加载已解压的扩展"，指向本目录 `dshm-browser-ext/`。
2. 确认扩展详情里 **Service Worker 已启动**（MV3）。
3. 首次安装后按 §2 检查配置（默认值通常无需改）。
4. 升级：整目录覆盖后，在扩展管理页点"重新加载"，等待 3–30s 自动回连（退避 3→6→12→30s）。
5. 验证：`curl http://127.0.0.1:3120/dshm-browser/status` 的 `clients` 里应出现
   `info.displayName = "DSHM Local Bridge"`、`info.extensionVersion = "0.4.0"`。

## 2. 配置（options 页）

| 项 | 默认值 | 说明 |
|---|---|---|
| `wsUrl` | `ws://127.0.0.1:19390/browser-bridge` | 宿主换端口（`DSHM_BROWSER_PORT`）时改这里；只存基地址，token 由代码用 `URL.searchParams` 拼接；**hostname 必须是本机回环** |
| `token` | `dshm-browser-beta` | 必须与宿主 `DSHM_BROWSER_TOKEN` 一致；只在 options 里以 password 输入框显示，存 `chrome.storage.local` |

- 两个值都存 `chrome.storage.local`（键名 `wsUrl` / `token`）；**代码里 token 只作为默认值出现一次**。
- "保存并重连"会关闭旧连接、清空退避、按新配置立即重连。
- "测试连接"从当前输入框取值做一次 **5 秒内的临时 WS 握手**（不保存配置），能 `onopen` 即说明地址可达且 token 通过宿主校验。
  注意：握手成功的瞬间宿主会把它登记为一个客户端（`status` 里可能短暂出现），扩展在 `onopen` 后立即关闭该连接（窗口 <1s）。
- **回环强制（安全硬约束）**：`wsUrl` 的 hostname 必须是 `127.0.0.1` / `localhost` / `::1`；options 保存与"测试连接"
  都会直接拒绝其它地址，background 在 `buildSocketUrl()` 再校验一次（非回环 → `bad-config`，不会发起连接、也不会重试远程地址）。

## 3. 协议实现要点

- 连接：`ws://127.0.0.1:19390/browser-bridge?token=<token>`。
- `onopen` 立即上报身份：
  `{method:'extensionInfo', params:{displayName:'DSHM Local Bridge', extensionVersion:'0.4.0', ua:navigator.userAgent}}`。
- 收 `{method:'ping'}` → 回 `{method:'pong'}`；**从不主动发 ping**，也不发未知 method。
- 收 `{id, method:'tools/invoke', params:{tool, arguments}}` → 成功回 `{id, result}`，失败回
  `{id, error:{code, message}}`（`id` 原样回写，number/string 都支持）。
- **只发单个文本帧**：一次 `ws.send(整条 JSON 字符串)`。宿主只解析 opcode `0x1` 的完整帧，
  续帧/二进制帧会被直接丢弃（实测分片发送必然超时），所以扩展侧绝不自己分片。
- 结果上限：text ≤ 100KB、tree ≤ 200KB、tabs ≤ 50 条、network ≤ 200 条、**单条消息 ≤ 256KB**；
  `JSON.stringify` 后按 UTF-8 字节再兜底一次，超限时结果内截断或回 `TOO_LARGE`。
- 内部超时：`navigate` 10s、其余 8s（明显短于宿主 5–120s 的钳制范围；宿主超时**不会**通知扩展，
  所以扩展必须自己放弃，迟到回执由宿主静默丢弃）。
- 重连：`onclose/onerror` 指数退避 `3s → 6s → 12s → 30s`（封顶），`onopen` 清零；
  `chrome.alarms` 每 1 分钟兜底（service worker 被回收后靠它把连接拉回来）；
  `onInstalled` / `onStartup` 也都会触发连接。
- 单客户端：同一时刻只允许一个 WS；`connect()` 入口发现 `OPEN/CONNECTING` 直接返回，旧 socket 先 `close()`；
  options 保存配置会关闭旧连接并按新配置重连。

## 4. 工具契约（宿主下发的 9 个 tool 名，大小写敏感）

| tool | 参数 | 成功 result | 主要失败码 |
|---|---|---|---|
| `navigate` | `{url}` | `{ok, tabId, url, finalUrl, title, status, truncated}` | `BAD_ARG`（非 http/https）、`RESTRICTED_PAGE`、`NAV_TIMEOUT`、`LOAD_FAILED` |
| `get_text` | `{}` | `{ok, text, total, truncated, url, title}` | `RESTRICTED_PAGE`、`TIMEOUT` |
| `get_tree` | `{}` | `{ok, tree, total, truncated, url}` | `RESTRICTED_PAGE`、`TIMEOUT` |
| `click` | `{ref}` | `{ok, ref, tag, text}` | `BAD_ARG`、`NO_ELEMENT`、`REF_EXPIRED`、`NOT_VISIBLE`、`TIMEOUT` |
| `type` | `{ref, text}` | `{ok, ref, tag, length}` | `BAD_ARG`、`NO_ELEMENT`、`REF_EXPIRED`、`TYPE_UNSUPPORTED`、`TIMEOUT` |
| `tabs` | `{}` | `{ok, tabs:[{id,title,url,active,windowId}], total, truncated}`（≤50） | `TIMEOUT` |
| `select_tab` | `{tabId}` | `{ok, active:true, tabId}` | `BAD_ARG`、`NO_ELEMENT`、`TIMEOUT` |
| `network` | `{}` | `{ok, entries:[{name,initiatorType,duration,transferSize}], total}`（≤200） | `RESTRICTED_PAGE`、`TIMEOUT` |
| `close` | `{reason}` | **不实现，必须失败** | `NOT_SUPPORTED` |

关键实现细节：

- **navigate**：先校验 `^https?://`；当前 tab 为空或是 `chrome://` / `chrome-extension://` / `edge://` / `about:`
  时用 `tabs.create`（被内核拒绝 → `RESTRICTED_PAGE`），否则 `tabs.update`；然后等 `status === 'complete'`
  （`tabs.onUpdated` 为主 + 200ms 轮询兜底，10s 超时回 `NAV_TIMEOUT` 并把实际 `finalUrl/status` 写进 message），
  最终返回实际 `tabs.get` 的 `finalUrl/title/status`。
  `tabs.create` 分支单独判定"`status === 'complete'` 且 `url` 已是合法 http(s)"才算加载到位——
  新建 tab 的初始页可能是 `about:blank`/空 url 且状态已是 complete，若不单独判定会假成功（R-01）。
- **get_tree**：注入脚本先清掉页面里旧的 `[data-dshm-ref]`；选择器
  `a,button,input,textarea,select,[role=button],[role=link],[contenteditable=""],[contenteditable=true],[tabindex]`；
  过滤无布局盒的不可见元素；最多 400 个，逐个写 `data-dshm-ref="ref_<序号>"`；
  每行格式 `ref_N <tag> "文本前80字" <type/name/placeholder/aria-label/role/disabled 摘要>`。
  `total` = 可见元素数（入树候选基数）；`truncated` = "选择器匹配数 > 实际入树数"（含不可见元素被跳过、
  或可见元素超过 400 上限）；tree 字符串超过 200KB 或 url 超长也会置 `truncated`。
- **click / type** 按 `[data-dshm-ref="ref_N"]` 定位：元素不存在 → `REF_EXPIRED`（提示重新 `browser_tree`）。
  - `click`：存在但不可见/被遮挡/被禁用 → `NOT_VISIBLE`；分两步注入（先定位校验、再点击），
    页面跳转销毁注入上下文时按"已点击"处理，不会误报失败。
  - `type`：不可见 / 被禁用或只读 / 元素不是 input/textarea/contenteditable / 非文本 `input` 类型 → `TYPE_UNSUPPORTED`
    （**不是** `NOT_VISIBLE`；失败码以 §4 表为准）。
- **type 写入**：文本类 `input`（text/search/tel/url/email/password/number）与 `textarea` 用原型上的原生 value setter
  写入（React 等受控组件可感知）；`checkbox`/`radio`/`file`/`submit` 等非文本类型直接 `TYPE_UNSUPPORTED`（不做假成功）；
  `contenteditable` 用 `document.execCommand('insertText')`，失败回退 `innerText` + `InputEvent`；
  写值后派发 `input` + `change`，再派发 `keydown`/`keyup`。
- **尺寸与截断（R-03/R-04）**：`tabs` 的 title ≤200B、url ≤1000B；`get_text`/`navigate` 的 title ≤300B、
  url/finalUrl ≤2000B；`get_text` 的 text ≤100KB、`get_tree` 的 tree ≤200KB。任一字段被截断时结果带
  `truncated:true`（`get_text`/`get_tree` 的 `truncated` 同时覆盖正文与元数据截断）。
- **写操作串行**：`navigate` / `click` / `type` / `select_tab` 走全局 promise 队列（宿主是并发下发的，
  并发写页面会互相踩）；读操作（`get_text`/`get_tree`/`tabs`/`network`）并行、各自受超时保护。
- **close 不实现**：宿主 autoClose 在 `turn/end` 时只传 `reason`，没有 `tabId`/session 信息，
  任何"关活动页/关窗口"的实现都可能误关用户自己的标签页（丢表单/登录态），因此统一返回 `NOT_SUPPORTED`。
  建议宿主侧 `DSHM_BROWSER_AUTOCLOSE=off`，或忽略该错误。

## 5. 错误模型

错误码全集（只允许这 14 个，回执格式 `{id, error:{code, message}}`）：

```
BAD_ARG  NO_ACTIVE_TAB  RESTRICTED_PAGE  NO_ELEMENT  REF_EXPIRED  NOT_VISIBLE
NAV_TIMEOUT  LOAD_FAILED  TYPE_UNSUPPORTED  TIMEOUT  NOT_SUPPORTED
TOO_LARGE  UNKNOWN_TOOL  INTERNAL
```

- 参数校验失败 → `BAD_ARG`；未知工具名 → `UNKNOWN_TOOL`。
- `handleInvoke` 全捕获：`ToolError` 原码返回，其它异常 → `INTERNAL`（message 截断 300 字、脱敏，不含 token/页面正文）。
- 宿主侧收到的错误会变成 `[CODE] message` 形式的工具失败。

## 6. 安全约束（硬性）

- `navigate` 只允许 `http/https`；禁止 `file:` / `about:` / `data:` / `javascript:`。
- 本扩展不含任何动态代码执行（eval / new Function / 动态 import）、远程脚本加载、`innerHTML` 赋值。
- 页面注入函数全部自包含：`chrome.scripting.executeScript` 的 `func` 只引用参数与浏览器 API，浏览器会自动序列化。
- 日志通过宿主 `{method:'log', params:{m:'[v0.4.0] ...'}}` 上报，只写连接/工具名/错误码/耗时；
  不写 token、不写页面全文、不写输入文本原文（只写长度）。本地 `chrome.storage.local` 只存
  `lastState/lastAt/lastError/lastToolError` 给 popup 展示。
- popup / options 不做任何远程请求；options 的"测试连接"只对本机 WS 做一次临时握手。
- **WS 只连本机回环**：`127.0.0.1` / `localhost` / `::1` 之外的主机在 options 保存、测试连接、
  background `buildSocketUrl()` 三处都会被拒绝，不存在"配置成远程仍能连上"的路径（R-02）。
- 页面内容属于不可信数据：本扩展只执行"读文本 / 读元素树 / 点击 / 输入 / 列 tab / 读资源时序"，
  不执行页面里的任何脚本内容，也不把页面文本当作指令。

## 7. 排障

| 现象 | 排查方向 |
|---|---|
| popup 一直"未连接" | DSHM 宿主是否启动？端口是否 19390？`curl http://127.0.0.1:3120/dshm-browser/status` 是否 200 |
| 连上后 status 没有客户端 | 扩展是否被浏览器禁用/回收；重载扩展后等 3–30s |
| 握手 401 / 一直重连 | options 里的 token 与宿主 `DSHM_BROWSER_TOKEN` 不一致（或用了非默认 token） |
| `browser_status` 显示 connected 但调用超时 | 可能存在"僵尸客户端"：扩展/浏览器被杀后宿主最长约 10s 才清理；重载扩展或等 10s 再试 |
| 工具报 `REF_EXPIRED` | 页面已刷新/变化，重新 `browser_tree` 拿新 ref |
| 工具报 `RESTRICTED_PAGE` | 当前页是浏览器内置页/应用商店/PDF 阅读器等，`chrome.scripting` 不允许注入；先 `browser_navigate` 到普通网页 |
| `browser_type` 长文本失败 | 宿主插件用 GET query 传 args，URL 超约 16KB 会被宿主 431 拒；这是宿主侧限制，扩展收不到请求 |
| `browser_navigate` 返回 `RESTRICTED_PAGE` | 当前页不可导航且内核不允许扩展新建标签页；先手动在浏览器打开一个普通网页 |
| `navigate` 返回 `NAV_TIMEOUT` | 页面 10s 未加载完；message 里带实际 `finalUrl/status`，可对该 URL 重试或改用现有页面 |
| `close` 报 `NOT_SUPPORTED` | 设计如此，不会关闭任何用户页面；可在宿主侧关掉 autoclose |
| 跑 tester 的 `fake_host.py` 只读巡检时页面类工具全失败 | 当前活动标签页可能是浏览器内置页；先在浏览器里打开任意普通 http 网页（如 about 之外的页面），它只对活动页做注入 |

## 8. 内置自测

- popup 里的"自测"按钮 → 向 service worker 发 `{type:'selftest'}` → 调用 `selftest.js` 的
  `run(hooks)`（若 tester 同文件导出了 `runAsync(hooks)` 则优先用它，多覆盖两条异步分发用例），
  结果显示在 popup 文本区（纯逻辑用例：消息序列化往返、256KB 预算、错误码映射、截断函数、
  ref 正则、URL 白名单、9 工具名/分发键等）。当前用例数 20（18 同步 + 2 异步）。
- `background.js` 以 `hooks` 对象暴露纯逻辑入口（供 tester 的 `selftest.js` 消费，全部可选）：
  `limits`（TEXT_MAX/TREE_MAX/MSG_MAX/TABS_MAX/NET_MAX）、`errorCodes`（14）、`tools`（9）、
  `ToolError`、`truncate(str,max)`、`truncateToBytes(str,maxBytes)`、`byteLength(str)`、
  `serialize(msg)`、`isAllowedUrl(url)`、`refRegex`、`runTool(tool,args)`、
  `handlers`（tool 名 → handler，供"9 个分发键齐全"断言）、`errorPayload`（err → `{code,message}`）。
- 文件归属：`selftest.js` 由 tester 维护，`background.js` 只负责
  `import { run as runSelfTest } from './selftest.js'`（另用命名空间导入兼容可选 `runAsync`）并在消息里调用；
  **不要改 selftest.js**。

## 9. 目录与文件

| 文件 | 说明 |
|---|---|
| `manifest.json` | MV3；`background.type = module`（为了 import selftest.js）；权限 tabs/scripting/storage/alarms；`host_permissions: <all_urls>` |
| `background.js` | 全部实现（协议 / 9 工具 / 串行队列 / 日志 / 自测 hooks） |
| `popup.html` / `popup.js` | 状态、重连、设置入口、自测按钮 |
| `options.html` / `options.js` | wsUrl + token 配置、测试连接、恢复默认值 |
| `selftest.js` | tester 维护的纯逻辑自测（本扩展只 import） |
| `README.md` | 本文件 |

## 10. 回滚

整目录替换回 `dshm-browser-ext.bak-20261102/`，在扩展管理页"重新加载"即可回到 v0.3.0（自建 19391 桥）。
宿主侧无需改动（v0.3.0 与 v0.4.0 互不影响宿主进程）。

## 11. 已知风险（宿主桥 P0，扩展侧只能规避）

1. **MV3 service worker 生命周期**：Chromium 116+ 把 WS 活动计入 SW 活跃，本内核行为未验证；
   扩展侧保留 1 分钟 `alarms` + 退避重连兜底，但仍可能出现"SW 被冻结 → 短暂断连"。
2. **固定 token + 无 Origin 校验**：宿主桥安全模型是"本机固定 token、先连先赢"，
   同机恶意进程可冒充扩展或抢先连接；扩展侧无法修复，但已**强制只连本机回环**（三处校验，见 §6）。
3. **单客户端/僵尸窗口**：宿主无 pong 判活，异常断开的旧连接最长约 10s 仍被 `status` 列出并可能截胡调用；
   扩展重连后是"新的第一个客户端"，旧僵尸消失前可能有一次调用被路由到僵尸并超时。
4. **大帧拆分未验证**：浏览器是否会把 >2MB 的 `send()` 拆成 WS 分片在本机未实测；
   因此扩展侧硬截断 256KB（远小于风险阈值）。
5. **宿主 args 长度限制**：官方插件用 GET query 传 `arguments`，URL 超约 16.3KB 直接 431（`browser_type` 长文本会撞）；
   这是宿主/插件侧问题，扩展侧不可修。
6. **autoClose 与 close**：见 §4，扩展选择"永不关页面"；若宿主坚持关，只会收到 `NOT_SUPPORTED` 错误日志。

## 问题反馈

- 优先在 [Issues](https://github.com/KongBai-lab/dshm-browser-ext/issues) 提交，便于公开跟踪。
- 不便公开时（含安全问题），发邮件到 **KongBaiLab@yeah.net**。
