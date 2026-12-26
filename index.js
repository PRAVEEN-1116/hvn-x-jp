const asciiArt = `
\x1b[31m
 ___  ___  _______   ________  ___      ___ _______   ________
|\\  \\|\\  \\|\\  ___ \\ |\\   __  \\|\\  \\    /  /|\\  ___ \\ |\\   ___  \\
\\ \\  \\\\\\  \\ \\   __/|\\ \\  \\|\\  \\ \\  \\  /  / | \\   __/|\\ \\  \\\\ \\  \\
 \\ \\   __  \\ \\  \\_|/_\\ \\   __  \\ \\  \\/  / / \\ \\  \\_|/_\\ \\  \\\\ \\  \\
  \\ \\  \\ \\  \\ \\  \\_|\\ \\ \\  \\ \\  \\ \\    / /   \\ \\  \\_|\\ \\ \\  \\\\ \\  \\
   \\ \\__\\ \\__\\ \\_______\\ \\__\\ \\__\\ \\__/ /     \\ \\_______\\ \\__\\\\ \\__\\
    \\|__|\\|__|\\|_______|\\|__|\\|__|\\|__|/       \\|_______|\\|__| \\|__|
\x1b[0m
`;
console.log(asciiArt);

require('dotenv').config({ quiet: true });
const { stats } = require('./server');

const axios = require('axios');
const WebSocket = require('ws');
const config = require('./config.json');

// One failed token or socket must never take down the whole process.
process.on('uncaughtException', (error) => {
    console.error('💥 Uncaught exception (process kept alive):', error);
});

process.on('unhandledRejection', (reason) => {
    console.error('💥 Unhandled promise rejection (process kept alive):', reason);
});

const SETTING_KEYS = [
    'GUILD_ID',
    'VC_CHANNEL',
    'MUTED',
    'DEAFEN',
    'VIDEO',
    'STREAM',
    'STATUS_TEXT',
    'ACTIVITIES',
    'STATUSES',
    'ACTIVITY_ROTATE_MIN',
    'ACTIVITY_ROTATE_MAX'
];
// Global-only keys. They are listed here so that names like
// `TOKEN_1_ACTIVE_ACCOUNTS_MIN` are never mistaken for a token.
const ROTATION_KEYS = [
    'ROTATION_ENABLED',
    'ACTIVE_ACCOUNTS_MIN',
    'ACTIVE_ACCOUNTS_MAX',
    'SESSION_MIN_MINUTES',
    'SESSION_MAX_MINUTES',
    'JOIN_STAGGER_MIN',
    'JOIN_STAGGER_MAX',
    'LEAVE_STAGGER_MIN',
    'LEAVE_STAGGER_MAX',
    'CONNECT_STAGGER_MAX',
    'HUMANIZE'
];

const TOKEN_SETTING_SUFFIX = new RegExp(`_(${[...SETTING_KEYS, ...ROTATION_KEYS].join('|')})$`);

// Idle accounts look like a normal member who is online but not in a game.
const IDLE_STATUSES = ['online', 'online', 'idle'];

// Real Discord clients report a small set of OS/browser pairs. Picking one per
// account (and keeping it stable across reconnects) avoids five identical
// "Linux/Firefox" logins from the same host.
const IDENTITIES = [
    { $os: 'Windows', $browser: 'Chrome', $device: '' },
    { $os: 'Windows', $browser: 'Firefox', $device: '' },
    { $os: 'Windows', $browser: 'Edge', $device: '' },
    { $os: 'Mac OS X', $browser: 'Chrome', $device: '' },
    { $os: 'Mac OS X', $browser: 'Safari', $device: '' },
    { $os: 'Linux', $browser: 'Firefox', $device: '' }
];

const DEFAULT_ACTIVITIES = [
    'Valorant',
    'Minecraft',
    'Counter-Strike 2',
    'League of Legends',
    'Apex Legends',
    'Rocket League',
    'Grand Theft Auto V',
    'Fortnite',
    'Elden Ring',
    'Genshin Impact',
    'Spotify|listening',
    'YouTube|watching'
];
const ACTIVITY_TYPES = { playing: 0, listening: 2, watching: 3, competing: 5 };
const VALID_STATUSES = ['online', 'idle', 'dnd', 'invisible'];

function maskToken(token) {
    const value = String(token);
    if (value.length <= 10) return '*'.repeat(value.length);
    return `${value.slice(0, 4)}...${value.slice(-4)}`;
}

function parseBool(value, fallback = false) {
    if (value === undefined || value === null) return fallback;
    const normalized = String(value).trim().toLowerCase();
    if (!normalized) return fallback;
    if (['1', 'true', 'yes', 'y', 'on'].includes(normalized)) return true;
    if (['0', 'false', 'no', 'n', 'off'].includes(normalized)) return false;
    console.warn(`⚠️  Invalid boolean value "${value}", using ${fallback}.`);
    return fallback;
}

function parseSeconds(value, fallback) {
    const seconds = Number.parseFloat(value);
    return Number.isFinite(seconds) && seconds >= 0 ? seconds : fallback;
}

function pick(...values) {
    return values.find(value => value !== undefined && value !== null && String(value).trim() !== '');
}

