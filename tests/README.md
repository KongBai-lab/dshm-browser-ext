# 测试

本目录是扩展的契约测试与验收资产。**前两项不需要 DSHM 运行**，也不需要任何第三方依赖（Python 3.8+，纯 stdlib）。

```text
tests/
├── check_ext.py     # 静态检查：manifest / 词法 / 禁用 API / 协议 / 错误码 / 9 tools / 大小常量 / token
├── fake_host.py     # 假宿主桥：Python stdlib 手写 WS 服务端，独立验协议 + 9 工具
├── acceptance.md    # 真机验收清单（逐项可勾选，含命令）
└── README.md        # 本文件
```

---

## 0. 静态检查（最常用）

```bash
# 任意目录执行均可（脚本按自身位置定位仓库根）
python3 tests/check_ext.py

# 报告写文件
python3 tests/check_ext.py --json-out /tmp/check_report.json

# 只输出 JSON，不要人类摘要
python3 tests/check_ext.py --quiet

# 指定扩展目录（例如对比其它版本）
python3 tests/check_ext.py --ext-dir /path/to/other/ext
```

**输出**：stdout 为 JSON 报告（`ok/exitCode/summary/errors/warnings/files/metrics/checks`），stderr 为人类摘要。
**退出码**：`0` = 无 error（warning 需人工确认）；`1` = 有 error；`2` = 无法开始检查（目录/manifest 缺失或 JSON 非法）。

检查内容（共 81 项）：

| 组 | 检查点 |
|---|---|
| manifest | 合法 JSON、MV3、`version=0.4.0`、`background.type=module`、`permissions=[tabs,scripting,storage,alarms]`、`host_permissions=<all_urls>`、`action.default_popup`、`options_ui.page` |
| 词法 | `background`/`selftest`/`popup`/`options` 的括号、字符串、注释、模板、正则配对 |
| 安全 | 禁用 `eval(` / `new Function` / `innerHTML =` / 动态 `import(`（error）；`outerHTML` / `document.write` 等给提示 |
| 协议 | `extensionInfo`、`tools/invoke`、`pong`、`{id,result}`、`error:{code,message}`、`displayName`、`0.4.0`、`new WebSocket`、单帧 `send(JSON.stringify...)`、`data-dshm-ref`、`ref_`、http/https 白名单、受限页、256KB 发送前检查、`method:'log'`、`searchParams.set`、退避 / alarms |
| 错误码 | `ERROR_CODES` 常量必须与 [`docs/SPEC.md`](../docs/SPEC.md) §4 的 14 个完全一致；仅定义未使用给 warning |
| 常量 | `TEXT_MAX=102400`、`TREE_MAX=204800`、`MSG_MAX=262144`、`TABS_MAX=50`、`NET_MAX=200`（支持 `256 * 1024` 这类表达式求值） |
| tools | 优先在 `runTool` / `dispatchTool` / `TOOLS` 分发区域内核对 9 个 tool 名齐全 |
| token | 默认值 `dshm-browser-beta` 在 JS 文件中**只出现一次**；background 用 `chrome.storage`；options token 输入为 password |
| selftest | `export function run(hooks)`（及 `runAsync`）、含 skipped 语义、纯逻辑（无 chrome/DOM/网络） |
| 接线 | background import `./selftest.js`、处理 `{type:'selftest'}` / `state` / `reconnect` |

---

## 1. 内置自测 `selftest.js`（在浏览器里跑）

**入口**：扩展 popup 的「自测」按钮 → background 收到 `{type:'selftest'}` →
`import { run, runAsync } from './selftest.js'` 调用 → 结果回给 popup。

**契约**（由 background 传入 hooks，全部可选）：

```js
hooks = {
  limits: { TEXT_MAX, TREE_MAX, MSG_MAX, TABS_MAX, NET_MAX },
  errorCodes: string[],          // 14 个
  tools: string[],               // 9 个
  ToolError: class,
  truncate: (str, max) => string,
  serialize: (msg) => string,
  isAllowedUrl: (url) => boolean,
  refRegex: RegExp,              // /^ref_\d+$/
  runTool: (tool, args) => Promise,   // 仅 runAsync 使用
  handlers: object,              // 可选，tool 名 → handler
  errorPayload: (err) => {code, message}  // 可选
}
```

