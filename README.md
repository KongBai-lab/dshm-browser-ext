# DSHM Local Bridge

**把本机浏览器接给 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的浏览器桥** ——
一个 Manifest V3 扩展，实现 DSHM 官方 `19390` 浏览器桥的客户端侧，
让内置的 `browser_*` 工具（导航 / 读页面 / 读元素树 / 点击 / 输入 / 标签页 / 资源时序）直接可用。

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
![Manifest V3](https://img.shields.io/badge/Manifest-V3-4D6BFE)
![Version](https://img.shields.io/badge/version-0.4.0-4D6BFE)

> **为什么需要它**：DSHM 的 `browser_*` 工具只是"遥控器"，真正操作浏览器的一端必须由扩展实现。
> DSHM 发行包**不附带**浏览器扩展（各内核的扩展分发渠道不同），因此需要手动加载本扩展。

---

## 快速开始

```bash
git clone https://github.com/KongBai-lab/dshm-browser-ext.git
```

1. 打开浏览器扩展管理页 → 开启「开发者模式」→「加载已解压的扩展程序」→ 选择 **仓库根目录**
   （含 `manifest.json` 的那一层）。
2. 确认扩展详情页里 **Service Worker 已启动**（MV3）。
3. 确认配置（通常无需改动，见[配置](#配置)）。
4. 验证：

   ```bash
   # 本机 3120 是 DSHM Web GUI；任意 HTTP 客户端均可
   curl http://127.0.0.1:3120/dshm-browser/status
   ```

   `clients` 里应出现 `info.displayName = "DSHM Local Bridge"`、`info.extensionVersion = "0.4.0"`。

扩展连接后，在 DSHM 会话里直接让 Agent「打开/搜索/读页面/点击/填写」即可；
浏览器关着时 Agent 会自动拉起（约 1.3–1.5 秒，会弹窗）。

### 升级

整目录覆盖后在扩展管理页点「重新加载」，等待 3–30s 自动回连（退避 3→6→12→30s）。

---

## 平台兼容性

| 环境 | 状态 |
|---|---|
| 华为浏览器（HarmonyOS PC） | **实测通过** —— 本扩展的开发与验收环境 |
| Chromium 内核浏览器（Chrome / Edge 等） | **理论上可用，未实测** —— 代码只用标准 `chrome.*` MV3 API（`tabs` / `scripting` / `storage` / `alarms` / `runtime` / `windows`），无厂商私有依赖 |
| Firefox | **不支持** —— `browser.*` API 与 MV3 细节不同，需移植 |
| Safari | **不支持** |

用非实测浏览器时，请务必先跑一遍[内置自测](#测试)确认 20/20。

---

## 配置

配置在扩展的 options 页（右键扩展图标 →「选项」）。

| 项 | 默认值 | 说明 |
|---|---|---|
| `wsUrl` | `ws://127.0.0.1:19390/browser-bridge` | 宿主换端口（`DSHM_BROWSER_PORT`）时改这里；**只存基地址**，token 由代码用 `URL.searchParams` 拼接 |
| `token` | `dshm-browser-beta` | 必须与宿主 `DSHM_BROWSER_TOKEN` 一致；以 password 输入框显示，存 `chrome.storage.local` |

- 两个值都存 `chrome.storage.local`（键名 `wsUrl` / `token`）。
- **「保存并重连」** 关闭旧连接、清空退避、按新配置立即重连。
- **「测试连接」** 用当前输入框的值做一次 **5 秒内的临时 WS 握手**（不保存配置），能 `onopen` 即说明地址可达且 token 通过宿主校验。
  注意：握手成功的瞬间宿主会把它登记为一个客户端（`status` 里可能短暂出现），扩展在 `onopen` 后立即关闭该连接（窗口 <1s）。
- **回环强制（安全硬约束）**：`wsUrl` 的 hostname 必须是 `127.0.0.1` / `localhost` / `::1`。options 保存、测试连接、
  background 建连三处都会校验，非回环地址直接拒绝（`bad-config`），不会发起连接、也不会退避重试远程地址。

> **共享/多用户机器上请改掉默认 token**，并在宿主侧同步（`DSHM_BROWSER_TOKEN`）。

---

## 能力边界

**能做**：导航、读页面文本、读可交互元素树、点击、输入文本、列/切换标签页、读资源时序、读取扩展连接状态。

**不能做**（设计如此，如实说明）：

- **不截图**、**不上传文件**、**不控制下载**；
- **不穿透 `iframe` 与 Shadow DOM**；
- **受限页不可用**：`chrome://`、扩展商店、PDF 阅读器等禁止 `chrome.scripting` 注入的页面返回 `RESTRICTED_PAGE`；
- **不关闭任何页面**：`close` 工具一律返回 `NOT_SUPPORTED`（宿主 `autoClose` 不传 `tabId`，
  任何"关活动页"的实现都可能误关用户自己的标签页，丢表单或登录态）；
- **页面对话框可能卡住**：`alert` / `confirm` / `prompt` 会阻塞脚本，需手动点掉；
- **反自动化站点可能识别模拟点击**（`isTrusted:false`），行为与真人点击不完全一致。

---

## 安全模型（请读完再用）

本扩展的信任模型是「**本机回环 + 共享 token**」，务必理解其边界：

1. **只连本机回环**。`127.0.0.1` / `localhost` / `::1` 之外在三个层面都被拒绝，不存在"配成远程仍能连上"的路径。
2. **宿主桥是固定 token、无 Origin 校验的旁路通道**。同机上的恶意进程可以冒充扩展或抢先连接
   （"先连先赢"）。**扩展侧无法修复** —— 只有当你能信任本机上的所有进程时，这套模型才成立。
3. **页面内容是不可信数据**。模型读到的页面文本可能内含提示注入（prompt injection）。
   本扩展只执行「读文本 / 读元素树 / 点击 / 输入」，绝不把页面文本当作指令执行。
4. **读到的内容会进入模型上下文与本地会话历史**。遇到密码、验证码、支付页，请自己操作。
5. **不含任何动态代码执行**：无 `eval` / `new Function` / 动态 `import()` / `innerHTML` 赋值 / 远程脚本加载。
6. **日志不泄密**：只上报连接状态、工具名、错误码、耗时；不写 token、不写页面全文、不写输入原文（只写长度）。

> 换句话说：**这套东西的权限约等于本机 shell**。只在你自己可信的机器上使用。

---

## 协议实现要点

- **连接**：`ws://127.0.0.1:19390/browser-bridge?token=<token>`。
- **`onopen` 立即上报身份**：
  `{method:'extensionInfo', params:{displayName:'DSHM Local Bridge', extensionVersion:'0.4.0', ua:navigator.userAgent}}`。
- 收 `{method:'ping'}` → 回 `{method:'pong'}`；**从不主动发 ping**，也不发未知 method。
- 收 `{id, method:'tools/invoke', params:{tool, arguments}}` → 成功回 `{id, result}`，
  失败回 `{id, error:{code, message}}`（`id` 原样回写，number / string 都支持）。
- **只发单个文本帧**：一次 `ws.send(整条 JSON 字符串)`。宿主只解析 opcode `0x1` 的完整帧，
  续帧/二进制帧会被直接丢弃（分片发送必然超时），所以扩展侧绝不自己分片。
- **结果上限**：text ≤ 100KB、tree ≤ 200KB、tabs ≤ 50 条、network ≤ 200 条、**单条消息 ≤ 256KB**；
  `JSON.stringify` 后按 UTF-8 字节再兜底一次，超限时结果内截断或回 `TOO_LARGE`。
- **内部超时**：`navigate` 10s、其余 8s（明显短于宿主 5–120s 的钳制范围；宿主超时**不会**通知扩展，
  所以扩展必须自己放弃，迟到回执由宿主静默丢弃）。
- **重连**：`onclose` / `onerror` 指数退避 `3s → 6s → 12s → 30s`（封顶），`onopen` 清零；
  `chrome.alarms` 每 1 分钟兜底（service worker 被回收后靠它把连接拉回来）；`onInstalled` / `onStartup` 也会触发连接。
- **单客户端**：同一时刻只允许一个 WS；`connect()` 入口发现 `OPEN`/`CONNECTING` 直接返回，旧 socket 先 `close()`。

协议完整规格见 [`docs/SPEC.md`](docs/SPEC.md)。

---

## 工具契约

宿主下发的 9 个 tool 名（**大小写敏感**）：

| tool | 参数 | 成功 `result` | 主要失败码 |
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

### 关键实现细节

- **navigate**：先校验 `^https?://`；当前 tab 为空或是 `chrome://` / `chrome-extension://` / `edge://` / `about:`
  时用 `tabs.create`（被内核拒绝 → `RESTRICTED_PAGE`），否则 `tabs.update`；然后等 `status === 'complete'`
  （`tabs.onUpdated` 为主 + 200ms 轮询兜底，10s 超时回 `NAV_TIMEOUT` 并把实际 `finalUrl/status` 写进 message），
  最终返回实际 `tabs.get` 的 `finalUrl/title/status`。
  `tabs.create` 分支单独判定「`status === 'complete'` 且 `url` 已是合法 http(s)」才算加载到位 ——
  新建 tab 的初始页可能是 `about:blank`/空 url 且状态已是 complete，若不单独判定会假成功。
- **get_tree**：注入脚本先清掉页面里旧的 `[data-dshm-ref]`；选择器为
  `a,button,input,textarea,select,[role=button],[role=link],[contenteditable=""],[contenteditable=true],[tabindex]`；
  过滤无布局盒的不可见元素；最多 400 个，逐个写 `data-dshm-ref="ref_<序号>"`；
  每行格式 `ref_N <tag> "文本前80字" <type/name/placeholder/aria-label/role/disabled 摘要>`。
  `total` = 可见元素数；`truncated` = 「选择器匹配数 > 实际入树数」（含不可见元素被跳过，或可见元素超过 400 上限）。
- **click / type** 按 `[data-dshm-ref="ref_N"]` 定位：元素不存在 → `REF_EXPIRED`（提示重新 `browser_tree`）。
  - `click`：存在但不可见/被遮挡/被禁用 → `NOT_VISIBLE`；分两步注入（先定位校验、再点击），
    页面跳转销毁注入上下文时按「已点击」处理，不误报失败。
  - `type`：不可见 / 被禁用或只读 / 元素不是 `input`/`textarea`/`contenteditable` / 非文本 `input` 类型 → `TYPE_UNSUPPORTED`。
- **type 写入**：文本类 `input`（text/search/tel/url/email/password/number）与 `textarea` 用原型上的原生 value setter
  写入（React 等受控组件可感知）；`checkbox`/`radio`/`file`/`submit` 等非文本类型直接 `TYPE_UNSUPPORTED`（不做假成功）；
  `contenteditable` 用 `document.execCommand('insertText')`，失败回退 `innerText` + `InputEvent`；
  写值后派发 `input` + `change`，再派发 `keydown`/`keyup`。
- **尺寸与截断**：`tabs` 的 title ≤ 200B、url ≤ 1000B；`get_text`/`navigate` 的 title ≤ 300B、
  url/finalUrl ≤ 2000B；`get_text` 的 text ≤ 100KB、`get_tree` 的 tree ≤ 200KB。任一字段被截断时结果带
  `truncated:true`。
- **写操作串行**：`navigate` / `click` / `type` / `select_tab` 走全局 promise 队列（宿主是并发下发的，
  并发写页面会互相踩）；读操作（`get_text`/`get_tree`/`tabs`/`network`）并行、各自受超时保护。
- **close 不实现**：宿主 `autoClose` 在 `turn/end` 时只传 `reason`，没有 `tabId`/session 信息，
  任何「关活动页/关窗口」的实现都可能误关用户标签页。建议宿主侧 `DSHM_BROWSER_AUTOCLOSE=off`，或忽略该错误。

---

## 错误模型

错误码全集（只允许这 14 个，回执格式 `{id, error:{code, message}}`）：

```
BAD_ARG  NO_ACTIVE_TAB  RESTRICTED_PAGE  NO_ELEMENT  REF_EXPIRED  NOT_VISIBLE
NAV_TIMEOUT  LOAD_FAILED  TYPE_UNSUPPORTED  TIMEOUT  NOT_SUPPORTED
TOO_LARGE  UNKNOWN_TOOL  INTERNAL
```

- 参数校验失败 → `BAD_ARG`；未知工具名 → `UNKNOWN_TOOL`。
- `handleInvoke` 全捕获：`ToolError` 原码返回，其它异常 → `INTERNAL`（message 截断 300 字、脱敏，不含 token / 页面正文）。
- 宿主侧收到的错误会变成 `[CODE] message` 形式的工具失败。

---

## 测试

四层验证，**前两层不需要 DSHM 参与**：

### 1. 静态检查（最常用）

```bash
python3 tests/check_ext.py            # 默认检查仓库根（相对脚本位置自动定位）
python3 tests/check_ext.py --quiet    # 只输出 JSON
python3 tests/check_ext.py --json-out report.json
```

检查 `manifest.json` 合法性、`background.js` 词法级配对、禁用 API、9 个 tool 名、14 个错误码、
尺寸限制常量、token 唯一性等，共 **81 项**。退出码 `0` = 无 error。

### 2. 假宿主协议测试（不经过 DSHM）

`tests/fake_host.py` 用纯 Python stdlib 手写了一个 WebSocket 服务端，冒充官方桥：

```bash
python3 tests/fake_host.py
```

然后按脚本提示，把扩展 options 里的 WS 地址**临时**改成 `ws://127.0.0.1:19490/browser-bridge`
（端口是 19490，避开真宿主 19390），保存后扩展会重连过来，脚本自动跑完 9 个工具的协议校验。
**测完务必把地址改回 `ws://127.0.0.1:19390/browser-bridge`。**

### 3. 内置自测（浏览器内）

点扩展图标 →「自测」→ 向 service worker 发 `{type:'selftest'}` → 调 `selftest.js` 的 `run(hooks)`
（若导出了 `runAsync(hooks)` 则优先用它），结果直接显示在 popup 里。
当前 **20 个用例**（18 同步 + 2 异步）：消息序列化往返、256KB 预算、错误码映射、截断函数、ref 正则、
URL 白名单、9 工具名/分发键等。纯逻辑、不访问网络、不需要 DSHM。

### 4. 真机验收

[`tests/acceptance.md`](tests/acceptance.md) 是逐项验收清单（安装 → 配置 → 9 工具 → 错误路径 → 稳定性）。

---

## 排障

| 现象 | 排查方向 |
|---|---|
| popup 一直「未连接」 | DSHM 宿主是否启动？端口是否 19390？`/dshm-browser/status` 是否 200 |
| 连上后 status 没有客户端 | 扩展是否被浏览器禁用/回收；重载扩展后等 3–30s |
| 握手 401 / 一直重连 | options 里的 token 与宿主 `DSHM_BROWSER_TOKEN` 不一致（或用了非默认 token） |
| `browser_status` 显示 connected 但调用超时 | 可能存在「僵尸客户端」：扩展/浏览器被杀后宿主最长约 10s 才清理；重载扩展或等 10s 再试 |
| 工具报 `REF_EXPIRED` | 页面已刷新/变化，重新 `browser_tree` 拿新 ref |
| 工具报 `RESTRICTED_PAGE` | 当前页是浏览器内置页/应用商店/PDF 阅读器等，不允许注入；先导航到普通网页 |
| `browser_type` 长文本失败 | 宿主用 GET query 传 args，URL 超约 16KB 会被宿主 431 拒；这是宿主侧限制，扩展收不到请求 |
| `navigate` 返回 `NAV_TIMEOUT` | 页面 10s 未加载完；message 里带实际 `finalUrl/status`，可对该 URL 重试或改用现有页面 |
| `close` 报 `NOT_SUPPORTED` | 设计如此，不会关闭任何用户页面；可在宿主侧关掉 autoclose |
| 假宿主测试里页面类工具全失败 | 当前活动标签页可能是浏览器内置页；先在浏览器打开任意普通 http 网页 |

---

## 已知风险

1. **MV3 service worker 生命周期**：Chromium 116+ 把 WS 活动计入 SW 活跃，但各内核行为不一；
   扩展侧保留 1 分钟 `alarms` + 退避重连兜底，仍可能出现「SW 被冻结 → 短暂断连」。
2. **固定 token + 无 Origin 校验**：宿主桥是「本机固定 token、先连先赢」，同机恶意进程可冒充扩展或抢先连接；
   扩展侧无法修复，但已强制只连本机回环（三处校验）。
3. **单客户端 / 僵尸窗口**：宿主无 pong 判活，异常断开的旧连接最长约 10s 仍被 `status` 列出并可能截胡调用。
4. **大帧拆分未验证**：浏览器是否会把 >2MB 的 `send()` 拆成 WS 分片未实测，因此扩展侧硬截断 256KB。
5. **宿主 args 长度限制**：宿主用 GET query 传 `arguments`，URL 超约 16.3KB 直接 431（`browser_type` 长文本会撞）；
   这是宿主侧问题，扩展侧不可修。

---

## 目录结构

```
.
├── manifest.json          MV3 清单（background.type = module）
├── background.js          全部实现：协议 / 9 工具 / 串行队列 / 日志 / 自测钩子
├── selftest.js            纯逻辑自测（20 用例，被 background.js import）
├── popup.html / .js       状态、重连、设置入口、自测按钮
├── options.html / .js     wsUrl + token 配置、测试连接、恢复默认
├── docs/SPEC.md           协议与实现规格（单一事实源）
└── tests/
    ├── README.md          测试说明
    ├── check_ext.py       静态检查（81 项）
    ├── fake_host.py       假宿主：不依赖 DSHM 的协议/工具验证
    └── acceptance.md      真机验收清单
```

---

## 相关项目

- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) —— 宿主
- 同作者的其它 DSH 生态项目：[dsh-openeuler-bridge](https://github.com/KongBai-lab/dsh-openeuler-bridge) ·
  [dsh-skill-diagram](https://github.com/KongBai-lab/dsh-skill-diagram) ·
  [dsh-skill-poster](https://github.com/KongBai-lab/dsh-skill-poster) ·
  [md2docx](https://github.com/KongBai-lab/md2docx)

## License

[MIT](LICENSE) © 2026 KongBai-lab

本扩展是 DSHM 官方浏览器桥的**第三方客户端实现**，与 DeepSeek 官方无隶属关系。

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