function parseActivities(raw) {
    const source = pick(raw) ? String(raw) : '';
    const entries = source.split(/[,\n]/).map(entry => entry.trim()).filter(Boolean);
    const list = entries.length ? entries : DEFAULT_ACTIVITIES;

    return list
        .map(entry => {
            const [name, second, third] = entry.split('|').map(part => part.trim());
            let typeName = second;
            let applicationId = third;

            // "Name|700136079562375258" (app id as second field) means Playing
            if (second && /^\d{5,}$/.test(second) && !third) {
                typeName = 'playing';
                applicationId = second;
            }

            const type = ACTIVITY_TYPES[(typeName || 'playing').toLowerCase()];
            return {
                name,
                type: type === undefined ? 0 : type,
                application_id: applicationId && /^\d{5,}$/.test(applicationId) ? applicationId : undefined
            };
        })
        .filter(activity => activity.name);
}

function parseStatuses(raw) {
    const list = String(raw || '')
        .split(',')
        .map(status => status.trim().toLowerCase())
        .filter(status => VALID_STATUSES.includes(status));

    return list.length ? list : ['online', 'idle'];
}

function shuffleForToken(list, token) {
    const result = list.slice();
    let seed = 0;
    for (const char of String(token)) seed = (seed * 31 + char.charCodeAt(0)) % 2147483647;

    for (let i = result.length - 1; i > 0; i--) {
        seed = (seed * 1103515245 + 12345) % 2147483648;
        const j = seed % (i + 1);
        [result[i], result[j]] = [result[j], result[i]];
    }

    return result;
}

function identityForToken(token) {
    let seed = 7;
    for (const char of String(token)) seed = (seed * 31 + char.charCodeAt(0)) % 2147483647;
    return IDENTITIES[seed % IDENTITIES.length];
}

function randomBetween(min, max) {
    return min + Math.random() * Math.max(0, max - min);
}

function randomOrder(list) {
    const result = list.slice();
    for (let i = result.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [result[i], result[j]] = [result[j], result[i]];
    }
    return result;
}

// Few accounts active at a time, then swap. This keeps the load on Discord low
// and makes the group look like friends who come and go instead of a farm.
function readRotationSettings() {
    const enabled = parseBool(pick(process.env.ROTATION_ENABLED), true);

    // true (default): every account stays in voice, only the game activity rotates.
    // false: only the active subset is in voice at all.
    const allInVoice = parseBool(pick(process.env.ALL_IN_VOICE), true);

    const activeMin = Math.max(1, Math.round(parseSeconds(pick(process.env.ACTIVE_ACCOUNTS_MIN), 2)));
    const activeMax = Math.max(activeMin, Math.round(parseSeconds(pick(process.env.ACTIVE_ACCOUNTS_MAX), 3)));

    // Minutes, floats allowed so the behaviour can be tested quickly.
    const sessionMin = Math.max(0.05, parseSeconds(pick(process.env.SESSION_MIN_MINUTES), 20));
    const sessionMax = Math.max(sessionMin, parseSeconds(pick(process.env.SESSION_MAX_MINUTES), 45));

    const joinMin = parseSeconds(pick(process.env.JOIN_STAGGER_MIN), 15);
    const joinMax = Math.max(joinMin, parseSeconds(pick(process.env.JOIN_STAGGER_MAX), 75));

    const leaveMin = parseSeconds(pick(process.env.LEAVE_STAGGER_MIN), 5);
    const leaveMax = Math.max(leaveMin, parseSeconds(pick(process.env.LEAVE_STAGGER_MAX), 35));

    return {
        enabled,
        allInVoice,
        activeMin,
        activeMax,
        sessionMinMs: sessionMin * 60 * 1000,
        sessionMaxMs: sessionMax * 60 * 1000,
        joinMinMs: joinMin * 1000,
        joinMaxMs: joinMax * 1000,
        leaveMinMs: leaveMin * 1000,
        leaveMaxMs: leaveMax * 1000
    };
}

const DETECTABLE_URL = 'https://discord.com/api/v9/applications/detectable';
let detectableApps = null;

async function attachApplicationIds(activities) {
    const missing = activities.filter(activity => !activity.application_id && activity.type === 0);
    if (!missing.length) return;

    if (!detectableApps) {
        try {
            const { data } = await axios.get(DETECTABLE_URL, { timeout: 20000 });
            detectableApps = new Map(
                (Array.isArray(data) ? data : []).map(app => [String(app.name).toLowerCase(), String(app.id)])
            );
        } catch (error) {
            console.warn(`⚠️  Could not load Discord's game list, icons/timers disabled: ${error.message}`);
            detectableApps = new Map();
        }
    }

    for (const activity of missing) {
        const id = detectableApps.get(activity.name.toLowerCase());
        if (id) activity.application_id = id;
    }
}

function readSettings(prefix) {
    const settings = {};
    const p = prefix ? `${prefix}_` : '';
    for (const key of SETTING_KEYS) {
        settings[key] = process.env[`${p}${key}`];
    }
    return settings;
}

