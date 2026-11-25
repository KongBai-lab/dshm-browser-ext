#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""fake_host.py — 假 DSHM 宿主桥（Python stdlib 手写 WebSocket 服务端）

用途：在没有 DSHM 宿主参与的情况下，独立验证 **扩展 v0.4.0 的协议与 9 个工具**。
它冒充官方桥 `ws://127.0.0.1:19490/browser-bridge`：
  1. 按 RFC6455 完成升级握手（token 默认放宽，任意值都接受并记录）；
  2. 收 extensionInfo，校验 displayName / extensionVersion；
  3. 每 5s 发 `{"method":"ping"}`，校验扩展回 `{"method":"pong"}`；
  4. 依次发 9 个 `tools/invoke`，校验回执结构 `{id,result}` / `{id,error:{code,message}}`、超时、按 id 对应、单帧文本、≤256KB；
  5. 同时提供本机测试页 `http://127.0.0.1:19490/testpage`（navigate/type/click/get_text 用它，不外发网络）；
  6. 输出 JSON 报告 + 退出码。

使用方式（重要）：
  1) 先运行本脚本（它会监听 19490 并打印指示），再在浏览器里打开扩展的 options 页；
  2) 把 WS 地址**临时**改为 `ws://127.0.0.1:19490/browser-bridge`，token 不用改，保存（扩展会重连过来）；
  3) 保持浏览器窗口打开，脚本自动跑完后会释放端口；
  4) 测完**务必**把 WS 地址改回 `ws://127.0.0.1:19390/browser-bridge`（否则 DSHM 的 browser_* 工具连不上扩展）。

退出码：0=全部通过；1=有失败用例/协议违规；2=启动失败（端口占用等）；3=扩展未连接；130=用户中断。
"""

import argparse
import base64
import hashlib
import json
import os
import re
import socket
import struct
import sys
import threading
import time
import traceback
import urllib.parse

TOOL_VERSION = "1.0"
WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 19490
DEFAULT_PATH = "/browser-bridge"
DEFAULT_TOKEN = "dshm-browser-beta"
DEFAULT_DISPLAY_NAME = "DSHM Local Bridge"
DEFAULT_VERSION = "0.4.0"
MSG_MAX = 256 * 1024

EXPECTED_TOOLS = [
    "navigate", "get_text", "get_tree", "click", "type",
    "tabs", "select_tab", "network", "close",
]

ALLOWED_ERROR_CODES = {
    "BAD_ARG", "NO_ACTIVE_TAB", "RESTRICTED_PAGE", "NO_ELEMENT", "REF_EXPIRED",
    "NOT_VISIBLE", "NAV_TIMEOUT", "LOAD_FAILED", "TYPE_UNSUPPORTED", "TIMEOUT",
    "NOT_SUPPORTED", "TOO_LARGE", "UNKNOWN_TOOL", "INTERNAL",
}

TEST_PAGE_HTML = """<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>DSHM Fake Host Test Page</title></head>
<body>
<main>
  <h1 id="title">DSHM Fake Host Test Page</h1>
  <p id="marker">FAKE-HOST-MARKER</p>
  <p><a id="link" href="https://example.com/" role="link">Example Link</a></p>
  <p><input id="q" name="q" type="text" placeholder="type here" aria-label="fake search"></p>
  <p><button id="btn" type="button"
       onclick="document.getElementById('out').textContent='clicked-ok'">Submit</button></p>
  <div id="out">not-clicked</div>
