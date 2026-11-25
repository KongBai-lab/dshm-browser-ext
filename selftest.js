// DSHM Browser Extension v0.4.0 — 内置纯逻辑自测
//
// 调用方：background.js（`import { run as runSelfTest } from './selftest.js'`，
// 收到 `{type:'selftest'}` 时调用并把结果回给 popup）。
//
// 约定：
//   - `run(hooks)`       异步（async），**返回 Promise**，resolve 为
//                        `{ ok, cases:[{name, ok, detail, skipped?}], summary, version }`；
//                        background.js 侧已 await / Promise 链处理（`runSelfTest(hooks)` 可直接 await）。
//   - `runAsync(hooks)`  与 `run` 同义（兼容保留）；
//   - hooks 全部是**可选**的；某个 hook 缺失时相应用例标记 `skipped:true` 且 `ok:true`，绝不抛错。
//   - 本文件不访问 chrome / DOM / 网络，只做纯逻辑与 hooks 断言，可单独在 Node 里 import 调试。
//   - 只调用"纯逻辑/纯分发"入口：不调用 navigate/get_text 等会依赖 chrome.tabs/scripting 的页面工具；
//     异步用例只覆盖 runTool 的 UNKNOWN_TOOL 与 close(NOT_SUPPORTED) 两条无副作用的拒绝路径。
//
// background.js 建议传入的 hooks（缺省时会自动跳过相应用例）：
//   {
//     limits:    { TEXT_MAX, TREE_MAX, MSG_MAX, TABS_MAX, NET_MAX },
//     errorCodes: string[],              // 14 个错误码
//     tools:      string[],              // 9 个 tool 名
//     ToolError:  class (code, message),
//     truncate:   (str, max) => string,          // 按字符截断（popup/错误文案等）
//     truncateToBytes: (str, maxBytes) => string, // 按 UTF-8 字节截断（生产 get_text/get_tree 用）
//     byteLength: (str) => number,               // UTF-8 字节长度
//     serialize:  (msg) => string,       // 发送前的 JSON.stringify 封装
//     isAllowedUrl: (url) => boolean,    // 仅 http/https
//     refRegex:   RegExp,                // ^ref_\d+$
//     runTool:    (tool, args) => Promise,   // run/runAsync 的异步分发用例用到
//     handlers:   object,                // tool 名 -> handler（有则做分发键断言）
//     errorPayload: (err) => {code, message}  // 有则做错误码映射断言
//   }

const EXPECTED_TOOLS = ['navigate', 'get_text', 'get_tree', 'click', 'type', 'tabs', 'select_tab', 'network', 'close'];

const EXPECTED_ERROR_CODES = [
  'BAD_ARG', 'NO_ACTIVE_TAB', 'RESTRICTED_PAGE', 'NO_ELEMENT', 'REF_EXPIRED', 'NOT_VISIBLE',
  'NAV_TIMEOUT', 'LOAD_FAILED', 'TYPE_UNSUPPORTED', 'TIMEOUT', 'NOT_SUPPORTED', 'TOO_LARGE',
  'UNKNOWN_TOOL', 'INTERNAL'
];

const EXPECTED_LIMITS = {
  TEXT_MAX: 100 * 1024,
  TREE_MAX: 200 * 1024,
  MSG_MAX: 256 * 1024,
  TABS_MAX: 50,
  NET_MAX: 200
};

