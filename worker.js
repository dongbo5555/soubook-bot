// 搜书机器人 · Cloudflare Worker 版
// 在线：Legado 书源（搜书 / 目录 / 在线阅读）
// 本地：KV 书库（管理员发 .txt 入库）+ 公版书源（维基文库 / 古登堡 / IA）

import { normalizeSources, searchAll, searchSource, loadToc, loadTocPage, tocPageUrls, loadContent, htmlToText, decodeEntities, friendlyErr } from "./source.js";
import { decodeGbk } from "./gbk.js";
import { BUILTIN_SOURCES } from "./sources-data.js";

const ADMIN = (env) => (env.ADMIN_IDS || "").split(",").map(s => parseInt(s.trim(), 10)).filter(Boolean);

// ============================ Telegram ============================

async function tg(env, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  return r.json();
}
const send = (env, chat, text, kb) =>
  tg(env, "sendMessage", {
    chat_id: chat, text, disable_web_page_preview: true,
    reply_markup: kb ? { inline_keyboard: kb } : undefined,
  });
const edit = (env, chat, msgId, text, kb) =>
  tg(env, "editMessageText", {
    chat_id: chat, message_id: msgId, text, disable_web_page_preview: true,
    reply_markup: kb ? { inline_keyboard: kb } : undefined,
  });

// tg() 返回的是 Telegram 的整包响应，message_id 在 result 里（以前直接取 tip.message_id 是 undefined，
// editMessageText 就缺 message_id 报 400，导致「正在加载…」那条消息永远改不动）。
function msgIdOf(r) {
  if (!r) return 0;
  if (r.result && r.result.message_id) return r.result.message_id;
  return r.message_id || 0;
}

// 改不了（被删 / 太旧 / not modified）就补发一条，别让用户干等
async function editOrSend(env, chat, msgId, text, kb) {
  if (msgId) {
    const r = await edit(env, chat, msgId, text, kb).catch(() => null);
    if (r && r.ok) return r;
    if (r && /not modified/i.test(String(r.description || ""))) return r;
  }
  return send(env, chat, text, kb).catch(() => null);
}

