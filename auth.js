// Google sign-in with an approved-email list. Zero dependencies (Node 18+).
//
// Turn on by setting GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET. Then:
//  - ADMIN_EMAILS (comma-separated) can always sign in and can manage the approved list at /admin
//  - ALLOWED_EMAILS (optional, comma-separated) is a starting list; entries like "@company.com" allow a whole domain
//  - the list edited at /admin is saved in DATA_DIR/access.json (keep DATA_DIR on a volume)
// Without GOOGLE_CLIENT_ID the app falls back to APP_PASSWORD (or no protection when that is unset too).
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

module.exports = function makeAuth({ dataDir, tokens = null }) {
  const CLIENT_ID = process.env.GOOGLE_CLIENT_ID || "";
  const CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || "";
  const APP_PASSWORD = process.env.APP_PASSWORD || "";
  const PUBLIC_URL = (process.env.PUBLIC_URL || "").replace(/\/$/, "");
  const SESSION_DAYS = Number(process.env.SESSION_DAYS || 14);
  const mode = CLIENT_ID && CLIENT_SECRET ? "google" : APP_PASSWORD ? "password" : "open";
  const norm = (e) => String(e || "").trim().toLowerCase();
  const splitList = (s) => String(s || "").split(/[,\s]+/).map(norm).filter(Boolean);
  const ADMINS = splitList(process.env.ADMIN_EMAILS);
  const ENV_ALLOWED = splitList(process.env.ALLOWED_EMAILS);

  // ---------- secret for signing session cookies ----------
  fs.mkdirSync(dataDir, { recursive: true });
  const keyFile = path.join(dataDir, "session.key");
  let SECRET = process.env.SESSION_SECRET || "";
  if (!SECRET) {
    try { SECRET = fs.readFileSync(keyFile, "utf8").trim(); } catch {}
    if (!SECRET) { SECRET = crypto.randomBytes(32).toString("hex"); fs.writeFileSync(keyFile, SECRET, { mode: 0o600 }); }
  }
  const sign = (s) => crypto.createHmac("sha256", SECRET).update(s).digest("base64url");
  const pack = (obj) => { const b = Buffer.from(JSON.stringify(obj)).toString("base64url"); return `${b}.${sign(b)}`; };
  const unpack = (tok) => {
    const [b, sig] = String(tok || "").split(".");
    if (!b || !sig) return null;
    const good = sign(b);
    if (sig.length !== good.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))) return null;
    try { return JSON.parse(Buffer.from(b, "base64url").toString()); } catch { return null; }
  };

  // ---------- approved list (file + env) ----------
  const accessFile = path.join(dataDir, "access.json");
  const loadList = () => { try { return JSON.parse(fs.readFileSync(accessFile, "utf8")).emails || []; } catch { return []; } };
  const saveList = (emails) => { fs.writeFileSync(accessFile + ".tmp", JSON.stringify({ emails, updated: new Date().toISOString() }, null, 1)); fs.renameSync(accessFile + ".tmp", accessFile); };
  const isAdmin = (email) => ADMINS.includes(norm(email));
  function isAllowed(email) {
    email = norm(email);
    if (!email) return false;
    if (isAdmin(email)) return true;
    const domain = "@" + email.split("@")[1];
    const list = [...ENV_ALLOWED, ...loadList().map((x) => x.email)];
    return list.includes(email) || list.includes(domain);
  }

  // ---------- cookies ----------
  const cookies = (req) => Object.fromEntries(String(req.headers.cookie || "").split(/;\s*/).filter(Boolean).map((c) => { const i = c.indexOf("="); return [c.slice(0, i), decodeURIComponent(c.slice(i + 1))]; }));
  const secure = (req) => (req.headers["x-forwarded-proto"] || "").split(",")[0] === "https";
  const setCookie = (req, name, value, maxAge) => `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure(req) ? "; Secure" : ""}`;
  const origin = (req) => PUBLIC_URL || `${(req.headers["x-forwarded-proto"] || "http").split(",")[0]}://${req.headers["x-forwarded-host"] || req.headers.host}`;
  const redirect = (res, to, extraHeaders = {}) => { res.writeHead(302, { location: to, "cache-control": "no-store", ...extraHeaders }); res.end(); };

  function currentUser(req) {
    if (mode !== "google") return null;
    const s = unpack(cookies(req).xs_session);
    if (!s || !s.email || !s.exp || s.exp < Date.now()) return null;
    if (!isAllowed(s.email)) return null; // removed from the list → signed out on next request
    return { email: s.email, name: s.name || "", admin: isAdmin(s.email) };
  }

  // ---------- pages ----------
  const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const shell = (title, body) => `<!DOCTYPE html><html lang="zh-HK"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title>
<style>:root{color-scheme:light dark;--bg:light-dark(#fff,#121212);--ink:light-dark(#1d1a18,#f2eeea);--mute:light-dark(#6f6862,#a59d96);--line:light-dark(#e6e1dc,#2e2c2b);--panel:light-dark(#f7f5f3,#1c1b1b);--red:#ff2442}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.6 "PingFang HK","Noto Sans TC",system-ui,sans-serif}
.wrap{max-width:760px;margin:0 auto;padding:12vh 20px 40px}.logo{font-weight:900;font-size:22px;display:flex;gap:8px;align-items:center;margin-bottom:18px}.logo b{background:var(--red);color:#fff;border-radius:7px;padding:1px 8px;font-size:15px}
.card{background:var(--panel);border-radius:16px;padding:24px}.btn{display:inline-flex;gap:10px;align-items:center;border:1px solid var(--line);background:var(--bg);color:var(--ink);border-radius:999px;padding:10px 20px;min-height:44px;font:inherit;font-weight:700;text-decoration:none;cursor:pointer}
.btn.red{background:var(--red);color:#fff;border-color:var(--red)}.muted{color:var(--mute);font-size:14px}.err{background:light-dark(#ffe8eb,#3a1519);color:var(--red);border-radius:10px;padding:10px 14px;margin:12px 0}
input{font:inherit;font-size:16px;border:1px solid var(--line);border-radius:10px;padding:9px 12px;background:var(--bg);color:var(--ink);flex:1;min-width:0}
table{width:100%;border-collapse:collapse;margin-top:14px;font-size:15px}td,th{padding:8px 4px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}td:last-child,th:last-child{text-align:right}th{font-size:13px;color:var(--mute);font-weight:600}.num{text-align:right;font-variant-numeric:tabular-nums}.btn.sm{min-height:32px;padding:4px 12px;font-size:13px}
.row{display:flex;gap:8px;flex-wrap:wrap;margin-top:14px}</style></head><body><div class="wrap"><div class="logo"><b>XHS</b> 內容工作室</div>${body}</div></body></html>`;
  const G = `<svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true"><path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.3 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34.1 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z"/><path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34.1 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"/><path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.3 0-9.7-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z"/><path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z"/></svg>`;
  const ERRORS = { notallowed: "這個 Google 帳戶還未獲批准使用。請聯絡管理員加入你的電郵。", state: "登入逾時或連結無效，請再試一次。", google: "Google 登入失敗，請再試一次。", unverified: "這個 Google 帳戶的電郵未經驗證。" };
  const loginPage = (err, email) => shell("登入", `<div class="card"><h2 style="margin:0 0 6px">登入</h2><p class="muted">只限已獲批准的 Google 帳戶。</p>
    ${err ? `<div class="err">${esc(ERRORS[err] || "登入失敗")}${email ? `<br><span class="muted">${esc(email)}</span>` : ""}</div>` : ""}
    <a class="btn" href="/auth/google">${G}使用 Google 登入</a><p class="muted" style="margin:14px 0 0;font-size:12px"><a href="/privacy">私隱政策</a> · <a href="/terms">服務條款</a></p></div>`);

  function adminPage(user, msg) {
    const list = loadList();
    return shell("管理使用者", `<div class="card"><h2 style="margin:0 0 6px">批准登入的電郵</h2>
      <p class="muted">輸入完整電郵（例如 amy@gmail.com），或用 <b>@公司網域</b>（例如 @graniticgroup.com）批准整個網域。移除後該使用者下次操作即被登出。</p>
      ${msg ? `<div class="err" style="background:var(--panel);color:var(--ink);border:1px solid var(--line)">${esc(msg)}</div>` : ""}
      <form method="post" action="/admin/add" class="row"><input name="email" placeholder="name@example.com 或 @company.com" required><button class="btn red">加入</button></form>
      <table>${ADMINS.map((e) => `<tr><td>${esc(e)}</td><td class="muted">管理員（在 Railway 的 ADMIN_EMAILS 設定）</td></tr>`).join("")}
      ${ENV_ALLOWED.map((e) => `<tr><td>${esc(e)}</td><td class="muted">在 ALLOWED_EMAILS 設定</td></tr>`).join("")}
      ${list.map((x) => `<tr><td>${esc(x.email)}<div class="muted">由 ${esc(x.by)} 於 ${esc((x.at || "").slice(0, 10))} 加入</div></td><td><form method="post" action="/admin/remove"><input type="hidden" name="email" value="${esc(x.email)}"><button class="btn">移除</button></form></td></tr>`).join("")}</table>
      </div>${adminExtra ? adminExtra.html() : ""}${tokens ? tokenAdmin() : ""}<div class="card" style="margin-top:16px">
      <div class="row" style="margin-top:0"><a class="btn" href="/radar">← 返回市場雷達</a><a class="btn" href="/">KOL 內容工作室</a><a class="btn" href="/auth/logout">登出 ${esc(user.email)}</a></div></div>`);
  }

  let adminExtra = null;
  const setAdminExtra = (x) => { adminExtra = x; };

  function tokenAdmin() {
    const listed = [...ADMINS, ...ENV_ALLOWED, ...loadList().map((x) => x.email)];
    const rows = tokens.report(listed);
    const fmtT = (r, isAdm) => (r.unlimited || (isAdm && tokens.isUnlimited({ email: r.email, admin: true }))) ? "無限" : r.total;
    return `<div class="card" style="margin-top:16px"><h2 style="margin:0 0 6px">Tokens</h2>
      <p class="muted">新會員首次登入一次性送 ${tokens.SIGNUP}。訂閱會員每月 1 號（香港時間）另有 ${tokens.MONTHLY} 月費額度（開始訂閱時即時加入，不會累積），先用月費額度、再用贈送 / 增值額度。每次真正向小紅書取數據 = 1 token，每次 AI 分析 = 2 tokens；快取結果及失敗的操作不收費。每人最多追蹤 ${tokens.TOPIC_LIMIT} 個話題。</p>
      <form method="post" action="/admin/tokens/grant" class="row"><input name="email" placeholder="name@example.com" required style="flex:2"><input name="amount" type="number" placeholder="數量（負數 = 扣減）" required style="flex:1"><button class="btn red">增值</button></form>
      <table><tr><th>使用者</th><th class="num">餘額</th><th class="num">月費餘下</th><th class="num">贈送 / 增值</th><th class="num">本月已用</th><th>訂閱</th><th></th></tr>
      ${rows.map((r) => { const adm = isAdmin(r.email); return `<tr><td>${esc(r.email)}${adm ? ' <span class="muted">管理員</span>' : ""}</td><td class="num"><b>${fmtT(r, adm)}</b></td><td class="num">${r.monthly}</td><td class="num">${r.bonus}</td><td class="num">${r.usedThisMonth}</td>
        <td><form method="post" action="/admin/tokens/subscribe"><input type="hidden" name="email" value="${esc(r.email)}"><input type="hidden" name="on" value="${r.subscribed ? "" : "1"}"><button class="btn sm${r.subscribed ? " red" : ""}">${r.subscribed ? "訂閱中 ✓" : "設為訂閱"}</button></form></td>
        <td><form method="post" action="/admin/tokens/unlimited"><input type="hidden" name="email" value="${esc(r.email)}"><input type="hidden" name="on" value="${r.unlimited ? "" : "1"}"><button class="btn sm"${adm ? " disabled title=\"管理員預設無限\"" : ""}>${r.unlimited ? "取消無限" : "設為無限"}</button></form></td></tr>`; }).join("")}</table>
      <h3 style="margin:22px 0 4px;font-size:16px">最近使用紀錄</h3>
      <table>${tokens.recent(null, 40).map((x) => `<tr><td><span class="muted">${esc(fmtTime(x.at))}</span> ${esc(x.email)}<div>${esc(x.action)}</div></td><td class="num">${x.cost < 0 ? "+" + -x.cost : x.cost ? "−" + x.cost : `<span class="muted">${x.value ? "無限 · 值 " + x.value : 0}</span>`}</td></tr>`).join("") || '<tr><td class="muted">暫時未有紀錄</td><td></td></tr>'}</table></div>`;
  }
  const fmtTime = (iso) => new Date(Date.parse(iso) + 8 * 3600000).toISOString().slice(5, 16).replace("T", " ");

  function usagePage(user) {
    const b = tokens.balance(user);
    return shell("我的 Tokens", `<div class="card"><h2 style="margin:0 0 6px">我的 Tokens</h2>
      ${b.unlimited ? `<p><b style="font-size:28px">無限</b></p>` : `<p><b style="font-size:28px">${b.total}</b> <span class="muted">tokens</span></p>
      <p class="muted">${b.subscribed ? `訂閱會員 · 本月月費額度餘下 ${b.monthly} / ${b.monthlyAllowance}（每月 1 號重設，不會累積）· ` : `未訂閱 · 訂閱後每月另有 ${b.monthlyAllowance} tokens，請聯絡管理員 · `}贈送 / 增值額度 ${b.bonus}（不會過期）</p>`}
      <table><tr><th>功能</th><th class="num">約需 tokens</th></tr>
      ${[["趨勢：全站熱點", "1"], ["趨勢：打開熱點筆記（每個熱點，30 分鐘內重開免費）", "1"], ["趨勢：類目熱門（每 10 篇）", "1"], ["長尾詞：1 層 / 2 層", "1 / 約 15"], ["長尾詞：AI 分組", "2"], ["長尾詞：查競爭（每個詞）", "1"], ["用戶聲音：每篇筆記（3 頁評論）", "約 4"], ["用戶聲音：情緒分析（每篇）", "約 3"], ["話題追蹤：每次快照（包括每日自動）", "3"], ["KOL 內容工作室：每位 KOL", "約 7–8"], ["KOL 內容工作室：改寫草稿", "2"], ["KOS 熱門（每類目，6 小時內同事免費）", "2"], ["KOS 關鍵詞雲 / 長尾詞（每類目，當日同事免費）", "3 / 4"], ["KOS 仿寫一篇", "5"], ["KOS AI 修圖：標準 / 高清", "5 / 15"], ["KOS 快速調色", "免費"]].map(([a, c]) => `<tr><td>${a}</td><td class="num">${c}</td></tr>`).join("")}</table>
      <p class="muted">30 分鐘內重複的查詢會用快取，不收費；失敗的操作也不收費。</p>
      <h3 style="margin:22px 0 4px;font-size:16px">最近使用</h3>
      <table>${tokens.recent(user.email, 30).map((x) => `<tr><td><span class="muted">${esc(fmtTime(x.at))}</span> ${esc(x.action)}</td><td class="num">${x.cost < 0 ? "+" + -x.cost : x.cost ? "−" + x.cost : "0"}</td></tr>`).join("") || '<tr><td class="muted">暫時未有紀錄</td><td></td></tr>'}</table>
      <div class="row"><a class="btn" href="/radar">← 返回市場雷達</a><a class="btn" href="/">KOL 內容工作室</a></div></div>`);
  }

  function policyPage(terms) {
    const body = terms
      ? `<h1>服務條款 Terms of Use</h1>
<p>XHS 內容工作室是 Granitic Group 的內部工具，只供獲批准的使用者用於品牌市場推廣工作。</p>
<p>XHS Content Studio is an internal tool of Granitic Group, for approved users doing brand marketing work only. Access can be removed at any time. Data shown comes from third-party sources and AI analysis, is provided as-is, and should be checked before use.</p>`
      : `<h1>私隱政策 Privacy Policy</h1>
<p>使用 Google 登入時，本工具只會取得你的電郵地址、名稱及頭像，用作確認你是否獲准使用，並在頁面上顯示登入身份。</p>
<p>When you sign in with Google, this tool receives only your email address, name and profile picture. They are used solely to check that your email is on the approved list and to show who is signed in. Sign-in is kept in a cookie on your browser for up to ${SESSION_DAYS} days. Approved emails are stored on the app's server. We do not sell, share or use this data for advertising, and we do not access any other Google data.</p>
<p>Contact: ${esc(ADMINS[0] || "the administrator")}</p>`;
    return `<!doctype html><html lang="zh-Hant"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>XHS 內容工作室</title>
<style>body{font:15px/1.7 system-ui,-apple-system,"PingFang TC",sans-serif;max-width:680px;margin:40px auto;padding:0 20px;color:#222}h1{font-size:22px}</style>
<body>${body}<p><a href="/login">登入 Sign in</a> · <a href="/privacy">私隱政策</a> · <a href="/terms">服務條款</a></p></body></html>`;
  }

  async function readForm(req) {
    let s = ""; for await (const c of req) { s += c; if (s.length > 1e4) break; }
    return Object.fromEntries(new URLSearchParams(s));
  }

  // Returns true if it handled the request (auth pages), or the user / "open" when the request may continue.
  async function handle(req, res, url) {
    const p = url.pathname;
    if (p === "/api/health") return { pass: true };
    if (p === "/privacy" || p === "/terms") { res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); res.end(policyPage(p === "/terms")); return { handled: true }; }

    if (mode === "open") return { pass: true };
    if (mode === "password") {
      const h = req.headers.authorization || "";
      const pass = h.startsWith("Basic ") ? Buffer.from(h.slice(6), "base64").toString().split(":").slice(1).join(":") : "";
      if (pass && pass === APP_PASSWORD) return { pass: true };
      res.writeHead(401, { "www-authenticate": 'Basic realm="XHS KOL Studio"' }); res.end("Password required");
      return { handled: true };
    }

    // ---- Google mode ----
    if (p === "/login") { res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }); res.end(loginPage(url.searchParams.get("e"), url.searchParams.get("email"))); return { handled: true }; }
    if (p === "/auth/google") {
      const state = crypto.randomBytes(16).toString("hex");
      const q = new URLSearchParams({ client_id: CLIENT_ID, redirect_uri: origin(req) + "/auth/google/callback", response_type: "code", scope: "openid email profile", state, prompt: "select_account" });
      redirect(res, "https://accounts.google.com/o/oauth2/v2/auth?" + q, { "set-cookie": setCookie(req, "xs_state", state, 600) });
      return { handled: true };
    }
    if (p === "/auth/google/callback") {
      const clear = setCookie(req, "xs_state", "", 0);
      const state = url.searchParams.get("state"), code = url.searchParams.get("code");
      if (!state || !code || state !== cookies(req).xs_state) { redirect(res, "/login?e=state", { "set-cookie": clear }); return { handled: true }; }
      try {
        const tok = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ code, client_id: CLIENT_ID, client_secret: CLIENT_SECRET, redirect_uri: origin(req) + "/auth/google/callback", grant_type: "authorization_code" }), signal: AbortSignal.timeout(15000) }).then((r) => r.json());
        if (!tok.access_token) throw new Error(tok.error_description || tok.error || "no token");
        const info = await fetch("https://openidconnect.googleapis.com/v1/userinfo", { headers: { authorization: "Bearer " + tok.access_token }, signal: AbortSignal.timeout(15000) }).then((r) => r.json());
        const email = norm(info.email);
        if (!email || info.email_verified === false) { redirect(res, "/login?e=unverified", { "set-cookie": clear }); return { handled: true }; }
        if (!isAllowed(email)) { console.log(`  ✗ sign-in refused: ${email}`); redirect(res, "/login?e=notallowed&email=" + encodeURIComponent(email), { "set-cookie": clear }); return { handled: true }; }
        const session = pack({ email, name: info.name || "", exp: Date.now() + SESSION_DAYS * 86400000 });
        console.log(`  ✓ signed in: ${email}`);
        res.writeHead(302, { location: "/radar", "cache-control": "no-store", "set-cookie": [clear, setCookie(req, "xs_session", session, SESSION_DAYS * 86400)] });
        res.end();
      } catch (e) {
        console.error("Google sign-in failed:", e.message);
        redirect(res, "/login?e=google", { "set-cookie": clear });
      }
      return { handled: true };
    }
    if (p === "/auth/logout") { redirect(res, "/login", { "set-cookie": setCookie(req, "xs_session", "", 0) }); return { handled: true }; }

    const user = currentUser(req);
    if (!user) {
      if (p.startsWith("/api/")) { res.writeHead(401, { "content-type": "application/json" }); res.end(JSON.stringify({ error: "請重新登入（Session expired）" })); }
      else redirect(res, "/login");
      return { handled: true };
    }

    if (p === "/usage" && tokens) { res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }); res.end(usagePage(user)); return { handled: true }; }
    if (p === "/admin" || p.startsWith("/admin/")) {
      if (!user.admin) { res.writeHead(403, { "content-type": "text/plain; charset=utf-8" }); res.end("只有管理員可以進入"); return { handled: true }; }
      if (req.method === "POST" && adminExtra && p.startsWith("/admin/kos/")) {
        await readForm(req);
        let msg; try { msg = adminExtra.post(p); } catch (e) { msg = e.message; }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }); res.end(adminPage(user, msg || "未知操作"));
        return { handled: true };
      }
      if (req.method === "POST" && tokens && p.startsWith("/admin/tokens/")) {
        const f = await readForm(req);
        let msg;
        try {
          if (p === "/admin/tokens/grant") { const a = tokens.grant(f.email, f.amount, user.email); msg = `${norm(f.email)} 現有 ${a.monthly + a.bonus} tokens`; }
          else if (p === "/admin/tokens/subscribe") { tokens.setSubscribed(f.email, !!f.on, user.email); msg = f.on ? `${norm(f.email)} 已開始訂閱，本月加入 ${tokens.MONTHLY} tokens` : `${norm(f.email)} 已取消訂閱`; }
          else if (p === "/admin/tokens/unlimited") { tokens.setUnlimited(f.email, !!f.on); msg = `${norm(f.email)} ${f.on ? "已設為無限" : "已取消無限"}`; }
        } catch (e) { msg = e.message; }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }); res.end(adminPage(user, msg));
        return { handled: true };
      }
      if (req.method === "POST" && (p === "/admin/add" || p === "/admin/remove")) {
        const f = await readForm(req);
        const email = norm(f.email);
        let list = loadList(), msg = "";
        if (p === "/admin/add") {
          if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) && !/^@[^@\s]+\.[^@\s]+$/.test(email)) msg = "電郵格式不正確";
          else if (list.some((x) => x.email === email) || ENV_ALLOWED.includes(email) || ADMINS.includes(email)) msg = `${email} 已在名單中`;
          else { list.push({ email, by: user.email, at: new Date().toISOString() }); saveList(list); msg = `已加入 ${email}`; }
        } else { list = list.filter((x) => x.email !== email); saveList(list); msg = `已移除 ${email}`; }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }); res.end(adminPage(user, msg));
        return { handled: true };
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }); res.end(adminPage(user));
      return { handled: true };
    }
    return { pass: true, user };
  }

  // Small bar added to the app pages: who is signed in, admin link, sign out.
  function userBar(user, bal) {
    if (!user) return "";
    const shown = !bal ? "" : bal.unlimited ? "無限" : String(bal.total);
    return `<div id="userbar" style="position:fixed;right:12px;bottom:12px;z-index:50;display:flex;gap:10px;align-items:center;background:light-dark(#fff,#1c1b1b);border:1px solid light-dark(#e6e1dc,#2e2c2b);border-radius:999px;padding:6px 12px;font:13px system-ui,sans-serif;box-shadow:0 4px 14px rgba(0,0,0,.12)">
      ${bal ? `<a href="/usage" title="查看用量" style="color:inherit;text-decoration:none;font-weight:700">🪙 <span id="tokBal">${esc(shown)}</span> tokens</a>` : ""}
      <span style="opacity:.7">${esc(user.email)}</span>${user.admin ? `<a href="/admin" style="color:#ff2442;font-weight:700;text-decoration:none">管理使用者</a>` : ""}<a href="/auth/logout" style="color:inherit">登出</a></div>
      <script>(()=>{const f=window.fetch;window.fetch=async(...a)=>{const r=await f(...a);const b=r.headers.get("x-tokens-balance");if(b){const el=document.getElementById("tokBal");if(el)el.textContent=b==="unlimited"?"無限":b;}return r;};})();</script>`;
  }

  return { mode, handle, userBar, isAdmin, setAdminExtra };
};