function resolveSettings(prefix) {
    const tokenEnv = readSettings(prefix);
    const rotateMin = parseSeconds(pick(tokenEnv.ACTIVITY_ROTATE_MIN, process.env.ACTIVITY_ROTATE_MIN), 180);
    const rotateMax = Math.max(rotateMin, parseSeconds(pick(tokenEnv.ACTIVITY_ROTATE_MAX, process.env.ACTIVITY_ROTATE_MAX), 600));

    return {
        GUILD_ID: pick(tokenEnv.GUILD_ID, process.env.GUILD_ID, config.GUILD_ID),
        VC_CHANNEL: pick(tokenEnv.VC_CHANNEL, process.env.VC_CHANNEL, config.VC_CHANNEL),
        MUTED: parseBool(pick(tokenEnv.MUTED, process.env.MUTED), !!config.MUTED),
        DEAFEN: parseBool(pick(tokenEnv.DEAFEN, process.env.DEAFEN), !!config.DEAFEN),
        VIDEO: parseBool(pick(tokenEnv.VIDEO, process.env.VIDEO), config.VIDEO !== false),
        STREAM: parseBool(pick(tokenEnv.STREAM, process.env.STREAM), !!config.STREAM),
        ACTIVITIES: parseActivities(
            pick(tokenEnv.ACTIVITIES, process.env.ACTIVITIES, tokenEnv.STATUS_TEXT, process.env.STATUS_TEXT, config.ACTIVITY)
        ),
        STATUSES: parseStatuses(pick(tokenEnv.STATUSES, process.env.STATUSES, config.STATUSES)),
        ROTATE_MIN_MS: rotateMin * 1000,
        ROTATE_MAX_MS: rotateMax * 1000
    };
}

function collectTokenSources() {
    const sources = [];
    const seen = new Set();

    const add = (token, key) => {
        const value = String(token).trim().replace(/^['"]|['"]$/g, '');
        if (!value || seen.has(value)) return;
        seen.add(value);
        sources.push({ token: value, key });
    };

    const list = pick(process.env.TOKENS);

    if (list) {
        for (const entry of list.split(/[\s,]+/).filter(Boolean)) {
            const key = [entry, `TOKEN_${entry}`, `TOKEN_${entry.toUpperCase()}`]
                .find(candidate => pick(process.env[candidate]));

            if (key) {
                add(process.env[key], key);
            } else {
                add(entry, null);
            }
        }
    }

    if (!sources.length) {
        const tokenKeys = Object.keys(process.env)
            .filter(key => /^(TOKEN_.+|TOKEN|DISCORD_TOKEN)$/.test(key) && !TOKEN_SETTING_SUFFIX.test(key))
            .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

        for (const key of tokenKeys) {
            add(process.env[key], key);
        }
    }

    return sources;
}

async function checkTokens(tokens) {
    const validTokens = [];
    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i];
        console.log(`Checking token ${i + 1}: ${maskToken(token)}`);
        try {
            await axios.get('https://discord.com/api/v10/users/@me', {
                headers: { Authorization: `${token}` }
            });
            console.log(`Token ${i + 1} is valid: ${maskToken(token)}`);
            validTokens.push(token);
        } catch (error) {
            if (error.response && error.response.status === 401) {
                console.error(`Token ${i + 1} is invalid: ${maskToken(token)}`);
            } else {
                console.error(`Error checking token ${i + 1}:`, error.message);
                console.warn(`Keeping token ${i + 1} anyway, the gateway will decide.`);
                validTokens.push(token);
            }
        }
    }
    return validTokens;
}

const FATAL_CLOSE_CODES = new Set([4004, 4010, 4011, 4013, 4014]);
const MAX_VOICE_REJOIN_ATTEMPTS = 10;
const VOICE_CONFIRM_TIMEOUT_MS = 20000;
const VOICE_KEEPALIVE_MS = 5 * 60 * 1000;
// Re-send op 18 occasionally: a no-op while the stream is alive, and it
// recreates the stream if Discord silently dropped it.
const STREAM_REFRESH_MS = Math.max(60000, parseSeconds(pick(process.env.STREAM_REFRESH_MINUTES), 10) * 60000);

