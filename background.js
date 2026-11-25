// DSHM Browser Extension v0.4.0 —— 官方 19390 浏览器桥的兼容客户端（MV3 ES module service worker）
//
// 【定位】DSHM 宿主在 127.0.0.1:19390 起了一个极简 WS 服务端（/browser-bridge?token=...），
//   官方 browser_* 工具经 /dshm-browser/invoke 把调用转发给"第一个连上的扩展"。
//   本文件实现该协议的扩展侧：接收 {id, method:'tools/invoke'}，执行 9 个工具之一，回 {id, result}
//   或 {id, error:{code,message}}。
//
// 【与 0.3.0 的区别】0.3.0 连的是自建 19391 桥、用 {type:'cmd'} 私有协议；v0.4.0 全部废弃，
//   只保留"MV3 生命周期 + alarms 兜底"的工程经验。
//
// 【协议硬约束（实测结论，改动前先读 docs/SPEC.md §2）】
//   1. 宿主只把 opcode 0x1 的文本帧当作一条完整 JSON；续帧/二进制帧被直接丢弃。
//      => 我们永远只调用一次 ws.send(整条 JSON 字符串)，绝不自己分片。
//   2. 宿主把 timeout 钳到 5~120s，且超时后不会给扩展发取消通知 => 扩展内部超时必须更短
//      （navigate 10s，其余 8s），超时后自己放弃，迟到回执由宿主静默丢弃。
//   3. 宿主 5s 发一次 {"method":"ping"}，扩展只回 {"method":"pong"}，不要主动发 ping。
//
// 【安全约束（规格 §6）】
//   - navigate 只允许 http/https；本文件不含任何动态代码执行、远程脚本、innerHTML 赋值。
//   - 日志只上报元数据（工具名、错误码、耗时），不写 token、不写页面正文、不写输入文本原文。
//   - token 只作为 DEFAULT_TOKEN 默认值出现一次，运行期从 chrome.storage.local 读取。
import { run as runSelfTest } from './selftest.js';
// selftest.js 提供规格要求的 run(hooks)，并额外提供可选的 runAsync(hooks)（多覆盖两条异步分发用例）。
// 这里用命名空间导入做兼容：对方没导出 runAsync 时不会在模块加载期报错，自动退回 run。
import * as selftestModule from './selftest.js';

// ===== 1. 常量 =====

const VERSION = '0.4.0';

// 宿主桥地址（注意：这里只存"基地址"，token 运行期用 URL API 拼，绝不字符串拼接 token）
const DEFAULT_WS = 'ws://127.0.0.1:19390/browser-bridge';
// 与宿主 DSHM_BROWSER_TOKEN 默认值一致；只在 options 未配置时兜底
const DEFAULT_TOKEN = 'dshm-browser-beta';

// alarms 兜底名（MV3 service worker 被回收后靠它把连接拉回来）
const ALARM_NAME = 'dshm-browser-keepalive';

// 结果上限：text 100KB、tree 200KB、tabs 50 条、network 200 条、单条消息 256KB
// 说明：宿主单帧实测可到 4MB，但浏览器是否会把大消息拆帧不可控（拆帧必丢），
// 且插件最终只截 2 万/3 万字符，所以扩展侧主动收紧到规格约定的上限。
const LIMITS = {
  TEXT_MAX: 100 * 1024, // 100KB
  TREE_MAX: 200 * 1024, // 200KB
  MSG_MAX: 256 * 1024, // 256KB
  TABS_MAX: 50, // 条
  NET_MAX: 200, // 条
  TREE_NODES: 400, // 树里最多带 ref 的元素个数
  // 元数据截断：病态页面的超长 title/url 会把正常结果顶成 TOO_LARGE
  TAB_TITLE_MAX: 200, // tabs 的 title（字节）
  TAB_URL_MAX: 1000, // tabs 的 url（字节）
  META_TITLE_MAX: 300, // get_text/navigate 的 title（字节）
  META_URL_MAX: 2000 // url / finalUrl（字节）
};

// 内部超时：必须明显短于宿主 timeout（宿主默认 30s，且超时不取消扩展侧动作）
const TIMEOUTS = {
  NAVIGATE: 10000, // 规格：navigate 等待加载完成 10s
  DEFAULT: 8000, // 规格：其余工具 8s
  NAVIGATE_TOTAL: 12000, // navigate 整个执行（含等待）的兜底上限
  QUEUE: 25000, // 写操作"排队 + 执行"总兜底；必须小于宿主 browser_* 默认 30s
  CONNECT_WATCHDOG: 8000, // WS 建连看门狗，避免 CONNECTING 卡死
  CLICK_SETTLE: 2000, // 点击后等页面跳转完成的上限（不失败，只等）
  POLL: 200 // tabs.get 轮询间隔
};

// 重连退避：3s -> 6s -> 12s -> 30s（封顶）
const RECONNECT_DELAYS = [3000, 6000, 12000, 30000];

// 错误码全集（规格 §4；只允许这 14 个）
const ERROR_CODES = [
  'BAD_ARG',
  'NO_ACTIVE_TAB',
  'RESTRICTED_PAGE',
  'NO_ELEMENT',
  'REF_EXPIRED',
  'NOT_VISIBLE',
  'NAV_TIMEOUT',
  'LOAD_FAILED',
  'TYPE_UNSUPPORTED',
  'TIMEOUT',
  'NOT_SUPPORTED',
  'TOO_LARGE',
  'UNKNOWN_TOOL',
  'INTERNAL'
];

// 工具名全集（宿主下发的就是这些名字，大小写敏感）
const TOOLS = ['navigate', 'get_text', 'get_tree', 'click', 'type', 'tabs', 'select_tab', 'network', 'close'];

// navigate 时"当前页不可复用、必须新建标签页"的前缀（规格 §3.3）
const NAV_RESTRICTED_PREFIXES = ['chrome://', 'chrome-extension://', 'edge://', 'about:'];
// 脚本注入不了的内置页（读取类工具的前置拦截；file: 留给注入报错去判，因为用户可能开了文件访问）
const SCRIPT_RESTRICTED_PREFIXES = ['chrome://', 'chrome-extension://', 'edge://', 'about:', 'devtools://', 'view-source:'];

// 浏览器桥只允许连本机回环（安全硬约束）。注意 WHATWG URL 的 IPv6 hostname 带方括号。
const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '::1', '[::1]'];

// ref 编号格式：ref_0 / ref_12 ...
const REF_REGEX = /^ref_\d+$/;

// UTF-8 字节长度用：结果大小按"字节"算（中文 1 字符最多 3 字节，按字符算会超帧预算）
const textEncoder = new TextEncoder();

// ===== 2. 运行期状态 =====

let socket = null; // 当前 WebSocket（同一时刻最多一个）
let socketState = 'idle'; // idle | connecting | open | closed | error | bad-config
let config = { wsUrl: DEFAULT_WS, token: DEFAULT_TOKEN }; // 当前生效配置
let configError = ''; // 配置层面的错误（bad-config 时给 popup 看）
let reconnectAttempt = 0; // 连续失败次数（onopen 清零）
let reconnectTimer = null; // 退避定时器
let connectInFlight = false; // connect() 重入保护（await 配置期间可能被并发调用）
let configGen = 0; // 配置代次：forceReconnect 递增，正在读旧配置的 connect 会作废
let pendingReconnect = false; // connect 进行中又收到重连请求时，等本次收尾后立刻再连
let writeQueueTail = Promise.resolve(); // 写操作串行队列
let lastToolError = ''; // 最近一次工具错误（popup 展示；不含页面内容）

// ===== 3. 错误类型 =====

