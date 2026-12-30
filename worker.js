// 搜书机器人 · Cloudflare Worker 版
// 在线：Legado 书源（搜书 / 目录 / 在线阅读）
// 本地：KV 书库（管理员发 .txt 入库）+ 公版书源（维基文库 / 古登堡 / IA）

import { normalizeSources, searchAll, searchSource, loadToc, loadContent, htmlToText } from "./source.js";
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
  return normalizeSources(arr);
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
  max = Math.min(max, sources.length);
  const picked = [];
  for (const kw of PREFERRED_SRC) {
    if (picked.length >= max) break;
    const s = sources.find(x => x.name.includes(kw) && !picked.includes(x));
    if (s) picked.push(s);
  }
  for (const s of sources) { if (picked.length >= max) break; if (!picked.includes(s)) picked.push(s); }
  return picked;
}

async function onlineSearch(env, chat, kw) {
  let sources = [];
  try { sources = pickSources(env, await loadSources(env)); } catch (e) { console.log("loadSources err", (e && e.message) || e); }
  if (!sources.length) { await send(env, chat, "还没加载书源。"); return; }

  let tip = null;
  try { tip = await send(env, chat, `🔍 正在搜《${kw}》…（${sources.length} 个书源）`); } catch {}
  const mid = msgIdOf(tip);

  let books = [];
  try {
    books = await searchAll(sources, kw, 6, { maxSources: sources.length, timeoutMs: 4500, deadlineMs: 7000 });
  } catch (e) { console.log("search err", (e && e.stack) || e); books = []; }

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
  const sources = await loadSources(env);
  const src = sources.find(s => s.idx === b.srcIdx);
  if (!src) { await send(env, chat, "这个书源不在了，重新搜一下。"); return; }
  const tip = await send(env, chat, `📖 正在加载《${b.name}》的目录…`).catch(() => null);
  const mid = msgIdOf(tip);
  let toc;
  try { toc = await loadToc(src, b.url); }
  catch (e) { await editOrSend(env, chat, mid, `《${b.name}》加载失败：${(e && e.message) || "书源可能失效了"}`); return; }
  const st = {
    book: b, chapters: toc.chapters, page: 0,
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
  try { text = await loadContent(src, ch.u); }
  catch (e) {
    const msg = `「${ch.t}」没取到正文：${(e && e.message) || "书源可能失效了"}`;
    await editOrSend(env, chat, mid, msg);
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
    if (tag === "oc") return await readChapter(env, chat, parseInt(arg, 10) || 0, false);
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
    try { list = await searchSource(one, kw2, 4500); } catch (e) { err = (e && e.message) || "失败"; }
    const msg = err
      ? `【${one.name}】失败：${err}（${Date.now() - t0}ms）`
      : `【${one.name}】${Date.now() - t0}ms，搜到 ${list.length} 条` +
        (list.length ? "\n" + list.slice(0, 3).map(b => "· " + b.name + (b.author ? " " + b.author : "")).join("\n") : "");
    return send(env, chat, msg);
  }
  if (cmd === "/ws") return await wsSearch(env, chat, arg);
  if (cmd === "/gb") return await gbSearch(env, chat, arg);
  if (cmd === "/ia") return await iaSearch(env, chat, arg);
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
    if (url.pathname !== "/webhook" || req.method !== "POST") return new Response("soubook worker ok");
    if (env.WEBHOOK_SECRET && req.headers.get("x-telegram-bot-api-secret-token") !== env.WEBHOOK_SECRET)
      return new Response("forbidden", { status: 403 });
    const u = await req.json().catch(() => ({}));
    const run = async () => { try { await handleUpdate(u, env); } catch (e) { console.log("err", (e && e.stack) || e); } };
    if (ctx && ctx.waitUntil) ctx.waitUntil(run());
    else await run();
    return new Response("ok");
  },
};
