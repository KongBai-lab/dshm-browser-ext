# 验收清单 — DSHM Browser Extension v0.4.0（规格 §8，10 条）

> 本清单需人工执行（自动化脚本无法代替真机观察）。
> 前置：DSHM 宿主已运行（`http://127.0.0.1:3120`）；浏览器已安装并加载本扩展 v0.4.0；扩展 options 的 WS 地址为
> `ws://127.0.0.1:19390/browser-bridge`、token 为默认值；浏览器保持打开。
> 记录方式：每完成一条把 `- [ ]` 改成 `- [x]`，并把「证据」粘贴到条目下（命令输出/工具返回片段）。

## 0. 前置检查（全部通过再开始）

```bash
# 1) 宿主在跑
curl -s http://127.0.0.1:3120/dshm-browser/status
# 期望：HTTP 200，{"ok":true,"port":19390,"clients":[...]}（免 token）

# 2) 扩展文件就位（在仓库根执行）
ls -la .
# 期望：background.js / manifest.json / popup.html popup.js / options.html options.js / README.md / selftest.js

# 3) 静态检查通过（见 tests/README.md）
python3 tests/check_ext.py
# 期望：exit 0（无 error；warning 需人工确认）
```

- [ ] 0.1 宿主 `/dshm-browser/status` 可访问且 `port=19390`
- [ ] 0.2 扩展目录文件齐全，`manifest.json` 的 `version` 为 `0.4.0`、`background.type` 为 `module`
- [ ] 0.3 `check_ext.py` 退出码 0
- [ ] 0.4 浏览器扩展管理页里扩展已启用；**重载扩展**后 service worker 处于活动状态
- [ ] 0.5 扩展 options 中 WS 地址 = `ws://127.0.0.1:19390/browser-bridge`（**不是** 19490；那是假宿主专用）

证据模板：

```text
status: {"ok":true,"port":19390,"clients":[{"id":"ws_1","info":{"displayName":"DSHM Local Bridge","extensionVersion":"0.4.0"},"lastSeen":...}]}
check_ext: exit=0, errors=0, warnings=?
```

---

## 1. 扩展重载后桥可见（displayName/版本正确）

**步骤**

1. 在浏览器扩展管理页点「重新加载」本扩展。
2. 等待 3–10s。
3. 执行：

```bash
curl -s http://127.0.0.1:3120/dshm-browser/status | python3 -m json.tool
```

**预期**：`clients` 恰好 1 条；`info.displayName == "DSHM Local Bridge"`；`info.extensionVersion == "0.4.0"`。
> 读页面类工具（text/tree/network）要求当前活动标签页是普通 http(s) 页面；若停在 `chrome://newtab` 等内置页，会按规格返回 `RESTRICTED_PAGE`，先 navigate 到 example.com 再验。

- [ ] 1.1 `clients` 长度为 1
- [ ] 1.2 `info.displayName` = `DSHM Local Bridge`
- [ ] 1.3 `info.extensionVersion` = `0.4.0`
- [ ] 1.4 重复 reload 后不产生多条僵尸客户端（等 10s 后仍为 1 条）

证据：`clients=...`

**失败排查**：`clients=[]` → 扩展未连 19390（看 options 地址/token；重载扩展；看扩展 service worker 控制台）；`displayName` 不对 → extensionInfo 未按规格发送。

---

## 2. `browser_status`：connected=1 且不触发拉起浏览器

**话术（对 agent）**：「请调用 `browser_status`，把 `connected`、`detail` 原样贴给我；同时告诉我这次调用大约花了多久。」

**手动记录**：调用前后各执行一次浏览器进程快照，确认没有新拉起浏览器进程/新窗口：

```bash
ps -ef | grep -i -E "browser|haitai" | grep -v grep
```

**预期**：`connected = 1`；`detail` 含 `DSHM Local Bridge` 与 `0.4.0`；**无新增浏览器进程/窗口**；调用耗时明显小于拉起预算（约 <3s，而非 15s 级）。

- [ ] 2.1 `connected == 1`
- [ ] 2.2 `detail` 含 displayName 与版本
- [ ] 2.3 未新拉起浏览器（无新进程/新窗口），且无 ~15s 等待
- [ ] 2.4 连续调用 2 次结果稳定

证据：`connected=1; detail=...; 耗时=?ms`

---

## 3. `browser_navigate https://example.com`

**话术**：「请调用 `browser_navigate`，参数 `{"url":"https://example.com"}`，然后把返回 JSON 原样贴给我。」

**预期**：`result.ok == true`；`finalUrl` 为 `https://example.com/`（或等价跳转后的 http(s) URL）；`title` 含 `Example Domain`；`status` 为 `complete`；`tabId` 为数字。

- [ ] 3.1 `ok == true`
- [ ] 3.2 `finalUrl` 正确（`https://example.com/`）
- [ ] 3.3 `title` 含 `Example Domain`
- [ ] 3.4 `status == "complete"`
- [ ] 3.5 浏览器前台确实跳到 example.com