/** 工具错误：code 必须是 §4 的 14 个之一，message 会原样（脱敏后）回给宿主。 */
class ToolError extends Error {
  constructor(code, message) {
    super(String(message || code));
    this.name = 'ToolError';
    this.code = ERROR_CODES.indexOf(code) >= 0 ? code : 'INTERNAL';
  }
}

// ===== 4. 通用工具函数 =====

/** 把任意异常转成短文本（最多 300 字，不泄露页面正文/token）。 */
function errText(e) {
  const raw = e && e.message ? e.message : String(e === undefined ? '' : e);
  return sanitize(raw, 300);
}

/** 脱敏 + 压缩空白 + 截断：token 替换成 ***，避免写进宿主诊断日志。 */
function sanitize(value, max) {
  let s = String(value === undefined || value === null ? '' : value);
  if (config.token) s = s.split(config.token).join('***');
  s = s.replace(/\s+/g, ' ').trim();
  return truncate(s, max);
}

/** 按字符截断字符串；不会把代理对（emoji 等）切成半个。 */
function truncate(value, max) {
  const s = String(value === undefined || value === null ? '' : value);
  const limit = Number(max);
  if (!Number.isFinite(limit) || limit < 0) return s;
  if (s.length <= limit) return s;
  let cut = s.slice(0, limit);
  if (cut.length > 0) {
    const last = cut.charCodeAt(cut.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  }
  return cut;
}

/** UTF-8 字节长度。 */
function byteLength(value) {
  const s = String(value === undefined || value === null ? '' : value);
  try {
    return textEncoder.encode(s).length;
  } catch (e) {
    // 极端环境下没有 TextEncoder 时按最坏情况估算
    return s.length * 3;
  }
}

/** 按 UTF-8 字节预算截断（text/tree 的大小上限用字节算，中文页面才不会撑爆单帧）。 */
function truncateToBytes(value, maxBytes) {
  const s = String(value === undefined || value === null ? '' : value);
  const budget = Number(maxBytes);
  if (!Number.isFinite(budget) || budget < 0) return s;
  if (byteLength(s) <= budget) return s;
  let lo = 0;
  let hi = s.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (byteLength(s.slice(0, mid)) <= budget) lo = mid;
    else hi = mid - 1;
  }
  let cut = s.slice(0, lo);
  if (cut.length > 0) {
    const last = cut.charCodeAt(cut.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  }
  return cut;
}

/** 统一的发送前序列化（自测 hooks 也复用它，保证测的就是线上路径）。 */
function serialize(message) {
  return JSON.stringify(message);
}

/** 仅 http/https（规格 §6.1；file:/about:/data:/javascript: 一律拒绝）。 */
function isAllowedUrl(url) {
  return /^https?:\/\//i.test(String(url === undefined || url === null ? '' : url).trim());
}

/** 是否本机回环主机（127.0.0.1 / localhost / ::1 / [::1]）。 */
function isLoopbackHost(hostname) {
  const h = String(hostname === undefined || hostname === null ? '' : hostname).trim().toLowerCase();
  return LOOPBACK_HOSTS.indexOf(h) >= 0;
}

/** 元数据（title/url）按字节截断，返回 {text, truncated}；尺寸加固统一走这里。 */
function capMeta(value, maxBytes) {
  const full = String(value === undefined || value === null ? '' : value);
  const cut = truncateToBytes(full, maxBytes);
  return { text: cut, truncated: cut.length < full.length };
}

function isRestrictedForNavigate(url) {
  const u = String(url || '').trim().toLowerCase();
  if (!u) return true; // 空 URL（新标签页等）一律走新建
  for (let i = 0; i < NAV_RESTRICTED_PREFIXES.length; i += 1) {
    if (u.indexOf(NAV_RESTRICTED_PREFIXES[i]) === 0) return true;
  }
  return false;
}

function isRestrictedForScript(url) {
  const u = String(url || '').trim().toLowerCase();
  if (!u) return true;
  for (let i = 0; i < SCRIPT_RESTRICTED_PREFIXES.length; i += 1) {
    if (u.indexOf(SCRIPT_RESTRICTED_PREFIXES[i]) === 0) return true;
  }
  return false;
}

function sleep(ms) {
  return new Promise(function (resolve) {
    setTimeout(resolve, ms);
  });
}

/**
 * 给任意异步任务套一个内部超时。
 * 注意：超时只是"扩展侧放弃"，并不会取消页面里的动作（宿主也不提供取消协议）；
 * 这是规格接受的行为，写操作队列会继续处理下一条，避免迟到回执堆积。
 */
function withTimeout(task, ms, code, label) {
  return new Promise(function (resolve, reject) {
    let settled = false;
    const timer = setTimeout(function () {
      if (settled) return;
      settled = true;
      reject(new ToolError(code, String(label || '操作') + '超时（' + ms + 'ms 内未完成）'));
    }, ms);
    Promise.resolve()
      .then(task)
      .then(
        function (value) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(value);
        },
        function (err) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      );
  });
}

/**
 * 写操作串行队列（规格 §3.1）。
 * 为什么：宿主对同一 turn 的多个工具调用是并发下发的（实测 5 路 5.5ms 内全到），
 * 而 navigate/click/type/select_tab 都改页面状态，并发会互相踩（红队 R13）。
 */
function enqueueWrite(task) {
  const run = writeQueueTail.then(
    function () {
      return task();
    },
    function () {
      return task(); // 前一个写操作失败也要继续执行后面的
    }
  );
  writeQueueTail = run.then(
    function () {
      return undefined;
    },
    function () {
      return undefined;
    }
  );
  return run;
}

/**
 * 写操作 = 串行队列 + 双层超时：
 *   - 内层：真正开始执行时的预算（navigate 12s、其余 8s，规格 §3.1）；
 *   - 外层：排队等待 + 执行的总兜底 25s（必须小于宿主默认 30s，否则宿主先超时、扩展还在跑）。
 * 外层先超时时把任务标记为已放弃：队列轮到它时直接拒绝，避免"宿主已收到 TIMEOUT、页面动作却迟到执行"。
 */
function runSerializedWrite(task, opTimeoutMs, label) {
  let abandoned = false;
  function queuedTask() {
    if (abandoned) return Promise.reject(new ToolError('TIMEOUT', String(label) + '排队等待超时，已放弃执行'));
    return withTimeout(task, opTimeoutMs, 'TIMEOUT', label);
  }
  return withTimeout(
    function () {
      return enqueueWrite(queuedTask);
    },
    TIMEOUTS.QUEUE,
    'TIMEOUT',
    label
  ).catch(function (err) {
    abandoned = true;
    throw err;
  });
}

// ===== 5. 状态持久化与配置 =====

/** 本地状态（popup 展示用）：lastState/lastAt/lastError/lastToolError。 */
function saveState(extra) {
  const patch = { lastState: socketState, lastAt: Date.now(), lastVersion: VERSION };
  if (extra && typeof extra === 'object') {
    Object.keys(extra).forEach(function (key) {
      patch[key] = extra[key];
    });
  }
  try {
    chrome.storage.local.set(patch, function () {
      // 读最后错误即可，写入失败不影响主流程
      void chrome.runtime.lastError;
    });
  } catch (e) {
    // storage 不可用时静默（不影响桥功能）
  }
}

/** 从 storage 读 wsUrl/token；storage 为空或读取失败时用默认值。 */
async function loadConfig() {
  let items = {};
  try {
    items = await chrome.storage.local.get(['wsUrl', 'token']);
  } catch (e) {
    items = {};
  }
  const storedUrl = items && typeof items.wsUrl === 'string' ? items.wsUrl.trim() : '';
  const storedToken = items && typeof items.token === 'string' ? items.token.trim() : '';
  config = {
    wsUrl: storedUrl || DEFAULT_WS,
    token: storedToken || DEFAULT_TOKEN
  };
  return config;
}

