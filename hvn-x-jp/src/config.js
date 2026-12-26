'use strict';

const path = require('node:path');
const { computeBackoff } = require('./recovery');
const {
    normalizeActivityType,
    normalizeStatus,
    validateActivityText
} = require('./presence');

/**
 * Environment-driven configuration loader.
 *
 * Security notes:
 * - Bot tokens and the control token are stored as non-enumerable properties,
 *   so `JSON.stringify(config)` / `JSON.stringify(bot)` can never leak them.
 * - Error messages name the offending env key but never echo its value.
 */

class ConfigError extends Error {
    constructor(message) {
        super(message);
        this.name = 'ConfigError';
        this.code = 'CONFIG_ERROR';
    }
}

const BOT_ID_PATTERN = /^[A-Z0-9][A-Z0-9_-]{0,31}$/;
const DEFAULT_ACTIVITY_TYPE = 'playing';
const DEFAULT_ACTIVITY_TEXT = 'HvN × JP';
const BOT_TOKEN_KEY_PATTERN = /^BOT_([A-Za-z0-9][A-Za-z0-9_-]{0,31})_TOKEN$/i;
const LOG_LEVELS = ['debug', 'info', 'warn', 'error'];
const MIN_CONTROL_TOKEN_LENGTH = 16;
const MIN_ADMIN_PASSWORD_LENGTH = 8;
const DEFAULT_STARTUP_STAGGER_MS = 2500;
const DEFAULT_SOUNDBOARD_MAX_CLIP_BYTES = 10 * 1024 * 1024;

function createSecretError(message) {
    return new ConfigError(message);
}

function getRaw(env, key) {
    const value = env[key];
    if (value === undefined || value === null) return undefined;
    return String(value);
}

function getTrimmed(env, key) {
    const value = getRaw(env, key);
    return value === undefined ? undefined : value.trim();
}

function parseBoolean(raw, fallback, label) {
    if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;

    const normalized = String(raw).trim().toLowerCase();
    if (['1', 'true', 'yes', 'y', 'on'].includes(normalized)) return true;
    if (['0', 'false', 'no', 'n', 'off'].includes(normalized)) return false;

    throw new ConfigError(`${label} must be a boolean (true/false), got "${normalized}".`);
}

function parseIntInRange(raw, fallback, { min, max, label }) {
    if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;

    const value = Number(String(raw).trim());
    if (!Number.isInteger(value) || value < min || value > max) {
        throw new ConfigError(`${label} must be an integer between ${min} and ${max}.`);
    }

    return value;
}

function parseNumberInRange(raw, fallback, { min, max, label }) {
    if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;

    const value = Number(String(raw).trim());
    if (!Number.isFinite(value) || value < min || value > max) {
        throw new ConfigError(`${label} must be a number between ${min} and ${max}.`);
    }

    return value;
}

function normalizeBotId(raw, sourceLabel) {
    const id = String(raw).trim();
    if (!BOT_ID_PATTERN.test(id.toUpperCase())) {
        throw new ConfigError(
            `${sourceLabel}: invalid bot id "${id}". Use 1-32 letters, digits, underscores or hyphens.`
        );
    }
    return id.toUpperCase();
}

function discoverBotIds(env) {
    const explicit = getTrimmed(env, 'BOTS');

    if (explicit) {
        const seen = new Set();
        const ids = [];

        for (const entry of explicit.split(/[\s,]+/).filter(Boolean)) {
            const id = normalizeBotId(entry, 'BOTS');
            if (seen.has(id)) throw new ConfigError(`BOTS lists "${id.toLowerCase()}" more than once.`);
            seen.add(id);
            ids.push(id);
        }

        return ids;
    }

    const found = new Map();

    for (const key of Object.keys(env)) {
        const match = BOT_TOKEN_KEY_PATTERN.exec(key);
        if (!match) continue;

        const id = normalizeBotId(match[1], key);
        if (found.has(id)) {
            throw new ConfigError(
                `Bot id "${id.toLowerCase()}" is configured twice (${found.get(id)} and ${key}).`
            );
        }
        found.set(id, key);
    }

    return [...found.keys()].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}

