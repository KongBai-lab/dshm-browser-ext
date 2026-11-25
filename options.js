// DSHM Local Bridge v0.4.0 —— options：编辑 wsUrl/token、保存并重连、手动测试连接。
// 约束：除"用户手动点测试连接"时对本机 WS 做一次临时握手外，本页不发任何网络请求。
// 默认值从 background 的 {type:'defaults'} 取，避免 token 默认值在多个文件里硬编码。
const $ = function (id) {
  return document.getElementById(id);
};

let defaults = { wsUrl: '', token: '' };

function setStatus(text, kind) {
  const el = $('status');
  el.textContent = text;
  el.className = kind || '';
}

function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
}

function parseWsUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch (e) {
    return { ok: false, message: '地址格式不对，应形如 ws://127.0.0.1:19390/browser-bridge' };
  }
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
    return { ok: false, message: '地址必须以 ws:// 或 wss:// 开头' };
  }
  return { ok: true, url: url };
}

function updateLoopbackWarning() {
  const parsed = parseWsUrl($('ws-url').value.trim());
  const show = parsed.ok ? !isLoopbackHost(parsed.url.hostname) : false;
  $('warn-loopback').style.display = show ? 'block' : 'none';
}

async function loadDefaults() {
  try {
    const reply = await chrome.runtime.sendMessage({ type: 'defaults' });
    if (reply && typeof reply.wsUrl === 'string') {
      defaults = { wsUrl: reply.wsUrl, token: reply.token || '' };
    }
  } catch (e) {
    // SW 唤醒失败时保持空默认值；存储里已有值仍可显示
  }
}

async function load() {
  await loadDefaults();
  let items = {};
  try {
    items = await chrome.storage.local.get(['wsUrl', 'token']);
  } catch (e) {
    items = {};
  }
  $('ws-url').value = (items && items.wsUrl) || defaults.wsUrl || '';
  $('token').value = (items && items.token) || defaults.token || '';
  updateLoopbackWarning();
}

/** 仅本机 WS 的临时握手测试：能 onopen 就说明地址可达且 token 通过宿主校验；随即关闭。 */
function testHandshake(rawUrl, token) {
  return new Promise(function (resolve) {
    const parsed = parseWsUrl(rawUrl);
    if (!parsed.ok) {
      resolve({ ok: false, message: parsed.message });
      return;
    }
    // 测试连接同样只允许本机回环，绝不向远程地址发起 WS
    if (!isLoopbackHost(parsed.url.hostname)) {
      resolve({ ok: false, message: '只允许连接本机回环地址（127.0.0.1 / localhost / ::1），已拒绝测试 ' + parsed.url.hostname });
      return;
    }
    const url = parsed.url;
    if (token) url.searchParams.set('token', token);

    let ws = null;
    let finished = false;
    const timer = setTimeout(function () {
      if (finished) return;
      finished = true;
      try {
        if (ws) ws.close();
      } catch (e) {
        // 忽略
      }
      resolve({ ok: false, message: '5 秒内没有完成握手（宿主未启动 / 端口不对 / 被拦截）' });
    }, 5000);

    function end(result) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      try {
        if (ws) ws.close();
      } catch (e) {
        // 忽略
      }
      resolve(result);
    }

    try {
      ws = new WebSocket(url.toString());
    } catch (e) {
      end({ ok: false, message: '创建连接失败：' + String((e && e.message) || e) });
      return;
    }
    ws.onopen = function () {
      end({ ok: true, message: '握手成功：地址可达且 token 有效（临时连接已关闭）' });
    };
    ws.onerror = function () {
      end({ ok: false, message: '握手失败：地址/端口不对、宿主未启动，或 token 被拒（401）' });
    };
    ws.onclose = function (event) {
      // 先 error 后 close 是正常顺序，end() 幂等；这里只接住"没 open 就关"的情况
      const code = event && event.code ? event.code : '';
      end({ ok: false, message: '连接被关闭' + (code ? '（code ' + code + '）' : '') });
    };
  });
}

$('ws-url').addEventListener('input', updateLoopbackWarning);

$('btn-save').addEventListener('click', async function () {
  const btn = $('btn-save');
  const wsUrl = $('ws-url').value.trim();
  const token = $('token').value.trim();
  const parsed = parseWsUrl(wsUrl);
  if (!parsed.ok) {
    setStatus('未保存：' + parsed.message, 'bad');
    return;
  }
  // 安全硬约束——浏览器桥只允许本机回环，远程地址直接拒绝保存
  if (!isLoopbackHost(parsed.url.hostname)) {
    setStatus('未保存：WS 地址必须指向本机回环（127.0.0.1 / localhost / ::1）；远程地址会把页面控制能力暴露给外部，已拒绝', 'bad');
    return;
  }
  if (!token) {
    setStatus('未保存：token 不能为空（默认值请点“恢复默认值”）', 'bad');
    return;
  }
  btn.disabled = true;
  setStatus('保存中…');
  try {
    await chrome.storage.local.set({ wsUrl: wsUrl, token: token });
    await chrome.runtime.sendMessage({ type: 'reconnect' });
    setStatus('已保存，正在按新配置重连。稍后可在扩展 popup 或 DSHM 的 browser_status 里确认连接状态。', 'ok');
  } catch (e) {
    setStatus('保存失败：' + String((e && e.message) || e), 'bad');
  }
  btn.disabled = false;
});

$('btn-test').addEventListener('click', async function () {
  const btn = $('btn-test');
  const wsUrl = $('ws-url').value.trim();
  const token = $('token').value.trim();
  btn.disabled = true;
  setStatus('测试中（最多 5 秒）…');
  const result = await testHandshake(wsUrl, token || defaults.token || '');
  setStatus(result.message, result.ok ? 'ok' : 'bad');
  btn.disabled = false;
});

$('btn-reset').addEventListener('click', function () {
  $('ws-url').value = defaults.wsUrl || '';
  $('token').value = defaults.token || '';
  updateLoopbackWarning();
  setStatus('已填回默认值；点“保存并重连”后生效。');
});

load();