function ws_joiner(token, guildId, vcId, muted, deafen, video, stream, activities, statuses, rotateMinMs, rotateMaxMs, sessionState, account) {
    const session = sessionState || {
        attempts: 0,
        sessionId: null,
        resumeUrl: null,
        seq: 0,
        canResume: false,
        selfId: null
    };

    // Shared account state. The rotation director flips `mode` between
    // "active" (voice + game activity) and "idle" (online, no activity).
    const state = account || {
        mode: 'active',
        wantedVoice: true,
        lastActiveAt: 0,
        runtime: null
    };

    const identity = state.identity || IDENTITIES[0];
    const status = state.status || null;

    function updateStatus(patch) {
        if (status) Object.assign(status, patch);
    }

    let ws = null;
    let heartbeatInterval;
    let heartbeatAcked = true;
    let rotationTimer;
    let rejoinTimer;
    let rejoinCheckTimer;
    let streamTimer;
    let reconnectTimer;
    let keepaliveTimer;
    let activityIndex = 0;
    let socketOpen = false;
    // Voice state is shared across socket restarts: the voice connection can
    // survive a gateway reconnect, and re-sending op 4 then produces no
    // VOICE_SERVER_UPDATE (it is a no-op). Remembering the last confirmed
    // state prevents a false "join was not accepted" loop after every resume.
    let inVoice = state.inVoice === true;
    let voiceConfirmed = state.voiceConfirmed === true;
    let voiceChannel = null;
    let voiceRejoinAttempts = 0;
    let reconnecting = false;
    let streamStartedAt = 0;

    function markVoice(confirmed, present) {
        voiceConfirmed = confirmed;
        inVoice = present;
        state.voiceConfirmed = confirmed;
        state.inVoice = present;
    }

    const auth = {
        op: 2,
        d: {
            token: token,
            intents: 513,
            properties: identity
        }
    };

    const vc = {
        op: 4,
        d: {
            guild_id: guildId,
            channel_id: vcId,
            self_mute: muted,
            self_deaf: deafen,
            self_video: video
        }
    };

    const leaveData = {
        op: 4,
        d: {
            guild_id: guildId,
            channel_id: null,
            self_mute: muted,
            self_deaf: deafen,
            self_video: false
        }
    };

    const streamData = {
        op: 18,
        d: {
            type: "guild",
            guild_id: guildId,
            channel_id: vcId,
            preferred_region: "singapore"
        }
    };

    function send(payload) {
        if (!socketOpen || !ws) return false;

        try {
            ws.send(JSON.stringify(payload));
            return true;
        } catch (error) {
            console.error(`⚠️  Could not send to Discord for ${maskToken(token)}: ${error.message}`);
            return false;
        }
    }

    function cleanup() {
        clearInterval(heartbeatInterval);
        clearInterval(keepaliveTimer);
        clearTimeout(rotationTimer);
        clearTimeout(rejoinTimer);
        clearTimeout(rejoinCheckTimer);
        clearTimeout(streamTimer);
        clearTimeout(reconnectTimer);

        heartbeatInterval = undefined;
        keepaliveTimer = undefined;
        rotationTimer = undefined;
        rejoinTimer = undefined;
        rejoinCheckTimer = undefined;
        streamTimer = undefined;
        reconnectTimer = undefined;
    }

    function gatewayUrl() {
        if (session.canResume && session.resumeUrl) {
            return `${String(session.resumeUrl).replace(/\/$/, '')}/?v=9&encoding=json`;
        }

        return 'wss://gateway.discord.gg/?v=9&encoding=json';
    }

    function startHeartbeat(interval) {
        clearInterval(heartbeatInterval);
        heartbeatAcked = true;

        heartbeatInterval = setInterval(() => {
            if (!heartbeatAcked) {
                reconnect('heartbeat was not acknowledged');
                return;
            }

            heartbeatAcked = false;
            send({ op: 1, d: session.seq || null });
        }, interval);
    }

    function reconnect(reason) {
        if (reconnecting) return;

        reconnecting = true;
        socketOpen = false;
        updateStatus({ connected: false, identified: false, streaming: false });
        if (status) status.reconnects = (status.reconnects || 0) + 1;
        cleanup();

        if (ws) {
            try {
                ws.terminate ? ws.terminate() : ws.close();
            } catch (error) {
                // the socket is already gone
            }
        }

        session.attempts = Math.min(session.attempts + 1, 8);
        const wait = Math.min(60000, 2000 * 2 ** (session.attempts - 1)) + Math.floor(Math.random() * 1000);

        console.warn(`\x1b[33m🔄 ${maskToken(token)}: ${reason}. Reconnecting in ${(wait / 1000).toFixed(1)}s (attempt ${session.attempts}).\x1b[0m`);

        reconnectTimer = setTimeout(() => {
            ws_joiner(token, guildId, vcId, muted, deafen, video, stream, activities, statuses, rotateMinMs, rotateMaxMs, session, state);
        }, wait);
    }

    function toPresenceActivity(activity) {
        const payload = {
            name: activity.name,
            type: activity.type
        };

        if (activity.application_id) {
            payload.application_id = activity.application_id;

            // Only Play activities show the "for 12 minutes" timer next to the icon.
            // The timer restarts each time the activity appears, like relaunching the game.
            if (activity.type === 0) {
                activity.startedAt = Date.now();
                payload.timestamps = { start: activity.startedAt };
            }
        }

        return payload;
    }

    function sendPresence() {
        if (!session.selfId) return;

        if (state.mode === 'active') {
            const activity = activities[activityIndex % activities.length];
            const status = statuses[Math.floor(Math.random() * statuses.length)];
            activityIndex++;

            send({
                op: 3,
                d: {
                    since: status === 'idle' ? Date.now() : null,
                    activities: activity ? [toPresenceActivity(activity)] : [],
                    status: status,
                    afk: status === 'idle'
                }
            });
            return;
        }

        // Idle mode: online, but no game. This is what a normal member looks
        // like when they are not playing anything.
        const status = IDLE_STATUSES[Math.floor(Math.random() * IDLE_STATUSES.length)];

        send({
            op: 3,
            d: {
                since: status === 'idle' ? Date.now() : null,
                activities: [],
                status: status,
                afk: status === 'idle'
            }
        });
    }

    function schedulePresenceRotation() {
        const span = Math.max(0, rotateMaxMs - rotateMinMs);
        // Idle accounts change status less often than accounts in a game.
        const factor = state.mode === 'active' ? 1 : 3;
        const delay = rotateMinMs * factor + Math.random() * span * factor;

        rotationTimer = setTimeout(() => {
            sendPresence();
            schedulePresenceRotation();
        }, delay);
    }

    function joinVoice(reassert = false) {
        state.wantedVoice = true;

        // Not identified yet: READY will join once the session is up.
        if (!session.selfId) return;

        // A real join starts from "not in voice". A reconnect re-assert keeps
        // the existing confirmation, because op 4 is a no-op when Discord
        // still has the voice state and will not answer with a VSU.
        if (!send(vc)) return;

        if (!reassert) markVoice(false, false);

        updateStatus({ wantedVoice: true });

        if (reassert) {
            if (voiceConfirmed) updateStatus({ inVoice: true });
        } else {
            console.info(`\x1b[32m🎧 ${maskToken(token)} joining the voice channel (${vcId})...\x1b[0m`);

            clearTimeout(rejoinCheckTimer);
            rejoinCheckTimer = setTimeout(() => {
                rejoinCheckTimer = undefined;

                if (socketOpen && state.wantedVoice && !voiceConfirmed) scheduleRejoin('voice join was not accepted');
            }, VOICE_CONFIRM_TIMEOUT_MS);
        }

        scheduleStream();
        startKeepalive();
    }

    function leaveVoice(reason = 'rotation') {
        const wasWanted = state.wantedVoice;

        state.wantedVoice = false;
        markVoice(false, false);
        voiceChannel = null;
        updateStatus({ inVoice: false, wantedVoice: false });

        clearTimeout(rejoinTimer);
        clearTimeout(rejoinCheckTimer);
        clearInterval(keepaliveTimer);
        clearTimeout(streamTimer);

        rejoinTimer = undefined;
        rejoinCheckTimer = undefined;
        keepaliveTimer = undefined;
        streamTimer = undefined;

        if (!wasWanted) return;

        if (send(leaveData)) {
            console.info(`\x1b[33m🚪 ${maskToken(token)} left the voice channel (${reason}).\x1b[0m`);
        }
    }

    function scheduleStream(force = false) {
        if (!stream || !socketOpen || !state.wantedVoice) return;

        // Already started (or refreshed) recently: do not send op 18 again.
        // A forced call (first real voice confirmation, stream deleted) still
        // ignores a request made seconds ago but can recover a stale one.
        if (streamStartedAt) {
            const age = Date.now() - streamStartedAt;
            if (force ? age < 5000 : age < STREAM_REFRESH_MS) return;
        }

        if (streamTimer) return;

        streamTimer = setTimeout(() => {
            streamTimer = undefined;

            if (socketOpen && state.wantedVoice && send(streamData)) {
                streamStartedAt = Date.now();
                updateStatus({ streaming: true, lastGoLiveAt: streamStartedAt });
                console.log(`📺 Go Live started for ${maskToken(token)}.`);
            }
        }, 1500);
    }

    function startKeepalive() {
        clearInterval(keepaliveTimer);
        keepaliveTimer = undefined;

        if (!state.wantedVoice) return;

        // Discord may drop the voice state without telling us, so re-assert it.
        // Re-sending the same state is a no-op and does not disturb the stream.
        // The interval is staggered per account so sessions never talk in sync.
        const interval = VOICE_KEEPALIVE_MS + Math.floor(Math.random() * 90000);

        keepaliveTimer = setInterval(() => {
            if (!socketOpen || !state.wantedVoice) return;

            send(vc);

            // If Go Live ever dies without an event, this brings it back.
            if (stream && Date.now() - streamStartedAt >= STREAM_REFRESH_MS) {
                scheduleStream();
            }
        }, interval);
    }

    function handleVoiceServerUpdate(d) {
        if (d.guild_id && d.guild_id !== guildId) return;
        if (!state.wantedVoice) return;

        // Discord also emits VOICE_SERVER_UPDATE when other members join or
        // leave the channel. Only the first one after a join is ours.
        const wasConfirmed = voiceConfirmed || inVoice;

        markVoice(true, true);
        voiceRejoinAttempts = 0;
        updateStatus({ inVoice: true, lastJoinAt: Date.now() });

        clearTimeout(rejoinCheckTimer);
        rejoinCheckTimer = undefined;

        if (wasConfirmed) return;

        console.info(`\x1b[32m✅ ${maskToken(token)} is connected to the voice channel (${vcId}).\x1b[0m`);
        scheduleStream(true);
    }

    function isOwnStream(d) {
        if (!session.selfId) return false;
        if (d.user_id && d.user_id === session.selfId) return true;
        return typeof d.stream_key === 'string' && d.stream_key.split(':').pop() === session.selfId;
    }

    function handleStreamEvent(t, d) {
        if (!stream || !d || !isOwnStream(d)) return;

        if (t === 'STREAM_CREATE') {
            streamStartedAt = Date.now();
            updateStatus({ streaming: true, lastGoLiveAt: streamStartedAt });
            return;
        }

        // STREAM_DELETE: Discord ended the stream (voice drop, timeout, kick).
        console.warn(`\x1b[33m📺 ${maskToken(token)}: Go Live ended, restarting it...\x1b[0m`);
        streamStartedAt = 0;
        updateStatus({ streaming: false });

        if (state.wantedVoice) scheduleStream();
    }

    function setMode(mode) {
        const next = mode === 'active' ? 'active' : 'idle';

        if (state.mode === next) {
            if (next === 'active') joinVoice();
            return;
        }

        state.mode = next;
        sendPresence();
        updateStatus({ activity: next });

        if (next === 'active') {
            joinVoice();
        } else {
            leaveVoice('rotation');
        }
    }

    // Used when all accounts stay in voice: only the presence/activity changes.
    function setActivityMode(mode) {
        const next = mode === 'active' ? 'active' : 'idle';

        if (state.mode === next) return;

        state.mode = next;
        sendPresence();
        updateStatus({ activity: next });
    }

    function scheduleRejoin(reason) {
        if (rejoinTimer) return;
        if (!state.wantedVoice) return;

        let wait;

        if (voiceRejoinAttempts >= MAX_VOICE_REJOIN_ATTEMPTS) {
            // Never give up completely. After the fast attempts, keep trying
            // once a minute so a long Discord outage still recovers.
            wait = 60000 + Math.floor(Math.random() * 1500);
            console.warn(`\x1b[33m🔁 ${maskToken(token)} still not in voice (${reason}). Retrying in ${(wait / 1000).toFixed(0)}s.\x1b[0m`);
        } else {
            voiceRejoinAttempts += 1;
            wait = Math.min(30000, 2000 * voiceRejoinAttempts) + Math.floor(Math.random() * 1500);
            console.warn(`\x1b[33m🔁 ${maskToken(token)} ${reason}. Rejoining voice in ${(wait / 1000).toFixed(1)}s (attempt ${voiceRejoinAttempts}).\x1b[0m`);
        }

        rejoinTimer = setTimeout(() => {
            rejoinTimer = undefined;

            if (socketOpen && state.wantedVoice) joinVoice();
        }, wait);
    }

    function handleVoiceState(d) {
        if (!session.selfId || d.user_id !== session.selfId) return;
        if (d.guild_id && d.guild_id !== guildId) return;

        const channel = d.channel_id || null;
        const wasInVoice = inVoice || voiceConfirmed;
        voiceChannel = channel;

        if (channel === vcId) {
            const wasPresent = inVoice;
            markVoice(true, true);
            voiceRejoinAttempts = 0;
            updateStatus({ inVoice: true, lastJoinAt: Date.now() });

            clearTimeout(rejoinCheckTimer);
            rejoinCheckTimer = undefined;

            if (!wasPresent) {
                console.info(`\x1b[32m✅ ${maskToken(token)} confirmed in the voice channel.\x1b[0m`);
            }

            return;
        }

        markVoice(false, false);
        updateStatus({ inVoice: false });
        if (!wasInVoice || !state.wantedVoice) return;

        // Voice is gone, so Go Live is gone with it; restart after rejoin.
        if (stream) {
            streamStartedAt = 0;
            updateStatus({ streaming: false });
        }

        if (channel) {
            scheduleRejoin(`was moved to channel ${channel}`);
        } else {
            scheduleRejoin('left the voice channel');
        }
    }

    // Commands used by the rotation director. They are re-created on every
    // reconnect, so the director always talks to the live socket.
    state.runtime = {
        setMode,
        setActivityMode,
        isReady: () => socketOpen && !!session.selfId,
        isInVoice: () => inVoice === true
    };

    function handleDispatch(t, d) {
        if (t === 'READY') {
            const user = d.user || {};

            session.selfId = user.id || null;
            session.sessionId = d.session_id;
            session.resumeUrl = d.resume_gateway_url || null;
            session.canResume = true;
            session.attempts = 0;

            // Fresh identify: the old voice session is gone, so the next
            // VOICE_SERVER_UPDATE is a real (re)join.
            markVoice(false, false);
            voiceChannel = null;

            console.info(`\x1b[32m✅ ${maskToken(token)} logged in as ${user.username || maskToken(token)}.\x1b[0m`);
            updateStatus({
                connected: true,
                identified: true,
                name: user.username || (status && status.name) || maskToken(token)
            });
            sendPresence();
            schedulePresenceRotation();

            // Only join if the rotation director has marked this account active.
            if (state.wantedVoice) joinVoice();
            return;
        }

        if (t === 'RESUMED') {
            session.attempts = 0;

            // The voice state can survive a gateway resume. Do not reset it:
            // re-sending op 4 is then a no-op and Discord sends no VSU, which
            // used to look like a failed join and caused a retry loop.
            console.info(`\x1b[32m✅ ${maskToken(token)} session resumed.\x1b[0m`);
            updateStatus({
                connected: true,
                identified: true,
                inVoice: voiceConfirmed,
                streaming: streamStartedAt > 0
            });
            schedulePresenceRotation();

            if (state.wantedVoice) joinVoice(voiceConfirmed);
            return;
        }

        if (t === 'STREAM_CREATE' || t === 'STREAM_DELETE') {
            handleStreamEvent(t, d);
            return;
        }

        if (t === 'VOICE_SERVER_UPDATE') {
            handleVoiceServerUpdate(d);
            return;
        }

        if (t === 'VOICE_STATE_UPDATE') {
            handleVoiceState(d);
        }
    }

    function onOpen() {
        socketOpen = true;
        updateStatus({ connected: true });
        console.info(`\x1b[34m[WS] Connection opened for token: ${maskToken(token)}\x1b[0m`);
    }

    function onMessage(data) {
        let payload;

        try {
            payload = JSON.parse(data);
        } catch (error) {
            return;
        }

        const { op, d, t, s } = payload;

        if (typeof s === 'number') session.seq = s;

        switch (op) {
            case 10:
                if (session.canResume && session.sessionId) {
                    console.info(`\x1b[34m🔁 Resuming session for ${maskToken(token)}...\x1b[0m`);
                    send({ op: 6, d: { token, session_id: session.sessionId, seq: session.seq || null } });
                } else {
                    send(auth);
                }

                startHeartbeat(d.heartbeat_interval);
                break;

            case 11:
                heartbeatAcked = true;
                break;

            case 1:
                send({ op: 1, d: session.seq || null });
                break;

            case 7:
                reconnect('Discord requested a reconnect');
                break;

            case 9:
                console.warn(`\x1b[33m⚠️  ${maskToken(token)}: invalid session (resumable: ${d}).\x1b[0m`);

                if (!d) {
                    session.sessionId = null;
                    session.resumeUrl = null;
                    session.canResume = false;
                    session.seq = 0;
                }

                reconnect('invalid session');
                break;

            case 0:
                handleDispatch(t, d);
                break;
        }
    }

    function onClose(code, reason) {
        socketOpen = false;
        updateStatus({ connected: false, identified: false, inVoice: false, streaming: false });

        // reconnect() terminates the old socket itself, so its close event
        // arrives after the reconnect timer was scheduled. Cleaning up here
        // would cancel that timer and the account would never come back.
        if (reconnecting) return;

        cleanup();

        if (FATAL_CLOSE_CODES.has(code)) {
            const detail = reason ? `: ${String(reason)}` : '';
            updateStatus({ lastError: `closed ${code}${detail}` });
            console.error(`\x1b[31m🚫 ${maskToken(token)} rejected by Discord (code ${code}${detail}). Not reconnecting.\x1b[0m`);
            return;
        }

        // A stale sequence, expired session or unauthenticated socket can never be resumed.
        if (code === 4003 || code === 4007 || code === 4009) {
            session.sessionId = null;
            session.resumeUrl = null;
            session.canResume = false;
            session.seq = 0;
        }

        const detail = reason ? `: ${String(reason)}` : '';
        reconnect(`socket closed (${code}${detail})`);
    }

    function onError(error) {
        console.error(`⚠️  WebSocket error for ${maskToken(token)}: ${error.message || error}`);

        if (!socketOpen) reconnect('connection failed');
    }

    try {
        ws = new WebSocket(gatewayUrl());
    } catch (error) {
        reconnect(`could not open the gateway socket (${error.message})`);
        return;
    }

    ws.on('open', onOpen);
    ws.on('message', onMessage);
    ws.on('close', onClose);
    ws.on('error', onError);
}

