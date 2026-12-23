// XHS KOL Content Studio — zero-dependency Node server (Node 18+)
// Keeps your RapidAPI and DeepSeek keys on the server; the browser only talks to this server.
const http = require("http");
const fs = require("fs");
const path = require("path");

// ---------- config ----------
loadEnv(path.join(__dirname, ".env"));
const PORT = Number(process.env.PORT || 3000);
const RAPID_KEY = process.env.RAPIDAPI_KEY || "";
const RAPID_HOST = process.env.RAPIDAPI_HOST || "xiaohongshu-all-api.p.rapidapi.com";
const RAPID_BASE = process.env.RAPIDAPI_BASE || `https://${RAPID_HOST}/api/xiaohongshu`;
const DS_KEY = process.env.DEEPSEEK_API_KEY || "";
const DS_BASE = process.env.DEEPSEEK_BASE || "https://api.deepseek.com";
const DS_MODEL = process.env.DEEPSEEK_MODEL || "deepseek-chat";
const POSTS_PER_KOL = Number(process.env.POSTS_PER_KOL || 3);

function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m || line.trim().startsWith("#")) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (!(m[1] in process.env)) process.env[m[1]] = v;
  }
}

// ---------- helpers ----------
class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

let onRapidResponse = null; // set once tokens.js is loaded: counts every request against the monthly quota
async function rapidRaw(endpoint, params, tries = 3) {
  if (!RAPID_KEY) throw new HttpError(500, "RAPIDAPI_KEY is not set. Run `npm run setup`.");
  const url = `${RAPID_BASE}/${endpoint}?${new URLSearchParams(params)}`;
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, {
        headers: { "x-rapidapi-key": RAPID_KEY, "x-rapidapi-host": RAPID_HOST },
        signal: AbortSignal.timeout(45000),
      });
      const text = await r.text();
      if (onRapidResponse) onRapidResponse(r.headers);
      if (r.status === 401 || r.status === 403) throw new HttpError(502, `RapidAPI rejected the key (HTTP ${r.status}). Check RAPIDAPI_KEY and your subscription.`);
      if (r.status === 429) throw new HttpError(429, "RapidAPI quota or rate limit reached (HTTP 429).");
      let j;
      try { j = JSON.parse(text); } catch { throw new Error(`RapidAPI returned non-JSON (HTTP ${r.status})`); }
      if (j.code === 0) return j.data;
      last = new Error(`Xiaohongshu API: ${j.message || "code " + j.code}`);
    } catch (e) {
      if (e instanceof HttpError) throw e;
      last = e;
    }
    await new Promise((res) => setTimeout(res, 1200 * (i + 1)));
  }
  throw new HttpError(502, last ? last.message : "Xiaohongshu API failed");
}

const HEX24 = /^[0-9a-f]{24}$/i;

// Turn whatever the user typed (profile link, user ID, xhslink share link, note link, or nickname) into a user ID.
async function resolveUserId(input) {
  const s = String(input || "").trim();
  if (!s) throw new HttpError(400, "Empty KOL entry");
  if (HEX24.test(s)) return { userId: s, via: "id" };
  let m = s.match(/user\/profile\/([0-9a-f]{24})/i);
  if (m) return { userId: m[1], via: "profile link" };
  m = s.match(/(?:explore|discovery\/item|item)\/([0-9a-f]{24})/i);
  if (m) return { userId: await userFromNote(m[1]), via: "note link" };
  m = s.match(/https?:\/\/xhslink\.com\/\S+/i);
  if (m) {
    const data = await rapid("share-url-transfer/v1", { shareUrl: m[0] });
    const blob = JSON.stringify(data);
    const u = blob.match(/user\/profile\/([0-9a-f]{24})/i) || blob.match(/"user_?[iI]d"\s*:\s*"([0-9a-f]{24})"/);
    if (u) return { userId: u[1], via: "share link" };
    const n = blob.match(/(?:explore|discovery\/item|item)\/([0-9a-f]{24})/i) || blob.match(/"note_?[iI]d"\s*:\s*"([0-9a-f]{24})"/);
    if (n) return { userId: await userFromNote(n[1]), via: "share link" };
    throw new HttpError(404, "Couldn't read that xhslink share link. Paste the profile link instead.");
  }
  // Treat as nickname / 小红书号
  const name = s.replace(/^@/, "");
  const data = await rapid("search-user/v2", { keyword: name, page: 1 });
  const users = (data && data.users) || [];
  if (!users.length) throw new HttpError(404, `No Xiaohongshu user found for "${name}"`);
  const exact = users.find((u) => u.name === name || u.red_id === name) || users[0];
  return { userId: exact.id, via: exact.name === name || exact.red_id === name ? "name" : `closest name match (${exact.name})` };
}

