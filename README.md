Discord Self-Bot Infrastructure

Tokens are read from the `.env` file (values there override `config.json`).

Setup:

1. Copy `.env.example` to `.env` (or reuse the existing `.env`).
2. Add your tokens in one of three ways:

   A) Numbered keys (no TOKENS list needed):
      TOKEN_1=token1
      TOKEN_2=token2
      TOKEN_1_MUTED=true          (optional per-token setting)

   B) Named keys:
      TOKENS=main,alt
      TOKEN_MAIN=token1
      TOKEN_ALT=token2
      TOKEN_MAIN_VC_CHANNEL=123456789012345678   (optional)

   C) Single token:
      TOKEN=token

3. Shared settings: `GUILD_ID`, `VC_CHANNEL`, `MUTED`, `DEAFEN`, `VIDEO`, `STREAM`,
   `ACTIVITIES`, `STATUSES`, `ACTIVITY_ROTATE_MIN`, `ACTIVITY_ROTATE_MAX`.
   Override any of them per token with `<TOKEN_NAME>_<SETTING>`
   (e.g. `TOKEN_1_STREAM=true`).

4. Run `npm i` to install modules, then `node .` (or `npm start`).

Only the first token streams; the rest stay in voice and take turns showing a
game (current .env):

    VIDEO=false
    STREAM=false
    TOKEN_1_STREAM=true
    TOKEN_1_VIDEO=false

`TOKEN_1_STREAM` enables `Go Live` for that token only. Since `STREAM` defaults to
`false`, every other token joins the voice channel without a camera or stream.
Camera is off for every token (`VIDEO=false`), including `TOKEN_1`, and streaming
works without enabling the camera. If a `Go Live` ever fails to appear, setting
`TOKEN_1_VIDEO=true` is the fallback (the camera tile will then show). A token
with `STREAM=true` is always kept in voice, so the stream does not vanish during
an account rotation.

Go Live watchdog (streaming tokens only):

    STREAM_REFRESH_MINUTES=10

- The stream request (`op 18`) is re-sent every 10 minutes. While Go Live is
  alive this is a no-op, so it is safe to keep enabled.
- If Discord ends the stream for any reason (`STREAM_DELETE`), it is restarted
  automatically as soon as the account is back in voice.
- After a gateway resume or a voice rejoin, Go Live is started again
  automatically. Only the first voice confirmation after a join triggers it, so
  other members joining/leaving the channel cannot restart the stream.

Presence / activities (each account looks different and rotates):

    ACTIVITIES=Valorant,Minecraft,Counter-Strike 2,Spotify|listening,YouTube|watching
    STATUSES=online,idle
    ACTIVITY_ROTATE_MIN=180
    ACTIVITY_ROTATE_MAX=600

- Each token gets its own shuffled order of `ACTIVITIES`, so accounts never show
  the same game at the same time.
- The activity changes every 3-10 minutes (random between the two bounds, in seconds).
- `Name|type` supports `playing` (default), `listening`, `watching`, `competing`.
- Game names are looked up in Discord's detectable-app list, so they render with
  the real game icon and a "for X minutes" timer.
- Force a specific app id with `Name|type|app_id`, e.g.
  `Valorant|playing|700136079562375258`, or shorthand `Name|app_id`.
- `STATUSES` is the pool of presence statuses picked on each rotation
  (`afk` is enabled automatically for `idle`).
- Per-token lists work too: `TOKEN_2_ACTIVITIES=Minecraft,Elden Ring`.
- Old `STATUS_TEXT` / `config.json` `ACTIVITY` values are still used as a fallback
  when `ACTIVITIES` is not set.

Account rotation (all in voice, only a few show a game):

    ROTATION_ENABLED=true
    ALL_IN_VOICE=true
    ACTIVE_ACCOUNTS_MIN=2
    ACTIVE_ACCOUNTS_MAX=3
    SESSION_MIN_MINUTES=20
    SESSION_MAX_MINUTES=45
    JOIN_STAGGER_MIN=15
    JOIN_STAGGER_MAX=75
    LEAVE_STAGGER_MIN=5
    LEAVE_STAGGER_MAX=35
    CONNECT_STAGGER_MAX=25
    HUMANIZE=true

- By default (`ALL_IN_VOICE=true`) **every account stays in the voice channel**.
  Only 2-3 of them show a game at any moment; the rest sit in voice with no
  activity, like normal members who are not playing anything. The log calls
  these "in voice without activity", not "left".
- Every round a new group is picked (accounts that had no activity the longest
  go first), and their activity changes with a random delay, so the channel
  never flips all at once.
- `ALL_IN_VOICE=false` switches to the stricter mode: only the chosen group is
  in voice at all; the rest are online outside the channel.
- A token with `STREAM=true` is always kept in voice, so `Go Live` stays up
  during the activity rotation.
