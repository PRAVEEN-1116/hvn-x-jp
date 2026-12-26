# HEAVEN SOCIETY — HVN Member VC Control (Phase 4)

A standalone Node.js desktop/laptop dashboard for running **multiple official Discord bots** side by side, with individual bot controls, per-bot presence, automatic crash recovery, license-key login with **persistent server-side sessions**, an admin panel for managing keys, independent per-bot server + voice-channel controls, the **Phase 3 Voice Control System** (Auto-Join/Auto-Leave, Auto loud-mic/bass/echo server-mute, Live Voice Relay and Manual TTS), and the **Phase 4** operating layer: one-bot-per-voice-channel Auto-Join distribution, global **Join All Bots / Leave All VCs** controls, a pure-CSS 3D neon glass sidebar dashboard, and a **Soundboard** tab for uploading, storing and playing MP3/WAV/OGG clips concurrently on every connected managed bot.

This folder is a separate development track. It does **not** modify any file of the original repository; the original `LICENSE` (MIT) is preserved here as `LICENSE`.

> **Scope:** Phases 1, 2, 3 and 4 are complete inside `hvn-x-jp/`. Later phases must not be started without explicit approval.

---

## Features

- **Multiple bots, one process** — each bot is an independent `discord.js` client with its own state, presence, server/VC session and recovery budget.
- **Admin Add / Remove Bot (live, no restart)** — from the Bot Manager tab an authenticated admin can add a new official bot (name, token, optional default Guild ID) and have it persisted, logged in and started immediately, or remove a dynamically added bot with confirmation. Dynamic bots are stored in `data/bots.json`, removed bots are destroyed cleanly along with their saved voice settings, and raw tokens are never returned by any API or written to logs/audit entries.
- **Official bot authentication only** — uses `discord.js` v14 `Client#login(token)` with the non-privileged `Guilds` + `GuildVoiceStates` intents. No self-bots, user tokens or raw gateway sockets.
- **HEAVEN SOCIETY branding & 3D sidebar dashboard** — Orbitron titles, Inter UI, JetBrains Mono logs/IDs, neon-blue `#00D4FF` accents on a `#05070B` / `#0D1117` dark surface, and `public/logo.png` used in the top navigation and as the browser favicon. The dashboard uses a floating, translucent pure-CSS 3D glass sidebar (`HVN × JP` brand) with no-reload tabs: Dashboard, Bot Manager, Live Voice & TTS, Soundboard, Access Control and About, on top of a deep-space perspective grid with radial glows.
- **License-key login & persistent sessions** — the dashboard requires an active `HS-XXXX-XXXX-XXXX` key. Keys have **no expiry date**: they stay valid until revoked or deleted from the admin panel. Keys live server-side in `data/licenses.json`, never in `.env`. Login sessions are stored server-side (hashed tokens only) in `data/sessions.json` and referenced by a long-lived HttpOnly, `SameSite=Lax` cookie valid for up to 30 days, so refreshes, new tabs and engine restarts keep you signed in until **Log out** or key revocation/deletion.
- **Admin panel at `/admin`** — protected by `ADMIN_PASSWORD`. Generate keys, view all/active/revoked keys, copy a key, revoke or delete keys, and review the audit log. The panel is disabled when `ADMIN_PASSWORD` is unset. The admin session is also persistent (server-side, 30-day HttpOnly cookie) and can be managed from the **Access Control** dashboard tab.
- **Master control bar** — Start All, Stop All, Restart All and Leave All VC from the Dashboard tab. Bulk launches are staggered by `STARTUP_STAGGER_MS` (default 2500 ms) so bots do not hit Discord rate limits at once.
- **Global Join All / Leave All** — a fleet voice command bar on the Dashboard loads a guild's voice channels via any online bot (**Load VCs**), accepts a manual Channel ID fallback, and can force **every online bot into one voice channel simultaneously** (**Join All Bots**, intentionally bypassing the 1-bot-per-VC Auto-Join distribution) or cleanly disconnect all bots (**Leave All VCs**).
- **Per-bot Server (Guild) control** — each bot card has its own Server ID input + **Load Server** button. The loaded server shows guild name, member count and voice channels (voice + stage channels) for that card only.
- **Per-bot voice control** — pick a loaded voice channel and **Join VC** / **Leave VC** independently per bot. A manual VC ID input + **Save VC** stores a backup channel per bot in `data/bot-settings.json`; saving does not join and the backup survives bot restarts.
- **Phase 3/4 - Auto-Join / Auto-Leave watchdog with 1-bot-per-VC distribution** - each bot can watch one server (Guild ID). When any non-bot member joins a voice channel in that server, idle Auto-Join bots pick **unoccupied** active channels one at a time, so **only one managed bot occupies each active voice channel** (`group: <botId>`, two-arg `getVoiceConnection(guildId, botId)` keep every bot's connection independent). Bots skip channels already occupied or claimed by another managed bot and keep their own Auto-Mute watchdog active. **Sticky occupied VC:** a connected bot stays in its current VC while at least one non-bot member is still there (even if another VC becomes busier), and only idle/disconnected bots claim newly active free VCs. A bot switches only when its own VC empties (to the best free active VC) or disconnects when no free active channel remains for it or when no non-bot members are left anywhere in the guild; when members move to a fresh channel, a freed bot fills it. **Readiness guard / stale cleanup:** `joinVoice` now waits for `@discordjs/voice` to report `ready` before exposing a bot as `connected`/occupying a VC (the UI never treats a pending socket as a live connected bot). A join that stays `connecting` longer than `VOICE_READY_TIMEOUT_MS` (default 15s, per-bot override supported) is destroyed, cleared and marked `idle`; a previously connected bot that drops to `connecting`/`disconnected` is also cleaned up by a watchdog. Stale `connecting`/`disconnected` bots are never counted as occupants and never keep a VC sticky, so the next idle Auto-Join bot can immediately dispatch to a free VC. Settings persist per bot.
- **Phase 3 — Auto Loud-Mic / Bass / Echo server-mute** — listens to speaking members through the `@discordjs/voice` receiver with a `prism-media` Opus decoder, measures RMS and clipping/peak levels, and after ~1 second of sustained loud/bass-heavy/clipped audio calls `member.voice.setMute(true, 'Auto-muted: Loud mic / bass / echo detected')`. It **never auto-unmutes**. Dashboard toggle with Low / Medium / High sensitivity.
- **Phase 3 — Live Voice Relay** — **Start Mic Relay** captures the browser microphone, converts it to 48 kHz mono s16le PCM and streams it over a same-origin WebSocket (`/ws/voice-relay?bot=<id>`) into the bot's active Discord voice channel as live stereo audio. **Stop Mic Relay** (or leaving VC / TTS / restart) cleans up the socket, microphone tracks and audio context.
- **Phase 3 — Manual TTS** — text input (≤ 500 chars), voice selector (`ta-IN-PallaviNeural`, `ta-IN-ValluvarNeural`, `en-IN-NeerjaNeural`, `en-IN-PrabhatNeural`) and a **Speak** button. Text is synthesized with `msedge-tts` and played (MP3 → FFmpeg → Opus) into the bot's current voice channel.
- **Soundboard — upload clips and play them on every connected bot at once** — upload MP3, WAV or OGG clips (default max 10 MB per clip, configurable with `SOUNDBOARD_MAX_CLIP_BYTES`). Audio files are stored under `data/soundboard/` with generated `clip_<hex>.<ext>` names and metadata in `data/soundboard.json` (`{ id, label, filename, createdAt }`). Clips are listed vertically with **Play** and **Delete**; the playback panel has a target dropdown (**All Connected Bots** by default, or one specific bot), a 0–100 master volume slider and **Stop All**. Playing targets **every bot currently in a voice channel** — including dynamically added bots — and gives **each bot its own independent audio player, stream and resource with no per-VC deduplication**, so multiple bots sharing one voice channel all play concurrently. Per-bot statuses report `playing`, `skipped-not-connected` (not in voice) or `error`, and when no targeted bot is in voice the API returns a clear `409 NO_BOTS_IN_VOICE`. **Stop All** stops playback on every bot without disconnecting any bot from its voice channel.
- **Live filtered log console** — All / Info / Warn / Error filters over the SSE log stream, with no inline scripts or styles (strict CSP).
- **Automatic crash recovery** — exponential backoff with jitter, a sliding-window restart-limit breaker, a login timeout and a gateway watchdog. Fatal auth errors (invalid token, disallowed intents, fatal gateway close codes) fail fast instead of looping forever.
- **Secret hygiene** — Discord bot tokens, `CONTROL_TOKEN`, `ADMIN_PASSWORD` and raw license keys are stored as non-enumerable properties / redacted, never returned by public APIs or written to logs/audit entries.
- **Hardened HTTP surface** — strict CSP (Google Fonts only), no inline scripts/styles, same-origin checks on mutating API requests, 16 KB JSON body limit, constant-time secret comparison, persistent server-side sessions behind HttpOnly/SameSite=Lax 30-day cookies, per-IP login rate limiting.

---

## Requirements

- **Node.js ≥ 20** (tested with Node.js 26.15.1 and npm 11.21.3)
- npm (bundled with Node.js)
- One or more **official Discord bot tokens** from the [Discord Developer Portal](https://discord.com/developers/applications), with the **Server Members Intent** enabled if member counts/voice lists need to be accurate

Runtime dependencies:

| Package | Version | Purpose |
| --- | --- | --- |
| `discord.js` | `^14.28.1` | Official Discord API library |
| `@discordjs/voice` | `^0.19.2` | Voice connection, audio player, receiver, Opus streams, and Discord DAVE/E2EE voice negotiation (0.18 builds are rejected by DAVE-enabled voice servers with close code `4017`) |
| `prism-media` | `^1.3.5` | Opus decode/encode and FFmpeg audio transcoding pipeline |
| `opusscript` | `^0.0.8` | Pure-JS Opus fallback for encoding/decoding |
| `ffmpeg-static` | `^5.3.0` | Bundled FFmpeg binary used to decode TTS MP3 streams |
| `libsodium-wrappers` | `^0.7.16` | Voice encryption support for `@discordjs/voice` |
| `ws` | `^8.23.4` | WebSocket server for the Live Voice Relay |
| `msedge-tts` | `^2.1.1` | Microsoft Edge neural text-to-speech client |
| `dotenv` | `^18.0.10` | Loads `.env` into `process.env` |

> **Environment note:** On the machine this was built on, Node.js was not on `PATH`; a portable Node.js 26.15.1 build was used to run `npm install` and the tests. Install Node.js normally (or add a portable build to `PATH`) before running the commands below.

---

## Quick start

```powershell
cd hvn-x-jp
npm install
Copy-Item .env.example .env
# Edit .env:
#   - fill in BOT_<ID>_TOKEN values
#   - set ADMIN_PASSWORD to a strong password (enables /admin)
#   - optionally set CONTROL_TOKEN for API automation
# Never commit .env.
npm start
```

Then:

- **Dashboard (license login):** http://127.0.0.1:3000/
- **Admin panel (password login):** http://127.0.0.1:3000/admin
- **Health check (public):** http://127.0.0.1:3000/health

First-time flow: open `/admin`, log in with `ADMIN_PASSWORD`, generate a license key, copy it, then open `/` and sign in with that key.

Other scripts:

```powershell
npm test        # node --test  (unit + integration tests with fake Discord/voice clients)
npm run check   # syntax checks for all src/ files and frontend assets
```

---

## Configuration

All configuration is via environment variables (loaded from `.env` by `dotenv`). See [`.env.example`](.env.example) for a documented template.

### Bots

| Variable | Description |
| --- | --- |
| `BOTS` | Optional comma-separated list of bot IDs to load, e.g. `main,helper`. IDs may contain letters, digits, `_` and `-`. |
| `BOT_<ID>_TOKEN` | **Required** official bot token for bot `<ID>`. A leading `Bot ` prefix is stripped. Tokens must be unique and contain no whitespace. |
| `BOT_<ID>_NAME` | Display name (1–64 chars). Defaults to `<ID>`. |
| `BOT_<ID>_ACTIVITY_TYPE` | `playing` (default), `listening`, `watching`, `competing`, or `none` for no activity. |
| `BOT_<ID>_ACTIVITY_TEXT` | Activity text (≤ 128 chars, no control characters). `none`, empty or whitespace means no activity. |
| `BOT_<ID>_STATUS` | `online` (default), `idle`, `dnd`, `invisible`. |
| `BOT_<ID>_AUTO_START` | `true` (default) to start with the engine, `false` to leave stopped until started manually. |
| `BOT_<ID>_RESTART_LIMIT`, `BOT_<ID>_RESTART_BASE_MS`, `BOT_<ID>_RESTART_MAX_MS`, `BOT_<ID>_LOGIN_TIMEOUT_MS`, `BOT_<ID>_RECONNECT_GRACE_MS`, `BOT_<ID>_VOICE_READY_TIMEOUT_MS` | Optional per-bot recovery / voice readiness overrides. |

If `BOTS` is omitted, bots are auto-discovered from any `BOT_<ID>_TOKEN` keys and sorted naturally (`1`, `2`, `10`). An empty environment is valid: the engine starts with zero bots, serves `/health` and the dashboard, and logs a setup hint.

Global defaults applied to bots that do not override them: `DEFAULT_ACTIVITY_TYPE`, `DEFAULT_ACTIVITY_TEXT`, `DEFAULT_STATUS`, `DEFAULT_AUTO_START`.

### License, admin & startup

| Variable | Default | Description |
| --- | --- | --- |
| `ADMIN_PASSWORD` | unset | Password for `/admin`. Minimum 8 characters, max 200, no control characters. When unset/blank the admin panel is disabled (`503 ADMIN_DISABLED`). |
| `DATA_DIR` | `./data` (project folder) | Directory for JSON stores: `licenses.json`, `sessions.json`, `audit-log.json`, `bot-settings.json`, `bots.json` (dynamically added bots), `soundboard.json` and `soundboard/` (uploaded clips). Files are written atomically with owner-only permissions where supported. |
| `STARTUP_STAGGER_MS` | `2500` | Gap in milliseconds (0–60000) between bot launches during Start All / Restart All. `0` disables the delay. |
| `SOUNDBOARD_MAX_CLIP_BYTES` | `10485760` (10 MB) | Maximum accepted size in bytes for one uploaded soundboard clip (1024–52428800). Larger uploads are rejected with `413 PAYLOAD_TOO_LARGE`. |
| `CONTROL_TOKEN` | unset | Optional API automation token (≥ 16 chars, no whitespace). Control API routes accept either a valid license session cookie or `X-Control-Token: <token>`. Without it, only the license session cookie works. Query-string tokens are never accepted. |

License keys use the unambiguous alphabet (no `O/0/I/1`), look like `HS-ABCD-EFGH-JKLM`, and never expire. They are created only from `/admin` (or the dashboard's Access Control tab) and persist in `DATA_DIR/licenses.json`. Revoking or deleting a key immediately invalidates that key and all of its active login sessions. Login sessions are persisted server-side (hashed tokens only) in `DATA_DIR/sessions.json`: dashboard sessions use the HttpOnly, SameSite=Lax `hs_license` cookie (30 days) and admin sessions use a separate HttpOnly, SameSite=Lax `hs_admin` cookie (30 days), so both survive browser refreshes and server restarts until explicit logout or invalidation; `Secure` is added automatically behind HTTPS.

### Recovery

| Variable | Default | Description |
| --- | --- | --- |
| `RESTART_LIMIT` | `5` | Max automatic restarts allowed inside the window. `0` disables automatic recovery. |
| `RESTART_BASE_MS` | `1000` | First backoff delay. |
| `RESTART_MAX_MS` | `30000` | Backoff cap. |
| `RESTART_WINDOW_MS` | `300000` | Sliding window for the restart-limit breaker. |
| `RESTART_STABLE_MS` | `30000` | How long a connection must stay healthy before the recovery budget resets. |
| `RESTART_JITTER_RATIO` | `0.2` | Upward jitter fraction (0–1). |
| `LOGIN_TIMEOUT_MS` | `30000` | Max wait for login + ready before it is treated as a crash. |
| `RECONNECT_GRACE_MS` | `30000` | If the gateway drops, how long to wait for `shardResume` before rebuilding the client. |
| `VOICE_READY_TIMEOUT_MS` | `15000` | Max time a voice join/reconnect may stay in `connecting` before the connection is destroyed and the bot is marked `idle` again. Per-bot override: `BOT_<ID>_VOICE_READY_TIMEOUT_MS`. |
| `VOICE_DEBUG` | `0` | Opt-in low-level `@discordjs/voice` handshake trace (`1`/`true` enables it). Tokens/secrets are redacted before logging; leave off in normal operation. |

Non-retryable failures (`TokenInvalid`, `TokenMissing`, `DisallowedIntents`, gateway close codes `4004` / `4010`–`4014`, HTTP 401) mark the bot `failed` immediately and never enter the restart loop.

### Phase 3 voice controls

No extra environment variables are required for Phase 3.

- Per-bot settings are stored in `DATA_DIR/bot-settings.json` under the additive `voiceControls` key (Phase 2 VC backups under `bots` are unchanged). Defaults are `autoJoin.enabled=false`, `autoMute.enabled=false`, `autoMute.sensitivity=medium`.
- **Auto-Join guild precedence:** configured `autoJoin.guildId` → loaded server → saved Phase 2 VC backup guild. Enabling Auto-Join without any known server returns `400 VALIDATION_ERROR`.
- **Auto-Join / Auto-Leave distribution (one bot per active VC, sticky occupied VC):** all non-bot members across every cached voice channel in the watched guild are counted, and the engine resolves which channels are occupied or claimed by managed Auto-Join bots before moving any bot. A **connected bot whose current VC still has at least one non-bot member stays there** (sticky) and is never switched to a busier channel. An idle/disconnected Auto-Join bot only joins an **unoccupied active** channel (ties prefer the channel that just received a user, then the current channel); a connected bot only moves when its own VC empties, auto-switching to the most populated free active channel if one exists. Bot-owned channels are skipped, every occupied bot keeps Auto-Mute active, and a bot disconnects only when no unoccupied active channel remains for it or when no voice channel in the guild has any non-bot members. Unknown member counts are treated conservatively (a connected bot stays put; unknown counts never trigger a leave). The global **Join All Bots** action intentionally bypasses this distribution and forces every online bot into one channel at once.
- **Voice readiness / stale-`connecting` cleanup:** only a genuinely `ready` (`connected`) voice connection counts as occupying a VC or keeping a bot sticky in its current channel. A join waits (bounded by `VOICE_READY_TIMEOUT_MS`; default 15000 ms) for readiness; on timeout or early disconnect the socket is destroyed, the bot returns to `idle` and manual join requests fail with `504 VOICE_CONNECT_TIMEOUT` (or `502 VOICE_ERROR` on early disconnect). After a successful join, a reconnect/stuck `connecting` or `disconnected` transition is watched; repeated `connecting` is cleared when the timeout expires. Auto-Join logs the decision chain: `Non-bot user joined voice channel` -> `Auto-join skipped: bot is sticky in occupied voice channel` (for the sticky bot) -> `Auto-join dispatching idle bot to free voice channel` -> `Joined voice channel` / `Auto-joined voice channel`; failed joins log `Auto-join failed` and timed-out sockets log `Voice join timed out waiting for ready; connection cleared` / `Voice connection stuck connecting; cleared and marked idle` (with sanitized `rawStatus`, `networkingCode`, state/server packet flags, `voiceEndpoint` and `ownVoiceChannelId` diagnostics).
- **Discord permissions & DAVE:** a bot needs **View Channel** and **Connect** on a voice channel (or its category/role) to join it. When the bot's cached member permissions show `Connect` is missing, `joinVoice` now fails fast before opening any voice socket with `403 VOICE_MISSING_PERMISSION` and an actionable message; Auto-Join skips such channels (`Auto-join skipped: missing Connect permission for voice channel` / `... for active voice channel`) and still dispatches idle bots to other allowed active VCs. Voice joins also negotiate Discord's DAVE/E2EE protocol, which requires `@discordjs/voice` `0.19.x` (bundled `@snazzah/davey`); older voice builds are closed with code `4017` and would otherwise sit in `connecting` until the timeout clears them. A join that stays `connecting` with no state/server packets usually means the bot lacks `Connect` on that channel — grant it on the channel (or category) for the bot or its role.
- **Multi-bot same VC:** `VoiceController` joins with `group: botId` (e.g. `main`, `helper`) and resolves connections with `getVoiceConnection(guildId, botId)`. Each `BotInstance` owns its own `VoiceController`, connection map, playback and receiver state, so bots can share a guild and even the same voice channel independently.
- **Auto-Mute presets:** `low` (RMS ≥ 0.45 or ≥ 5% clipped samples), `medium` (RMS ≥ 0.28 or ≥ 2% clipped), `high` (RMS ≥ 0.15 or ≥ 0.5% clipped); audio must stay loud for 1 second continuously (gaps > 250 ms reset the timer). Trigger reason: `Auto-muted: Loud mic / bass / echo detected`.
- **TTS voices:** `ta-IN-PallaviNeural`, `ta-IN-ValluvarNeural`, `en-IN-NeerjaNeural`, `en-IN-PrabhatNeural` (text 1–500 chars after trimming; control characters stripped).
- **Packaging note:** `ffmpeg-static` downloads a platform FFmpeg binary during `npm install`; `opusscript` is a pure-JS Opus fallback and `libsodium-wrappers` provides voice encryption.

### Server & logs

| Variable | Default | Description |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | HTTP bind address. Use `0.0.0.0` only when deploying (with strong `ADMIN_PASSWORD` and HTTPS at the proxy). |
| `PORT` / `HEALTH_PORT` | `3000` | HTTP port. `HEALTH_PORT` wins when both are set (`PORT` is honoured for hosts like Railway). |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error`. |
| `LOG_BUFFER_SIZE` | `300` | Number of log entries kept for `/api/logs` and SSE replay. |
| `SSE_HEARTBEAT_MS` | `15000` | SSE heartbeat interval. |
| `SHUTDOWN_TIMEOUT_MS` | `10000` | Max wait for graceful shutdown on `SIGINT`/`SIGTERM`. |

---

## Dashboard (`/`)

The dashboard is served from `public/` as plain HTML/CSS/JS (no inline scripts, no inline styles, no external assets other than Google Fonts), so it works under the strict CSP.

- **License gate & persistent session** — on load the page checks `/api/auth/me`. Without a valid session it shows the HEAVEN SOCIETY logo and an `HS-XXXX-XXXX-XXXX` key form; signing in sets the 30-day HttpOnly cookie and reveals the dashboard. Because the session lives server-side (`data/sessions.json`), refreshes, new tabs and server restarts keep you signed in. **Log out** ends the session server-side; revoking or deleting the key does so immediately too.
- **3D glass sidebar with no-reload tabs** — Dashboard, Bot Manager, Live Voice & TTS, Soundboard, Access Control and About switch instantly without page reloads.
- **Dashboard tab** — summary tiles, the Master Control Bar (Start All, Stop All, Restart All, Leave All VC), the **Global Join All / Leave All** bar (Guild ID → **Load VCs** → target voice channel or manual Channel ID → **Join All Bots** / **Leave All VCs**, with a live status line and an **online target bot list** that refreshes automatically whenever bots are added or removed), and the live log console.
- **Bot Manager tab** — an Admin-only **+ Add Bot** panel at the top (Bot Name, Discord Bot Token password field, optional default Guild ID, **Add & Start Bot**) creates and starts a bot live without editing `.env` or restarting. Below it, one dynamic card per bot: state, account, guild count, restart stats, last error, Start / Stop / Restart, the presence form (status, activity type, activity text; empty text clears the activity), per-bot server/VC controls, and the Phase 3 Auto-Join / Auto-Mute controls. Dynamically added cards also show a **Remove Bot** button (with confirmation) that disconnects, destroys and deletes the bot. Each card has:
  - **Server (Guild) ID** input + **Load Server** — shows that server's name, member count and voice channels for this bot. The ID must be a server the bot is a member of; server info resets when the bot stops.
  - **Voice channel select + Join VC / Leave VC** — joins the picked voice (or stage) channel for this bot only. Leaving never affects other bots.
  - **Manual VC ID + Save VC / Join manual VC** — validates and stores a backup channel for this bot without joining, and can join the typed channel ID directly (using the loaded server, or the saved backup server, as guild context). Backups persist across bot restarts and reconnects.
  - **Phase 3 Voice Control System** settings — **Auto-Join** checkbox + watched Server (Guild) ID, **Auto server-mute** checkbox + sensitivity selector (Low / Medium / High), and **Save Voice Controls** to persist and apply them live for that bot.
- **Live Voice & TTS tab** — one card per bot with voice status, **Live Voice Relay** (status chip, **Start Mic Relay** / **Stop Mic Relay**; the browser asks for microphone permission on first start) and **Manual TTS** (text input ≤ 500 chars, voice select, **Speak**; a `TTS playing` chip is shown while audio plays).
- **Soundboard tab** — upload form at the top (clip label + MP3/WAV/OGG file picker + **Upload Clip**), playback panel with target dropdown (**All Connected Bots** default + every individual bot with its live voice state), master volume slider (0–100%) and **Stop All**, then a vertical clip list with label, stored filename/date, **Play** and **Delete** per clip. Playback results show a per-bot status chip (`playing`, `skipped - not connected`, `stopped`, `idle` or `error` with the failure reason), and a clear message is shown when no bot is in a voice channel. Bots keep their independent players even when several share one VC.
- **Access Control tab (admin only)** — checks `/api/admin/session`, shows session status (license session + admin session), signs in with `ADMIN_PASSWORD`, generates keys with an optional label, lists all keys with counts, and offers Copy / Revoke / Delete. Revoking or deleting invalidates active sessions immediately. If `ADMIN_PASSWORD` is unset, the tab explains that admin access is disabled.
- **About tab** — the operating guide covering 1-bot-per-VC Auto-Join distribution, Auto-Mute sensitivity logic, Live Mic Relay, Manual TTS, persistent sessions and safety.
- **Live log console** — All / Info / Warn / Error filters, autoscroll, pause and clear, fed by `/api/events` through `fetch` + a stream reader. No tokens or raw license keys appear in the stream.

Bot cards never display bot tokens, `CONTROL_TOKEN`, `ADMIN_PASSWORD` or raw license keys; dynamically added bots appear only as a masked `tokenMasked` hint (last 4 characters).

---

## Admin panel (`/admin`)

Also served from `public/` under the same strict CSP.

- **Password gate** — posts the password to `/api/admin/login`, which sets the separate persistent `hs_admin` cookie (server-side session, HttpOnly, SameSite=Lax, 30 days, surviving restarts). Failed logins are throttled: 10 failures per IP per 5 minutes (license and admin limiters are independent), answered with `429 RATE_LIMITED` and `Retry-After`. The same admin API powers the dashboard's Access Control tab.
- **License generation** — optional label; returns a new `HS-XXXX-XXXX-XXXX` key, shown in a one-time panel with a copy button and in the license table.
- **License table** — All / Active / Revoked filter, counts, and Copy / Revoke / Delete per key. Revoking or deleting immediately invalidates the key and any member sessions using it.
- **Audit log** — newest-first list of admin/license events (`license.generate`, `license.revoke`, `license.delete`, `admin.login`, `admin.logout`, `license.login`, `license.logout`) with masked key hints, outcome, IP and timestamp. Raw keys and passwords are never stored in the audit log.
- When `ADMIN_PASSWORD` is not configured, `/admin` still loads but explains that the panel is disabled and `/api/admin/*` returns `503 ADMIN_DISABLED`.

---

## HTTP API

JSON except the static pages/assets and the SSE stream. `/health`, `/status`, `/`, `/admin` and static assets are public. `/api/auth/*` and `/api/admin/login|session|logout` are public (they enforce credentials/cookies themselves). Every other `/api/*` control route requires **either** a valid `hs_license` session cookie **or** a matching `X-Control-Token` header — loopback alone is not accepted. `/api/admin/*` management routes (licenses, audit, dynamic bots) require a valid `hs_admin` session. Mutating `/api/*` requests from another origin (`Origin` mismatch or `Sec-Fetch-Site: cross-site`) are rejected with `403 CROSS_ORIGIN_FORBIDDEN`.

### Public & assets

| Method & path | Description |
| --- | --- |
| `GET /health`, `GET /status` | Public snapshot: `status` (`ok` or `degraded`), `uptime`, `startedAt`, `summary`, per-bot snapshots. No secrets. |
| `GET /` | Dashboard HTML (`public/index.html`). |
| `GET /admin` | Admin panel HTML (`public/admin.html`). |
| `GET /logo.png`, `GET /favicon.ico` | HEAVEN SOCIETY PNG logo. |
| `GET /assets/styles.css`, `/assets/dashboard.js`, `/assets/admin.js` | Static assets. |

### License session

| Method & path | Description |
| --- | --- |
| `POST /api/auth/license` | Body `{ "key": "HS-..." }`. Sets `hs_license` cookie, returns `{ ok, license: { id, maskedKey, label, createdAt } }`. Invalid/revoked/deleted keys → `401 INVALID_LICENSE`; throttled → `429 RATE_LIMITED`. |
| `GET /api/auth/me` (alias `GET /api/auth/session`) | `{ ok, authenticated, license }` (masked record `{ id, maskedKey, label, createdAt }` or `null`). Rechecked on every dashboard load. |
| `POST /api/auth/logout` | Ends the server-side session, invalidates its persisted record and clears the cookie. |

### Admin

| Method & path | Description |
| --- | --- |
| `GET /api/admin/session` | `{ ok, enabled, authenticated }`. |
| `POST /api/admin/login` | Body `{ "password": "..." }`. Sets `hs_admin` cookie. |
| `POST /api/admin/logout` | Ends the admin session and clears the cookie. |
| `GET /api/admin/licenses?status=all\|active\|revoked` | Admin only. `{ ok, licenses, counts }` (licenses include full keys for the authenticated admin). |
| `POST /api/admin/licenses` | Admin only. Body `{ "label": "optional" }`. Creates a key; `201 { ok, license, counts }`. |
| `POST /api/admin/licenses/:id/revoke` | Admin only. Idempotent revoke; invalidates member sessions. |
| `DELETE /api/admin/licenses/:id` | Admin only. Permanently deletes a key; invalidates member sessions. |
| `GET /api/admin/audit?limit=200` | Admin only. Newest-first audit entries (`limit` 1–1000). |
| `GET /api/admin/bots` | Admin only. `{ ok, bots }` — dynamically added bots with masked tokens (`tokenMasked`; never the raw `token`). `.env` bots are not listed here. |
| `POST /api/admin/bots` | Admin only. Body `{ "name": "...", "token": "...", "guildId"?: "...", "autoJoin"?: bool, "autoMute"?: bool, "sensitivity"?: "low"\|"medium"\|"high" }`. Validates, persists to `data/bots.json`, registers the bot live and starts it immediately; `201 { ok, action: 'bot-add', bot, dynamicBot, bots, summary }` with masked token only. Duplicate name/ID or token (including `.env` bot tokens) → `409 DUPLICATE_BOT` / `DUPLICATE_TOKEN`; invalid input → `400 VALIDATION_ERROR`. |
| `DELETE /api/admin/bots/:botId` | Admin only. Disconnects and destroys a dynamically added bot, deletes it from `data/bots.json` and clears its saved VC backup / Phase 3 voice controls, then rebalances idle Auto-Join bots. `{ ok, action: 'bot-remove', removed, bots, dynamicBots, summary }`. `.env` bots → `409 BOT_CONFIGURED_IN_ENV`; unknown ID → `404 BOT_NOT_FOUND`. |

### Control API (license session cookie or `X-Control-Token`)

| Method & path | Description |
| --- | --- |
| `POST /api/master/start-all` | Start every configured bot (including `AUTO_START=false`), staggered by `STARTUP_STAGGER_MS`. |
| `POST /api/master/stop-all` | Stop every bot and cancel any pending staggered launches/recovery. |
| `POST /api/master/restart-all` | Stop and restart every bot (staggered); stale queued launches are cancelled. |
| `POST /api/master/leave-all-vc` | Disconnect voice for every bot; saved backups are kept. |
| `GET /api/bots` | `{ ok, status, summary, bots }`. |
| `GET /api/bots/:id` | `{ ok, bot }`. |
| `POST /api/bots/load-server` | Body `{ "guildId": "..." }`. Loads that guild's details and voice channels via any online bot (without binding it to a single bot card); returns `{ ok, action: 'load-server', botId, server, bots }`. |
| `POST /api/bots/join-all` | Body `{ "channelId": "...", "guildId"?: "..." }`. Forces **every online bot** into that voice channel simultaneously (bypasses 1-bot-per-VC Auto-Join distribution and temporarily suppresses automatic rebalancing for the forced join). Returns `{ ok, action: 'join-all', joined, failed, bots }` where `failed` entries carry `{ botId, error, code }`. |
| `POST /api/bots/leave-all` | Disconnects **every** bot from voice (cleanly leaves all VCs) and returns `{ ok, action: 'leave-all', bots }`. |
| `POST /api/bots/:id/start` | Start one bot. Idempotent while already running. |
| `POST /api/bots/:id/stop` | Stop one bot; cancels any pending recovery and leaves voice. |
| `POST /api/bots/:id/restart` | Destroy and reconnect one bot. |
| `PATCH /api/bots/:id/presence` | Partial update of `status` and/or `activity` (`{ type, text }` or `null`). Takes effect immediately while running and is applied on next start while stopped. |
| `POST /api/bots/:id/server` | Body `{ "guildId": "..." }` (alias `serverId`). Loads that guild for this bot and returns `{ ok, action, bot, server }`. |
| `POST /api/bots/:id/voice/join` | Body `{ "guildId"?: "...", "channelId"?: "..." }`. Joins the voice/stage channel for this bot. A missing `channelId` falls back to the saved VC backup; a missing `guildId` is discovered from the loaded server, saved backup or the bot's cached servers. |
| `POST /api/bots/:id/voice/leave` | Leaves voice for this bot only. |
| `POST /api/bots/:id/voice/settings` | Body `{ "guildId"?: "...", "channelId": "..." }`. Validates and saves the per-bot backup without joining. |
| `GET /api/bots/:id/voice/controls` | Phase 3 per-bot voice control settings `{ ok, voiceControls: { autoJoin: { enabled, guildId }, autoMute: { enabled, sensitivity } } }`. |
| `PATCH /api/bots/:id/voice/controls` | Body with any of `autoJoin` (bool), `autoJoinGuildId` (snowflake or `null`), `autoMute` (bool), `sensitivity` (`low` \| `medium` \| `high`). Persists and applies live; returns `{ ok, action: 'voice-controls', voiceControls, bot }`. Enabling Auto-Join without a known server returns `400 VALIDATION_ERROR`. |
| `POST /api/bots/:id/voice/tts` | Body `{ "text": "...", "voice"?: "ta-IN-PallaviNeural" \| "ta-IN-ValluvarNeural" \| "en-IN-NeerjaNeural" \| "en-IN-PrabhatNeural" }`. Text is 1–500 chars. Synthesizes and plays into the bot's active VC; returns `{ ok, action: 'voice-tts', voice, text, bot }`. Bot not connected → `409 VOICE_NOT_CONNECTED`; Edge TTS failure → `502 TTS_ERROR`. |
| `GET /api/bots/:id/voice/relay` | Live relay status `{ ok, botId, relay: { active, botId, startedAt?, frames?, bytes?, droppedChunks? } }`. |
| `GET /api/logs?level=&limit=&sinceId=` | Recent log entries (`limit` 1–500, newest last). |
| `GET /api/events?replay=N` | Server-Sent Events: optional replay of the last `N` entries (0–500, default 120), then `event: log` frames and `: ping` heartbeats. |
| `GET /api/soundboard/clips` | `{ ok, clips, limits }` — stored clips newest-first (`{ id, label, filename, createdAt }`) and `{ maxBytes, extensions: ['.mp3', '.wav', '.ogg'] }`. |
| `POST /api/soundboard/clips?label=...&filename=...` | Raw binary upload (not multipart). `Content-Type` must match the filename extension (`audio/mpeg`/`audio/wav`/`audio/ogg`; `application/octet-stream` is accepted). Label 1–64 chars, non-empty body, default max 10 MB. The file is stored as a generated `clip_<hex>.<ext>` name in `data/soundboard/` and metadata is persisted; `201 { ok, clip }`. Errors: `400 VALIDATION_ERROR` / `EMPTY_FILE` (empty upload; also returned when no bytes are sent), `413 PAYLOAD_TOO_LARGE`, `415 UNSUPPORTED_AUDIO_TYPE`. |
| `DELETE /api/soundboard/clips/:id` | Stops any playback of that clip on every bot, removes its metadata and audio file; `{ ok, clip }`. Unknown id → `404 CLIP_NOT_FOUND`. |
| `POST /api/soundboard/play` | Body `{ clipId, target?: 'all' \| botId, volume?: 0-100 }` (`target` defaults to `'all'`, body `id` is accepted as an alias of `clipId`). Plays the clip on every managed bot whose voice status is strictly `connected` (or on the one target bot), including dynamically added bots, each with its own audio player/stream/resource and no per-VC deduplication. Returns `{ ok, action: 'soundboard-play', clip, target, volume, results, played, skipped, failed }` where each result is `{ botId, name, status: 'playing' \| 'skipped-not-connected' \| 'error', clipId?, clipLabel?, volume?, error?, code? }`. When nothing played: `409 NO_BOTS_IN_VOICE` (all skipped; also for a targeted bot not in voice) or `502 SOUNDBOARD_PLAYBACK_FAILED` (playback errors), both carrying the same `results` payload. Unknown clip → `404 CLIP_NOT_FOUND`; unknown target bot → `404 BOT_NOT_FOUND`; missing audio file → `410 CLIP_FILE_MISSING`. |
| `POST /api/soundboard/stop` | Optional JSON body `{ target?: 'all' \| botId }` (empty body means `'all'`). Stops playback on every bot (or the one target) without disconnecting any bot from voice; returns `{ ok, action: 'soundboard-stop', target, stopped: [botId...], results: [{ botId, name, stopped, status: 'stopped' \| 'idle' \| 'error', error? }] }`. |

`GET /api/bots` also includes `ttsVoices: [{ id, label, locale }]` and `muteSensitivities: ['low', 'medium', 'high']`.

### Live Voice Relay WebSocket

`ws(s)://<host>/ws/voice-relay?bot=<id>`

- **Auth & origin:** same-origin check (rejects `Origin` mismatch / `Sec-Fetch-Site: cross-site` with `403`) plus a valid `hs_license` session cookie **or** `X-Control-Token` header (no query-string tokens; rejected with `401`). Missing `bot` → `400`, unknown bot → `404`, bot not running → `409 BOT_NOT_READY`, bot not in a VC → `409 VOICE_NOT_CONNECTED`.
- **Server → client JSON:** `{ type: 'ready', botId, voice }`, `{ type: 'stopped', botId, reason }`, `{ type: 'error', botId, code, message }`, `{ type: 'pong' }`.
- **Client → server:** binary frames of 48 kHz mono signed 16-bit little-endian PCM (max 256 KB per frame; backend duplicates to stereo and feeds a raw Opus stream into the bot's active player); JSON `{ "type": "stop" }` or `{ "type": "ping" }`.
- Starting a new relay replaces the previous one; TTS replaces a live relay; leaving the VC, stopping/restarting the bot, or closing the socket cleans up the relay and releases the microphone pipeline.

Bot snapshot fields: `id`, `name`, `state` (`stopped`, `starting`, `running`, `recovering`, `failed`), `connected`, `account`, `guildCount`, `status`, `activity`, `autoStart`, `restarts`, `consecutiveFailures`, `maxRestarts`, `nextRestartAt`, `readyAt`, `lastError`, plus:

- `server`: `null` or `{ id, name, memberCount, loadedAt, voiceChannels: [{ id, name, type, members }] }` where `type` is `2` (GuildVoice) or `13` (GuildStageVoice).
- `voice`: `{ status: 'idle' | 'connecting' | 'connected' | 'disconnected', guildId, channelId, channelName, guildName, savedGuildId, savedChannelId }`.
- `voiceControls`: `{ autoJoin: { enabled, guildId }, autoMute: { enabled, sensitivity } }`.
- `voiceRuntime`: `{ relayActive, ttsPlaying }`.
- `soundboard`: `{ playing, clipId, clipLabel, volume }` — current soundboard clip state for that bot (`{ playing: false, clipId: null, clipLabel: null, volume: 100 }` when idle).

Common error codes: `VALIDATION_ERROR` (400), `UNSUPPORTED_MEDIA_TYPE` / `UNSUPPORTED_AUDIO_TYPE` (415), `EMPTY_BODY` / `INVALID_JSON` / `EMPTY_FILE` (400), `PAYLOAD_TOO_LARGE` (413), `UNAUTHORIZED` (401), `CROSS_ORIGIN_FORBIDDEN` (403), `BOT_NOT_FOUND` / `GUILD_NOT_FOUND` / `CHANNEL_NOT_FOUND` / `LICENSE_NOT_FOUND` / `CLIP_NOT_FOUND` / `NOT_FOUND` (404), `CLIP_FILE_MISSING` (410), `BOT_NOT_READY` / `VOICE_NOT_CONNECTED` / `NO_BOTS_IN_VOICE` (409), `INVALID_CHANNEL_TYPE` (400), `VOICE_MISSING_PERMISSION` (403), `VOICE_ERROR` / `TTS_ERROR` / `SOUNDBOARD_PLAYBACK_FAILED` (502), `VOICE_CONNECT_TIMEOUT` (504), `STORE_ERROR` (500).

Example:

```powershell
# Public health
Invoke-RestMethod http://127.0.0.1:3000/health

# Admin: log in and generate a license key
$admin = $null
Invoke-WebRequest -Method Post -Uri http://127.0.0.1:3000/api/admin/login `
  -ContentType 'application/json' -Body '{"password":"<ADMIN_PASSWORD>"}' `
  -SessionVariable admin | Out-Null
$key = (Invoke-RestMethod -Method Post -Uri http://127.0.0.1:3000/api/admin/licenses `
  -WebSession $admin -ContentType 'application/json' -Body '{"label":"Member One"}').license.key

# Member: sign in with the key, then control a bot
Invoke-WebRequest -Method Post -Uri http://127.0.0.1:3000/api/auth/license `
  -ContentType 'application/json' -Body (@{ key = $key } | ConvertTo-Json) `
  -SessionVariable member | Out-Null
Invoke-RestMethod -Method Post -Uri http://127.0.0.1:3000/api/bots/main/stop -WebSession $member

# Or API automation with CONTROL_TOKEN configured
$headers = @{ 'X-Control-Token' = $env:CONTROL_TOKEN }
Invoke-RestMethod -Method Post -Uri http://127.0.0.1:3000/api/bots/main/server -Headers $headers `
  -ContentType 'application/json' -Body '{"guildId":"<SERVER_ID>"}'
Invoke-RestMethod -Method Post -Uri http://127.0.0.1:3000/api/bots/main/voice/join -Headers $headers `
  -ContentType 'application/json' -Body '{"guildId":"<SERVER_ID>","channelId":"<VOICE_CHANNEL_ID>"}'

# Phase 3: enable Auto-Join + Auto-Mute, then speak
Invoke-RestMethod -Method Patch -Uri http://127.0.0.1:3000/api/bots/main/voice/controls -Headers $headers `
  -ContentType 'application/json' -Body '{"autoJoin":true,"autoJoinGuildId":"<SERVER_ID>","autoMute":true,"sensitivity":"medium"}'
Invoke-RestMethod -Method Post -Uri http://127.0.0.1:3000/api/bots/main/voice/tts -Headers $headers `
  -ContentType 'application/json' -Body '{"text":"Vanakkam","voice":"ta-IN-PallaviNeural"}'
```

---

## Security notes

- Use **official bot tokens only**; never use user/self-bot tokens. Tokens are passed only to `discord.js` (`client.login`).
- Keep `.env` and `data/` out of version control (`.gitignore` excludes `.env`, `.env.*` except `.env.example`, `node_modules/`, `data/`, `*.log`). License keys are bearer credentials: anyone with an active key can sign into the dashboard.
- Set a strong `ADMIN_PASSWORD` (≥ 8 chars; longer is better) and, if exposing the dashboard beyond localhost, use HTTPS at the proxy so cookies get `Secure`, keep `HOST` as narrow as possible, and set a long random `CONTROL_TOKEN` if API automation is needed.
- Bot tokens, `CONTROL_TOKEN` and `ADMIN_PASSWORD` are non-enumerable config properties, never returned by APIs, and redacted from logs (registered secrets, Discord-looking token strings, `HS-XXXX-XXXX-XXXX` keys and sensitive keys such as `token`, `authorization`, `password`, `apiKey`). Dynamically added bot tokens are persisted only in git-ignored `data/bots.json` (for reload across restarts), registered as logger secrets at startup/add, and exposed publicly only as `tokenMasked`. Audit entries store only masked keys and bot IDs.
- Revoking or deleting a key invalidates existing member sessions server-side on the next request (both in memory and in the persisted session store). Admin and member sessions use separate cookies and separate session stores, both persisted in `data/sessions.json` as hashes only and valid for up to 30 days unless ended explicitly.
- Admin API responses intentionally include full license keys for the authenticated admin so keys can be viewed/copied; all other responses only show masked keys (`HS-****-****-ABCD`).
- All frontend DOM is built with `textContent`/DOM APIs only; no untrusted HTML is injected.
- Voice connections use the official `@discordjs/voice` `joinVoiceChannel` with `selfMute: false` / `selfDeaf: false` and a per-bot `group` (`group: botId`); every lookup uses `getVoiceConnection(guildId, botId)` so another bot's connection in the same guild/VC is never reused or destroyed. Leaving voice cleans up the connection, receiver subscriptions, loudness listeners and any active relay/TTS playback.
- Soundboard uploads require the same control API auth and same-origin checks as every other mutating route. The server validates the clip label, extension, declared `Content-Type`, non-empty body and size limit before writing; stored names are always generated `clip_<hex>.<ext>` ids inside `data/soundboard/` (the user-supplied filename contributes only its validated extension), and `getClipPath` rejects any path traversal or missing file. Each bot plays through its own `VoiceController`/`AudioPlayer`/stream with `inlineVolume`, so one bot finishing, being stopped or being deleted never interrupts another bot's playback.
- Auto-Mute only ever calls `setMute(true, ...)`; there is no code path that auto-unmutes a member. Muted members can still be unmuted manually in Discord by someone with permission.
- Live Voice Relay WebSocket upgrades enforce same-origin and authenticate with the `hs_license` cookie or `X-Control-Token` header; query-string tokens are never accepted. Relay frames are capped at 256 KB and per-connection/deflate are disabled.
- `Permissions-Policy` is `camera=(), microphone=(self), geolocation=()` so only the same-origin dashboard can request microphone access for the Live Relay; the HTTP security headers keep strict CSP (`connect-src 'self'`, `script-src 'self'`), which permits the same-origin WebSocket without inline code.

---

## Tests

`npm test` runs the `node --test` suite (**186 tests**) using **fake Discord and fake voice clients** - no real tokens, Discord network connections or audio devices are needed:

- `config.test.js` - env parsing, defaults, auto-discovery, validation, secret non-enumerability, Phase 2 settings (`ADMIN_PASSWORD`, `STARTUP_STAGGER_MS`, `DATA_DIR`), dynamic bot helpers (`normalizeBotToken`, `deriveBotId`, `buildDynamicBotConfig`), and `VOICE_READY_TIMEOUT_MS` global/per-bot validation.
- `dataStore.test.js` — license key format/generation/masking, `LicenseStore` persistence/revoke/remove/corrupt-file handling, `AuditLog` newest-first bounds, `BotSettingsStore`, `DynamicBotStore` validation/persistence/masking/reload, `maskBotToken`, `removeBotData`.
- `auth.test.js` — license login/session/logout, revoked/deleted invalidation, session TTL, persistent session store (cookie + survival across `AuthService` restarts + key-deletion invalidation), admin login/disabled mode, rate limiter, cookie/same-origin helpers.
- `presence.test.js` — activity/status normalization, patch validation, discord.js payload mapping.
- `recovery.test.js` — backoff math and `RestartPolicy` sliding-window breaker.
- `logger.test.js` — ring buffer, filtering, redaction (including license keys), sanitization, subscriptions.
- `voice.test.js` - `VoiceController` join/status/replace/leave, `waitForReady` ready/timeout/disconnect semantics, per-bot `group` isolation with two-arg `getVoiceConnection(guildId, botId)` lookups, real `@discordjs/voice` load check, per-bot `loadServer` / `joinVoice` / `leaveVoice` / `saveVoiceSetting`, readiness waiting (never exposing `connecting` as connected), join timeout/early-disconnect socket destruction, missing-`Connect` fast failure (`403 VOICE_MISSING_PERMISSION`, no socket opened), reconnect-stuck-`connecting` watchdog cleanup, channel-type and guild validation, backup persistence and stop/restart/crash cleanup.
- `botInstance.test.js` — start/stop/restart, presence updates, crash recovery, breaker limit, fatal errors, login timeout, gateway watchdog, stable reset, close codes.
- `engine.test.js` — multi-bot registration, isolated failures, individual controls, status/summary, log scoping.
- `engine.phase2.test.js` — staggered Start All timing, cancellation on Stop All/new Start All, restart-all, per-bot server/VC independence through the engine, backup restore across engine restart, stagger normalization.
- `app.integration.test.js` — real HTTP server on an ephemeral port: static assets + security headers, `/health`/`/status`, control API, presence validation, CSRF, control-token auth, logs, SSE replay/live stream, crash recovery, zero-bot startup, shutdown.
- `phase2.integration.test.js` — real HTTP server: license login/session/logout + control via license cookie, cross-origin rejection, admin login/list/generate/revoke/delete/audit/disabled mode, session separation, rate limiting with `Retry-After`, master controls, per-bot Load Server / Join VC / Leave VC / Save VC, `VOICE_ERROR` mapping, secret non-leakage, and on-disk persistence.
- `voiceTools.test.js` — Phase 3 settings normalization/patch validation, `BotSettingsStore` `voiceControls` persistence (without altering Phase 2 voice backups), `analyzePcm16le`, `LoudnessAnalyzer` (sustain/gap/once-only/sensitivity presets), TTS catalog + request validation/SSML escaping, `TtsService` success/error wrapping.
- `phase3.voice.test.js` — Phase 3 bot-level behavior with fake voice library: settings persistence/live apply, Auto-Join/Auto-Leave watchdog (join, channel moves, ignore bots, catch-up on ready, pending humans, switch to the most populated active VC when the current VC empties, leave only when no guild VC has non-bot members), Auto-Mute (sustained loud audio, no unmute, sensitivity changes, receiver subscriptions, cleanup), Manual TTS (`arbitrary` input, replacement, errors → 502), Live Relay (mono→stereo PCM, `maxMissedFrames`, replace/stop/leave/cleanup), and multi-bot isolation (two bots in the same guild/VC with unique `group`s and independent connections).
- `phase3.integration.test.js` — real HTTP + WebSocket server: Phase 3 API auth/validation/error mapping, Permissions-Policy, settings persistence on disk, auto-join/auto-mute wiring, TTS playback + completion, and Live Relay WebSocket upgrade rejections (401/403/400/404/409), cookie/header auth, binary PCM streaming, ping/pong, clean stop, abrupt disconnect, TTS/leave replacement cleanup.
- `phase4.integration.test.js` - real HTTP server + engine: persistent license & admin sessions across an app restart, 1-bot-per-VC Auto-Join distribution (occupied VCs skipped, sticky occupied VC stays put when another VC becomes busier, forced shared VC drains to one bot and remaining idle bots distribute across active VCs), immediate idle-bot dispatch to a newly active free VC while the sticky bot stays put with the user-joined  sticky-skip  idle-dispatch log sequence, timed-out `connecting` joins releasing claims/occupants without retry loops, Auto-Join skipping active VCs where bots lack `Connect` permission while still dispatching idle bots to allowed free VCs, and `POST /api/bots/load-server`, `POST /api/bots/join-all`, `POST /api/bots/leave-all` (auth required, controls every online bot).
- `phase5.dynamicBots.test.js` — real HTTP server + engine: Admin-only `GET/POST /api/admin/bots` and `DELETE /api/admin/bots/:botId` (401 without admin session, 503 when admin disabled, 405 wrong method, 400 invalid input without token leakage, duplicate ID/token rejection), live add + start + persistence to `data/bots.json` and reload across app restarts, masked tokens across all API/log/audit responses, and live removal destroying the client/voice connection, clearing saved settings and rebalancing idle Auto-Join bots.
- `soundboard.test.js` — `SoundboardStore` clip persistence across reloads (exact `{ id, label, filename, createdAt }` metadata, generated `clip_<hex>.<ext>` filenames, audio bytes on disk), label/extension/content-type/empty/oversize validation, safe filename handling (`..` traversal ignored), deletion of metadata + files, missing-file detection, malformed-metadata sanitisation, corrupt-file handling and `normalizeVolume`.
- `soundboard.integration.test.js` — real HTTP server + engine with a dynamic third bot: soundboard auth/cross-origin guards, clip upload/list/delete over HTTP, all upload error mappings, `409 NO_BOTS_IN_VOICE` when no bot is in voice (all bots reported `skipped-not-connected`), concurrent playback on two bots sharing the **same VC** plus the dynamic bot (independent audio resources, streams, players and connections, no per-VC deduplication, per-bot `playing` statuses, inline volume, `arbitrary` input), one bot finishing without affecting the others, replay replacement per bot, single-bot targeting, Stop All / stop-one without disconnecting voice, deleting a currently playing clip stops it safely, and on-disk metadata/file persistence.
- `realClient.test.js` — verifies the installed `discord.js` v14 exposes the expected `Client`, intents, `ActivityType` values and client events.
- `hygiene.test.js` — LICENSE, `.gitignore`, `.env.example` placeholders, dependency list, CSP-friendly dashboard + admin HTML, logo PNG validity, no self-bot auth patterns.

---

## Project layout

```
hvn-x-jp/
├── .env.example          # documented env template with placeholders only
├── .gitignore
├── LICENSE               # MIT, copied from the original repository
├── package.json
├── railway.json          # optional Railway deploy config (npm start, /health)
├── public/
│   ├── index.html        # HEAVEN SOCIETY dashboard markup
│   ├── admin.html        # admin panel markup
│   ├── styles.css        # shared theme (dark + neon blue + fonts)
│   ├── dashboard.js      # dashboard client logic
│   ├── admin.js          # admin panel client logic
│   ├── logo.png          # 256×256 HEAVEN SOCIETY logo (nav + favicon)
│   └── logo.png.jpeg     # original logo artwork source
├── src/
│   ├── index.js          # entrypoint: dotenv, signals, process handlers
│   ├── app.js            # wires config, logger, stores, auth, engine, health server
│   ├── config.js         # env parsing & validation, non-enumerable secrets
│   ├── presence.js       # status/activity validation & payloads
│   ├── recovery.js       # backoff + RestartPolicy
│   ├── logger.js         # ring-buffer logger with redaction
│   ├── dataStore.js      # LicenseStore, AuditLog, BotSettingsStore, DynamicBotStore (atomic JSON)
│   ├── auth.js           # session stores, login rate limiter, cookie/CSRF helpers
│   ├── voice.js          # VoiceController (@discordjs/voice): join, playback, receiver, leave
│   ├── voiceTools.js     # Phase 3 helpers: settings validation, loudness analyzer, TTS service
│   ├── soundboard.js     # SoundboardStore: validated MP3/WAV/OGG clip storage + atomic metadata
│   ├── discordFactory.js # official discord.js Client factory
│   ├── botInstance.js    # per-bot lifecycle, presence, guild lookup, voice, Phase 3 watchdog/relay/auto-mute/TTS, recovery
│   ├── engine.js         # MultiBotEngine manager (staggered bulk actions, Phase 3 bot methods)
│   └── health.js         # HTTP server, auth/admin/control API, SSE, Voice Relay WebSocket, static assets
├── data/                 # runtime JSON stores (git-ignored, created on first write)
│   ├── bot-settings.json # per-bot Phase 2 VC backups + Phase 3 voiceControls
│   ├── bots.json         # dynamically added bots (name, token, guildId, voice defaults)
│   ├── licenses.json     # admin-generated license keys
│   ├── sessions.json     # hashed server-side login/admin sessions
│   ├── audit-log.json    # admin/license/dynamic-bot audit trail (no raw secrets)
│   ├── soundboard.json   # uploaded clip metadata: { version: 1, clips: [{ id, label, filename, createdAt }] }
│   └── soundboard/       # uploaded clip audio files stored as clip_<hex>.<mp3|wav|ogg>
└── test/                 # node:test suites + fake Discord/voice helpers (incl. phase3.*, phase4.*, phase5.*)
```

The `/health` monitoring and logging ideas are adapted from the original repository's `server.js`; all original files outside `hvn-x-jp/` are left untouched.

---

## Not in Phase 4

Reserved for later phases and intentionally **not** implemented (do not begin without explicit approval): music/YouTube streaming queues (the Soundboard is one-shot clip playback, not a queue), command handling, automated member-VC movement (moving members between channels), license usage quotas, and multi-admin accounts.
