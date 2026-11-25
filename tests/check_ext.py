#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""check_ext.py — DSHM Browser Extension v0.4.0 静态检查（Python stdlib）

检查对象（默认本脚本所在目录的上一级 = 仓库根，即 manifest.json 所在目录）：
  manifest.json / background.js / selftest.js / popup.* / options.* / README.md

检查内容（对应规格 §9.1）：
  1. manifest.json 合法 JSON + 必需字段（MV3、module、权限、options_ui 等）
  2. background.js 词法级检查：括号/字符串/注释/模板/正则配对
  3. 禁用 API：eval( / new Function / innerHTML 赋值 / 动态 import( → error
  4. 协议字段：extensionInfo、tools/invoke、pong、result、error:{code,message}、单帧 JSON.stringify
  5. 错误码全集与规格 §4 的 14 个完全一致
  6. 大小限制常量 100KB / 200KB / 256KB（含发送前 256KB 检查）
  7. 9 个 tool 名齐全（优先在 runTool 分发函数体内核对）
  8. token 默认值只出现一次（不重复硬编码）
  9. selftest.js 可加载性：export run / runAsync、纯逻辑、无 chrome/网络访问

输出：stdout 一个 JSON 报告；stdout 之外给人类摘要（--quiet 可关）。
退出码：0 = 无 error；1 = 有 error；2 = 无法开始检查（扩展目录/manifest 缺失或 JSON 非法）。
用法：
  python3 check_ext.py [--ext-dir DIR] [--json-out FILE] [--quiet]
"""

import argparse
import ast
import hashlib
import json
import os
import re
import string
import sys
import time

TOOL_VERSION = "1.0"

EXPECTED_TOOLS = [
    "navigate", "get_text", "get_tree", "click", "type",
    "tabs", "select_tab", "network", "close",
]

EXPECTED_ERROR_CODES = [
    "BAD_ARG", "NO_ACTIVE_TAB", "RESTRICTED_PAGE", "NO_ELEMENT", "REF_EXPIRED",
    "NOT_VISIBLE", "NAV_TIMEOUT", "LOAD_FAILED", "TYPE_UNSUPPORTED", "TIMEOUT",
    "NOT_SUPPORTED", "TOO_LARGE", "UNKNOWN_TOOL", "INTERNAL",
]

EXPECTED_LIMITS = {
    "TEXT_MAX": 100 * 1024,
    "TREE_MAX": 200 * 1024,
    "MSG_MAX": 256 * 1024,
    "TABS_MAX": 50,
    "NET_MAX": 200,
}

LIMIT_ALIASES = {
    "TEXT_MAX": ["TEXT_MAX", "MAX_TEXT", "TEXT_LIMIT"],
    "TREE_MAX": ["TREE_MAX", "MAX_TREE", "TREE_LIMIT"],
    "MSG_MAX": ["MSG_MAX", "MAX_MSG", "MAX_MESSAGE", "MESSAGE_MAX", "MAX_MESSAGE_BYTES"],
    "TABS_MAX": ["TABS_MAX", "MAX_TABS"],
    "NET_MAX": ["NET_MAX", "MAX_NET", "MAX_NETWORK"],
}

DEFAULT_TOKEN = "dshm-browser-beta"
DEFAULT_DISPLAY_NAME = "DSHM Local Bridge"
JS_EXTS = (".js",)

IDENT_START = set(string.ascii_letters + "_$")
IDENT_CONT = IDENT_START | set(string.digits)

KEYWORDS_BEFORE_REGEX = {
    "return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw",
    "case", "do", "else", "yield", "await", "if", "while", "for", "switch", "with",
}

MULTI_OPS = [
    "...", ">>>=", "===", "!==", ">>>", "**=", "&&=", "||=", "??=", "<<=", ">>=",
    "=>", "==", "!=", "<=", ">=", "&&", "||", "??", "?.", "++", "--",
    "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "<<", ">>", "**",
]

SINGLE_PUNCT = set("()[]{},;:+-*/%<>=!&|?^~.")

REGEX_ALLOWED_PREV_PUNCT = set("=([{,;:!&|?+-*%^<>~") | {
    "=>", "==", "===", "!=", "!==", "<=", ">=", "&&", "||", "??",
    "<<", ">>", ">>>", "**", "+=", "-=", "*=", "/=", "%=", "&=", "|=",
    "^=", "<<=", ">>=", ">>>=", "&&=", "||=", "??=", "**=",
}

BRACKET_PAIRS = {"(": ")", "[": "]", "{": "}"}

# 规格 §6 硬性禁止（在"代码掩码文本"上扫描，注释/字符串里的同名字样不算）
BANNED_PATTERNS = [
    (r"\beval\s*\(", "eval("),
    (r"\bnew\s+Function\s*\(", "new Function"),
    (r"\.innerHTML\s*=", "innerHTML 赋值"),
    (r"\bimport\s*\(", "动态 import("),
]

EXTRA_WARNING_PATTERNS = [
    (r"\.outerHTML\s*=", "outerHTML 赋值"),
    (r"\binsertAdjacentHTML\s*\(", "insertAdjacentHTML("),
    (r"\bdocument\.write\s*\(", "document.write("),
]

NON_CODE_CONSTANTS = {
    "TEXT_MAX", "TREE_MAX", "MSG_MAX", "TABS_MAX", "NET_MAX", "DEFAULT_WS",
    "DEFAULT_TOKEN", "WS_URL", "VERSION", "TOOL_VERSION", "DSHM", "DSHM_LOCAL_BRIDGE",
    "UA", "USER_AGENT", "JSON", "UTF8", "ERROR", "OK", "TRUE", "FALSE",
}

ALLOWED_NUM_NODES = (
    ast.Expression, ast.BinOp, ast.Constant, ast.Add, ast.Sub, ast.Mult,
    ast.Div, ast.FloorDiv, ast.Mod, ast.Pow, ast.USub, ast.UAdd,
)


# ─────────────────────────────────────────────────────────────
# JS 词法器（只追求词法配对，不做语义解析）
# ─────────────────────────────────────────────────────────────
class JsLexer:
    """轻量 JS 词法器：产出 tokens（ident/string/number/regex/template/punct/other）、
    错误列表、以及把注释与字符串/模板/正则内容替换为空格（保留换行）的 code 掩码文本。"""

    def __init__(self, src):
        self.src = src
        self.n = len(src)
        self.i = 0
        self.line = 1
        self.masked = list(src)
        self.tokens = []
        self.errors = []

    # -- 基础移动/掩码 ------------------------------------------------
    def _adv(self, k=1):
        for _ in range(k):
            if self.i < self.n:
                if self.src[self.i] == "\n":
                    self.line += 1
                self.i += 1

    def _mask(self, a, b):
        for k in range(a, min(b, self.n)):
            if self.masked[k] != "\n":
                self.masked[k] = " "

    def _emit(self, kind, value, line, pos):
        self.tokens.append({"kind": kind, "value": value, "line": line, "pos": pos})

    # -- 主入口 ------------------------------------------------------
    def run(self):
        self._scan_code(stop_on_brace=False)
        return {
            "tokens": self.tokens,
            "errors": self.errors,
            "code": "".join(self.masked),
        }

    # -- 扫描代码区（stop_on_brace=True 时用于模板 ${...} 表达式） -----
    def _scan_code(self, stop_on_brace):
        depth = 0
        while self.i < self.n:
            ch = self.src[self.i]
            nxt = self.src[self.i + 1] if self.i + 1 < self.n else ""

            if ch in " \t\r\n":
                self._adv()
                continue

            # 行注释
            if ch == "/" and nxt == "/":
                start = self.i
                self._adv(2)
                while self.i < self.n and self.src[self.i] != "\n":
                    self._adv()
                self._mask(start, self.i)
                continue

            # 块注释
            if ch == "/" and nxt == "*":
                start = self.i
                end = self.src.find("*/", self.i + 2)
                if end < 0:
                    self.errors.append({"line": self.line, "message": "块注释未闭合（缺少 */）"})
                    self._adv(self.n - self.i)
                    self._mask(start, self.n)
                    continue
                self._adv(end + 2 - self.i)
                self._mask(start, self.i)
                continue

            if ch in ("'", '"'):
                self._scan_string(ch)
                continue
            if ch == "`":
                self._scan_template()
                continue

            # 模板表达式的收尾 }
            if ch == "}" and stop_on_brace and depth == 0:
                line = self.line
                pos = self.i
                self._adv()
                self._emit("punct", "}", line, pos)
                return

            if ch.isdigit() or (ch == "." and nxt.isdigit()):
                self._scan_number()
                continue

            if ch in IDENT_START:
                self._scan_ident()
                continue

            if ch == "/":
                if self._regex_allowed():
                    self._scan_regex()
                else:
                    line, pos = self.line, self.i
                    self._adv()
                    self._emit("punct", "/", line, pos)
                continue

            op = self._match_operator()
            if op:
                if op == "{":
                    depth += 1
                elif op == "}":
                    depth = max(0, depth - 1)
                line, pos = self.line, self.i
                self._adv(len(op))
                self._emit("punct", op, line, pos)
                continue

            # 未知字符（如孤立反斜杠）：记为 other，不抛错
            line, pos = self.line, self.i
            self._adv()
            self._emit("other", ch, line, pos)

    def _match_operator(self):
        for op in MULTI_OPS:
            if self.src.startswith(op, self.i):
                return op
        ch = self.src[self.i]
        if ch in SINGLE_PUNCT:
            return ch
        return None

    def _regex_allowed(self):
        if not self.tokens:
            return True
        prev = self.tokens[-1]
        if prev["kind"] == "ident":
            return prev["value"] in KEYWORDS_BEFORE_REGEX
        if prev["kind"] == "punct":
            return prev["value"] in REGEX_ALLOWED_PREV_PUNCT
        return False

    # -- 字符串 ------------------------------------------------------
    def _scan_string(self, quote):
        line, start = self.line, self.i
        self._adv()
        chars = []
        closed = False
        while self.i < self.n:
            ch = self.src[self.i]
            if ch == "\\" and self.i + 1 < self.n:
                esc = self.src[self.i + 1]
                simple = {"n": "\n", "t": "\t", "r": "\r", "b": "\b", "f": "\f", "v": "\v", "0": "\0"}
                if esc in simple:
                    chars.append(simple[esc])
                    self._adv(2)
                elif esc == "u" and self.i + 5 < self.n:
                    hexs = self.src[self.i + 2:self.i + 6]
                    try:
                        chars.append(chr(int(hexs, 16)))
                        self._adv(6)
                    except ValueError:
                        chars.append(esc)
                        self._adv(2)
                elif esc == "x" and self.i + 3 < self.n:
                    hexs = self.src[self.i + 2:self.i + 4]
                    try:
                        chars.append(chr(int(hexs, 16)))
                        self._adv(4)
                    except ValueError:
                        chars.append(esc)
                        self._adv(2)
                else:
                    chars.append(esc)
                    self._adv(2)
                continue
            if ch == quote:
                self._adv()
                closed = True
                break
            if ch == "\n":
                break
            chars.append(ch)
            self._adv()
        if not closed:
            self.errors.append({"line": line, "message": "字符串未闭合"})
        else:
            self._mask(start, self.i)
            self._emit("string", "".join(chars), line, start)
            return
        self._mask(start, self.i)
        self._emit("string", "".join(chars), line, start)

    # -- 模板字符串 --------------------------------------------------
    def _scan_template(self):
        line, start = self.line, self.i
        self._adv()
        pieces = []
        closed = False
        while self.i < self.n:
            ch = self.src[self.i]
            if ch == "\\" and self.i + 1 < self.n:
                pieces.append("?")
                self._adv(2)
                continue
            if ch == "`":
                self._adv()
                closed = True
                break
            if ch == "$" and self.i + 1 < self.n and self.src[self.i + 1] == "{":
                self._adv(2)
                self._emit("punct", "{", self.line, self.i - 2)
                self._scan_code(stop_on_brace=True)
                pieces.append("${}")
                continue
            pieces.append("\n" if ch == "\n" else ch)
            self._adv()
        if not closed:
            self.errors.append({"line": line, "message": "模板字符串未闭合"})
        self._mask(start, self.i)
        text = "".join(pieces)
        static = None if "${}" in text else text
        self._emit("template", static if static is not None else "", line, start)

    # -- 数字 --------------------------------------------------------
    def _scan_number(self):
        line, start = self.line, self.i
        m = re.match(
            r"0[xX][0-9a-fA-F]+|0[oO][0-7]+|0[bB][01]+|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?[n]?",
            self.src[self.i:],
        )
        if not m:
            self._adv()
            return
        self._adv(len(m.group(0)))
        self._emit("number", m.group(0), line, start)

    # -- 标识符 ------------------------------------------------------
    def _scan_ident(self):
        line, start = self.line, self.i
        while self.i < self.n and self.src[self.i] in IDENT_CONT:
            self._adv()
        self._emit("ident", self.src[start:self.i], line, start)

    # -- 正则字面量 --------------------------------------------------
    def _scan_regex(self):
        line, start = self.line, self.i
        self._adv()  # 跳过 /
        in_class = False
        closed = False
        while self.i < self.n:
            ch = self.src[self.i]
            if ch == "\\" and self.i + 1 < self.n:
                self._adv(2)
                continue
            if ch == "\n":
                break
            if ch == "[":
                in_class = True
            elif ch == "]":
                in_class = False
            elif ch == "/" and not in_class:
                self._adv()
                while self.i < self.n and self.src[self.i] in IDENT_CONT:
                    self._adv()
                closed = True
                break
            self._adv()
        if not closed:
            self.errors.append({"line": line, "message": "正则字面量未闭合"})
        self._mask(start, self.i)
        self._emit("regex", self.src[start:self.i], line, start)


def build_bracket_errors(tokens):
    stack = []
    errors = []
    for tok in tokens:
        if tok["kind"] != "punct":
            continue
        val = tok["value"]
        if val in BRACKET_PAIRS:
            stack.append(tok)
        elif val in (")", "]", "}"):
            if not stack:
                errors.append({"line": tok["line"], "message": "多余的右括号 %r" % val})
                continue
            open_tok = stack[-1]
            if BRACKET_PAIRS[open_tok["value"]] != val:
                errors.append({
                    "line": tok["line"],
                    "message": "括号不配对：第 %d 行的 %r 对第 %d 行的 %r"
                               % (open_tok["line"], open_tok["value"], tok["line"], val),
                })
            stack.pop()
    for tok in stack:
        errors.append({"line": tok["line"], "message": "未闭合的左括号 %r" % tok["value"]})
    return errors


def eval_js_number(expr):
    """安全求值形如 `256 * 1024` / `262144` / `0.25*1024*1024` 的常量表达式。"""
    cleaned = re.sub(r"/\*.*?\*/", " ", expr, flags=re.S)
    cleaned = re.sub(r"//[^\n]*", " ", cleaned)
    cleaned = cleaned.strip()
    if not cleaned or not re.fullmatch(r"[0-9\s+\-*/().%]+", cleaned):
        return None
    try:
        tree = ast.parse(cleaned, mode="eval")
    except SyntaxError:
        return None
    for node in ast.walk(tree):
        if not isinstance(node, ALLOWED_NUM_NODES):
            return None
    try:
        return float(eval(compile(tree, "<const>", "eval"), {"__builtins__": {}}, {}))
    except Exception:  # noqa: BLE001
        return None


# ─────────────────────────────────────────────────────────────
# 检查器
# ─────────────────────────────────────────────────────────────
class Checker:
    def __init__(self, ext_dir):
        self.ext_dir = os.path.abspath(ext_dir)
        self.records = []
        self.fatal = []
        self.files = {}
        self.sources = {}
        self.lexed = {}
        self.metrics = {}

    # -- 记录 --------------------------------------------------------
    def rec(self, cid, ok, message, severity="error", evidence=None):
        self.records.append({
            "id": cid,
            "ok": bool(ok),
            "severity": severity,
            "message": message,
            "evidence": list(evidence or []),
        })

    def err(self, cid, message, evidence=None):
        self.rec(cid, False, message, "error", evidence)

    def ok(self, cid, message, evidence=None):
        self.rec(cid, True, message, "info", evidence)

    def warn(self, cid, message, evidence=None):
        self.rec(cid, True, message, "warning", evidence)

    # -- 文件读写 ----------------------------------------------------
    def load(self, rel):
        path = os.path.join(self.ext_dir, rel)
        if not os.path.isfile(path):
            return None
        try:
            with open(path, "rb") as f:
                raw = f.read()
        except OSError as e:
            self.err("files." + rel, "读取失败：%s" % e)
            return None
        text = raw.decode("utf-8", "replace")
        self.files[rel] = {
            "path": path,
            "bytes": len(raw),
            "lines": text.count("\n") + 1,
            "sha256": hashlib.sha256(raw).hexdigest()[:16],
        }
        self.sources[rel] = text
        return text

    def lex(self, rel):
        if rel in self.lexed:
            return self.lexed[rel]
        src = self.sources.get(rel)
        if src is None:
            text = self.load(rel)
            if text is None:
                return None
            src = text
        lex = JsLexer(src)
        out = lex.run()
        out["errors"] = list(out["errors"]) + build_bracket_errors(out["tokens"])
        self.lexed[rel] = out
        return out

    # -- 便捷查询 ----------------------------------------------------
    def string_values(self, rel):
        lex = self.lexed.get(rel) or {}
        return [t["value"] for t in lex.get("tokens", []) if t["kind"] == "string"]

    def ident_values(self, rel):
        lex = self.lexed.get(rel) or {}
        return [t["value"] for t in lex.get("tokens", []) if t["kind"] == "ident"]

    def has_value(self, rel, value):
        lex = self.lexed.get(rel) or {}
        for t in lex.get("tokens", []):
            if t["kind"] in ("string", "ident", "template") and t["value"] == value:
                return True
        return False

    def code(self, rel):
        lex = self.lexed.get(rel) or {}
        return lex.get("code", "")

    def line_of(self, rel, pos):
        text = self.code(rel)
        return text.count("\n", 0, pos) + 1

    # ── 1. 文件存在性 ─────────────────────────────────────────────
    def check_files(self):
        required = [
            ("background.js", "error"),
            ("manifest.json", "error"),
            ("selftest.js", "error"),
            ("popup.html", "error"),
            ("popup.js", "error"),
            ("options.html", "error"),
            ("options.js", "error"),
            ("README.md", "warning"),
        ]
        for rel, sev in required:
            path = os.path.join(self.ext_dir, rel)
            if not os.path.isfile(path):
                if sev == "error":
                    self.err("files." + rel, "缺少文件 %s（规格 §1 要求）" % rel)
                else:
                    self.warn("files." + rel, "缺少文件 %s（规格 §1 要求，建议补齐）" % rel)
            else:
                self.load(rel)
                self.ok("files." + rel, "存在 %s" % rel)

        if not os.path.isfile(os.path.join(self.ext_dir, "background.js")):
            self.fatal.append("background.js 不存在，无法继续")
        if not os.path.isfile(os.path.join(self.ext_dir, "manifest.json")):
            self.fatal.append("manifest.json 不存在，无法继续")

    # ── 2. manifest.json ─────────────────────────────────────────
    def check_manifest(self):
        rel = "manifest.json"
        text = self.sources.get(rel) or self.load(rel)
        if text is None:
            self.err("manifest.parse", "manifest.json 缺失或不可读")
            return
        try:
            m = json.loads(text)
        except json.JSONDecodeError as e:
            self.err("manifest.parse", "manifest.json 不是合法 JSON：%s（行 %d 列 %d）" % (e.msg, e.lineno, e.colno))
            self.fatal.append("manifest.json 非法，无法继续")
            return
        if not isinstance(m, dict):
            self.err("manifest.parse", "manifest.json 顶层不是对象")
            self.fatal.append("manifest.json 顶层非对象")
            return
        self.ok("manifest.parse", "manifest.json 合法 JSON")

        # 基础字段
        if m.get("manifest_version") == 3:
            self.ok("manifest.manifest_version", "manifest_version = 3")
        else:
            self.err("manifest.manifest_version", "manifest_version 应为 3，实际 %r" % (m.get("manifest_version"),))

        version = str(m.get("version", ""))
        if version == "0.4.0":
            self.ok("manifest.version", "version = 0.4.0")
        else:
            self.err("manifest.version", "version 应为 0.4.0，实际 %r（尚未完成或版本不符）" % version)

        name = str(m.get("name", ""))
        if name:
            self.ok("manifest.name", "name = %r" % name)
        else:
            self.err("manifest.name", "缺少 name")

        bg = m.get("background") or {}
        if not isinstance(bg, dict):
            bg = {}
        if bg.get("service_worker") == "background.js":
            self.ok("manifest.background.service_worker", "background.service_worker = background.js")
        else:
            self.err("manifest.background.service_worker",
                     "background.service_worker 应为 background.js，实际 %r" % (bg.get("service_worker"),))
        if bg.get("type") == "module":
            self.ok("manifest.background.type", "background.type = module（可 import selftest.js）")
        else:
            self.err("manifest.background.type",
                     "background.type 必须为 module（规格 §1 约定），实际 %r" % (bg.get("type"),))

        perms = m.get("permissions") or []
        perms = perms if isinstance(perms, list) else []
        need_perms = ["tabs", "scripting", "storage", "alarms"]
        missing = [p for p in need_perms if p not in perms]
        if missing:
            self.err("manifest.permissions", "permissions 缺少：%s（现有 %s）" % (", ".join(missing), perms))
        else:
            self.ok("manifest.permissions", "permissions 含 tabs/scripting/storage/alarms")

        hosts = m.get("host_permissions") or []
        if isinstance(hosts, list) and "<all_urls>" in hosts:
            self.ok("manifest.host_permissions", "host_permissions 含 <all_urls>")
        else:
            self.err("manifest.host_permissions", "host_permissions 缺少 <all_urls>，实际 %r" % (hosts,))

        action = m.get("action") or {}
        if isinstance(action, dict) and action.get("default_popup"):
            self.ok("manifest.action", "action.default_popup = %s" % action.get("default_popup"))
            popup = str(action.get("default_popup"))
            if not os.path.isfile(os.path.join(self.ext_dir, popup)):
                self.err("manifest.action.popup_exists", "action.default_popup 指向的文件不存在：%s" % popup)
        else:
            self.err("manifest.action", "缺少 action.default_popup")

        opt = m.get("options_ui") or m.get("options_page") or {}
        page = None
        if isinstance(opt, dict):
            page = opt.get("page")
        elif isinstance(opt, str):
            page = opt
        if page:
            self.ok("manifest.options_ui", "options 页面 = %s" % page)
            if not os.path.isfile(os.path.join(self.ext_dir, page)):
                self.err("manifest.options_ui.exists", "options 页面文件不存在：%s" % page)
        else:
            self.err("manifest.options_ui", "缺少 options_ui.page（或 options_page），规格 §7 要求")

        extra = [k for k in m.keys() if k in ("content_scripts", "web_accessible_resources", "externally_connectable")]
        if extra:
            self.warn("manifest.extra_fields", "存在额外字段：%s（确认无远程脚本/外部连接）" % ", ".join(extra))

    # ── 3. 词法配对 ─────────────────────────────────────────────
    def check_lexical(self):
        for rel in ("background.js", "selftest.js", "popup.js", "options.js"):
            if not os.path.isfile(os.path.join(self.ext_dir, rel)):
                continue
            lex = self.lex(rel)
            if lex is None:
                continue
            if lex["errors"]:
                for e in lex["errors"][:20]:
                    self.err("lex." + rel, "%s 词法错误（行 %s）：%s" % (rel, e.get("line"), e.get("message")),
                             ["%s:%s" % (rel, e.get("line"))])
            else:
                self.ok("lex." + rel, "%s 括号/字符串/注释/模板/正则词法配对通过（%d tokens）"
                        % (rel, len(lex["tokens"])))
            self.metrics.setdefault("tokens", {})[rel] = len(lex["tokens"])

    # ── 4. 禁用 API ─────────────────────────────────────────────
    def check_banned(self):
        files = [rel for rel in ("background.js", "selftest.js", "popup.js", "options.js")
                 if rel in self.lexed]
        for rel in files:
            code = self.code(rel)
            for pattern, label in BANNED_PATTERNS:
                for m in re.finditer(pattern, code):
                    line = self.line_of(rel, m.start())
                    self.err("banned." + rel, "%s 使用禁用 API：%s（行 %d）" % (rel, label, line),
                             ["%s:%d" % (rel, line)])
            for pattern, label in EXTRA_WARNING_PATTERNS:
                for m in re.finditer(pattern, code):
                    line = self.line_of(rel, m.start())
                    self.warn("banned_extra." + rel, "%s 使用了高风险 API：%s（行 %d，人工确认）"
                              % (rel, label, line), ["%s:%d" % (rel, line)])
            if rel == "selftest.js":
                for pattern, label in [(r"\bfetch\s*\(", "fetch("),
                                       (r"\bXMLHttpRequest\b", "XMLHttpRequest"),
                                       (r"\bnew\s+WebSocket\s*\(", "new WebSocket("),
                                       (r"\bchrome\.", "chrome API")]:
                    for m in re.finditer(pattern, code):
                        line = self.line_of(rel, m.start())
                        self.err("selftest.pure", "selftest.js 应纯逻辑、不访问网络/chrome，发现 %s（行 %d）"
                                 % (label, line), ["selftest.js:%d" % line])
            if rel in ("popup.js", "options.js"):
                for pattern, label in [(r"\bfetch\s*\(", "fetch("),
                                       (r"\bXMLHttpRequest\b", "XMLHttpRequest"),
                                       (r"navigator\.sendBeacon", "sendBeacon")]:
                    for m in re.finditer(pattern, code):
                        line = self.line_of(rel, m.start())
                        self.warn("remote." + rel, "%s 出现 %s（规格 §6.6 仅允许本机 WS/手动测试连接，请人工确认未发远程请求；行 %d）"
                                  % (rel, label, line), ["%s:%d" % (rel, line)])

    # ── 5. 协议字段 ─────────────────────────────────────────────
    def check_protocol(self):
        rel = "background.js"
        if rel not in self.lexed:
            self.err("protocol.no_bg", "background.js 缺失或不可读，跳过协议检查")
            return
        code = self.code(rel)
        strings = set(self.string_values(rel))

        checks = [
            ("protocol.extensionInfo", "extensionInfo", "必须有 extensionInfo 上报（规格 §2.1）"),
            ("protocol.tools_invoke", "tools/invoke", "必须有 tools/invoke 分发（规格 §2.1）"),
            ("protocol.pong", "pong", "必须回 {method:'pong'}（规格 §2.1）"),
            ("protocol.result", "result", "回执必须有 result 字段（规格 §2.1）"),
            ("protocol.error", "error", "回执必须有 error 字段（规格 §2.1）"),
            ("protocol.code", "code", "错误回执必须有 error.code（规格 §4）"),
            ("protocol.message", "message", "错误回执必须有 error.message（规格 §4）"),
            ("protocol.display_name", DEFAULT_DISPLAY_NAME, "extensionInfo.displayName 应为 %s（规格 §2.1）" % DEFAULT_DISPLAY_NAME),
        ]
        for cid, value, message in checks:
            if self.has_value(rel, value) or (value in ("result", "error", "code", "message") and re.search(r"\b%s\b" % value, code)):
                self.ok(cid, "存在协议字段 %r" % value)
            else:
                self.err(cid, message + "：代码/字符串中未找到 %r" % value)

        # 版本号
        if self.has_value(rel, "0.4.0"):
            self.ok("protocol.version", "存在字符串 0.4.0（extensionVersion）")
        else:
            self.err("protocol.version", "未找到字符串 0.4.0（extensionVersion 应为 0.4.0）")

        # WebSocket 与单帧发送
        if re.search(r"\bnew\s+WebSocket\s*\(", code):
            self.ok("protocol.ws", "存在 new WebSocket(")
        else:
            self.err("protocol.ws", "未找到 new WebSocket(，扩展无法连接宿主桥")

        if "JSON.stringify" in code:
            self.ok("protocol.stringify", "存在 JSON.stringify（单帧发 JSON 文本的前提）")
        else:
            self.err("protocol.stringify", "未找到 JSON.stringify")

        send_calls = list(re.finditer(r"\.send\s*\(", code))
        if not send_calls:
            self.err("protocol.send", "未找到 ws.send( 调用")
        else:
            # 允许"先 JSON.stringify 到变量再 send(变量)"的写法：
            # 收集内容含 JSON.stringify 的函数名，以及其他来源为 JSON.stringify / 该函数的变量名。
            helper_names = set()
            for m in re.finditer(r"function\s+([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{", code):
                body = code[m.end():m.end() + 600]
                if "JSON.stringify" in body:
                    helper_names.add(m.group(1))
            json_vars = set()
            for m in re.finditer(r"(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*([A-Za-z_$][\w$]*)\s*\(", code):
                if m.group(2) in helper_names or m.group(2) == "JSON.stringify":
                    json_vars.add(m.group(1))
            for m in re.finditer(r"(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*JSON\.stringify\s*\(", code):
                json_vars.add(m.group(1))

            helper_call_re = None
            if helper_names:
                helper_call_re = re.compile(r"\b(?:" + "|".join(re.escape(n) for n in helper_names) + r")\s*\(")
            binary_hits = 0
            non_json = 0
            for m in send_calls:
                window = code[m.start():m.start() + 260]
                if re.search(r"\bUint8Array\b|\bArrayBuffer\b|\bBlob\b", window):
                    binary_hits += 1
                    continue
                if "JSON.stringify" in window:
                    continue
                if helper_call_re is not None and helper_call_re.search(window):
                    continue  # serialize()/stringify() 一类封装，函数体已含 JSON.stringify
                arg = re.match(r"\.send\s*\(\s*([A-Za-z_$][\w$]*)\s*\)", window)
                if arg:
                    if arg.group(1) in json_vars:
                        continue
                    back = code[max(0, m.start() - 600):m.start()]
                    if "MSG_MAX" in back or "byteLength" in back:
                        continue  # 低层 send 前已做 256KB/字节预算守卫
                non_json += 1
            if binary_hits:
                self.err("protocol.send_binary", "发现 %d 处疑似二进制帧发送（规格 §2.1 禁止）" % binary_hits)
            if non_json:
                self.warn("protocol.send_non_json",
                          "%d 处 .send() 附近未见 JSON.stringify/其派生变量（需人工确认为单帧文本发送）" % non_json)
            if not binary_hits and not non_json:
                self.ok("protocol.send_frame", "%d 处 .send() 均为 JSON.stringify 单帧文本" % len(send_calls))

        # 事件与重连
        for name, cid in [("onopen", "protocol.onopen"), ("onmessage", "protocol.onmessage"),
                          ("onclose", "protocol.onclose"), ("onerror", "protocol.onerror")]:
            if re.search(r"\b%s\b" % name, code):
                self.ok(cid, "存在 %s" % name)
            else:
                self.warn(cid, "未找到 %s（确认连接生命周期处理完整）" % name)

        backoff = [n for n in ("3000", "6000", "12000", "30000") if n in code]
        if len(backoff) >= 3:
            self.ok("protocol.backoff", "存在指数退避常量 %s" % ",".join(backoff))
        else:
            self.warn("protocol.backoff", "未找到完整退避 3s/6s/12s/30s（命中 %s，建议人工确认）" % backoff)

        if re.search(r"chrome\.alarms", code):
            self.ok("protocol.alarms", "存在 chrome.alarms 兜底重连")
        else:
            self.warn("protocol.alarms", "未找到 chrome.alarms（规格 §2.2 要求 1 分钟兜底）")

        for name, cid in [("onInstalled", "protocol.oninstalled"), ("onStartup", "protocol.onstartup")]:
            if name in code:
                self.ok(cid, "存在 on%s" % name.replace("on", "", 1))
            else:
                self.warn(cid, "未找到 %s（规格 §2.2 要求触发 connect）" % name)

        if "WebSocket.OPEN" in code and "CONNECTING" in code:
            self.ok("protocol.single_connection", "存在 WS OPEN/CONNECTING 单连接守护")
        else:
            self.warn("protocol.single_connection", "未见 WebSocket.OPEN + CONNECTING 判断（单连接守卫）")

        if re.search(r"searchParams\.set", code):
            self.ok("protocol.token_url", "使用 URL/searchParams.set 拼 token（规格 §2.1）")
        else:
            self.warn("protocol.token_url", "未找到 searchParams.set（规格 §2.1 要求不要字符串拼 token）")

        # 内部超时
        timeouts = [n for n in ("10000", "8000") if n in code]
        if len(timeouts) == 2:
            self.ok("protocol.timeouts", "存在内部超时常量 10000/8000")
        else:
            self.warn("protocol.timeouts", "未同时找到 10000/8000 内部超时常量（命中 %s）" % timeouts)

        # ref / tree 机制
        if "data-dshm-ref" in strings:
            self.ok("protocol.ref_attr", "存在 data-dshm-ref 属性（get_tree/click 机制）")
        else:
            self.err("protocol.ref_attr", "未找到 data-dshm-ref 字符串（规格 §3.4 要求）")

        regex_values = [t["value"] for t in self.lexed[rel]["tokens"] if t["kind"] == "regex"]
        has_ref_regex = any("ref_" in v for v in regex_values) or any("ref_" in s for s in strings)
        if has_ref_regex:
            self.ok("protocol.ref_value", "存在 ref_ 相关字符串/正则（ref_N 生成与解析）")
        else:
            self.err("protocol.ref_value", "未找到 ref_ 相关字符串/正则")

        # URL 白名单
        url_ok = (any("https?" in v for v in regex_values)
                  or ("http://" in strings and "https://" in strings)
                  or "https?" in code)
        if url_ok:
            self.ok("protocol.url_whitelist", "存在 http/https 校验（正则或协议前缀判断）")
        else:
            self.err("protocol.url_whitelist", "未找到 http/https 校验（navigate 必须仅允许 http/https）")

        # 受限页判断
        restricted = [s for s in ("chrome://", "chrome-extension://", "about:") if s in strings]
        if not restricted:
            restricted = [v for v in regex_values
                          if any(k in v for k in ("chrome", "edge", "about"))]
        if len(restricted) >= 1:
            self.ok("protocol.restricted_pages", "存在受限页判断（字符串/正则）：%s"
                    % ", ".join(restricted)[:120])
        else:
            self.warn("protocol.restricted_pages", "未发现受限页前缀字符串/正则（navigate 需识别 chrome:// 等）")

        # 256KB 发送前检查
        guard = False
        for key in ("MSG_MAX", "262144", "MAX_MSG", "MAX_MESSAGE"):
            for m in re.finditer(re.escape(key), code):
                window = code[max(0, m.start() - 120):m.start() + 160]
                if re.search(r"[<>]=?", window):
                    guard = True
                    break
            if guard:
                break
        if guard:
            self.ok("protocol.size_guard", "存在 256KB 发送前大小检查（MSG_MAX 比较）")
        else:
            self.err("protocol.size_guard", "未发现发送前 256KB 大小检查（规格 §2.1/§6.4 要求）")

        # 宿主 log 上报
        if re.search(r"method\s*:\s*['\"]log['\"]", code) or ("log" in strings and "method" in code):
            self.ok("protocol.host_log", "存在 method:'log' 上报（规格 §5）")
        else:
            self.warn("protocol.host_log", "未发现 method:'log' 上报（规格 §5 要求关键事件上报）")

        # autoClose：禁止关闭用户标签页
        if re.search(r"chrome\.tabs\.remove|chrome\.windows\.remove", code):
            self.warn("protocol.close_tab", "发现 chrome.tabs.remove/chrome.windows.remove（确认不会误关用户页面）")
        if "NOT_SUPPORTED" in strings:
            self.ok("protocol.close_not_supported", "存在 NOT_SUPPORTED（close 工具必须失败）")

        # ToolError
        if re.search(r"\bclass\s+ToolError\b", code) or ("ToolError" in self.ident_values(rel)):
            self.ok("protocol.toolerror", "存在 ToolError 定义/引用")
        else:
            self.err("protocol.toolerror", "未找到 ToolError（规格 §4 错误模型）")

        # 结构函数
        for name, cid in [("connect", "struct.connect"), ("handleInvoke", "struct.handleInvoke"),
                          ("getActiveTab", "struct.getActiveTab"), ("truncate", "struct.truncate")]:
            if name in self.ident_values(rel):
                self.ok(cid, "存在函数/标识符 %s" % name)
            else:
                self.warn(cid, "未见标识符 %s（规格 §7 建议结构，人工确认）" % name)

        for api, cid in [("chrome.tabs.query", "struct.tabs_query"),
                         ("chrome.scripting.executeScript", "struct.scripting"),
                         ("getEntriesByType", "struct.network")]:
            if api in code:
                self.ok(cid, "存在 %s" % api)
            else:
                self.err(cid, "未找到 %s" % api)

        # 自测接线
        if "./selftest.js" in strings or re.search(r"from\s+['\"]\./selftest\.js['\"]", code):
            self.ok("struct.selftest_import", "background.js import './selftest.js'")
        else:
            self.err("struct.selftest_import", "background.js 未 import './selftest.js'（规格 §7 要求）")
        if "selftest" in strings:
            self.ok("struct.selftest_message", "存在 {type:'selftest'} 消息处理")
        else:
            self.err("struct.selftest_message", "未找到 'selftest' 字符串（popup 自测入口不通）")
        for name in ("state", "reconnect"):
            if name in strings:
                self.ok("struct.msg_" + name, "存在 {type:'%s'} 消息处理" % name)
            else:
                self.warn("struct.msg_" + name, "未找到 '%s' 字符串（popup 按钮可能不通）" % name)

    # ── 6. 错误码全集 ───────────────────────────────────────────
    def _find_ident_region(self, rel, names):
        """返回 (ident 名, 起始 token 下标, 结束 token 下标)：names 中某个标识符后紧跟的 [...] / {...} 区间。"""
        tokens = self.lexed[rel]["tokens"]
        for idx, tok in enumerate(tokens):
            if tok["kind"] == "ident" and tok["value"] in names:
                for j in range(idx + 1, min(idx + 4, len(tokens))):
                    if tokens[j]["kind"] == "punct" and tokens[j]["value"] in ("[", "{"):
                        open_val = tokens[j]["value"]
                        close_val = BRACKET_PAIRS[open_val]
                        depth = 0
                        for k in range(j, len(tokens)):
                            if tokens[k]["kind"] != "punct":
                                continue
                            if tokens[k]["value"] == open_val:
                                depth += 1
                            elif tokens[k]["value"] == close_val:
                                depth -= 1
                                if depth == 0:
                                    return tok["value"], j, k
                        return tok["value"], j, len(tokens) - 1
        return None, None, None

    def check_error_codes(self):
        rel = "background.js"
        if rel not in self.lexed:
            return
        name, start, end = self._find_ident_region(rel, ["ERROR_CODES", "ERROR_CODE", "ERRORS", "ErrorCodes"])
        tokens = self.lexed[rel]["tokens"]
        strings = self.string_values(rel)
        if start is not None:
            region_strings = [t["value"] for t in tokens[start:end + 1] if t["kind"] == "string"]
            region_set = set(region_strings)
            missing = [c for c in EXPECTED_ERROR_CODES if c not in region_set]
            extra = [c for c in region_set if c not in EXPECTED_ERROR_CODES and re.fullmatch(r"[A-Z][A-Z0-9_]{2,}", c or "")]
            if missing:
                self.err("errors.missing", "错误码常量 %s 缺少：%s" % (name, ", ".join(missing)))
            if extra:
                self.err("errors.extra", "错误码常量 %s 含规格外错误码：%s" % (name, ", ".join(extra)))
            if not missing and not extra:
                self.ok("errors.set", "错误码全集与规格 §4 完全一致（14 个）")

            # 使用覆盖（仅定义未使用 → warning）
            counts = {}
            for s in strings:
                if s in EXPECTED_ERROR_CODES:
                    counts[s] = counts.get(s, 0) + 1
            unused = [c for c in EXPECTED_ERROR_CODES if counts.get(c, 0) <= 1]
            if unused:
                self.warn("errors.unused", "以下错误码仅在常量表中出现（未见抛错点）：%s" % ", ".join(unused))
            else:
                self.ok("errors.usage", "14 个错误码均有使用点")
        else:
            self.err("errors.set", "未定位到 ERROR_CODES 常量定义（规格 §4/§7 要求）")
            missing = [c for c in EXPECTED_ERROR_CODES if c not in strings]
            if missing:
                self.err("errors.missing", "以下错误码在背景脚本中完全未出现：%s" % ", ".join(missing))

    # ── 7. 大小限制常量 ─────────────────────────────────────────
    def _find_limit_value(self, rel, key_aliases):
        code = self.code(rel)
        for name in key_aliases:
            pattern = re.compile(r"\b" + re.escape(name) + r"\s*[:=]\s*([^;\n,}]+)")
            for m in pattern.finditer(code):
                expr = m.group(1).strip()
                value = eval_js_number(expr)
                if value is not None:
                    return name, expr, value, m.start()
        return None, None, None, None

    def check_limits(self):
        rel = "background.js"
        if rel not in self.lexed:
            return
        code = self.code(rel)
        found = {}
        for key, expected in EXPECTED_LIMITS.items():
            name, expr, value, pos = self._find_limit_value(rel, LIMIT_ALIASES[key])
            if name is None:
                self.err("limits." + key, "未找到大小常量 %s（规格 §6.4 要求）" % key)
                continue
            found[key] = (name, expr, value)
            if int(round(value)) == expected:
                self.ok("limits." + key, "%s = %s = %d（期望 %d）" % (key, expr.strip(), int(round(value)), expected))
            else:
                self.err("limits." + key, "%s = %s = %s，期望 %d" % (key, expr.strip(), int(round(value)), expected))

        # 兜底：没有命名常量时，至少要能搜到字面量
        literals = {
            "TEXT_MAX": ["102400", "100 * 1024", "100*1024", "0.1 * 1024 * 1024"],
            "TREE_MAX": ["204800", "200 * 1024", "200*1024"],
            "MSG_MAX": ["262144", "256 * 1024", "256*1024", "0.25 * 1024 * 1024"],
        }
        for key, pats in literals.items():
            if key in found:
                continue
            hits = [p for p in pats if p in code]
            if hits:
                self.warn("limits." + key + ".literal", "未见命名常量 %s，但存在字面量 %s（建议命名）" % (key, hits))
            else:
                self.err("limits." + key + ".literal", "既无命名常量也无字面量 %s（%s）" % (key, pats))

        self.metrics["limits"] = {k: v[2] for k, v in found.items()}

    # ── 8. 9 个 tool ────────────────────────────────────────────
    def check_tools(self):
        rel = "background.js"
        if rel not in self.lexed:
            return
        tokens = self.lexed[rel]["tokens"]
        strings = set(self.string_values(rel))
        name, start, end = self._find_ident_region(rel, ["runTool", "dispatchTool", "handleTool", "TOOLS", "TOOL_NAMES"])
        if start is not None:
            region_set = set(t["value"] for t in tokens[start:end + 1]
                             if t["kind"] == "string" and t["value"] in EXPECTED_TOOLS)
            missing = [t for t in EXPECTED_TOOLS if t not in region_set]
            if missing:
                self.err("tools.missing", "分发区域 %s 内缺少 tool：%s" % (name, ", ".join(missing)))
            else:
                self.ok("tools.set", "9 个 tool 在 %s 区域齐全（%s）" % (name, ", ".join(EXPECTED_TOOLS)))
            unknown_strings = set()
            for tok in tokens[start:end + 1]:
                if tok["kind"] == "string" and re.fullmatch(r"[a-z][a-z0-9_]{1,30}", tok["value"] or ""):
                    if tok["value"] not in EXPECTED_TOOLS:
                        unknown_strings.add(tok["value"])
            if unknown_strings:
                self.warn("tools.extra", "分发区域内出现规格外 tool 名（确认是否为未知 tool 分支）：%s"
                          % ", ".join(sorted(unknown_strings)))
        else:
            missing = [t for t in EXPECTED_TOOLS if t not in strings]
            if missing:
                self.err("tools.missing", "未定位分发函数，且以下 tool 名在背景脚本中完全未出现：%s" % ", ".join(missing))
            else:
                self.warn("tools.global_only", "9 个 tool 名全局存在，但未定位到 runTool/TOOLS 分发区域（建议用 switch/映射表）")

    # ── 9. token 默认值只出现一次 ───────────────────────────────
    def check_token(self):
        hits = []
        for rel, text in self.sources.items():
            if not rel.endswith(JS_EXTS):
                continue
            for m in re.finditer(re.escape(DEFAULT_TOKEN), text):
                line = text.count("\n", 0, m.start()) + 1
                hits.append("%s:%d" % (rel, line))
            # manifest/README 不统计
        if not hits:
            self.err("token.missing", "未找到 token 默认值 %r（规格 §2.1 要求代码里作为默认值出现）" % DEFAULT_TOKEN)
        elif len(hits) > 1:
            self.err("token.duplicated", "token 默认值出现 %d 次（规格 §9.1 要求只出现一次）：%s"
                     % (len(hits), ", ".join(hits)), hits)
        else:
            self.ok("token.once", "token 默认值仅出现一次：%s" % hits[0], hits)

        bg = self.code("background.js") if "background.js" in self.lexed else ""
        if "chrome.storage" in bg:
            self.ok("token.storage", "background.js 使用 chrome.storage 读取配置")
        else:
            self.warn("token.storage", "未找到 chrome.storage（token/wsUrl 应存 storage）")

        opt = self.sources.get("options.html")
        if opt is not None:
            if re.search(r"type\s*=\s*['\"]password['\"]", opt, re.I):
                self.ok("options.password", "options.html 的 token 输入为 password")
            else:
                self.err("options.password", "options.html 未发现 type=\"password\"（规格 §6.5 要求）")

    # ── 10. selftest.js 可加载性 ────────────────────────────────
    def check_selftest(self):
        rel = "selftest.js"
        text = self.sources.get(rel)
        if text is None:
            return
        lex = self.lexed.get(rel)
        if lex is not None and not lex["errors"]:
            self.ok("selftest.lex", "selftest.js 词法配对通过")
        code = self.code(rel) if lex is not None else ""
        if re.search(r"export\s+function\s+run\s*\(", code):
            self.ok("selftest.export_run", "存在 export function run(hooks)")
        elif re.search(r"export\s+async\s+function\s+run\s*\(", code):
            self.ok("selftest.export_run", "存在 export async function run(hooks)")
        else:
            self.err("selftest.export_run", "未找到 export function run(hooks)（规格 §1/§9.3 要求）")
        if re.search(r"export\s+async\s+function\s+runAsync\s*\(", code):
            self.ok("selftest.export_runAsync", "存在 export async function runAsync(hooks)")
        else:
            self.warn("selftest.export_runAsync", "未找到 export async function runAsync(hooks)（可选，用于异步分发用例）")
        if "skipped" in text:
            self.ok("selftest.skip_support", "selftest.js 含 skipped 语义（hooks 缺失时跳过）")
        else:
            self.warn("selftest.skip_support", "selftest.js 未见 skipped 语义（hooks 缺失时应 skipped 而不是抛错）")

        # 纯逻辑：不得直接访问 chrome/DOM/网络
        for pattern, label in [(r"\bchrome\.", "chrome API"), (r"\bdocument\.", "document"),
                               (r"\bwindow\.", "window"), (r"\bfetch\s*\(", "fetch("),
                               (r"\bXMLHttpRequest\b", "XMLHttpRequest"),
                               (r"\bnew\s+WebSocket\s*\(", "WebSocket")]:
            for m in re.finditer(pattern, code):
                line = self.line_of(rel, m.start())
                self.err("selftest.pure", "selftest.js 应为纯逻辑，发现 %s（行 %d）" % (label, line),
                         ["selftest.js:%d" % line])
        if "hooks" not in code and "hooks" not in text:
            self.warn("selftest.hooks", "selftest.js 未出现 hooks 参数名（确认 run(hooks) 契约）")

        # selftest 的字节截断用例需要 background 把 truncateToBytes/byteLength 传进 hooks
        bg = self.code("background.js") if "background.js" in self.lexed else ""
        bg_hits = len(re.findall(r"truncateToBytes", bg))
        if bg_hits >= 3:
            self.ok("selftest.byte_truncate_prod",
                    "background.js 生产路径含 truncateToBytes（定义 + ≥2 处 text/tree 调用，线上路径一致）")
        else:
            self.warn("selftest.byte_truncate_prod",
                      "background.js 中 truncateToBytes 出现 %d 次（期望定义 + get_text/get_tree 至少各 1 次）" % bg_hits)
        m = re.search(r"function\s+buildSelfTestHooks\s*\(\s*\)\s*\{", bg)
        if m:
            window = bg[m.end():m.end() + 1800]
            missing = [n for n in ("truncateToBytes", "byteLength") if n not in window]
            if missing:
                self.warn("selftest.byte_hooks",
                          "buildSelfTestHooks 未向 selftest 暴露：%s（对应字节截断用例会 skipped）" % ", ".join(missing))
            else:
                self.ok("selftest.byte_hooks", "buildSelfTestHooks 暴露 truncateToBytes/byteLength（字节截断用例可真实执行）")
        else:
            self.warn("selftest.byte_hooks", "未定位 buildSelfTestHooks 函数，无法核对字节截断 hooks")

    # ── 主流程 ───────────────────────────────────────────────────
    def run_all(self):
        if not os.path.isdir(self.ext_dir):
            self.fatal.append("扩展目录不存在：%s" % self.ext_dir)
            return
        self.check_files()
        if self.fatal:
            return
        # 先落词法，后续检查都依赖
        for rel in ("background.js", "selftest.js", "popup.js", "options.js"):
            if os.path.isfile(os.path.join(self.ext_dir, rel)):
                self.lex(rel)
        self.check_manifest()
        if any("manifest" in f for f in self.fatal):
            return
        self.check_lexical()
        self.check_banned()
        self.check_protocol()
        self.check_error_codes()
        self.check_limits()
        self.check_tools()
        self.check_token()
        self.check_selftest()

    # ── 报告 ─────────────────────────────────────────────────────
    def report(self, elapsed_ms):
        errors = [r for r in self.records if not r["ok"] and r["severity"] == "error"]
        warnings = [r for r in self.records if r["ok"] and r["severity"] == "warning"]
        if self.fatal:
            exit_code = 2
        elif errors:
            exit_code = 1
        else:
            exit_code = 0
        return {
            "tool": "check_ext.py",
            "toolVersion": TOOL_VERSION,
            "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
            "extDir": self.ext_dir,
            "ok": exit_code == 0,
            "exitCode": exit_code,
            "elapsedMs": round(elapsed_ms, 1),
            "summary": {
                "checks": len(self.records),
                "errors": len(errors),
                "warnings": len(warnings),
                "fatal": len(self.fatal),
            },
            "fatal": self.fatal,
            "files": self.files,
            "metrics": self.metrics,
            "errors": errors,
            "warnings": warnings,
            "checks": self.records,
        }


# ─────────────────────────────────────────────────────────────
# CLI
# ─────────────────────────────────────────────────────────────
def default_ext_dir():
    return os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))


def print_human(report, quiet=False):
    if quiet:
        return
    s = report["summary"]
    lines = []
    lines.append("=" * 64)
    lines.append("check_ext.py  result=%s  errors=%d warnings=%d fatal=%d  (%.1fms)"
                 % ("PASS" if report["ok"] else "FAIL", s["errors"], s["warnings"], s["fatal"], report["elapsedMs"]))
    lines.append("extDir=%s" % report["extDir"])
    if report["fatal"]:
        lines.append("FATAL:")
        for f in report["fatal"]:
            lines.append("  - " + f)
    if report["errors"]:
        lines.append("ERRORS:")
        for e in report["errors"]:
            lines.append("  [E] %s: %s" % (e["id"], e["message"]))
            for ev in e["evidence"][:3]:
                lines.append("      @ " + ev)
    if report["warnings"]:
        lines.append("WARNINGS:")
        for w in report["warnings"]:
            lines.append("  [W] %s: %s" % (w["id"], w["message"]))
    lines.append("=" * 64)
    print("\n".join(lines), file=sys.stderr)


def main(argv=None):
    ap = argparse.ArgumentParser(description="DSHM Browser Extension v0.4.0 静态检查")
    ap.add_argument("--ext-dir", default=None, help="扩展目录（默认仓库根，即本脚本的上一级）")
    ap.add_argument("--json-out", default=None, help="同时把 JSON 报告写入该文件")
    ap.add_argument("--quiet", action="store_true", help="不打印人类摘要（只输出 JSON）")
    args = ap.parse_args(argv)

    ext_dir = os.path.abspath(args.ext_dir) if args.ext_dir else default_ext_dir()
    t0 = time.time()
    checker = Checker(ext_dir)
    try:
        checker.run_all()
        report = checker.report((time.time() - t0) * 1000.0)
    except Exception as e:  # noqa: BLE001
        import traceback
        report = {
            "tool": "check_ext.py",
            "toolVersion": TOOL_VERSION,
            "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
            "extDir": ext_dir,
            "ok": False,
            "exitCode": 2,
            "elapsedMs": round((time.time() - t0) * 1000.0, 1),
            "summary": {"checks": 0, "errors": 1, "warnings": 0, "fatal": 1},
            "fatal": ["check_ext.py 内部异常：%s" % e],
            "traceback": traceback.format_exc(),
            "files": {},
            "metrics": {},
            "errors": [{"id": "internal", "ok": False, "severity": "error",
                        "message": "内部异常：%s" % e, "evidence": []}],
            "warnings": [],
            "checks": [],
        }

    text = json.dumps(report, ensure_ascii=False, indent=2)
    if args.json_out:
        try:
            with open(args.json_out, "w", encoding="utf-8") as f:
                f.write(text + "\n")
        except OSError as e:
            print("无法写入 --json-out：%s" % e, file=sys.stderr)
    print(text)
    print_human(report, quiet=args.quiet)
    return report.get("exitCode", 2)


if __name__ == "__main__":
    sys.exit(main())
