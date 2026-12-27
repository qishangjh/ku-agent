// 通用源码加载器：从 src/main.js 自动收集顶层声明及其传递依赖，注入 vm 沙箱。
// 目标是让测试只声明「被测 API 入口」，不再维护一份随源码变动而漂移的内部函数名白名单。
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const DECL_RE = /^(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(|^class\s+([A-Za-z_$][\w$]*)\b|^(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/;
const REGEX_PREFIX = new Set([
  "", "(", "[", "{", ",", ";", ":", "=", "!", "&", "|", "?", "+", "-", "*", "%", "^", "~", "<", ">", "}", "]",
  "return", "typeof", "case", "of", "in", "new", "delete", "void", "yield", "await", "&&", "||", "??", "=>",
]);

/**
 * 单趟扫描源码：
 * - decls: 顶层 function / class / const|let|var 声明名 → 起始下标
 * - masked: 与源码等长的文本，注释/字符串/正则字面量/模板静态段替换为空格，
 *   保留模板 `${...}` 内的表达式代码，用于提取真实标识符引用。
 */
export function analyze(code) {
  const decls = new Map();
  let out = "";
  let depth = 0;
  let quote = null;
  let escaped = false;
  let lineComment = false;
  let blockComment = false;
  const tplExprDepth = []; // 模板 ${...} 内的大括号嵌套深度栈
  let lastToken = "";
  let atLineStart = true;

  for (let i = 0; i < code.length; i++) {
    const c = code[i], n = code[i + 1];

    if (atLineStart) {
      atLineStart = false;
      if (depth === 0 && !blockComment && !quote) {
        const nl = code.indexOf("\n", i);
        const line = code.slice(i, nl < 0 ? code.length : nl);
        const m = DECL_RE.exec(line);
        if (m) decls.set(m[1] || m[2] || m[3], i);
      }
    }

    if (lineComment) {
      if (c === "\n") { lineComment = false; atLineStart = true; out += "\n"; }
      else out += " ";
      continue;
    }
    if (blockComment) {
      if (c === "*" && n === "/") { blockComment = false; out += "  "; i++; }
      else out += (c === "\n" ? "\n" : " ");
      if (c === "\n") atLineStart = true;
      continue;
    }
    if (quote) {
      if (c === "\\") { out += "  "; i++; continue; }
      // 模板表达式 ${...}：保留其中代码，退出模板字符串状态直到配对 } 出现
      if (quote === "`" && c === "$" && n === "{") {
        quote = null;
        depth++;
        tplExprDepth.push(0);
        out += " {";
        lastToken = "{";
        i++;
        continue;
      }
      if (c === quote) {
        quote = null;
        out += " ";
        lastToken = "STR";
      } else out += (c === "\n" ? "\n" : " ");
      if (c === "\n") atLineStart = true;
      continue;
    }

    // code 模式
    if (c === "/" && n === "/") { lineComment = true; out += "  "; i++; continue; }
    if (c === "/" && n === "*") { blockComment = true; out += "  "; i++; continue; }
    if ((c === '"' || c === "'" || c === "`")) {
      quote = c; out += " "; lastToken = "STR"; continue;
    }
    // 正则字面量：前一个有效 token 表明此处只能是正则而非除号
    if (c === "/" && REGEX_PREFIX.has(lastToken)) {
      out += " ";
      i++;
      let inClass = false;
      while (i < code.length) {
        const rc = code[i];
        if (rc === "\\") { out += "  "; i += 2; continue; }
        if (rc === "\n") break;
        if (rc === "[") inClass = true;
        else if (rc === "]") inClass = false;
        else if (rc === "/" && !inClass) { out += " "; i++; break; }
        out += " ";
        i++;
      }
      while (i < code.length && /[a-z]/i.test(code[i])) { out += " "; i++; }
      i--; // 抵消外层 for 的 i++
      lastToken = "REGEX";
      continue;
    }
    if (c === "{") {
      depth++;
      if (tplExprDepth.length) tplExprDepth[tplExprDepth.length - 1]++;
      out += c;
      lastToken = "{";
      continue;
    }
    if (c === "[" || c === "(") { depth++; out += c; lastToken = c; continue; }
    if (c === "}" || c === "]" || c === ")") {
      depth = Math.max(0, depth - 1);
      if (c === "}" && tplExprDepth.length) {
        if (tplExprDepth[tplExprDepth.length - 1] === 0) { tplExprDepth.pop(); quote = "`"; }
        else tplExprDepth[tplExprDepth.length - 1]--;
      }
      out += c;
      lastToken = c;
      continue;
    }
    if (c === "\n") { atLineStart = true; out += "\n"; continue; }
    if (/\s/.test(c)) { out += c; continue; }
    if (/[A-Za-z_$]/.test(c)) {
      let j = i + 1;
      while (j < code.length && /[\w$]/.test(code[j])) j++;
      const tok = code.slice(i, j);
      out += tok;
      lastToken = tok;
      i = j - 1;
      continue;
    }
    out += c;
    lastToken = c;
  }
  return { decls, masked: out };
}

/** 提取从 start 开始的一个顶层声明文本（含函数/类体或分号结尾）。
 * 在 masked 上做括号配平：字符串/正则/注释已被掩码，避免正则中的引号干扰扫描。 */
export function extractDeclFrom(code, start, masked = analyze(code).masked) {
  const head = code.slice(start, start + 80);
  const isFn = /^(?:async\s+)?function\s/.test(head);
  const isClass = /^class\s/.test(head);
  let depth = 0, sawBrace = false;
  for (let i = start; i < masked.length; i++) {
    const c = masked[i];
    if (c === "{" || c === "[" || c === "(") { depth++; if (c === "{") sawBrace = true; continue; }
    if (c === "}" || c === "]" || c === ")") {
      depth--;
      if ((isFn || isClass) && c === "}" && depth === 0 && sawBrace) return code.slice(start, i + 1);
      continue;
    }
    if (c === ";" && depth === 0) return code.slice(start, i + 1);
  }
  throw new Error("unterminated declaration at offset " + start);
}

/** 从已掩码代码中提取所有非属性访问的标识符。 */
export function freeIdentifiers(masked) {
  const out = new Set();
  for (const m of masked.matchAll(/(?<![\w$.])\b([A-Za-z_$][\w$]*)\b/g)) out.add(m[1]);
  return out;
}

const DEFAULT_GLOBALS = {
  console, Date, Math, JSON, String, Number, Array, Object, Set, Map, RegExp, Error, TypeError,
  isFinite, isNaN, parseInt, parseFloat, encodeURIComponent, decodeURIComponent,
  AbortController, AbortSignal, DOMException, setTimeout, clearTimeout, Buffer, Promise,
};

/**
 * 建立惰性源码沙箱：访问 api[name] 时按需加载该顶层声明及其全部传递依赖。
 * 新增任意顶层辅助函数都会被自动收集，无需维护白名单。
 */
export function createSourceLoader(sourcePath, extraGlobals = {}) {
  const code = fs.readFileSync(sourcePath, "utf8");
  const { decls, masked } = analyze(code);
  const sandbox = vm.createContext({ ...DEFAULT_GLOBALS, ...extraGlobals });
  const loaded = new Set();

  function load(name, stack = []) {
    if (loaded.has(name)) return;
    assert.ok(decls.has(name), `missing top-level declaration: ${name} (via ${stack.join(" → ") || "root"})`);
    assert.ok(!stack.includes(name), `cyclic declaration dependency: ${[...stack, name].join(" → ")}`);
    loaded.add(name);
    const start = decls.get(name);
    const text = extractDeclFrom(code, start, masked);
    // 找出这段声明的起止行范围，截取掩码文本以提取引用
    const lineNo = code.slice(0, start).split("\n").length - 1;
    const maskedLines = masked.split("\n");
    const declLines = text.split("\n").length;
    const refs = freeIdentifiers(maskedLines.slice(lineNo, lineNo + declLines).join("\n"));
    for (const ref of refs) if (decls.has(ref)) load(ref, [...stack, name]);
    vm.runInContext(text, sandbox, { filename: sourcePath });
  }

  const api = new Proxy({}, {
    get(_, name) {
      if (typeof name !== "string" || !decls.has(name)) return undefined;
      load(name);
      return vm.runInContext(name, sandbox);
    },
    has(_, name) { return typeof name === "string" && decls.has(name); },
  });
  return { api, load, decls, source: code };
}