async function userFromNote(noteId) {
  const data = await rapid("get-note-detail/v1", { noteId });
  const note = data && data[0] && data[0].note_list && data[0].note_list[0];
  const id = note && note.user && (note.user.id || note.user.userid);
  if (!id) throw new HttpError(404, "Couldn't find the author of that note");
  return id;
}

// Xiaohongshu auto-generates subtitles for most talking videos; the post list includes links to the .srt files.
const SUB_PREF = ["source", "zh-CN", "zh-TW", "en-US"];
const MAX_TRANSCRIPT = Number(process.env.MAX_TRANSCRIPT_CHARS || 3000);

async function getTranscript(note) {
  const subs = note?.video_info_v2?.media?.video?.subtitles;
  if (!subs || typeof subs !== "object") return { text: "", lang: "" };
  const langs = [...SUB_PREF.filter((l) => subs[l]), ...Object.keys(subs).filter((l) => !SUB_PREF.includes(l))];
  for (const lang of langs) {
    const url = Array.isArray(subs[lang]) ? subs[lang][0]?.url : subs[lang]?.url;
    if (!url) continue;
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(15000) });
      if (!r.ok) continue;
      const text = srtToText(await r.text());
      if (text) return { text: text.slice(0, MAX_TRANSCRIPT), lang: lang === "source" ? "original" : lang };
    } catch {}
  }
  return { text: "", lang: "" };
}

// "1\n00:00:03,600 --> 00:00:09,430\nline" → "[0:03] line"
function srtToText(srt) {
  return String(srt)
    .replace(/^﻿/, "")
    .split(/\r?\n\r?\n+/)
    .map((block) => {
      const lines = block.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const ti = lines.findIndex((l) => l.includes("-->"));
      if (ti < 0) return "";
      const m = lines[ti].match(/(\d+):(\d+):(\d+)/);
      const secs = m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : 0;
      const text = lines.slice(ti + 1).join(" ").replace(/<[^>]+>/g, "");
      return text ? `[${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}] ${text}` : "";
    })
    .filter(Boolean)
    .join("\n");
}