证据：`{"ok":true,"tabId":...,"url":...,"finalUrl":...,"title":...,"status":"complete"}`

**失败排查**：`BAD_ARG` → URL 校验误伤；`NAV_TIMEOUT` → 等待加载逻辑问题（记录 finalUrl/status 供诊断）；`RESTRICTED_PAGE` → 从 chrome:// 新开标签页逻辑失败。

---

## 4. `browser_text` 含 `Example Domain`

**话术**：「接着调用 `browser_text`（无参数），把 `text` 前 200 字和 `total/truncated` 贴给我。」

**预期**：`result.ok == true`；`text` 含 `Example Domain`；`total` 为数字、`truncated` 为布尔；`url/title` 与第 3 条一致。

- [ ] 4.1 `ok == true`
- [ ] 4.2 `text` 含 `Example Domain`
- [ ] 4.3 字段 `total/truncated/url/title` 齐全且类型正确

证据：`total=... truncated=... text前200=...`

---

## 5. `browser_tree` 返回 `tree` 且含 `ref_`

**话术**：「请调用 `browser_tree`（无参数），把 `tree` 前 400 字、`total`、`truncated` 贴给我。」

**预期**：`result.ok == true`；`tree` 为非空字符串且含 `ref_`（形如 `ref_0 a "..." ...`）；`total` 为匹配总数；`truncated` 为布尔；每行以 `ref_N` 开头。

- [ ] 5.1 `ok == true`
- [ ] 5.2 `tree` 含 `ref_`
- [ ] 5.3 `total` 与行数口径合理；`truncated` 布尔
- [ ] 5.4 ref 序号从 0 连续递增、无重复

证据：`total=... truncated=... tree前400=...`

---

## 6. `browser_click` 点击 example.com 的 “More information...” → 页面跳转

**话术（分两步）**：
1. 「先用 `browser_tree` 找到文本含 `More information...` 的链接，告诉我它的 `ref_N` 和所在行。」
2. 「调用 `browser_click`，参数 `{"ref":"ref_N"}`；然后调用 `browser_text`/`browser_status` 确认页面是否跳转。」

**预期**：`click.result.ok == true`，`ref` 与请求一致、`tag` 为 `a`；随后页面 URL 变为 `https://www.iana.org/...`（或 example.com 的跳转目标），`browser_text` 内容变化。

- [ ] 6.1 tree 中能找到 “More information...” 的 ref
- [ ] 6.2 click 返回 `ok:true`，`tag` 为 `a`
- [ ] 6.3 页面确实跳转（URL/文本变化）
- [ ] 6.4 用过期 ref 再点一次 → 错误码为 `REF_EXPIRED` 或 `NO_ELEMENT`（二选一，按规格允许）

证据：`click={"ok":true,"ref":"ref_N","tag":"a","text":...}`；跳转后 URL=...

---

## 7. `browser_type` 在 bing.com 输入并回车（分步验证）

> 说明：规格 `type` 契约**不含回车键**；「回车」由页面/用户侧完成。本标准把本条拆成「写入成功 + 值可见 + 回车后搜索生效」三步，避免把不在契约内的行为判为失败。
> 依赖公网（bing.com）；若网络不可用，可改用任意含 `<input>` 的 http(s) 页面，但需在证据里注明。

**话术（逐步）**：
1. 「调用 `browser_navigate`，`{"url":"https://www.bing.com"}`，确认 ok。」
2. 「调用 `browser_tree`，找到搜索框（`input`，`name="q"` 或 placeholder 提示）的 `ref_N`，贴出该行。」
3. 「调用 `browser_type`，参数 `{"ref":"ref_N","text":"DSHM test"}`，贴返回 JSON。」
4. 「再调用 `browser_tree`/`browser_text`，确认搜索框的值/占位符已变化（能看到 `DSHM test`）。」
5. 在浏览器里对搜索框手动回车（或点击搜索按钮），确认页面跳转到搜索结果页。

**预期**：type 返回 `ok:true`、`ref` 一致、`length == 8`（"DSHM test" 共 8 字符）；输入框可见值变化；回车后 URL 含搜索参数且结果页出现。

- [ ] 7.1 找到搜索框 ref
- [ ] 7.2 type 返回 `ok:true`、`length=8`
- [ ] 7.3 输入框值确实写入（tree/text 复核）
- [ ] 7.4 回车/点击后搜索生效
- [ ] 7.5 非法 ref（如 `ref_999999`）→ `REF_EXPIRED`；非 ref 格式（如 `abc`）→ `BAD_ARG`

证据：`type={"ok":true,"ref":"ref_N","tag":"input","length":8}`；搜索后 URL=...

---

## 8. `browser_tabs` 返回标签数组

**话术**：「请调用 `browser_tabs`，贴返回 JSON（最多前 3 条 tabs）。」

