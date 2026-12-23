# XHS KOL Content Studio + 市場雷達

The app has two pages:
- **KOL 內容工作室** (`/`): brief + KOL list → KOL-style content drafts (below)
- **市場雷達** (`/radar`): four tools for brand marketers:
  1. **趨勢**: 全站靈感熱點 with covers, plus each category's hot posts (香水、護膚、珠寶、首飾、手錶、彩妝、唇妝、眼妝 or 全站), by 閱讀量 / 互動量 / 曝光 / 收藏 / 互動率, over 3/7/14/30 days, with optional keyword filter and CSV export
  2. **長尾詞**: enter one keyword → Xiaohongshu search suggestions, 1 or 2 layers deep; "查競爭" checks the hot posts for any word; DeepSeek groups words by intent; CSV / copy
  3. **用戶聲音**: paste note links → likes/saves/comments/shares per note and in total, plus the comments; DeepSeek labels each comment 正面/中性/負面 with a topic and writes a summary (likes, complaints, questions, purchase signals, recommendations); comments CSV
  4. **話題追蹤**: track a brand or seasonal topic (e.g. 圣诞礼物) by keyword; every "更新" saves a snapshot (hot posts with reads, newest posts, this week's most popular) and shows what's new and what grew since last time, with a trend chart. While the app is running it snapshots each topic every 24 hours (set `TOPIC_SNAPSHOT_HOURS=0` to turn off). Snapshots are saved in `data/topics.json`.

API cost (RapidAPI calls): 趨勢 1 per 10 posts + 1 for 熱點; 長尾詞 1 (1 layer) or ~16 (2 layers), +1 per 查競爭; 用戶聲音 1 + 1 per 10 comments per note; 話題追蹤 3 per snapshot. Repeated identical lookups within 30 minutes are served from memory (`CACHE_MINUTES`).
Note: Xiaohongshu's topic-list endpoint was failing ("COLLECT FAILED") when this was built, so topics are tracked by keyword instead.

---

## KOL 內容工作室

Enter a campaign brief and a list of Xiaohongshu KOLs. For each KOL the app:

1. Pulls their **latest 3 posts** (pinned posts skipped) and profile through the Xiaohongshu All API on RapidAPI
2. Has DeepSeek **study their style**: persona, tone, title formula, hooks, visual and caption habits, audience
3. Has DeepSeek write a **custom draft in that KOL's voice**: content direction, 3 title options, cover idea, a **video script** (scene by scene with shots, voiceover and on-screen text) or a **photo-feed shooting guideline** (image by image), caption, hashtags, shooting do's, a brief checklist and risk notes

You can rewrite any draft with a revision note, switch a KOL between video and photo feed, and copy or download everything as Markdown.

## Run it on your Mac

You need Node.js 18 or newer (`node -v`). There's nothing to install: the app has no dependencies.

```bash
cd xhs-kol-studio
npm run setup     # asks for your RapidAPI key and DeepSeek key (hidden), saves them to .env
npm start         # then open http://localhost:3000
```

- **RapidAPI key:** RapidAPI → Xiaohongshu All API → any endpoint → `X-RapidAPI-Key`
- **DeepSeek key:** https://platform.deepseek.com → API keys (the account needs balance)

## KOL list formats (one per line)

- Profile link: `https://www.xiaohongshu.com/user/profile/5f3a1363000000000101f715`
- User ID: `5f3a1363000000000101f715`
- Share link: `http://xhslink.com/...`
- A note link by the KOL: `https://www.xiaohongshu.com/explore/<noteId>`
- Nickname or 小红书号. This uses search and picks the exact match, otherwise the top result. The card warns you if the match wasn't exact.

## Settings (.env)

| Key | Default | |
|---|---|---|
| `RAPIDAPI_KEY` | | required |
| `DEEPSEEK_API_KEY` | | required |
| `DEEPSEEK_MODEL` | `deepseek-chat` | use `deepseek-reasoner` for slower, more careful output |
| `POSTS_PER_KOL` | `3` | how many recent posts to study |
| `PORT` | `3000` | |
| `APP_PASSWORD` | | if set, the site asks for this password (set it before putting the app online) |

## Cost per KOL

About 3 RapidAPI calls (profile, post list, plus 1 if you enter a name or share link) and 2 DeepSeek calls. "Rewrite draft" costs 1 DeepSeek call. "Re-run all" repeats everything.

## Limits to know

- **What they say in videos:** the app reads Xiaohongshu's own auto-generated subtitles for each video (no extra API cost) and shows them under "What they say" in the Latest posts tab. DeepSeek uses them for the KOL's hooks, catchphrases, video structure and voiceover style. Videos with no talking (music only) have no subtitles, and speech recognition sometimes gets a word wrong.
- **What videos and photos look like:** the app can't see footage or images. Visual style is inferred from text and marked as an inference in the Style tab.
- The Xiaohongshu API sometimes returns "COLLECT FAILED". The server retries automatically; if a KOL still fails, press **Re-run all** on that card.
- Results are saved in your browser (localStorage). Clearing browser data removes them, so download the .md for anything you want to keep.

## Sign-in

Three modes, picked automatically from the environment variables:

| Set | Sign-in |
|---|---|
| `GOOGLE_CLIENT_ID` + `GOOGLE_CLIENT_SECRET` | **Google login**, approved emails only |
| only `APP_PASSWORD` | one shared password (browser prompt) |
| neither | open (fine on your own computer) |

**Google login setup**
1. Google Cloud Console → **APIs & Services → OAuth consent screen**: user type *External*, app name, your support email; scopes `openid`, `email`, `profile` only. Then **Publish app** (these basic scopes need no Google review). While it stays in *Testing*, only the test users you list there can sign in.
2. **Credentials → Create credentials → OAuth client ID → Web application**. Authorised redirect URI: `https://YOUR-DOMAIN/auth/google/callback` (for local use also `http://localhost:3000/auth/google/callback`).
3. Set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `ADMIN_EMAILS` (your email, comma-separated for several) and `PUBLIC_URL` (e.g. `https://xhs-content-studio-production.up.railway.app`). Remove `APP_PASSWORD`.
4. Sign in as an admin and open **管理使用者** (`/admin`) to approve emails, or whole domains as `@company.com`. The list is saved in `DATA_DIR/access.json`; removing someone signs them out on their next click. `ALLOWED_EMAILS` can pre-approve emails from the environment.

Sessions last 14 days (`SESSION_DAYS`). The cookie-signing key is created automatically in `DATA_DIR/session.key` (or set `SESSION_SECRET`).

## Tokens

Each signed-in member has a token balance, shown in the bottom-right bar (click it for 我的 Tokens: balance, price list, recent use).

- **1 token** for every real Xiaohongshu data request, **2 tokens** for every AI analysis. Repeats served from the 30-minute cache are free, and nothing is charged when a request fails.
- Typical prices: 全站熱點 1 · open a hot topic's post 1 · 類目熱門 ≈2 · 長尾詞 1 (1 layer) / ≈15 (2 layers) · AI 分組 2 · 查競爭 1 · 用戶聲音 ≈4 per note · 情緒分析 ≈3 per note · 話題追蹤 3 per snapshot (daily automatic snapshots are charged to whoever added the topic) · KOL ≈7 per KOL · rewrite 2.
- New members get `TOKEN_SIGNUP` (30) once. Members an admin marks as **subscribed** also get `TOKEN_MONTHLY` (100) every month (Hong Kong time), straight away on subscribing and then on the 1st; it is used first and does not roll over. Sign-up and admin top-ups never expire.
- Members can track at most `TOKEN_TOPIC_LIMIT` (3) topics.
- Admins are unlimited (set `TOKEN_ADMINS_UNLIMITED=0` to change). On **管理使用者** admins see every balance and this month's use, add or remove tokens, mark someone unlimited, and read the usage log. Data is in `DATA_DIR/tokens.json`.

## KOS 銷售內容 (`/kos`)

A phone-first page for brand counter salespeople (key opinion sales): 熱門 → 仿寫 → 修圖, plus 長尾詞 and 我的.

- **熱門**: top posts per category for the last 7 days (2 tokens, shared for 6 hours) and a keyword cloud (3 tokens, shared for the day). Colleagues who open the same category later pay nothing.
- **仿寫**: pick a top post; the AI breaks down why it works and writes 3 titles, the post, hashtags, cover text and a shot list for the salesperson's own product, in their tone and with their call to action (5 tokens; 2 without a reference post). An advertising-law check fixes 最X → 超X and flags words like 第一 / 全网 / 根治. Every draft is saved in 我的.
- **修圖**: take or upload a photo; it is cropped to 3:4. Templates recolour it free in the browser; **AI 精修** uses OpenAI (`gpt-image-1.5`) to relight it in that style without changing the product (5 tokens standard, 15 high). Cover text in 4+ layouts, then download.
- **Templates**: 8 base looks, plus looks and cover-text layouts learned from the month's top covers in all 8 categories (OpenAI vision). The analysis runs once a month (or from 管理使用者) and only **adds** new styles; old ones stay.
- **長尾詞**: long-tail keywords per category grouped by intent (4 tokens, shared for the day); tap to add hashtags.

Needs `OPENAI_API_KEY` for AI 精修 and the monthly template analysis (optional: `OPENAI_IMAGE_MODEL`, `OPENAI_VISION_MODEL`). Without it everything else works and photos use the free presets.

**RapidAPI quota**: 管理使用者 shows this month's Xiaohongshu requests against the plan limit (`RAPIDAPI_MONTHLY_LIMIT`, default 1800 for Pro, or the number RapidAPI reports), with a warning at 80%. The whole site shares it.

## Putting it online (Railway)

1. On railway.com: **New Project → Deploy from GitHub repo** → pick this repository. Railway reads `railway.json` and runs `node server.js`.
2. **Variables**: add `RAPIDAPI_KEY`, `DEEPSEEK_API_KEY`, and either the Google login variables (see Sign-in) or **`APP_PASSWORD`**: without one of them anyone with the link can use up your API credits. Optional: `DEEPSEEK_MODEL`, `TOPIC_SNAPSHOT_HOURS`, `CACHE_MINUTES`.
3. **Volume** (keeps 話題追蹤 snapshots across redeploys): add a volume mounted at `/data` and set the variable `DATA_DIR=/data`.
4. **Settings → Networking → Generate Domain** for a public `*.up.railway.app` link.

`/api/health` is left open for Railway's health check; it only says whether keys are set. Every push to `main` redeploys automatically.

## Files

- `server.js`: the server. It keeps the keys, calls RapidAPI and DeepSeek, and holds the prompts (edit `styleMessages` and `draftMessages` to change what DeepSeek produces).
- `public/index.html`: the whole web interface.
- `auth.js`: Google sign-in, approved-email list and the /admin page.
- `setup.js`: saves your keys to `.env`.