/**
 * 拼最终 WS 地址：new URL + searchParams.set（规格 §2.1，禁止字符串拼 token）。
 * 安全硬约束：hostname 必须是本机回环，非回环直接抛错 → connect() 进入 bad-config，
 * 绝不会把页面控制能力连到远程地址。
 */
function buildSocketUrl() {
  const url = new URL(config.wsUrl);
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
    throw new Error('WS 地址必须以 ws:// 或 wss:// 开头');
  }
  if (!isLoopbackHost(url.hostname)) {
    throw new Error('WS 地址必须指向本机回环（127.0.0.1 / localhost / ::1），已拒绝连接 ' + sanitize(url.hostname, 80));
  }
  url.searchParams.set('token', config.token);
  return url.toString();
}

/** 给 popup 看的地址（不含 token 查询参数）。 */
function wsTargetLabel() {
  try {
    const url = new URL(config.wsUrl);
    return url.protocol + '//' + url.host + url.pathname;
  } catch (e) {
    return config.wsUrl;
  }
}

// ===== 6. 连接与协议收发 =====

/** 日志上报（宿主 method:'log'，仅连接可用时；失败静默，不写敏感内容）。 */
function hostLog(message) {
  if (!socket || socket.readyState !== WebSocket.OPEN) return;
  const line = sanitize('[v0.4.0] ' + message, 400);
  try {
    socket.send(JSON.stringify({ method: 'log', params: { m: line } }));
  } catch (e) {
    // 日志失败不影响业务
  }
}

/**
 * 发送一个对象：单帧单次 ws.send(JSON.stringify(...))，绝不自己分片；超过 256KB 直接拒发。
 * 返回 false 表示"没发出去"（socket 未连接 / 序列化失败 / 超限），调用方按需兜底。
 */
function sendObject(message) {
  const ws = socket;
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  try {
    const payload = serialize(message); // serialize = JSON.stringify（唯一序列化入口）
    if (byteLength(payload) > LIMITS.MSG_MAX) return false;
    ws.send(payload); // 单帧单次发送，绝不自己分片
    return true;
  } catch (e) {
    return false;
  }
}

/** 回执：成功 {id,result}，失败 {id,error}；超限时降级成 TOO_LARGE 错误。 */
function sendReply(id, message) {
  if (sendObject(message)) return;
  let text = '';
  try {
    text = serialize(message);
  } catch (e) {
    text = '';
  }
  if (text && byteLength(text) > LIMITS.MSG_MAX) {
    sendObject({
      id: id,
      error: { code: 'TOO_LARGE', message: '结果超过单帧 ' + LIMITS.MSG_MAX + ' 字节上限，已拒绝发送' }
    });
  }
}

/** 建连（同一时刻只允许一个 WS；CONNECTING/OPEN 时直接返回）。 */
async function connect() {
  if (connectInFlight) {
    // 典型场景：options 保存配置后立刻要求重连，而旧连接还在建连中
    pendingReconnect = true;
    return;
  }
  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) return;
  connectInFlight = true;
  const myGen = configGen;
  try {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    // 旧连接先关掉（规格 §2.2：connect() 入口旧 socket 先 close）
    const old = socket;
    socket = null;
    if (old) {
      try {
        old.close();
      } catch (e) {
        // 忽略
      }
    }
    await loadConfig();
    if (myGen !== configGen) {
      // 读配置期间配置被改过：本次作废，交给 finally 里的 pendingReconnect 用新配置重连
      pendingReconnect = true;
      return;
    }
    const url = buildSocketUrl();
    const ws = new WebSocket(url);
    socket = ws;
    socketState = 'connecting';
    configError = '';
    saveState({ lastError: '' });

    // 建连看门狗：CONNECTING 卡死时主动放弃并进入退避，避免永久停在 connecting
    const watchdog = setTimeout(function () {
      try {
        if (socket !== ws) return;
        if (ws.readyState !== WebSocket.CONNECTING) return;
        ws.close();
        if (socket === ws) {
          socket = null;
          socketState = 'error';
          saveState({ lastError: '建连超时（' + TIMEOUTS.CONNECT_WATCHDOG + 'ms）' });
          scheduleReconnect();
        }
      } catch (e) {
        // 忽略
      }
    }, TIMEOUTS.CONNECT_WATCHDOG);

    ws.onopen = function () {
      clearTimeout(watchdog);
      if (socket !== ws) {
        try {
          ws.close();
        } catch (e) {
          // 忽略
        }
        return;
      }
      socketState = 'open';
      const attemptsBefore = reconnectAttempt;
      reconnectAttempt = 0;
      saveState({ lastError: '' });
      hostLog('已连接 ' + wsTargetLabel() + (attemptsBefore > 0 ? '（重连，此前失败 ' + attemptsBefore + ' 次）' : ''));
      // 连上后立刻上报身份：宿主 /dshm-browser/status 里能看到 displayName/version
      sendObject({
        method: 'extensionInfo',
        params: {
          displayName: 'DSHM Local Bridge',
          extensionVersion: VERSION,
          ua: String(navigator.userAgent || '')
        }
      });
    };

    ws.onmessage = function (event) {
      if (socket !== ws) return;
      onHostMessage(event.data);
    };

    ws.onerror = function () {
      if (socket !== ws) return;
      socketState = 'error';
      saveState({ lastError: '连接出错（宿主未启动或端口/token 不对）' });
      scheduleReconnect();
    };

    ws.onclose = function (event) {
      clearTimeout(watchdog);
      if (socket !== ws) return; // 主动关闭/旧连接的回调，忽略
      socket = null;
      socketState = 'closed';
      const code = event && typeof event.code === 'number' && event.code > 0 ? '（code ' + event.code + '）' : '';
      saveState({ lastError: '连接已断开' + code });
      scheduleReconnect();
    };
  } catch (e) {
    // N-05：buildSocketUrl 抛错属于配置类错误（协议/回环/URL 非法），配置不改就永远连不上，
    // 每 30s 空转没有意义。这里不排退避定时器，改由 options 保存（配置变更）或手动"重连"触发；
    // 正常的断线重连仍在 onclose/onerror 里走 scheduleReconnect()，不受影响。
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    socketState = 'bad-config';
    configError = errText(e);
    saveState({ lastError: configError, lastNextRetryIn: null });
  } finally {
    connectInFlight = false;
    if (pendingReconnect) {
      pendingReconnect = false;
      if (!socket || (socket.readyState !== WebSocket.OPEN && socket.readyState !== WebSocket.CONNECTING)) {
        connect().catch(function () {
          // connect 内部已兜底
        });
      }
    }
  }
}

/** 指数退避重连：3s -> 6s -> 12s -> 30s（封顶），定时器已存在时不重复排期。 */
function scheduleReconnect() {
  if (reconnectTimer !== null) return;
  const index = Math.min(reconnectAttempt, RECONNECT_DELAYS.length - 1);
  const delay = RECONNECT_DELAYS[index];
  reconnectAttempt += 1;
  reconnectTimer = setTimeout(function () {
    reconnectTimer = null;
    connect().catch(function () {
      // connect 内部已兜底
    });
  }, delay);
  saveState({ lastNextRetryIn: delay });
}

/** 强制重连（配置变更/popup 按钮）：关旧连接、清退避、立即连新配置。 */
function forceReconnect() {
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  reconnectAttempt = 0;
  configGen += 1; // 让"正在读旧配置的 connect"作废
  const old = socket;
  socket = null;
  if (old) {
    try {
      old.close();
    } catch (e) {
      // 忽略
    }
  }
  socketState = 'idle';
  saveState({ lastError: '' });
  connect().catch(function () {
    // connect 内部已兜底
  });
}