// ---------------------------------------------------------------------------
// Rotation director
//
// Only a small subset of accounts sits in voice (and shows a game) at any
// moment. Every round a new subset is chosen with human-like delays between
// leaves and joins. The other accounts stay online with no activity, which is
// exactly what a normal guild member looks like when they are not playing.
// ---------------------------------------------------------------------------
function startRotation(accounts, settings) {
    if (!accounts.length) return;

    const forced = accounts.filter(account => account.settings.STREAM);
    let active = new Set();
    let round = 0;

    const later = (delayMs, fn) => setTimeout(fn, delayMs);

    function pickActiveSet() {
        const ready = accounts.filter(account => account.runtime && account.runtime.isReady());
        const pool = ready.length ? ready : accounts.slice();

        const must = pool.filter(account => forced.includes(account));
        const rotating = pool.filter(account => !must.includes(account));

        const maxActive = Math.min(settings.activeMax, pool.length);
        const minActive = Math.min(settings.activeMin, maxActive);
        const desired = minActive + Math.floor(Math.random() * (maxActive - minActive + 1));
        const count = Math.max(1, Math.min(pool.length, Math.max(must.length, desired)));

        // Accounts that have been idle the longest are picked first, with some
        // jitter so the order is not perfectly predictable.
        const jitter = (settings.sessionMinMs + settings.sessionMaxMs) * 0.15;
        const ordered = rotating
            .map(account => ({ account, score: account.lastActiveAt + Math.random() * jitter }))
            .sort((a, b) => a.score - b.score)
            .map(entry => entry.account);

        const chosen = must.slice();

        for (const account of ordered) {
            if (chosen.length >= count) break;
            chosen.push(account);
        }

        return chosen;
    }

    function activate(account) {
        account.lastActiveAt = Date.now();

        if (account.runtime) {
            if (settings.allInVoice) {
                account.runtime.setActivityMode('active');
            } else {
                account.runtime.setMode('active');
            }
        } else {
            account.mode = 'active';
        }

        console.log(
            settings.allInVoice
                ? `\x1b[36m🕹️  ${account.label} is now showing a game activity.\x1b[0m`
                : `\x1b[36m🕹️  ${account.label} is now active (voice + game activity).\x1b[0m`
        );
    }

    function deactivate(account) {
        if (account.runtime) {
            if (settings.allInVoice) {
                account.runtime.setActivityMode('idle');
            } else {
                account.runtime.setMode('idle');
            }
        } else {
            account.mode = 'idle';
        }

        console.log(
            settings.allInVoice
                ? `\x1b[90m🌙 ${account.label} is now in voice without a game activity.\x1b[0m`
                : `\x1b[90m🌙 ${account.label} is now idle (online, no activity).\x1b[0m`
        );
    }

    function runRound() {
        round += 1;

        const chosen = pickActiveSet();
        const next = new Set(chosen);

        const joining = randomOrder(chosen.filter(account => !active.has(account)));
        const leaving = randomOrder(
            [...active].filter(account => !next.has(account) && !forced.includes(account))
        );

        // Leave first, then join, so the channel never looks like a mass swap.
        let leaveDelay = randomBetween(settings.leaveMinMs, settings.leaveMaxMs);
        for (const account of leaving) {
            later(leaveDelay, () => deactivate(account));
            leaveDelay += randomBetween(settings.leaveMinMs, settings.leaveMaxMs);
        }

        let joinDelay = joining.length
            ? (leaving.length
                ? leaveDelay + randomBetween(1000, 4000)
                : randomBetween(settings.joinMinMs, settings.joinMaxMs))
            : 0;

        for (const account of joining) {
            later(joinDelay, () => activate(account));
            joinDelay += randomBetween(settings.joinMinMs, settings.joinMaxMs);
        }

        active = next;

        stats.rounds = round;
        stats.lastRoundAt = new Date().toISOString();
        stats.activeGame = chosen.map(account => account.label);

        const duration = randomBetween(settings.sessionMinMs, settings.sessionMaxMs);
        const names = chosen.map(account => account.label).join(', ');

        // Never start the next round before this round's joins and leaves have
        // finished, even with very short configured rounds.
        const nextRoundDelay = Math.max(duration, joinDelay + 5000);

        console.log(
            settings.allInVoice
                ? `\x1b[36m🔀 Round ${round}: ${names || 'nobody'} showing a game, ` +
                  `${accounts.length - chosen.length} in voice without activity. ` +
                  `Next swap in ${(nextRoundDelay / 60000).toFixed(1)} min.\x1b[0m`
                : `\x1b[36m🔀 Round ${round}: ${names || 'nobody'} in voice, ` +
                  `${accounts.length - chosen.length} online without activity. ` +
                  `Next swap in ${(nextRoundDelay / 60000).toFixed(1)} min.\x1b[0m`
        );

        later(nextRoundDelay, runRound);
    }

    runRound();
}