const ALIASES = {
  limits: ['limits', 'LIMITS', 'LIMIT', 'constants', 'CONSTANTS'],
  errorCodes: ['errorCodes', 'ERROR_CODES', 'errorCodeList', 'ERROR_CODE_LIST'],
  tools: ['tools', 'TOOLS', 'TOOL_NAMES', 'toolNames', 'TOOL_LIST'],
  ToolError: ['ToolError', 'toolError', 'ToolErrorClass', 'toolErrorClass'],
  truncate: ['truncate', 'truncateText', 'clip', 'sliceText'],
  truncateToBytes: ['truncateToBytes', 'truncateBytes', 'truncateUtf8', 'truncateToByteLength', 'clipToBytes'],
  byteLength: ['byteLength', 'utf8Length', 'utf8Len', 'byteLen', 'getByteLength'],
  serialize: ['serialize', 'serializeMessage', 'stringify', 'stringifyMessage'],
  isAllowedUrl: ['isAllowedUrl', 'isHttpUrl', 'validateUrl', 'checkUrl', 'allowedUrl'],
  refRegex: ['refRegex', 'REF_RE', 'REF_REGEX', 'refPattern'],
  runTool: ['runTool', 'dispatchTool', 'dispatch', 'invokeTool', 'handleTool'],
  handlers: ['handlers', 'toolHandlers', 'HANDLERS', 'dispatchTable'],
  errorPayload: ['errorPayload', 'toErrorPayload', 'mapError', 'errorToPayload', 'toWireError']
};

// ── 工具函数 ──────────────────────────────────────────────
function isObject(v) {
  return v !== null && typeof v === 'object';
}

function firstOf(raw, names) {
  if (!isObject(raw)) return undefined;
  for (let i = 0; i < names.length; i += 1) {
    const name = names[i];
    if (raw[name] !== undefined && raw[name] !== null) return raw[name];
  }
  return undefined;
}

function listOf(v) {
  if (Array.isArray(v)) return v.map(function (x) { return String(x); });
  if (isObject(v)) {
    if (typeof v.keys === 'function') {
      try { return Array.from(v.keys()).map(function (x) { return String(x); }); } catch (e) { return null; }
    }
    return Object.keys(v);
  }
  return null;
}

function uniq(list) {
  const out = [];
  for (let i = 0; i < list.length; i += 1) if (out.indexOf(list[i]) < 0) out.push(list[i]);
  return out;
}

function sameSet(a, b) {
  const x = uniq(a).slice().sort();
  const y = uniq(b).slice().sort();
  if (x.length !== y.length) return false;
  for (let i = 0; i < x.length; i += 1) if (x[i] !== y[i]) return false;
  return true;
}

function diffSets(actual, expected) {
  const a = uniq(actual);
  const e = uniq(expected);
  return {
    missing: e.filter(function (x) { return a.indexOf(x) < 0; }),
    extra: a.filter(function (x) { return e.indexOf(x) < 0; })
  };
}

function utf8Len(str) {
  const s = String(str);
  if (typeof TextEncoder === 'function') {
    try { return new TextEncoder().encode(s).length; } catch (e) { /* 退化到字符数 */ }
  }
  return s.length;
}

function errText(e) {
  if (e === null || e === undefined) return 'unknown error';
  if (typeof e === 'string') return e;
  const code = e && e.code ? '[' + e.code + '] ' : '';
  const msg = e && e.message ? e.message : String(e);
  return (code + msg).slice(0, 300);
}

