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
const APP_PASSWORD = process.env.APP_PASSWORD || ""; // optional: protects the site when deployed online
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

async function rapid(endpoint, params, tries = 3) {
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

async function deepseek(system, user, temperature = 0.7) {
  if (!DS_KEY) throw new HttpError(500, "DEEPSEEK_API_KEY is not set. Run `npm run setup`.");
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
  if (r.status === 401) throw new HttpError(502, "DeepSeek rejected the API key (HTTP 401).");
  if (r.status === 402) throw new HttpError(502, "DeepSeek account has insufficient balance (HTTP 402).");
  if (!r.ok) throw new HttpError(502, `DeepSeek error (HTTP ${r.status}): ${text.slice(0, 300)}`);
  const content = JSON.parse(text).choices?.[0]?.message?.content || "";
  return parseJsonLoose(content);
}

function parseJsonLoose(s) {
  try { return JSON.parse(s); } catch {}
  const m = s.match(/\{[\s\S]*\}/);
  if (m) { try { return JSON.parse(m[0]); } catch {} }
  throw new HttpError(502, "DeepSeek returned text that isn't valid JSON. Try again.");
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

async function readJson(req) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > 2e6) throw new HttpError(413, "Request too large");
    chunks.push(c);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch { throw new HttpError(400, "Bad JSON"); }
}

function authorized(req) {
  if (!APP_PASSWORD) return true;
  const h = req.headers.authorization || "";
  if (!h.startsWith("Basic ")) return false;
  const pass = Buffer.from(h.slice(6), "base64").toString().split(":").slice(1).join(":");
  return pass === APP_PASSWORD;
}

const INDEX = path.join(__dirname, "public", "index.html");
const RADAR_HTML = path.join(__dirname, "public", "radar.html");
const radar = require("./radar")({ rapid, deepseek, HttpError, LANG });

// 市場雷達 routes: [method, path, handler(body, url)]
const RADAR_ROUTES = [
  ["GET", "/api/radar/inspiration", () => radar.inspiration()],
  ["POST", "/api/radar/hot", (b) => radar.hot(b)],
  ["POST", "/api/radar/longtail", (b) => radar.longtail(b)],
  ["POST", "/api/radar/compete", (b) => radar.compete(b)],
  ["POST", "/api/radar/classify", (b) => radar.classifyKeywords(b)],
  ["POST", "/api/radar/voice", (b) => radar.noteVoice(b)],
  ["POST", "/api/radar/sentiment", (b) => radar.sentiment(b)],
  ["GET", "/api/radar/topics", () => radar.listTopics()],
  ["POST", "/api/radar/topics", (b) => radar.addTopic(b)],
  ["POST", "/api/radar/topic/get", (b) => radar.getTopic(b.id)],
  ["POST", "/api/radar/topic/snapshot", (b) => radar.snapshot(b.id)],
  ["POST", "/api/radar/topic/delete", (b) => radar.deleteTopic(b.id)],
];

const server = http.createServer(async (req, res) => {
  try {
    // /api/health stays open for the host's health check; it reveals only whether keys are set.
    if (!authorized(req) && new URL(req.url, "http://x").pathname !== "/api/health") {
      res.writeHead(401, { "www-authenticate": 'Basic realm="XHS KOL Studio"' });
      return res.end("Password required");
    }
    const url = new URL(req.url, "http://x");
    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
      return send(res, 200, fs.readFileSync(INDEX), "text/html; charset=utf-8");
    }
    if (req.method === "GET" && (url.pathname === "/radar" || url.pathname === "/radar.html")) {
      return send(res, 200, fs.readFileSync(RADAR_HTML), "text/html; charset=utf-8");
    }
    if (req.method === "GET" && url.pathname === "/api/img") {
      return await radar.proxyImage(url.searchParams.get("u") || "", res);
    }
    const route = RADAR_ROUTES.find(([m, p]) => m === req.method && p === url.pathname);
    if (route) {
      const body = req.method === "POST" ? await readJson(req) : {};
      return send(res, 200, await route[2](body, url));
    }
    if (req.method === "GET" && url.pathname === "/api/health") {
      return send(res, 200, { rapidapi: !!RAPID_KEY, deepseek: !!DS_KEY, model: DS_MODEL, postsPerKol: POSTS_PER_KOL });
    }
    if (req.method === "POST" && url.pathname === "/api/kol") {
      const { input } = await readJson(req);
      return send(res, 200, await getKol(input));
    }
    if (req.method === "POST" && url.pathname === "/api/style") {
      const { kol, lang } = await readJson(req);
      if (!kol || !kol.posts) throw new HttpError(400, "Missing KOL data");
      if (!kol.posts.length) throw new HttpError(422, "This KOL has no public posts to analyse");
      return send(res, 200, await deepseek(...styleMessages(kol, lang), 0.4));
    }
    if (req.method === "POST" && url.pathname === "/api/draft") {
      const body = await readJson(req);
      if (!body.brief || !body.kol || !body.style) throw new HttpError(400, "Missing brief, KOL or style");
      return send(res, 200, await deepseek(...draftMessages(body), 0.8));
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
