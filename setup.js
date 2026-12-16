// Asks for your API keys (typing is hidden) and saves them to .env next to this file.
const fs = require("fs");
const path = require("path");
const readline = require("readline");

const file = path.join(__dirname, ".env");
const existing = {};
if (fs.existsSync(file)) {
  for (const l of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = l.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m) existing[m[1]] = m[2];
  }
}

const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
let muted = false;
rl._writeToOutput = (s) => { if (!muted) process.stdout.write(s); };
const lines = [];
let waiting = null;
rl.on("line", (l) => { if (waiting) { const w = waiting; waiting = null; w(l); } else lines.push(l); });
rl.on("close", () => { if (waiting) waiting(""); });

function ask(question) {
  process.stdout.write(question);
  muted = true;
  return new Promise((resolve) => {
    const done = (a) => { muted = false; process.stdout.write("\n"); resolve(String(a || "").trim()); };
    if (lines.length) done(lines.shift()); else waiting = done;
  });
}

(async () => {
  console.log("\nXHS KOL Content Studio — setup");
  console.log("Paste each key and press Enter (nothing will show while you paste). Press Enter alone to keep a saved key.\n");
  const keep = (k) => (existing[k] ? " (saved — Enter to keep)" : "");
  const rapid = await ask(`RapidAPI key${keep("RAPIDAPI_KEY")}: `);
  const ds = await ask(`DeepSeek API key${keep("DEEPSEEK_API_KEY")}: `);
  rl.close();
  const out = { ...existing };
  if (rapid) out.RAPIDAPI_KEY = rapid;
  if (ds) out.DEEPSEEK_API_KEY = ds;
  out.DEEPSEEK_MODEL = out.DEEPSEEK_MODEL || "deepseek-chat";
  out.POSTS_PER_KOL = out.POSTS_PER_KOL || "3";
  out.PORT = out.PORT || "3000";
  fs.writeFileSync(file, Object.entries(out).map(([k, v]) => `${k}=${v}`).join("\n") + "\n", { mode: 0o600 });
  console.log(`\nSaved to ${file}`);
  if (!out.RAPIDAPI_KEY || !out.DEEPSEEK_API_KEY) console.log("⚠  A key is still missing — run `npm run setup` again.");
  console.log("Start the app with:  npm start\n");
})();