function skip(reason) {
  const e = new Error(reason);
  e.__selftestSkip = true;
  throw e;
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

function resolveLimits(raw) {
  let v = firstOf(raw, ALIASES.limits);
  if (!isObject(v)) v = null;
  const out = {};
  const names = Object.keys(EXPECTED_LIMITS);
  for (let i = 0; i < names.length; i += 1) {
    const key = names[i];
    let candidate = v && v[key] !== undefined ? v[key] : undefined;
    if (candidate === undefined && isObject(raw)) candidate = raw[key];
    if (candidate !== undefined && candidate !== null) out[key] = Number(candidate);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function resolveHooks(raw) {
  const h = isObject(raw) ? raw : {};
  return {
    raw: h,
    limits: resolveLimits(h),
    errorCodes: listOf(firstOf(h, ALIASES.errorCodes)),
    tools: listOf(firstOf(h, ALIASES.tools)),
    ToolError: firstOf(h, ALIASES.ToolError),
    truncate: firstOf(h, ALIASES.truncate),
    truncateToBytes: firstOf(h, ALIASES.truncateToBytes),
    byteLength: firstOf(h, ALIASES.byteLength),
    serialize: firstOf(h, ALIASES.serialize),
    isAllowedUrl: firstOf(h, ALIASES.isAllowedUrl),
    refRegex: firstOf(h, ALIASES.refRegex),
    runTool: firstOf(h, ALIASES.runTool),
    handlers: firstOf(h, ALIASES.handlers),
    errorPayload: firstOf(h, ALIASES.errorPayload)
  };
}

function hookInventory(h) {
  const names = ['limits', 'errorCodes', 'tools', 'ToolError', 'truncate', 'truncateToBytes',
    'byteLength', 'serialize', 'isAllowedUrl', 'refRegex', 'runTool', 'handlers', 'errorPayload'];
  const found = [];
  const missing = [];
  for (let i = 0; i < names.length; i += 1) {
    const key = names[i];
    if (h[key] !== undefined && h[key] !== null) found.push(key);
    else missing.push(key);
  }
  return { found: found, missing: missing };
}

// 把 isAllowedUrl 的不同实现风格统一成布尔语义：
// 返回 true/false 直接用；抛错视为"拒绝"；返回 Promise 时同步版本无法等待，抛错说明。
function urlAllowed(fn, url) {
  let ret;
  try {
    ret = fn(url);
  } catch (e) {
    return false;
  }
  if (ret && typeof ret.then === 'function') {
    throw new Error('isAllowedUrl 返回 Promise，无法在同步用例中断言（请用同步布尔实现，或改由假宿主覆盖）');
  }
  return ret === true;
}

function normalizeTruncateResult(v) {
  if (typeof v === 'string') return v;
  if (isObject(v) && typeof v.text === 'string') return v.text;
  if (isObject(v) && typeof v.value === 'string') return v.value;
  throw new Error('truncate 返回值不是 string（实际 ' + typeof v + '）');
}

// ── 用例实现（同步） ──────────────────────────────────────
function collectSyncCases(h, add) {
  // 1. 规格基线：本文件内嵌的期望值自洽（永远执行，用于防止测试数据本身写错）
  add('spec.baseline', function () {
    assert(EXPECTED_TOOLS.length === 9, 'EXPECTED_TOOLS 应为 9 个，实际 ' + EXPECTED_TOOLS.length);
    assert(uniq(EXPECTED_TOOLS).length === 9, 'EXPECTED_TOOLS 有重复项');
    assert(EXPECTED_ERROR_CODES.length === 14, 'EXPECTED_ERROR_CODES 应为 14 个，实际 ' + EXPECTED_ERROR_CODES.length);
    assert(uniq(EXPECTED_ERROR_CODES).length === 14, 'EXPECTED_ERROR_CODES 有重复项');
    assert(EXPECTED_LIMITS.MSG_MAX === 262144, 'MSG_MAX 期望 262144');
    return '9 tools / 14 error codes / 5 limits 基线自洽';
  });

  // 2. hooks 清单（永远执行，跳过不影响 ok；给 popup 显示"主实现传了哪些钩子"）
  add('hooks.inventory', function () {
    const inv = hookInventory(h);
    if (inv.found.length === 0) {
      return 'skipped: 未收到任何 hooks（检查 background.js 是否把 hooks 传给 runSelfTest）';
    }
    return 'found=' + inv.found.join(',') + (inv.missing.length ? '; missing=' + inv.missing.join(',') : '');
  });

  // 3. 大小常量（100KB/200KB/256KB/50/200）
  add('limits.values', function () {
    if (!isObject(h.limits) || Object.keys(h.limits).length === 0) skip('hooks.limits 缺失');
    const keys = Object.keys(EXPECTED_LIMITS);
    const bad = [];
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      if (h.limits[key] === undefined) { bad.push(key + ' 缺失'); continue; }
      if (h.limits[key] !== EXPECTED_LIMITS[key]) bad.push(key + '=' + h.limits[key] + '（期望 ' + EXPECTED_LIMITS[key] + '）');
    }
    assert(bad.length === 0, bad.join('; '));
    return 'TEXT_MAX=102400 TREE_MAX=204800 MSG_MAX=262144 TABS_MAX=50 NET_MAX=200';
  });

  // 4. truncate 基础行为
  add('truncate.behavior', function () {
    if (typeof h.truncate !== 'function') skip('hooks.truncate 缺失');
    const fn = h.truncate;
    assert(normalizeTruncateResult(fn('abcdef', 3)) === 'abc', "truncate('abcdef',3) 应为 'abc'");
    assert(normalizeTruncateResult(fn('ab', 5)) === 'ab', "truncate('ab',5) 应原样返回 'ab'");
    assert(normalizeTruncateResult(fn('', 10)) === '', "truncate('',10) 应为空串");
    const long = 'x'.repeat(1000);
    assert(normalizeTruncateResult(fn(long, 100)).length === 100, "truncate(1000 字符,100) 长度应为 100");
    const uni = normalizeTruncateResult(fn('你好世界', 2));
    assert(uni.length <= 2, 'truncate 对中文最长应为 2（实际 ' + uni.length + '）');
    return "截断至指定长度且不超长";
  });

  // 5. truncate 与 100KB/200KB 上限配合
  add('truncate.limits', function () {
    if (typeof h.truncate !== 'function') skip('hooks.truncate 缺失');
    if (!isObject(h.limits) || !h.limits.TEXT_MAX || !h.limits.TREE_MAX) skip('hooks.limits 缺失');
    const text = normalizeTruncateResult(h.truncate('a'.repeat(h.limits.TEXT_MAX + 4096), h.limits.TEXT_MAX));
    assert(text.length <= h.limits.TEXT_MAX, 'text 截断后超过 TEXT_MAX（' + text.length + '）');
    const tree = normalizeTruncateResult(h.truncate('b'.repeat(h.limits.TREE_MAX + 4096), h.limits.TREE_MAX));
    assert(tree.length <= h.limits.TREE_MAX, 'tree 截断后超过 TREE_MAX（' + tree.length + '）');
    return 'text≤' + h.limits.TEXT_MAX + ' tree≤' + h.limits.TREE_MAX + ' 生效';
  });

  // 5b. UTF-8 字节长度（生产 get_text/get_tree 的截断依据）
  add('byteLength.values', function () {
    if (typeof h.byteLength !== 'function') skip('hooks.byteLength 缺失（待主实现暴露该能力）');
    const samples = [['', 0], ['abc', 3], ['中', 3], ['😀', 4], ['a中😀', 8]];
    for (let i = 0; i < samples.length; i += 1) {
      const got = h.byteLength(samples[i][0]);
      assert(got === samples[i][1],
        'byteLength(' + JSON.stringify(samples[i][0]) + ') 应为 ' + samples[i][1] + '，实际 ' + String(got));
    }
    return '5 个 UTF-8 字节长度样例正确（ASCII/中文/emoji 混合）';
  });

  // 5c. 字节截断：ASCII 100KB 上限（生产 TEXT_MAX 路径）
  add('truncate.bytes.ascii', function () {
    if (typeof h.truncateToBytes !== 'function') skip('hooks.truncateToBytes 缺失（待主实现暴露该能力）');
    if (!isObject(h.limits) || !h.limits.TEXT_MAX) skip('hooks.limits 缺失');
    const max = h.limits.TEXT_MAX;
    const src = 'a'.repeat(max + 4096);
    const out = normalizeTruncateResult(h.truncateToBytes(src, max));
    const n = (typeof h.byteLength === 'function') ? h.byteLength(out) : utf8Len(out);
    assert(typeof n === 'number' && n <= max, 'ASCII 字节截断后 ' + n + 'B > TEXT_MAX ' + max + 'B');
    assert(out.length === max, 'ASCII 100KB 应恰好截到 ' + max + ' 字符（实际 ' + out.length + '）');
    return 'ASCII ' + (max + 4096) + 'B 输入 -> ' + n + 'B（=TEXT_MAX），按字节而非字符上限';
  });

  // 5d. 字节截断：中文字符串（字符数 ≠ 字节数，字符截断会造成覆盖假象）
  add('truncate.bytes.chinese', function () {
    if (typeof h.truncateToBytes !== 'function') skip('hooks.truncateToBytes 缺失（待主实现暴露该能力）');
    if (!isObject(h.limits) || !h.limits.TEXT_MAX) skip('hooks.limits 缺失');
    const max = h.limits.TEXT_MAX;
    const src = '中'.repeat(Math.ceil(max / 3) + 1000); // 每字 3 字节，明显超预算
    const out = normalizeTruncateResult(h.truncateToBytes(src, max));
    const n = (typeof h.byteLength === 'function') ? h.byteLength(out) : utf8Len(out);
    assert(typeof n === 'number' && n <= max, '中文字节截断后 ' + n + 'B > TEXT_MAX ' + max + 'B');
    assert(n + 3 > max, '中文截断过度：结果 ' + n + 'B，再加一个 3B 字符仍 ≤ ' + max + 'B');
    assert(out.length <= Math.floor(max / 3), '中文字符数超出字节预算允许值（' + out.length + '）');
    return '中文 ' + (src.length * 3) + 'B 输入 -> ' + n + 'B（≤TEXT_MAX 且边界正确，未按字符数截断）';
  });

  // 5e. 字节截断：emoji（4 字节字符，不能切坏代理对）
  add('truncate.bytes.emoji', function () {
    if (typeof h.truncateToBytes !== 'function') skip('hooks.truncateToBytes 缺失（待主实现暴露该能力）');
    const out = normalizeTruncateResult(h.truncateToBytes('😀'.repeat(1000), 6)); // 6B 预算只够 1 个 emoji
    const n = (typeof h.byteLength === 'function') ? h.byteLength(out) : utf8Len(out);
    assert(typeof n === 'number' && n <= 6, 'emoji 字节截断后 ' + n + 'B > 6B');
    assert(out.length % 2 === 0, '截断切开了代理对（length=' + out.length + '，应为偶数）');
    const last = out.length > 0 ? out.charCodeAt(out.length - 1) : 0;
    assert(!(last >= 0xd800 && last <= 0xdbff), '结尾是半个高位代理（emoji 被切坏）');
    return 'emoji 6B 预算 -> ' + n + 'B / ' + out.length + ' 个 UTF-16 单元（未切代理对）';
  });

  // 6. 错误码全集与规格 §4 一致
  add('errorCodes.complete', function () {
    if (!Array.isArray(h.errorCodes)) skip('hooks.errorCodes 缺失');
    const d = diffSets(h.errorCodes, EXPECTED_ERROR_CODES);
    assert(d.missing.length === 0 && d.extra.length === 0,
      'missing=[' + d.missing.join(',') + '] extra=[' + d.extra.join(',') + ']');
    return '14 个错误码与规格 §4 完全一致';
  });

  // 7. ToolError 形状
  add('ToolError.shape', function () {
    if (typeof h.ToolError !== 'function') skip('hooks.ToolError 缺失');
    const e = new h.ToolError('BAD_ARG', 'selftest message');
    assert(e instanceof Error || e instanceof h.ToolError, 'ToolError 实例不是 Error');
    assert(e.code === 'BAD_ARG', 'code 应为 BAD_ARG，实际 ' + String(e.code));
    assert(e.message === 'selftest message', 'message 未保留');
    return 'new ToolError(code, message) 保留 code/message';
  });

  // 8. ref 正则 ^ref_\d+$
  add('ref.regex', function () {
    if (!h.refRegex || typeof h.refRegex.test !== 'function') skip('hooks.refRegex 缺失');
    const re = h.refRegex;
    const valid = ['ref_0', 'ref_1', 'ref_42', 'ref_123456'];
    const invalid = ['ref_', 'ref_1x', 'x_ref_1', 'ref_-1', 'ref_1 ', '', 'REF_1', 'ref_1.5'];
    for (let i = 0; i < valid.length; i += 1) assert(re.test(valid[i]) === true, '应匹配 ' + valid[i]);
    for (let i = 0; i < invalid.length; i += 1) assert(re.test(invalid[i]) === false, '不应匹配 "' + invalid[i] + '"');
    return '^ref_\\d+$ 的 4 正 8 反例全部符合';
  });

  // 9. URL 校验（仅 http/https）
  add('url.validation', function () {
    if (typeof h.isAllowedUrl !== 'function') skip('hooks.isAllowedUrl 缺失');
    const fn = h.isAllowedUrl;
    const valid = ['http://example.com', 'https://example.com/a?b=1', 'https://127.0.0.1:8080/x'];
    const invalid = ['ftp://example.com', 'file:///tmp/x', 'javascript:x', 'about:blank',
      'chrome://settings', 'edge://settings', 'data:text/html,hi', '', '   ',
      'example.com', '//example.com'];
    for (let i = 0; i < valid.length; i += 1) assert(urlAllowed(fn, valid[i]) === true, '应允许 ' + valid[i]);
    for (let i = 0; i < invalid.length; i += 1) assert(urlAllowed(fn, invalid[i]) === false, '应拒绝 "' + invalid[i] + '"');
    return '3 个 http/https 允许；11 个非 http/https 全部拒绝';
  });

  // 10. 消息序列化往返（4 种协议消息）+ 单帧前提（serialize 返回单个字符串）
  add('serialize.roundtrip', function () {
    if (typeof h.serialize !== 'function') skip('hooks.serialize 缺失');
    const cases = [
      { name: 'pong', msg: { method: 'pong' }, check: function (o) { return o.method === 'pong'; } },
      {
        name: 'extensionInfo',
        msg: { method: 'extensionInfo', params: { displayName: 'DSHM Local Bridge', extensionVersion: '0.4.0', ua: 'selftest' } },
        check: function (o) { return o.params && o.params.displayName === 'DSHM Local Bridge' && o.params.extensionVersion === '0.4.0'; }
      },
      { name: 'result', msg: { id: 7, result: { ok: true, url: 'http://example.com', text: '你好' } },
        check: function (o) { return o.id === 7 && o.result && o.result.ok === true && o.result.text === '你好'; } },
      { name: 'error', msg: { id: 8, error: { code: 'BAD_ARG', message: 'bad input' } },
        check: function (o) { return o.id === 8 && o.error && o.error.code === 'BAD_ARG'; } }
    ];
    for (let i = 0; i < cases.length; i += 1) {
      const c = cases[i];
      const out = h.serialize(c.msg);
      assert(typeof out === 'string', c.name + ': serialize 应返回 string，实际 ' + typeof out);
      const parsed = JSON.parse(out);
      assert(c.check(parsed) === true, c.name + ': 序列化往返字段不一致');
    }
    return 'pong/extensionInfo/result/error 四种消息均单字符串序列化且往返一致';
  });

  // 11. 256KB 发送预算：单条最大合法 result（tree 200KB）序列化后仍 ≤ 256KB
  add('serialize.sizeBudget', function () {
    if (typeof h.serialize !== 'function') skip('hooks.serialize 缺失');
    if (!isObject(h.limits) || !h.limits.TREE_MAX || !h.limits.MSG_MAX) skip('hooks.limits 缺失');
    const msg = {
      id: 999999,
      result: {
        ok: true,
        tree: 'r'.repeat(h.limits.TREE_MAX),
        total: h.limits.TREE_MAX,
        truncated: false,
        url: 'http://example.com/'
      }
    };
    const out = h.serialize(msg);
    assert(typeof out === 'string', 'serialize 应返回 string');
    const n = utf8Len(out);
    assert(n <= h.limits.MSG_MAX, '最大合法 result 序列化后 ' + n + 'B > MSG_MAX ' + h.limits.MSG_MAX + 'B');
    return 'tree 上限 ' + h.limits.TREE_MAX + 'B 的消息序列化后 ' + n + 'B ≤ 256KB';
  });

  // 12. 9 个 tool 名齐全（大小写敏感）
  add('tools.names', function () {
    if (!Array.isArray(h.tools)) skip('hooks.tools 缺失');
    const d = diffSets(h.tools, EXPECTED_TOOLS);
    assert(d.missing.length === 0, '缺少 tool: ' + d.missing.join(','));
    assert(d.extra.length === 0, '多出 tool: ' + d.extra.join(','));
    return '9 个 tool 名与规格 §3 完全一致';
  });

  // 13. 分发键（handlers 对象，可选）
  add('tools.handlers', function () {
    if (!isObject(h.handlers)) skip('hooks.handlers 未提供（可选；分发由 tools.dispatch.* 覆盖）');
    const keys = listOf(h.handlers);
    assert(Array.isArray(keys), 'handlers 无法枚举出键');
    const d = diffSets(keys, EXPECTED_TOOLS);
    assert(d.missing.length === 0, 'handlers 缺少: ' + d.missing.join(','));
    assert(d.extra.length === 0, 'handlers 多出: ' + d.extra.join(','));
    return 'handlers 恰好覆盖 9 个 tool';
  });

  // 14. 错误码映射（可选：err -> {code,message}）
  add('errorPayload.mapping', function () {
    if (typeof h.errorPayload !== 'function') skip('hooks.errorPayload 未提供（可选）');
    if (typeof h.ToolError !== 'function') skip('hooks.ToolError 缺失，无法构造映射输入');
    const mapped = h.errorPayload(new h.ToolError('REF_EXPIRED', 'ref 过期'));
    assert(isObject(mapped), 'errorPayload 应返回对象');
    assert(mapped.code === 'REF_EXPIRED', 'ToolError 的 code 应原样映射，实际 ' + String(mapped.code));
    assert(typeof mapped.message === 'string' && mapped.message.length > 0, '映射后 message 应为非空 string');
    const generic = h.errorPayload(new Error('x'.repeat(1000)));
    assert(isObject(generic), 'errorPayload 对普通 Error 应返回对象');
    assert(generic.code === 'INTERNAL', '普通异常应映射为 INTERNAL，实际 ' + String(generic.code));
    assert(String(generic.message).length <= 300, 'INTERNAL message 应截断 ≤300 字（实际 ' + String(generic.message).length + '）');
    return 'ToolError 原码映射、普通异常→INTERNAL 且 message≤300';
  });
}

// ── 用例实现（异步，仅 run/runAsync） ─────────────────────
async function inspectDispatchError(h, tool, args) {
  let code = null;
  let observed = null;
  try {
    const ret = await h.runTool(tool, args);
    observed = 'return';
    if (ret && typeof ret === 'object') {
      if (ret.error && ret.error.code) code = ret.error.code;
      else if (ret.code) code = ret.code;
    }
  } catch (e) {
    observed = 'throw';
    code = e && e.code ? e.code : null;
  }
  return { code: code, observed: observed };
}

async function collectAsyncCases(h, addAsync) {
  // A1. tools 分发：未知 tool 必须抛 UNKNOWN_TOOL（纯分发，不触碰浏览器）
  await addAsync('tools.dispatch.unknown', async function () {
    if (typeof h.runTool !== 'function') skip('hooks.runTool 缺失');
    const out = await inspectDispatchError(h, '__selftest_no_such_tool__', {});
    assert(out.code === 'UNKNOWN_TOOL',
      '未知 tool 应返回 UNKNOWN_TOOL（实际 ' + out.observed + ' code=' + String(out.code) + '）');
    return '未知 tool 抛 UNKNOWN_TOOL（' + out.observed + '）';
  });

  // A2. close 分发：必须以 NOT_SUPPORTED 失败（纯分发；不得关闭任何页面）
  await addAsync('tools.dispatch.close', async function () {
    if (typeof h.runTool !== 'function') skip('hooks.runTool 缺失');
    const out = await inspectDispatchError(h, 'close', { reason: 'selftest' });
    assert(out.code === 'NOT_SUPPORTED',
      'close 应以 NOT_SUPPORTED 失败（实际 ' + out.observed + ' code=' + String(out.code) + '）');
    return 'close 以 NOT_SUPPORTED 失败，未关闭页面（' + out.observed + '）';
  });
}

// ── 报告组装 ──────────────────────────────────────────────
function summarize(cases) {
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  for (let i = 0; i < cases.length; i += 1) {
    const c = cases[i];
    if (c.skipped) skipped += 1;
    else if (c.ok) passed += 1;
    else failed += 1;
  }
  return {
    total: cases.length,
    passed: passed,
    failed: failed,
    skipped: skipped,
    ok: failed === 0
  };
}

function makeAdder(cases) {
  const add = function (name, fn) {
    try {
      const detail = fn();
      cases.push({ name: name, ok: true, detail: detail || 'ok' });
    } catch (e) {
      if (e && e.__selftestSkip) {
        cases.push({ name: name, ok: true, skipped: true, detail: 'skipped: ' + e.message });
      } else {
        cases.push({ name: name, ok: false, detail: errText(e) });
      }
    }
  };
  return add;
}

function makeAsyncAdder(cases) {
  return async function (name, fn) {
    try {
      const detail = await fn();
      cases.push({ name: name, ok: true, detail: detail || 'ok' });
    } catch (e) {
      if (e && e.__selftestSkip) {
        cases.push({ name: name, ok: true, skipped: true, detail: 'skipped: ' + e.message });
      } else {
        cases.push({ name: name, ok: false, detail: errText(e) });
      }
    }
  };
}

function buildReport(cases) {
  const summary = summarize(cases);
  return {
    ok: summary.ok,
    version: 'selftest-1.0',
    summary: summary,
    cases: cases
  };
}

function internalErrorReport(e) {
  return {
    ok: false,
    version: 'selftest-1.0',
    summary: { total: 1, passed: 0, failed: 1, skipped: 0, ok: false },
    cases: [{ name: 'selftest.internal', ok: false, detail: '自测框架异常：' + errText(e) }]
  };
}

// ── 对外入口 ──────────────────────────────────────────────
async function runCases(hooks) {
  try {
    const h = resolveHooks(hooks);
    const cases = [];
    const add = makeAdder(cases);
    const addAsync = makeAsyncAdder(cases);
    collectSyncCases(h, add);
    await collectAsyncCases(h, addAsync);
    return buildReport(cases);
  } catch (e) {
    return internalErrorReport(e);
  }
}

/** 主入口（async）：background.js 应 `await run(hooks)`（或 Promise 链）后把结果回给 popup。 */
export async function run(hooks) {
  return runCases(hooks);
}

/** 同义入口（兼容保留，便于调用方按语义选择）。 */
export async function runAsync(hooks) {
  return runCases(hooks);
}

export const EXPECTED = {
  tools: EXPECTED_TOOLS.slice(),
  errorCodes: EXPECTED_ERROR_CODES.slice(),
  limits: Object.assign({}, EXPECTED_LIMITS)
};