function readToken(env, key) {
    const raw = getTrimmed(env, key);
    if (!raw) throw new ConfigError(`${key} is missing or empty. Add the bot token to your environment / .env file.`);

    try {
        return normalizeBotToken(raw, key);
    } catch (error) {
        throw new ConfigError(error.message);
    }
}

/**
 * Normalizes a pasted Discord bot token. Accepts an optional "Bot " prefix,
 * trims outer whitespace and rejects inner whitespace / control characters.
 * Error messages never include the token value.
 */
function normalizeBotToken(raw, label = 'Bot token') {
    if (typeof raw !== 'string') {
        throw new ConfigError(`${label} is required.`);
    }
    const trimmed = raw.trim();
    if (!trimmed) throw new ConfigError(`${label} is missing or empty.`);

    const token = trimmed.replace(/^Bot\s+/i, '').trim();
    if (!token) throw new ConfigError(`${label} is missing or empty.`);
    if (token.length > 512) throw new ConfigError(`${label} is too long.`);
    if (/\s/.test(token)) throw new ConfigError(`${label} contains whitespace; paste only the bot token.`);
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f]/.test(token)) throw new ConfigError(`${label} contains control characters.`);
    return token;
}

/** Derives a safe lowercase bot id from a display name. */
function deriveBotId(rawName) {
    const base = String(rawName || '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-')
        .replace(/[-_]{2,}/g, '-')
        .replace(/^[-_]+|[-_]+$/g, '')
        .slice(0, 32)
        .replace(/[-_]+$/g, '');
    return /^[a-z0-9][a-z0-9_-]{0,31}$/.test(base) ? base : 'bot';
}

/**
 * Builds a full BotInstance-compatible config for a dynamically added bot
 * (persisted in data/bots.json). The token remains non-enumerable.
 */
function buildDynamicBotConfig(record, baseConfig = {}) {
    if (!record || typeof record !== 'object') throw new ConfigError('Dynamic bot record is required.');
    const id = String(record.id || '').trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(id)) {
        throw new ConfigError(`Invalid dynamic bot id "${id}".`);
    }

    const name = String(record.name || '').trim();
    if (!name || name.length > 64) throw new ConfigError('Bot name must be 1-64 characters.');
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f]/.test(name)) throw new ConfigError('Bot name contains control characters.');

    const token = normalizeBotToken(record.token, 'Bot token');
    const tokenMasked = token.length > 4 ? `••••••••${token.slice(-4)}` : '••••••••';
    const recoveryDefaults = baseConfig.recoveryDefaults && typeof baseConfig.recoveryDefaults === 'object'
        ? baseConfig.recoveryDefaults
        : {
            maxRestarts: 5,
            baseDelayMs: 1000,
            maxDelayMs: 30000,
            windowMs: 300000,
            stableAfterMs: 30000,
            jitterRatio: 0.2
        };

    const bot = {
        id,
        envPrefix: `DYNAMIC_${id.toUpperCase()}_`,
        origin: 'dynamic',
        tokenMasked,
        name,
        guildId: record.guildId || null,
        activity: { type: DEFAULT_ACTIVITY_TYPE, text: DEFAULT_ACTIVITY_TEXT },
        status: 'online',
        autoStart: true,
        recovery: { ...recoveryDefaults },
        loginTimeoutMs: Number.isFinite(baseConfig.loginTimeoutMs) ? baseConfig.loginTimeoutMs : 30000,
        reconnectGraceMs: Number.isFinite(baseConfig.reconnectGraceMs) ? baseConfig.reconnectGraceMs : 30000,
        voiceReadyTimeoutMs: Number.isFinite(baseConfig.voiceReadyTimeoutMs) ? baseConfig.voiceReadyTimeoutMs : 15000
    };

    Object.defineProperty(bot, 'token', {
        value: token,
        enumerable: false,
        writable: false,
        configurable: false
    });

    return bot;
}