**返回结构**：

```json
{ "ok": true, "version": "selftest-1.0",
  "summary": { "total": 15, "passed": 11, "failed": 0, "skipped": 4 },
  "cases": [ { "name": "ref.regex", "ok": true, "detail": "..." } ] }
```

- 覆盖：规格基线自洽、hooks 清单、大小常量、`truncate`（含 100KB/200KB 上限）、14 错误码、`ToolError` 形状、
  ref 正则、URL 白名单、4 种协议消息序列化往返、256KB 发送预算、tools 名、handlers 分发键、错误码映射；
  异步用例覆盖「未知 tool → `UNKNOWN_TOOL`」与「`close` → `NOT_SUPPORTED`」两条纯分发拒绝路径（不触碰真实页面工具）。
- **用例总数 20**：18 条纯同步逻辑（含 4 条 UTF-8 字节截断用例）+ 2 条异步分发（`runAsync` 与 `run` 同义）。
  `background.js` 提供全部 hooks（含 `truncateToBytes` / `byteLength` / `handlers` / `errorPayload`）时
  **20/20 全 pass、无 skipped**；若 hooks 缺字节能力，对应 4 条用例防御式 `skipped`，不会误报失败。
- 字节截断覆盖：`byteLength.values`（UTF-8 字节长度）、`truncate.bytes.ascii`（ASCII 100KB 上限）、
  `truncate.bytes.chinese`（中文字符数 ≠ 字节数，必须按字节截断）、`truncate.bytes.emoji`（4 字节字符不切代理对）。
- **hooks 缺失的用例返回 `skipped:true` 且 `ok:true`**，不会抛错；`run()` 与 `runAsync()` 都返回 Promise、结构一致。
- 只做纯逻辑，不访问 chrome/DOM/网络；可在 Node 里单独 import 调试。

---

## 2. 假宿主 `fake_host.py`（不经过 DSHM，独立验协议 + 9 工具）

它扮演官方桥 `ws://127.0.0.1:19490/browser-bridge`，并同时提供本机测试页
`http://127.0.0.1:19490/testpage`（供 navigate/type/click 使用，**不访问外网**）。

### 步骤（必须按顺序）

1. **先运行脚本**（它会监听并打印指示，等你改 options）：

   ```bash
   python3 tests/fake_host.py
   # 可选参数：
   #   --scenario readonly      只读巡检（不 navigate/type/click）
   #   --connect-timeout 180    留给你改 options 的时间（默认 120s）
   #   --reply-timeout 12       普通工具回执超时
   #   --nav-timeout 20         navigate 回执超时
   #   --strict-token dshm-browser-beta   严格校验 token（默认放宽）
   #   --json-out report.json   报告写文件
   #   --quiet                  不打印过程日志
   ```

2. **改扩展 options（临时！）**：打开扩展 options 页，把 WS 地址改为
   `ws://127.0.0.1:19490/browser-bridge`（token 不用改），保存 → 扩展会自动重连到假宿主。

3. 保持浏览器窗口打开，等脚本自动跑完（约 20–40s）。它依次发：
   `tabs → navigate(本机测试页) → get_text → get_tree → type → click → get_text(验证点击) → network → select_tab → close(期望 NOT_SUPPORTED) → 未知 tool(期望 UNKNOWN_TOOL)`。

4. 脚本结束会打印结果并**自动释放 19490**。

5. **把扩展 options 的 WS 地址改回 `ws://127.0.0.1:19390/browser-bridge`**
   （不改回则 DSHM 的 `browser_*` 工具连不上扩展！）。

### 输出与退出码

stdout 为 JSON 报告（`ok/exitCode/summary/stats/cases/violations/warnings/hints`），stderr 为过程日志与摘要。
退出码：`0` = 全部通过；`1` = 有失败/协议违规；`2` = 启动失败（端口被占用等）；`3` = 扩展没连上来；`130` = Ctrl-C。

校验内容：

