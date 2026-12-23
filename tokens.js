// Token system: every paid call made while serving a request is counted and charged to the signed-in user.
//   1 token per Xiaohongshu data request (RapidAPI) actually sent — cached results are free
//   2 tokens per AI analysis call
// Nothing is charged when the request fails. Balances live in DATA_DIR/tokens.json.
//
// Each user has two buckets, spent in this order:
//   monthly — subscribers only: refilled to TOKEN_MONTHLY (default 100) at the start of every month (Hong Kong time), unused tokens don't roll over
//   bonus   — TOKEN_SIGNUP (default 150) once on first sign-in plus anything an admin adds; never expires
// Admins turn a member's subscription on or off on 管理使用者.
// Admins are unlimited unless TOKEN_ADMINS_UNLIMITED=0. Admins can also mark any user unlimited.
const fs = require("fs");
const path = require("path");
const { AsyncLocalStorage } = require("async_hooks");

module.exports = function makeTokens({ dataDir, HttpError }) {
  const SIGNUP = Number(process.env.TOKEN_SIGNUP ?? 30);
  const MONTHLY = Number(process.env.TOKEN_MONTHLY ?? 100);
  const ADMINS_UNLIMITED = process.env.TOKEN_ADMINS_UNLIMITED !== "0";
  const TOPIC_LIMIT = Number(process.env.TOKEN_TOPIC_LIMIT ?? 3);
  const COST = { rapid: 1, ai: 2 };
  const FILE = path.join(dataDir, "tokens.json");
  const meter = new AsyncLocalStorage();

  // ---------- storage ----------
  fs.mkdirSync(dataDir, { recursive: true });
  let db;
  try { db = JSON.parse(fs.readFileSync(FILE, "utf8")); } catch { db = {}; }
  db.users = db.users || {}; db.log = db.log || [];
  if (!db.v) { for (const a of Object.values(db.users)) { if (!a.subscribed) a.monthly = 0; } db.v = 2; } // monthly allowance is now for subscribers only
  const save = () => { fs.writeFileSync(FILE + ".tmp", JSON.stringify(db)); fs.renameSync(FILE + ".tmp", FILE); };
  const monthKey = () => new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 7); // Hong Kong month
  const norm = (e) => String(e || "").trim().toLowerCase();

  function account(email, { create = true } = {}) {
    email = norm(email);
    let a = db.users[email];
    if (!a) {
      if (!create) return null;
      a = db.users[email] = { bonus: SIGNUP, monthly: 0, month: monthKey(), subscribed: false, unlimited: false, created: new Date().toISOString(), used: {} };
      db.log.push({ at: a.created, email, action: "新會員贈送", cost: -SIGNUP });
      save();
    }
    if (a.month !== monthKey()) { a.month = monthKey(); a.monthly = a.subscribed ? MONTHLY : 0; save(); }
    return a;
  }
  const isUnlimited = (user) => !!user && ((ADMINS_UNLIMITED && user.admin) || !!account(user.email).unlimited);
  function balance(user) {
    if (!user) return null;
    if (isUnlimited(user)) return { unlimited: true };
    const a = account(user.email);
    return { unlimited: false, subscribed: !!a.subscribed, total: a.monthly + a.bonus, monthly: a.monthly, bonus: a.bonus, monthlyAllowance: MONTHLY };
  }

  function spend(email, cost, action, detail) {
    const a = account(email);
    const fromMonthly = Math.min(a.monthly, cost);
    a.monthly -= fromMonthly;
    a.bonus = Math.max(0, a.bonus - (cost - fromMonthly));
    a.used[a.month] = (a.used[a.month] || 0) + cost;
    db.log.push({ at: new Date().toISOString(), email: norm(email), action, cost, ...detail });
    if (db.log.length > 5000) db.log.splice(0, db.log.length - 5000);
    save();
  }

  // ---------- RapidAPI quota (whole app, every real request, charged or not) ----------
  const QUOTA_LIMIT = Number(process.env.RAPIDAPI_MONTHLY_LIMIT ?? 1800);
  db.quota = db.quota || {};
  let quotaDirty = 0;
  function recordRapid(headers) {
    const m = monthKey();
    const q = db.quota[m] = db.quota[m] || { count: 0 };
    q.count++;
    // RapidAPI reports the real remaining balance in the response headers when it can.
    const rem = headers && Number(headers.get("x-ratelimit-requests-remaining"));
    const lim = headers && Number(headers.get("x-ratelimit-requests-limit"));
    if (Number.isFinite(rem) && headers.get("x-ratelimit-requests-remaining") !== null) { q.remaining = rem; q.seenAt = new Date().toISOString(); }
    if (Number.isFinite(lim) && lim > 0) q.limit = lim;
    if (++quotaDirty >= 5) { quotaDirty = 0; save(); }
  }
  function quota() {
    const q = db.quota[monthKey()] || { count: 0 };
    const limit = q.limit || QUOTA_LIMIT;
    const used = q.remaining != null ? Math.max(q.count, limit - q.remaining) : q.count;
    return { month: monthKey(), used, limit, remaining: Math.max(0, limit - used), pct: limit ? Math.min(100, Math.round((used / limit) * 100)) : 0, fromRapid: q.remaining != null, countedHere: q.count };
  }

  // ---------- metering ----------
  // Wrap the two paid functions; each real call made inside run() is counted.
  const wrap = (fn, kind) => (...args) => { const m = meter.getStore(); if (m) m[kind]++; return fn(...args); };

  // Runs fn for a signed-in user: checks they can afford `estimate`, then charges what was really used on success.
  async function run(user, action, estimate, fn) {
    if (!user) return { result: await fn(), charged: 0 };
    const unlimited = isUnlimited(user);
    if (!unlimited) {
      const b = balance(user);
      if (b.total < estimate) throw new HttpError(402, `Token 不足：這個操作約需 ${estimate} tokens，你的餘額是 ${b.total}。請聯絡管理員增值。`);
    }
    const m = { rapid: 0, ai: 0, extra: 0 };
    const result = await meter.run(m, fn);
    const cost = m.rapid * COST.rapid + m.ai * COST.ai + m.extra;
    if (cost > 0) spend(user.email, unlimited ? 0 : cost, action, { rapid: m.rapid, ai: m.ai, ...(m.extra ? { extra: m.extra } : {}), ...(unlimited ? { value: cost } : {}) });
    return { result, charged: unlimited ? 0 : cost };
  }

  // A fixed-price call (an AI photo) adds its price to the current request.
  const addCost = (n) => { const m = meter.getStore(); if (m) m.extra += n; };

  // For background work (daily topic snapshots): charge the owner, skip when they can't afford it.
  async function runFor(email, admin, action, estimate, fn) {
    const user = email ? { email, admin } : null;
    if (user && !isUnlimited(user) && balance(user).total < estimate) throw new HttpError(402, `${email} 的 token 不足，已暫停自動快照`);
    return (await run(user, action, 0, fn)).result;
  }

  // ---------- admin ----------
  function grant(email, amount, by) {
    email = norm(email); amount = Math.round(Number(amount));
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error("電郵格式不正確");
    if (!amount || Math.abs(amount) > 100000) throw new Error("請輸入有效數量");
    const a = account(email);
    a.bonus = Math.max(0, a.bonus + amount);
    db.log.push({ at: new Date().toISOString(), email, action: amount > 0 ? `管理員增值（${by}）` : `管理員扣減（${by}）`, cost: -amount });
    save();
    return a;
  }
  function setUnlimited(email, on) { const a = account(email); a.unlimited = !!on; save(); return a; }
  // Subscribing gives this month's allowance straight away; cancelling removes what is left of it.
  function setSubscribed(email, on, by) {
    const a = account(email);
    if (!!a.subscribed === !!on) return a;
    a.subscribed = !!on; a.monthly = on ? MONTHLY : 0;
    db.log.push({ at: new Date().toISOString(), email: norm(email), action: on ? `開始訂閱（${by}）` : `取消訂閱（${by}）`, cost: on ? -MONTHLY : 0 });
    save(); return a;
  }
  function report(extraEmails = []) {
    const m = monthKey();
    for (const e of extraEmails) if (e && !e.startsWith("@")) account(e);
    return Object.entries(db.users).map(([email, a]) => ({ email, total: a.monthly + a.bonus, monthly: a.monthly, bonus: a.bonus, unlimited: a.unlimited, subscribed: !!a.subscribed, usedThisMonth: a.used[m] || 0 }))
      .sort((x, y) => y.usedThisMonth - x.usedThisMonth || x.email.localeCompare(y.email));
  }
  const recent = (email, n = 40) => db.log.filter((x) => !email || x.email === norm(email)).slice(-n).reverse();

  return { SIGNUP, MONTHLY, TOPIC_LIMIT, COST, wrap, addCost, recordRapid, quota, run, runFor, balance, isUnlimited, grant, setUnlimited, setSubscribed, report, recent, account };
};