/** 收宿主消息：只认 ping 与 tools/invoke，其余静默忽略（不回未知 method）。 */
function onHostMessage(raw) {
  if (typeof raw !== 'string') return; // 宿主只发文本帧；其它类型一律忽略
  let msg = null;
  try {
    msg = JSON.parse(raw);
  } catch (e) {
    return;
  }
  if (!msg || typeof msg !== 'object') return;
  if (msg.method === 'ping') {
    sendObject({method:'pong'});
    return;
  }
  if (msg.method === 'tools/invoke') {
    if (typeof msg.id !== 'number' && typeof msg.id !== 'string') return; // 规格 §6.3
    handleInvoke(msg.id, msg.params).catch(function () {
      // handleInvoke 内部已全捕获；这里只防万一
    });
    return;
  }
  // 未知 method：静默忽略
}

/** 处理一次工具调用：全捕获，永远给宿主一条回执（成功或结构化错误）。 */
async function handleInvoke(id, params) {
  const p = params && typeof params === 'object' ? params : {};
  const tool = typeof p.tool === 'string' ? p.tool : '';
  const rawArgs = p['arguments'];
  const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {};
  const startedAt = Date.now();
  try {
    const result = await runTool(tool, args);
    lastToolError = '';
    hostLog('tool=' + (tool || '(空)') + ' ok ' + (Date.now() - startedAt) + 'ms');
    sendReply(id, { id: id, result: result });
  } catch (e) {
    const wire = toWireError(e);
    lastToolError = wire.code + ': ' + wire.message;
    hostLog('tool=' + (tool || '(空)') + ' fail ' + wire.code + ' ' + (Date.now() - startedAt) + 'ms');
    saveState({ lastTool: tool, lastToolError: truncate(lastToolError, 200) });
    sendReply(id, { id: id, error: wire });
  }
}

/**
 * 异常 -> 线上错误码：ToolError 原码返回；其余一律 INTERNAL。
 * 不再按关键字猜 RESTRICTED_PAGE/TIMEOUT——那样会把内部错误误分类；
 * 需要更精确码的地方（注入失败等）已经由 mapInjectionError 先转成 ToolError。
 */
function toWireError(e) {
  if (e instanceof ToolError) {
    return { code: e.code, message: sanitize(e.message, 300) };
  }
  const raw = errText(e);
  return { code: 'INTERNAL', message: raw || '未知内部错误' };
}

/** 注入失败/受限页面类错误的识别（chrome.scripting 的报错文案各内核略有差别）。 */
function isInjectionOrRestrictedMessage(message) {
  const msg = String(message || '');
  return /cannot access|missing host permission|must request permission|extensions gallery|cannot be scripted|no tab with id|invalid tab id|the page is not|chrome:\/\/|edge:\/\//i.test(
    msg
  );
}

// ===== 7. 底层浏览器操作 helper =====

/** 取当前活动标签页：currentWindow -> lastFocusedWindow -> 任意窗口，逐级降级（规格 §3.1）。 */
async function getActiveTab() {
  async function query(filter) {
    try {
      const tabs = await chrome.tabs.query(filter);
      return Array.isArray(tabs) ? tabs : [];
    } catch (e) {
      return [];
    }
  }
  let tabs = await query({ active: true, currentWindow: true });
  if (!tabs.length) tabs = await query({ active: true, lastFocusedWindow: true });
  if (!tabs.length) tabs = await query({ active: true });
  if (!tabs.length) throw new ToolError('NO_ACTIVE_TAB', '没有可用的活动标签页（请先在浏览器里打开一个普通网页）');
  return tabs[0];
}

/** 安全地取 tab 详情，取不到（已关闭）返回 null。 */
async function safeTabGet(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId);
    return tab || null;
  } catch (e) {
    return null;
  }
}

/** 注入并执行页面函数；返回函数返回值（注入失败统一映射成 ToolError）。 */
async function execInTab(tabId, func, args) {
  let results;
  try {
    results = await chrome.scripting.executeScript({
      target: { tabId: tabId },
      func: func,
      args: args || []
    });
  } catch (e) {
    throw mapInjectionError(e);
  }
  const first = Array.isArray(results) ? results[0] : null;
  return first ? first.result : null;
}

function mapInjectionError(e) {
  const msg = errText(e);
  if (/no tab with id|invalid tab id|the tab was closed|no frame/i.test(msg)) {
    return new ToolError('NO_ACTIVE_TAB', '目标标签页已不存在：' + msg);
  }
  if (isInjectionOrRestrictedMessage(msg)) {
    return new ToolError('RESTRICTED_PAGE', '该页面不允许扩展注入脚本（浏览器内置页/应用商店/PDF 等）：' + msg);
  }
  return new ToolError('INTERNAL', '注入脚本失败：' + msg);
}

/**
 * 等标签页加载到位（规格 §3.3.3）：onUpdated 事件加速 + 200ms 轮询兜底。
 * accept(tab, state) 由调用方决定"怎样算加载到位"，两个分支语义不同：
 *   - update 分支：complete 且（见过 loading 或已等过 800ms），兼容 beforeunload 取消导航；
 *   - create 分支：complete 且 url 已是合法 http(s)，避免把新 tab 的空白初始页当成功。
 * 超时统一 NAV_TIMEOUT，message 里带实际 finalUrl/status 供排障。
 */
async function waitTabFor(tabId, timeoutMs, accept) {
  const startedAt = Date.now();
  const state = { sawLoading: false, startedAt: startedAt };
  const initial = await safeTabGet(tabId);
  if (!initial) throw new ToolError('LOAD_FAILED', '标签页在导航过程中被关闭');
  state.sawLoading = String(initial.status || '') === 'loading' || !!initial.pendingUrl;
  if (accept(initial, state)) return initial;

  return new Promise(function (resolve, reject) {
    let settled = false;
    let pollTimer = null;

    function cleanup() {
      settled = true;
      if (pollTimer !== null) {
        clearTimeout(pollTimer);
        pollTimer = null;
      }
      try {
        chrome.tabs.onUpdated.removeListener(onUpdated);
      } catch (e) {
        // 忽略
      }
      try {
        chrome.tabs.onRemoved.removeListener(onRemoved);
      } catch (e) {
        // 忽略
      }
    }

    function finish(tab) {
      if (settled) return;
      cleanup();
      resolve(tab);
    }

    function fail(err) {
      if (settled) return;
      cleanup();
      reject(err);
    }

    function onUpdated(id, changeInfo) {
      if (id !== tabId) return;
      try {
        if (changeInfo && changeInfo.status === 'loading') state.sawLoading = true;
        if (changeInfo && changeInfo.status === 'complete') {
          safeTabGet(tabId).then(function (tab) {
            if (!tab) {
              fail(new ToolError('LOAD_FAILED', '标签页在导航过程中被关闭'));
              return;
            }
            if (accept(tab, state)) finish(tab);
          });
        }
      } catch (e) {
        // 监听器内部不抛
      }
    }

    function onRemoved(id) {
      if (id === tabId) fail(new ToolError('LOAD_FAILED', '标签页在导航过程中被关闭'));
    }

    try {
      chrome.tabs.onUpdated.addListener(onUpdated);
      chrome.tabs.onRemoved.addListener(onRemoved);
    } catch (e) {
      // 极端环境下监听器注册失败，退化为纯轮询
    }

    async function poll() {
      if (settled) return;
      const tab = await safeTabGet(tabId);
      if (!tab) {
        fail(new ToolError('LOAD_FAILED', '标签页在导航过程中被关闭'));
        return;
      }
      if (tab.status === 'loading') state.sawLoading = true;
      if (accept(tab, state)) {
        finish(tab);
        return;
      }
      if (Date.now() - startedAt >= timeoutMs) {
        fail(
          new ToolError(
            'NAV_TIMEOUT',
            '导航 ' + timeoutMs + 'ms 未完成：finalUrl=' + sanitize(tab.url || '', 120) +
              ' status=' + String(tab.status || '?') + ' title=' + sanitize(tab.title || '', 60)
          )
        );
        return;
      }
      pollTimer = setTimeout(poll, TIMEOUTS.POLL);
    }

    pollTimer = setTimeout(poll, TIMEOUTS.POLL);
  });
}