function readActivity(env, prefix, botId, globalActivityType, globalActivityText) {
    const typeKey = `${prefix}ACTIVITY_TYPE`;
    const textKey = `${prefix}ACTIVITY_TEXT`;

    const rawType = getTrimmed(env, typeKey);
    const rawText = getRaw(env, textKey);

    let type;
    try {
        type = normalizeActivityType(rawType === undefined ? globalActivityType : rawType, DEFAULT_ACTIVITY_TYPE);
    } catch (error) {
        throw new ConfigError(`${typeKey} for bot "${botId.toLowerCase()}": ${error.message}`);
    }

    if (type === null) return null;

    const textSource = rawText === undefined ? globalActivityText : rawText.trim();
    if (textSource === '' || textSource.toLowerCase() === 'none') return null;

    try {
        return { type, text: validateActivityText(textSource) };
    } catch (error) {
        throw new ConfigError(`${textKey} for bot "${botId.toLowerCase()}": ${error.message}`);
    }
}

function readRecovery(env, prefix, botId, defaults) {
    const label = `bot "${botId.toLowerCase()}"`;

    const maxRestarts = parseIntInRange(getTrimmed(env, `${prefix}RESTART_LIMIT`), defaults.maxRestarts, {
        min: 0, max: 100, label: `${prefix}RESTART_LIMIT (${label})`
    });
    const baseDelayMs = parseIntInRange(getTrimmed(env, `${prefix}RESTART_BASE_MS`), defaults.baseDelayMs, {
        min: 0, max: 600000, label: `${prefix}RESTART_BASE_MS (${label})`
    });
    const maxDelayMs = parseIntInRange(getTrimmed(env, `${prefix}RESTART_MAX_MS`), defaults.maxDelayMs, {
        min: 0, max: 3600000, label: `${prefix}RESTART_MAX_MS (${label})`
    });
    const windowMs = parseIntInRange(getTrimmed(env, `${prefix}RESTART_WINDOW_MS`), defaults.windowMs, {
        min: 1, max: 86400000, label: `${prefix}RESTART_WINDOW_MS (${label})`
    });
    const stableAfterMs = parseIntInRange(getTrimmed(env, `${prefix}RESTART_STABLE_MS`), defaults.stableAfterMs, {
        min: 0, max: 86400000, label: `${prefix}RESTART_STABLE_MS (${label})`
    });
    const jitterRatio = parseNumberInRange(getTrimmed(env, `${prefix}RESTART_JITTER_RATIO`), defaults.jitterRatio, {
        min: 0, max: 1, label: `${prefix}RESTART_JITTER_RATIO (${label})`
    });

    if (maxDelayMs < baseDelayMs) {
        throw new ConfigError(
            `${prefix}RESTART_MAX_MS (${label}) must be greater than or equal to ${prefix}RESTART_BASE_MS.`
        );
    }

    return { maxRestarts, baseDelayMs, maxDelayMs, windowMs, stableAfterMs, jitterRatio };
}

