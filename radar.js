// 市場雷達 — trend, long-tail keywords, user voice (comments + sentiment), topic tracking.
// Mounted by server.js. Uses the same RapidAPI + DeepSeek helpers.
const fs = require("fs");
const path = require("path");

module.exports = function makeRadar({ rapid, deepseek, HttpError, LANG, autoRun }) {
  // ---------- small cache to save API quota ----------
  const cache = new Map();
  const TTL = Number(process.env.CACHE_MINUTES || 30) * 60000;
  async function cached(key, fn) {
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < TTL) return hit.value;
    const value = await fn();
    cache.set(key, { at: Date.now(), value });
    if (cache.size > 500) cache.delete(cache.keys().next().value);
    return value;
  }
  // Lets a "更新" button drop cached answers that mention a category or keyword.
  const clearCache = (...needles) => { for (const k of [...cache.keys()]) if (needles.some((n) => n && k.includes(n))) cache.delete(k); };
  const call = (endpoint, params) => cached(endpoint + JSON.stringify(params), () => rapid(endpoint, params));

  const CATEGORIES = {
    "香水": "内容类目#美妆#香水",
    "護膚": "内容类目#护肤",
    "珠寶": "所属行业#奢侈品#珠宝配饰",
    "首飾": "所属行业#珠宝配饰#首饰",
    "手錶": "所属行业#珠宝配饰#腕表",
    "彩妝": "所属行业#美妆个护#彩妆",
    "唇妝": "内容类目#美妆#唇妆",
    "眼妝": "内容类目#美妆#眼妆",
  };
  const ORDER = { reads: "premium_read_num", engagement: "premium_engage_num", exposure: "premium_imp_num", saves: "premium_fav_num", engagementRate: "premium_engage_rate" };
  const RANGE = { 3: "DAY_3", 7: "DAY_7", 14: "DAY_14", 30: "DAY_30" };
  const HEX24 = /^[0-9a-f]{24}$/i;

  // ---------- helpers ----------
  const firstLine = (s) => String(s || "").split("\n")[0].replace(/\[话题\]#?/g, "").trim();
  const img = (u) => (u ? "/api/img?v=2&u=" + encodeURIComponent(u) : ""); // v= busts browser caches of earlier failed covers

  function hotRow(n, i) {
    const ni = n.noteInfo || {}, ui = n.userInfo || {};
    const reads = ni.readNum || 0, likes = ni.likeNum || 0, saves = ni.favNum || 0, comments = ni.cmtNum || 0;
    return {
      rank: i + 1, noteId: ni.noteId, title: firstLine(ni.title) || "(無標題)",
      cover: img(ni.noteImages && ni.noteImages[0] && ni.noteImages[0].imageUrl),
      type: ni.noteType === 2 ? "video" : "photo", duration: ni.videoDuration || 0,
      reads, likes, saves, comments, engagement: likes + saves + comments,
      engRate: reads ? +((likes + saves + comments) / reads).toFixed(4) : null,
      published: (ni.notePublishTime || "").slice(0, 10), ad: ni.isAdNote === 1,
      author: ui.nickName || "", fans: ui.fansNum || 0, authorId: ui.userId || "",
      url: ni.noteLink || `https://www.xiaohongshu.com/explore/${ni.noteId}`,
    };
  }

  function searchRow(it, i) {
    const n = it.note || {};
    const likes = +n.liked_count || 0, saves = +n.collected_count || 0, comments = +n.comments_count || 0;
    return {
      rank: i + 1, noteId: n.id, title: firstLine(n.title || n.desc).slice(0, 80) || "(無標題)",
      cover: img(n.images_list && n.images_list[0] && n.images_list[0].url),
      type: n.type === "video" ? "video" : "photo",
      likes, saves, comments, shares: +n.shared_count || 0, engagement: likes + saves + comments,
      published: n.timestamp ? new Date(n.timestamp * 1000).toISOString().slice(0, 10) : "",
      ts: n.timestamp || 0, author: (n.user && n.user.nickname) || "", authorId: (n.user && n.user.userid) || "",
      url: `https://www.xiaohongshu.com/explore/${n.id}` + (n.xsec_token ? `?xsec_token=${encodeURIComponent(n.xsec_token)}&xsec_source=pc_search` : ""),
    };
  }

  async function searchNotes(keyword, sort = "general", noteTime = null, page = 1) {
    const params = { keyword, page, sort, noteType: "_0" };
    if (noteTime) params.noteTime = noteTime;
    const data = await call("search-note/v2", params);
    return ((data && data.items) || []).filter((it) => it.model_type === "note" && it.note).map(searchRow);
  }

  // ---------- 1. Trend ----------
  async function inspiration() {
    const data = await call("get-creator-hot-inspiration-feed/v1", { cursor: "" });
    const items = (data && data.data && data.data.items) || (data && data.items) || [];
    return items.map((x, i) => ({ rank: i + 1, title: x.title, cover: img(x.cover), viewers: x.score || 0, viewersText: x.score_text || "" }));
  }

  // 全站熱點 cards: find the most relevant post for a hot topic so the card can open it.
  async function topicPost({ title }) {
    const keyword = String(title || "").trim().slice(0, 60);
    if (!keyword) throw new HttpError(400, "Missing topic");
    const search = `https://www.xiaohongshu.com/search_result?keyword=${encodeURIComponent(keyword)}`;
    const data = await call("search-note/v2", { keyword, page: 1, sort: "general", noteType: "_0" });
    const rows = ((data && data.items) || []).filter((it) => it.model_type === "note" && it.note).map(searchRow);
    return rows.length ? { url: rows[0].url, title: rows[0].title, author: rows[0].author, search } : { url: search, search };
  }

  async function hot({ category, days = 7, sort = "reads", pages = 2, keyword = "" }) {
    const path = category ? CATEGORIES[category] : "";
    if (category && !path) throw new HttpError(400, "Unknown category");
    const params = { nd: RANGE[days] || "DAY_7", orderBy: ORDER[sort] || ORDER.reads, noteContentCategory: path, searchWord: keyword || "" };
    const rows = [];
    for (let p = 1; p <= Math.min(+pages || 1, 5); p++) {
      const data = await call("hot-search/v1", { ...params, pageNum: p });
      const list = (data && data.noteList) || [];
      rows.push(...list.map((n, i) => hotRow(n, rows.length + i)));
      if (list.length < 10) break;
    }
    return { category: category || "全站", days: +days, sort, rows };
  }

  // ---------- 2. Long-tail keywords ----------
  async function suggest(keyword) {
    const data = await call("search-recommend/v1", { keyword });
    return ((data && data.items) || []).filter((x) => x.search_type === "notes" && x.text).map((x) => x.text);
  }
  async function longtail({ keyword, depth = 1 }) {
    keyword = String(keyword || "").trim();
    if (!keyword) throw new HttpError(400, "請輸入關鍵詞");
    const first = await suggest(keyword);
    const tree = first.map((k) => ({ keyword: k, children: [] }));
    if (+depth >= 2) {
      // expand each first-level suggestion, 3 at a time
      for (let i = 0; i < tree.length; i += 3) {
        await Promise.all(tree.slice(i, i + 3).map(async (n) => {
          try { n.children = (await suggest(n.keyword)).filter((k) => k !== n.keyword && k !== keyword); } catch { n.children = []; }
        }));
      }
    }
    const all = new Set([...tree.map((n) => n.keyword), ...tree.flatMap((n) => n.children)]);
    return { seed: keyword, depth: +depth, tree, total: all.size, calls: 1 + (+depth >= 2 ? tree.length : 0) };
  }
  async function compete({ keyword }) {
    const rows = await searchNotes(keyword, "popularity_descending", null, 1);
    const top = rows.slice(0, 10);
    const avg = (f) => (top.length ? Math.round(top.reduce((s, r) => s + r[f], 0) / top.length) : 0);
    const recent = rows.filter((r) => r.ts && Date.now() / 1000 - r.ts < 30 * 86400).length;
    return { keyword, sample: top.length, avgLikes: avg("likes"), avgSaves: avg("saves"), recent30d: recent, top: top.slice(0, 3) };
  }
  async function classifyKeywords({ seed, keywords, lang }) {
    const list = (keywords || []).slice(0, 250);
    if (!list.length) throw new HttpError(400, "No keywords");
    return deepseek(
      `You are a Xiaohongshu SEO strategist. Group long-tail search keywords by search intent. Write labels and notes in ${LANG[lang] || LANG["zh-HK"]}. Reply with one JSON object only.`,
      `Seed keyword: ${seed}\nKeywords (from Xiaohongshu search suggestions):\n${list.join("\n")}\n\nReturn JSON: {"groups":[{"intent":"short label e.g. 推薦/選購, 教程/怎麼用, 人群/場景, 價格/平替, 比較/排行, 品牌, 其他","keywords":["..."],"content_idea":"one content angle a brand could post for this group"}],"top_picks":[{"keyword":"...","why":"why it's a good long-tail target"}]}\nUse every keyword exactly once. top_picks: 5 keywords.`,
      0.3
    );
  }

  // ---------- 3. User voice ----------
  async function resolveNoteId(input) {
    const s = String(input || "").trim();
    if (HEX24.test(s)) return s;
    let m = s.match(/(?:explore|discovery\/item|item)\/([0-9a-f]{24})/i);
    if (m) return m[1];
    m = s.match(/https?:\/\/xhslink\.com\/\S+/i);
    if (m) {
      const blob = JSON.stringify(await call("share-url-transfer/v1", { shareUrl: m[0] }));
      const n = blob.match(/(?:explore|discovery\/item|item)\/([0-9a-f]{24})/i) || blob.match(/"note_?[iI]d"\s*:\s*"([0-9a-f]{24})"/);
      if (n) return n[1];
    }
    throw new HttpError(400, `看不懂這個筆記連結：${s.slice(0, 60)}`);
  }

  async function noteVoice({ input, pages = 3, sort = "like_count" }) {
    const noteId = await resolveNoteId(input);
    const d = await call("get-note-detail/v1", { noteId });
    const n = d && d[0] && d[0].note_list && d[0].note_list[0];
    if (!n) throw new HttpError(404, "找不到這篇筆記（可能已刪除或設為私密）");
    const note = {
      noteId, title: firstLine(n.title) || firstLine(n.desc).slice(0, 60) || "(無標題)", desc: String(n.desc || "").slice(0, 600),
      cover: img(n.images_list && n.images_list[0] && n.images_list[0].url), type: n.type === "video" ? "video" : "photo",
      likes: n.liked_count || 0, saves: n.collected_count || 0, comments: n.comments_count || 0, shares: n.shared_count || 0,
      author: (n.user && (n.user.nickname || n.user.name)) || "", published: n.time ? new Date(n.time * 1000).toISOString().slice(0, 10) : "",
      ipLocation: n.ip_location || "", url: `https://www.xiaohongshu.com/explore/${noteId}`,
    };
    note.engagement = note.likes + note.saves + note.comments + note.shares;
    const comments = [], seen = new Set();
    let lastCursor = "";
    for (let p = 0; p < Math.min(+pages || 1, 10); p++) {
      const params = { noteId, sort };
      if (lastCursor) params.lastCursor = lastCursor;
      let data;
      try { data = await call("get-note-comment/v2", params); } catch (e) { if (p === 0) throw e; break; }
      const list = (data && data.comments) || [];
      let added = 0;
      for (const c of list) {
        if (seen.has(c.id)) continue;
        seen.add(c.id); added++;
        comments.push({ id: c.id, text: String(c.content || "").trim(), likes: c.like_count || 0, replies: c.sub_comment_count || 0,
          user: (c.user && c.user.nickname) || "", location: c.ip_location || "", date: c.time ? new Date(c.time * 1000).toISOString().slice(0, 10) : "",
          byAuthor: Array.isArray(c.show_tags_v2) && c.show_tags_v2.some((t) => t.type === "is_author") });
      }
      if (!data || !data.has_more || !added) break;
      let next = "";
      try { next = JSON.parse(data.cursor || "{}").cursor || ""; } catch {}
      if (!next || next === lastCursor) break;
      lastCursor = next;
    }
    return { note, comments };
  }

  async function sentiment({ notes, lang }) {
    // notes: [{noteId, title, comments:[{id,text,likes}]}]
    const flat = [];
    for (const n of notes || []) for (const c of n.comments || []) if (c.text) flat.push({ k: flat.length, noteId: n.noteId, note: n.title, text: c.text.slice(0, 300), likes: c.likes || 0 });
    if (!flat.length) throw new HttpError(400, "沒有可分析的評論");
    const labels = new Array(flat.length);
    const BATCH = 60;
    for (let i = 0; i < flat.length; i += BATCH) {
      const chunk = flat.slice(i, i + BATCH);
      const out = await deepseek(
        `You label Xiaohongshu comments for a brand marketer. For each comment give sentiment toward the product/brand/content (positive, neutral, negative), the commenter's intent, and a 2-6 character topic tag in ${LANG[lang] || LANG["zh-HK"]}. Sarcasm and 阴阳怪气 count as negative. Emoji-only or tagging friends is neutral. Reply with one JSON object only.`,
        `Comments:\n${chunk.map((c) => `${c.k}. [${c.note.slice(0, 20)}] ${c.text}`).join("\n")}\n\nReturn JSON: {"items":[{"k":number,"sentiment":"positive|neutral|negative","intent":"praise|purchase|question|complaint|share|other","topic":"..."}]} with one item per comment, k matching the number.`,
        0.1
      );
      for (const it of (out && out.items) || []) if (it && Number.isInteger(it.k) && it.k >= i && it.k < i + BATCH) labels[it.k] = it;
    }
    const labelled = flat.map((c) => ({ ...c, ...(labels[c.k] || { sentiment: "neutral", intent: "other", topic: "" }), labelled: !!labels[c.k] }));
    const sample = [...labelled].sort((a, b) => b.likes - a.likes).slice(0, 150);
    const summary = await deepseek(
      `You are a consumer-insight analyst for a brand team, reading Xiaohongshu comments. Be specific and quote short comment snippets as evidence. Write in ${LANG[lang] || LANG["zh-HK"]}. Reply with one JSON object only.`,
      `Labelled comments (most-liked first):\n${sample.map((c) => `[${c.sentiment}/${c.intent}/${c.topic}] (${c.likes}赞) ${c.text}`).join("\n")}\n\nReturn JSON: {"headline":"one sentence on the overall audience reaction","positives":["3-5 things people like, each with a short quote"],"negatives":["3-5 complaints or doubts, each with a short quote"],"questions":["up to 5 questions people keep asking"],"purchase_signals":"what shows (or doesn't show) intent to buy","recommendations":["3 actions for the brand or for the next KOL brief"]}`,
      0.3
    );
    return { labels: labelled.map(({ k, noteId, sentiment, intent, topic, labelled }) => ({ k, noteId, sentiment, intent, topic, labelled })), summary };
  }

  // ---------- 4. Topic tracking ----------
  // On Railway, mount a volume and set DATA_DIR to its path so snapshots survive redeploys.
  const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
  const FILE = path.join(DATA_DIR, "topics.json");
  const load = () => { try { return JSON.parse(fs.readFileSync(FILE, "utf8")); } catch { return { topics: [] }; } };
  const save = (db) => { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(FILE + ".tmp", JSON.stringify(db)); fs.renameSync(FILE + ".tmp", FILE); };

  function listTopics() {
    return load().topics.map((t) => ({ id: t.id, name: t.name, keyword: t.keyword, category: t.category || "", owner: t.owner || "", created: t.created, snapshots: t.snapshots.length, last: t.snapshots.length ? t.snapshots[t.snapshots.length - 1].at : null, lastMetrics: t.snapshots.length ? t.snapshots[t.snapshots.length - 1].metrics : null }));
  }
  function addTopic({ name, category, owner = "" }) {
    name = String(name || "").trim().replace(/^#|#$/g, "").replace(/\[话题\]/g, "");
    if (!name) throw new HttpError(400, "請輸入話題或品牌名稱");
    if (category && !CATEGORIES[category]) throw new HttpError(400, "Unknown category");
    const db = load();
    if (db.topics.some((t) => t.keyword === name && (t.category || "") === (category || ""))) throw new HttpError(409, "已在追蹤這個話題");
    const t = { id: Date.now().toString(36), name: `#${name}#`, keyword: name, category: category || "", owner, created: new Date().toISOString(), snapshots: [] };
    db.topics.push(t); save(db);
    return t;
  }
  function deleteTopic(id) { const db = load(); db.topics = db.topics.filter((t) => t.id !== id); save(db); return { ok: true }; }
  function getTopic(id) { const t = load().topics.find((x) => x.id === id); if (!t) throw new HttpError(404, "Topic not found"); return t; }

  async function snapshot(id) {
    const t = getTopic(id);
    const errors = [];
    const safe = async (label, fn) => { try { return await fn(); } catch (e) { errors.push(`${label}: ${e.message}`); return []; } };
    // force fresh data for snapshots
    const fresh = (endpoint, params) => rapid(endpoint, params);
    const hotData = await safe("熱門內容", async () => {
      const d = await fresh("hot-search/v1", { nd: "DAY_7", orderBy: ORDER.reads, pageNum: 1, noteContentCategory: t.category ? CATEGORIES[t.category] : "", searchWord: t.keyword });
      return ((d && d.noteList) || []).map(hotRow);
    });
    const latest = await safe("最新筆記", async () => {
      const d = await fresh("search-note/v2", { keyword: t.keyword, page: 1, sort: "time_descending", noteType: "_0" });
      return ((d && d.items) || []).filter((it) => it.model_type === "note" && it.note).map(searchRow);
    });
    const popular = await safe("最熱筆記", async () => {
      const d = await fresh("search-note/v2", { keyword: t.keyword, page: 1, sort: "popularity_descending", noteType: "_0", noteTime: "ONE_WEEK" });
      return ((d && d.items) || []).filter((it) => it.model_type === "note" && it.note).map(searchRow);
    });
    if (!hotData.length && !latest.length && !popular.length) throw new HttpError(502, "這次抓不到任何數據：" + errors.join("；"));
    const now = Date.now() / 1000;
    const last24 = latest.filter((r) => r.ts && now - r.ts < 86400).length;
    const span = latest.length > 1 ? (Math.max(...latest.map((r) => r.ts)) - Math.min(...latest.map((r) => r.ts))) / 86400 : null;
    const metrics = {
      hotPosts: hotData.length, hotReads: hotData.reduce((s, r) => s + r.reads, 0), hotEngagement: hotData.reduce((s, r) => s + r.engagement, 0),
      popularEngagement: popular.reduce((s, r) => s + r.engagement, 0), newPosts24h: last24,
      postsPerDay: span && span > 0 ? +(latest.length / span).toFixed(1) : null,
      videoShare: popular.length ? +(popular.filter((r) => r.type === "video").length / popular.length).toFixed(2) : null,
    };
    const snap = { at: new Date().toISOString(), metrics, hot: hotData.slice(0, 10), latest: latest.slice(0, 12), popular: popular.slice(0, 12), errors };
    const db = load();
    const topic = db.topics.find((x) => x.id === id);
    topic.snapshots.push(snap);
    if (topic.snapshots.length > 120) topic.snapshots.shift();
    save(db);
    return topic;
  }

  // Optional: snapshot every tracked topic once a day while the app is running.
  function startAutoSnapshots() {
    const hours = Number(process.env.TOPIC_SNAPSHOT_HOURS || 24);
    if (!hours) return;
    const tick = async () => {
      for (const t of load().topics) {
        const last = t.snapshots.length ? Date.parse(t.snapshots[t.snapshots.length - 1].at) : 0;
        if (Date.now() - last >= hours * 3600000) { try { await (autoRun ? autoRun(t, () => snapshot(t.id)) : snapshot(t.id)); console.log(`  ↻ snapshot ${t.name}`); } catch (e) { console.log(`  ✗ snapshot ${t.name}: ${e.message}`); } }
      }
    };
    setInterval(tick, 3600000).unref();
    setTimeout(tick, 60000).unref();
  }

  // ---------- image proxy (XHS CDNs only) ----------
  const IMG_HOSTS = /(^|\.)(xhscdn\.com|xiaohongshu\.com|rednotecdn\.com|qlogo\.cn)$/i;
  // Covers are shrunk to 540px (the dashboard never shows them bigger), tried over https then http,
  // retried once, and kept in a small memory cache so repeat views don't hit the CDN again.
  const imgCache = new Map(); let imgCacheBytes = 0;
  const IMG_CACHE_MAX = 80 * 1024 * 1024, IMG_TTL = 6 * 3600 * 1000;
  let imgActive = 0; const imgQueue = [];
  const imgSlot = () => new Promise((ok) => { if (imgActive < 8) { imgActive++; ok(); } else imgQueue.push(ok); });
  const imgFree = () => { const next = imgQueue.shift(); if (next) next(); else imgActive--; };

  function imgCandidates(url) {
    // Signed links (search results carry sign= / t=) break if any part changes, so only shrink unsigned ones.
    const signed = /[?&](sign|t)=/.test(url.search);
    const shrink = (x) => signed ? x : x.replace(/imageView2\/2\/w\/\d+/, "imageView2/2/w/540");
    const base = shrink(url.href.replace(/^https?:/, ""));
    const list = signed ? [url.href, (url.protocol === "https:" ? "http:" : "https:") + base] : ["https:" + base, "http:" + base, url.href];
    // Search-result covers (sns-*.xhscdn.com, signed) are often served as HEIC, which only Safari shows.
    // The same picture id on ci.xiaohongshu.com can be asked for as JPG, so try that first.
    const id = (url.pathname.match(/^\/((?:[a-z_]+\/)?1040[0-9a-z]{20,})/i) || [])[1];
    if (id && /xhscdn\.com$/.test(url.hostname)) list.unshift(`https://ci.xiaohongshu.com/${id}?imageView2/2/w/540/format/jpg`, `https://sns-webpic-qc.xhscdn.com/${id}?imageView2/2/w/540/format/jpg`);
    return [...new Set(list)];
  }

  function sniffImage(b) {
    if (b.length < 12) return "";
    if (b[0] === 0xff && b[1] === 0xd8) return "image/jpeg";
    if (b.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
    if (b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP") return "image/webp";
    if (b.toString("ascii", 0, 3) === "GIF") return "image/gif";
    if (b.toString("ascii", 4, 8) === "ftyp") return /avif|avis/.test(b.toString("ascii", 8, 12)) ? "image/avif" : "image/heic";
    return "";
  }

  async function fetchImage(u) {
    const tries = [];
    for (const cand of imgCandidates(u)) for (const referer of ["https://www.xiaohongshu.com/", null]) tries.push([cand, referer]);
    let last = "no response", heic = null;
    for (const [cand, referer] of tries) {
      try {
        const headers = { "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36", accept: "image/webp,image/jpeg,image/png;q=0.9" };
        if (referer) headers.referer = referer;
        const r = await fetch(cand, { headers, signal: AbortSignal.timeout(10000) });
        const header = r.headers.get("content-type") || "";
        if (r.ok) {
          // The CDN labels some covers "application/octet-stream", so trust the file's own bytes.
          const buf = Buffer.from(await r.arrayBuffer());
          // Trust the bytes over the label, and skip HEIC/AVIF: most browsers and OpenAI can't read them.
          const type = sniffImage(buf) || (/^image\/(jpeg|png|webp|gif)/.test(header) ? header : "");
          if (type && buf.length && !/heic|avif/.test(type)) return { type, buf };
          if (/heic|avif/.test(type)) { heic = heic || { type, buf }; last = `${r.status} ${type}`; continue; }
        }
        last = `${r.status} ${header}`;
      } catch (e) { last = e.name === "TimeoutError" ? "timeout" : e.message; }
    }
    if (heic) return heic; // Safari (iPhone, Mac) can still show it; other browsers get the placeholder
    throw new HttpError(502, "image failed: " + last);
  }

  async function proxyImage(u, res) {
    let url;
    try { url = new URL(u); } catch { throw new HttpError(400, "bad url"); }
    if (!/^https?:$/.test(url.protocol) || !IMG_HOSTS.test(url.hostname)) throw new HttpError(400, "host not allowed");
    const key = url.href.replace(/^https?:/, "");
    let hit = imgCache.get(key);
    if (hit && Date.now() - hit.at > IMG_TTL) { imgCache.delete(key); imgCacheBytes -= hit.buf.length; hit = null; }
    if (!hit) {
      await imgSlot();
      try { hit = imgCache.get(key) || { ...(await fetchImage(url)), at: Date.now() }; } finally { imgFree(); }
      if (!imgCache.has(key)) {
        imgCache.set(key, hit); imgCacheBytes += hit.buf.length;
        for (const [k, v] of imgCache) { if (imgCacheBytes <= IMG_CACHE_MAX) break; imgCache.delete(k); imgCacheBytes -= v.buf.length; }
      }
    } else { imgCache.delete(key); imgCache.set(key, hit); }
    res.writeHead(200, { "content-type": hit.type, "cache-control": "private, max-age=86400" });
    res.end(hit.buf);
  }

  return { CATEGORIES, call, clearCache, suggest, searchNotes, resolveNoteId, fetchImage, inspiration, topicPost, hot, longtail, compete, classifyKeywords, noteVoice, sentiment, listTopics, addTopic, deleteTopic, getTopic, snapshot, startAutoSnapshots, proxyImage };
};