/** 点击等动作之后，尽量等页面稳定（最多 maxMs，永不失败）。 */
async function settleTab(tabId, maxMs) {
  await sleep(120); // 给导航一个真正开始的机会
  const deadline = Date.now() + Math.max(0, maxMs);
  for (;;) {
    const tab = await safeTabGet(tabId);
    if (!tab) return; // 标签页被关了也不再报错
    if (tab.status === 'complete') return;
    if (Date.now() >= deadline) return;
    await sleep(120);
  }
}

// ===== 8. 9 个工具实现 =====

/** navigate：校验 http(s)、必要时新建标签页、等 complete、返回 finalUrl。 */
async function doNavigate(args) {
  const url = typeof args.url === 'string' ? args.url.trim() : '';
  if (!isAllowedUrl(url)) {
    throw new ToolError('BAD_ARG', 'url 必须是 http:// 或 https:// 开头的绝对地址（禁止 file:/about:/data:/javascript:）');
  }
  const tab = await getActiveTab();
  const prevUrl = String(tab.url || '');
  const needCreate = !prevUrl || isRestrictedForNavigate(prevUrl);
  let tabId = 0;

  if (needCreate) {
    // 当前页是内置页/空页，不能 tabs.update；规格要求新建（被内核拒绝时回 RESTRICTED_PAGE）
    let created = null;
    try {
      created = await chrome.tabs.create({ url: url });
    } catch (e) {
      throw new ToolError('RESTRICTED_PAGE', '当前标签页不可导航，且浏览器拒绝新建标签页：' + errText(e));
    }
    if (!created || typeof created.id !== 'number') {
      throw new ToolError('RESTRICTED_PAGE', '新建标签页失败（浏览器可能不允许扩展建 tab）');
    }
    tabId = created.id;
  } else {
    try {
      await chrome.tabs.update(tab.id, { url: url });
    } catch (e) {
      throw new ToolError('LOAD_FAILED', '导航失败：' + errText(e));
    }
    tabId = tab.id;
  }

  let final = null;
  if (needCreate) {
    // 新建 tab 的初始页可能是 about:blank / 空 url 且 status 已经是 complete；
    // 必须等到"url 是非空 http(s) 且 status complete"才算导航到位，否则会假成功。
    final = await waitTabFor(tabId, TIMEOUTS.NAVIGATE, function (t) {
      return String(t.status || '') === 'complete' && !!t.url && isAllowedUrl(t.url);
    });
  } else {
    // update 分支：complete 且满足以下任一即可
    //   1) 见过 loading：确认导航真的发生过；
    //   2) url 已与导航前不同：确认已经跳到新页面（缓存页快速完成的快路径）；
    //   3) 已等过 800ms：beforeunload 取消导航时不会再发 loading/complete 事件，只能以实际 tabs.get 为准。
    final = await waitTabFor(tabId, TIMEOUTS.NAVIGATE, function (t, state) {
      if (String(t.status || '') !== 'complete') return false;
      if (state.sawLoading) return true;
      if (String(t.url || '') !== prevUrl) return true;
      return Date.now() - state.startedAt > 800;
    });
  }
  if (!final) final = await safeTabGet(tabId);

  const reqUrl = capMeta(url, LIMITS.META_URL_MAX);
  const finalUrl = capMeta(final && final.url, LIMITS.META_URL_MAX);
  const title = capMeta(final && final.title, LIMITS.META_TITLE_MAX);
  return {
    ok: true,
    tabId: tabId,
    url: reqUrl.text,
    finalUrl: finalUrl.text,
    title: title.text,
    status: String((final && final.status) || 'complete'),
    truncated: reqUrl.truncated || finalUrl.truncated || title.truncated
  };
}

/** get_text：读取页面可见文本（按字节截到 100KB）。 */
async function doGetText() {
  const tab = await getActiveTab();
  const tabUrl = String(tab.url || '');
  if (isRestrictedForScript(tabUrl)) {
    throw new ToolError('RESTRICTED_PAGE', '当前标签页是浏览器内部页面，扩展无法读取：' + sanitize(tabUrl, 120));
  }
  const pageResult = await execInTab(
    tab.id,
    function () {
      // 自包含：只引用 document/location 与参数，不能引用扩展侧任何变量
      let text = '';
      try {
        const body = document.body;
        const root = document.documentElement;
        if (body) text = body.innerText || body.textContent || '';
        else if (root) text = root.innerText || root.textContent || '';
      } catch (e) {
        text = '';
      }
      return {
        text: String(text || ''),
        title: String(document.title || ''),
        url: String(location.href || '')
      };
    },
    []
  );
  const data = pageResult && typeof pageResult === 'object' ? pageResult : { text: '', title: '', url: tabUrl };
  const full = String(data.text || '');
  const cut = truncateToBytes(full, LIMITS.TEXT_MAX);
  const url = capMeta(data.url || tabUrl, LIMITS.META_URL_MAX);
  const title = capMeta(data.title || tab.title || '', LIMITS.META_TITLE_MAX);
  return {
    ok: true,
    text: cut,
    total: full.length,
    // truncated = 任一字段被截断（text 按字节、title/url 也有上限）
    truncated: cut.length < full.length || url.truncated || title.truncated,
    url: url.text,
    title: title.text
  };
}