function buildBotConfig(env, id, defaults) {
    const prefix = `BOT_${id}_`;
    const lowerId = id.toLowerCase();
    const token = readToken(env, `${prefix}TOKEN`);

    const nameRaw = getTrimmed(env, `${prefix}NAME`);
    const name = nameRaw === undefined || nameRaw === '' ? lowerId : nameRaw;
    if (name.length > 64) throw new ConfigError(`${prefix}NAME for bot "${lowerId}" must be at most 64 characters.`);
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f]/.test(name)) {
        throw new ConfigError(`${prefix}NAME for bot "${lowerId}" must not contain control characters.`);
    }

    let status;
    try {
        status = normalizeStatus(getTrimmed(env, `${prefix}STATUS`), defaults.status);
        if (status === null) status = defaults.status;
    } catch (error) {
        throw new ConfigError(`${prefix}STATUS for bot "${lowerId}": ${error.message}`);
    }

    const activity = readActivity(
        env,
        prefix,
        id,
        defaults.activityType,
        defaults.activityText
    );

    const autoStart = parseBoolean(getTrimmed(env, `${prefix}AUTO_START`), defaults.autoStart, `${prefix}AUTO_START (bot "${lowerId}")`);
    const recovery = readRecovery(env, prefix, id, defaults.recovery);

    const loginTimeoutMs = parseIntInRange(getTrimmed(env, `${prefix}LOGIN_TIMEOUT_MS`), defaults.loginTimeoutMs, {
        min: 1, max: 600000, label: `${prefix}LOGIN_TIMEOUT_MS (bot "${lowerId}")`
    });
    const reconnectGraceMs = parseIntInRange(getTrimmed(env, `${prefix}RECONNECT_GRACE_MS`), defaults.reconnectGraceMs, {
        min: 1, max: 600000, label: `${prefix}RECONNECT_GRACE_MS (bot "${lowerId}")`
    });
    const voiceReadyTimeoutMs = parseIntInRange(
        getTrimmed(env, `${prefix}VOICE_READY_TIMEOUT_MS`),
        defaults.voiceReadyTimeoutMs,
        { min: 10, max: 600000, label: `${prefix}VOICE_READY_TIMEOUT_MS (bot "${lowerId}")` }
    );

    const bot = {
        id: lowerId,
        envPrefix: prefix,
        name,
        activity,
        status,
        autoStart,
        recovery,
        loginTimeoutMs,
        reconnectGraceMs,
        voiceReadyTimeoutMs
    };

    // Secret: non-enumerable so it never appears in JSON.stringify or spread copies.
    Object.defineProperty(bot, 'token', {
        value: token,
        enumerable: false,
        writable: false,
        configurable: false
    });

    return bot;
}