</main>
</body>
</html>
"""

INSTRUCTIONS = [
    "假宿主已监听 ws://127.0.0.1:19490/browser-bridge（token 校验放宽，任意 token 可连）",
    "步骤 1：浏览器打开扩展 options 页，把 WS 地址临时改为 ws://127.0.0.1:19490/browser-bridge",
    "步骤 2：token 保持不变，保存设置（扩展会按新地址重连）",
    "步骤 3：保持浏览器窗口打开，等本脚本自动跑完 9 个 tools/invoke（约 20–40s）",
    "步骤 4：测完把 WS 地址改回 ws://127.0.0.1:19390/browser-bridge",
    "注意：本脚本会驱动浏览器依次 navigate/get_text/get_tree/type/click/select_tab/...；",
    "      navigate 目标是脚本内置的本机测试页 http://127.0.0.1:19490/testpage，不会访问外网。",
]


class ConnClosed(Exception):
    pass


class RecvTimeout(Exception):
    pass


class WSConn:
    """服务端侧的最小 WebSocket 连接：发文本/控制帧，收客户端帧（含掩码解析）。"""

    def __init__(self, sock, initial_bytes=b""):
        self.sock = sock
        self.buf = bytearray(initial_bytes)
        self.send_lock = threading.Lock()
        self.closed = False
        self.bytes_sent = 0
        self.bytes_received = len(initial_bytes)
        self.unmasked_frames = 0

    # -- 收 ----------------------------------------------------------
    def _read_exact(self, n, deadline):
        while len(self.buf) < n:
            remain = deadline - time.monotonic()
            if remain <= 0:
                raise RecvTimeout()
            try:
                self.sock.settimeout(min(remain, 1.0))
                chunk = self.sock.recv(65536)
            except socket.timeout:
                continue
            except OSError as e:
                raise ConnClosed("socket recv 失败：%s" % e)
            if not chunk:
                raise ConnClosed("对端关闭（EOF）")
            self.buf.extend(chunk)
            self.bytes_received += len(chunk)
        out = bytes(self.buf[:n])
        del self.buf[:n]
        return out

    def recv_frame(self, timeout):
        """返回 (opcode, fin, payload, payload_len) 或 None（超时）。"""
        deadline = time.monotonic() + max(0.0, timeout)
        try:
            head = self._read_exact(2, deadline)
        except RecvTimeout:
            return None
        except ConnClosed:
            self.closed = True
            raise
        b0, b1 = head[0], head[1]
        fin = bool(b0 & 0x80)
        opcode = b0 & 0x0F
        masked = bool(b1 & 0x80)
        ln = b1 & 0x7F
        try:
            if ln == 126:
                ln = struct.unpack("!H", self._read_exact(2, deadline))[0]
            elif ln == 127:
                ln = struct.unpack("!Q", self._read_exact(8, deadline))[0]
            mask = self._read_exact(4, deadline) if masked else b""
            payload = self._read_exact(ln, deadline) if ln else b""
        except RecvTimeout:
            raise ConnClosed("帧体接收超时（半个帧）")
        if masked:
            payload = bytes(c ^ mask[i % 4] for i, c in enumerate(payload))
        else:
            self.unmasked_frames += 1
        return opcode, fin, payload, ln

    # -- 发 ----------------------------------------------------------
    def send_frame(self, opcode, payload=b""):
        if isinstance(payload, str):
            payload = payload.encode("utf-8")
        ln = len(payload)
        header = bytearray()
        header.append(0x80 | (opcode & 0x0F))
        if ln < 126:
            header.append(ln)
        elif ln < 65536:
            header.append(126)
            header.extend(struct.pack("!H", ln))
        else:
            header.append(127)
            header.extend(struct.pack("!Q", ln))
        data = bytes(header) + payload
        with self.send_lock:
            if self.closed:
                raise ConnClosed("连接已关闭")
            try:
                self.sock.sendall(data)
            except OSError as e:
                self.closed = True
                raise ConnClosed("socket send 失败：%s" % e)
            self.bytes_sent += len(data)

    def send_text(self, obj):
        text = obj if isinstance(obj, str) else json.dumps(obj, ensure_ascii=False)
        self.send_frame(0x1, text)

    def close(self, send_close=True):
        if self.closed:
            return
        try:
            if send_close and not self.closed:
                self.send_frame(0x8, b"")
        except Exception:  # noqa: BLE001
            pass
        self.closed = True
        try:
            self.sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        try:
            self.sock.close()
        except OSError:
            pass


def recv_http_request(sock, timeout=5.0):
    """读到 \\r\\n\\r\\n 为止，返回 (headers_text, leftover_bytes)。"""
    sock.settimeout(timeout)
    buf = b""
    while b"\r\n\r\n" not in buf:
        chunk = sock.recv(4096)
        if not chunk:
            raise ConnClosed("HTTP 请求未完成即断开")
        buf += chunk
        if len(buf) > 65536:
            raise ConnClosed("HTTP 请求头过长")
    head, rest = buf.split(b"\r\n\r\n", 1)
    return head.decode("latin-1", "replace"), rest


def parse_http(head_text):
    lines = head_text.split("\r\n")
    request_line = lines[0] if lines else ""
    parts = request_line.split(" ")
    method = parts[0] if parts else ""
    target = parts[1] if len(parts) > 1 else "/"
    headers = {}
    for line in lines[1:]:
        if ":" in line:
            k, v = line.split(":", 1)
            headers[k.strip().lower()] = v.strip()
    return method, target, headers


class FakeHost:
    def __init__(self, host, port, scenario, reply_timeout, nav_timeout,
                 connect_timeout, total_timeout, strict_token, quiet):
        self.host = host
        self.port = port
        self.scenario = scenario
        self.reply_timeout = reply_timeout
        self.nav_timeout = nav_timeout
        self.connect_timeout = connect_timeout
        self.total_timeout = total_timeout
        self.strict_token = strict_token
        self.quiet = quiet

        self.lock = threading.Lock()
        self.cases = []
        self.violations = []
        self.logs = []
        self.warnings = []
        self.info = {}
        self.token_seen = None
        self.page_served = 0
        self.next_rpc_id = 1

        self.conn = None
        self.ping_sent = 0
        self.pong_received = 0
        self.frames_received = 0
        self.text_messages = 0
        self.invalid_json = 0
        self.max_reply_bytes = 0
        self.page_url = "http://%s:%d/testpage" % (host, port)

        self.ws_started = threading.Event()
        self.session_done = threading.Event()
        self.stop_ping = threading.Event()
        self.session_thread = None
        self.server = None
        self.started_at = time.monotonic()
        self.fatal = None

    # ── 记录 ─────────────────────────────────────────────────────
    def emit(self, msg):
        if not self.quiet:
            print(msg, file=sys.stderr, flush=True)

    def violation(self, kind, detail):
        with self.lock:
            self.violations.append({"kind": kind, "detail": detail})

    def warning(self, kind, detail):
        with self.lock:
            self.warnings.append({"kind": kind, "detail": detail})

    def case(self, name, tool, ok, detail, latency_ms=None, error_code=None, reply_bytes=None):
        with self.lock:
            self.cases.append({
                "name": name,
                "tool": tool,
                "ok": bool(ok),
                "detail": detail,
                "latencyMs": round(latency_ms, 1) if latency_ms is not None else None,
                "errorCode": error_code,
                "replyBytes": reply_bytes,
            })
        self.emit("  [%s] %s%s — %s" % ("PASS" if ok else "FAIL", name,
                                        " (%s)" % tool if tool else "", detail))

    def skipped(self, name, tool, detail):
        with self.lock:
            self.cases.append({"name": name, "tool": tool, "ok": True, "skipped": True,
                               "detail": "skipped: " + detail, "latencyMs": None,
                               "errorCode": None, "replyBytes": None})
        self.emit("  [SKIP] %s — %s" % (name, detail))

    # ── 启动/接受连接 ────────────────────────────────────────────
    def bind(self):
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            s.bind((self.host, self.port))
            s.listen(16)
            s.settimeout(0.5)
        except OSError as e:
            self.fatal = "无法监听 %s:%d（端口被占用？）：%s" % (self.host, self.port, e)
            try:
                s.close()
            except OSError:
                pass
            return False
        self.server = s
        return True

    def run(self):
        if not self.bind():
            return self.build_report()
        self.emit("=" * 72)
        for line in INSTRUCTIONS:
            self.emit(line)
        self.emit("等待扩展连接（最多 %ds；按 Ctrl-C 中止）..." % self.connect_timeout)
        self.emit("=" * 72)

        connect_deadline = self.started_at + self.connect_timeout
        total_deadline = self.started_at + self.total_timeout
        threads = []
        try:
            while time.monotonic() < total_deadline:
                if self.session_done.is_set():
                    break
                if not self.ws_started.is_set() and time.monotonic() > connect_deadline:
                    break
                try:
                    sock, addr = self.server.accept()
                except socket.timeout:
                    continue
                except OSError:
                    break
                t = threading.Thread(target=self._handle_conn, args=(sock, addr), daemon=True)
                t.start()
                threads.append(t)
        except KeyboardInterrupt:
            self.fatal = "用户中断（KeyboardInterrupt）"
        finally:
            try:
                self.server.close()
            except OSError:
                pass
            self.stop_ping.set()

        if self.session_thread is not None:
            self.session_thread.join(timeout=10.0)
        # 收尾：确保连接关闭
        if self.conn is not None:
            try:
                self.conn.close()
            except Exception:  # noqa: BLE001
                pass
        if not self.ws_started.is_set():
            self.emit("!! 扩展在 %ds 内没有连上来" % self.connect_timeout)
        return self.build_report()

    # ── 每个 TCP 连接 ────────────────────────────────────────────
    def _handle_conn(self, sock, addr):
        try:
            head_text, rest = recv_http_request(sock, timeout=8.0)
            method, target, headers = parse_http(head_text)
            parsed = urllib.parse.urlsplit(target)
            path = parsed.path or "/"
            upgrade = headers.get("upgrade", "").lower() == "websocket"

            if not upgrade:
                self._serve_http(sock, method, path)
                return

            if path != DEFAULT_PATH:
                self._reject(sock, "HTTP/1.1 401 Unauthorized", "path 不对：%s" % path)
                return

            token = urllib.parse.parse_qs(parsed.query).get("token", [""])[0]
            self.token_seen = token
            if self.strict_token is not None and token != self.strict_token:
                self._reject(sock, "HTTP/1.1 401 Unauthorized", "token 不匹配（strict 模式）")
                self.violation("handshake", "strict token 校验失败：%r != %r" % (token, self.strict_token))
                return

            key = headers.get("sec-websocket-key", "")
            accept = base64.b64encode(
                hashlib.sha1((key + WS_GUID).encode("utf-8")).digest()
            ).decode("ascii")
            resp = (
                "HTTP/1.1 101 Switching Protocols\r\n"
                "Upgrade: websocket\r\n"
                "Connection: Upgrade\r\n"
                "Sec-WebSocket-Accept: " + accept + "\r\n\r\n"
            )
            sock.sendall(resp.encode("ascii"))
            if not key:
                self.warning("handshake", "客户端握手未带 Sec-WebSocket-Key（仍按宽松模式接受）")

            self.conn = WSConn(sock, rest)
            self.emit("扩展已连接：%s（token=%s）" % (addr, "***" if token else "<空>"))
            self.session_thread = threading.current_thread()
            self.ws_started.set()
            try:
                self._session(self.conn)
            finally:
                self.stop_ping.set()
                try:
                    self.conn.close()
                except Exception:  # noqa: BLE001
                    pass
                self.session_done.set()
        except ConnClosed as e:
            self.emit("连接异常：%s" % e)
            if not self.session_done.is_set() and not self.ws_started.is_set():
                self.emit("（该连接在握手前断开，继续等待扩展）")
        except Exception as e:  # noqa: BLE001
            self.emit("处理连接异常：%s" % traceback.format_exc(limit=3))
            if self.ws_started.is_set() and not self.session_done.is_set():
                self.violation("internal", "假宿主内部异常：%s" % e)
                self.session_done.set()
        finally:
            if not self.ws_started.is_set():
                try:
                    sock.close()
                except OSError:
                    pass

    def _reject(self, sock, status_line, why):
        try:
            sock.sendall((status_line + "\r\n\r\n").encode("ascii"))
        except OSError:
            pass
        try:
            sock.close()
        except OSError:
            pass
        self.emit("握手拒绝：%s（%s）" % (why, status_line.split(" ")[1]))

    def _serve_http(self, sock, method, path):
        try:
            if path in ("/", "/testpage", "/testpage.html"):
                body = TEST_PAGE_HTML.encode("utf-8")
                head = (
                    "HTTP/1.1 200 OK\r\n"
                    "Content-Type: text/html; charset=utf-8\r\n"
                    "Cache-Control: no-store\r\n"
                    "Connection: close\r\n"
                    "Content-Length: %d\r\n\r\n" % len(body)
                )
                sock.sendall(head.encode("ascii") + body)
                self.page_served += 1
            else:
                body = b"fake-host: not found"
                head = (
                    "HTTP/1.1 404 Not Found\r\n"
                    "Content-Type: text/plain; charset=utf-8\r\n"
                    "Connection: close\r\n"
                    "Content-Length: %d\r\n\r\n" % len(body)
                )
                sock.sendall(head.encode("ascii") + body)
        except OSError:
            pass
        finally:
            try:
                sock.close()
            except OSError:
                pass

    # ── 收消息 ───────────────────────────────────────────────────
    def next_text_message(self, conn, timeout):
        """返回 dict（文本帧 JSON）或 None（超时/连接关闭）。同时记录帧统计与违规。"""
        deadline = time.monotonic() + max(0.0, timeout)
        while True:
            remain = deadline - time.monotonic()
            if remain <= 0:
                return None
            try:
                frame = conn.recv_frame(min(remain, 0.5))
            except ConnClosed:
                return None
            if frame is None:
                continue
            opcode, fin, payload, ln = frame
            with self.lock:
                self.frames_received += 1
            if opcode == 0x8:
                self.emit("扩展发送 WS close 帧")
                conn.closed = True
                return None
            if opcode == 0x9:
                try:
                    conn.send_frame(0xA, payload)
                except ConnClosed:
                    return None
                continue
            if opcode == 0xA:
                continue
            if opcode == 0x0:
                self.violation("fragmentation", "扩展发送 WS 续帧（opcode 0x0）：官方宿主会丢弃")
                continue
            if opcode == 0x2:
                self.violation("binary_frame", "扩展发送二进制帧（opcode 0x2）：官方宿主会丢弃")
                continue
            if opcode != 0x1:
                continue
            if not fin:
                self.violation("fragmentation", "扩展发送 FIN=0 文本帧（分片）：官方宿主可能丢弃")
            text = payload.decode("utf-8", "replace")
            with self.lock:
                self.text_messages += 1
                self.max_reply_bytes = max(self.max_reply_bytes, ln)
            try:
                msg = json.loads(text)
            except json.JSONDecodeError:
                with self.lock:
                    self.invalid_json += 1
                self.violation("invalid_json", "扩展发送了非法 JSON（%d 字节）" % ln)
                continue
            if not isinstance(msg, dict):
                self.violation("invalid_message", "扩展发送的 JSON 不是对象：%r" % type(msg).__name__)
                continue
            if msg.get("method") == "ping":
                self.violation("unsolicited_ping", "扩展主动发 ping（规格 §2.1 禁止）")
                continue
            if msg.get("method") == "pong":
                with self.lock:
                    self.pong_received += 1
            if msg.get("method") == "log":
                params = msg.get("params") or {}
                m = str(params.get("m", ""))[:200]
                with self.lock:
                    self.logs.append(m)
                if DEFAULT_TOKEN and DEFAULT_TOKEN in m:
                    self.warning("log_token", "扩展日志疑似包含 token 明文：%r" % m[:120])
                continue
            if msg.get("method") == "extensionInfo":
                if self.info:
                    self.warning("duplicate_info", "扩展重复上报 extensionInfo")
                self.info = msg.get("params") or {}
                return msg
            return msg

    # ── 工具调用 ─────────────────────────────────────────────────
    def invoke(self, conn, tool, args, timeout, expect_error=None):
        """发一次 tools/invoke 并等回执。返回 dict：
        {ok, timed_out, reply, error_code, latency_ms, reply_bytes, problems:[...]}"""
        rid = self.next_rpc_id
        self.next_rpc_id += 1
        payload = {"id": rid, "method": "tools/invoke", "params": {"tool": tool, "arguments": args}}
        try:
            conn.send_text(payload)
        except ConnClosed as e:
            return {"ok": False, "problems": ["连接已断开：%s" % e], "timed_out": False, "reply": None}
        t0 = time.monotonic()
        deadline = t0 + timeout
        reply = None
        while True:
            remain = deadline - time.monotonic()
            if remain <= 0:
                break
            msg = self.next_text_message(conn, remain)
            if msg is None:
                if conn.closed:
                    return {"ok": False, "problems": ["扩展在等待回执时断开连接"],
                            "timed_out": False, "reply": None}
                break
            if msg.get("id") == rid:
                reply = msg
                break
            if msg.get("method") in ("pong", "log"):
                continue
            self.warning("unexpected_message",
                         "等待 id=%s 回执时收到无关消息：%s" % (rid, json.dumps(msg, ensure_ascii=False)[:160]))
        latency = (time.monotonic() - t0) * 1000.0
        if reply is None:
            return {"ok": False, "timed_out": True, "reply": None, "latency_ms": latency,
                    "reply_bytes": None,
                    "problems": ["%dms 内未收到 id=%s 的回执（工具 %s）" % (int(timeout * 1000), rid, tool)]}

        problems = []
        reply_bytes = len(json.dumps(reply, ensure_ascii=False).encode("utf-8"))
        has_result = "result" in reply
        has_error = "error" in reply
        if has_result and has_error:
            problems.append("回执同时包含 result 与 error")
        if not has_result and not has_error:
            problems.append("回执既没有 result 也没有 error")
        error_code = None
        if has_error:
            err = reply.get("error")
            if not isinstance(err, dict):
                problems.append("error 不是对象：%r" % (err,))
            else:
                error_code = err.get("code")
                if not isinstance(error_code, str) or not error_code:
                    problems.append("error.code 不是非空字符串：%r" % (error_code,))
                elif error_code not in ALLOWED_ERROR_CODES:
                    problems.append("error.code 不在规格 §4 错误码全集内：%r" % error_code)
                if not isinstance(err.get("message"), str) or not err.get("message"):
                    problems.append("error.message 不是非空字符串")
        if reply_bytes > MSG_MAX:
            problems.append("单条回执 %dB 超过 256KB 上限" % reply_bytes)

        if expect_error is not None:
            if not has_error:
                problems.append("期望 error.code=%s，实际返回了 result" % expect_error)
            elif error_code != expect_error:
                problems.append("期望 error.code=%s，实际 %s" % (expect_error, error_code))
        else:
            if has_error:
                problems.append("期望成功 result，实际返回 error.code=%s" % error_code)
            elif has_result:
                result = reply.get("result")
                if not isinstance(result, dict):
                    problems.append("result 不是 plain JSON 对象：%r" % type(result).__name__)
                elif result.get("ok") is not True:
                    problems.append("result.ok 不是 true（插件侧 assertInnerOk 会判失败）")
        return {
            "ok": not problems,
            "problems": problems,
            "timed_out": False,
            "reply": reply,
            "error_code": error_code,
            "latency_ms": latency,
            "reply_bytes": reply_bytes,
        }

    # ── 用例 ─────────────────────────────────────────────────────
    def _case_from_invoke(self, name, tool, args, timeout, expect_error=None, validator=None):
        res = self.invoke(self.conn, tool, args, timeout, expect_error=expect_error)
        problems = list(res.get("problems") or [])
        reply = res.get("reply")
        if validator is not None and reply is not None and "result" in reply:
            try:
                problems.extend(validator(reply.get("result")))
            except Exception as e:  # noqa: BLE001
                problems.append("结果校验异常：%s" % e)
        ok = not problems and not res.get("timed_out")
        detail = "ok" if ok else "；".join(problems)
        self.case(name, tool, ok, detail,
                  latency_ms=res.get("latency_ms"),
                  error_code=res.get("error_code"),
                  reply_bytes=res.get("reply_bytes"))
        return res, problems

    def _check_ping(self):
        conn = self.conn
        try:
            conn.send_text({"method": "ping"})
            with self.lock:
                self.ping_sent += 1
        except ConnClosed as e:
            self.case("transport.ping", None, False, "发送 ping 失败：%s" % e)
            return
        t0 = time.monotonic()
        deadline = t0 + 5.0
        got = False
        while time.monotonic() < deadline:
            msg = self.next_text_message(conn, deadline - time.monotonic())
            if msg is None:
                break
            if msg.get("method") == "pong":
                got = True
                break
            if msg.get("method") in ("log",):
                continue
            self.warning("unexpected_message", "等待 pong 时收到无关消息：%s" % json.dumps(msg, ensure_ascii=False)[:160])
        self.case("transport.ping", None, got,
                  "收到 {method:'pong'}" if got else "5s 内未收到 {method:'pong'}",
                  latency_ms=(time.monotonic() - t0) * 1000.0)

    def _validators(self):
        def is_int(v):
            return isinstance(v, int) and not isinstance(v, bool)

        def req(result, fields):
            problems = []
            for f, typ, label in fields:
                if f not in result:
                    problems.append("result 缺字段 %s" % f)
                    continue
                if typ is not None and not typ(result[f]):
                    problems.append("result.%s 类型不符（实际 %r）" % (f, type(result[f]).__name__))
            return problems

        def is_str(v):
            return isinstance(v, str)

        def is_bool(v):
            return isinstance(v, bool)

        def is_list(v):
            return isinstance(v, list)

        def v_navigate(args):
            return lambda r: req(r, [("tabId", is_int, ""), ("url", is_str, ""),
                                     ("finalUrl", is_str, ""), ("title", is_str, ""),
                                     ("status", is_str, "")]) + (
                [] if str(r.get("finalUrl", "")).startswith("http://127.0.0.1") else
                ["finalUrl 不是本机测试页：%r" % r.get("finalUrl")])

        def v_get_text(args, needle=None):
            def check(r):
                problems = req(r, [("text", is_str, ""), ("total", is_int, ""),
                                   ("truncated", is_bool, ""), ("url", is_str, ""),
                                   ("title", is_str, "")])
                if needle and needle not in (r.get("text") or ""):
                    problems.append("text 不含期望内容 %r（前 120 字：%r）"
                                    % (needle, (r.get("text") or "")[:120]))
                return problems
            return check

        def v_get_tree(args):
            def check(r):
                problems = req(r, [("tree", is_str, ""), ("total", is_int, ""),
                                   ("truncated", is_bool, ""), ("url", is_str, "")])
                if "ref_" not in (r.get("tree") or ""):
                    problems.append("tree 中未出现 ref_（前 200 字：%r）" % (r.get("tree") or "")[:200])
                return problems
            return check

        def v_click(args):
            def check(r):
                problems = req(r, [("ref", is_str, ""), ("tag", is_str, ""), ("text", is_str, "")])
                if r.get("ref") != args.get("ref"):
                    problems.append("result.ref 与请求不一致：%r != %r" % (r.get("ref"), args.get("ref")))
                return problems
            return check

        def v_type(args):
            def check(r):
                problems = req(r, [("ref", is_str, ""), ("tag", is_str, ""), ("length", is_int, "")])
                if r.get("ref") != args.get("ref"):
                    problems.append("result.ref 与请求不一致：%r != %r" % (r.get("ref"), args.get("ref")))
                if isinstance(r.get("length"), int) and r.get("length") != len(args.get("text", "")):
                    problems.append("result.length=%s 与输入长度 %d 不一致"
                                    % (r.get("length"), len(args.get("text", ""))))
                return problems
            return check

        def v_tabs(args):
            def check(r):
                problems = req(r, [("tabs", is_list, ""), ("total", is_int, "")])
                tabs = r.get("tabs")
                if isinstance(tabs, list):
                    if len(tabs) > 50:
                        problems.append("tabs 超过 50 条：%d" % len(tabs))
                    if tabs:
                        one = tabs[0]
                        problems.extend(req(one, [("id", is_int, ""), ("title", is_str, ""),
                                                  ("url", is_str, ""), ("active", is_bool, ""),
                                                  ("windowId", is_int, "")]))
                return problems
            return check

        def v_select_tab(args):
            def check(r):
                problems = req(r, [("active", is_bool, ""), ("tabId", is_int, "")])
                if r.get("active") is not True:
                    problems.append("result.active 不是 true")
                if r.get("tabId") != args.get("tabId"):
                    problems.append("result.tabId 与请求不一致：%r != %r" % (r.get("tabId"), args.get("tabId")))
                return problems
            return check

        def v_network(args):
            def check(r):
                problems = req(r, [("entries", is_list, ""), ("total", is_int, "")])
                entries = r.get("entries")
                if isinstance(entries, list):
                    if len(entries) > 200:
                        problems.append("entries 超过 200 条：%d" % len(entries))
                    if entries:
                        problems.extend(req(entries[0], [("name", is_str, ""), ("initiatorType", is_str, ""),
                                                        ("duration", lambda v: isinstance(v, (int, float)), ""),
                                                        ("transferSize", lambda v: isinstance(v, (int, float)), "")]))
                return problems
            return check

        return {
            "navigate": v_navigate,
            "get_text": v_get_text,
            "get_tree": v_get_tree,
            "click": v_click,
            "type": v_type,
            "tabs": v_tabs,
            "select_tab": v_select_tab,
            "network": v_network,
        }

    # ── 会话主流程 ───────────────────────────────────────────────
    def _session(self, conn):
        try:
            if not self._wait_extension_info(conn):
                return
            self._check_ping()
            ping_thread = threading.Thread(target=self._ping_loop, args=(conn,), daemon=True)
            ping_thread.start()

            self._run_tool_scenario(conn)

            # 传输层汇总用例
            with self.lock:
                violations = list(self.violations)
                unmasked = conn.unmasked_frames
            self.case("transport.single_frame", None, not violations,
                      "未发现分片/二进制/非法 JSON/主动 ping 等违规" if not violations
                      else "；".join("%s: %s" % (v["kind"], v["detail"]) for v in violations[:6]))
            self.case("transport.max_reply_size", None, self.max_reply_bytes <= MSG_MAX,
                      "最大回执 %dB（≤256KB）" % self.max_reply_bytes
                      if self.max_reply_bytes <= MSG_MAX
                      else "最大回执 %dB 超过 256KB" % self.max_reply_bytes)
            self.case("transport.pong_seen", None, self.pong_received > 0,
                      "共收到 %d 个 pong（宿主 5s ping 被正常回应）" % self.pong_received
                      if self.pong_received > 0 else "未收到任何 pong")
            if unmasked:
                self.warning("unmasked_frames", "收到 %d 个未掩码客户端帧（浏览器实现不应如此）" % unmasked)
        except ConnClosed as e:
            self.case("transport.connection", None, False, "连接中断：%s" % e)
        except Exception as e:  # noqa: BLE001
            self.violation("internal", "会话异常：%s" % e)
            self.emit(traceback.format_exc(limit=5))
        finally:
            self.stop_ping.set()
            conn.close(send_close=True)

    def _wait_extension_info(self, conn):
        deadline = time.monotonic() + 15.0
        while time.monotonic() < deadline:
            msg = self.next_text_message(conn, deadline - time.monotonic())
            if msg is None:
                break
            if msg.get("method") == "extensionInfo":
                params = msg.get("params") or {}
                display = params.get("displayName")
                ver = params.get("extensionVersion")
                problems = []
                if display != DEFAULT_DISPLAY_NAME:
                    problems.append("displayName 应为 %r，实际 %r" % (DEFAULT_DISPLAY_NAME, display))
                if ver != DEFAULT_VERSION:
                    problems.append("extensionVersion 应为 %r，实际 %r" % (DEFAULT_VERSION, ver))
                self.info = params
                self.case("protocol.extensionInfo", None, not problems,
                          "displayName=%r extensionVersion=%r ua=%r"
                          % (display, ver, str(params.get("ua", ""))[:80]) if not problems
                          else "；".join(problems))
                return True
            if msg.get("method") in ("log",):
                continue
            if msg.get("method") == "pong":
                continue
            self.warning("unexpected_message", "等待 extensionInfo 时收到：%s"
                         % json.dumps(msg, ensure_ascii=False)[:160])
        self.case("protocol.extensionInfo", None, False, "15s 内未收到 extensionInfo 上报")
        return False

    def _ping_loop(self, conn):
        while not self.stop_ping.wait(5.0):
            if conn.closed:
                return
            try:
                conn.send_text({"method": "ping"})
                with self.lock:
                    self.ping_sent += 1
            except ConnClosed:
                return

    def _run_tool_scenario(self, conn):
        v = self._validators()
        self.emit("开始 9 工具验收（scenario=%s）..." % self.scenario)
        ctx = {"tab_id": None}

        # 1) tabs
        res, _ = self._case_from_invoke("tools.tabs", "tabs", {}, self.reply_timeout,
                                        validator=v["tabs"]({}))
        tabs = ((res.get("reply") or {}).get("result") or {}).get("tabs") if res.get("reply") else None
        if isinstance(tabs, list) and tabs:
            active = None
            for t in tabs:
                if isinstance(t, dict) and t.get("active"):
                    active = t
                    break
            ctx["tab_id"] = (active or tabs[0]).get("id")

        if self.scenario == "readonly":
            self._case_from_invoke("tools.get_text", "get_text", {}, self.reply_timeout,
                                   validator=v["get_text"]({}, needle=None))
            tree_res, _ = self._case_from_invoke("tools.get_tree", "get_tree", {}, self.reply_timeout,
                                                 validator=v["get_tree"]({}))
            self._case_from_invoke("tools.network", "network", {}, self.reply_timeout,
                                   validator=v["network"]({}))
            self._case_from_invoke("tools.select_tab", "select_tab",
                                   {"tabId": ctx["tab_id"]}, self.reply_timeout,
                                   validator=v["select_tab"]({"tabId": ctx["tab_id"]}))
            self._case_from_invoke("tools.close", "close", {"reason": "fake-host-test"},
                                   self.reply_timeout, expect_error="NOT_SUPPORTED")
            self.skipped("tools.navigate", "navigate", "readonly 场景不导航")
            self.skipped("tools.type", "type", "readonly 场景不输入")
            self.skipped("tools.click", "click", "readonly 场景不点击")
            self.skipped("tools.unknown", None, "readonly 场景不发未知 tool")
            return

        # 2) navigate → 本机测试页
        nav_args = {"url": self.page_url}
        nav_res, _ = self._case_from_invoke("tools.navigate", "navigate", nav_args, self.nav_timeout,
                                            validator=v["navigate"](nav_args))
        nav_reply = nav_res.get("reply") or {}
        nav_result = nav_reply.get("result") if isinstance(nav_reply.get("result"), dict) else {}
        nav_tab = nav_result.get("tabId")
        if isinstance(nav_tab, int):
            ctx["tab_id"] = nav_tab

        # 3) get_text（测试页标记）
        text_res, _ = self._case_from_invoke("tools.get_text", "get_text", {}, self.reply_timeout,
                                             validator=v["get_text"]({}, needle="FAKE-HOST-MARKER"))

        # 4) get_tree（ref 机制 + 提取 input/button ref）
        tree_res, _ = self._case_from_invoke("tools.get_tree", "get_tree", {}, self.reply_timeout,
                                             validator=v["get_tree"]({}))
        tree_text = ""
        tree_reply = tree_res.get("reply") or {}
        if isinstance(tree_reply.get("result"), dict):
            tree_text = tree_reply["result"].get("tree") or ""
        refs = self._extract_refs(tree_text)
        if refs.get("input") is None or refs.get("button") is None:
            self.case("tools.ref_discovery", None, False,
                      "未从 tree 中解析出 input/button 的 ref（input=%r button=%r；tree 前 300 字：%r）"
                      % (refs.get("input"), refs.get("button"), tree_text[:300]))
            self.skipped("tools.type", "type", "缺少 input ref，无法验证 type")
            self.skipped("tools.click", "click", "缺少 button ref，无法验证 click")
        else:
            self.case("tools.ref_discovery", None, True,
                      "input=%s button=%s" % (refs.get("input"), refs.get("button")))
            # 5) type
            type_args = {"ref": refs["input"], "text": "hello-dshm-test"}
            self._case_from_invoke("tools.type", "type", type_args, self.reply_timeout,
                                   validator=v["type"](type_args))
            # 6) click
            click_args = {"ref": refs["button"]}
            self._case_from_invoke("tools.click", "click", click_args, self.reply_timeout,
                                   validator=v["click"](click_args))
            # 7) get_text 验证点击副作用（页面 onclick 把 #out 改成 clicked-ok）
            self._case_from_invoke("tools.get_text_after_click", "get_text", {}, self.reply_timeout,
                                   validator=v["get_text"]({}, needle="clicked-ok"))

        # 8) network
        self._case_from_invoke("tools.network", "network", {}, self.reply_timeout,
                               validator=v["network"]({}))
        # 9) select_tab
        if isinstance(ctx.get("tab_id"), int):
            self._case_from_invoke("tools.select_tab", "select_tab",
                                   {"tabId": ctx["tab_id"]}, self.reply_timeout,
                                   validator=v["select_tab"]({"tabId": ctx["tab_id"]}))
        else:
            self.skipped("tools.select_tab", "select_tab", "没有可用 tabId")
        # 10) close：必须失败 NOT_SUPPORTED
        self._case_from_invoke("tools.close", "close", {"reason": "fake-host-test"},
                               self.reply_timeout, expect_error="NOT_SUPPORTED")
        # 11) 未知 tool → UNKNOWN_TOOL（额外，不属于 9 工具）
        self._case_from_invoke("tools.unknown", "fake_host_unknown_tool", {}, self.reply_timeout,
                               expect_error="UNKNOWN_TOOL")

    @staticmethod
    def _extract_refs(tree_text):
        refs = {"input": None, "button": None, "link": None}
        for line in tree_text.split("\n"):
            m = re.search(r"\b(ref_\d+)\b", line)
            if not m:
                continue
            ref = m.group(1)
            low = line.lower()
            if refs["input"] is None and re.search(r"\binput\b", low):
                refs["input"] = ref
            elif refs["button"] is None and re.search(r"\bbutton\b", low):
                refs["button"] = ref
            elif refs["link"] is None and re.search(r"\ba\b", low):
                refs["link"] = ref
        if refs["input"] is None and "type here" in tree_text.lower():
            for line in tree_text.split("\n"):
                if "type here" in line.lower():
                    m = re.search(r"\b(ref_\d+)\b", line)
                    if m:
                        refs["input"] = m.group(1)
                        break
        return refs

    # ── 报告 ─────────────────────────────────────────────────────
    def build_report(self):
        duration = (time.monotonic() - self.started_at) * 1000.0
        with self.lock:
            cases = list(self.cases)
            violations = list(self.violations)
            warnings = list(self.warnings)
            logs = list(self.logs[-20:])
            ping_sent = self.ping_sent
            pong_received = self.pong_received
            stats = {
                "framesReceived": self.frames_received,
                "textMessages": self.text_messages,
                "invalidJson": self.invalid_json,
                "pingSent": ping_sent,
                "pongReceived": pong_received,
                "maxReplyBytes": self.max_reply_bytes,
                "pageServed": self.page_served,
                "bytesSent": self.conn.bytes_sent if self.conn else 0,
                "bytesReceived": self.conn.bytes_received if self.conn else 0,
            }
        total = len(cases)
        passed = len([c for c in cases if c["ok"] and not c.get("skipped")])
        failed = len([c for c in cases if not c["ok"]])
        skipped = len([c for c in cases if c.get("skipped")])

        if self.fatal and "用户中断" in self.fatal:
            exit_code = 130
            ok = False
        elif self.fatal:
            exit_code = 2
            ok = False
        elif not self.ws_started.is_set():
            exit_code = 3
            ok = False
        elif failed or violations:
            exit_code = 1
            ok = False
        else:
            exit_code = 0
            ok = True

        hints = []
        if not self.ws_started.is_set():
            hints = [
                "扩展没有连上 19490：确认扩展 options 里 WS 地址已改成 ws://127.0.0.1:19490/browser-bridge 并保存",
                "确认扩展已重新加载（chrome://extensions 里点刷新）且 service worker 处于活动状态",
                "确认 19490 没有被其它进程占用、本脚本仍在运行",
                "测完记得把 WS 地址改回 ws://127.0.0.1:19390/browser-bridge",
            ]
        elif failed:
            failed_names = [c["name"] for c in cases if not c["ok"]]
            hints.append("失败用例：%s；先看每条 detail，必要时在扩展 popup 里点自测/重连再跑一次" % ", ".join(failed_names))
            if any("extensionInfo" in c["name"] for c in cases if not c["ok"]):
                hints.append("extensionInfo 失败：确认扩展确实引用 selftest.js 的 v0.4.0 版本并已重载")
            if any(c["name"].startswith("tools.navigate") for c in cases if not c["ok"]):
                hints.append("navigate 失败：确认扩展已获得 tabs/scripting/host_permissions 权限")
        hints.append("测完把扩展 options 的 WS 地址改回 ws://127.0.0.1:19390/browser-bridge")

        return {
            "tool": "fake_host.py",
            "toolVersion": TOOL_VERSION,
            "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
            "host": "%s:%d" % (self.host, self.port),
            "wsPath": DEFAULT_PATH,
            "pageUrl": self.page_url,
            "scenario": self.scenario,
            "tokenSeen": ("***" if self.token_seen else "<空>") if self.token_seen is not None else None,
            "extensionInfo": self.info,
            "ok": ok,
            "exitCode": exit_code,
            "durationMs": round(duration, 1),
            "summary": {"total": total, "passed": passed, "failed": failed, "skipped": skipped},
            "stats": stats,
            "cases": cases,
            "violations": violations,
            "warnings": warnings,
            "logs": logs,
            "fatal": self.fatal,
            "hints": hints,
            "instructions": INSTRUCTIONS,
        }


def build_arg_parser():
    ap = argparse.ArgumentParser(
        description="假 DSHM 宿主桥：验证浏览器扩展 v0.4.0 的协议与 9 个工具（Python stdlib，无第三方依赖）",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="示例：\n  python3 fake_host.py\n  python3 fake_host.py --scenario readonly\n  python3 fake_host.py --port 19490 --connect-timeout 180 --json-out report.json",
    )
    ap.add_argument("--host", default=DEFAULT_HOST, help="监听地址（默认 127.0.0.1）")
    ap.add_argument("--port", type=int, default=DEFAULT_PORT, help="监听端口（默认 19490）")
    ap.add_argument("--scenario", choices=["full", "readonly"], default="full",
                    help="full=9 工具全量（含 navigate/type/click）；readonly=只读巡检")
    ap.add_argument("--reply-timeout", type=float, default=12.0, help="普通工具回执超时秒（默认 12）")
    ap.add_argument("--nav-timeout", type=float, default=20.0, help="navigate 回执超时秒（默认 20）")
    ap.add_argument("--connect-timeout", type=float, default=120.0,
                    help="等待扩展连接秒数（默认 120，够你改 options）")
    ap.add_argument("--total-timeout", type=float, default=300.0, help="整体最长运行秒数（默认 300）")
    ap.add_argument("--strict-token", default=None,
                    help="严格校验 token（默认放宽，任何 token 都接受；如需可传 dshm-browser-beta）")
    ap.add_argument("--json-out", default=None, help="把 JSON 报告同时写入该文件")
    ap.add_argument("--quiet", action="store_true", help="不打印过程日志（只输出最终 JSON）")
    return ap


def main(argv=None):
    args = build_arg_parser().parse_args(argv)
    if not args.quiet:
        print("fake_host.py — 假 DSHM 宿主桥（扩展验收用）", file=sys.stderr)
    host = FakeHost(
        host=args.host,
        port=args.port,
        scenario=args.scenario,
        reply_timeout=args.reply_timeout,
        nav_timeout=args.nav_timeout,
        connect_timeout=args.connect_timeout,
        total_timeout=args.total_timeout,
        strict_token=args.strict_token,
        quiet=args.quiet,
    )
    try:
        report = host.run()
    except KeyboardInterrupt:
        report = host.build_report()
        report["fatal"] = report.get("fatal") or "用户中断（KeyboardInterrupt）"
        report["ok"] = False
        report["exitCode"] = 130
    text = json.dumps(report, ensure_ascii=False, indent=2)
    if args.json_out:
        try:
            with open(args.json_out, "w", encoding="utf-8") as f:
                f.write(text + "\n")
        except OSError as e:
            print("无法写入 --json-out：%s" % e, file=sys.stderr)
    print(text)
    if not args.quiet:
        s = report["summary"]
        print("\n" + "=" * 72, file=sys.stderr)
        print("fake_host.py 结果：%s  passed=%d failed=%d skipped=%d  exit=%d  (%.1fms)"
              % ("PASS" if report["ok"] else "FAIL", s["passed"], s["failed"], s["skipped"],
                 report["exitCode"], report["durationMs"]), file=sys.stderr)
        if report.get("violations"):
            print("协议违规 %d 条：%s" % (len(report["violations"]),
                  "; ".join(v["kind"] for v in report["violations"][:8])), file=sys.stderr)
        for c in report["cases"]:
            if not c["ok"]:
                print("  FAIL %s: %s" % (c["name"], c["detail"]), file=sys.stderr)
        for h in report.get("hints", []):
            print("  · " + h, file=sys.stderr)
        print("记得测完把扩展 options 的 WS 地址改回 ws://127.0.0.1:19390/browser-bridge", file=sys.stderr)
        print("=" * 72, file=sys.stderr)
    return report["exitCode"]


if __name__ == "__main__":
    sys.exit(main())