async function getKol(input) {
  const { userId, via } = await resolveUserId(input);
  const [profile, list] = await Promise.all([
    rapid("get-user/v3", { userId }).catch(() => null),
    rapid("get-user-note-list/v4", { userId }),
  ]);
  const latest = ((list && list.notes) || [])
    .filter((n) => !n.sticky) // pinned posts aren't "latest"
    .sort((a, b) => (b.create_time || 0) - (a.create_time || 0))
    .slice(0, POSTS_PER_KOL);
  const transcripts = await Promise.all(latest.map((n) => getTranscript(n)));
  const notes = latest.map((n, i) => ({
      transcript: transcripts[i].text,
      transcriptLang: transcripts[i].lang,
      durationSec: n.video_info_v2?.capa?.duration || null,
      id: n.id,
      title: [n.title, n.display_title].filter(Boolean).sort((a, b) => b.length - a.length)[0] || "",
      desc: (n.desc || "").replace(/\[话题\]#/g, "#").slice(0, 1500),
      type: n.type === "video" ? "video" : "photo",
      imageCount: Array.isArray(n.images_list) ? n.images_list.length : 0,
      likes: n.likes || 0,
      collects: n.collected_count || 0,
      comments: n.comments_count || 0,
      shares: n.share_count || 0,
      date: n.create_time ? new Date(n.create_time * 1000).toISOString().slice(0, 10) : "",
      url: `https://www.xiaohongshu.com/explore/${n.id}`,
    }));
  const p = profile || {};
  const fallbackUser = ((list && list.notes) || [])[0]?.user || {};
  return {
    input,
    resolvedVia: via,
    user: {
      id: userId,
      nickname: p.nickname || fallbackUser.nickname || fallbackUser.name || "",
      redId: p.red_id || "",
      bio: p.desc || "",
      fans: p.fans ?? null,
      likesAndSaves: p.note_num_stat ? (p.note_num_stat.liked || 0) + (p.note_num_stat.collected || 0) : null,
      posts: p.note_num_stat ? p.note_num_stat.posted : null,
      location: p.location || p.ip_location || "",
      gender: p.gender === 1 ? "female" : p.gender === 0 ? "male" : "",
      url: `https://www.xiaohongshu.com/user/profile/${userId}`,
    },
    posts: notes,
  };
}

async function deepseekRaw(system, user, temperature = 0.7) {
  if (!DS_KEY) throw new HttpError(500, "AI 分析未設定（缺少 API key），請聯絡管理員。");
  const r = await fetch(`${DS_BASE}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${DS_KEY}` },
    body: JSON.stringify({
      model: DS_MODEL,
      temperature,
      max_tokens: 8000,
      response_format: { type: "json_object" },
      messages: [{ role: "system", content: system }, { role: "user", content: user }],
    }),
    signal: AbortSignal.timeout(180000),
  });
  const text = await r.text();
  if (r.status === 401) throw new HttpError(502, "AI 分析服務拒絕了 API key（HTTP 401），請聯絡管理員。");
  if (r.status === 402) throw new HttpError(502, "AI 分析服務餘額不足（HTTP 402），請聯絡管理員。");
  if (!r.ok) { console.error("DeepSeek HTTP", r.status, text.slice(0, 300)); } if (!r.ok) throw new HttpError(502, `AI 分析出錯（HTTP ${r.status}），請稍後再試。`);
  const content = JSON.parse(text).choices?.[0]?.message?.content || "";
  return parseJsonLoose(content);
}

function parseJsonLoose(s) {
  try { return JSON.parse(s); } catch {}
  const m = s.match(/\{[\s\S]*\}/);
  if (m) { try { return JSON.parse(m[0]); } catch {} }
  throw new HttpError(502, "AI 分析回傳格式有誤，請再試一次。");
}

const LANG = {
  "zh-CN": "Simplified Chinese (简体中文), in natural Xiaohongshu tone",
  "zh-HK": "Traditional Chinese (繁體中文), Hong Kong style where natural",
  en: "English",
};

// ---------- prompts ----------
function styleMessages(kol, lang) {
  const system = `You are a senior Xiaohongshu (小红书/RED) KOL strategist. You study a creator's recent posts and describe their content style precisely enough that a brand can brief them. Be concrete and evidence-based: point to specific titles, wording, emoji habits and engagement numbers. For video posts you get the spoken transcript (from the platform's auto-subtitles, with [m:ss] timestamps — expect occasional speech-recognition errors); use it as the main evidence for voice, hooks, structure, pacing and sign-offs, and quote short signature phrases. You cannot see the footage or photos themselves, so infer visual style carefully and say when you are inferring. Write all values in ${LANG[lang] || LANG["zh-CN"]}. Reply with a single JSON object only.`;
  const user = `Creator profile:
${JSON.stringify(kol.user, null, 1)}

Latest ${kol.posts.length} posts (newest first):
${kol.posts.map((p, i) => `#${i + 1} [${p.type}${p.type === "photo" ? `, ${p.imageCount} images` : ""}] ${p.date}
Title: ${p.title}
Caption: ${p.desc}
Engagement: ${p.likes} likes, ${p.collects} saves, ${p.comments} comments, ${p.shares} shares${p.durationSec ? `\nLength: ${p.durationSec}s` : ""}
Transcript: ${p.transcript ? "\n" + p.transcript : p.type === "video" ? "(no subtitles available — likely music-only or no speech)" : "(photo post)"}`).join("\n\n")}

Return JSON with exactly these keys:
{
 "one_liner": "who this creator is in one sentence",
 "persona": "the on-screen persona / character they play",
 "content_pillars": ["2-4 recurring topics"],
 "format_mix": "video vs photo-feed habits, typical length/image count",
 "tone_of_voice": "how they talk: register, pronouns, slang, emoji use, sentence rhythm",
 "title_formula": "the pattern behind their titles, with an example",
 "hook_style": "how they open posts / grab attention (quote real opening lines)",
 "video_structure": "typical flow of their videos from hook to sign-off, with typical length and pacing",
 "signature_phrases": ["3-6 recurring phrases, fillers or sign-offs quoted from transcripts"],
 "visual_style": "likely shooting style, setting, look (mark inferences)",
 "caption_style": "caption length, structure, hashtag habits",
 "audience": "who seems to follow and engage",
 "best_performer": "which recent post did best and why you think so",
 "brand_fit_tips": ["3 tips for briefing this creator so a sponsored post still feels native"],
 "avoid": ["2-3 things that would feel off-brand for this creator"],
 "confidence": "low | medium | high — with a short reason"
}`;
  return [system, user];
}