- 握手 101（token 放宽，记录 token 是否为空）；`extensionInfo` 的 displayName / version；
- 每 5s 发 JSON ping 并校验 `{method:'pong'}`；扩展主动发 ping / 分片帧 / 二进制帧 / 非法 JSON / 未掩码帧 → 违规记录；
- 每条回执：按 `id` 对应、`{id,result}` 或 `{id,error:{code,message}}`、错误码在规格 §4 全集内、单条 ≤256KB；
- 9 个工具的成功 result 字段形状（SPEC §3.2）、`close` 必须 `NOT_SUPPORTED`、未知 tool 必须 `UNKNOWN_TOOL`；
- 点击副作用（页面 `#out` 变 `clicked-ok`）、type 的 `length` 与输入一致、ref 从 tree 中解析后回填使用。

### 注意

- 只跑一次、**不要长时间占用 19490**；脚本结束 / `Ctrl-C` 都会释放端口。确认端口已释放：

  ```bash
  python3 -c "import socket;s=socket.socket();s.settimeout(0.5);print(s.connect_ex(('127.0.0.1',19490)))"
  ```

  非 `0` 即已释放。

- 端口被占用时脚本退出码 2，并提示 `--port` 换端口（换端口后 options 里的地址也要同步改）。
- **不要**在跑正式验收时同时开假宿主：两者都会抢 `browser_*` 的实际执行权，而 options 地址只有一份。
- `--scenario readonly` 巡检时，**浏览器当前活动标签页必须是普通 http(s) 页面**（如 example.com），
  不能是 `chrome://newtab` 等内置页，否则页面类工具会按规格如实返回 `RESTRICTED_PAGE`（这是预期行为，不是失败）。
- 假宿主不代表官方桥的全部行为（如异常断开的 ~10s 僵尸窗口、多客户端先连先赢等），那些以真机实测为准。

---

## 3. 真机验收 `acceptance.md`

[`acceptance.md`](acceptance.md) 把 [`docs/SPEC.md`](../docs/SPEC.md) §8 的 10 条写成可勾选步骤 + 命令/话术
（status 检查、连续 10 次 text 的循环、重连采样、失败排查表）。

---

## 4. 常见问题

| 现象 | 处理 |
|---|---|
| `check_ext.py` 报 `manifest.version` / `background.type` 不符 | 对照 SPEC §1 / §7 检查 manifest |
| check 报 `token.duplicated` | `dshm-browser-beta` 硬编码多处，收敛到一处默认值 |
| `fake_host.py` 一直等不到扩展 | 确认 options 地址已改成 19490 并保存；扩展管理页点刷新；19490 未被占用 |
| 假宿主 `protocol.extensionInfo` 失败 | 扩展上报的 displayName/version 不符（应为 `DSHM Local Bridge` / `0.4.0`） |
| 假宿主 `tools.close` 失败 | close 必须以 `NOT_SUPPORTED` 失败，不能返回成功 |
| `tools.navigate` 超时 | 扩展内部 navigate 超时 10s；看是否有等待 complete 的缺陷 |
| 测完 DSHM 的 `browser_*` 连不上扩展 | 忘了把 option 地址从 19490 改回 19390 |
| `check_ext.py` 返回 2 | 扩展目录/manifest 不存在或 JSON 非法；核对 `--ext-dir` |

---

## 5. 测试边界

- 假宿主只在本机回环监听、只驱动本机测试页；结束必须释放端口并把扩展 WS 地址改回 19390。
- `selftest.js` 保持纯逻辑：不得使用 `eval` / `new Function` / `innerHTML` / 动态 `import` / 远程请求。
- 静态检查与假宿主不修改任何运行中的 DSHM 配置、不重启 DSHM。

---

## 6. 历史验证记录（v0.4.0）

| 项 | 值 |
|---|---|
| 静态检查 | `python3 check_ext.py` → **exit 0 / 81 checks / errors=0 / warnings=0** |
| 内置自测 | `selftest.js`（582 行；20 用例 = 18 同步 + 2 异步） |
| 假宿主 | `fake_host.py` 已用合成假扩展完成端到端集成自测（17 用例全过、exit 0、端口用后释放）；真机 19490 验证需手动改 options 后执行 |

> 若 `background.js` / `manifest.json` 有变更，请重新执行 `check_ext.py`，以最新 exit code 为准。
