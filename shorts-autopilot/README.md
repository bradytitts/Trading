# Shorts Autopilot

A web app that runs an **animated YouTube Shorts channel**. You type ideas (or let it invent them), and it
writes the script, has a second AI make it sound human, cuts weak lines, voices it, generates **one Wan AI
clip per line**, adds captions that appear word by word as they are spoken, reviews the finished cut frame by
frame and re-cuts bad shots, makes a thumbnail, and schedules the video at your posting times. Twice a day it
reads your numbers and comments and adjusts. Once a day it studies the most-viewed animated Shorts.

It is built on **[PurffleShorts](https://github.com/Chamanrajragu/purffle-shorts)** (MIT license), the open-source
Shorts engine you pointed to. The engine handles script → Script Doctor → voice → word-synced captions → render →
upload and scheduling. This app adds Wan AI video, locked series styles, research, comments, analytics lessons,
thumbnails, the frame-by-frame edit review, the scheduler and the web app.

## What it does, mapped to your list

| You asked for | Where it happens |
|---|---|
| Make shorts from the type of idea you give | **Home → New video idea**, or the **Ideas** queue |
| Every video of an idea type looks the same | **Series** = a locked style: format, art style, characters (exact looks), world, tone, voice, captions, hook formula, seed. Every clip prompt starts with it |
| Wan AI makes the videos | `shortsbot/wan.py`: keyframe in the series style (text-to-image), then image-to-video, one clip per script line, fitted to the exact length of the spoken line |
| Script written, then a second AI makes it sound human | Writer → engine's **Script Doctor** (grades hook, curiosity, pacing, specificity, payoff, accuracy, rewrites) → **line editor** → **humanizer** (`shortsbot/writer.py`) |
| Remove weak lines | Line editor scores every line 1-10 and cuts the weak middle lines (hook and ending always stay) |
| A great hook based on research | Each series has a hook formula; research adds the hook formulas the top animated Shorts use right now; your own numbers add hook rules |
| Voice the clip, captions in sync with the voice | Engine: neural voice with word timestamps, captions highlight each word exactly as it is spoken |
| Go back over every frame and fix slow or wrong parts | `shortsbot/qa.py`: frozen/black frame detection, low-motion ("slow") scenes, dull first frame, then Claude looks at every line's frame next to the script and style bible. Bad shots are regenerated and the video is re-rendered |
| An attention-grabbing thumbnail | `shortsbot/thumbnail.py`: curiosity-gap caption + dramatic close-up in the series style, high contrast, inside YouTube's rules (see note below) |
| Post at the same times every day, several a day | **Settings → Post times**. Videos upload as private with a scheduled publish time |
| Research popular animated shorts, styles, demographics | **Research**: searches the most-viewed recent animated Shorts, ranks by views per day, extracts winning styles, hooks, audiences, title and thumbnail patterns, and new ideas per series |
| Generate your own ideas | When the queue is empty the AI invents ideas for your active series from research and lessons (**Ideas → Generate** to do it by hand) |
| Track views, check analytics twice a day, learn and do better | At the analytics times (default 09:00 and 21:00): views, likes, comments, % watched (YouTube Analytics API) → lessons (keep doing / stop doing / hook rules / ideas / best post times), fed into every new script |
| Look at comments | **Comments**: sorted (question, praise, idea, criticism, hate, spam), reply drafted for you, requests turned into ideas. Auto-reply is optional |
| A website where you type ideas | The app itself, password protected, works on your phone |

## What you need

| Service | Why | Cost |
|---|---|---|
| **Anthropic API key** (console.anthropic.com) | Writes and edits scripts, reviews frames, research analysis, comments | Pay per use |
| **Alibaba Cloud Model Studio** (Wan AI) | Generates the animated clips | Pay per second of video; check the price list in the console before turning autopilot on |
| **Google Cloud project** with YouTube Data API v3 (and YouTube Analytics API) | Upload, schedule, comments, stats, research | Free (daily quota) |
| **Railway** (or any Docker host) | Keeps it running 24/7 | About $5/month plus a volume |

I can't create these accounts or keys for you. Each needs your sign-up, and Wan and Claude need a payment method.

## Setup from an iPhone (no computer needed)

Do everything in Safari. Keep the Notes app open to paste keys into as you go.

1. **Railway (hosting).** railway.com → sign in with GitHub → **New Project → Deploy from GitHub repo** →
   pick this repo. In the service's **Settings**: Source **Branch** = `claude/funny-faraday-nipute` (until it is
   merged), **Root Directory** = `shorts-autopilot`. **Volumes → Add Volume** at `/data`.
   **Networking → Generate Domain** and copy the address (e.g. `https://xyz.up.railway.app`).