function draftMessages({ brief, kol, style, format, lang, feedback, previous }) {
  const fmt = format === "video" ? "a VIDEO note" : format === "photo" ? "a PHOTO-FEED (图文) note" : "whichever format (video or photo feed) best suits this creator and the brief";
  const system = `You are a senior Xiaohongshu (小红书/RED) content strategist and scriptwriter. You turn a brand's campaign brief into a sponsored post that sounds exactly like the specific KOL wrote it — their persona, tone, title formula, hooks and visual habits — while hitting every brief requirement. Native, not salesy. Follow Xiaohongshu norms (no exaggerated claims like 最/第一/100% unless the brief provides proof; mark sponsorship if the brief asks). Write all content in ${LANG[lang] || LANG["zh-CN"]}. Reply with a single JSON object only.`;
  const user = `CAMPAIGN BRIEF
Brand: ${brief.brand || "-"}
Campaign / product: ${brief.campaign || "-"}
Brief:
${brief.text || "-"}
Must include: ${brief.mustInclude || "-"}
Do not: ${brief.donts || "-"}

KOL: ${kol.user.nickname} (${kol.user.fans ?? "?"} followers)
KOL STYLE PROFILE:
${JSON.stringify(style, null, 1)}

KOL'S LATEST POSTS (for voice reference):
${kol.posts.map((p) => `- [${p.type}] ${p.title} — ${p.desc.slice(0, 200)}${p.transcript ? `\n  Spoken: ${p.transcript.replace(/\[\d+:\d+\] /g, "").replace(/\n/g, " ").slice(0, 700)}` : ""}`).join("\n")}

Write voiceover lines the way this KOL actually speaks (their sentence rhythm, fillers and sign-off from the transcripts), not in generic ad copy.

Create ${fmt} for this KOL.${previous ? `\n\nPREVIOUS DRAFT:\n${JSON.stringify(previous).slice(0, 6000)}` : ""}${feedback ? `\n\nREVISION REQUEST FROM THE BRAND TEAM — apply this:\n${feedback}` : ""}

Return JSON with exactly these keys:
{
 "format": "video" or "photo",
 "content_direction": "the angle/story for this KOL in 2-3 sentences",
 "why_it_fits": "why this angle suits this KOL's style and audience",
 "title_options": ["3 titles in the KOL's title formula, under 20 Chinese characters or ~40 English characters each"],
 "cover": "cover image / first frame idea including cover text",
 "video": null or {
   "duration": "e.g. 45-60s",
   "hook": "first 3 seconds",
   "scenes": [{"time": "0-3s", "shot": "shot type & framing", "action": "what happens on screen", "voiceover": "exact spoken lines", "on_screen_text": "subtitle/sticker text"}],
   "music_mood": "BGM mood"
 },
 "photo": null or {
   "image_count": number,
   "images": [{"no": 1, "shot": "what to photograph", "composition": "angle, framing, props, setting", "styling": "light, colour, outfit, mood", "text_overlay": "text on the image or empty"}]
 },
 "caption": "full post caption in the KOL's voice, with line breaks and emoji as they would use them",
 "hashtags": ["#tags (brand-required ones first)"],
 "shooting_guideline": ["practical do's for the shoot: location, light, props, wardrobe, product handling"],
 "brief_checklist": [{"requirement": "a brief requirement", "how_covered": "where/how the draft covers it"}],
 "risks": ["anything that may break platform rules or feel off-brand, and how to avoid it"]
}
Fill "video" when format is video (photo = null) and "photo" when format is photo (video = null). Video scripts need 5-10 scenes; photo feeds need 4-9 images.`;
  return [system, user];
}

