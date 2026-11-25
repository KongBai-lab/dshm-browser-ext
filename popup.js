// DSHM Local Bridge v0.4.0 —— popup：显示连接状态 / 重连 / 打开设置 / 触发内置自测。
// 约束：本页不做任何远程请求；所有动态内容用 textContent 写入（CSP 禁止内联脚本，也不允许拼接 HTML）。
const $ = function (id) {
  return document.getElementById(id);
};

const STATE_TEXT = {
  idle: '未连接（待重连）',
  connecting: '连接中…',
  open: '已连接',
  closed: '未连接（连接已断开）',
  error: '未连接（连接出错）',
  'bad-config': '未连接（配置有误）'
};

function paint(reply, stored) {
  const state = (reply && reply.state) || (stored && stored.lastState) || 'idle';
  const dot = $('dot');
  const label = $('state');
  dot.className = 'dot';
  if (state === 'open') {
    dot.classList.add('ok');
  } else if (state === 'connecting' || state === 'idle') {
    dot.classList.add('warn');
  } else {
    dot.classList.add('bad');
  }
  label.textContent = STATE_TEXT[state] || ('未连接（' + state + '）');

  if (reply && reply.version) $('ver').textContent = 'v' + reply.version + ' · 官方 19390 桥兼容客户端';
  if (reply && reply.wsTarget) $('target').textContent = reply.wsTarget; // 不含 token

  // 重连信息：退避中显示下一次等待时间
  if (state === 'open') {
    $('retry').textContent = '已连上，无需重连';
  } else if (stored && typeof stored.lastNextRetryIn === 'number') {
    $('retry').textContent = '约 ' + Math.round(stored.lastNextRetryIn / 1000) + 's 后重试（第 ' +
      String((reply && reply.reconnectAttempt) || 0) + ' 次）';
  } else {
    $('retry').textContent = '等待自动重连';
  }

  // 最近错误：优先 SW 内存态，其次 storage
  const err =
    (reply && reply.configError) ||
    (stored && stored.lastError) ||
    (reply && reply.lastToolError) ||
    '';
  if (err) {
    $('error-line').style.display = '';
    $('last-error').textContent = String(err).slice(0, 300);
  } else {
    $('error-line').style.display = 'none';
  }
}

async function refresh() {
  let reply = null;
  let stored = null;
  try {
    stored = await chrome.storage.local.get(['lastState', 'lastError', 'lastNextRetryIn', 'lastAt']);
  } catch (e) {
    stored = null;
  }
  try {
    reply = await chrome.runtime.sendMessage({ type: 'state' });
  } catch (e) {
    reply = null;
  }
  paint(reply, stored);
}

$('btn-reconnect').addEventListener('click', async function () {
  const btn = $('btn-reconnect');
  btn.disabled = true;
  $('state').textContent = '重连中…';
  try {
    await chrome.runtime.sendMessage({ type: 'reconnect' });
  } catch (e) {
    // SW 刚被唤醒时可能短暂不可达，下一次轮询会刷新
  }
  setTimeout(function () {
    btn.disabled = false;
    refresh();
  }, 800);
});

$('btn-options').addEventListener('click', function () {
  chrome.runtime.openOptionsPage();
});

// 自测结果格式化：兼容自测结果的几种常见字段命名（name/ok/detail 为主）
function formatSelfTest(payload) {
  if (!payload || typeof payload !== 'object') return String(payload);
  const result = payload.result && typeof payload.result === 'object' ? payload.result : payload;
  if (payload.ok === false) return '自测失败：' + String(payload.error || '未知错误');
  const cases = Array.isArray(result.cases) ? result.cases : null;
  if (!cases) return JSON.stringify(result, null, 2).slice(0, 4000);

  function isPass(c) {
    return !!(c && (c.ok === true || c.pass === true || c.passed === true || c.status === 'pass'));
  }
  const lines = [];
  let passCount = 0;
  let skipCount = 0;
  for (let i = 0; i < cases.length; i += 1) {
    const c = cases[i] || {};
    const name = c.name || c.case || c.id || ('用例 ' + (i + 1));
    const detail = c.detail || c.message || c.error;
    // skipped 必须先于 isPass 判定——跳过用例是 ok:true + skipped:true，
    // 否则会被显示成 ✓ 并计入通过数，全 skip 时会误报"自测通过"。
    if (c.skipped === true) {
      skipCount += 1;
      lines.push('- ' + name + (detail ? '（跳过：' + String(detail).slice(0, 200) + '）' : '（跳过）'));
    } else if (isPass(c)) {
      passCount += 1;
      lines.push('✓ ' + name);
    } else {
      lines.push('✗ ' + name + (detail ? '：' + String(detail).slice(0, 300) : ''));
    }
  }
  const failCount = cases.length - passCount - skipCount;
  const pass = result.ok === false ? false : failCount === 0;
  const header = '自测' + (pass ? '通过' : '未通过') + '：' + passCount + ' 通过 / ' +
    failCount + ' 失败 / ' + skipCount + ' 跳过（共 ' + cases.length + ' 条）';
  lines.unshift(header);
  return lines.join('\n');
}

$('btn-selftest').addEventListener('click', async function () {
  const btn = $('btn-selftest');
  const out = $('selftest-out');
  btn.disabled = true;
  out.textContent = '自测运行中…';
  try {
    const payload = await chrome.runtime.sendMessage({ type: 'selftest' });
    out.textContent = formatSelfTest(payload);
  } catch (e) {
    out.textContent = '自测无法执行：' + String((e && e.message) || e);
  }
  btn.disabled = false;
});

refresh();
setInterval(refresh, 1500);
