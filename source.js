// Legado（阅读 3.0）书源规则引擎 —— Worker 版
// 轻量 HTML 解析 + CSS 选择器 + 规则求值 + 搜索 / 目录 / 正文

import { decodeGbk } from "./gbk.js";

const UA = "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/114.0.0.0 Mobile Safari/537.36";

// ============================ HTML 解析 ============================

const VOID_TAGS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
const RAW_TEXT = new Set(["script", "style", "noscript"]);

const ENTITIES = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ensp: " ", emsp: " ", thinsp: " ",
  hellip: "…", mdash: "—", ndash: "–", ldquo: "“", rdquo: "”", lsquo: "‘", rsquo: "’",
  middot: "·", bull: "•", copy: "©", reg: "®", trade: "™", times: "×", divide: "÷",
  laquo: "«", raquo: "»", lsaquo: "‹", rsaquo: "›", deg: "°", plusmn: "±",
  frac12: "½", sup2: "²", sup3: "³", ordf: "ª", ordm: "º", iexcl: "¡", iquest: "¿",
  cent: "¢", pound: "£", yen: "¥", euro: "€", sect: "§", para: "¶", shy: "", zwsp: "", zwnj: "", zwj: "",
  larr: "←", rarr: "→", uarr: "↑", darr: "↓", harr: "↔", dagger: "†", Dagger: "‡", permil: "‰",
};

export function decodeEntities(s) {
  if (!s || s.indexOf("&") < 0) return s;
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]+);/g, (m, e) => {
    if (e[0] === "#") {
      const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
        try { return String.fromCodePoint(code); } catch { return m; }
      }
      return m;
    }
    const v = ENTITIES[e.toLowerCase()] ?? ENTITIES[e];
    return v === undefined ? m : v;
  });
}

function pushText(parent, t) {
  if (!t) return;
  const txt = decodeEntities(t);
  const last = parent.children[parent.children.length - 1];
  if (last && last.text !== undefined) last.text += txt;
  else parent.children.push({ text: txt, parent });
}

function findCloseTag(src, tag, from) {
  const low = "</" + tag;
  let i = from;
  while (true) {
    const p = src.indexOf("</", i);
    if (p < 0) return -1;
    if (src.slice(p, p + low.length).toLowerCase() === low) return p;
    i = p + 2;
  }
}