- `SESSION_*` is the length of one round in minutes (decimals allowed).
  `JOIN_STAGGER_*` / `LEAVE_STAGGER_*` are seconds between two accounts starting
  or stopping their activity. `CONNECT_STAGGER_MAX` spreads the initial logins
  and voice joins.
- `HUMANIZE=true` gives each account a stable, realistic OS/browser identity
  (Windows/Chrome, Windows/Firefox, macOS/Safari, ...), restarts the game timer
  each time an activity appears, and jitters the 5-minute voice keepalive so
  sessions never act in lockstep.
- Set `ROTATION_ENABLED=false` to give every account a game and keep it in voice
  permanently.

This removes the most obvious bot patterns (all accounts joining at once,
showing the same game, staying in the same channel 24/7), but it cannot make
self-bots safe. Discord can still revoke user tokens at any time.

The presence is cosmetic: Discord shows the game, icon and elapsed time for the
accounts that are currently in the activity rotation; the others stay in voice
without a game. The Go Live stream itself is a black canvas because streaming
actual gameplay needs a WebRTC media pipeline (a real browser/game capture),
which this gateway-only script does not run.

Railway hosting:

1. Push this folder to a GitHub repo. `.env`, `tokens.txt` and `tokens1.txt` are
   already ignored, so no tokens are uploaded.
2. In Railway: **New Project -> Deploy from GitHub repo** and pick the repo.
   Nixpacks detects Node automatically and runs `npm ci`; `railway.json` only
   sets the builder plus `npm start` and the health check.
3. Open the service -> **Variables -> Raw Editor**, paste your local `.env`
   contents (the whole file, comments included) and click **Deploy**.
   Railway injects `PORT` itself - do not set it manually.
4. `server.js` serves `/health` (and `/status`), so the Railway health check
   passes even before the bots finish connecting. It returns JSON with uptime,
   the current rotation round and, for every account, whether it is connected,
   identified, in voice, showing a game, streaming, how many reconnects it had,
   and its last error. Example:

       {
         "status": "ok",
         "uptime": 86400,
         "rotation": { "rounds": 42, "activeGame": ["TOKEN_1", "TOKEN_3"] },
         "accounts": [
           {
             "name": "phxontop",
             "connected": true,
             "inVoice": true,
             "activity": "active",
             "streaming": true,
             "reconnects": 0,
             "lastError": null
           }
         ]
       }

   If an account is not in voice after a day, open `/health` and check that
   account: `lastError` and `connected: false` tell you whether the token was
   revoked (`401` / gateway close `4004`) or the connection is still retrying.

Railway variables override the local `.env`, so the container always uses the
values you pasted in the dashboard. To add/remove bots later, just edit the
variables in Railway (e.g. `TOKEN_5=...`) and redeploy.

Reconnection behaviour:

- **Gateway drops** are retried with exponential backoff (2s -> 60s, capped,
  plus jitter), and the Discord session is resumed so the bot does not need to
  log in again from scratch.
- **Zombie sockets** (connected but no heartbeat ACK) are detected and replaced.
- **`op 7` / `op 9`** (Discord reconnect / invalid session) are handled, a
  non-resumable session forces a clean identify.
- **Voice joins** are confirmed by `VOICE_SERVER_UPDATE` (Discord does not always
  echo a self `VOICE_STATE_UPDATE` back to the same session). If no confirmation
  arrives within 20s, a real join is retried. Updates caused by other members are
  ignored so they do not restart the stream.
- The voice state is re-asserted every 5-6.5 minutes (jittered per account),
  which recovers from silent drops without disturbing an active Go Live stream.
- **Voice state survives a gateway reconnect.** The bot remembers that it was
  already in voice, re-sends `op 4` as a no-op and does not start a false
  "join was not accepted" retry loop when Discord (correctly) sends no new
  `VOICE_SERVER_UPDATE`.
- **Voice drops / moves** reported by `VOICE_STATE_UPDATE` trigger an immediate
  rejoin (fast backoff 2s -> ~21s for the first 10 attempts, then a retry every
  60s indefinitely so a long Discord outage still recovers). `TOKEN_1`'s Go Live
  stream is restarted after every rejoin/resume.
- **Go Live** is watched separately: `STREAM_CREATE` marks it alive,
  `STREAM_DELETE` restarts it, and it is refreshed every
  `STREAM_REFRESH_MINUTES` (default 10) in case Discord dropped it silently.
  Because `op 18` is a no-op while streaming, the refresh cannot create a
  duplicate stream.
- **Non-resumable sessions** (4003/4007/4009) are re-identified cleanly instead
  of being resumed.
- **Fatal codes** 4004/4010/4011/4013/4014 are not retried; they mean the token
  is revoked or the account cannot connect. Replace that token in Railway.
- Gateway disconnects reconnect in 2s, so a short network blip is invisible.

Notes:
- A token written on multiple lines is only connected once.
- Tokens are masked in logs (`MTU2...zaKE`).
- On 4004/4014 (invalid token / no permission) the token is not retried.
- Never share the `.env` file; it is listed in `.gitignore`.