/** get_tree：可交互元素树 + data-dshm-ref 编号（click/type 靠它定位）。 */
async function doGetTree() {
  const tab = await getActiveTab();
  const tabUrl = String(tab.url || '');
  if (isRestrictedForScript(tabUrl)) {
    throw new ToolError('RESTRICTED_PAGE', '当前标签页是浏览器内部页面，扩展无法读取：' + sanitize(tabUrl, 120));
  }
  const pageResult = await execInTab(
    tab.id,
    function () {
      // 自包含：选择器/上限都是字面量，不引用扩展侧常量
      const SELECTOR =
        'a,button,input,textarea,select,[role="button"],[role="link"],[contenteditable=""],[contenteditable="true"],[tabindex]';
      const MAX_NODES = 400;

      // 先清掉上一次的 ref，避免同一元素残留旧编号（页面没刷新时尤其重要）
      const stale = document.querySelectorAll('[data-dshm-ref]');
      for (let i = 0; i < stale.length; i += 1) stale[i].removeAttribute('data-dshm-ref');

      const matched = document.querySelectorAll(SELECTOR);
      const visible = [];
      for (let i = 0; i < matched.length; i += 1) {
        const el = matched[i];
        const rects = el.getClientRects ? el.getClientRects() : { length: 0 };
        // 规格 §3.4 的不可见判定：既没有 offsetParent 也没有任何布局盒
        if (el.offsetParent === null && rects.length === 0) continue;
        visible.push(el);
      }

      const kept = visible.slice(0, MAX_NODES);
      const lines = [];
      for (let i = 0; i < kept.length; i += 1) {
        const el = kept[i];
        const ref = 'ref_' + i;
        el.setAttribute('data-dshm-ref', ref);
        const tag = String(el.tagName || '').toLowerCase();
        const rawText =
          el.innerText ||
          el.value ||
          el.getAttribute('aria-label') ||
          el.getAttribute('title') ||
          el.getAttribute('placeholder') ||
          '';
        const text = String(rawText)
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 80)
          .replace(/"/g, "'");
        const attrs = [];
        const type = el.getAttribute('type');
        if (type) attrs.push('type=' + type);
        const name = el.getAttribute('name');
        if (name) attrs.push('name=' + name);
        const placeholder = el.getAttribute('placeholder');
        if (placeholder) attrs.push('placeholder=' + String(placeholder).replace(/\s+/g, ' ').slice(0, 40).replace(/"/g, "'"));
        const aria = el.getAttribute('aria-label');
        if (aria) attrs.push('aria-label=' + String(aria).replace(/\s+/g, ' ').slice(0, 40).replace(/"/g, "'"));
        const role = el.getAttribute('role');
        if (role) attrs.push('role=' + role);
        if (el.disabled === true) attrs.push('disabled=true');
        lines.push(ref + ' <' + tag + '> "' + text + '"' + (attrs.length ? ' ' + attrs.join(' ') : ''));
      }

      return {
        tree: lines.join('\n'),
        // total 用"可见元素数"（已入树候选的基数），不再用含不可见元素的选择器匹配数，
        // 避免 matched=1000/visible=300 时 tree 只有 300 行却报 truncated=false 的误导。
        total: visible.length,
        // 只要有元素因 400 上限没进树（不论可见与否）就算截断
        truncated: matched.length > kept.length,
        url: String(location.href || '')
      };
    },
    []
  );
  const data = pageResult && typeof pageResult === 'object' ? pageResult : { tree: '', total: 0, truncated: false, url: tabUrl };
  const full = String(data.tree || '');
  const cut = truncateToBytes(full, LIMITS.TREE_MAX);
  const url = capMeta(data.url || tabUrl, LIMITS.META_URL_MAX);
  return {
    ok: true,
    tree: cut,
    total: Number(data.total) || 0,
    truncated: !!data.truncated || cut.length < full.length || url.truncated,
    url: url.text
  };
}

/** click：先定位+可见性检查（拿到 tag/text），再单独点一次（导航销毁上下文也不误判失败）。 */
async function doClick(args) {
  const ref = typeof args.ref === 'string' ? args.ref.trim() : '';
  if (!REF_REGEX.test(ref)) {
    throw new ToolError('BAD_ARG', 'ref 必须形如 ref_<数字>（先调用 browser_tree 获取）');
  }
  const tab = await getActiveTab();
  const tabUrl = String(tab.url || '');
  if (isRestrictedForScript(tabUrl)) {
    throw new ToolError('RESTRICTED_PAGE', '当前标签页是浏览器内部页面，扩展无法操作：' + sanitize(tabUrl, 120));
  }

  // 第一步：定位 + 可见性检查，不点击
  const info = await execInTab(
    tab.id,
    function (ref) {
      const el = document.querySelector('[data-dshm-ref="' + ref + '"]');
      if (!el) return { ok: false, code: 'REF_EXPIRED' };
      if (!(el instanceof Element)) return { ok: false, code: 'NO_ELEMENT' };
      try {
        el.scrollIntoView({ block: 'center', inline: 'center' });
      } catch (e) {
        // 滚动失败不影响后续判定
      }
      const rects = el.getClientRects ? el.getClientRects() : { length: 0 };
      if (el.offsetParent === null && rects.length === 0) return { ok: false, code: 'NOT_VISIBLE', why: '元素不可见（无布局盒）' };
      if (el.disabled === true) return { ok: false, code: 'NOT_VISIBLE', why: '元素被禁用' };
      const rect = el.getBoundingClientRect();
      if (!rect || rect.width <= 0 || rect.height <= 0) return { ok: false, code: 'NOT_VISIBLE', why: '元素尺寸为 0' };
      const style = window.getComputedStyle(el);
      if (style && (style.visibility === 'hidden' || style.display === 'none' || style.opacity === '0')) {
        return { ok: false, code: 'NOT_VISIBLE', why: '元素被样式隐藏' };
      }
      const cx = Math.min(Math.max(rect.left + rect.width / 2, 0), Math.max(window.innerWidth - 1, 0));
      const cy = Math.min(Math.max(rect.top + rect.height / 2, 0), Math.max(window.innerHeight - 1, 0));
      const hit = document.elementFromPoint(cx, cy);
      if (hit && hit !== el && !el.contains(hit) && !hit.contains(el)) {
        return { ok: false, code: 'NOT_VISIBLE', why: '元素被其它节点遮挡' };
      }
      const rawText =
        el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('title') || '';
      return {
        ok: true,
        tag: String(el.tagName || '').toLowerCase(),
        text: String(rawText).replace(/\s+/g, ' ').trim().slice(0, 120)
      };
    },
    [ref]
  );

  if (!info || info.ok !== true) {
    const code = info && info.code ? info.code : 'NO_ELEMENT';
    const why = info && info.why ? '：' + info.why : '';
    if (code === 'REF_EXPIRED') {
      throw new ToolError('REF_EXPIRED', 'ref 已失效（页面可能已刷新/变化），请重新调用 browser_tree 获取新 ref');
    }
    if (code === 'NOT_VISIBLE') throw new ToolError('NOT_VISIBLE', '元素不可点击' + why);
    throw new ToolError('NO_ELEMENT', '找不到 ref 对应的元素，请重新调用 browser_tree');
  }

  // 第二步：真正点击。点击可能触发页面跳转并销毁注入上下文，这类报错按"已点到"处理
  try {
    const clicked = await execInTab(
      tab.id,
      function (ref) {
        const el = document.querySelector('[data-dshm-ref="' + ref + '"]');
        if (!el) return { ok: false };
        el.click();
        return { ok: true };
      },
      [ref]
    );
    if (clicked && clicked.ok === false) {
      // 定位与点击之间元素消失（页面局部刷新）：按 ref 失效处理
      throw new ToolError('REF_EXPIRED', '点击前元素已消失（页面可能已变化），请重新调用 browser_tree');
    }
  } catch (e) {
    if (e instanceof ToolError) throw e;
    const raw = String((e && e.message) || e || '');
    // 上下文销毁/页面开始跳转 = 点击已经生效，不算失败
    if (!/context|destroyed|frame|closed|navigat|removed|cannot access|message port/i.test(raw)) {
      throw e;
    }
  }

  await settleTab(tab.id, TIMEOUTS.CLICK_SETTLE);
  return { ok: true, ref: ref, tag: String(info.tag || ''), text: String(info.text || '') };
}

/** type：给 input/textarea/contenteditable 写入文本并派发 input/change/keydown/keyup。 */
async function doType(args) {
  const ref = typeof args.ref === 'string' ? args.ref.trim() : '';
  if (!REF_REGEX.test(ref)) {
    throw new ToolError('BAD_ARG', 'ref 必须形如 ref_<数字>（先调用 browser_tree 获取）');
  }
  // text 契约是 string；宿主已经做过 String(args.text ?? '')，这里再兜一层，缺省按空串处理
  const text =
    typeof args.text === 'string' ? args.text : args.text === undefined || args.text === null ? '' : String(args.text);
  const tab = await getActiveTab();
  const tabUrl = String(tab.url || '');
  if (isRestrictedForScript(tabUrl)) {
    throw new ToolError('RESTRICTED_PAGE', '当前标签页是浏览器内部页面，扩展无法操作：' + sanitize(tabUrl, 120));
  }

  const pageResult = await execInTab(
    tab.id,
    function (ref, text) {
      const el = document.querySelector('[data-dshm-ref="' + ref + '"]');
      if (!el) return { ok: false, code: 'REF_EXPIRED' };
      const rects = el.getClientRects ? el.getClientRects() : { length: 0 };
      if (el.offsetParent === null && rects.length === 0) {
        return { ok: false, code: 'TYPE_UNSUPPORTED', why: '元素不可见，无法输入' };
      }
      if (el.disabled === true || el.readOnly === true) {
        return { ok: false, code: 'TYPE_UNSUPPORTED', why: '元素被禁用或只读' };
      }
      function tapKeys(target) {
        try {
          target.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true }));
          target.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true }));
        } catch (e) {
          // 键盘事件派发失败不影响写入结果
        }
      }
      function fireInput(target) {
        target.dispatchEvent(new Event('input', { bubbles: true }));
        target.dispatchEvent(new Event('change', { bubbles: true }));
      }
      try {
        el.focus();
      } catch (e) {
        // focus 失败继续尝试写值
      }
      const tag = String(el.tagName || '').toLowerCase();

      if (el instanceof HTMLInputElement) {
        // 只对文本类 input 设值。checkbox/radio 设 value 会"假成功"（value 变了但 checked 未变），
        // file 会抛 InvalidStateError，submit/button 等设值无意义 ⇒ 一律 TYPE_UNSUPPORTED。
        const inputType = String(el.type || 'text').toLowerCase();
        const TEXT_INPUT_TYPES = {
          text: true,
          search: true,
          tel: true,
          url: true,
          email: true,
          password: true,
          number: true
        };
        if (TEXT_INPUT_TYPES[inputType] !== true) {
          return {
            ok: false,
            code: 'TYPE_UNSUPPORTED',
            why: 'input type=' + inputType + ' 不是文本输入类型（checkbox/radio/file/submit 等不支持设值）'
          };
        }
        // 用原型上的原生 setter，React 等受控组件才能识别到值变化
        const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
        if (descriptor && typeof descriptor.set === 'function') descriptor.set.call(el, text);
        else el.value = text;
        // N-02：部分类型（尤其 number）浏览器会清洗写入值（如非数字被清空），
        // 读回不一致时必须报 TYPE_UNSUPPORTED，不能静默 ok:true；message 只写长度、不回显输入原文。
        const actualValue = String(el.value === undefined || el.value === null ? '' : el.value);
        if (actualValue !== String(text)) {
          return {
            ok: false,
            code: 'TYPE_UNSUPPORTED',
            why:
              '浏览器清洗了写入值（type=' + inputType + ' 只接受符合格式的内容；期望长度 ' +
              String(text).length + '，实际长度 ' + actualValue.length + '）'
          };
        }
        fireInput(el);
        tapKeys(el);
        return { ok: true, tag: tag };
      }
      if (el instanceof HTMLTextAreaElement) {
        const descriptor = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
        if (descriptor && typeof descriptor.set === 'function') descriptor.set.call(el, text);
        else el.value = text;
        fireInput(el);
        tapKeys(el);
        return { ok: true, tag: tag };
      }
      if (el.isContentEditable) {
        let inserted = false;
        try {
          inserted = document.execCommand('insertText', false, text);
        } catch (e) {
          inserted = false;
        }
        if (!inserted) {
          try {
            el.innerText = text; // 注意：只写文本，绝不赋值 innerHTML
          } catch (e) {
            return { ok: false, code: 'TYPE_UNSUPPORTED', why: '写入内容失败' };
          }
          try {
            el.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }));
          } catch (e) {
            el.dispatchEvent(new Event('input', { bubbles: true }));
          }
        }
        try {
          el.dispatchEvent(new Event('change', { bubbles: true }));
        } catch (e) {
          // 忽略
        }
        tapKeys(el);
        return { ok: true, tag: tag };
      }
      return { ok: false, code: 'TYPE_UNSUPPORTED', why: '该元素不支持输入（不是 input/textarea/contenteditable）' };
    },
    [ref, text]
  );

  if (!pageResult || pageResult.ok !== true) {
    const code = pageResult && pageResult.code ? pageResult.code : 'TYPE_UNSUPPORTED';
    const why = pageResult && pageResult.why ? '：' + pageResult.why : '';
    if (code === 'REF_EXPIRED') {
      throw new ToolError('REF_EXPIRED', 'ref 已失效（页面可能已刷新/变化），请重新调用 browser_tree 获取新 ref');
    }
    if (code === 'TYPE_UNSUPPORTED') throw new ToolError('TYPE_UNSUPPORTED', '无法输入' + why);
    throw new ToolError('NO_ELEMENT', '找不到 ref 对应的元素，请重新调用 browser_tree');
  }

  return { ok: true, ref: ref, tag: String(pageResult.tag || ''), length: text.length };
}

