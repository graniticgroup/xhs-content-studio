// KOS 銷售內容 — content for brand salespeople (key opinion sales).
//   熱門    category top posts (7 days) + keyword cloud
//   仿寫    rewrite a top post's style for the salesperson's own product, with an advertising-law check
//   修圖    AI retouch with OpenAI in a template style (quick colour presets run free in the browser)
//   長尾詞  long-tail keywords per category, grouped by intent
//   我的    profile (name, counter, products, tone, call to action) and saved drafts
// Templates: a few base looks, plus ones learned once a month from top covers (added, never removed).
const fs = require("fs");
const path = require("path");

module.exports = function makeKos({ radar, deepseek, tokens, HttpError, dataDir }) {
  const OPENAI_KEY = process.env.OPENAI_API_KEY || "";
  const OPENAI_BASE = (process.env.OPENAI_BASE || "https://api.openai.com/v1").replace(/\/$/, "");
  const IMAGE_MODEL = process.env.OPENAI_IMAGE_MODEL || "gpt-image-1.5";
  const VISION_MODEL = process.env.OPENAI_VISION_MODEL || "gpt-4.1-mini";
  const PHOTO_COST = { standard: 5, high: 15 };
  const SEED = { "香水": "香水", "護膚": "护肤", "珠寶": "珠宝", "首飾": "首饰", "手錶": "手表", "彩妝": "彩妆", "唇妝": "口红", "眼妝": "眼妆" };
  const CATS = Object.keys(SEED);

  // ---------- storage ----------
  fs.mkdirSync(dataDir, { recursive: true });
  const store = (name, empty) => {
    const file = path.join(dataDir, name);
    let data; try { data = JSON.parse(fs.readFileSync(file, "utf8")); } catch { data = empty; }
    return { data, save() { fs.writeFileSync(file + ".tmp", JSON.stringify(data)); fs.renameSync(file + ".tmp", file); } };
  };
  const profiles = store("kos-profiles.json", {});
  const drafts = store("kos-drafts.json", {});
  const tpl = store("kos-templates.json", { templates: [], coverStyles: [], runs: {} });

  const hkDay = () => new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
  const hkMonth = () => hkDay().slice(0, 7);
  const norm = (e) => String(e || "").trim().toLowerCase();
  const cat = (c) => { if (!SEED[c]) throw new HttpError(400, "未知類目"); return c; };

  // ---------- shared caches: the first person pays, everyone else that day is free ----------
  const shared = new Map();
  async function sharedCache(key, ttlMs, fn) {
    const hit = shared.get(key);
    if (hit && (hit.pending || Date.now() - hit.at < ttlMs)) return hit.pending || hit.value;
    const pending = fn();
    shared.set(key, { pending });
    try { const value = await pending; shared.set(key, { at: Date.now(), value }); return value; }
    catch (e) { shared.delete(key); throw e; }
  }
  const isCached = (key, ttlMs) => { const h = shared.get(key); return !!(h && !h.pending && Date.now() - h.at < ttlMs); };
  const SIX_H = 6 * 3600000, DAY = 24 * 3600000;
  const trendKey = (c, sort) => `trend:${c}:${sort}`;
  const cloudKey = (c) => `cloud:${c}:${hkDay()}`;
  const ltKey = (c) => `lt:${c}:${hkDay()}`;

  function status({ category }) {
    const c = cat(category);
    return { trend: { reads: isCached(trendKey(c, "reads"), SIX_H), saves: isCached(trendKey(c, "saves"), SIX_H) }, cloud: isCached(cloudKey(c), DAY), longtail: isCached(ltKey(c), DAY) };
  }

  // Top posts for a category. The data provider's hot-content list sometimes fails ("COLLECT FAILED");
  // then fall back to Xiaohongshu search for the category word, sorted by popularity.
  async function categoryPosts(c, { days = 7, sort = "reads", pages = 2 } = {}) {
    try {
      const d = await radar.hot({ category: c, days, sort, pages });
      if (d.rows.length) return { rows: d.rows, source: "hot" };
    } catch (e) { console.error("KOS hot-search failed, using search instead:", c, e.message); }
    const rows = [];
    for (let p = 1; p <= pages; p++) {
      try { rows.push(...await radar.searchNotes(SEED[c], "popularity_descending", days <= 7 ? "ONE_WEEK" : null, p)); } catch (e) { if (!rows.length) throw e; break; }
    }
    const seen = new Set(), uniq = rows.filter((r) => r.noteId && !seen.has(r.noteId) && seen.add(r.noteId));
    uniq.sort((a, b) => sort === "saves" ? b.saves - a.saves : (b.likes + b.saves) - (a.likes + a.saves));
    return { rows: uniq.map((r) => ({ ...r, reads: null })), source: "search" };
  }

  // ---------- 熱門 ----------
  async function trend({ category, sort = "reads", refresh = false }) {
    const c = cat(category); sort = sort === "saves" ? "saves" : "reads";
    if (refresh) { shared.delete(trendKey(c, sort)); radar.clearCache(radar.CATEGORIES[c], `"keyword":"${SEED[c]}"`); }
    return sharedCache(trendKey(c, sort), SIX_H, async () => {
      const d = await categoryPosts(c, { days: 7, sort, pages: 2 });
      return { category: c, sort, source: d.source, at: new Date().toISOString(), rows: d.rows.slice(0, 20).map((r) => ({ noteId: r.noteId, title: r.title, cover: r.cover, type: r.type, reads: r.reads, likes: r.likes, saves: r.saves, comments: r.comments, author: r.author, url: r.url })) };
    });
  }

  async function cloud({ category, refresh = false }) {
    const c = cat(category);
    if (refresh) { shared.delete(cloudKey(c)); shared.delete(trendKey(c, "reads")); radar.clearCache(radar.CATEGORIES[c], `"keyword":"${SEED[c]}"`); }
    return sharedCache(cloudKey(c), DAY, async () => {
      const [t, sugg] = await Promise.all([trend({ category: c, sort: "reads" }), radar.suggest(SEED[c]).catch(() => [])]);
      const lines = t.rows.map((r) => `${r.title}（閱讀 ${r.reads}）`).join("\n");
      const out = await deepseek(
        "You extract Xiaohongshu search keywords. Reply with JSON only.",
        `Category: ${SEED[c]}\nTop posts this week (title, reads):\n${lines}\n\nSearch suggestions for "${SEED[c]}": ${sugg.join("、")}\n\nReturn {"words":[{"text":"…","weight":1-5}]} with 18-26 short keywords (2-8 characters, Simplified Chinese as users search them, brand names as written) that best describe what people care about in this category this week. Weight 5 = most important (appears in many high-read titles or top suggestions). No duplicates, no generic words like 分享/推荐 alone.`,
        0.3);
      const words = (out.words || []).filter((w) => w && w.text).slice(0, 26).map((w) => ({ text: String(w.text).slice(0, 12), weight: Math.max(1, Math.min(5, Math.round(+w.weight || 2))) }));
      return { category: c, day: hkDay(), at: new Date().toISOString(), words };
    });
  }

  // ---------- 長尾詞 ----------
  async function longtail({ category }) {
    const c = cat(category);
    return sharedCache(ltKey(c), DAY, async () => {
      const seeds = [SEED[c], SEED[c] + "推荐", "送礼" + SEED[c]];
      const lists = await Promise.all(seeds.map((s) => radar.suggest(s).catch(() => [])));
      const all = [...new Set(lists.flat())].slice(0, 60);
      if (!all.length) throw new HttpError(502, "暫時抓不到長尾詞，請稍後再試");
      const out = await deepseek(
        "You group Xiaohongshu search keywords by user intent for a brand salesperson. Reply with JSON only.",
        `Category: ${SEED[c]}\nKeywords:\n${all.join("\n")}\n\nReturn {"groups":[{"name":"…","hint":"…","words":["…"]}]} with 3-5 groups such as 送禮 / 平替價位 / 香調場合 / 測評避雷 (choose names that fit this category). name and hint in Traditional Chinese (hint ≤ 10 characters). words: keywords exactly as given, each in one group only, most useful first, at most 8 per group. Drop keywords that are off-topic.`,
        0.2);
      const groups = (out.groups || []).filter((g) => g && g.name && Array.isArray(g.words)).slice(0, 5)
        .map((g) => ({ name: String(g.name).slice(0, 10), hint: String(g.hint || "").slice(0, 14), words: g.words.filter((w) => all.includes(w)).slice(0, 8) }))
        .filter((g) => g.words.length);
      return { category: c, day: hkDay(), groups };
    });
  }

  // ---------- 我的 ----------
  const clean = (v, n) => String(v || "").trim().slice(0, n);
  function getProfile(user) { return profiles.data[norm(user && user.email)] || { name: "", counter: "", products: [], tone: "親切姐姐", cta: "", lang: "zh-CN" }; }
  function saveProfile(b, user) {
    if (!user) throw new HttpError(401, "請先登入");
    const p = { name: clean(b.name, 30), counter: clean(b.counter, 60), tone: clean(b.tone, 20) || "親切姐姐", cta: clean(b.cta, 80), lang: b.lang === "zh-HK" ? "zh-HK" : "zh-CN",
      products: (Array.isArray(b.products) ? b.products : []).map((x) => clean(x, 60)).filter(Boolean).slice(0, 20) };
    profiles.data[norm(user.email)] = p; profiles.save(); return p;
  }
  function listDrafts(user) { return (drafts.data[norm(user && user.email)] || []).slice().reverse(); }
  function deleteDraft({ id }, user) {
    const k = norm(user && user.email); drafts.data[k] = (drafts.data[k] || []).filter((d) => d.id !== id); drafts.save(); return { ok: true };
  }

  // ---------- 仿寫 ----------
  // Absolute claims and medical words that China's advertising law forbids or that get posts reported.
  const BANNED = ["最", "第一", "唯一", "顶级", "頂級", "顶尖", "頂尖", "极致", "極致", "绝对", "絕對", "100%", "百分百", "全网", "全網", "国家级", "國家級", "世界级", "世界級", "永久", "万能", "萬能", "根治", "治愈", "治癒", "治疗", "治療", "药用", "藥用", "特效", "立竿见影", "立竿見影", "零风险", "零風險", "无副作用", "無副作用", "祛斑", "祛痘"];
  const SAFE_MOST = /最(好闻|好聞|好看|好用|好|美|佳|强|強|火|热|熱|香|值|划算|劃算|便宜|新|全|持久|舒服|温柔|溫柔|爱|愛|喜欢|喜歡)/g;
  function compliance(draft) {
    const fixes = [], warnings = [];
    const fix = (s) => String(s || "").replace(SAFE_MOST, (m, w) => { fixes.push(`「${m}」→「超${w}」`); return "超" + w; });
    draft.titles = (draft.titles || []).map(fix);
    draft.body = fix(draft.body);
    draft.coverText = fix(draft.coverText);
    const text = [...draft.titles, draft.body, draft.coverText].join("\n");
    for (const w of BANNED) {
      let i = text.indexOf(w);
      if (i < 0) continue;
      if (w === "最" && /最近|最后|最後|最终|最終|最初|最少|最多|最低/.test(text.slice(i, i + 3))) { i = -1; for (const m of text.matchAll(/最/g)) { if (!/^最(近|后|後|终|終|初|少|多|低)/.test(text.slice(m.index, m.index + 2))) { i = m.index; break; } } if (i < 0) continue; }
      warnings.push(`「${w}」：…${text.slice(Math.max(0, i - 8), i + 10).replace(/\n/g, " ")}…`);
    }
    return { fixes: [...new Set(fixes)], warnings: [...new Set(warnings)].slice(0, 6) };
  }

  async function imitate(b, user) {
    const prof = getProfile(user);
    const product = clean(b.product, 80), angle = clean(b.angle, 200);
    if (!product) throw new HttpError(400, "請選擇或輸入產品");
    const lang = b.lang === "zh-HK" ? "zh-HK" : "zh-CN";
    let src = null;
    if (b.note) {
      const noteId = await radar.resolveNoteId(b.note);
      const d = await radar.call("get-note-detail/v1", { noteId });
      const n = d && d[0] && d[0].note_list && d[0].note_list[0];
      if (!n) throw new HttpError(404, "找不到這篇筆記（可能已刪除或設為私密）");
      src = { noteId, title: n.title || n.display_title || "", desc: String(n.desc || "").replace(/\[话题\]#/g, "#").slice(0, 1500), type: n.type === "video" ? "video" : "photo",
        likes: n.liked_count || 0, saves: n.collected_count || 0, url: `https://www.xiaohongshu.com/explore/${noteId}`, cover: b.cover || "" };
    }
    const style = src ? await deepseek(
      "You analyse why a Xiaohongshu post works. Reply with JSON only. Write in Traditional Chinese.",
      `Post (${src.type === "video" ? "video" : "photo feed"}, likes ${src.likes}, saves ${src.saves})\nTitle: ${src.title}\nText:\n${src.desc}\n\nReturn {"points":["…"],"titleFormula":"…","hook":"…","structure":"…","tone":"…","ending":"…","format":"…"}. points: exactly 5 short tags (≤ 14 characters each) like 「標題：反差對比」「開頭：自嘲 + 😂」. The other fields: one short sentence each.`,
      0.3) : null;
    const langName = lang === "zh-HK" ? "Traditional Chinese (繁體中文) as used in Hong Kong" : "Simplified Chinese (简体中文)";
    const draft = await deepseek(
      `You write Xiaohongshu posts for a brand's counter salesperson (KOS, key opinion sales), in their own voice. Write in ${langName}. Natural, personal, never like an ad. Follow China's advertising law: no absolute claims (最/第一/唯一/顶级/100%/全网), no medical or treatment claims, no invented prices, discounts or facts — use [價錢] style placeholders when a fact is missing. Reply with JSON only.`,
      `Salesperson: ${prof.name || "（未填）"} · ${prof.counter || "（櫃台未填）"}\nTone: ${prof.tone || "親切姐姐"}\nProduct to feature: ${product}\nThis post's angle: ${angle || "（自由發揮）"}\nCall to action to end with: ${prof.cta || "歡迎到店找我試"}\nHashtags they picked: ${(b.tags || []).slice(0, 10).join(" ") || "（無）"}\n${src ? `\nCopy the STYLE (not the content) of this top post:\nTitle: ${src.title}\nText: ${src.desc.slice(0, 900)}\nWhy it works: ${JSON.stringify(style)}` : "\nNo reference post: use a proven Xiaohongshu style for this category."}\n\nReturn {"titles":["…","…","…"],"body":"…","hashtags":["…"],"coverText":"…","shots":["…"]}. titles: 3 options ≤ 20 characters each. body: 150-350 characters with line breaks and a few emoji, ending with the call to action. hashtags: 5-8 without #, include the picked ones. coverText: ≤ 10 characters for the cover image. shots: 3-5 photo/video shots to take at the counter.`,
      0.8);
    const out = { titles: (draft.titles || []).slice(0, 3).map(String), body: String(draft.body || ""), hashtags: (draft.hashtags || []).map((h) => String(h).replace(/^#/, "")).slice(0, 10),
      coverText: String(draft.coverText || "").slice(0, 16), shots: (draft.shots || []).slice(0, 6).map(String) };
    const check = compliance(out);
    const saved = { id: Date.now().toString(36), at: new Date().toISOString(), product, angle, lang, source: src && { title: src.title, url: src.url, cover: src.cover }, ...out };
    if (user) { const k = norm(user.email); drafts.data[k] = [...(drafts.data[k] || []), saved].slice(-50); drafts.save(); }
    return { style, draft: out, compliance: check, source: src && { title: src.title, url: src.url, cover: src.cover, type: src.type }, draftId: saved.id };
  }

  // ---------- 修圖 templates: cover-text (封面字) styles learned from top covers ----------
  // Each style says how the title text looks on the month's top covers (position, font, colours, outline,
  // highlight box, band, marker, emoji) plus the photo look of those covers, used for the free colour preset
  // and as the AI retouch direction. Styles are only ever added, never removed.
  const STYLE_VERSION = 2;
  tpl.data.styles = tpl.data.styles || [];
  const runKey = () => `v${STYLE_VERSION}-${hkMonth()}`;
  function templates() {
    const styles = tpl.data.styles.slice().sort((a, b) => (b.month || "").localeCompare(a.month || "") || (b.share || 0) - (a.share || 0));
    return { styles, lastRun: tpl.data.runs[runKey()] || null, running: !!running, aiReady: !!OPENAI_KEY, photoCost: PHOTO_COST, month: hkMonth() };
  }
  const findTemplate = (id) => tpl.data.styles.find((t) => t.id === id);

  // ---------- 修圖 AI retouch ----------
  async function retouch(b, user) {
    if (!OPENAI_KEY) throw new HttpError(503, "AI 修圖未設定（缺少 OpenAI key），請聯絡管理員。可以先用免費的快速調色。");
    const t = findTemplate(b.templateId) || { name: "小紅書自然光", photo: { prompt: "bright, natural, clean Xiaohongshu look with soft daylight and tidy background" } };
    const quality = b.quality === "high" ? "high" : "standard";
    const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(b.image || ""));
    if (!m) throw new HttpError(400, "請先拍照或上載相片");
    const buf = Buffer.from(m[2], "base64");
    if (buf.length > 6e6) throw new HttpError(413, "相片太大，請用較細的相片");
    if (user && !tokens.isUnlimited(user) && tokens.balance(user).total < PHOTO_COST[quality]) throw new HttpError(402, `Token 不足：AI 修圖需 ${PHOTO_COST[quality]} tokens。`);
    const prompt = `Retouch this photo for a Xiaohongshu (RED) post. Match the photo look of this month's top covers in the style "${t.name}": ${(t.photo && t.photo.prompt) || "bright natural light, clean background"}.
Keep every product exactly as it is: same shape, colour, material, texture, logo, printed text and packaging. Do not add, remove, replace or redraw any product, and do not change any text that is on the products.
Only adjust lighting, exposure, colour grading, background tidiness and depth of field, and keep a vertical 3:4-friendly composition with the product as the clear subject.
Keep any people looking natural and like themselves. Do not add new text, stickers, logos or watermarks.`;
    const fd = new FormData();
    fd.append("model", IMAGE_MODEL);
    fd.append("prompt", prompt);
    fd.append("size", "1024x1536");
    fd.append("quality", quality === "high" ? "high" : "medium");
    fd.append("output_format", "jpeg");
    fd.append("n", "1");
    if (IMAGE_MODEL === "gpt-image-1") fd.append("input_fidelity", "high");
    fd.append("image", new Blob([buf], { type: m[1] }), "photo." + (m[1].split("/")[1] === "jpeg" ? "jpg" : m[1].split("/")[1]));
    const r = await fetch(`${OPENAI_BASE}/images/edits`, { method: "POST", headers: { authorization: `Bearer ${OPENAI_KEY}` }, body: fd, signal: AbortSignal.timeout(240000) });
    const text = await r.text();
    let j; try { j = JSON.parse(text); } catch { j = {}; }
    if (!r.ok) {
      console.error("OpenAI image HTTP", r.status, text.slice(0, 400));
      const code = j.error && (j.error.code || j.error.type);
      if (r.status === 401) throw new HttpError(502, "OpenAI 拒絕了 API key，請聯絡管理員。");
      if (code === "moderation_blocked" || /safety/i.test(text)) throw new HttpError(422, "這張相片未能通過 OpenAI 的安全檢查，請換一張。沒有扣 token。");
      if (r.status === 429) throw new HttpError(429, "OpenAI 暫時太忙或額度不足，請稍後再試。沒有扣 token。");
      throw new HttpError(502, `AI 修圖失敗（HTTP ${r.status}），請稍後再試。沒有扣 token。`);
    }
    const b64 = j.data && j.data[0] && j.data[0].b64_json;
    if (!b64) throw new HttpError(502, "AI 修圖沒有回傳相片，請再試一次。沒有扣 token。");
    tokens.addCost(PHOTO_COST[quality]);
    return { image: "data:image/jpeg;base64," + b64, template: t.name, quality };
  }

  // ---------- monthly cover-text analysis (adds new styles, never removes) ----------
  async function vision(images, instruction) {
    const content = [{ type: "text", text: instruction }, ...images.map((im) => ({ type: "image_url", image_url: { url: `data:${im.type};base64,${im.buf.toString("base64")}`, detail: "low" } }))];
    const r = await fetch(`${OPENAI_BASE}/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${OPENAI_KEY}` },
      body: JSON.stringify({ model: VISION_MODEL, temperature: 0.2, response_format: { type: "json_object" }, messages: [{ role: "user", content }] }),
      signal: AbortSignal.timeout(180000),
    });
    const text = await r.text();
    if (!r.ok) { console.error("OpenAI vision HTTP", r.status, text.slice(0, 400)); throw new Error(`OpenAI vision HTTP ${r.status}`); }
    const c = JSON.parse(text).choices?.[0]?.message?.content || "{}";
    try { return JSON.parse(c); } catch { const mm = c.match(/\{[\s\S]*\}/); return mm ? JSON.parse(mm[0]) : {}; }
  }
  const rawUrl = (proxied) => { try { return new URL(proxied, "http://x").searchParams.get("u") || ""; } catch { return ""; } };
  const num = (v, lo, hi, d) => { const n = Number(v); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : d; };
  const COLOR = /^#[0-9a-f]{6}$/i;
  const col = (v, d = "") => (COLOR.test(String(v || "")) ? String(v).toLowerCase() : d);
  const pick = (v, list, d) => (list.includes(v) ? v : d);
  function cleanStyle(t, category, examples, month) {
    const p = t.photo || {}, a = p.adj || {};
    return {
      id: "s" + month.replace("-", "") + Math.random().toString(36).slice(2, 7),
      name: String(t.name || "熱門封面字").slice(0, 8), desc: String(t.desc || "").slice(0, 30), sample: String(t.sample || "").replace(/\s+/g, " ").slice(0, 16),
      position: pick(t.position, ["top", "center", "bottom"], "center"), align: pick(t.align, ["center", "left"], "center"),
      font: pick(t.font, ["sans", "serif", "handwrite", "rounded"], "sans"), weight: Math.round(num(t.weight, 400, 900, 900) / 100) * 100,
      size: pick(t.size, ["s", "m", "l", "xl"], "l"), color: col(t.color, "#ffffff"), color2: col(t.color2), stroke: col(t.stroke), strokeWidth: num(t.strokeWidth, 0, 0.25, 0.1),
      shadow: !!t.shadow, box: col(t.box), band: col(t.band), marker: col(t.marker), rotate: num(t.rotate, -8, 8, 0), deco: String(t.deco || "").slice(0, 4),
      photo: { prompt: String(p.prompt || "").slice(0, 300), adj: { b: num(a.b, 0.85, 1.25, 1), c: num(a.c, 0.8, 1.3, 1), s: num(a.s, 0.5, 1.4, 1), w: num(a.w, -1, 1, 0), fade: num(a.fade, 0, 0.3, 0) } },
      source: "trend", month, lastSeen: month, category, examples, share: num(t.share, 0, 1, null),
    };
  }

  let running = null;
  function analyzeMonth({ force = false } = {}) {
    if (!OPENAI_KEY) throw new HttpError(503, "未設定 OPENAI_API_KEY");
    const month = hkMonth(), key = runKey();
    if (running) return { started: false, state: "running" };
    if (!force && tpl.data.runs[key] && tpl.data.runs[key].state === "done") return { started: false, state: "done" };
    tpl.data.runs[key] = { state: "running", at: new Date().toISOString() }; tpl.save();
    running = (async () => {
      const found = [];
      let analysed = 0;
      const problems = [];
      for (const c of CATS) {
        try {
          const d = await categoryPosts(c, { days: 30, sort: "engagement", pages: 2 });
          const imgs = [];
          for (const r of d.rows.filter((x) => x.cover).slice(0, 14)) {
            if (imgs.length >= 12) break;
            try { const u = rawUrl(r.cover); const im = await radar.fetchImage(new URL(u)); if (/^image\/(jpeg|png|webp|gif)$/.test(im.type)) imgs.push({ ...im, url: u }); } catch {}
          }
          if (imgs.length < 4) { problems.push(`${c}: 只取得 ${imgs.length} 個封面`); continue; }
          analysed += imgs.length;
          const out = await vision(imgs, `These are ${imgs.length} of this month's most-engaged Xiaohongshu post covers in the category "${SEED[c]}", numbered 0-${imgs.length - 1} in order.
Study the TITLE TEXT printed on the covers (封面字): position, font feel, size, colours, outline, shadow, highlight boxes behind each line, full-width bands, marker-pen underline highlights, small rotation, emoji. Ignore covers with no text.
Group covers whose cover text is styled the same way, and return JSON:
{"styles":[{"name":"2-5 Traditional Chinese characters naming the text style, e.g. 黃字黑邊 / 手寫便條 / 白底黑字條","desc":"≤ 18 Traditional Chinese characters","sample":"the actual main title words on one of these covers (≤ 12 characters)",
"position":"top|center|bottom","align":"center|left","font":"sans|serif|handwrite|rounded","weight":400-900,"size":"s|m|l|xl",
"color":"#rrggbb main text colour","color2":"#rrggbb colour of a second, emphasised line, or empty","stroke":"#rrggbb outline or empty","strokeWidth":0-0.25,"shadow":true|false,
"box":"#rrggbb rectangle behind each line or empty","band":"#rrggbb full-width bar behind the text or empty","marker":"#rrggbb highlighter under the text or empty","rotate":-8..8,"deco":"one emoji used with the title, or empty",
"photo":{"prompt":"English: the photo look of these covers (lighting, colour grade, background) for a retouch","adj":{"b":0.85-1.25,"c":0.8-1.3,"s":0.5-1.4,"w":-1..1,"fade":0-0.3}},
"covers":[indexes],"share":0-1}]}
Return 2-4 styles, each used by at least 2 covers; share = fraction of these covers using it.`);
          for (const t of out.styles || []) found.push(cleanStyle(t, c, (t.covers || []).map((i) => imgs[i] && imgs[i].url).filter(Boolean).slice(0, 3), month));
        } catch (e) { problems.push(`${c}: ${e.message}`); console.error("KOS template analysis", c, e.message); }
      }
      if (!analysed) throw new Error("沒有取得任何熱門封面（" + (problems[0] || "小紅書數據暫時失敗") + "），6 小時後會自動再試");
      // Add only styles that are new; similar ones just get "seen again this month".
      const have = tpl.data.styles;
      const desc = (x) => `${x.name} — ${x.desc}; ${x.position}/${x.font}/${x.color}${x.stroke ? " outline " + x.stroke : ""}${x.box ? " box " + x.box : ""}${x.band ? " band " + x.band : ""}${x.marker ? " marker " + x.marker : ""}`;
      let add = found.map((_, i) => i);
      if (found.length) {
        const out = await deepseek("You compare cover-text styles. Reply with JSON only.",
          `Existing styles:\n${have.map((h, i) => `${i}. ${desc(h)}`).join("\n") || "(none)"}\n\nCandidates:\n${found.map((x, i) => `${i}. ${desc(x)} [${x.category}, share ${x.share}]`).join("\n")}\n\nReturn {"add":[candidate indexes clearly different from every existing style AND from each other — of near-duplicates keep the one with the higher share],"same":[{"cand":i,"existing":j}]}.`, 0).catch(() => null);
        if (out) {
          add = (out.add || []).filter((i) => found[i]);
          for (const sm of out.same || []) { const h = have[sm.existing]; if (h) h.lastSeen = month; }
        }
      }
      const added = add.slice(0, 16).map((i) => found[i]);
      tpl.data.styles.push(...added);
      tpl.data.runs[key] = { state: "done", at: new Date().toISOString(), analysed, added: added.length, problems: problems.slice(0, 4) };
      tpl.save();
    })().catch((e) => { tpl.data.runs[key] = { state: "error", at: new Date().toISOString(), error: e.message }; tpl.save(); }).finally(() => { running = null; });
    return { started: true, state: "running" };
  }
  function startMonthly() {
    const tick = () => { try { if (OPENAI_KEY && !running) { const r = tpl.data.runs[runKey()]; if (!r || (r.state === "error" && Date.now() - Date.parse(r.at) > 6 * 3600000)) analyzeMonth({}); } } catch (e) { console.error(e.message); } };
    setTimeout(tick, 60000); setInterval(tick, 3600000).unref();
  }
  function adminSummary() {
    return { styles: tpl.data.styles.length, newThisMonth: tpl.data.styles.filter((x) => x.month === hkMonth()).length, run: tpl.data.runs[runKey()] || null, aiReady: !!OPENAI_KEY, running: !!running };
  }

  return { CATS, status, trend, cloud, longtail, getProfile, saveProfile, listDrafts, deleteDraft, imitate, compliance, templates, retouch, analyzeMonth, startMonthly, adminSummary, PHOTO_COST };
};