// ---------- http ----------
function send(res, status, body, type = "application/json; charset=utf-8") {
  res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
  res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

async function readJson(req, max = 2e6) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > max) throw new HttpError(413, "Request too large");
    chunks.push(c);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch { throw new HttpError(400, "Bad JSON"); }
}

// Every real RapidAPI / AI call goes through these metered wrappers (see tokens.js).
const tokens = require("./tokens")({ dataDir: process.env.DATA_DIR || path.join(__dirname, "data"), HttpError });
onRapidResponse = tokens.recordRapid;
const rapid = tokens.wrap(rapidRaw, "rapid");
const deepseek = tokens.wrap(deepseekRaw, "ai");

const INDEX = path.join(__dirname, "public", "index.html");
const RADAR_HTML = path.join(__dirname, "public", "radar.html");
const KOS_HTML = path.join(__dirname, "public", "kos.html");
const auth = require("./auth")({ dataDir: process.env.DATA_DIR || path.join(__dirname, "data"), tokens });
// Daily topic snapshots are charged to whoever added the topic.
const autoRun = (t, fn) => tokens.runFor(t.owner, auth.isAdmin(t.owner), `話題追蹤 自動快照 ${t.name}`, 3, fn);
const radar = require("./radar")({ rapid, deepseek, HttpError, LANG, autoRun });
const kos = require("./kos")({ radar, deepseek, tokens, HttpError, dataDir: process.env.DATA_DIR || path.join(__dirname, "data") });
kos.startMonthly();
auth.setAdminExtra({
  html: () => {
    const q = tokens.quota(), k = kos.adminSummary();
    const bar = q.pct >= 95 ? "#c4122f" : q.pct >= 80 ? "#d97706" : "#16a34a";
    const run = k.run ? ({ running: "分析中…（約 5–10 分鐘）", done: `已完成（${new Date(k.run.at).toISOString().slice(0, 10)}，分析 ${k.run.analysed || 0} 個封面，新增 ${k.run.added || 0} 款封面字）${(k.run.problems || []).length ? "；部分類目：" + k.run.problems.join("；") : ""}`, error: "上次失敗：" + (k.run.error || "") })[k.run.state] : "本月未分析";
    return `<div class="card" style="margin-top:16px"><h2 style="margin:0 0 6px">小紅書數據額度（RapidAPI）</h2>
      <div style="height:12px;background:#eee;border-radius:99px;overflow:hidden"><div style="height:100%;width:${q.pct}%;background:${bar}"></div></div>
      <p style="margin:8px 0 0"><b>${q.used.toLocaleString()} / ${q.limit.toLocaleString()}</b> 次（${q.pct}%）· 本月尚餘 ${q.remaining.toLocaleString()} 次 ${q.fromRapid ? "· 數字來自 RapidAPI" : "· 本伺服器統計"}</p>
      ${q.pct >= 80 ? `<p class="err" style="margin-top:8px">⚠️ 本月已用 ${q.pct}%。用完後市場雷達、KOL 和 KOS 都會暫停取數據，直到下月重設或升級方案。</p>` : ""}
      <p class="muted">整個網站（市場雷達、KOL 內容工作室、KOS）共用這個額度；快取結果和 AI 修圖不計。</p></div>
      <div class="card" style="margin-top:16px"><h2 style="margin:0 0 6px">KOS 封面字模板</h2>
      <p>熱門封面字模板 ${k.styles} 款（本月新增 ${k.newThisMonth} 款；每月新增，不會刪除舊的）</p>
      <p class="muted">本月：${run}${k.aiReady ? "" : " · ⚠️ 未設定 OPENAI_API_KEY，AI 修圖和模板分析暫停"}</p>
      <form method="post" action="/admin/kos/analyze"><button class="btn"${k.aiReady && !k.running ? "" : " disabled"}>立即分析本月熱門封面</button></form></div>`;
  },
  post: (p) => {
    if (p === "/admin/kos/analyze") { const r = kos.analyzeMonth({ force: true }); return r.started ? "已開始分析本月熱門封面，約需數分鐘，完成後新模板會自動出現在 KOS 修圖。" : "分析已在進行中。"; }
    return null;
  },
});
const page = (file, user) => fs.readFileSync(file, "utf8").replace("</body>", auth.userBar(user, tokens.balance(user)) + "</body>");