2. **Claude.** console.anthropic.com → add billing and a monthly limit → **API Keys → Create** → copy it.
3. **Wan.** Alibaba Cloud → Model Studio (Singapore) → activate → **API Key → Create** → copy it.
4. **Google / YouTube** (console.cloud.google.com, tap "Desktop site" in Safari's aA menu if pages are cramped):
   - New project → **APIs & Services → Library**: enable *YouTube Data API v3* and *YouTube Analytics API*.
   - **OAuth consent screen**: External, app name anything, your email, add yourself as a test user, then
     **Publish app** (so the sign-in doesn't expire after 7 days; you'll click through an "unverified app"
     warning once, that's normal for a private app).
   - **Credentials → Create credentials → OAuth client ID → Web application**. Under *Authorized redirect
     URIs* add `https://<your Railway address>/oauth/callback`. Copy the **Client ID** and **Client secret**.
   - **Credentials → Create credentials → API key** → copy it.
5. **Railway → Variables** (Raw Editor), paste, filling in your values:
   ```
   APP_PASSWORD=pick-a-strong-password
   APP_URL=https://<your Railway address>
   ANTHROPIC_API_KEY=...
   LLM_PROVIDER=anthropic
   WAN_API_KEY=...
   YOUTUBE_API_KEY=...
   GOOGLE_CLIENT_ID=...
   GOOGLE_CLIENT_SECRET=...
   CHANNEL_NAME=Your Channel
   TIMEZONE=America/New_York
   ```
   (Everything else in `.env.example` has sensible defaults.) Railway redeploys by itself.
6. Open your Railway address, log in as `admin` with your password. **Home → Setup → Connect YouTube**, sign in
   with the channel's Google account and allow everything.
7. Tip: in Safari tap **Share → Add to Home Screen**, so the app opens like a normal app.
8. **Series** → create one from a preset → **Home** → type an idea → **Make it now**. Watch it in **Videos**.
   To keep costs down, **Settings → Lines that get real video** = `2` (video for the hook, moving pictures after).
   When you're happy: **Settings** → Upload on, Autopilot on, your post times.

## Setup from a computer

### 1. Wan AI key
1. Create an Alibaba Cloud account and open **Model Studio** (international / Singapore region).
2. Activate it, then create an **API key** and copy it as `WAN_API_KEY`.
3. In the model list, check the current Wan model names (text-to-video, image-to-video, text-to-image) and
   compare them with `WAN_T2V_MODEL`, `WAN_I2V_MODEL`, `WAN_T2I_MODEL` in `.env.example`. Update them if your
   console shows newer ones, and set `WAN_DURATIONS` to the clip lengths that model accepts.

### 2. Claude key
Create an API key at console.anthropic.com → `ANTHROPIC_API_KEY`. Set a monthly spend limit there.

### 3. YouTube (do this on your own computer, once)
1. In Google Cloud console create a project, enable **YouTube Data API v3** and **YouTube Analytics API**.
2. **OAuth consent screen**: External, add yourself as a test user. Note: while the app is in "Testing"
   mode Google expires the sign-in after 7 days. Press **Publish app** so it lasts; for your own channel it can
   stay unverified (Google shows an "unverified app" warning you click through once).
3. **Credentials → Create OAuth client ID → Desktop app**, download the JSON, save it as `data/credentials.json`.
4. **Credentials → Create API key** → `YOUTUBE_API_KEY` (used for research).
5. Run:
   ```bash
   cd shorts-autopilot
   pip install .
   shortsbot auth
   ```
   A browser opens: sign in with the channel's Google account and allow access. It prints
   `YT_TOKEN_JSON_B64=...`. That is your login for the server. Keep it secret.
6. For custom thumbnails, verify the channel by phone at youtube.com/verify.

### 4. Put it online (Railway)
1. Railway → **New Project → Deploy from GitHub repo** → this repository. In the service **Settings**, set
   **Root Directory** to `shorts-autopilot` (it has its own Dockerfile).
2. **Settings → Volumes → Add Volume**, mount path `/data`.
3. **Variables**: paste everything from `.env.example` you filled in, including `APP_PASSWORD` and
   `YT_TOKEN_JSON_B64`.
4. **Settings → Networking → Generate Domain**. Open it, log in as `admin` with your password.

### 5. First run (keep uploading off at first)
1. **Series** → pick a preset (e.g. *Tiny Heroes*, *Midnight Files*, *What If?*) → **Create series**. Edit the
   characters and art style so they are yours.
2. **Home** → type an idea → pick the series → **Make it now**.
3. **Videos** → open it: watch the cut, read the script, the edit review and the log.
4. When you like what you see: **Settings** → turn on **Upload** and **Autopilot**, set your post times and
   time zone. It keeps one day of videos scheduled ahead.

## Running it locally

```bash
cd shorts-autopilot
python -m venv .venv && . .venv/bin/activate
pip install -e ".[dev]"
cp .env.example .env      # fill in keys
shortsbot serve           # http://localhost:8080
shortsbot make "Pip finds a door that only opens at midnight" --series 1 --no-upload
pytest                    # runs without network: fake Wan and fake AI, real ffmpeg renders
```

## Good to know

- **Thumbnails stay inside YouTube's rules on purpose.** They are built to be dramatic: shocked faces, mystery,
  danger, big contrast, short curiosity captions. They never use sexual content, gore or anything that isn't in
  the video. YouTube removes videos and can strike channels for that, and misleading thumbnails hurt retention,
  which is what the Shorts feed ranks on. In the Shorts feed YouTube plays the video, so the **first frame**
  (the hook) does the job a thumbnail does. The custom thumbnail shows on your channel page, in search and in
  subscriptions.
- **AI disclosure**: videos are uploaded with YouTube's "altered or synthetic content" flag on
  (`SYNTHETIC_MEDIA=true`), which YouTube requires for realistic AI visuals.
- **Mass-produced content**: YouTube's monetization policy demonetizes repetitive, low-effort content. The
  series system, the line editor and the edit review exist to keep quality high. Watch what it makes, especially in the first weeks.
- **Quotas**: research uses about 900 of the 10,000 daily YouTube API units. Uploads have their own bucket.
  `YT_DAILY_LIMIT` (default 6) caps uploads per day.
- **Wan model names** change between releases. If clips fail with a model error, update the `WAN_*_MODEL`
  variables to what your console lists. A video never fails because of one bad clip: it falls back to stock
  footage (with `PEXELS_API_KEY`) or an animated background, and the log says so.
- The engine is pinned to a reviewed commit in `pyproject.toml`. Update it deliberately.

## Layout

```
shortsbot/
  app.py          web app + API          scheduler.py  autopilot, twice-daily analytics, daily research
  producer.py     one idea -> one video   writer.py     writer, line editor, humanizer
  wan.py          Wan AI client           visuals.py    one Wan clip per line inside the engine
  qa.py           frame-by-frame review   thumbnail.py  thumbnails
  research.py     what's trending         learn.py      lessons from your numbers
  comments.py     comments                series.py     locked styles + presets
  youtube_extra.py search, comments, analytics API   db.py  app database
  web/index.html  the app
```
