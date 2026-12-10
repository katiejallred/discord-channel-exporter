# Discord Channel Exporter

A Manifest V3 browser extension (Chrome and Firefox) for **personally archiving Discord conversations you're part of** — your own servers, communities you help run, forums, threads, DMs and group DMs — into JSON, CSV, Markdown, plain text, a self-contained Discord-styled HTML transcript, a print/PDF view, an offline ZIP archive with every attachment, or a whole-server batch ZIP.

Built for things like keeping a record of a community you moderate, saving a beta-test feedback channel before it's archived, preserving a group chat, or turning a discussion into notes. No server, no account sign-up, and no build step on Chrome: it runs inside the Discord tab you already have open and files land in your normal Downloads folder.

> Please read [Before you use this](#before-you-use-this) — it explains how the extension talks to Discord and why it's meant for your own communities and data.

---

## Table of contents

- [Before you use this](#before-you-use-this)
- [Features](#features)
- [Install](#install)
- [Quick start](#quick-start)
- [Using it](#using-it)
  - [Single channel](#single-channel)
  - [Date range](#date-range)
  - [Export formats](#export-formats)
  - [Advanced filters](#advanced-filters)
  - [Channel types (DMs, forums, voice chats, threads)](#channel-types)
  - [Batch Exporter (whole server)](#batch-exporter-whole-server)
  - [Pause / Cancel / progress](#pause--cancel--progress)
- [Intended use (and what to avoid)](#intended-use-and-what-to-avoid)
- [Good to know](#good-to-know)
- [Privacy: what leaves your machine](#privacy-what-leaves-your-machine)
- [Troubleshooting](#troubleshooting)
- [Reference](#reference)
  - [Output schemas](#output-schemas)
  - [HTML transcript details](#html-transcript-details)
  - [ZIP archive layout](#zip-archive-layout)
  - [How the exporter works](#how-the-exporter-works)
- [Project structure](#project-structure)
- [Development & tests](#development--tests)
- [Contributing](#contributing)
- [License](#license)

---

## Before you use this

A few honest notes so you can make an informed choice:

1. **How it works.** The extension reads messages through Discord's web API using the session you're already logged in with — the same calls the Discord web app makes when you scroll a channel. Discord's Terms of Service ask that user accounts not be automated, and this falls into that grey area even though it's read-only. In practice the extension is deliberately gentle (one request at a time, 200–500 ms pauses, full respect for `429 Retry-After`), but you should know that Discord could in principle treat heavy use as automation. If that concern matters to you, use a throwaway account, keep jobs modest, or use Discord's official **Request all of my Data** export (User Settings → Privacy & Safety) for your own messages.
2. **It's for your own communities and data.** Being able to *read* a channel isn't the same as being free to *redistribute* it. Servers, DMs and forums contain other people's words and personal details — treat exports the way you'd treat a private chat log, follow your server's rules, and keep in mind whatever privacy law applies where you live.
3. **Provided as-is.** This is a personal tool shared in case it's useful to others; there's no warranty and no guarantee it keeps working if Discord changes its client or API.

If you run a server and want an officially supported, always-on archive, a **bot** with the `Read Message History` permission (via Discord's bot API) is the right long-term tool; this extension is the quick, no-setup option for a person archiving what they can already see.

---

## Features

- **Auto-detects context** from the tab URL: server channel, voice-channel text chat, DM / group DM, thread, forum post. Shows the resolved channel type in the popup.
- **Date ranges:** Last 30 / 90 / 365 days, This quarter, All time, or custom start/end dates.
- **Seven export formats:** JSON · CSV · Clean Markdown (YAML front-matter, LLM/docs-friendly) · Plain text · HTML transcript · PDF (print view) · ZIP archive.
- **HTML transcript** that looks like Discord: message grouping, avatars, markdown, mentions, custom/animated emoji, jumbomoji, stickers, embeds, replies, reactions, attachments, voice-message player, plus an **in-file search bar, filter pills, lightbox and dark/light toggle** — all inline, zero external dependencies, opens offline.
- **Offline ZIP archive:** `index.html` + `messages.json` + `messages.csv` + every avatar, emoji, sticker and attachment downloaded locally.
- **Forum channels:** enumerates every post (active + archived) and groups the export by post title.
- **Batch Exporter:** pick channels from a category tree and export a whole server sequentially into one ZIP with a per-channel manifest.
- **Advanced filters:** authors / user IDs, roles, bots vs humans, pinned only (uses the dedicated pins endpoint), keyword or regex (with live validation, invert, case-sensitivity), media-only with sub-types — with a live `Scanned / Matched` counter.
- **Gentle by design:** randomized throttle, `429` back-off, pre-emptive sleeping when the rate-limit bucket is empty, strictly sequential batch processing, and **Pause / Cancel-and-save** at any time.
- **Resilient UI:** the job runs in the Discord tab, so you can close the popup and come back; progress, speed, request count and 429 hits are live.

---

## Install

### Chrome / Chromium / Edge / Brave

There is nothing to build. Any Chromium browser with MV3 support:

1. Download the latest zip from [Releases](https://github.com/katiejallred/discord-channel-exporter/releases/latest) and unzip it, or clone this repository.
2. Open `chrome://extensions` (Edge: `edge://extensions`).
3. Turn on **Developer mode** (top-right toggle).
4. Click **Load unpacked** and select the repository folder (the one containing `manifest.json`).
5. Open — or **reload** — a Discord tab at `https://discord.com/channels/...`. Content scripts only attach on page load, so an already-open tab needs a refresh after installing or updating the extension.
6. Pin the extension (puzzle-piece icon → pin) so it's one click away.

To update: pull the new code, click the ↻ **reload** icon on the extension's card, then refresh the Discord tab.

### Firefox

Requires Firefox 142 or newer.

1. Download `discord-channel-exporter-<version>-firefox.xpi` from [Releases](../../releases/latest).
2. Install it. The file isn't signed by Mozilla, which decides how:
   - **Firefox Developer Edition, Nightly, ESR or a Firefox fork:** open `about:config` and set `xpinstall.signatures.required` to `false` (one time only). Then open `about:addons`, click ⚙ → **Install Add-on From File…** and pick the `.xpi`.
   - **Regular Firefox:** only temporary installs are allowed. Open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on…** and pick the `.xpi`. It is removed when Firefox restarts.
3. Refresh any open Discord tab.

To update, install the newer `.xpi` the same way. Your settings carry over.

**Build from source (optional):** `python3 tools/build-firefox.py` writes the `.xpi` to `dist/`. It needs only Python 3.

---

## Quick start

1. In Discord Web, open the channel / DM / forum you want.
2. Click the extension icon. The popup shows the detected server and channel.
3. Pick a date range (e.g. **Last 30 days**) and a format (e.g. **HTML Transcript**).
4. Press **Start Scraping**. Watch the counters; close the popup if you like.
5. When it finishes the file downloads automatically: `discord_<channel>_<start>_to_<end>.<ext>`.

---

## Using it

### Single channel

| Control | What it does |
|---|---|
| **Server / Channel / Type** | Auto-detected from the URL. Types: text, announcement, voice/stage text chat, DM, group DM, thread, forum post, forum. |
| **Scrape all forum posts / threads** | Shown on forum channels and posts inside them. On: enumerate and scrape every post. Off: only the post you have open. |
| **Date range** | Presets or custom `YYYY-MM-DD` (interpreted in your local timezone: start of start-day → end of end-day). |
| **Format** | See [Export formats](#export-formats). |
| **Images** (HTML / PDF) | *Link external URLs* — small file, images load from Discord's CDN (those links **expire**). *Embed (Base64)* — larger file, works offline forever. |
| **Theme** (HTML / PDF / ZIP) | Discord Dark (default) or Light. The HTML file also has its own in-page toggle. |
| **Print** (PDF) | Open the print dialog automatically when the print view loads. |
| **Start Scraping** | Begin. Runs newest → oldest until the start date or the beginning of the channel. |
| **Pause / Resume** | Pauses between API pages. |
| **Cancel / Save** | Stop now and export whatever has been collected so far. |

### Date range

Scraping walks **backwards** from the end date. "All time" on a busy channel can mean hundreds of thousands of messages and hours of polite requests — start with a narrower range, and use **Cancel / Save** to checkpoint: you always get a file with what's been collected.

### Export formats

| Format | File | Best for |
|---|---|---|
| **JSON** | `.json` | Programmatic use. Stable schema (see [Output schemas](#output-schemas)), wrapped with channel metadata and active filters. |
| **CSV** | `.csv` | Spreadsheets. UTF-8 with BOM so Excel shows emoji correctly; multi-line content is properly quoted. |
| **Clean Markdown** | `.md` | Feeding an LLM, wikis, docs. YAML front-matter, `##` day headers, `### Author *(time)*`, replies as blockquotes, embeds as tables, attachments as links/images. |
| **Plain Text** | `.txt` | Minimal, grep-able: `[YYYY-MM-DD HH:mm:ss] Author: text` with attachments on indented lines. All markup stripped. |
| **HTML Transcript** | `.html` | Reading and sharing. Self-contained, searchable, Discord look-alike. Timestamps link back to the message in Discord. |
| **PDF (Print View)** | new tab | Opens a print-optimised view (white background, no mid-message page breaks) and the print dialog — choose *Save as PDF*. |
| **ZIP Archive** | `.zip` | Long-term archiving. Transcript + data + all media files, no dependency on Discord's CDN. |

### Advanced filters

Open the **Advanced Filters** drawer. Groups are ANDed; inside the media group the sub-types are ORed. Only matching messages are exported; the progress card shows `Scanned: 1,420 | Matched Filters: 185`.

| Group | Controls | Notes |
|---|---|---|
| Author & entity | `Usernames / User IDs` (comma-separated; `alice`, display names, `user#1234`, `<@id>`, raw IDs) · `Role names / IDs` (datalist auto-filled from the server via **load**) · `Include bots` / `Bots only` / `Humans only` | Role membership isn't in message payloads, so each distinct author is looked up once via `/guilds/{id}/members/{uid}`. Role filters don't apply in DMs. |
| Pinned only | toggle | Uses `GET /channels/{id}/pins` — one request instead of paging history. |
| Keyword & content | pattern · `Case sensitive` · `Regular expression` · `Invert match` | Invalid regex highlights the field, shows the parser error and disables Start. Plain keywords are escaped. |
| Media / links only | toggle + `Images & GIFs` · `Videos` · `Audio & voice` · `Documents / other` · `External URLs / embeds` | Classified by attachment type, voice-message flag, embed type, stickers, Tenor/Giphy links, `http(s)://` in text. |

### Channel types

- **DMs & group DMs** (`/channels/@me/…`) — no server; names and recipients come from `GET /channels/{id}`. Role-based features are unavailable.
- **Voice / stage text chats** — scraped like any text channel, from the voice channel's own ID.
- **Threads** — open `/channels/<g>/<c>/<thread>` and it scrapes that thread.
- **Forums / media channels** — have no messages of their own. With the toggle on, the engine lists active threads (`/channels/{id}/threads/active`, falling back to the guild-wide endpoint) and archived ones (`/channels/{id}/threads/archived/public`, paginated), skips posts outside your date range, and scrapes the rest one by one (`post 3/17` in the progress line). Exports group messages under the post title (🧵 headers in HTML, `## 🧵 Post` sections in Markdown, `=== Thread: … ===` in text, `thread_id` / `thread_name` columns in CSV, `thread` in JSON).

### Batch Exporter (whole server)

Switch to the **Batch Exporter** tab while on any channel of the server:

1. **Load channels** fetches the server's channel list and renders a collapsible **category tree** with checkboxes (text, announcement, forum and voice-text channels; threads are included via their forum). Use **Select all text channels** / **Deselect all** or tick categories.
2. Date range, format, theme/embed options and Advanced Filters apply to every channel. ZIP / PDF fall back to HTML inside the archive.
3. **Start Batch** processes the channels **strictly one after another** (and forum posts one after another inside that) so you never hit Discord with concurrent requests. Progress: `Scraping Channel 3 of 12 (#announcements)… [45%]`.
4. You get one `server_export_<guild>_<range>.zip` — see [ZIP archive layout](#zip-archive-layout). Channels that fail (e.g. 403 — no permission) are recorded in `manifest.json` and the queue continues. **Cancel / Save** stops after the current channel and still downloads the archive.

A 50-channel server over "All time" is a lot of requests and a long wait. Start with a short range or a handful of channels and widen from there.

### Pause / Cancel / progress

- The job lives in the Discord tab, not the popup: close and reopen the popup freely, but **keep the Discord tab open** and don't navigate away until the download appears.
- Progress card: messages collected, oldest date reached, msg/s, request count, last-batch latency, `429` hits, a progress bar, and a phase line (`Scraping messages… → Embedding media… 12/48 → Rendering HTML… → Compressing ZIP… 63%`).
- **Cancel / Save** always produces a file with what you have.

---

## Intended use (and what to avoid)

**Good fits:** archiving a server or channel you own or help moderate; saving a feedback/support channel for analysis or hand-off; keeping a copy of a group chat or DM you're part of; turning a forum or discussion into searchable notes; producing a readable transcript for people who were in the conversation.

**Please avoid:**

- Bulk-collecting from large public servers you have no role in. That's outside what this is built for, and it's the kind of traffic that looks like automation to Discord.
- Running several tabs or copies at once, or lowering the throttle. Rate limits are per account; sequential and unhurried is the whole point.
- Sharing or publishing exports that contain other people's messages, DMs or private channels without asking them. Private conversations stay private.
- Using exports to track, profile or expose people. This is an archiving tool, not a surveillance one.
- Pasting your token anywhere or changing the token bridge to send it elsewhere — the extension never stores or transmits it, and that should stay true.
- Committing exported files to a public repository; they contain user IDs, display names and possibly personal details. The included `.gitignore` keeps them out of version control by default.

---

## Good to know

- **Account** — the extension uses whichever account is logged in to the Discord tab. If you'd rather not use your main account, log in with a secondary one in that tab.
- **Speed** — the exporter backs off automatically, so large jobs simply take time: ~100 messages per request with 200–500 ms between requests ≈ 8–12k messages/min at best, less when Discord asks it to slow down. That's expected.
- **Memory** — messages are held in the tab until export. Hundreds of thousands of messages with Base64-embedded images can exhaust tab memory; prefer **ZIP Archive** (media kept as disk-backed blobs) or link mode for big channels, and checkpoint with **Cancel / Save**.
- **Expiring CDN links** — attachment URLs from Discord carry an expiring signature (`?ex=…&is=…&hm=…`). A linked HTML/JSON/CSV export will show broken images weeks later. For a permanent archive use **Embed (Base64)** or **ZIP Archive**, which fetch the bytes now.
- **Per-asset cap** — files over 512 MB are skipped (left as links) when building ZIPs.
- **Lottie stickers** — Discord's animated JSON stickers have no raster on the CDN; they render as a labelled placeholder.
- **Role filters & member lookups** — resolving roles costs one extra request per distinct author; users who left the server have no roles and are excluded by role filters.
- **Private threads / channels you can't see** — the API returns what your account can read, nothing more. Forum enumeration only lists *public* archived threads.
- **Discord changes its API** — this targets `api/v9` and Discord's current web client. If Discord changes the token storage or endpoints, the extension will stop working until it's updated.
- **Browsers**: Chrome / Chromium and Firefox 142+. The Firefox package isn't signed by Mozilla, see [Install](#install).

---

## Privacy: what leaves your machine

- The extension makes requests **only to `discord.com` / `cdn.discordapp.com` / `media.discordapp.net`**, with the same session Chrome already has for your Discord tab.
- Your session token is read from the page (Discord hides `localStorage`; the MAIN-world bridge recovers it via a same-origin iframe) and used **only** as the `Authorization` header on those requests. It is **never** persisted to storage, logged, or sent anywhere else. Search the code: `token-bridge.js` and `content.js` are the only places it appears.
- `chrome.storage.local` holds only your UI preferences (date preset, format, theme, filter settings). No message content is stored by the extension — exports go straight to a downloaded file.
- There is no analytics, telemetry, update-check or remote code. JSZip is bundled locally (`lib/jszip.min.js`) because MV3 forbids remote scripts.
- Exported files are yours to look after. They may contain other people's personal details — see [Intended use](#intended-use-and-what-to-avoid).

Permissions requested and why: `scripting` (re-inject the content scripts into an already-open Discord tab after the extension reloads), `storage` (preferences), `downloads` (save files with proper names), host permissions for `discord.com`, `ptb.discord.com` and `canary.discord.com` only (content scripts + tab URL), `web_accessible_resources` for `lib/jszip.min.js` (so the ZIP worker can load it). No `tabs`, `activeTab`, `<all_urls>` or remote code.

---

## Troubleshooting

| Symptom | Fix |
|---|---|
| "Content script not ready — reload the Discord tab" | Refresh the Discord tab. Required after installing or reloading the extension. |
| "Could not read Discord session token" | Make sure you're logged in on that tab, then refresh it. Some privacy extensions that block iframes/localStorage can interfere. |
| Popup shows `—` for server/channel | The active tab isn't on a `discord.com/channels/…` URL. Click into a channel. |
| "This extension is not allowed to access discord.com" | Site access is off. Click **Allow access to discord.com** in the popup. |
| `HTTP 403` / nothing found | Your account can't read that channel/thread. Batch mode records these in `manifest.json` and moves on. |
| Lots of `429 hits` / slow | Normal under load; the exporter is backing off. Avoid opening more tabs; if it persists, pause for a while and resume. |
| Forum channel exports 0 messages | Enable **Scrape all forum posts / threads**, or open an individual post. |
| Images broken in an old HTML/JSON export | CDN links expired. Re-export with **Embed (Base64)** or **ZIP Archive**. |
| ZIP build is slow / tab feels sluggish | Discord's page CSP blocked the compression worker, so it's running (yielding) on the main thread. It will finish; keep the tab open. |
| Print view says it can't load the transcript | Keep the Discord tab open while the print tab loads; re-run the export. |
| Batch tab says it needs a server | Batch export works from a server channel, not a DM. |

When reporting an issue, include your browser and its version, which format/mode, the phase line text, and anything from the tab's DevTools console (`F12` → Console) — **with your token and IDs redacted**.

---

## Reference

### Output schemas

**Message (JSON):**

```json
{
  "id": "1234567890123456789",
  "timestamp": "2026-08-01T12:34:56.789000+00:00",
  "link": "https://discord.com/channels/{guild}/{channel}/{message}",
  "author": { "id": "…", "username": "…", "global_name": "…", "bot": false },
  "content": "message text",
  "attachments": [{ "url": "https://cdn.discordapp.com/…", "filename": "image.png" }],
  "reactions": [{ "emoji": "👍", "count": 3 }],
  "reply_to": "1234567890123456000",
  "thread": { "id": "…", "name": "Post title" }
}
```

`global_name` falls back to `username` when the user has no display name. `link` is the message's jump URL (opens it in Discord; `@me` as the guild part for DMs, the thread id as the channel part for thread messages). `thread` is only present for forum/thread messages. Messages are oldest → newest. The JSON file wraps them: `{ channel_id, guild_id, channel_name, range, exported_at, filters, message_count, messages[] }`.

**CSV columns:** `id, timestamp, link, author_id, author_username, author_global_name, author_bot, content, attachments, reactions, reply_to` (+ `thread_id, thread_name` when any message is in a thread). Attachments are `filename <url>` joined by ` | `; reactions `emoji xN` joined by ` | `; custom emoji as `name:id`.

**Markdown:** front-matter `guild, channel, channel_id, date_range, total_messages, exported_at` (+ `channel_type`, `threads`, `filters`), then `## YYYY-MM-DD` days, `### Author *(YYYY-MM-DD HH:mm)* · [↗ jump](…)` headers (`BOT` badge, jump link to the message in Discord), `> **Replying to @User:** …`, content with mentions/emoji resolved, `![file](url)` / `[📎 file](url)`, embeds as blockquoted cards with `| Field | Value |` tables, `*Reactions: …*`.

**Plain text:** `[YYYY-MM-DD HH:mm:ss] Author: content`, continuation lines indented, `↳ url` for attachments/stickers/embeds, `↳ jump: url` linking each message in Discord, all markup stripped.

### HTML transcript details

- Discord typography & palette (`gg sans`/Whitney stack, `#dbdee1` on `#313338`), 7-minute message grouping, 40 px avatars, bot badge, `Today at…` / `Yesterday at…` timestamps, day dividers.
- Markdown: bold/italic/underline/strike, inline + fenced code, `>` / `>>>` quotes, spoilers (click to reveal), headers, subtext, links, `<t:…>` timestamps, `@everyone`. Mentions for users/roles (with colour)/channels.
- Emoji: `<:name:id>` → webp, `<a:name:id>` → gif; 1–3-emoji messages render as jumbomoji; stickers at 160 px.
- Attachments: image grid, file cards with size, audio/voice pill player (waveform from Discord's `waveform` bytes); embeds as cards with fields.
- **Toolbar:** sticky search (`/` or `Ctrl/⌘-F`), `Showing n / total` counter, *Has Links / Has Images / Has Files* pills, *Clear Filter*, 🌙/☀️ theme toggle (persisted). Matches are wrapped in `<mark class="search-highlight">`; group heads and thread/day headers are revealed/hidden to keep context.
- **Lightbox:** click any image/sticker/embed image — filename, dimensions, *Open Original*, ‹ › and keyboard navigation.
- **Print stylesheet:** `@page { margin: 1.5cm }`, white background, no breaks inside messages/embeds/code/images, URL footprint after links.
- Single file, inline CSS + ~6 KB of vanilla JS; no network needed once saved (in link mode images still load from the CDN).

### ZIP archive layout

Single channel:

```
discord_export_<channel>_<start>_to_<end>/
├── index.html              # offline transcript, all src/href → assets/
├── messages.json
├── messages.csv
└── assets/
    ├── avatars/            # <user_id>_<hash>.png|gif, default_<n>.png
    ├── emojis/             # <emoji_id>.webp|gif
    ├── stickers/           # <sticker_id>.png
    └── attachments/        # <message_id>_<filename> (suffix _1, _2 on collisions)
```

Batch:

```
server_export_<guild>/
├── <category>/
│   ├── general.html
│   └── bot-commands.html
├── <another category>/
│   └── announcements.html
├── uncategorised-channel.html
└── manifest.json           # per-channel message counts, paths, errors, timing
```

Compression runs in a blob-URL Web Worker when the page CSP allows it, otherwise on JSZip's yielding main-thread generator. Assets are kept as `Blob`s so large archives don't bloat the JS heap.

### How the exporter works

- `GET /api/v9/channels/{id}/messages?limit=100&before=<snowflake>` with `Authorization: <your token>`.
- Start snowflake = `(end_ms + 1 − 1420070400000) << 22`; walk backwards by the oldest ID in each page; stop at the start date or when a page comes back short.
- Random 200–500 ms sleep between pages; `429` → sleep `retry_after`; `X-RateLimit-Remaining: 0` → sleep `reset-after`; 5xx → retry with back-off.
- Pinned-only mode hits `/channels/{id}/pins` once. Forums enumerate threads first. Batch mode is one channel at a time. Role filters resolve members lazily and cache them.
- Exports are pure functions over the normalized message list (`src/exporters/*`), so JSON/CSV/MD/TXT/HTML/ZIP all agree.

---

## Project structure

```
discord-scraper/
├── manifest.json              # MV3 manifest (Chrome; the Firefox one is generated from it)
├── background.js              # service worker (Chrome) / event page (Firefox): downloads, print-view tab, script injection
├── content.js                 # scraping engine + export orchestration (runs in the Discord tab)
├── token-bridge.js            # MAIN-world helper that reads your own session token
├── popup.html / .css / .js    # extension UI
├── print.html / print.js      # Print / PDF view (extension page)
├── src/
│   ├── utils/helpers.js       # shared helpers: snowflakes, dates, escaping, safeUrl/safeFilename, CDN URLs, DCEError
│   ├── contextDetector.js     # URL + channel-type detection (@me, guild, thread, forum, voice)
│   ├── filterEngine.js        # Advanced Filtering Engine (pure pipeline)
│   ├── batchManager.js        # channel tree + sequential batch queue → ZIP
│   └── exporters/
│       ├── htmlExport.js      # HTML transcript (+ search, lightbox, player, themes, print CSS)
│       ├── markdownExport.js  # Markdown with YAML front-matter
│       ├── textExport.js      # plain text
│       └── zipExport.js       # asset download + JSZip (worker / main-thread fallback)
├── lib/jszip.min.js           # JSZip 3.10.1 (MIT) — bundled; MV3 forbids remote code
├── tools/build-firefox.py     # builds the Firefox .xpi into dist/
└── icons/
```

---

## Development & tests

- Plain ES2020 JavaScript, no bundler, no dependencies besides JSZip. Every module is an IIFE that attaches to `self` (so it runs as a content script *and* in Node).
- The exporters, filter engine, context detector and batch manager are pure and unit-tested in Node without a browser. The test harness lives outside the repo in the author's scratch directory; the pattern is: `vm.runInThisContext(fs.readFileSync('src/…'))`, build fixture messages, call `generate()` / `matchesFilters()` / `runBatch()`, assert on the output (for ZIPs, re-open with `JSZip.loadAsync`). A `FileReader` shim is needed for JSZip to read Blobs under Node.
- Quick checks: `node --check <file>` on every script and `python3 -c "import json; json.load(open('manifest.json'))"`.
- To iterate on the HTML transcript, generate one from fixtures, open it in a browser and exercise the toolbar/lightbox/player; the print view can be checked with Chrome's print preview.

---

## Contributing

Issues and PRs are welcome for bugs, Discord API changes, formatting fixes and new export formats. Please:

- Keep it dependency-free and buildless (or justify the exception).
- Don't add anything that increases request rate or parallelism, or works around rate limits — being gentle with Discord's API is a feature.
- Never commit exports, tokens or screenshots containing other people's data.
- Describe how you tested (Node assertions and/or a browser walkthrough).

---

## License

Source code in this repository is released under the **MIT License** (see `LICENSE`). JSZip is © Stuart Knightley, dual-licensed MIT/GPLv3, used here under MIT.

This project is not affiliated with, endorsed by, or supported by Discord Inc. "Discord" is a trademark of Discord Inc. Use responsibly and at your own discretion.