function loadConfig(env = process.env) {
    const healthPortRaw = getTrimmed(env, 'HEALTH_PORT');
    const portRaw = healthPortRaw !== undefined && healthPortRaw !== '' ? healthPortRaw : getTrimmed(env, 'PORT');
    const port = parseIntInRange(portRaw, 3000, { min: 0, max: 65535, label: 'HEALTH_PORT / PORT' });

    const host = (getTrimmed(env, 'HOST') || '127.0.0.1').trim();
    if (!host || /\s/.test(host)) throw new ConfigError('HOST must be a valid hostname or IP address without spaces.');

    const logLevel = (getTrimmed(env, 'LOG_LEVEL') || 'info').toLowerCase();
    if (!LOG_LEVELS.includes(logLevel)) {
        throw new ConfigError(`LOG_LEVEL must be one of: ${LOG_LEVELS.join(', ')}.`);
    }

    const logBufferSize = parseIntInRange(getTrimmed(env, 'LOG_BUFFER_SIZE'), 300, {
        min: 1, max: 5000, label: 'LOG_BUFFER_SIZE'
    });

    const shutdownTimeoutMs = parseIntInRange(getTrimmed(env, 'SHUTDOWN_TIMEOUT_MS'), 10000, {
        min: 100, max: 120000, label: 'SHUTDOWN_TIMEOUT_MS'
    });

    const sseHeartbeatMs = parseIntInRange(getTrimmed(env, 'SSE_HEARTBEAT_MS'), 15000, {
        min: 50, max: 300000, label: 'SSE_HEARTBEAT_MS'
    });

    const controlTokenRaw = getTrimmed(env, 'CONTROL_TOKEN');
    let controlToken;
    if (controlTokenRaw) {
        if (controlTokenRaw.length < MIN_CONTROL_TOKEN_LENGTH) {
            throw new ConfigError(`CONTROL_TOKEN must be at least ${MIN_CONTROL_TOKEN_LENGTH} characters long.`);
        }
        if (/\s/.test(controlTokenRaw)) throw new ConfigError('CONTROL_TOKEN must not contain whitespace.');
        controlToken = controlTokenRaw;
    }

    const adminPasswordRaw = getRaw(env, 'ADMIN_PASSWORD');
    let adminPassword;
    if (adminPasswordRaw !== undefined && adminPasswordRaw.trim() !== '') {
        if (adminPasswordRaw.length < MIN_ADMIN_PASSWORD_LENGTH) {
            throw new ConfigError(`ADMIN_PASSWORD must be at least ${MIN_ADMIN_PASSWORD_LENGTH} characters long.`);
        }
        if (adminPasswordRaw.length > 200) {
            throw new ConfigError('ADMIN_PASSWORD must be at most 200 characters long.');
        }
        // eslint-disable-next-line no-control-regex
        if (/[\u0000-\u001f\u007f]/.test(adminPasswordRaw)) {
            throw new ConfigError('ADMIN_PASSWORD must not contain control characters.');
        }
        adminPassword = adminPasswordRaw;
    }

    const startupStaggerMs = parseIntInRange(getTrimmed(env, 'STARTUP_STAGGER_MS'), DEFAULT_STARTUP_STAGGER_MS, {
        min: 0, max: 60000, label: 'STARTUP_STAGGER_MS'
    });

    const soundboardMaxClipBytes = parseIntInRange(
        getTrimmed(env, 'SOUNDBOARD_MAX_CLIP_BYTES'),
        DEFAULT_SOUNDBOARD_MAX_CLIP_BYTES,
        { min: 1024, max: 50 * 1024 * 1024, label: 'SOUNDBOARD_MAX_CLIP_BYTES' }
    );

    const dataDirRaw = getTrimmed(env, 'DATA_DIR');
    let dataDir;
    if (dataDirRaw) {
        // eslint-disable-next-line no-control-regex
        if (/[\u0000-\u001f\u007f]/.test(dataDirRaw)) throw new ConfigError('DATA_DIR contains invalid control characters.');
        dataDir = path.resolve(dataDirRaw);
    } else {
        dataDir = path.join(__dirname, '..', 'data');
    }

    const recoveryDefaults = {
        maxRestarts: parseIntInRange(getTrimmed(env, 'RESTART_LIMIT'), 5, { min: 0, max: 100, label: 'RESTART_LIMIT' }),
        baseDelayMs: parseIntInRange(getTrimmed(env, 'RESTART_BASE_MS'), 1000, { min: 0, max: 600000, label: 'RESTART_BASE_MS' }),
        maxDelayMs: parseIntInRange(getTrimmed(env, 'RESTART_MAX_MS'), 30000, { min: 0, max: 3600000, label: 'RESTART_MAX_MS' }),
        windowMs: parseIntInRange(getTrimmed(env, 'RESTART_WINDOW_MS'), 300000, { min: 1, max: 86400000, label: 'RESTART_WINDOW_MS' }),
        stableAfterMs: parseIntInRange(getTrimmed(env, 'RESTART_STABLE_MS'), 30000, { min: 0, max: 86400000, label: 'RESTART_STABLE_MS' }),
        jitterRatio: parseNumberInRange(getTrimmed(env, 'RESTART_JITTER_RATIO'), 0.2, { min: 0, max: 1, label: 'RESTART_JITTER_RATIO' })
    };

    if (recoveryDefaults.maxDelayMs < recoveryDefaults.baseDelayMs) {
        throw new ConfigError('RESTART_MAX_MS must be greater than or equal to RESTART_BASE_MS.');
    }

    let globalActivityType;
    try {
        globalActivityType = normalizeActivityType(getTrimmed(env, 'DEFAULT_ACTIVITY_TYPE'), DEFAULT_ACTIVITY_TYPE);
    } catch (error) {
        throw new ConfigError(`DEFAULT_ACTIVITY_TYPE: ${error.message}`);
    }
    if (globalActivityType === null) globalActivityType = DEFAULT_ACTIVITY_TYPE;

    const defaultActivityTextRaw = getRaw(env, 'DEFAULT_ACTIVITY_TEXT');
    let globalActivityText = defaultActivityTextRaw === undefined ? DEFAULT_ACTIVITY_TEXT : defaultActivityTextRaw.trim();
    if (globalActivityText === '') globalActivityText = 'none';
    if (globalActivityText.toLowerCase() !== 'none') {
        try {
            globalActivityText = validateActivityText(globalActivityText);
        } catch (error) {
            throw new ConfigError(`DEFAULT_ACTIVITY_TEXT: ${error.message}`);
        }
    }

    let defaultStatus;
    try {
        defaultStatus = normalizeStatus(getTrimmed(env, 'DEFAULT_STATUS'), 'online');
    } catch (error) {
        throw new ConfigError(`DEFAULT_STATUS: ${error.message}`);
    }

    const defaults = {
        activityType: globalActivityType,
        activityText: globalActivityText,
        status: defaultStatus || 'online',
        autoStart: parseBoolean(getRaw(env, 'DEFAULT_AUTO_START'), true, 'DEFAULT_AUTO_START'),
        recovery: recoveryDefaults,
        loginTimeoutMs: parseIntInRange(getTrimmed(env, 'LOGIN_TIMEOUT_MS'), 30000, {
            min: 1, max: 600000, label: 'LOGIN_TIMEOUT_MS'
        }),
        reconnectGraceMs: parseIntInRange(getTrimmed(env, 'RECONNECT_GRACE_MS'), 30000, {
            min: 1, max: 600000, label: 'RECONNECT_GRACE_MS'
        }),
        voiceReadyTimeoutMs: parseIntInRange(getTrimmed(env, 'VOICE_READY_TIMEOUT_MS'), 15000, {
            min: 10, max: 600000, label: 'VOICE_READY_TIMEOUT_MS'
        })
    };

    const ids = discoverBotIds(env);
    const bots = [];
    const tokenOwners = new Map();

    for (const id of ids) {
        const bot = buildBotConfig(env, id, defaults);
        if (tokenOwners.has(bot.token)) {
            const first = tokenOwners.get(bot.token);
            throw createSecretError(
                `Bots "${first}" and "${bot.id}" use the same token (BOT_${first.toUpperCase()}_TOKEN and ${bot.envPrefix}TOKEN). Each bot needs its own token.`
            );
        }
        tokenOwners.set(bot.token, bot.id);
        bots.push(bot);
    }

    const secrets = bots.map(bot => bot.token);
    if (controlToken) secrets.push(controlToken);
    if (adminPassword) secrets.push(adminPassword);

    const config = {
        host,
        port,
        logLevel,
        logBufferSize,
        shutdownTimeoutMs,
        sseHeartbeatMs,
        startupStaggerMs,
        soundboardMaxClipBytes,
        dataDir,
        hasControlToken: Boolean(controlToken),
        hasAdminPassword: Boolean(adminPassword),
        bots,
        recoveryDefaults,
        loginTimeoutMs: defaults.loginTimeoutMs,
        reconnectGraceMs: defaults.reconnectGraceMs,
        voiceReadyTimeoutMs: defaults.voiceReadyTimeoutMs
    };

    Object.defineProperty(config, 'controlToken', {
        value: controlToken,
        enumerable: false,
        writable: false,
        configurable: false
    });
    Object.defineProperty(config, 'adminPassword', {
        value: adminPassword,
        enumerable: false,
        writable: false,
        configurable: false
    });
    Object.defineProperty(config, 'secrets', {
        value: Object.freeze(secrets),
        enumerable: false,
        writable: false,
        configurable: false
    });

    return config;
}

module.exports = {
    ConfigError,
    loadConfig,
    discoverBotIds,
    normalizeBotToken,
    deriveBotId,
    buildDynamicBotConfig,
    MIN_CONTROL_TOKEN_LENGTH,
    MIN_ADMIN_PASSWORD_LENGTH,
    DEFAULT_STARTUP_STAGGER_MS,
    DEFAULT_SOUNDBOARD_MAX_CLIP_BYTES,
    // Re-exported for convenience in tests.
    computeBackoff
};