export function parseHtml(src) {
  if (typeof src !== "string") src = String(src || "");
  const root = { tag: "#root", attrs: {}, children: [], parent: null };
  const stack = [root];
  const n = src.length;
  let i = 0;
  while (i < n) {
    const lt = src.indexOf("<", i);
    if (lt < 0) { pushText(stack[stack.length - 1], src.slice(i)); break; }
    if (lt > i) pushText(stack[stack.length - 1], src.slice(i, lt));
    const c1 = src.charCodeAt(lt + 1);
    if (c1 === 33) { // '!' 注释 / doctype
      if (src.startsWith("<!--", lt)) {
        const e = src.indexOf("-->", lt + 4);
        i = e < 0 ? n : e + 3;
      } else {
        const e = src.indexOf(">", lt);
        i = e < 0 ? n : e + 1;
      }
      continue;
    }
    if (c1 === 47) { // 闭合标签
      const e = src.indexOf(">", lt);
      if (e < 0) break;
      let name = src.slice(lt + 2, e).trim().toLowerCase();
      const sp = name.search(/[\s/]/);
      if (sp > 0) name = name.slice(0, sp);
      let k = stack.length - 1;
      for (; k > 0; k--) if (stack[k].tag === name) break;
      if (k > 0) stack.length = k;
      i = e + 1;
      continue;
    }
    if (c1 === 63) { // '?'
      const e = src.indexOf(">", lt);
      i = e < 0 ? n : e + 1;
      continue;
    }
    // 开始标签：找到 '>'，引号内的不截断
    let j = lt + 1, q = 0;
    while (j < n) {
      const c = src.charCodeAt(j);
      if (q) { if (c === q) q = 0; }
      else if (c === 34 || c === 39) q = c;
      else if (c === 62) break;
      j++;
    }
    if (j >= n) break;
    let inside = src.slice(lt + 1, j);
    let selfClose = false;
    if (inside.endsWith("/")) { selfClose = true; inside = inside.slice(0, -1); }
    const nm = /^[a-zA-Z][a-zA-Z0-9:_-]*/.exec(inside);
    if (!nm) { i = j + 1; continue; }
    const tag = nm[0].toLowerCase();
    const attrs = {};
    let rest = inside.slice(nm[0].length);
    const attrRe = /([^\s"'=<>`\/]+)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
    let mm;
    while ((mm = attrRe.exec(rest))) {
      const name = mm[1].toLowerCase();
      if (name in attrs) continue;
      attrs[name] = decodeEntities(mm[2] ?? mm[3] ?? mm[4] ?? "");
    }
    // 常见的隐式闭合
    const topTag = stack[stack.length - 1].tag;
    if ((tag === "li" || tag === "p" || tag === "option") && topTag === tag) stack.pop();
    else if ((tag === "td" || tag === "th") && (topTag === "td" || topTag === "th")) stack.pop();
    else if (tag === "tr" && (topTag === "td" || topTag === "th")) {
      while (stack.length > 1 && stack[stack.length - 1].tag !== "tr" && stack[stack.length - 1].tag !== "table") stack.pop();
    }
    const parent = stack[stack.length - 1];
    const el = { tag, attrs, children: [], parent };
    parent.children.push(el);
    i = j + 1;
    if (VOID_TAGS.has(tag) || selfClose) continue;
    if (tag === "script" || tag === "style") {
      const close = findCloseTag(src, tag, j + 1);
      if (close < 0) { i = n; }
      else {
        const gt = src.indexOf(">", close);
        i = gt < 0 ? n : gt + 1;
      }
      continue;
    }
    stack.push(el);
  }
  return root;
}

// ---- DOM 辅助 ----

const BLOCK_TAGS = new Set(["p", "div", "section", "article", "li", "dd", "dt", "tr", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "pre"]);

function pushAllText(node, out) {
  if (node.text !== undefined) { out.push(node.text); return; }
  if (RAW_TEXT.has(node.tag)) return;
  if (node.tag === "br") { out.push("\n"); return; }
  const block = BLOCK_TAGS.has(node.tag);
  if (block) out.push("\n");
  for (const c of node.children) pushAllText(c, out);
  if (block) out.push("\n");
}

export function textOf(node) {
  if (!node) return "";
  const out = [];
  pushAllText(node, out);
  return out.join("");
}

export function ownTextOf(node) {
  if (!node || !node.children) return "";
  let s = "";
  for (const c of node.children) if (c.text !== undefined) s += c.text;
  return s;
}

// textNodes：直接子文本节点（legado 里基本等同 ownText 的节点串）
export function textNodesOf(node) {
  if (!node || !node.children) return "";
  const parts = [];
  for (const c of node.children) if (c.text !== undefined) parts.push(c.text.trim());
  return parts.filter(Boolean).join("\n");
}

function escapeHtmlText(s) { return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); }
function escapeAttr(s) { return String(s).replace(/&/g, "&amp;").replace(/"/g, "&quot;"); }

function outerHtml(n) {
  if (n.text !== undefined) return escapeHtmlText(n.text);
  let s = "<" + n.tag;
  for (const k in n.attrs) s += ` ${k}="${escapeAttr(n.attrs[k])}"`;
  s += ">";
  if (VOID_TAGS.has(n.tag)) return s;
  return s + innerHtml(n) + `</${n.tag}>`;
}

export function innerHtml(node) {
  if (!node || !node.children) return "";
  const out = [];
  for (const c of node.children) out.push(outerHtml(c));
  return out.join("");
}

export function attrOf(node, name) {
  if (!node || !node.attrs) return "";
  const v = node.attrs[String(name).toLowerCase()];
  return v === undefined ? "" : v;
}

export function htmlToText(frag) {
  const doc = parseHtml(String(frag || ""));
  return textOf(doc).replace(/\u00a0/g, " ").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

// ============================ 轻量快速提取（不建 DOM） ============================
// 免费版 Worker 每次请求只有 10ms CPU。整页建 DOM 树在几十上百 KB 的目录页上会把 CPU 吃光，
// 后台任务被直接掐断（用户点开书就再没下文）。这里直接按选择器扫字符串，省掉建树这一步。

export function slimHtml(html) {
  return String(html || "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, "");
}

function parseSimpleSelector(text) {
  let s = String(text || "").trim();
  if (!s) return null;
  if (s.startsWith("class.")) s = "." + s.slice(6);
  else if (s.startsWith("id.")) s = "#" + s.slice(3);
  else if (s.startsWith("tag.")) s = s.slice(4);
  const sel = { tag: null, id: null, cls: [], attr: null };
  const re = /^(?:([a-zA-Z][\w:-]*|\*))|^#([\w-]+)|^\.([\w-]+)|^\[([^\]]+)\]/;
  let i = 0;
  while (i < s.length) {
    const m = re.exec(s.slice(i));
    if (!m) return null;
    if (m[1]) { if (sel.tag) return null; sel.tag = m[1].toLowerCase(); }
    else if (m[2]) sel.id = m[2];
    else if (m[3]) sel.cls.push(m[3]);
    else if (m[4]) {
      const am = /^([\w:-]+)\s*(?:([~|^$*]?=)\s*(.*))?$/.exec(m[4].trim());
      if (!am) return null;
      let v = (am[3] || "").trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      sel.attr = [am[1].toLowerCase(), am[2] || "", v];
    }
    i += m[0].length;
  }
  return (sel.tag || sel.id !== null || sel.cls.length || sel.attr) ? sel : null;
}

const RE_CACHE = new Map();
function reCached(key, src, flags) {
  let r = RE_CACHE.get(key);
  if (!r) {
    r = new RegExp(src, flags);
    if (RE_CACHE.size > 300) RE_CACHE.clear();
    RE_CACHE.set(key, r);
  }
  return r;
}

function getAttr(attrsText, name) {
  const nm = String(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = reCached("a|" + nm, "(?:^|\\s)" + nm + "\\s*=\\s*(\"([^\"]*)\"|'([^']*)'|([^\\s>]+))", "i");
  const m = re.exec(attrsText);
  if (!m) return null;
  const v = m[2] !== undefined ? m[2] : (m[3] !== undefined ? m[3] : m[4]);
  return decodeEntities(v || "");
}

function hasAttr(attrsText, name) {
  const nm = String(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = reCached("h|" + nm, "(?:^|\\s)" + nm + "(?=[\\s/>]|$)", "i");
  return re.test(attrsText);
}

function attrsMatch(sel, attrsText) {
  if (sel.id !== null) {
    const v = getAttr(attrsText, "id");
    if (v !== sel.id) return false;
  }
  if (sel.cls.length) {
    const v = getAttr(attrsText, "class") || "";
    const list = v.split(/\s+/);
    for (const c of sel.cls) if (!list.includes(c)) return false;
  }
  if (sel.attr) {
    const [name, op, val] = sel.attr;
    const v = getAttr(attrsText, name);
    if (!op) { if (v === null) return false; }
    else {
      if (v === null) return false;
      if (op === "=" && v !== val) return false;
      else if (op === "^=" && !v.startsWith(val)) return false;
      else if (op === "$=" && !v.endsWith(val)) return false;
      else if (op === "*=" && !v.includes(val)) return false;
      else if (op === "~=" && !v.split(/\s+/).includes(val)) return false;
    }
  }
  return true;
}

// 返回匹配元素的内部 HTML / 起始标签属性文本（不建树，直接扫字符串）
function findAllElements(html, sel, limit = 64) {
  if (!sel || typeof html !== "string" || !html) return [];
  const tagName = sel.tag && sel.tag !== "*" ? sel.tag : null;
  const openRe = tagName
    ? new RegExp("<" + tagName + "\\b([^>]*)>", "gi")
    : /<([a-zA-Z][\w:-]*)([^>]*)>/g;
  const out = [];
  let m;
  while ((m = openRe.exec(html))) {
    const tag = tagName || m[1].toLowerCase();
    const attrsText = tagName ? m[1] : m[2];
    if (!attrsMatch(sel, attrsText)) continue;
    const openEnd = m.index + m[0].length;
    const selfClose = /\/\s*>$/.test(m[0]);
    let inner = "", end = openEnd;
    if (!VOID_TAGS.has(tag) && !selfClose) {
      const closeRe = new RegExp("<(/?)" + tag + "\\b[^>]*>", "gi");
      closeRe.lastIndex = openEnd;
      let depth = 1, cm;
      while ((cm = closeRe.exec(html))) {
        if (cm[1] === "/") depth--;
        else if (!/\/\s*>$/.test(cm[0])) depth++;
        if (depth === 0) { inner = html.slice(openEnd, cm.index); end = cm.index + cm[0].length; break; }
      }
      if (depth !== 0) { inner = html.slice(openEnd); end = html.length; }
    }
    out.push({ inner, attrsText, start: m.index, end });
    if (out.length >= limit) break;
    openRe.lastIndex = end;
  }
  return out;
}

function elText(frag) {
  return decodeEntities(String(frag || "").replace(/<[^>]*>/g, "")).replace(/\s+/g, " ").trim();
}

const FAST_ACCESSORS = new Set([
  "text", "textNodes", "ownText", "html", "href", "src", "content", "onclick",
  "value", "title", "alt", "data-original", "_src", "data-src", "srcset",
  "name", "class", "id", "property", "poster", "data-url",
]);

// 把「选择器@选择器@访问器」的简单规则直接扫出来；规则太复杂（正则/JS/多分支）返回 null 交给 DOM 兜底
export function fastExtractValues(html, rule) {
  const r = String(rule || "").trim();
  if (!r || /##|\|\||&&|@js:|<js>|,/.test(r)) return null;
  const parts = r.split("@").map(x => x.trim()).filter(Boolean);
  if (!parts.length) return null;
  let acc = null;
  if (FAST_ACCESSORS.has(parts[parts.length - 1])) acc = parts.pop();
  if (!parts.length) return null;
  const chain = [];
  for (const p of parts) for (const t of p.split(/\s+/).filter(Boolean)) chain.push(t);
  if (chain.length > 2) return null;
  let els;
  if (chain.length === 1) {
    const sel = parseSimpleSelector(chain[0]);
    if (!sel) return null;
    els = findAllElements(html, sel, 32);
  } else {
    const c1 = parseSimpleSelector(chain[0]);
    const c2 = parseSimpleSelector(chain[1]);
    if (!c1 || !c2) return null;
    const box = findAllElements(html, c1, 1)[0];
    if (!box) return [];
    els = findAllElements(box.inner, c2, 8);
  }
  const out = [];
  for (const el of els) {
    if (!acc) { out.push(el.inner); continue; }
    if (acc === "text") out.push(elText(el.inner));
    else if (acc === "html") out.push(el.inner);
    else if (acc === "textNodes" || acc === "ownText") return null;
    else out.push(getAttr(el.attrsText, acc) || "");
  }
  return out.filter(x => x && String(x).trim());
}

// 章节列表：.catalog_ls@li@a / .book_list2 li a 这类「容器 条目 链接」写法
export function fastChapterPairs(html, listRule) {
  const r = String(listRule || "").trim();
  if (!r || /##|\|\||&&|@js:|<js>|,/.test(r)) return null;
  const chain = [];
  for (const p of r.split("@")) for (const t of p.trim().split(/\s+/).filter(Boolean)) chain.push(t);
  if (chain.length < 2) return null;
  const contSel = parseSimpleSelector(chain[0]);
  const itemSel = parseSimpleSelector(chain[1]);
  const linkSel = parseSimpleSelector(chain[2] || chain[1]);
  if (!contSel || !itemSel || !linkSel) return null;
  const cont = findAllElements(html, contSel, 1)[0];
  if (!cont) return [];
  const inner = cont.inner;
  const out = [];
  const linkTag = linkSel.tag && linkSel.tag !== "*" ? linkSel.tag : "a";
  const anchorSrc = "<" + linkTag + "\\b([^>]*)>([\\s\\S]*?)<\\/" + linkTag + "\\s*>";
  if (!itemSel.tag || itemSel.tag === "*") {
    const are = new RegExp(anchorSrc, "gi");
    let am;
    while ((am = are.exec(inner))) {
      const href = getAttr(am[1], "href");
      if (href) out.push({ href, text: elText(am[2]) });
      if (out.length >= 3000) break;
    }
    return out;
  }
  const itemTag = itemSel.tag;
  const itemRe = new RegExp("<" + itemTag + "\\b([^>]*)>([\\s\\S]*?)<\\/" + itemTag + "\\s*>", "gi");
  const needCheck = !!(itemSel.cls.length || itemSel.id !== null || itemSel.attr);
  const constrained = !!(linkSel.cls.length || linkSel.id !== null || linkSel.attr);
  const are = new RegExp(anchorSrc, "i");
  let im;
  while ((im = itemRe.exec(inner))) {
    if (needCheck && !attrsMatch(itemSel, im[1])) continue;
    const body = im[2];
    if (constrained) {
      const a = findAllElements(body, linkSel, 1)[0];
      if (!a) continue;
      const href = getAttr(a.attrsText, "href");
      if (href) out.push({ href, text: elText(a.inner) });
    } else {
      are.lastIndex = 0;
      const am = are.exec(body);
      if (!am) continue;
      const href = getAttr(am[1], "href");
      if (href) out.push({ href, text: elText(am[2]) });
    }
    if (out.length >= 3000) break;
  }
  return out;
}

function fastBuildChapters(src, pairs) {
  const chNameRule = ruleOf(src, "ruleToc", "chapterName").trim();
  const chUrlRule = ruleOf(src, "ruleToc", "chapterUrl").trim();
  if (chUrlRule && chUrlRule !== "href") return null;
  if (/@|\|\||&&/.test(chNameRule)) return null;
  const chapters = [];
  const seen = new Set();
  for (const p of pairs) {
    let t = p.text;
    if (chNameRule.includes("##")) t = applyTextRegex(t, chNameRule);
    t = cleanTitle(t);
    if (!t || !p.href) continue;
    const ua = absUrl(src.base, p.href);
    if (!/^https?:\/\//i.test(ua)) continue;
    if (seen.has(ua)) continue;
    seen.add(ua);
    chapters.push({ t, u: ua });
  }
  return chapters;
}

async function fastLoadToc(src, page, bookUrl) {
  const tocRule = ruleOf(src, "ruleBookInfo", "tocUrl").trim();
  let tocHtml = page, switched = false;
  if (tocRule) {
    const links = fastExtractValues(page, tocRule);
    if (!links || !links.length) return null;
    const u = absUrl(src.base, links[0]);
    if (u && u !== bookUrl && /^https?:\/\//i.test(u)) {
      tocHtml = slimHtml(await httpGet(src, u, 15000, 2));
      switched = true;
    }
  }
  const listRule = ruleOf(src, "ruleToc", "chapterList").trim();
  let pairs = fastChapterPairs(tocHtml, listRule);
  if ((!pairs || !pairs.length) && switched) pairs = fastChapterPairs(page, listRule);
  if (!pairs || !pairs.length) return null;
  const chapters = fastBuildChapters(src, pairs);
  if (!chapters || !chapters.length) return null;
  return { chapters, name: "", author: "", intro: "", kind: "", latest: "", tocHtml, tocUrl: switched ? absUrl(src.base, fastExtractValues(page, tocRule)[0]) : bookUrl };
}

// ============================ CSS 选择器 ============================

function splitTopLevel(s, sep) {
  const out = [];
  let cur = "", depth = 0, q = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { cur += c; if (c === q) q = 0; continue; }
    if (c === '"' || c === "'") { q = c; cur += c; continue; }
    if (c === "[" || c === "(") depth++;
    else if (c === "]" || c === ")") depth--;
    if (c === sep && depth <= 0) { out.push(cur); cur = ""; continue; }
    cur += c;
  }
  if (cur) out.push(cur);
  return out;
}

function tokenizeGroup(g) {
  const toks = [];
  let cur = "";
  let depth = 0, q = 0;
  let comb = " ";
  const pushTok = () => {
    const t = cur.trim();
    if (t) toks.push({ comb, simple: parseSimple(t) });
    cur = "";
    comb = " ";
  };
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (q) { cur += c; if (c === q) q = 0; continue; }
    if (c === '"' || c === "'") { q = c; cur += c; continue; }
    if (c === "[" || c === "(") depth++;
    else if (c === "]" || c === ")") depth--;
    if (depth === 0 && (c === ">" || c === "+" || c === "~")) {
      pushTok();
      comb = c;
      continue;
    }
    if (depth === 0 && /\s/.test(c)) {
      // 空白：可能是后代组合符，也可能是选择器内的（不常见，例如 `a .b`）
      if (cur.trim()) {
        // 看后面是否跟着组合符
        let k = i + 1;
        while (k < g.length && /\s/.test(g[k])) k++;
        if (g[k] === ">" || g[k] === "+" || g[k] === "~") { pushTok(); i = k - 1; continue; }
        pushTok();
        comb = " ";
      }
      continue;
    }
    cur += c;
  }
  pushTok();
  return toks;
}

function parseSimple(raw) {
  let s = raw.trim();
  const sel = { tag: null, id: null, cls: [], attrs: [], pseudo: null, idx: null };
  if (!s || s === "*") { sel.tag = "*"; return sel; }
  if (s.startsWith("class.")) s = "." + s.slice(6);
  else if (s.startsWith("id.")) s = "#" + s.slice(3);
  else if (s.startsWith("tag.")) s = s.slice(4);
  let i = 0;
  const n = s.length;
  while (i < n) {
    const c = s[i];
    if (c === "#") {
      let j = i + 1;
      while (j < n && !"#.[: ".includes(s[j])) j++;
      sel.id = s.slice(i + 1, j); i = j;
    } else if (c === ".") {
      let j = i + 1;
      while (j < n && !"#.[: ".includes(s[j])) j++;
      const part = s.slice(i + 1, j);
      if (/^-?\d+$/.test(part)) sel.idx = { kind: "one", n: parseInt(part, 10) };
      else if (part) sel.cls.push(part);
      i = j;
    } else if (c === "[") {
      let j = s.indexOf("]", i);
      if (j < 0) j = n;
      parseBracket(sel, s.slice(i + 1, j));
      i = j + 1;
    } else if (c === ":") {
      let j = i + 1;
      while (j < n && /[a-zA-Z0-9_-]/.test(s[j])) j++;
      const name = s.slice(i + 1, j).toLowerCase();
      let arg = null;
      if (s[j] === "(") {
        const e = s.indexOf(")", j);
        if (e > 0) { arg = s.slice(j + 1, e); j = e + 1; }
      }
      sel.pseudo = { name, arg };
      i = j;
    } else if (c === "*") {
      sel.tag = "*"; i++;
    } else {
      let j = i;
      while (j < n && !"#.[: ".includes(s[j])) j++;
      const tag = s.slice(i, j).toLowerCase();
      if (tag) sel.tag = tag;
      i = j;
    }
  }
  return sel;
}

function parseBracket(sel, body) {
  const b = body.trim();
  // 索引：[0] [-1] [0,1] [1:2] [2:1]
  if (/^-?\d+(?::[+-]?\d+)?(?:,-?\d+)*$/.test(b)) {
    const m = /^(-?\d+)(?::([+-]?\d+))?$/.exec(b);
    if (m) {
      const a = parseInt(m[1], 10);
      if (m[2] === undefined) sel.idx = { kind: "one", n: a };
      else sel.idx = { kind: "range", a, b: parseInt(m[2], 10) };
    } else if (b.includes(",")) {
      sel.idx = { kind: "list", list: b.split(",").map(x => parseInt(x, 10)).filter(Number.isFinite) };
    }
    return;
  }
  const m = /^([^\s~|^$*!]*?)\s*([~|^$*]?=)\s*(.*)$/.exec(b);
  if (m) {
    let val = m[3].trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
    sel.attrs.push([m[1].toLowerCase(), m[2], val]);
  } else if (b) {
    sel.attrs.push([b.toLowerCase(), "", ""]);
  }
}

function applyIdx(arr, idx) {
  if (!idx) return arr;
  if (idx.kind === "one") {
    const n = idx.n < 0 ? arr.length + idx.n : idx.n;
    return arr[n] ? [arr[n]] : [];
  }
  if (idx.kind === "range") {
    const a = idx.a < 0 ? arr.length + idx.a : idx.a;
    let b = idx.b < 0 ? arr.length + idx.b : idx.b;
    if (b < a) { const c = a; return [arr[c]].filter(Boolean); }
    return arr.slice(a, b + 1);
  }
  if (idx.kind === "list") {
    const out = [];
    for (const n0 of idx.list) {
      const n = n0 < 0 ? arr.length + n0 : n0;
      if (arr[n]) out.push(arr[n]);
    }
    return out;
  }
  return arr;
}

function siblingPos(el) {
  const p = el.parent;
  if (!p) return { idx: 0, total: 1, sibs: [el] };
  const sibs = p.children.filter(c => c.tag);
  return { idx: sibs.indexOf(el), total: sibs.length, sibs };
}

function matchSimple(el, s) {
  if (!el || !el.tag || el.tag === "#root") return false;
  if (s.tag && s.tag !== "*" && el.tag !== s.tag) return false;
  if (s.id !== null && s.id !== undefined && el.attrs.id !== s.id) return false;
  if (s.cls.length) {
    const cs = (el.attrs.class || "").split(/\s+/);
    for (const c of s.cls) if (!cs.includes(c)) return false;
  }
  for (const [name, op, val] of s.attrs) {
    const v = el.attrs[name];
    if (v === undefined) return false;
    if (op === "=" && v !== val) return false;
    if (op === "^=" && !v.startsWith(val)) return false;
    if (op === "$=" && !v.endsWith(val)) return false;
    if (op === "*=" && !v.includes(val)) return false;
    if (op === "~=" && !v.split(/\s+/).includes(val)) return false;
    if (op === "|=" && !(v === val || v.startsWith(val + "-"))) return false;
  }
  if (s.pseudo) {
    const nm = s.pseudo.name, arg = s.pseudo.arg;
    if (nm === "first-child") { if (siblingPos(el).idx !== 0) return false; }
    else if (nm === "last-child") { const sp = siblingPos(el); if (sp.idx !== sp.total - 1) return false; }
    else if (nm === "nth-child") {
      const k = parseInt(arg, 10);
      if (Number.isFinite(k) && siblingPos(el).idx + 1 !== k) return false;
    } else if (nm === "contains") {
      const t = arg || "";
      if (!textOf(el).includes(t)) return false;
    }
  }
  return true;
}

function walkDescendants(node, fn) {
  const kids = node.children;
  if (!kids) return;
  for (let i = 0; i < kids.length; i++) {
    const c = kids[i];
    if (c.tag === undefined) continue;
    if (RAW_TEXT.has(c.tag)) continue;
    fn(c);
    walkDescendants(c, fn);
  }
}

function isAncestor(a, b) {
  let p = b && b.parent;
  while (p) { if (p === a) return true; p = p.parent; }
  return false;
}

export function select(root, selector) {
  const groups = splitTopLevel(String(selector || ""), ",");
  const out = [];
  const seen = new Set();
  for (const rawGroup of groups) {
    const g = rawGroup.trim();
    if (!g) continue;
    // Legado 的文本选择器：text.下一 → 文本里含「下一」的元素（nextContentUrl 之类规则在用）
    if (/^text\./i.test(g)) {
      let term = g.slice(5).trim();
      if ((term.startsWith('"') && term.endsWith('"')) || (term.startsWith("'") && term.endsWith("'"))) term = term.slice(1, -1);
      if (!term) continue;
      const hits = [];
      walkDescendants(root, (el) => { if (textOf(el).includes(term)) hits.push(el); });
      // 只留最内层的命中，别把 body/外层容器也算进去
      for (const n of hits) {
        if (hits.some(o => o !== n && isAncestor(n, o))) continue;
        if (!seen.has(n)) { seen.add(n); out.push(n); }
      }
      continue;
    }
    const toks = tokenizeGroup(g);
    if (!toks.length) continue;
    let cur = [root];
    for (let ti = 0; ti < toks.length; ti++) {
      const { comb, simple } = toks[ti];
      const next = [];
      for (const node of cur) {
        if (comb === ">") {
          for (const c of node.children || []) if (c.tag && matchSimple(c, simple)) next.push(c);
        } else if (comb === "+" || comb === "~") {
          if (!node.parent) continue;
          const sibs = node.parent.children.filter(c => c.tag);
          const pos = sibs.indexOf(node);
          if (pos < 0) continue;
          if (comb === "+") { const s1 = sibs[pos + 1]; if (s1 && matchSimple(s1, simple)) next.push(s1); }
          else for (let k = pos + 1; k < sibs.length; k++) if (matchSimple(sibs[k], simple)) next.push(sibs[k]);
        } else {
          walkDescendants(node, (el) => { if (matchSimple(el, simple)) next.push(el); });
        }
      }
      cur = simple.idx ? applyIdx(next, simple.idx) : next;
      if (!cur.length) break;
    }
    for (const n of cur) if (!seen.has(n)) { seen.add(n); out.push(n); }
  }
  return out;
}

// ============================ 规则求值 ============================

const ACCESSORS = new Set([
  "text", "textNodes", "ownText", "html", "href", "src", "content", "onclick",
  "value", "title", "alt", "data-original", "_src", "data-src", "srcset",
  "name", "class", "id", "property", "poster", "data-url",
]);

function isAccessor(name) { return ACCESSORS.has(name); }

function accessor(el, name) {
  switch (name) {
    case "text": return textOf(el).trim();
    case "textNodes": return textNodesOf(el);
    case "ownText": return ownTextOf(el).trim();
    case "html": return innerHtml(el);
    default: return attrOf(el, name);
  }
}

function selectRule(root, rule) {
  let cur = [root];
  for (const part of String(rule || "").trim().split("@")) {
    const p = part.trim();
    if (!p) continue;
    if (isAccessor(p)) break;
    const next = [];
    for (const n of cur) for (const m of select(n, p)) next.push(m);
    cur = next;
    if (!cur.length) break;
  }
  return cur;
}

function evalBody(root, body) {
  const bodyTrim = body.trim();
  if (!bodyTrim) return [];
  const chain = bodyTrim.split("@");
  let nodes = [root];
  let strs = [];
  for (let i = 0; i < chain.length; i++) {
    const item = chain[i].trim();
    if (!item) continue;
    if (item === "text" || isAccessor(item)) {
      strs = nodes.map(n => accessor(n, item));
      continue;
    }
    if (item.startsWith("js:") || item.startsWith("<js>") || item.startsWith("get:") || item.startsWith("put:")) continue;
    const next = [];
    for (const n of nodes) for (const m of select(n, item)) next.push(m);
    nodes = next;
    if (!nodes.length) break;
  }
  if (strs.length) return strs.filter(s => s && s.trim());
  return nodes.map(n => textOf(n).trim()).filter(Boolean);
}

function applyRegexOne(text, re, repl) {
  if (!re) return text;
  try {
    const r = reCached("r|" + re, re, "g");
    return (repl === null || repl === undefined) ? text.replace(r, "") : text.replace(r, repl);
  } catch {
    return text;
  }
}

function splitRegex(seg) {
  const i = seg.indexOf("##");
  if (i < 0) return [seg, []];
  const body = seg.slice(0, i);
  const rest = seg.slice(i + 2);
  const parts = rest.split("##");
  const rules = [];
  for (let k = 0; k < parts.length; k += 2) {
    const re = parts[k];
    const repl = k + 1 < parts.length ? parts[k + 1] : null;
    if (re) rules.push([re, repl]);
  }
  return [body, rules];
}

function evalJsSegment(root, seg) {
  let pre = seg, js = "";
  let pos = seg.indexOf("@js:");
  if (pos >= 0) { pre = seg.slice(0, pos); js = seg.slice(pos + 4); }
  else if ((pos = seg.indexOf("<js>")) >= 0) { pre = seg.slice(0, pos); js = seg.slice(pos + 4); }
  else return [];
  js = js.trim();
  if (!js) return [];
  const preTrim = pre.trim();
  const baseVals = (!preTrim || preTrim === "@") ? [textOf(root)] : evalSegment(root, preTrim);

  const p2 = js.indexOf("result.match(/");
  if (p2 >= 0) {
    const rest = js.slice(p2 + "result.match(/".length);
    const end = rest.lastIndexOf("/)");
    if (end >= 0) {
      const pat = rest.slice(0, end).replace(/\\\//g, "/");
      try {
        const re = new RegExp(pat);
        const out = [];
        for (const v of baseVals) {
          const m = re.exec(v);
          if (m) out.push(m[1] !== undefined ? m[1] : m[0]);
        }
        if (out.length) return out;
      } catch {}
    }
  }
  return [];
}

export function evalSegment(root, seg) {
  const s = String(seg || "").trim();
  if (!s) return [];
  if (s.includes("@js:") || s.includes("<js>") || s.includes("@get:") || s.includes("@put:")) return evalJsSegment(root, s);
  const [body, rules] = splitRegex(s);
  let vals = body.trim() ? evalBody(root, body) : [];
  for (const [re, repl] of rules) vals = vals.map(v => applyRegexOne(v, re, repl));
  return vals.map(x => x.trim()).filter(Boolean);
}

export function applyTextRegex(text, rule) {
  const r = String(rule || "").trim();
  if (!r) return text;
  const [, rules] = splitRegex(r);
  let t = text;
  for (const [re, repl] of rules) t = applyRegexOne(t, re, repl);
  return t;
}

export function evalRule(root, rule) {
  const r = String(rule || "").trim();
  if (!r) return [];
  if (r.includes("||")) {
    for (const part of r.split("||")) {
      const got = evalRule(root, part);
      if (got.length) return got;
    }
    return [];
  }
  const out = [];
  for (const part of r.split("&&")) {
    const p = part.trim();
    if (!p) continue;
    for (const x of evalSegment(root, p)) out.push(x);
  }
  return out;
}

function evalJoin(root, rule, sep) {
  return evalRule(root, rule).filter(x => x && x.trim()).join(sep);
}

// ============================ 书源数据结构 ============================

export function parseSearchUrl(raw) {
  const out = { path: "", method: "GET", body: null, charset: "" };
  let su = String(raw || "").trim();
  if (!su) return out;
  if (su.includes("{{cookie")) su = su.split("\n").pop().trim();
  let path = su, opt = null;
  const p = su.indexOf(",{");
  if (p >= 0) {
    path = su.slice(0, p).trim();
    try { opt = JSON.parse(su.slice(p + 1).trim()); } catch { opt = null; }
  }
  out.path = path;
  if (opt && typeof opt === "object") {
    out.method = String(opt.method || "GET").toUpperCase();
    if (opt.body != null) out.body = String(opt.body);
    if (opt.charset) out.charset = String(opt.charset).toLowerCase();
  }
  return out;
}

export function normalizeSources(json) {
  const arr = Array.isArray(json) ? json : (json && typeof json === "object" ? [json] : []);
  const out = [];
  let idx = 0;
  for (const s of arr) {
    if (!s || typeof s !== "object") continue;
    if (s.enabled === false) continue;
    const name = String(s.bookSourceName || "").replace(/\s+/g, " ").trim();
    const base = String(s.bookSourceUrl || "").split("#")[0].trim().replace(/\/+$/, "");
    if (!name || !/^https?:\/\//i.test(base)) continue;
    const headers = {};
    const h = typeof s.header === "string" ? s.header : "";
    if (h) {
      try {
        const o = JSON.parse(h);
        if (o && typeof o === "object") for (const k in o) if (typeof o[k] === "string") headers[k] = o[k];
      } catch {}
    }
    out.push({
      idx: idx++, name,
      group: String(s.bookSourceGroup || "").replace(/\s+/g, " "),
      base, enabled: true,
      search: parseSearchUrl(s.searchUrl),
      headers, raw: s,
    });
  }
  return out;
}

function ruleOf(src, group, field) {
  const g = src.raw && src.raw[group];
  if (!g || typeof g !== "object") return "";
  const v = g[field];
  return typeof v === "string" ? v : "";
}

export function absUrl(base, link) {
  const l = String(link || "").trim();
  if (!l) return "";
  if (/^https?:\/\//i.test(l)) return l;
  if (l.startsWith("//")) {
    try { return new URL(base).protocol + l; } catch { return ""; }
  }
  if (l.startsWith("/")) {
    const m = /^(https?:\/\/[^/]+)/i.exec(base);
    if (m) return m[1] + l;
  }
  try { return new URL(l, base).href; } catch { return ""; }
}

// ============================ HTTP ============================

function sniffCharset(bytes) {
  let s = "";
  const n = Math.min(bytes.length, 2048);
  for (let i = 0; i < n; i++) s += String.fromCharCode(bytes[i]);
  const m = /charset\s*=\s*["']?([\w-]+)/i.exec(s);
  return m ? m[1].toLowerCase() : "";
}

function decodeBody(buf, charsetHint) {
  const bytes = new Uint8Array(buf);
  let cs = (charsetHint || "").toLowerCase();
  if (!cs) cs = sniffCharset(bytes);
  if (cs.includes("gbk") || cs.includes("gb2312") || cs.includes("gb18030")) return decodeGbk(bytes);
  let text = new TextDecoder("utf-8").decode(bytes);
  if (!cs && (text.match(/\uFFFD/g) || []).length > 8) {
    const g = decodeGbk(bytes);
    if ((g.match(/\uFFFD/g) || []).length < (text.match(/\uFFFD/g) || []).length) text = g;
  }
  return text;
}

function timeoutSignal(ms) {
  try { if (typeof AbortSignal !== "undefined" && AbortSignal.timeout) return AbortSignal.timeout(ms); } catch {}
  return undefined;
}

// 页面只读前 MAX_BODY_BYTES 字节：搜索页一般 20KB 左右，多出来的大多是广告和脚本，
// 免费版 Worker 的 CPU 很紧，少解析就是少挨掐。
const MAX_BODY_BYTES = 200 * 1024;

async function readBodyCapped(res, cap = MAX_BODY_BYTES) {
  if (!res.body) {
    const b = await res.arrayBuffer();
    return b.byteLength > cap ? new Uint8Array(b, 0, cap) : new Uint8Array(b);
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const r = await reader.read();
    if (r.done) break;
    const v = r.value;
    if (total + v.byteLength > cap) {
      chunks.push(v.subarray(0, cap - total));
      total = cap;
      try { await reader.cancel(); } catch {}
      break;
    }
    chunks.push(v); total += v.byteLength;
    if (total >= cap) { try { await reader.cancel(); } catch {} break; }
  }
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.byteLength; }
  return out;
}

async function fetchOnce(src, url, timeoutMs) {
  const headers = {
    "user-agent": UA,
    accept: "text/html,application/xhtml+xml,*/*;q=0.8",
    ...(src.headers || {}),
  };
  if (!headers.referer && !headers.Referer && src.base) headers.referer = src.base + "/";
  const res = await fetch(url, { headers, redirect: "follow", signal: timeoutSignal(timeoutMs) });
  if (!res.ok) throw new Error("HTTP " + res.status);
  const buf = await readBodyCapped(res);
  return decodeBody(buf, src.search.charset || "");
}

function isRetriable(e) {
  const m = String((e && e.name) || "") + " " + String((e && e.message) || "");
  return /abort|timeout|timed out|network|connection|fetch failed|HTTP 5\d\d|HTTP 429/i.test(m);
}

function flipScheme(u) {
  if (u.startsWith("http://")) return "https://" + u.slice(7);
  if (u.startsWith("https://")) return "http://" + u.slice(8);
  return u;
}

// 超时/网络抖动重试：第二次换协议再打（有的站 80 端口被拖住、443 就正常）
async function httpGet(src, url, timeoutMs = 12000, tries = 2, deadline = 0) {
  let lastErr = null;
  for (let i = 0; i < tries; i++) {
    if (deadline && deadline - Date.now() < 1500) break;
    const left = deadline ? deadline - Date.now() : timeoutMs;
    const t = Math.max(1500, Math.min(timeoutMs, left));
    const u = i === 0 ? url : flipScheme(url);
    try {
      return await fetchOnce(src, u, t);
    } catch (e) {
      lastErr = e;
      if (i >= tries - 1 || !isRetriable(e)) break;
      await new Promise(r => setTimeout(r, 300));
    }
  }
  throw lastErr || new Error("timeout");
}

async function httpPost(src, url, body, timeoutMs = 12000) {
  const headers = { "user-agent": UA, "content-type": "application/x-www-form-urlencoded", ...(src.headers || {}) };
  const res = await fetch(url, { method: "POST", headers, body, redirect: "follow", signal: timeoutSignal(timeoutMs) });
  if (!res.ok) throw new Error("HTTP " + res.status);
  const buf = await readBodyCapped(res);
  return decodeBody(buf, src.search.charset || "");
}

// ============================ 搜索 ============================

function fillStr(s, key, page) {
  return String(s)
    .replace(/\{\{\s*key\s*\}\}/g, key)
    .replace(/\{\{\s*searchKey\s*\}\}/g, key)
    .replace(/\{\{\s*page\s*\}\}/g, String(page))
    .replace(/\{key\}/g, key)
    .replace(/\{page\}/g, String(page));
}

function cleanTitle(t) {
  return String(t || "").replace(/\u3000/g, " ").replace(/\s+/g, " ").trim();
}

function cleanAuthor(a) {
  let t = String(a || "").trim();
  for (const p of ["作者：", "作者:", "作 者：", "作 者:"]) {
    if (t.startsWith(p)) { t = t.slice(p.length).trim(); break; }
  }
  return t;
}

export async function searchSource(src, kw, timeoutMs = 4500) {
  if (!src || !src.enabled || !src.search.path) return [];
  const key = encodeURIComponent(kw);
  const path = fillStr(src.search.path, key, 1);
  const url = /^https?:/i.test(path) ? path : absUrl(src.base, path);
  if (!/^https?:/i.test(url)) return [];
  const page = src.search.method === "POST"
    ? await httpPost(src, url, fillStr(src.search.body || "", key, 1), timeoutMs)
    : await httpGet(src, url, timeoutMs);
  const doc = parseHtml(slimHtml(page));

  const listRule = ruleOf(src, "ruleSearch", "bookList");
  const listSel = listRule.split("&&")[0].trim();
  if (!listSel) return [];
  const items = selectRule(doc, listSel);

  const rName = ruleOf(src, "ruleSearch", "name");
  const rAuthor = ruleOf(src, "ruleSearch", "author");
  const rUrl = ruleOf(src, "ruleSearch", "bookUrl");
  const rIntro = ruleOf(src, "ruleSearch", "intro");
  const rKind = ruleOf(src, "ruleSearch", "kind");
  const rLatest = ruleOf(src, "ruleSearch", "lastChapter");

  const out = [];
  for (const it of items.slice(0, 16)) {
    const name = cleanTitle(evalJoin(it, rName, " "));
    if (!name || name.length > 80) continue;
    const link = evalJoin(it, rUrl, "");
    if (!link || link.startsWith("javascript")) continue;
    const urlAbs = absUrl(src.base, link);
    if (!/^https?:\/\//i.test(urlAbs)) continue;
    if (out.some(b => b.url === urlAbs)) continue;
    out.push({
      srcIdx: src.idx, srcName: src.name,
      name,
      author: cleanAuthor(cleanTitle(evalJoin(it, rAuthor, " "))),
      intro: cleanTitle(evalJoin(it, rIntro, " ")),
      kind: cleanTitle(evalJoin(it, rKind, " ")),
      latest: cleanTitle(evalJoin(it, rLatest, " ")),
      url: urlAbs,
    });
  }
  return out;
}

export async function searchAll(sources, kw, perSource = 6, opts = {}) {
  // 免费版 Worker 每次请求只有 10ms CPU，一次只解析几个源，多的直接不碰
  const maxSources = Math.max(1, Math.min(sources.length, opts.maxSources || 3));
  const list = sources.slice(0, maxSources);
  const perTimeout = opts.timeoutMs || 4500;
  const deadlineMs = opts.deadlineMs || 7000;
  const results = await Promise.all(list.map(async (s) => {
    const run = searchSource(s, kw, perTimeout).catch(() => []);
    const tm = new Promise(res => setTimeout(() => res([]), deadlineMs));
    return await Promise.race([run, tm]);
  }));
  let all = [];
  for (const r of results) for (const b of r.slice(0, perSource)) all.push(b);
  // 同名+同作者去重
  const seen = new Set();
  all = all.filter(b => {
    const k = b.name + "|" + b.author;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  // 关键词相关的排前面
  const q = kw.toLowerCase();
  const rank = (b) => {
    const n = b.name.toLowerCase();
    if (n === q) return 0;
    if (n.includes(q)) return 1;
    const qc = q.replace(/[^\p{L}\p{N}]/gu, "");
    if (qc && [...qc].every(c => n.includes(c))) return 2;
    return 3;
  };
  all.sort((a, b) => rank(a) - rank(b));
  return all.slice(0, 60);
}

// ============================ 目录 ============================

export async function loadToc(src, bookUrl) {
  const page = slimHtml(await httpGet(src, bookUrl, 15000, 2));

  // 快速通道：不建整页 DOM，直接扫字符串（免费版 Worker CPU 只有 10ms，目录页 100KB 建树会超时被掐）
  try {
    const fast = await fastLoadToc(src, page, bookUrl);
    if (fast) {
      fast.moreToc = tocPageUrls(fast.tocHtml || "", fast.tocUrl || bookUrl);
      return fast;
    }
  } catch {}

  const doc = parseHtml(page);

  const bname = evalJoin(doc, ruleOf(src, "ruleBookInfo", "name"), " ");
  const author = evalJoin(doc, ruleOf(src, "ruleBookInfo", "author"), " ");
  const intro = evalJoin(doc, ruleOf(src, "ruleBookInfo", "intro"), "\n");
  const kind = evalJoin(doc, ruleOf(src, "ruleBookInfo", "kind"), " ");
  const latest = evalJoin(doc, ruleOf(src, "ruleBookInfo", "lastChapter"), " ");

  let tocDoc = doc;
  let tocSwitched = false;
  let tocHtmlStr = page;
  let tocUrlUsed = bookUrl;
  const tocRule = ruleOf(src, "ruleBookInfo", "tocUrl");
  if (tocRule.trim()) {
    const links = evalRule(doc, tocRule);
    if (links.length) {
      const u = absUrl(src.base, links[0]);
      if (u && u !== bookUrl && /^https?:\/\//i.test(u)) {
        try {
          tocHtmlStr = slimHtml(await httpGet(src, u, 15000));
          tocDoc = parseHtml(tocHtmlStr);
          tocSwitched = true;
          tocUrlUsed = u;
        } catch {}
      }
    }
  }

  const listRule = ruleOf(src, "ruleToc", "chapterList");
  const chNameRule = ruleOf(src, "ruleToc", "chapterName");
  const chUrlRule = ruleOf(src, "ruleToc", "chapterUrl");

  let nodes = selectRule(tocDoc, listRule.trim());
  if (!nodes.length && tocSwitched) nodes = selectRule(doc, listRule.trim());

  const chapters = [];
  for (const n of nodes) {
    const t = cleanTitle(evalJoin(n, chNameRule, " "));
    const u = evalJoin(n, chUrlRule, "");
    if (!t || !u) continue;
    const ua = absUrl(src.base, u);
    if (!/^https?:\/\//i.test(ua)) continue;
    chapters.push({ t, u: ua });
  }
  if (!chapters.length) throw new Error("没解析出章节（这个书源可能已经失效）");
  return {
    chapters,
    name: cleanTitle(bname),
    author: cleanTitle(author),
    intro: cleanTitle(intro),
    kind: cleanTitle(kind),
    latest: cleanTitle(latest),
    tocHtml: tocHtmlStr,
    tocUrl: tocUrlUsed,
    moreToc: tocPageUrls(tocHtmlStr, tocUrlUsed),
  };
}

// 目录分页的其它页地址（index_2.html / page_2.html / 「下一页」）
export function tocPageUrls(html, curUrl) {
  const urls = [];
  const seen = new Set();
  const add = (href) => {
    if (!href || /^(javascript:|#|mailto:)/i.test(href)) return;
    const u = absUrl(curUrl, href);
    if (!/^https?:\/\//i.test(u)) return;
    if (u === curUrl || seen.has(u)) return;
    // 只认同一个目录下的分页链接
    try {
      const a = new URL(curUrl), b = new URL(u);
      const da = a.pathname.replace(/[^/]*$/, ""), db = b.pathname.replace(/[^/]*$/, "");
      if (da !== db) return;
    } catch { return; }
    seen.add(u);
    urls.push(u);
  };
  const re = /<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]{0,60}?)<\/a>/gi;
  let m;
  while ((m = re.exec(html))) {
    const href = m[1];
    const text = m[2].replace(/<[^>]+>/g, "").replace(/&[a-z#0-9]+;/gi, "").trim();
    if (/(index_|list_|page_|p_)\d+\.html?$/i.test(href) || /^(下一页|下页|下一頁|›|»|>)$/.test(text)) add(href);
  }
  if (urls.length > 40) urls.length = 40;
  return urls;
}

// 从一页目录 html 里抽章节（整本下载时翻目录页用）
export function tocChaptersFromHtml(src, html) {
  const listRule = ruleOf(src, "ruleToc", "chapterList").trim();
  const pairs = fastChapterPairs(html, listRule);
  const fast = pairs ? fastBuildChapters(src, pairs) : null;
  if (fast && fast.length) return fast;
  const doc = parseHtml(html);
  const nodes = selectRule(doc, listRule);
  const chNameRule = ruleOf(src, "ruleToc", "chapterName");
  const chUrlRule = ruleOf(src, "ruleToc", "chapterUrl");
  const out = [];
  for (const n of nodes) {
    const t = cleanTitle(evalJoin(n, chNameRule, " "));
    const u = evalJoin(n, chUrlRule, "");
    if (!t || !u) continue;
    const ua = absUrl(src.base, u);
    if (!/^https?:\/\//i.test(ua)) continue;
    out.push({ t, u: ua });
  }
  return out;
}

export async function loadTocPage(src, url, deadline = 0) {
  const html = slimHtml(await httpGet(src, url, 12000, 2, deadline));
  return { chapters: tocChaptersFromHtml(src, html), html };
}

// ============================ 正文 ============================

const PAGE_MARKER_SRC = "第\\s*[\\(（]\\s*(\\d+)\\s*/\\s*(\\d+)\\s*[\\)）]\\s*页";

function findPageMarker(s) {
  const re = new RegExp(PAGE_MARKER_SRC);
  const m = re.exec(s);
  if (!m) return null;
  const cur = parseInt(m[1], 10), tot = parseInt(m[2], 10);
  if (!tot || tot > 30 || !cur) return null;
  return { cur, tot, start: m.index, end: m.index + m[0].length };
}

export function friendlyErr(e) {
  const m = String((e && e.message) || e || "");
  if (/abort|timeout|timed out/i.test(m)) return "书源响应太慢（超时），重试了还是不行";
  if (/HTTP 5\d\d/.test(m)) return "书源站返回 " + m.replace(/^.*?(HTTP \d+).*$/, "$1") + "，站点可能在抽风";
  if (/HTTP 4\d\d/.test(m)) return "书源站返回 " + m.replace(/^.*?(HTTP \d+).*$/, "$1");
  if (/fetch failed|network|ENOTFOUND|EAI_AGAIN|ECONN|connection/i.test(m)) return "书源连不上（网络或站点问题）";
  return m || "书源可能失效了";
}

// 同一个章节分页的地址比较：/82774.html ↔ /82774_2.html ↔ /82774.html?page=2 都算同一章
function pageStem(u) {
  try {
    const x = new URL(u, "http://x/");
    const p = x.pathname.replace(/(_\d+)?(\.(html?|php|aspx?))?$/i, "");
    return x.host + p;
  } catch { return String(u).replace(/[?#].*$/, "").replace(/(_\d+)?(\.(html?|php|aspx?))?$/i, ""); }
}

// 正文总预算：免费版 Worker 的 waitUntil 只有 30 秒，留点余量
const CONTENT_BUDGET_MS = 20000;

export async function loadContent(src, url, opts = {}) {
  const budget = opts.budgetMs || CONTENT_BUDGET_MS;
  const deadline = Date.now() + budget;
  const out = [];
  let curUrl = url;
  let totalPages = 0, seenPage = 0;
  const seenUrls = [];

  for (let hop = 0; hop < 6; hop++) {
    let page;
    try {
      const t = hop === 0 ? 13000 : 9000;
      page = slimHtml(await httpGet(src, curUrl, t, hop === 0 ? 2 : 1, deadline));
    } catch (e) {
      // 第一页必须拿到；后面几页拿不到就把已经拿到的先给出去，别整章作废
      if (out.length) break;
      throw new Error(friendlyErr(e));
    }
    const contentRule = ruleOf(src, "ruleContent", "content");
    let vals = null;
    try { vals = fastExtractValues(page, contentRule); } catch { vals = null; }
    let doc = null;
    if (!vals || !vals.length) {
      doc = parseHtml(page);
      vals = evalRule(doc, contentRule);
    }
    if (!vals.length) {
      if (hop === 0) throw new Error("没解析出正文（这个书源可能失效了）");
      break;
    }
    let part = vals.join("\n");
    if (part.includes("<")) part = htmlToText(part);
    let marker = findPageMarker(part);
    if (!marker) {
      const m2 = findPageMarker(page);
      if (m2) { if (hop === 0) totalPages = m2.tot; seenPage = m2.cur; }
    } else {
      if (hop === 0) totalPages = marker.tot;
      seenPage = marker.cur;
      part = part.slice(0, marker.start) + part.slice(marker.end);
    }
    const rr = ruleOf(src, "ruleContent", "replaceRegex");
    if (rr.trim()) part = applyTextRegex(part, rr);
    out.push(part.trim());

    if (!totalPages || seenPage >= totalPages) break;
    if (deadline - Date.now() < 2500) break;
    const nextRule = ruleOf(src, "ruleContent", "nextContentUrl");
    if (!nextRule.trim()) break;
    if (!doc) doc = parseHtml(page);
    const links = evalRule(doc, nextRule);
    if (!links.length) break;
    const next = absUrl(src.base, links[0]);
    if (!/^https?:\/\//i.test(next) || next === curUrl || seenUrls.includes(next)) break;
    // 只跟同一章的分页，别跑到下一章去
    if (pageStem(next) !== pageStem(url)) break;
    seenUrls.push(curUrl);
    curUrl = next;
  }

  const text = out.join("\n").split("\n").map(l => l.trim()).filter(Boolean).join("\n");
  if (!text) throw new Error("正文是空的");
  if (opts.wantTotal && totalPages && seenPage && seenPage < totalPages) {
    return text + `\n\n（本章共 ${totalPages} 页，只取到第 ${seenPage} 页）`;
  }
  return text;
}