/** tabs：列出标签页（active 优先，最多 50 条）。不依赖"当前活动页"，故不用 getActiveTab。 */
async function doTabs() {
  const all = await chrome.tabs.query({});
  let metaTruncated = false;
  const mapped = (Array.isArray(all) ? all : []).map(function (tab) {
    // 单个 tab 的 title/url 也必须有上限，否则病态 data: URL / 超长标题会把整条结果顶成 TOO_LARGE
    const title = capMeta(tab.title, LIMITS.TAB_TITLE_MAX);
    const url = capMeta(tab.url, LIMITS.TAB_URL_MAX);
    if (title.truncated || url.truncated) metaTruncated = true;
    return {
      id: Number(tab.id),
      title: title.text,
      url: url.text,
      active: !!tab.active,
      windowId: Number(tab.windowId)
    };
  });
  mapped.sort(function (a, b) {
    if (a.active === b.active) return 0;
    return a.active ? -1 : 1;
  });
  return {
    ok: true,
    tabs: mapped.slice(0, LIMITS.TABS_MAX),
    total: mapped.length,
    truncated: mapped.length > LIMITS.TABS_MAX || metaTruncated
  };
}

/** select_tab：激活指定标签页并尽量聚焦其窗口。 */
async function doSelectTab(args) {
  const tabId = Number(args.tabId);
  if (!Number.isInteger(tabId) || tabId <= 0) {
    throw new ToolError('BAD_ARG', 'tabId 必须是正整数（先用 browser_tabs 获取）');
  }
  let tab = null;
  try {
    tab = await chrome.tabs.update(tabId, { active: true });
  } catch (e) {
    throw new ToolError('NO_ELEMENT', '切换标签页失败（tabId 可能已失效）：' + errText(e));
  }
  if (!tab) throw new ToolError('NO_ELEMENT', '找不到目标标签页');
  if (typeof tab.windowId === 'number') {
    try {
      await chrome.windows.update(tab.windowId, { focused: true });
    } catch (e) {
      // 某些内核不允许扩展聚焦窗口；标签页已激活，按成功处理，避免误报
    }
  }
  return { ok: true, active: true, tabId: tabId };
}

/** network：读取页面 resource timing（最多 200 条）。 */
async function doNetwork() {
  const tab = await getActiveTab();
  const tabUrl = String(tab.url || '');
  if (isRestrictedForScript(tabUrl)) {
    throw new ToolError('RESTRICTED_PAGE', '当前标签页是浏览器内部页面，扩展无法读取：' + sanitize(tabUrl, 120));
  }
  const pageResult = await execInTab(
    tab.id,
    function (maxEntries) {
      try {
        const entries = performance.getEntriesByType('resource') || [];
        const limit = Math.min(entries.length, maxEntries);
        const list = [];
        for (let i = 0; i < limit; i += 1) {
          const entry = entries[i];
          list.push({
            name: String(entry.name || '').slice(0, 300),
            initiatorType: String(entry.initiatorType || ''),
            duration: Math.round(Number(entry.duration) || 0),
            transferSize: Math.round(Number(entry.transferSize) || 0)
          });
        }
        return { entries: list, total: entries.length };
      } catch (e) {
        return { entries: [], total: 0 };
      }
    },
    [LIMITS.NET_MAX]
  );
  const data = pageResult && typeof pageResult === 'object' ? pageResult : { entries: [], total: 0 };
  const entries = Array.isArray(data.entries) ? data.entries.slice(0, LIMITS.NET_MAX) : [];
  return { ok: true, entries: entries, total: Number(data.total) || 0 };
}