function addTopicFor(b, user) {
  if (user && !tokens.isUnlimited(user)) {
    const mine = radar.listTopics().filter((t) => t.owner === user.email).length;
    if (mine >= tokens.TOPIC_LIMIT) throw new HttpError(402, `每位會員最多追蹤 ${tokens.TOPIC_LIMIT} 個話題。請先刪除一個，或聯絡管理員。`);
    const bal = tokens.balance(user).total;
    if (bal < 3) throw new HttpError(402, `Token 不足：追蹤話題每次快照需 3 tokens，你的餘額是 ${bal}。`);
  }
  return radar.addTopic({ ...b, owner: user ? user.email : "" });
}

// Routes: [method, path, handler(body, url, user), action name, estimated tokens(body)]
// The estimate is only checked against the balance up front; the charge is what was really used.
const n = (v, d) => Math.max(1, Math.min(Number(v) || d, 20));
const ROUTES = [
  ["GET", "/api/radar/inspiration", () => radar.inspiration(), "趨勢 全站熱點", () => 1],
  ["POST", "/api/radar/topic-post", (b) => radar.topicPost(b), "趨勢 打開熱點筆記", () => 1],
  ["POST", "/api/radar/hot", (b) => radar.hot(b), "趨勢 類目熱門", (b) => n(b.pages, 2)],
  ["POST", "/api/radar/longtail", (b) => radar.longtail(b), "長尾詞", (b) => (+b.depth >= 2 ? 15 : 1)],
  ["POST", "/api/radar/compete", (b) => radar.compete(b), "長尾詞 查競爭", (b) => n((b.keywords || []).length, 1)],
  ["POST", "/api/radar/classify", (b) => radar.classifyKeywords(b), "長尾詞 AI 分組", () => 2],
  ["POST", "/api/radar/voice", (b) => radar.noteVoice(b), "用戶聲音", (b) => n(b.pages, 3) + 1],
  ["POST", "/api/radar/sentiment", (b) => radar.sentiment(b), "用戶聲音 情緒分析", (b) => 2 + 2 * Math.ceil(Math.max(1, (b.notes || []).reduce((t, x) => t + ((x.comments || []).length), 0)) / 60)],
  ["GET", "/api/radar/topics", () => radar.listTopics(), "", () => 0],
  ["POST", "/api/radar/topics", (b, u, user) => addTopicFor(b, user), "", () => 0],
  ["POST", "/api/radar/topic/get", (b) => radar.getTopic(b.id), "", () => 0],
  ["POST", "/api/radar/topic/snapshot", (b) => radar.snapshot(b.id), "話題追蹤 快照", () => 3],
  ["POST", "/api/radar/topic/delete", (b) => radar.deleteTopic(b.id), "", () => 0],
  ["POST", "/api/kos/status", (b) => kos.status(b), "", () => 0],
  ["POST", "/api/kos/trend", (b) => kos.trend(b), "KOS 熱門", () => 2],
  ["POST", "/api/kos/cloud", (b) => kos.cloud(b), "KOS 關鍵詞雲", () => 3],
  ["POST", "/api/kos/longtail", (b) => kos.longtail(b), "KOS 長尾詞", () => 4],
  ["POST", "/api/kos/imitate", (b, u, user) => kos.imitate(b, user), "KOS 仿寫", (b) => (b.note ? 5 : 2)],
  ["GET", "/api/kos/templates", () => kos.templates(), "", () => 0],
  ["POST", "/api/kos/retouch", (b, u, user) => kos.retouch(b, user), (b) => (b.quality === "high" ? "KOS AI 修圖（高清）" : "KOS AI 修圖"), (b) => kos.PHOTO_COST[b.quality === "high" ? "high" : "standard"]],
  ["GET", "/api/kos/profile", (b, u, user) => ({ profile: kos.getProfile(user), drafts: kos.listDrafts(user) }), "", () => 0],
  ["POST", "/api/kos/profile", (b, u, user) => kos.saveProfile(b, user), "", () => 0],
  ["POST", "/api/kos/draft/delete", (b, u, user) => kos.deleteDraft(b, user), "", () => 0],
  ["POST", "/api/kol", (b) => getKol(b.input), "KOL 讀取帖子", () => 3],
  ["POST", "/api/style", (b) => {
    if (!b.kol || !b.kol.posts) throw new HttpError(400, "Missing KOL data");
    if (!b.kol.posts.length) throw new HttpError(422, "This KOL has no public posts to analyse");
    return deepseek(...styleMessages(b.kol, b.lang), 0.4);
  }, "KOL 風格分析", () => 2],
  ["POST", "/api/draft", (b) => {
    if (!b.brief || !b.kol || !b.style) throw new HttpError(400, "Missing brief, KOL or style");
    return deepseek(...draftMessages(b), 0.8);
  }, (b) => (b.feedback ? "KOL 改寫草稿" : "KOL 撰寫草稿"), () => 2],
];

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://x");
    // Sign-in gate (Google, password or open — see auth.js). /api/health stays open for the host's health check.
    const gate = await auth.handle(req, res, url);
    if (gate.handled) return;
    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
      return send(res, 200, page(INDEX, gate.user), "text/html; charset=utf-8");
    }
    if (req.method === "GET" && (url.pathname === "/kos" || url.pathname === "/kos.html")) {
      return send(res, 200, page(KOS_HTML, gate.user), "text/html; charset=utf-8");
    }
    if (req.method === "GET" && (url.pathname === "/radar" || url.pathname === "/radar.html")) {
      return send(res, 200, page(RADAR_HTML, gate.user), "text/html; charset=utf-8");
    }
    if (req.method === "GET" && url.pathname === "/granitic-logo.png") {
      res.writeHead(200, { "content-type": "image/png", "cache-control": "public, max-age=604800" });
      return res.end(fs.readFileSync(path.join(__dirname, "public", "granitic-logo.png")));
    }
    if (req.method === "GET" && url.pathname === "/api/img") {
      return await radar.proxyImage(url.searchParams.get("u") || "", res);
    }
    if (req.method === "GET" && url.pathname === "/api/me/tokens") {
      return send(res, 200, { balance: tokens.balance(gate.user), recent: gate.user ? tokens.recent(gate.user.email, 30) : [], costs: tokens.COST });
    }
    const route = ROUTES.find(([m, p]) => m === req.method && p === url.pathname);
    if (route) {
      const body = req.method === "POST" ? await readJson(req, url.pathname === "/api/kos/retouch" ? 9e6 : 2e6) : {};
      const [, , handler, action, estimate] = route;
      const name = typeof action === "function" ? action(body) : action;
      const { result, charged } = await tokens.run(gate.user, name || url.pathname, estimate(body), () => handler(body, url, gate.user));
      const b = tokens.balance(gate.user);
      if (b) { res.setHeader("x-tokens-charged", String(charged)); res.setHeader("x-tokens-balance", b.unlimited ? "unlimited" : String(b.total)); }
      return send(res, 200, result);
    }
    if (req.method === "GET" && url.pathname === "/api/health") {
      return send(res, 200, { rapidapi: !!RAPID_KEY, deepseek: !!DS_KEY, model: DS_MODEL, postsPerKol: POSTS_PER_KOL });
    }
    send(res, 404, { error: "Not found" });
  } catch (e) {
    const status = e.status || 500;
    if (status >= 500) console.error(e);
    send(res, status, { error: e.message || "Server error" });
  }
});

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`\n  XHS KOL Content Studio → http://localhost:${PORT}`);
    console.log(`  市場雷達              → http://localhost:${PORT}/radar\n`);
    radar.startAutoSnapshots();
    if (!RAPID_KEY || !DS_KEY) console.log("  ⚠  API keys missing — run `npm run setup` first.\n");
  });
}
module.exports = { server, resolveUserId, getKol, styleMessages, draftMessages, parseJsonLoose };