**预期**：`result.ok == true`；`tabs` 为数组、每项含 `id/title/url/active/windowId`；`total` 为数字；条数 ≤50；`active` 恰有一个（正常情况下）。

- [ ] 8.1 `ok == true`
- [ ] 8.2 字段齐全且类型正确
- [ ] 8.3 条数 ≤50
- [ ] 8.4 当前活动标签标记正确

证据：`total=... tabs[0]=...`

---

## 9. 连续 10 次 `browser_text` 无超时/错误/卡顿

**话术**：「请连续调用 `browser_text` 10 次（第 3 条页面保持 example.com），每次记录耗时与返回值，最后汇总成功次数。」

**可选自动化（需要宿主 token；只读，不改变扩展状态）**：

```bash
TOKEN="${DSHM_BROWSER_TOKEN:-dshm-browser-beta}"   # 与宿主 DSHM_BROWSER_TOKEN 保持一致，默认值见 README
for i in $(seq 1 10); do
  /usr/bin/time -f "%e s" curl -s -G "http://127.0.0.1:3120/dshm-browser/invoke" \
    --data-urlencode "token=$TOKEN" --data-urlencode "tool=get_text" \
    --data-urlencode "timeout=30" --data-urlencode "args={}" \
    | python3 -c "import json,sys; d=json.load(sys.stdin); print('ok=',d.get('ok'),'textlen=',len((d.get('result') or {}).get('text','')), 'err=',d.get('error'))"
done
```

**预期**：10/10 成功；每次返回 `ok:true`；单次耗时稳定（无逐步恶化/无 8s 级超时）；期间浏览器可正常操作。

- [ ] 9.1 10/10 成功
- [ ] 9.2 无 `TIMEOUT`/`INTERNAL`/断连
- [ ] 9.3 耗时稳定（记录最小/最大）
- [ ] 9.4 第 10 次后 `/dshm-browser/status` 仍有 1 个客户端

证据：`run=1..10 ok=true; 耗时=[...]ms`

---

## 10. 断开重连：刷新扩展后 3–30s 内自动连回

**步骤**

1. 保持浏览器打开，在扩展管理页点「重新加载」（或先停用再启用）。
2. 立刻每 2s 采样一次，直到 `clients` 恢复为 1：

```bash
for i in $(seq 1 30); do
  date +%H:%M:%S
  curl -s http://127.0.0.1:3120/dshm-browser/status | python3 -c "import json,sys; d=json.load(sys.stdin); print('clients=', len(d.get('clients') or []))"
  sleep 2
done
```

**预期**：重载后连接先消失，随后在 **3–30s** 内自动重连恢复为 1 个客户端（退避 3→6→12→30s 路径）；期间 DSHM 无需重启；恢复后第 4 条能力仍正常。

- [ ] 10.1 重载后 clients 归零（或短暂 0）
- [ ] 10.2 30s 内恢复为 1
- [ ] 10.3 记录实际重连耗时（落在 3–30s）
- [ ] 10.4 恢复后 `browser_text` 仍成功

**补充（建议，非 §8 强制）**：宿主侧连接清理是「干净断开 ~0.2s、异常断开 ~10s」，若扩展 reload 后读到的仍是旧连接，可能先报 `没有已连接的浏览器扩展`，重试一次即可——记录该现象但不算失败（见实测报告 E9）。

证据：`t+0s:0 → t+?s:1（重连耗时 ?s）`

---

## 收尾（务必执行）

- [ ] 确认扩展 options 的 WS 地址仍是 `ws://127.0.0.1:19390/browser-bridge`（若为验收临时改过则改回）
- [ ] 关闭任何仍在运行的 `fake_host.py`（`Ctrl-C` 或等它自行退出），确认 19490 已释放：
      `python3 -c "import socket;s=socket.socket();s.settimeout(0.5);print(s.connect_ex(('127.0.0.1',19490)))"` → 非 0 表示已释放
- [ ] `/dshm-browser/status` 最终 `clients` 为 1（或 0，若已关闭浏览器）
- [ ] 汇总证据归档；失败项附错误码与原始返回

## 附：验收失败→快速定位

| 现象 | 优先检查 |
|---|---|
| `browser_*` 报「没有已连接的浏览器扩展」 | 扩展是否连 19390；options 地址/token；是否被假宿主 19490 占用；扩展是否重载 |
| `clients=[]` 但扩展显示已连接 | 是否连了 19490（改回 19390）；token 是否被改过 |
| `browser_status` 很慢（~15s） | 可能触发了「拉起浏览器」路径：确认调用前客户端已在 status 里 |
| `navigate` 超时 | 看返回的 finalUrl/status；目标页是否重定向/慢；内部超时 10s |
| `tree` 无 ref_ | get_tree 注入是否失败（受限页/权限）；看控制台错误 |
| `type` 后页面值没变 | React 受控组件原生 setter/事件派发是否按规格实现 |
| `close` 返回成功 | 违反规格：close 必须以 `NOT_SUPPORTED` 失败 |