// ===== 9. 工具分发 =====

/**
 * 工具分发入口（宿主 tool 名 -> handler）。
 * 说明：tabs/select_tab 按自身参数工作、close 直接拒绝，都不需要"当前活动页"，
 * 因此没有套 getActiveTab（规格 §3.2 里这三个也没有 NO_ACTIVE_TAB 失败码）。
 * 写操作（navigate/click/type/select_tab）走全局串行队列；读操作走队列外并行。
 */
async function runTool(tool, args) {
  const a = args && typeof args === 'object' ? args : {};
  switch (tool) {
    case 'navigate':
      return runSerializedWrite(function () { return doNavigate(a); }, TIMEOUTS.NAVIGATE_TOTAL, 'navigate');
    case 'get_text':
      return withTimeout(function () { return doGetText(); }, TIMEOUTS.DEFAULT, 'TIMEOUT', 'get_text');
    case 'get_tree':
      return withTimeout(function () { return doGetTree(); }, TIMEOUTS.DEFAULT, 'TIMEOUT', 'get_tree');
    case 'click':
      return runSerializedWrite(function () { return doClick(a); }, TIMEOUTS.DEFAULT, 'click');
    case 'type':
      return runSerializedWrite(function () { return doType(a); }, TIMEOUTS.DEFAULT, 'type');
    case 'tabs':
      return withTimeout(function () { return doTabs(); }, TIMEOUTS.DEFAULT, 'TIMEOUT', 'tabs');
    case 'select_tab':
      return runSerializedWrite(function () { return doSelectTab(a); }, TIMEOUTS.DEFAULT, 'select_tab');
    case 'network':
      return withTimeout(function () { return doNetwork(); }, TIMEOUTS.DEFAULT, 'TIMEOUT', 'network');
    case 'close':
      // 规格 §3.2：必须失败。宿主 autoClose 只传 reason，没有 tabId/session 信息，
      // 任何"关活动页/关窗口"的实现都可能误关用户自己的页面（红队 R24）=> 一律不关。
      throw new ToolError(
        'NOT_SUPPORTED',
        '本扩展不实现 close：宿主 autoClose 只传 reason，无法安全区分 DSHM 拉起的页面与用户页面，为避免误关用户标签页，统一不关闭任何页面'
      );
    default:
      throw new ToolError('UNKNOWN_TOOL', '未知工具：' + (sanitize(tool, 40) || '(空)'));
  }
}

// ===== 10. 自测 hooks（供 selftest.js 使用的纯逻辑入口）=====

function buildSelfTestHooks() {
  return {
    limits: {
      TEXT_MAX: LIMITS.TEXT_MAX,
      TREE_MAX: LIMITS.TREE_MAX,
      MSG_MAX: LIMITS.MSG_MAX,
      TABS_MAX: LIMITS.TABS_MAX,
      NET_MAX: LIMITS.NET_MAX
    },
    errorCodes: ERROR_CODES.slice(),
    tools: TOOLS.slice(),
    ToolError: ToolError,
    truncate: function (value, max) {
      return truncate(value, max);
    },
    // 自测需要验证"字节截断"这条线上真实路径（get_text/get_tree 用的是它）
    truncateToBytes: function (value, maxBytes) {
      return truncateToBytes(value, maxBytes);
    },
    byteLength: function (value) {
      return byteLength(value);
    },
    serialize: function (message) {
      return serialize(message);
    },
    isAllowedUrl: isAllowedUrl,
    refRegex: REF_REGEX,
    runTool: function (tool, args) {
      return runTool(tool, args || {});
    },
    // 以下两项供自测消费（handlers 只用于断言"9 个分发键齐全"，close 是拒绝实现）
    handlers: {
      navigate: doNavigate,
      get_text: doGetText,
      get_tree: doGetTree,
      click: doClick,
      type: doType,
      tabs: doTabs,
      select_tab: doSelectTab,
      network: doNetwork,
      close: function () {
        throw new ToolError('NOT_SUPPORTED', '本扩展不实现 close（不关闭用户页面）');
      }
    },
    errorPayload: toWireError
  };
}

// ===== 11. chrome 事件注册与启动 =====

/** popup 查询用的状态快照（不含 token）。 */
function buildStateReply() {
  return {
    ok: true,
    state: socketState,
    version: VERSION,
    wsTarget: wsTargetLabel(),
    reconnectAttempt: reconnectAttempt,
    configError: configError,
    lastToolError: lastToolError
  };
}

/** alarms 兜底：service worker 被回收后，靠 1 分钟一次的 alarm 把连接拉回来。 */
function ensureAlarm() {
  try {
    const created = chrome.alarms.create(ALARM_NAME, { periodInMinutes: 1 });
    if (created && typeof created.catch === 'function') {
      created.catch(function () {
        // alarms 不可用时退化为仅靠 onInstalled/onStartup/消息唤醒
      });
    }
  } catch (e) {
    // 同步异常同样忽略
  }
}

chrome.alarms.onAlarm.addListener(function (alarm) {
  if (!alarm || alarm.name !== ALARM_NAME) return;
  // N-05：配置错误（bad-config）不靠 alarm 空转重试，等用户改配置后保存/手动重连
  if (socketState === 'bad-config') return;
  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) return;
  connect().catch(function () {
    // connect 内部已兜底
  });
});

chrome.runtime.onInstalled.addListener(function () {
  ensureAlarm();
  connect().catch(function () {
    // connect 内部已兜底
  });
});

chrome.runtime.onStartup.addListener(function () {
  ensureAlarm();
  connect().catch(function () {
    // connect 内部已兜底
  });
});

// popup / options 侧消息：state / defaults / reconnect / selftest
chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
  if (!msg || typeof msg !== 'object') return false;
  if (msg.type === 'state') {
    sendResponse(buildStateReply());
    return false;
  }
  if (msg.type === 'defaults') {
    // options 页初始化输入框时用（token 只作为默认值下发，不在代码里重复硬编码）
    sendResponse({ ok: true, wsUrl: DEFAULT_WS, token: DEFAULT_TOKEN });
    return false;
  }
  if (msg.type === 'reconnect') {
    forceReconnect();
    sendResponse({ ok: true, state: socketState });
    return false;
  }
  if (msg.type === 'selftest') {
    // 异步回复：先占住消息通道，再跑 selftest.js 提供的纯逻辑用例
    Promise.resolve()
      .then(function () {
        // 优先跑 runAsync（若 selftest.js 提供）；否则退回规格里的 run
        const runFn = typeof selftestModule.runAsync === 'function' ? selftestModule.runAsync : runSelfTest;
        return runFn(buildSelfTestHooks());
      })
      .then(
        function (result) {
          sendResponse({ ok: true, result: result });
        },
        function (err) {
          sendResponse({ ok: false, error: errText(err) });
        }
      );
    return true;
  }
  return false;
});

// 启动：确保 alarm 存在，并立刻尝试连一次
ensureAlarm();
connect().catch(function () {
  // connect 内部已兜底
});