async function sendDoc(env, chat, name, text) {
  const fd = new FormData();
  fd.append("chat_id", String(chat));
  fd.append("document", new Blob([text], { type: "text/plain" }), name.replace(/[\\/:*?"<>|]/g, "_").slice(0, 80));
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendDocument`, { method: "POST", body: fd });
  const j = await r.json();
  if (!j.ok) await send(env, chat, "发送失败：" + (j.description || r.status));
}

// ============================ KV ============================

async function kvPut(env, key, obj) {
  await env.BOOKS.put(key, JSON.stringify(obj), { expirationTtl: 86400 });
}
async function kvGet(env, key) {
  const t = await env.BOOKS.get(key);
  if (!t) return null;
  try { return JSON.parse(t); } catch { return null; }
}

async function loadIndex(env) {
  const t = await env.BOOKS.get("index.json");
  if (!t) return [];
  try { return JSON.parse(t); } catch { return []; }
}
async function saveIndex(env, idx) { await env.BOOKS.put("index.json", JSON.stringify(idx)); }

async function rebuild(env) {
  const idx = []; let cursor;
  do {
    const l = await env.BOOKS.list({ prefix: "books/", cursor });
    for (const k of l.keys) idx.push({ key: k.name, title: k.name.slice(6).replace(/\.txt$/i, ""), size: k.metadata?.size || 0 });
    cursor = l.list_complete ? undefined : l.cursor;
  } while (cursor);
  idx.sort((a, b) => a.title.localeCompare(b.title, "zh"));
  await saveIndex(env, idx);
  return idx;
}

function fmtSize(n) { return n > 1048576 ? (n / 1048576).toFixed(1) + "MB" : Math.max(1, Math.round(n / 1024)) + "KB"; }

function splitText(text, max) {
  const out = [];
  let cur = "";
  for (const line of String(text).split("\n")) {
    if (cur && cur.length + line.length + 1 > max) { out.push(cur); cur = ""; }
    if (line.length > max) {
      for (let i = 0; i < line.length; i += max) out.push(line.slice(i, i + max));
    } else {
      cur = cur ? cur + "\n" + line : line;
    }
  }
  if (cur) out.push(cur);
  return out;
}

function cleanPlain(s) {
  let t = String(s || "");
  if (t.includes("<")) t = htmlToText(t);
  return t.replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
}

// ============================ 本地 KV 书库 ============================

async function libSearch(env, chat, kw) {
  const idx = await loadIndex(env);
  if (!idx.length) return;
  const words = kw.toLowerCase().split(/\s+/).filter(Boolean);
  const hits = idx.filter(b => words.every(w => b.title.toLowerCase().includes(w)));
  if (!hits.length) return;
  const st = { kw, hits: hits.map(b => ({ key: b.key, title: b.title, size: b.size })), page: 0 };
  await kvPut(env, "l:" + chat, st);
  const v = libView(st, 0);
  await send(env, chat, v.text, v.kb);
}

function libView(st, page) {
  const per = 8;
  const pages = Math.max(1, Math.ceil(st.hits.length / per));
  page = Math.min(Math.max(page, 0), pages - 1);
  const rows = [];
  st.hits.slice(page * per, page * per + per).forEach((b, i) => {
    const idx = page * per + i;
    rows.push([{ text: `${b.title.slice(0, 30)} (${fmtSize(b.size)})`, callback_data: "dl:" + idx }]);
  });
  const nav = [];
  if (page > 0) nav.push({ text: "⬅ 上一页", callback_data: "lp:" + (page - 1) });
  if (page < pages - 1) nav.push({ text: "下一页 ➡", callback_data: "lp:" + (page + 1) });
  if (nav.length) rows.push(nav);
  return { text: `📚 书库找到 ${st.hits.length} 本（第 ${page + 1}/${pages} 页），点书名下载 TXT：`, kb: rows };
}

async function download(env, chat, key) {
  const buf = await env.BOOKS.get(key, "arrayBuffer");
  if (!buf) return send(env, chat, "这本书不在了，发 /reload 刷新索引。");
  const name = key.slice(6);
  const fd = new FormData();
  fd.append("chat_id", String(chat));
  fd.append("document", new Blob([buf], { type: "text/plain" }), name);
  fd.append("caption", `《${name.replace(/\.txt$/i, "")}》`);
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendDocument`, { method: "POST", body: fd });
  const j = await r.json();
  if (!j.ok) await send(env, chat, "发送失败：" + (j.description || r.status));
}

async function addBook(env, chat, title, bytes) {
  const key = "books/" + title.replace(/[\\/:*?"<>|]/g, "_") + ".txt";
  await env.BOOKS.put(key, bytes, { metadata: { size: bytes.byteLength } });
  const idx = await loadIndex(env);
  const ex = idx.find(b => b.key === key);
  if (ex) ex.size = bytes.byteLength;
  else idx.push({ key, title: key.slice(6, -4), size: bytes.byteLength });
  await saveIndex(env, idx);
  await send(env, chat, `已入库《${title}》(${fmtSize(bytes.byteLength)})，书库共 ${idx.length} 本。`);
}

// ============================ 在线书源 ============================

async function loadSources(env) {
  let arr = null;
  try {
    const t = await env.BOOKS.get("sources.json");
    if (t) arr = JSON.parse(t);
  } catch { arr = null; }
  if (!Array.isArray(arr) || !arr.length) arr = BUILTIN_SOURCES;
  const out = normalizeSources(arr);
  // 爱下电子书是写死在代码里的书源（不走 Legado 规则），补一个虚拟书源对象让后面的流程能查到
  if (!out.some(s => s.ix)) out.push(IX_SRC);
  return out;
}

function resultView(q, page) {
  const per = 8;
  const total = q.books.length;
  const pages = Math.max(1, Math.ceil(total / per));
  page = Math.min(Math.max(page, 0), pages - 1);
  const rows = [];
  q.books.slice(page * per, page * per + per).forEach((b, i) => {
    const idx = page * per + i;
    const src = String(b.srcName || "").replace(/[^\u4e00-\u9fa5A-Za-z0-9]/g, "").slice(0, 5);
    const label = `《${String(b.name).slice(0, 20)}》${b.author ? " " + String(b.author).slice(0, 8) : ""}${src ? " [" + src + "]" : ""}`;
    rows.push([{ text: label, callback_data: "ob:" + idx }]);
  });
  const nav = [];
  if (page > 0) nav.push({ text: "⬅ 上一页", callback_data: "oq:" + (page - 1) });
  if (page < pages - 1) nav.push({ text: "下一页 ➡", callback_data: "oq:" + (page + 1) });
  if (nav.length) rows.push(nav);
  return { text: `🔍《${q.kw}》搜到 ${total} 本（第 ${page + 1}/${pages} 页）\n点书名看简介和目录：`, kb: rows };
}

// 免费版 Worker 每次请求只有 10ms CPU：一次解析二十来个搜索页肯定超，整个任务会被云端掐掉。
// 所以默认只挑实测能用的几个源（按优先级），源数可以在 wrangler.toml 里用 SEARCH_MAX 调。
const PREFERRED_SRC = ["阅友", "小说p", "去看小说", "滋滋", "第九中文", "E眼", "奇人", "一流书院", "永远的神"];
function pickSources(env, sources) {
  let max = parseInt((env && env.SEARCH_MAX) || "3", 10);
  if (!Number.isFinite(max) || max < 1) max = 3;
  // 爱下电子书是代码里单独走的（不走 Legado 规则），这里排除掉，免得重复搜
  const pool = sources.filter(s => !s.ix);
  max = Math.min(max, pool.length);
  const picked = [];
  for (const kw of PREFERRED_SRC) {
    if (picked.length >= max) break;
    const s = pool.find(x => x.name.includes(kw) && !picked.includes(x));
    if (s) picked.push(s);
  }
  for (const s of pool) { if (picked.length >= max) break; if (!picked.includes(s)) picked.push(s); }
  return picked;
}

async function onlineSearch(env, chat, kw) {
  zlibSetEnv(env);
  let sources = [];
  try { sources = pickSources(env, await loadSources(env)); } catch (e) { console.log("loadSources err", (e && e.message) || e); }

  let tip = null;
  try { tip = await send(env, chat, `🔍 正在搜《${kw}》…（${sources.length} 个在线书源 + Z-Library + 爱下电子书）`); } catch {}
  const mid = msgIdOf(tip);

  // Z-Library、爱下电子书和普通书源并发搜；它们抽风/超时就当没有，不影响其它源
  const zlP = Promise.race([
    zlibSearch(kw, 6).catch(() => []),
    new Promise(res => setTimeout(() => res([]), 6500)),
  ]);
  const ixP = Promise.race([
    ixSearch(kw, 6).catch(() => []),
    new Promise(res => setTimeout(() => res([]), 6500)),
  ]);
  let books = [];
  if (sources.length) {
    try {
      books = await searchAll(sources, kw, 6, { maxSources: sources.length, timeoutMs: 4500, deadlineMs: 7000 });
    } catch (e) { console.log("search err", (e && e.stack) || e); books = []; }
  }
  try {
    const zl = await zlP;
    if (zl && zl.length) books = books.concat(zl);
  } catch {}
  try {
    const ix = await ixP;
    if (ix && ix.length) books = books.concat(ix);
  } catch {}

  let v;
  if (!books.length) {
    v = { text: `没搜到《${kw}》。可能是书源这会儿抽风，换个关键词或过一会儿再试。`, kb: null };
  } else {
    try { await kvPut(env, "q:" + chat, { kw, books, page: 0 }); } catch (e) { console.log("kvPut q err", (e && e.message) || e); }
    v = resultView({ kw, books }, 0);
  }

  await editOrSend(env, chat, mid, v.text, v.kb);
}

function tocView(st, page) {
  const per = 8;
  const chapters = st.chapters;
  const pages = Math.max(1, Math.ceil(chapters.length / per));
  page = Math.min(Math.max(page, 0), pages - 1);
  const rows = [];
  if (page === 0) rows.push([{ text: "📥 下载整本 TXT", callback_data: "db:0" }]);
  chapters.slice(page * per, page * per + per).forEach((c, i) => {
    rows.push([{ text: String(c.t).slice(0, 40), callback_data: "oc:" + (page * per + i) }]);
  });
  const nav = [];
  if (page > 0) nav.push({ text: "⬅ 上一页", callback_data: "tp:" + (page - 1) });
  if (page < pages - 1) nav.push({ text: "下一页 ➡", callback_data: "tp:" + (page + 1) });
  if (nav.length) rows.push(nav);
  const info = st.info || {};
  let text = `《${st.book.name}》\n`;
  if (info.author) text += `作者：${info.author}\n`;
  if (info.kind) text += `分类：${String(info.kind).slice(0, 60)}\n`;
  text += `来源：${st.book.srcName}\n`;
  if (info.intro) text += `\n${cleanPlain(info.intro).slice(0, 400)}\n`;
  text += `\n📑 共 ${chapters.length} 章 · 第 ${page + 1}/${pages} 页，点章节阅读`;
  return { text, kb: rows };
}

async function openBook(env, chat, idx) {
  const q = await kvGet(env, "q:" + chat);
  const b = q && q.books && q.books[idx];
  if (!b) { await send(env, chat, "这本书的信息过期了，重新搜一下。"); return; }
  // Z-Library：没有章节目录，直接给整本文件下载
  if (b.zlib) {
    const z = b.zlib;
    let text = `📚《${b.name}》\n`;
    if (b.author) text += `作者：${b.author}\n`;
    text += `格式：${String(z.ext || "文件").toUpperCase()}${z.size ? " · " + z.size : ""}\n`;
    if (z.lang || z.year) text += `${z.lang || ""}${z.lang && z.year ? " · " : ""}${z.year || ""}\n`;
    text += `来源：Z-Library\n\n点下面按钮，把整本文件直接发给你（原格式）。`;
    return await send(env, chat, text, [[{ text: `📥 下载整本 ${String(z.ext || "").toUpperCase() || "文件"}`, callback_data: "zdl:" + idx }]]);
  }
  const sources = await loadSources(env);
  const src = sources.find(s => s.idx === b.srcIdx);
  if (!src) { await send(env, chat, "这个书源不在了，重新搜一下。"); return; }
  const tip = await send(env, chat, `📖 正在加载《${b.name}》的目录…`).catch(() => null);
  const mid = msgIdOf(tip);
  let toc;
  try { toc = await srcLoadToc(src, b.url); }
  catch (e) { await editOrSend(env, chat, mid, `《${b.name}》加载失败：${friendlyErr(e)}`); return; }

  // 目录分页补全：最多再抓 5 页 / 8 秒，抓不到就先用手上这些
  try {
    const seenU = [toc.tocUrl || b.url];
    const queue = (toc.moreToc || []).slice();
    const have = new Set(toc.chapters.map(c => c.u));
    const until = Date.now() + 8000;
    let pages = 0;
    while (queue.length && pages < 5 && Date.now() < until) {
      const u = queue.shift();
      if (seenU.includes(u)) continue;
      seenU.push(u);
      pages++;
      try {
        const r = await loadTocPage(src, u, until + 4000);
        for (const c of r.chapters) if (!have.has(c.u)) { have.add(c.u); toc.chapters.push(c); }
        for (const m of tocPageUrls(r.html, u)) if (!seenU.includes(m) && !queue.includes(m)) queue.push(m);
      } catch (e) { console.log("openBook toc page err", (e && e.message) || e); }
    }
    toc.moreToc = queue.filter(x => !seenU.includes(x));
  } catch {}
  const st = {
    book: b, chapters: toc.chapters, page: 0,
    tocUrl: toc.tocUrl || b.url, moreToc: toc.moreToc || [],
    info: {
      name: toc.name || b.name,
      author: toc.author || b.author || "",
      intro: toc.intro || b.intro || "",
      kind: toc.kind || b.kind || "",
      latest: toc.latest || b.latest || "",
    },
  };
  await kvPut(env, "t:" + chat, st);
  const v = tocView(st, 0);
  await editOrSend(env, chat, mid, v.text, v.kb);
}

async function readChapter(env, chat, idx, asFile) {
  const st = await kvGet(env, "t:" + chat);
  const ch = st && st.chapters && st.chapters[idx];
  if (!ch) { await send(env, chat, "章节过期了，重新点一次书。"); return; }
  const sources = await loadSources(env);
  const src = sources.find(s => s.idx === st.book.srcIdx);
  if (!src) { await send(env, chat, "这个书源不在了。"); return; }
  let tip = null;
  if (!asFile) tip = await send(env, chat, `📖 正在读取「${ch.t}」…`).catch(() => null);
  const mid = msgIdOf(tip);
  let text;
  try { text = await srcLoadContent(src, ch.u, { wantTotal: true }); }
  catch (e) {
    const msg = `「${ch.t}」没取到正文：${friendlyErr(e)}\n点下面按钮重试一次。`;
    await editOrSend(env, chat, mid, msg, [[{ text: "🔄 重新读取", callback_data: "oc:" + idx }]]);
    return;
  }
  if (asFile) {
    await sendDoc(env, chat, `${st.book.name}-${ch.t}.txt`, text);
    return;
  }
  await editOrSend(env, chat, mid, `📖 ${ch.t}`);
  const parts = splitText(text, 3800);
  const limit = 4;
  for (let i = 0; i < Math.min(parts.length, limit); i++) await send(env, chat, parts[i]);
  if (parts.length > limit) {
    await send(env, chat, `… 本章共 ${text.length} 字，还有 ${parts.length - limit} 段，点下面按钮下载整章 TXT。`);
  }
  await send(env, chat, `《${st.book.name}》· ${ch.t}`, [[{ text: "📥 下载本章 TXT", callback_data: "od:" + idx }]]);
}

// ============================ 整本下载 ============================
// 免费版 Worker：一次请求最多 50 个子请求、waitUntil 只有 30 秒，所以整本下载分批发。
// 每批处理几章 → 存 KV → 进度消息更新；剩下的靠定时任务（cron，每分钟一次）自动续跑，也可点按钮手动续。

const JOB_TTL = 86400;
const jobKey = (chat) => "job:" + chat;
const COOL_MS = 10 * 60 * 1000;      // 书源站整站抽风时，暂停 10 分钟再试
const MAX_TRY = 3;                    // 同一章最多试 3 次（跨批次），还不行才算失败

// 这几类错是「书源站/网络抽风」，过会儿可能就好；404/解析不到就别白试
const RETRIABLE_ERR = /HTTP 5\d\d|HTTP 429|timeout|timed out|abort|network|fetch failed|connection|超时|连不上|抽风/i;
function retriableErr(e) {
  return RETRIABLE_ERR.test(String((e && e.message) || e || ""));
}

function jobProgress(job) {
  const pend = (job.retry && job.retry.length) || 0;
  return `📥 下载中《${job.name}》… ${job.idx}/${job.total} 章`
    + (job.fail.length ? `（失败 ${job.fail.length}）` : "")
    + (pend ? `（待重试 ${pend}）` : "");
}

async function startDownload(env, chat, mid) {
  const st = await kvGet(env, "t:" + chat);
  if (!st || !st.chapters || !st.chapters.length) { await send(env, chat, "目录过期了，重新搜一次这本书。"); return; }
  // 爱下电子书有站点自己的整本 TXT，不用一章章抓
  if (st.book && st.book.ix) return await ixDownload(env, chat, st.book);
  const old = await kvGet(env, jobKey(chat));
  if (old && !old.done) {
    await send(env, chat, `《${old.name}》还在下载中（${old.idx}/${old.total} 章），下完会自动发给你。`);
    return;
  }
  const job = {
    chat,
    name: st.book.name,
    srcName: st.book.srcName || "",
    srcIdx: st.book.srcIdx,
    chapters: st.chapters.slice(),
    total: st.chapters.length,
    idx: 0,
    tocQueue: (st.moreToc || []).slice(),
    tocSeen: [st.tocUrl || ""],
    curPart: 0,
    curSize: 0,
    ok: 0,
    fail: [],
    retry: [],
    ftries: {},
    coolUntil: 0,
    msgId: 0,
    started: Date.now(),
    done: false,
  };
  const tip = await send(env, chat, `📥 开始下载《${job.name}》… 0/${job.total} 章`).catch(() => null);
  job.msgId = msgIdOf(tip);
  await env.BOOKS.put(jobKey(chat), JSON.stringify(job), { expirationTtl: JOB_TTL });
  await pumpJob(env, chat, { reqBudget: 42, timeBudget: 15000 });
}

async function pumpJob(env, chat, opts = {}) {
  const key = jobKey(chat);
  const raw = await env.BOOKS.get(key);
  if (!raw) return;
  let job;
  try { job = JSON.parse(raw); } catch { return; }
  if (job.done) return;

  // 兼容老版本存下来的作业：补上重试队列 / 计数 / 冷却字段
  if (!Array.isArray(job.retry)) job.retry = [];
  if (!job.ftries || typeof job.ftries !== "object") job.ftries = {};
  if (!Array.isArray(job.fail)) job.fail = [];
  // 书源站刚判过「抽风」，冷却没到就先不动（手动点「继续下载」用 force 跳过）
  if (!opts.force && job.coolUntil && job.coolUntil > Date.now()) return;

  const srcs = await loadSources(env);
  const src = srcs.find(s => s.idx === job.srcIdx);
  if (!src) {
    job.done = true;
    await env.BOOKS.put(key, JSON.stringify(job), { expirationTtl: JOB_TTL });
    await send(env, chat, `《${job.name}》的书源不在了，下载停了。`);
    return;
  }

  const reqBudget = opts.reqBudget || 42;
  const timeBudget = opts.timeBudget || 15000;
  const t0 = Date.now();
  const deadline = t0 + timeBudget;
  let used = 0;
  const pieces = [];

  // 1) 先把目录分页补全（有些站目录分好几页）
  while (job.tocQueue.length && used + 2 < reqBudget && Date.now() < deadline - 2000) {
    const u = job.tocQueue.shift();
    if (job.tocSeen.includes(u)) continue;
    job.tocSeen.push(u);
    used++;
    try {
      const r = await loadTocPage(src, u, deadline);
      const have = new Set(job.chapters.map(c => c.u));
      for (const c of r.chapters) if (!have.has(c.u)) { have.add(c.u); job.chapters.push(c); }
      for (const m of tocPageUrls(r.html, u)) if (!job.tocSeen.includes(m) && !job.tocQueue.includes(m)) job.tocQueue.push(m);
      job.total = job.chapters.length;
    } catch (e) { console.log("toc page err", (e && e.message) || e); }
  }

  // 2) 抓正文（一章一次，每章最多 3 页）
  //    失败不直接判死：书源抽风的错进重试队列（跨批次最多试 3 次）；
  //    连着几章都挂说明书源站在抽风，直接歇 10 分钟，别把剩下的章节一次性全划成失败。
  let cf = 0;         // 连续失败次数
  let cooled = false; // 本批是否因为书源抽风而暂停
  while (!job.tocQueue.length && (job.idx < job.chapters.length || job.retry.length) && used + 6 <= reqBudget && Date.now() < deadline - 3000) {
    const fromRetry = job.idx >= job.chapters.length;
    const ci = fromRetry ? job.retry[0] : job.idx;
    if (ci === undefined) break;
    if (fromRetry) job.retry.shift(); else job.idx++;
    const ch = job.chapters[ci];
    if (!ch) continue;
    used += 6;  // 一章最多 3 页、每页最多重试 1 次 = 6 个子请求
    try {
      const t = await srcLoadContent(src, ch.u, { budgetMs: 12000 });
      pieces.push(`\n\n${ch.t}\n\n${t}`);
      job.ok++;
      delete job.ftries[ci];
      cf = 0;
    } catch (e) {
      cf++;
      const msg = friendlyErr(e);
      const n = (job.ftries[ci] || 0) + 1;
      if (!retriableErr(e) || n >= MAX_TRY) {
        delete job.ftries[ci];
        job.fail.push({ i: ci, t: ch.t, e: msg });
      } else {
        job.ftries[ci] = n;
        job.retry.push(ci);
      }
      if (cf >= 3) {
        job.coolUntil = Date.now() + COOL_MS;
        cooled = true;
        break;
      }
    }
  }

  // 3) 文本分段落 KV（每段 ~10 万字，避免末尾一次读太多）
  if (pieces.length) {
    const pk = `jp:${chat}:${job.curPart}`;
    const prev = job.curSize > 0 ? ((await env.BOOKS.get(pk)) || "") : "";
    const txt = prev + pieces.join("");
    await env.BOOKS.put(pk, txt, { expirationTtl: JOB_TTL });
    job.curSize = txt.length;
    if (txt.length > 100000) { job.curPart++; job.curSize = 0; }
  }

  const doneAll = !job.tocQueue.length && job.idx >= job.chapters.length && !job.retry.length;

  if (!doneAll) {
    await env.BOOKS.put(key, JSON.stringify(job), { expirationTtl: JOB_TTL });
    const txt = jobProgress(job) + (cooled
      ? `\n书源站这会儿在抽风（连续几章都打不开），先歇 10 分钟，到点会自动接着下；也可以点按钮马上再试。`
      : `\n剩下的会自动接着下（每分钟一批），也可以点按钮马上继续。`);
    if (job.msgId) {
      const r = await edit(env, chat, job.msgId, txt, [[{ text: "▶ 继续下载", callback_data: "dp:0" }]]).catch(() => null);
      if (!(r && r.ok)) await send(env, chat, txt, [[{ text: "▶ 继续下载", callback_data: "dp:0" }]]).catch(() => null);
    } else {
      await send(env, chat, txt, [[{ text: "▶ 继续下载", callback_data: "dp:0" }]]).catch(() => null);
    }
    return;
  }

  // 4) 收尾：拼成一个 txt 发出去
  const parts = job.curPart + (job.curSize > 0 ? 1 : 0);
  let body = "";
  for (let i = 0; i < parts; i++) body += (await env.BOOKS.get(`jp:${chat}:${i}`)) || "";
  let text = `《${job.name}》\n` + (job.srcName ? `来源：${job.srcName}\n` : "") + body.replace(/^\n+/, "");
  const failLines = job.fail.map(f => (typeof f === "string" ? f : `${f.t}（${f.e}）`));
  if (failLines.length) text += `\n\n【未取到的章节】\n` + failLines.slice(0, 30).join("\n") + (failLines.length > 30 ? `\n…等共 ${failLines.length} 章` : "");

  await sendDoc(env, chat, job.name + (job.suffix || "") + ".txt", text);
  const doneMsg = `✅《${job.name}》下载完成：成功 ${job.ok}/${job.total} 章` + (job.fail.length ? `，失败 ${job.fail.length} 章` : "") + `，TXT 上面发你了。`;
  job.done = true;
  if (job.fail.length) {
    // 有失败的章节就别把作业删了，留个按钮让用户过会儿还能补
    job.retry = [];
    job.coolUntil = 0;
    await env.BOOKS.put(key, JSON.stringify(job), { expirationTtl: JOB_TTL });
    const kb = [[{ text: "🔄 重试失败章节", callback_data: "dr:0" }]];
    const m2 = doneMsg + `\n失败的章节可以点下面按钮再补一次。`;
    if (job.msgId) await editOrSend(env, chat, job.msgId, m2, kb);
    else await send(env, chat, m2, kb);
  } else {
    if (job.msgId) await editOrSend(env, chat, job.msgId, doneMsg);
    else await send(env, chat, doneMsg);
    try { await env.BOOKS.delete(key); } catch {}
  }

  for (let i = 0; i < parts; i++) { try { await env.BOOKS.delete(`jp:${chat}:${i}`); } catch {} }
}


// ============================ Z-Library 在线书源 ============================
// 这个站前面有一层浏览器校验：没带对 cookie 会回 503 + 一段让浏览器算口令的 JS。
// 口令算法：页面里的 c 是一串 40 位十六进制，n = parseInt(c[0], 16)，
// 找最小的 i，使 sha1(c + i) 的第 n、n+1 个字节分别等于 0xb0、0x0b；
// 然后带上 c_token = c + i、c_time=0.0264、bsrv=<响应里发的> 重新请求就能进。
const ZLIB_BASE = "https://zh.zlib.bz";
const ZLIB_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";
let zlibBsrv = "", zlibTok = "", zlibCtime = "0.0264";
// 可选：在 Cloudflare 变量里配 ZLIB_COOKIE（浏览器登录 Z-Library 后的整条 cookie），
// 配了就用账号的下载额度（匿名每天只有 5 次）
let zlibUserCookie = "";
let zlibEnv = null;
// ZLIB_COOKIE 里如果带了浏览器复制的 c_token / c_time / bsrv（旧的一次性校验值），
// 和我们新算出来的同名 cookie 一起发出去，服务器会读前面那个旧值 → 一直 503。
// 这三项由代码自己维护，这里先把它们从用户 cookie 里剥掉。
function zlibCleanUserCookie(s) {
  return String(s || "").split(";").map(x => x.trim()).filter(x => {
    if (!x) return false;
    const k = x.split("=")[0].trim().toLowerCase();
    return k !== "c_token" && k !== "c_time" && k !== "bsrv";
  }).join("; ");
}
function zlibSetEnv(env) {
  if (env) zlibEnv = env;
  if (env && env.ZLIB_COOKIE) zlibUserCookie = zlibCleanUserCookie(env.ZLIB_COOKIE);
}
const zlibSolved = {};
// 站点目前就轮这两个挑战串，答案固定，省掉每次开机重算
const ZLIB_KNOWN = { "82B465AD16BED311E52338A26230555DD61E2B7E": 18441, "53EF29F4031C24912354EB3BAE242AC5D6019F6D": 9083 };
// 自检记录：出问题时 /zl 的提示和 /zdiag 能看到卡在哪一步
let zlibDiag = { at: 0, url: "", steps: [] };
function zlibDiagReset(url) { zlibDiag = { at: Date.now(), url: String(url), steps: [] }; }
function zlibDiagAdd(s) { if (zlibDiag.steps.length < 20) zlibDiag.steps.push(String(s).slice(0, 240)); }

// 只处理 ASCII、长度 < 56 的串，单块 SHA-1；结果写进共享数组，循环里不分配内存
const _zW = new Int32Array(80);
const _zH = new Int32Array(5);
function zlibSha1Words(str) {
  const W = _zW;
  const len = str.length;
  let w0 = 0;
  for (let i = 0; i < len; i++) {
    w0 = (w0 << 8) | (str.charCodeAt(i) & 0xff);
    if ((i & 3) === 3) { W[i >> 2] = w0; w0 = 0; }
  }
  const rem = len & 3;
  if (rem) {
    const idx = len >> 2;
    W[idx] = (w0 << (8 * (4 - rem))) | (0x80 << (8 * (3 - rem)));
    for (let k = idx + 1; k < 15; k++) W[k] = 0;
  } else {
    W[len >> 2] = 0x80000000;
    for (let k = (len >> 2) + 1; k < 15; k++) W[k] = 0;
  }
  W[15] = len * 8;
  for (let t = 16; t < 80; t++) {
    const x = W[t - 3] ^ W[t - 8] ^ W[t - 14] ^ W[t - 16];
    W[t] = (x << 1) | (x >>> 31);
  }
  let a = 0x67452301, b = 0xEFCDAB89, c = 0x98BADCFE, d = 0x10325476, e = 0xC3D2E1F0;
  for (let t = 0; t < 80; t++) {
    let f, k;
    if (t < 20) { f = (b & c) | (~b & d); k = 0x5A827999; }
    else if (t < 40) { f = b ^ c ^ d; k = 0x6ED9EBA1; }
    else if (t < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8F1BBCDC; }
    else { f = b ^ c ^ d; k = 0xCA62C1D6; }
    const tmp = (((a << 5) | (a >>> 27)) + f + e + k + W[t]) | 0;
    e = d; d = c; c = (b << 30) | (b >>> 2); b = a; a = tmp;
  }
  _zH[0] = (0x67452301 + a) | 0; _zH[1] = (0xEFCDAB89 + b) | 0;
  _zH[2] = (0x98BADCFE + c) | 0; _zH[3] = (0x10325476 + d) | 0;
  _zH[4] = (0xC3D2E1F0 + e) | 0;
}

function zlibSolve(c) {
  if (ZLIB_KNOWN[c] != null) return ZLIB_KNOWN[c];
  if (zlibSolved[c] != null) return zlibSolved[c];
  const n = parseInt(c[0], 16);
  if (!Number.isFinite(n) || n < 0 || n > 18) return -1;
  const wi = n >> 2, sh = 24 - (n & 3) * 8;
  const wi2 = (n + 1) >> 2, sh2 = 24 - ((n + 1) & 3) * 8;
  const t0 = Date.now();
  for (let i = 0; i < 400000; i++) {
    zlibSha1Words(c + i);
    if (((_zH[wi] >>> sh) & 255) === 0xb0 && ((_zH[wi2] >>> sh2) & 255) === 0x0b) {
      zlibSolved[c] = i;
      zlibDiagAdd("solved " + c.slice(0, 8) + " i=" + i + " ms=" + (Date.now() - t0));
      return i;
    }
  }
  zlibDiagAdd("unsolved " + c.slice(0, 8) + " ms=" + (Date.now() - t0));
  return -1;
}

async function zlibFetchOk(url) {
  zlibDiagReset(url);
  let res = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    if (attempt >= 1) await new Promise(r => setTimeout(r, Math.min(1200, 300 * attempt)));
    const tReq = Date.now();
    const h = {
      "user-agent": ZLIB_UA,
      "accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
      "referer": ZLIB_BASE + "/",
    };
    const ck = [];
    // 动态校验值放前面（新值优先），登录 cookie 放后面
    if (zlibBsrv) ck.push("bsrv=" + zlibBsrv);
    if (zlibTok) ck.push("c_token=" + zlibTok, "c_time=" + zlibCtime);
    if (zlibUserCookie) ck.push(zlibUserCookie);
    if (ck.length) h["cookie"] = ck.join("; ");
    const ckNames = ck.map(x => x.split("=")[0].trim()).join(",");
    try {
      res = await fetch(url, { headers: h, redirect: "follow" });
    } catch (e) {
      zlibDiagAdd("a" + attempt + " fetch err " + ((e && e.message) || e));
      throw e;
    }
    // Workers 里多个 set-cookie 要用 getSetCookie，普通 get 只给第一个
    let sc = "";
    try {
      const arr = (typeof res.headers.getSetCookie === "function") ? res.headers.getSetCookie() : [];
      sc = (arr && arr.length ? arr.join("; ") : (res.headers.get("set-cookie") || ""));
    } catch { sc = res.headers.get("set-cookie") || ""; }
    const mb = /bsrv=([0-9a-fA-F]+)/.exec(sc);
    if (mb) zlibBsrv = mb[1];
    const ct = res.headers.get("content-type") || "";
    zlibDiagAdd("a" + attempt + " status=" + res.status + " " + (mb ? "bsrv" : "no-bsrv") + " ck=" + ck.length + (ckNames ? " [" + ckNames + "]" : ""));
    if (res.status !== 503) return res;
    if (!/text\/html/i.test(ct)) return res;
    const t = await res.text();
    const mc = /a0_0x2a54=\['([0-9A-F]+)'/.exec(t) || /\[['"]([0-9A-F]{40})['"]\]/.exec(t);
    if (!mc) {
      zlibDiagAdd("a" + attempt + " 503 no-token len=" + t.length);
      return new Response(t, { status: 503, headers: { "content-type": "text/html; charset=utf-8" } });
    }
    const c = mc[1];
    const i = zlibSolve(c);
    if (i < 0) {
      zlibDiagAdd("a" + attempt + " solve-fail " + c.slice(0, 8));
      return new Response(t, { status: 503, headers: { "content-type": "text/html; charset=utf-8" } });
    }
    zlibTok = c + i;
    // 和浏览器一样，c_time 用这次算口令实际花的时间（秒）
    zlibCtime = (((Date.now() - tReq) / 1000) || 0.03).toFixed(4);
    zlibDiagAdd("challenge tok=" + c.slice(0, 8) + " i=" + i + " ctime=" + zlibCtime);
    // 算出来的答案存一份，下次别的实例直接查表，不用再烧 CPU
    if (zlibEnv && zlibEnv.BOOKS) {
      try {
        const cur = JSON.parse((await zlibEnv.BOOKS.get("zlib:tok")) || "{}");
        if (cur[c] == null) { cur[c] = i; await zlibEnv.BOOKS.put("zlib:tok", JSON.stringify(cur)); }
      } catch {}
    }
  }
  return res;
}

function zlibDecode(s) {
  return String(s || "")
    .replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#0*39;|&apos;/g, "'")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ")
    .replace(/&#x([0-9a-fA-F]+);/g, (m, x) => { try { return String.fromCodePoint(parseInt(x, 16)); } catch { return m; } })
    .replace(/&#(\d+);/g, (m, x) => { try { return String.fromCodePoint(parseInt(x, 10)); } catch { return m; } });
}

async function zlibSearch(kw, limit = 8) {
  // 查表：上次算出来的挑战答案
  if (zlibEnv && zlibEnv.BOOKS) {
    try {
      const m = JSON.parse((await zlibEnv.BOOKS.get("zlib:tok")) || "{}");
      for (const k in m) if (ZLIB_KNOWN[k] == null && Number.isFinite(m[k])) ZLIB_KNOWN[k] = m[k];
    } catch {}
  }
  const url = ZLIB_BASE + "/s/" + encodeURIComponent(kw);
  const res = await zlibFetchOk(url);
  if (!res.ok) {
    zlibDiagAdd("final status=" + res.status);
    throw new Error("ZLIB_HTTP_" + res.status);
  }
  const html = await res.text();
  const itemN = (html.match(/<div class="book-item/g) || []).length;
  zlibDiagAdd("html len=" + html.length + " items=" + itemN);
  const noHit = /class="notFound\b/.test(html) || /没有找到任何信息/.test(html);
  const chunks = html.split(/<div class="book-item/).slice(1);
  const out = [];
  for (const chunk of chunks) {
    if (out.length >= limit) break;
    const headTag = chunk.slice(0, chunk.indexOf(">") + 1);
    if (/\bhidden\b/.test(headTag)) continue;
    const mcard = /<z-bookcard([^>]*)>([\s\S]*?)<\/z-bookcard>/.exec(chunk);
    if (!mcard) continue;
    const attrs = {};
    mcard[1].replace(/([a-zA-Z][\w-]*)\s*=\s*"([^"]*)"/g, (m, k, v) => { attrs[k] = zlibDecode(v); return ""; });
    if (attrs.deleted === "1") continue;
    const inner = mcard[2];
    const mt = /<div[^>]*slot=["']title["'][^>]*>([\s\S]*?)<\/div>/.exec(inner);
    const ma = /<div[^>]*slot=["']author["'][^>]*>([\s\S]*?)<\/div>/.exec(inner);
    const strip = (s) => zlibDecode(String(s || "").replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
    const name = strip(mt && mt[1]);
    if (!name || !attrs.href) continue;
    const author = strip(ma && ma[1]);
    const ext = String(attrs.extension || "").trim().toLowerCase();
    const size = String(attrs.filesize || "").trim();
    if (out.some(b => b.name === name && b.author === author && b.zlib.ext === ext)) continue;
    out.push({
      srcIdx: -2, srcName: "Zlib",
      name, author,
      intro: "", kind: [ext, size, attrs.language, attrs.year].filter(Boolean).join(" · "),
      latest: "",
      url: /^https?:/i.test(attrs.href) ? attrs.href : ZLIB_BASE + attrs.href,
      zlib: {
        dl: attrs.download ? (/^https?:/i.test(attrs.download) ? attrs.download : ZLIB_BASE + attrs.download) : "",
        ext, size, lang: attrs.language || "", year: attrs.year || "",
      },
    });
  }
  // 页面能打开、也没写「没找到」，却一条都解析不出来 = 改版/被拦，别再糊弄成「没搜到」
  if (!out.length && !noHit) {
    zlibDiagAdd("parse-empty " + (noHit ? "nohit" : "no-notfound-mark"));
    throw new Error("ZLIB_PARSE_EMPTY");
  }
  zlibDiagAdd("result count=" + out.length);
  return out;
}

async function zlibFindDl(pageUrl) {
  const res = await zlibFetchOk(pageUrl);
  if (!res.ok) return "";
  const html = await res.text();
  let m = /<a[^>]*class="[^"]*dlButton[^"]*"[^>]*href="([^"]+)"/.exec(html);
  if (!m) m = /href="([^"]*\/dl\/[A-Za-z0-9]+)"/.exec(html);
  if (!m) return "";
  return /^https?:/i.test(m[1]) ? m[1] : ZLIB_BASE + m[1];
}

function zlibMime(ext) {
  const e = String(ext || "").toLowerCase();
  if (e === "epub") return "application/epub+zip";
  if (e === "pdf") return "application/pdf";
  if (e === "txt") return "text/plain";
  if (e === "mobi") return "application/x-mobipocket-ebook";
  if (e === "azw3") return "application/vnd.amazon.ebook";
  if (e === "fb2") return "application/x-fictionbook+xml";
  if (e === "djvu") return "image/vnd.djvu";
  if (e === "doc") return "application/msword";
  if (e === "docx") return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  if (e === "rtf") return "application/rtf";
  if (e === "zip") return "application/zip";
  return "application/octet-stream";
}

async function sendBinDoc(env, chat, name, buf, mime) {
  const fd = new FormData();
  fd.append("chat_id", String(chat));
  const fn = String(name).replace(/[\\/:*?"<>|]/g, "_").slice(0, 90) || "book.bin";
  fd.append("document", new Blob([buf], { type: mime || "application/octet-stream" }), fn);
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendDocument`, { method: "POST", body: fd });
  const j = await r.json().catch(() => ({}));
  if (!j.ok) await send(env, chat, "发送失败：" + (j.description || r.status));
}

// 把内部错误翻成一句人话（别老说「抽风」，卡在哪就说到哪）
function zlibErrText(e) {
  const m = String((e && e.message) || e || "");
  const hm = /ZLIB_HTTP_(\d+)/.exec(m);
  if (hm) {
    const st = hm[1];
    if (st === "503") return "站点验证没通过（HTTP 503）";
    if (st === "403" || st === "429" || st === "1020") return "站点拒绝了请求（HTTP " + st + "）";
    return "站点返回 HTTP " + st;
  }
  if (/ZLIB_PARSE_EMPTY/.test(m)) return "页面解析不到结果（站点可能改版了）";
  if (/fetch failed|network|timeout|aborted|ETIMEDOUT|ECONN/i.test(m)) return "连不上站点";
  return "站点这会儿可能抽风";
}

async function zlibCmd(env, chat, kw) {
  if (!kw) return send(env, chat, "用法：/zl 书名");
  zlibSetEnv(env);
  const tip = await send(env, chat, `📚 正在 Z-Library 搜《${kw}》…`).catch(() => null);
  const mid = msgIdOf(tip);
  let list = [], err = null;
  try { list = await zlibSearch(kw, 12); } catch (e) { err = e; console.log("zlib search err", (e && e.message) || e); }
  if (!list.length) {
    const why = err ? zlibErrText(err) : "没有这本书";
    const extra = err ? "，发 /zdiag " + kw + " 可看卡在哪一步" : "";
    return editOrSend(env, chat, mid, `Z-Library 没搜到《${kw}》（${why}${extra}）。`);
  }
  await kvPut(env, "q:" + chat, { kw, books: list, page: 0 });
  const v = resultView({ kw, books: list }, 0);
  return editOrSend(env, chat, mid, v.text, v.kb);
}

// 自检：/zdiag 书名 —— 把这次请求每一步（状态码、挑战、解析条数）直接打出来
async function zlibDiagCmd(env, chat, kw) {
  zlibSetEnv(env);
  kw = kw || "古龙";
  let list = [], err = null;
  const t0 = Date.now();
  try { list = await zlibSearch(kw, 3); } catch (e) { err = e; }
  const lines = [
    `🔬 Z-Library 自检《${kw}》`,
    err ? "结果：失败 " + ((err && err.message) || err) : "结果：" + list.length + " 条：" + list.map(b => b.name).join(" / ").slice(0, 200),
    "耗时：" + (Date.now() - t0) + "ms",
    ...zlibDiag.steps.slice(0, 12),
  ];
  return send(env, chat, lines.join("\n").slice(0, 3500));
}

async function zlibDownload(env, chat, idx) {
  zlibSetEnv(env);
  const q = await kvGet(env, "q:" + chat);
  const b = q && q.books && q.books[idx];
  if (!b || !b.zlib) return send(env, chat, "这本书的信息过期了，重新搜一下。");
  const z = b.zlib;
  await send(env, chat, `📥 正在下载《${b.name}》（${String(z.ext || "文件").toUpperCase()}${z.size ? " · " + z.size : ""}）…`);
  try {
    let dl = z.dl;
    if (!dl && b.url) dl = await zlibFindDl(b.url);
    if (!dl) return send(env, chat, "没拿到下载链接，重新搜一下这本书试试。");
    const res = await zlibFetchOk(dl);
    if (!res.ok) return send(env, chat, "下载失败：HTTP " + res.status);
    // 下载链接匿名每天只能下 5 次，超了会跳回一个 HTML 页面
    if (/text\/html/i.test(res.headers.get("content-type") || "")) {
      const t = await res.text();
      if (/每日限额|下载次数|download limit|daily limit/i.test(t)) {
        return send(env, chat, "Z-Library 匿名每天只能下 5 本，这个 IP 今天的次数用完了。\n明天再试，或者把登录后的 cookie 配到 Cloudflare 环境变量 ZLIB_COOKIE 里就能用自己的额度。");
      }
      return send(env, chat, "这个下载链接跳到了网页，可能被限流了，过会儿再点一次试试。");
    }
    const buf = await res.arrayBuffer();
    if (buf.byteLength > 45 * 1024 * 1024) {
      return send(env, chat, `文件有 ${(buf.byteLength / 1048576).toFixed(1)} MB，超过 Telegram 的 50MB 上限发不过去。\n可以点书页自己去下：${b.url}`);
    }
    const cd = res.headers.get("content-disposition") || "";
    let fn = "";
    let m = /filename\*=UTF-8''([^;]+)/i.exec(cd);
    if (m) { try { fn = decodeURIComponent(m[1]); } catch {} }
    if (!fn) { m = /filename="([^"]+)"/i.exec(cd); if (m) fn = m[1]; }
    if (!fn) fn = b.name + "." + (z.ext || "epub");
    await sendBinDoc(env, chat, fn, buf, zlibMime(z.ext));
    await send(env, chat, `✅《${b.name}》发你了（${String(z.ext || "文件").toUpperCase()}${z.size ? " · " + z.size : ""}）。`);
  } catch (e) {
    console.log("zlib dl err", (e && e.message) || e);
    await send(env, chat, "下载没成功，过会儿再点一次试试。");
  }
}



// ============================ 爱下电子书（ixdzs8.com）============================
// 小说在线阅读站：搜索 / 目录 / 正文都能直接抓；整本 TXT 走站点自带的 zip 下载（下载后在这里解压、转码）。
const IX_BASE = "https://ixdzs8.com";
// 这个站的防护会挡「HTTP/1.1 + 浏览器 UA」，用中性 UA 反而一路通行
const IX_UA = "Mozilla/5.0 (compatible; soubook-bot/1.0)";
const IX_SRC_IDX = -3;
const IX_SRC = { idx: IX_SRC_IDX, name: "爱下电子书", base: IX_BASE, enabled: true, ix: true };
let ixCks = [];
let ixDiag = [];

// 校验 cookie 跟站点后端节点是绑的，站点只认排在最前面的那个 __cn_v —— 这里按轮次换顺序试
function ixCookieHeader(turn) {
  if (!ixCks.length) return "";
  let list = ixCks.slice();
  if (turn && list.length > 1) {
    const k = turn % list.length;
    list = list.slice(k).concat(list.slice(0, k));
  }
  return list.join("; ");
}
function ixDiagAdd(s) { if (ixDiag.length < 30) ixDiag.push(String(s).slice(0, 240)); }

// 正文页前面有一层 JS 校验：先返回几百字节的小页面，脚本里算一个 __cn_v cookie，带着它再请求就放行。
// 形如：var s=(1449873).toString(36)+(1195).toString(36); document.cookie="__cn_v=188.166.230.94"+"_"+s;
function ixParseChallenge(html) {
  const m = /var\s+s\s*=\s*\((\d+)\)\.toString\(36\)\s*\+\s*\((\d+)\)\.toString\(36\)/.exec(html);
  const c = /document\.cookie\s*=\s*"__cn_v=([^"]+)"\s*\+\s*"_"\s*\+\s*s/.exec(html);
  if (!m || !c) return "";
  return "__cn_v=" + c[1] + "_" + Number(m[1]).toString(36) + Number(m[2]).toString(36);
}

async function ixRaw(url, opts = {}) {
  const headers = {
    "user-agent": IX_UA,
    "accept": opts.accept || "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "accept-language": "zh-CN,zh;q=0.9",
  };
  if (opts.referer) headers.referer = opts.referer;
  if (opts.ajax) headers["x-requested-with"] = "XMLHttpRequest";
  if (opts.form) headers["content-type"] = "application/x-www-form-urlencoded; charset=UTF-8";
  const ck = ixCookieHeader(opts.turn || 0);
  if (ck) headers.cookie = ck;
  return fetch(url, { method: opts.method || "GET", headers, body: opts.body, redirect: "follow" });
}

async function ixGetText(url, referer) {
  let code = 0;
  for (let attempt = 0; attempt < 8; attempt++) {
    const res = await ixRaw(url, { referer, turn: attempt });
    const text = await res.text();
    // 站点校验页：几百字节的小页面，里面用脚本写 __cn_v cookie，照着算出来带上再请求一次。
    // 这个 cookie 跟后端节点是绑的，命中别的节点会再给一张新的 —— 记下来，下一轮换着试。
    if (text.length < 4096 && text.includes("__cn_v")) {
      const ck = ixParseChallenge(text);
      if (ck) ixCks = [ck].concat(ixCks.filter(x => x !== ck)).slice(0, 4);
      ixDiagAdd("challenge#" + attempt + (ck ? " ok" : " unparsed"));
      continue;
    }
    if (res.ok) return text;
    code = res.status;
    if (res.status === 403 || res.status === 503) continue;
    break;
  }
  throw new Error(code ? ("IX_HTTP_" + code) : "IX_CHALLENGE");
}

function ixText(s) {
  return decodeEntities(String(s || "").replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
}

function ixErrText(e) {
  const m = String((e && e.message) || e || "");
  const hm = /IX_HTTP_(\d+)/.exec(m);
  if (hm) return "站点返回 HTTP " + hm[1];
  if (/IX_CHALLENGE/.test(m)) return "站点校验没过";
  if (/IX_NO_TOC/.test(m)) return "没解析出目录";
  if (/IX_PARSE_EMPTY/.test(m)) return "没解析出正文";
  if (/timeout|aborted|network|fetch failed/i.test(m)) return "请求超时";
  return m.slice(0, 60) || "失败";
}

async function ixSearch(kw, limit = 8) {
  const html = await ixGetText(IX_BASE + "/bsearch?q=" + encodeURIComponent(kw));
  const out = [];
  const seen = new Set();
  const re = /<li[^>]*class="burl"[^>]*>[\s\S]*?<\/li>/g;
  let m;
  while ((m = re.exec(html)) && out.length < limit) {
    const it = m[0];
    const a = /class="bname"[\s\S]*?<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/.exec(it)
      || /<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/.exec(it);
    if (!a) continue;
    let url = a[1];
    if (/^\/\//.test(url)) url = "https:" + url;
    else if (/^\//.test(url)) url = IX_BASE + url;
    if (!/^https?:/i.test(url) || seen.has(url)) continue;
    const name = ixText(a[2]);
    if (!name) continue;
    seen.add(url);
    const au = /class="bauthor"[\s\S]*?<a[^>]*>([\s\S]*?)<\/a>/.exec(it);
    const intro = /class="l-p2"[^>]*>([\s\S]*?)<\/p>/.exec(it);
    const size = /class="size"[^>]*>([\s\S]*?)<\/span>/.exec(it);
    const lz = /class="lz"[^>]*>([\s\S]*?)<\/span>/.exec(it);
    const idm = /\/read\/(\d+)/.exec(url);
    out.push({
      name,
      author: au ? ixText(au[1]) : "",
      intro: intro ? ixText(intro[1]) : "",
      kind: [lz ? ixText(lz[1]) : "", size ? ixText(size[1]) : ""].filter(Boolean).join(" · "),
      url,
      srcIdx: IX_SRC_IDX,
      srcName: "爱下电子书",
      ix: { id: idm ? idm[1] : "" },
    });
  }
  ixDiagAdd("search " + kw + " -> " + out.length);
  return out;
}

async function ixLoadToc(bookUrl) {
  const bid = (/\/read\/(\d+)/.exec(bookUrl) || [])[1] || "";
  const html = await ixGetText(bookUrl);
  const nameM = /<h1[^>]*>([\s\S]*?)<\/h1>/.exec(html);
  const authorM = /作者：\s*<a[^>]*>([\s\S]*?)<\/a>/.exec(html) || /class="bauthor"[^>]*>([\s\S]*?)<\/a>/.exec(html);
  const introM = /<p[^>]*id="intro"[^>]*>([\s\S]*?)<\/p>/.exec(html);
  const latestM = /最新：\s*<a[^>]*>([\s\S]*?)<\/a>/.exec(html);

  // 章节列表：站点有个目录接口 /novel/clist/，一次给全书章节；拿不到就退回页面上那部分链接
  let chapters = [];
  if (bid) {
    try {
      const r = await ixRaw(IX_BASE + "/novel/clist/", {
        method: "POST", body: "bid=" + encodeURIComponent(bid), referer: bookUrl, ajax: true, form: true,
      });
      const j = JSON.parse(await r.text());
      const arr = (j && j.data) || [];
      for (const c of arr) {
        if (String(c.ctype) !== "0") continue;   // ctype=1 是卷名，不是章节
        const n = parseInt(c.ordernum, 10);
        if (!Number.isFinite(n) || n < 1) continue;
        const tt = ixText(c.title);
        if (!tt) continue;
        chapters.push({ t: tt, u: IX_BASE + "/read/" + bid + "/p" + n + ".html" });
      }
      ixDiagAdd("clist -> " + chapters.length);
    } catch (e) { ixDiagAdd("clist err " + ((e && e.message) || e)); }
  }
  if (!chapters.length) {
    const i0 = html.search(/id="a-list"/);
    const seg = i0 >= 0 ? html.slice(i0) : html;
    const re = /<a[^>]*href="(\/read\/\d+\/p\d+\.html)"[^>]*>([\s\S]*?)<\/a>/g;
    let mm;
    while ((mm = re.exec(seg))) {
      const tt = ixText(mm[2]);
      if (tt) chapters.push({ t: tt, u: IX_BASE + mm[1] });
    }
  }
  if (!chapters.length) throw new Error("IX_NO_TOC");

  return {
    chapters,
    name: nameM ? ixText(nameM[1]) : "",
    author: authorM ? ixText(authorM[1]) : "",
    intro: introM ? ixText(introM[1]) : "",
    kind: "",
    latest: latestM ? ixText(latestM[1]) : "",
    tocUrl: bookUrl,
    moreToc: [],
  };
}

async function ixLoadContent(url) {
  const html = await ixGetText(url, IX_BASE + "/");
  let body = "";
  const art = /<article[^>]*class="page-content"[^>]*>([\s\S]*?)<\/article>/.exec(html);
  if (art) body = art[1];
  else {
    const sec = /<section[^>]*>([\s\S]*?)<\/section>/.exec(html);
    if (sec) body = sec[1];
  }
  if (!body) throw new Error("IX_PARSE_EMPTY");
  body = body
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<h2[\s\S]*?<\/h2>/i, "")
    .replace(/<div[^>]*class="chapter-meta"[\s\S]*?<\/div>/i, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<[^>]+>/g, "");
  const text = decodeEntities(body).replace(/\u00a0/g, " ").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  if (!text) throw new Error("IX_PARSE_EMPTY");
  return text;
}

// 站点自己给的是 zip（里面一个 GBK 的 txt）。这里按中央目录找到 txt、解压、转成 UTF-8 再发。
function ixZipEntries(buf) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let eocd = -1;
  const start = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= start; i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return [];
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const out = [];
  for (let i = 0; i < count; i++) {
    if (p + 46 > buf.length || dv.getUint32(p, true) !== 0x02014b50) break;
    const method = dv.getUint16(p + 10, true);
    const csize = dv.getUint32(p + 20, true);
    const usize = dv.getUint32(p + 24, true);
    const nlen = dv.getUint16(p + 28, true);
    const elen = dv.getUint16(p + 30, true);
    const clen = dv.getUint16(p + 32, true);
    const lho = dv.getUint32(p + 42, true);
    const name = new TextDecoder().decode(buf.subarray(p + 46, p + 46 + nlen));
    const lnlen = dv.getUint16(lho + 26, true);
    const lelen = dv.getUint16(lho + 28, true);
    const dataStart = lho + 30 + lnlen + lelen;
    if (dataStart + csize <= buf.length) out.push({ name, method, csize, usize, dataStart });
    p += 46 + nlen + elen + clen;
  }
  return out;
}

async function ixInflate(bytes, method) {
  if (method === 0) return bytes;
  if (method !== 8) throw new Error("IX_ZIP_METHOD_" + method);
  const ds = new DecompressionStream("deflate-raw");
  const stream = new Blob([bytes]).stream().pipeThrough(ds);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function ixDecodeText(u8) {
  try {
    const s = new TextDecoder("utf-8", { fatal: true }).decode(u8);
    if (s) return s;
  } catch {}
  try { return new TextDecoder("gbk").decode(u8); } catch {}
  try { return decodeGbk(u8); } catch {}
  return new TextDecoder("utf-8").decode(u8);
}

async function ixDownload(env, chat, book) {
  const bid = (book && book.ix && book.ix.id) || ((/\/read\/(\d+)/.exec(book.url || "") || [])[1] || "");
  if (!bid) return send(env, chat, "这本书的编号没拿到，重新搜一下。");
  await send(env, chat, `📥 正在下载《${book.name}》整本 TXT…`);
  try {
    const res = await ixRaw(IX_BASE + "/down?id=" + bid + "&type=zip", { referer: book.url || (IX_BASE + "/read/" + bid + "/") });
    if (!res.ok) return send(env, chat, `下载失败：站点返回 HTTP ${res.status}，过会儿再点一次试试。`);
    const ct = (res.headers.get("content-type") || "").toLowerCase();
    if (/text\/html/.test(ct)) return send(env, chat, "这个下载链接跳到了网页（可能被限流了），过会儿再点一次试试。");
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.length < 4 || buf[0] !== 0x50 || buf[1] !== 0x4b) return send(env, chat, "下载到的不是压缩包，过会儿再点一次试试。");

    const ent = ixZipEntries(buf).filter(e => /\.txt$/i.test(e.name))[0];
    if (!ent) return send(env, chat, "压缩包里没找到 txt 文件。");
    if (ent.usize > 45 * 1024 * 1024) {
      return send(env, chat, `这本书的 TXT 有 ${(ent.usize / 1048576).toFixed(1)} MB，超过 Telegram 的 50MB 上限发不过去。\n可以自己去站点下：${IX_BASE}/read/${bid}/`);
    }
    const raw = buf.subarray(ent.dataStart, ent.dataStart + ent.csize);
    let bytes;
    try { bytes = await ixInflate(raw, ent.method); }
    catch (e) {
      await sendBinDoc(env, chat, `${book.name}.txt.zip`, buf, "application/zip");
      return send(env, chat, `✅《${book.name}》的压缩包发你了，解压就是 TXT。`);
    }
    const text = ixDecodeText(bytes);
    await sendDoc(env, chat, `${book.name}.txt`, text);
    await send(env, chat, `✅《${book.name}》整本 TXT 发你了（约 ${(text.length / 10000).toFixed(1)} 万字）。`);
  } catch (e) {
    console.log("ix dl err", (e && e.message) || e);
    await send(env, chat, "下载没成功，过会儿再点一次试试。");
  }
}

async function ixCmd(env, chat, kw) {
  if (!kw) return send(env, chat, "用法：/ix 书名");
  const tip = await send(env, chat, `📚 正在爱下电子书搜《${kw}》…`).catch(() => null);
  const mid = msgIdOf(tip);
  let list = [], err = null;
  try { list = await ixSearch(kw, 12); } catch (e) { err = e; }
  if (!list.length) return editOrSend(env, chat, mid, `爱下电子书没搜到《${kw}》${err ? "（" + ixErrText(err) + "）" : ""}。`);
  await kvPut(env, "q:" + chat, { kw, books: list, page: 0 });
  const v = resultView({ kw, books: list }, 0);
  return editOrSend(env, chat, mid, v.text, v.kb);
}

// 自检：/ixdiag 书名 —— 搜不到时把每一步打出来
async function ixDiagCmd(env, chat, kw) {
  kw = kw || "诡秘";
  ixDiag = [];
  let list = [], err = null;
  const t0 = Date.now();
  try { list = await ixSearch(kw, 3); } catch (e) { err = e; }
  const lines = [
    `🔬 爱下电子书自检《${kw}》`,
    err ? "结果：失败 " + ((err && err.message) || err) : "结果：" + list.length + " 条：" + list.map(b => b.name).join(" / ").slice(0, 200),
    "耗时：" + (Date.now() - t0) + "ms",
    ...ixDiag.slice(-8),
  ];
  return send(env, chat, lines.join("\n").slice(0, 3500));
}

// 把爱下电子书当普通书源用：openBook / readChapter / pumpJob 里都走这两个入口
async function srcLoadToc(src, url) {
  if (src && src.ix) return await ixLoadToc(url);
  return await loadToc(src, url);
}
async function srcLoadContent(src, url, opts) {
  if (src && src.ix) return await ixLoadContent(url, opts);
  return await loadContent(src, url, opts);
}

// ============================ 公版书源 ============================

async function cachePut(env, chat, items) { await env.BOOKS.put(`cache/${chat}.json`, JSON.stringify(items)); }
async function cacheGet(env, chat) { const t = await env.BOOKS.get(`cache/${chat}.json`); return t ? JSON.parse(t) : []; }

async function wsSearch(env, chat, kw) {
  const u = "https://zh.wikisource.org/w/api.php?action=query&list=search&format=json&srlimit=10&srsearch=" + encodeURIComponent(kw);
  const j = await (await fetch(u, { headers: { "user-agent": "soubook-bot/1.0" } })).json();
  const hits = (j.query?.search || []).map(x => ({ src: "ws", title: x.title }));
  if (!hits.length) return send(env, chat, `维基文库没找到《${kw}》`);
  await cachePut(env, chat, hits);
  await send(env, chat, "维基文库结果，点书名下载 txt：", hits.map((b, i) => [{ text: b.title, callback_data: "ext:" + i }]));
}
async function gbSearch(env, chat, kw) {
  const j = await (await fetch("https://gutendex.com/books?search=" + encodeURIComponent(kw))).json();
  const hits = (j.results || []).slice(0, 10).map(b => ({ src: "gb", title: b.title, url: b.formats["text/plain; charset=utf-8"] || b.formats["text/plain"] })).filter(b => b.url);
  if (!hits.length) return send(env, chat, `古登堡没找到《${kw}》`);
  await cachePut(env, chat, hits);
  await send(env, chat, "古登堡结果，点书名下载 txt：", hits.map((b, i) => [{ text: b.title.slice(0, 50), callback_data: "ext:" + i }]));
}
async function iaSearch(env, chat, kw) {
  const u = "https://archive.org/advancedsearch.php?q=" + encodeURIComponent(`title:(${kw}) AND language:chi`) + "&fl[]=identifier&fl[]=title&rows=10&output=json";
  const j = await (await fetch(u)).json();
  const hits = (j.response?.docs || []).map(x => ({ src: "ia", title: x.title, id: x.identifier }));
  if (!hits.length) return send(env, chat, `IA 中文书库没找到《${kw}》`);
  await cachePut(env, chat, hits);
  await send(env, chat, "IA 中文书库结果，点书名下载 txt：", hits.map((b, i) => [{ text: b.title.slice(0, 50), callback_data: "ext:" + i }]));
}
async function extDownload(env, chat, item) {
  await send(env, chat, `正在取《${item.title}》…`);
  let text;
  if (item.src === "ws") {
    const u = "https://zh.wikisource.org/w/api.php?action=query&prop=extracts&explaintext=1&format=json&titles=" + encodeURIComponent(item.title);
    const j = await (await fetch(u, { headers: { "user-agent": "soubook-bot/1.0" } })).json();
    const page = Object.values(j.query?.pages || {})[0];
    text = page?.extract || "";
    if (!text) return send(env, chat, "这页取不到正文，可能只有目录，换个结果试试。");
  } else if (item.src === "ia") {
    const meta = await (await fetch("https://archive.org/metadata/" + item.id)).json();
    const f = (meta.files || []).find(x => x.name.endsWith("_djvu.txt")) || (meta.files || []).find(x => x.name.endsWith(".txt"));
    if (!f) return send(env, chat, "这本没有 txt 版，换个结果试试。");
    const r = await fetch(`https://archive.org/download/${item.id}/${encodeURIComponent(f.name)}`);
    if (!r.ok) return send(env, chat, "下载失败：" + r.status);
    text = await r.text();
  } else {
    const r = await fetch(item.url);
    if (!r.ok) return send(env, chat, "下载失败：" + r.status);
    text = await r.text();
  }
  await sendDoc(env, chat, item.title + ".txt", text);
}

// ============================ 回调 ============================

async function handleCb(cb, env) {
  const chat = cb.message && cb.message.chat && cb.message.chat.id;
  const mid = cb.message && cb.message.message_id;
  const data = cb.data || "";
  await tg(env, "answerCallbackQuery", { callback_query_id: cb.id });
  if (!chat) return;
  const p = data.indexOf(":");
  const tag = p < 0 ? data : data.slice(0, p);
  const arg = p < 0 ? "" : data.slice(p + 1);

  try {
    if (tag === "dl") {
      const st = await kvGet(env, "l:" + chat);
      const h = st && st.hits && st.hits[parseInt(arg, 10) || 0];
      if (!h) return send(env, chat, "列表过期了，重新搜一下。");
      return await download(env, chat, h.key);
    }
    if (tag === "lp") {
      const st = await kvGet(env, "l:" + chat);
      if (!st) return send(env, chat, "列表过期了，重新搜一下。");
      const v = libView(st, parseInt(arg, 10) || 0);
      return await edit(env, chat, mid, v.text, v.kb);
    }
    if (tag === "oq") {
      const q = await kvGet(env, "q:" + chat);
      if (!q) return send(env, chat, "搜索结果过期了，重新搜一下。");
      const v = resultView(q, parseInt(arg, 10) || 0);
      return await edit(env, chat, mid, v.text, v.kb);
    }
    if (tag === "ob") return await openBook(env, chat, parseInt(arg, 10) || 0);
    if (tag === "tp") {
      const st = await kvGet(env, "t:" + chat);
      if (!st) return send(env, chat, "目录过期了，重新搜一下这本书。");
      const v = tocView(st, parseInt(arg, 10) || 0);
      return await edit(env, chat, mid, v.text, v.kb);
    }
    if (tag === "db") return await startDownload(env, chat, mid);
    if (tag === "dp") return await pumpJob(env, chat, { reqBudget: 42, timeBudget: 15000, force: true });
    if (tag === "dr") {
      const old = await kvGet(env, jobKey(chat));
      if (!old || !old.fail || !old.fail.length) return send(env, chat, "没有要重试的章节，重新下载整本试试。");
      const chs = [];
      for (const f of old.fail) {
        let ch = null;
        if (f && typeof f === "object") ch = old.chapters && old.chapters[f.i];
        else if (typeof f === "string" && old.chapters) ch = old.chapters.find(c => f.startsWith(c.t + "（"));
        if (ch && !chs.some(x => x.u === ch.u)) chs.push(ch);
      }
      if (!chs.length) return send(env, chat, "失败的章节找不到了，重新下载整本试试。");
      const job = {
        chat, name: old.name, srcName: old.srcName, srcIdx: old.srcIdx, suffix: "_补章",
        chapters: chs, total: chs.length, idx: 0, tocQueue: [], tocSeen: [],
        curPart: 0, curSize: 0, ok: 0, fail: [], retry: [], ftries: {}, coolUntil: 0,
        msgId: 0, started: Date.now(), done: false,
      };
      const tip = await send(env, chat, `🔄 重试《${job.name}》失败的 ${job.total} 章…`).catch(() => null);
      job.msgId = msgIdOf(tip);
      await env.BOOKS.put(jobKey(chat), JSON.stringify(job), { expirationTtl: JOB_TTL });
      return await pumpJob(env, chat, { reqBudget: 42, timeBudget: 15000, force: true });
    }
    if (tag === "oc") return await readChapter(env, chat, parseInt(arg, 10) || 0, false);
    if (tag === "zdl") return await zlibDownload(env, chat, parseInt(arg, 10) || 0);
    if (tag === "od") return await readChapter(env, chat, parseInt(arg, 10) || 0, true);
    if (tag === "ext") {
      const items = await cacheGet(env, chat);
      const it = items[parseInt(arg, 10) || 0];
      if (it) await extDownload(env, chat, it);
      return;
    }
  } catch (e) {
    await send(env, chat, "操作失败：" + ((e && e.message) || "请稍后再试"));
  }
}

// ============================ 消息 ============================

async function handleDoc(m, env, chat, isAdmin) {
  const name = m.document.file_name || "未命名";
  if (!isAdmin) {
    await send(env, chat, "只有管理员可以上传文件（.txt 书 / .json 书源）。");
    return;
  }
  const f = await tg(env, "getFile", { file_id: m.document.file_id });
  if (!f.ok) { await send(env, chat, "拉文件失败（超过 20MB 的书请用 /addurl）。"); return; }
  const r = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${f.result.file_path}`);

  if (/\.json$/i.test(name)) {
    let j;
    try { j = JSON.parse(await r.text()); } catch { await send(env, chat, "JSON 格式不对。"); return; }
    const arr = Array.isArray(j) ? j : [j];
    const good = arr.filter(x => x && typeof x === "object" && x.bookSourceName);
    if (!good.length) {
      await send(env, chat, "这个 JSON 里没有书源（要 Legado 格式，每条要有 bookSourceName）。");
      return;
    }
    await env.BOOKS.put("sources.json", JSON.stringify(good));
    await send(env, chat, `已加载 ${good.length} 个书源，发书名关键词试试。`);
    return;
  }
  if (!/\.txt$/i.test(name)) { await send(env, chat, "只收 .txt 书和 .json 书源文件。"); return; }
  await addBook(env, chat, name.replace(/\.txt$/i, ""), await r.arrayBuffer());
}

async function handleUpdate(u, env) {
  if (u.callback_query) return await handleCb(u.callback_query, env);
  const m = u.message || u.channel_post;
  if (!m) return;
  const chat = m.chat.id;
  const uid = (m.from && m.from.id) || 0;
  const isAdmin = ADMIN(env).includes(uid);
  const text = (m.text || "").trim();

  if (m.document) return await handleDoc(m, env, chat, isAdmin);
  if (!text) return;

  let cmd = "", arg = "";
  if (text.startsWith("/")) {
    const sp = text.search(/\s/);
    const head = sp < 0 ? text : text.slice(0, sp);
    cmd = head.split("@")[0].toLowerCase();
    arg = sp < 0 ? "" : text.slice(sp + 1).trim();
  }

  if (cmd === "/start" || cmd === "/help") {
    return send(env, chat,
      "📚 发书名关键词 → 搜在线书源，点书名看简介和目录，点章节在线阅读\n" +
      "/src 关键词 只搜在线书源\n" +
      "/test 书源名 关键词 单测某个书源\n" +
      "/random 书库随机一本\n" +
      "/ws 关键词 维基文库 · /gb 关键词 古登堡 · /ia 关键词 IA 中文书库\n" +
      "/zl 关键词 只搜 Z-Library（直接下整本 epub/pdf/txt 等原格式文件）\n" +
      "/zdiag 关键词 Z-Library 搜不到时自检一下\n" +
      "/ix 关键词 只搜爱下电子书（在线看 + 整本 TXT 下载）\n" +
      "/ixdiag 关键词 爱下电子书搜不到时自检一下\n" +
      "/me 看自己 ID\n" +
      (isAdmin ? "管理员：发 .txt 入库 · 发 书源.json 换书源 · /sources /reloadsrc /addurl 书名 链接 /delbook 书名 /reload /stats" : ""));
  }
  if (cmd === "/me") return send(env, chat, "用户ID：" + uid);
  if (cmd === "/random") {
    const idx = await loadIndex(env);
    if (!idx.length) return send(env, chat, "书库是空的。");
    const i = Math.floor(Math.random() * idx.length), b = idx[i];
    return send(env, chat, "随机推荐：", [[{ text: `${b.title} (${fmtSize(b.size)})`, callback_data: "dl:" + i }]]);
  }
  if (cmd === "/reload" && isAdmin) { const idx = await rebuild(env); return send(env, chat, `索引已刷新，共 ${idx.length} 本。`); }
  if (cmd === "/stats" && isAdmin) { const idx = await loadIndex(env); return send(env, chat, `书库 ${idx.length} 本，总大小 ${fmtSize(idx.reduce((a, b) => a + b.size, 0))}`); }
  if (cmd === "/addurl" && isAdmin) {
    const sp = arg.lastIndexOf(" ");
    if (sp < 0) return send(env, chat, "用法：/addurl 书名 txt链接");
    await send(env, chat, "正在下载…");
    const r = await fetch(arg.slice(sp + 1));
    if (!r.ok) return send(env, chat, "下载失败：" + r.status);
    return await addBook(env, chat, arg.slice(0, sp), await r.arrayBuffer());
  }
  if (cmd === "/delbook" && isAdmin) {
    const idx = await loadIndex(env);
    let b = idx.find(x => x.title === arg);
    if (!b) b = idx.find(x => x.title.includes(arg.replace(/\.txt$/i, "")));
    if (!b) return send(env, chat, "没找到《" + arg + "》");
    await env.BOOKS.delete(b.key);
    await saveIndex(env, idx.filter(x => x.key !== b.key));
    return send(env, chat, `已删除《${b.title}》`);
  }
  if (cmd === "/sources") {
    const srcs = await loadSources(env);
    return send(env, chat, srcs.length ? "共 " + srcs.length + " 个书源：\n" + srcs.map((x, i) => `${i + 1}. ${x.name}`).join("\n").slice(0, 3500) : "没有书源。");
  }
  if (cmd === "/reloadsrc" && isAdmin) {
    await env.BOOKS.delete("sources.json");
    const srcs = await loadSources(env);
    return send(env, chat, `已恢复内置书源，共 ${srcs.length} 个。`);
  }
  if (cmd === "/delsource" && isAdmin) {
    const arr = JSON.parse((await env.BOOKS.get("sources.json")) || "null") || BUILTIN_SOURCES;
    const left = arr.filter(x => String(x.bookSourceName || "").replace(/\s+/g, " ").trim() !== arg);
    await env.BOOKS.put("sources.json", JSON.stringify(left));
    return send(env, chat, left.length < arr.length ? `已删书源「${arg}」，剩 ${left.length} 个。` : "没找到这个书源。");
  }
  if (cmd === "/src") {
    if (!arg) return send(env, chat, "用法：/src 书名");
    return await onlineSearch(env, chat, arg);
  }
  if (cmd === "/test") {
    // 一次只测一个源（不超免费版 CPU 预算）：/test 阅友 仙逆
    const sp2 = arg.search(/\s/);
    if (sp2 < 0) return send(env, chat, "用法：/test 书源名片段 关键词");
    const who = arg.slice(0, sp2), kw2 = arg.slice(sp2 + 1).trim();
    const all = await loadSources(env);
    const one = all.find(x => x.name.includes(who));
    if (!one) return send(env, chat, "没找到这个书源，发 /sources 看列表。");
    const t0 = Date.now();
    let list = [], err = "";
    try { list = one.ix ? await ixSearch(kw2, 6) : await searchSource(one, kw2, 4500); } catch (e) { err = (e && e.message) || "失败"; }
    const msg = err
      ? `【${one.name}】失败：${err}（${Date.now() - t0}ms）`
      : `【${one.name}】${Date.now() - t0}ms，搜到 ${list.length} 条` +
        (list.length ? "\n" + list.slice(0, 3).map(b => "· " + b.name + (b.author ? " " + b.author : "")).join("\n") : "");
    return send(env, chat, msg);
  }
  if (cmd === "/ws") return await wsSearch(env, chat, arg);
  if (cmd === "/gb") return await gbSearch(env, chat, arg);
  if (cmd === "/ia") return await iaSearch(env, chat, arg);
  if (cmd === "/zdiag") return await zlibDiagCmd(env, chat, arg);
  if (cmd === "/zl" || cmd === "/zlib") return await zlibCmd(env, chat, arg);
  if (cmd === "/ixdiag") return await ixDiagCmd(env, chat, arg);
  if (cmd === "/ix") return await ixCmd(env, chat, arg);
  if (cmd === "/s" || cmd === "/search") return await libSearch(env, chat, arg);

  if (cmd) return;
  // 普通文字：先搜自己书库，再搜在线书源
  await libSearch(env, chat, text);
  await onlineSearch(env, chat, text);
}

// ============================ 入口 ============================

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (url.pathname === "/setup") {
      if (env.WEBHOOK_SECRET && url.searchParams.get("secret") !== env.WEBHOOK_SECRET)
        return new Response("forbidden", { status: 403 });
      const hook = url.origin + "/webhook";
      const j = await tg(env, "setWebhook", { url: hook, secret_token: env.WEBHOOK_SECRET || undefined, allowed_updates: ["message", "callback_query"] });
      return new Response(JSON.stringify(j), { headers: { "content-type": "application/json" } });
    }
    if (url.pathname === "/zdiag") {
      zlibSetEnv(env);
      const q = url.searchParams.get("q") || "古龙";
      let out;
      try {
        const r = await zlibSearch(q, 3);
        out = { ok: true, count: r.length, sample: r.slice(0, 3).map(b => b.name), diag: zlibDiag };
      } catch (e) {
        out = { ok: false, err: String((e && e.message) || e), diag: zlibDiag };
      }
      out.colo = (req.cf && req.cf.colo) || "";
      out.ray = req.headers.get("cf-ray") || "";
      return new Response(JSON.stringify(out, null, 2), { headers: { "content-type": "application/json; charset=utf-8" } });
    }
    if (url.pathname !== "/webhook" || req.method !== "POST") return new Response("soubook worker ok");
    if (env.WEBHOOK_SECRET && req.headers.get("x-telegram-bot-api-secret-token") !== env.WEBHOOK_SECRET)
      return new Response("forbidden", { status: 403 });
    const u = await req.json().catch(() => ({}));
    const run = async () => { try { await handleUpdate(u, env); } catch (e) { console.log("err", (e && e.stack) || e); } };
    if (ctx && ctx.waitUntil) ctx.waitUntil(run());
    else await run();
    return new Response("ok");
  },

  // 定时任务（wrangler.toml 里的 crons）：把没下完的书接着下
  async scheduled(event, env, ctx) {
    const run = async () => {
      try {
        const list = await env.BOOKS.list({ prefix: "job:" });
        const keys = (list.keys || []).map(k => k.name);
        const perJob = keys.length > 1 ? 21 : 42;
        for (const name of keys) {
          const chat = parseInt(name.slice(4), 10);
          if (!Number.isFinite(chat)) continue;
          try { await pumpJob(env, chat, { reqBudget: perJob, timeBudget: keys.length > 1 ? 9000 : 15000 }); }
          catch (e) { console.log("job err", (e && e.message) || e); }
        }
      } catch (e) { console.log("cron err", (e && e.message) || e); }
    };
    if (ctx && ctx.waitUntil) ctx.waitUntil(run());
    else await run();
  },
};