(async () => {
    try {
        const sources = collectTokenSources();

        if (!sources.length) {
            console.error("🚫 No tokens found in .env. Copy .env.example to .env and add your tokens.");
            return;
        }

        console.log(`📄 Loaded ${sources.length} token(s) from .env.`);
        const validTokens = await checkTokens(sources.map(source => source.token));

        if (!validTokens.length) {
            console.error("🚫 No valid tokens found.");
            return;
        }

        const sourceMap = new Map(sources.map(source => [source.token, source]));

        const plans = validTokens.map(token => {
            const source = sourceMap.get(token);
            const settings = source && source.key ? resolveSettings(source.key) : resolveSettings();

            return {
                token,
                label: source && source.key ? source.key : maskToken(token),
                settings,
                activities: shuffleForToken(settings.ACTIVITIES, token)
            };
        });

        // Fill in app ids so Discord renders the game icon and elapsed timer.
        await attachApplicationIds(plans.flatMap(plan => plan.activities));

        const rotation = readRotationSettings();
        const humanize = parseBool(pick(process.env.HUMANIZE), true);
        const connectStaggerMaxMs = parseSeconds(pick(process.env.CONNECT_STAGGER_MAX), 25) * 1000;

        const accounts = plans.map(plan => ({
            token: plan.token,
            label: plan.label,
            settings: plan.settings,
            activities: plan.activities,
            identity: humanize ? identityForToken(plan.token) : IDENTITIES[0],
            mode: rotation.enabled ? 'idle' : 'active',
            wantedVoice: !rotation.enabled || rotation.allInVoice,
            lastActiveAt: 0,
            runtime: null,
            status: {
                name: plan.label,
                connected: false,
                identified: false,
                wantedVoice: !rotation.enabled || rotation.allInVoice,
                inVoice: false,
                activity: rotation.enabled ? 'idle' : 'active',
                streaming: false,
                reconnects: 0,
                lastJoinAt: null,
                lastGoLiveAt: null,
                lastError: null
            }
        }));

        stats.accounts = accounts.map(account => account.status);

        if (!rotation.enabled) {
            console.log('🧠 Rotation disabled: every account stays in voice and keeps its activity.');
        } else if (rotation.allInVoice) {
            console.log(
                `🧠 Rotation: all ${accounts.length} account(s) stay in voice; ` +
                `${rotation.activeMin}-${rotation.activeMax} show a game at a time, ` +
                `swapping every ${(rotation.sessionMinMs / 60000).toFixed(0)}-${(rotation.sessionMaxMs / 60000).toFixed(0)} min.`
            );
        } else {
            console.log(
                `🧠 Rotation: ${rotation.activeMin}-${rotation.activeMax} account(s) in voice at a time, ` +
                `swapping every ${(rotation.sessionMinMs / 60000).toFixed(0)}-${(rotation.sessionMaxMs / 60000).toFixed(0)} min.`
            );
        }

        for (const account of accounts) {
            const { label, settings, activities } = account;
            const preview = activities.slice(0, 3).map(activity => activity.name).join(', ');
            const withIcon = activities.filter(activity => activity.application_id).length;

            const role = settings.STREAM
                ? 'will start a stream'
                : rotation.enabled && !rotation.allInVoice
                    ? 'will join during its rotation'
                    : 'will stay in voice';

            console.log(
                `${settings.STREAM ? '📺' : '🎧'} ${label} -> ${role} ` +
                `| camera: ${settings.VIDEO ? 'on' : 'off'} ` +
                `| activities: ${preview}${activities.length > 3 ? ', ...' : ''} ` +
                `| icons: ${withIcon}/${activities.length}`
            );
        }

        accounts.forEach((account, index) => {
            const delayMs = index === 0 ? 0 : Math.floor(Math.random() * connectStaggerMaxMs);

            if (delayMs > 999) {
                console.log(`⏳ ${account.label} connecting in ${(delayMs / 1000).toFixed(0)}s.`);
            }

            setTimeout(() => {
                const { settings } = account;

                ws_joiner(
                    account.token,
                    settings.GUILD_ID,
                    settings.VC_CHANNEL,
                    settings.MUTED,
                    settings.DEAFEN,
                    settings.VIDEO,
                    settings.STREAM,
                    account.activities,
                    settings.STATUSES,
                    settings.ROTATE_MIN_MS,
                    settings.ROTATE_MAX_MS,
                    null,
                    account
                );
            }, delayMs);
        });

        if (rotation.enabled) startRotation(accounts, rotation);
    } catch (err) {
        console.error('Error:', err);
    }
})();
