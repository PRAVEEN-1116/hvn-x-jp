'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { normalizeVoiceControls, DEFAULT_SENSITIVITY, MUTE_SENSITIVITIES } = require('./voiceTools');
const { normalizeBotToken, deriveBotId } = require('./config');

/**
 * File-backed stores for Phase 2 data.
 *
 * Everything is stored as JSON under the configured data directory:
 *   - licenses.json       HEAVEN SOCIETY license keys (no expiry dates)
 *   - audit-log.json      admin / license audit trail (no secrets)
 *   - bot-settings.json   saved per-bot voice channel preferences
 *   - bots.json           dynamically added bot configs (admin Add Bot)
 *
 * Static `.env` bot tokens are never persisted here. Dynamically added bot
 * tokens are stored only in bots.json (mode 0600) so the bot can log in after
 * a server restart, and are always masked in API responses/logs.
 * CONTROL_TOKEN and ADMIN_PASSWORD are never stored.
 */

class StoreError extends Error {
    constructor(message) {
        super(message);
        this.name = 'StoreError';
        this.code = 'STORE_ERROR';
    }
}

const LICENSE_PREFIX = 'HS';
const LICENSE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 32 chars, no 0/O/1/I
const LICENSE_KEY_PATTERN = /^HS-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/;

function readJsonFile(file, fallback) {
    let raw;
    try {
        raw = fs.readFileSync(file, 'utf8');
    } catch (error) {
        if (error && error.code === 'ENOENT') return fallback;
        throw new StoreError(`Could not read data file "${path.basename(file)}": ${error.message}`);
    }

    try {
        return JSON.parse(raw);
    } catch (error) {
        throw new StoreError(`Data file "${path.basename(file)}" is not valid JSON. Fix or remove it before starting.`);
    }
}

function writeJsonAtomic(file, value) {
    const directory = path.dirname(file);
    fs.mkdirSync(directory, { recursive: true });

    const temp = path.join(directory, `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
    const serialized = `${JSON.stringify(value, null, 2)}\n`;

    try {
        fs.writeFileSync(temp, serialized, { encoding: 'utf8', mode: 0o600 });
        fs.renameSync(temp, file);
    } catch (error) {
        try { fs.unlinkSync(temp); } catch (cleanupError) { /* ignore */ }
        throw new StoreError(`Could not write data file "${path.basename(file)}": ${error.message}`);
    }
}

function clone(value) {
    return value === null || value === undefined ? value : JSON.parse(JSON.stringify(value));
}

function toIso(ms) {
    return new Date(ms).toISOString();
}

function cleanText(value, maxLength) {
    if (value === undefined || value === null) return null;
    const text = String(value).replace(/[\u0000-\u001f\u007f]/g, '').trim();
    if (!text) return null;
    return text.slice(0, maxLength);
}

// ---------------------------------------------------------------------------
// License keys
// ---------------------------------------------------------------------------

/**
 * Accepts license keys typed with different case, spaces or missing hyphens
 * and returns the canonical `HS-XXXX-XXXX-XXXX` form (or null when invalid).
 */
function normalizeLicenseKey(raw) {
    if (typeof raw !== 'string') return null;
    const compact = raw.trim().toUpperCase().replace(/[\s-]+/g, '');
    if (!/^HS[A-Z0-9]{12}$/.test(compact)) return null;
    return `${LICENSE_PREFIX}-${compact.slice(2, 6)}-${compact.slice(6, 10)}-${compact.slice(10, 14)}`;
}

function formatLicenseKey(compact) {
    return `${LICENSE_PREFIX}-${compact.slice(0, 4)}-${compact.slice(4, 8)}-${compact.slice(8, 12)}`;
}

function maskLicenseKey(key) {
    const normalized = normalizeLicenseKey(key);
    if (!normalized) return 'HS-****-****-****';
    return `${LICENSE_PREFIX}-****-****-${normalized.slice(-4)}`;
}

/** Generates a cryptographically random `HS-XXXX-XXXX-XXXX` key. */
function generateLicenseKey(randomBytes = crypto.randomBytes) {
    const bytes = randomBytes(12);
    let compact = '';
    for (let i = 0; i < 12; i += 1) {
        compact += LICENSE_ALPHABET[bytes[i] % LICENSE_ALPHABET.length];
    }
    return formatLicenseKey(compact);
}

class LicenseStore {
    constructor({ file, now = Date.now, randomBytes = crypto.randomBytes } = {}) {
        if (!file) throw new TypeError('LicenseStore requires a file path.');
        this.file = file;
        this._now = now;
        this._randomBytes = randomBytes;
        this._records = new Map();
        this._load();
    }

    _load() {
        const data = readJsonFile(this.file, { version: 1, keys: [] });
        if (!data || typeof data !== 'object' || !Array.isArray(data.keys)) {
            throw new StoreError(`Data file "${path.basename(this.file)}" has an invalid format.`);
        }

        for (const entry of data.keys) {
            if (!entry || typeof entry !== 'object') continue;
            const key = normalizeLicenseKey(entry.key);
            if (!key || typeof entry.id !== 'string' || !entry.id) continue;

            this._records.set(entry.id, {
                id: entry.id,
                key,
                status: entry.status === 'revoked' ? 'revoked' : 'active',
                label: cleanText(entry.label, 64),
                createdAt: typeof entry.createdAt === 'string' ? entry.createdAt : toIso(this._now()),
                revokedAt: typeof entry.revokedAt === 'string' ? entry.revokedAt : null
            });
        }
    }

    _save() {
        writeJsonAtomic(this.file, {
            version: 1,
            keys: [...this._records.values()]
        });
    }

    _newId() {
        for (let attempt = 0; attempt < 10; attempt += 1) {
            const id = `lic_${crypto.randomBytes(8).toString('hex')}`;
            if (!this._records.has(id)) return id;
        }
        throw new StoreError('Could not allocate a unique license id.');
    }

    generate({ label = null } = {}) {
        let key = null;
        for (let attempt = 0; attempt < 25; attempt += 1) {
            const candidate = generateLicenseKey(this._randomBytes);
            const duplicate = [...this._records.values()].some(record => record.key === candidate);
            if (!duplicate) {
                key = candidate;
                break;
            }
        }
        if (!key) throw new StoreError('Could not generate a unique license key.');

        const record = {
            id: this._newId(),
            key,
            status: 'active',
            label: cleanText(label, 64),
            createdAt: toIso(this._now()),
            revokedAt: null
        };

        this._records.set(record.id, record);
        this._save();
        return clone(record);
    }

    findById(id) {
        const record = this._records.get(String(id));
        return record ? clone(record) : null;
    }

    /** Returns the active record matching a license key, or null. */
    findActiveByKey(raw) {
        const normalized = normalizeLicenseKey(raw);
        if (!normalized) return null;

        for (const record of this._records.values()) {
            if (record.key === normalized && record.status === 'active') return clone(record);
        }
        return null;
    }

    list({ status } = {}) {
        const records = [...this._records.values()]
            .filter(record => !status || record.status === status)
            .map(record => clone(record));

        records.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
        return records;
    }

    counts() {
        let active = 0;
        let revoked = 0;
        for (const record of this._records.values()) {
            if (record.status === 'active') active += 1;
            else revoked += 1;
        }
        return { total: active + revoked, active, revoked };
    }

    revoke(id) {
        const record = this._records.get(String(id));
        if (!record) return null;

        if (record.status !== 'revoked') {
            record.status = 'revoked';
            record.revokedAt = toIso(this._now());
            this._save();
        }

        return clone(record);
    }

    remove(id) {
        const record = this._records.get(String(id));
        if (!record) return null;

        this._records.delete(record.id);
        this._save();
        return clone(record);
    }
}

// ---------------------------------------------------------------------------
// Audit log
// ---------------------------------------------------------------------------

class AuditLog {
    constructor({ file, now = Date.now, maxEntries = 2000 } = {}) {
        if (!file) throw new TypeError('AuditLog requires a file path.');
        this.file = file;
        this._now = now;
        this._maxEntries = Math.max(50, Math.min(20000, Math.floor(Number(maxEntries) || 2000)));
        this._entries = [];
        this._load();
    }

    _load() {
        const data = readJsonFile(this.file, { version: 1, entries: [] });
        if (!data || typeof data !== 'object' || !Array.isArray(data.entries)) {
            throw new StoreError(`Data file "${path.basename(this.file)}" has an invalid format.`);
        }
        this._entries = data.entries
            .filter(entry => entry && typeof entry === 'object' && typeof entry.action === 'string')
            .slice(-this._maxEntries)
            .map(entry => ({
                id: typeof entry.id === 'string' ? entry.id : `aud_${crypto.randomBytes(8).toString('hex')}`,
                timestamp: typeof entry.timestamp === 'string' ? entry.timestamp : toIso(this._now()),
                action: cleanText(entry.action, 64) || 'unknown',
                actor: cleanText(entry.actor, 32) || 'system',
                outcome: entry.outcome === 'failure' ? 'failure' : 'success',
                keyId: cleanText(entry.keyId, 64),
                keyMasked: cleanText(entry.keyMasked, 32),
                ip: cleanText(entry.ip, 64),
                detail: cleanText(entry.detail, 200)
            }));
    }

    _save() {
        writeJsonAtomic(this.file, {
            version: 1,
            entries: this._entries
        });
    }

    record({ action, actor = 'admin', outcome = 'success', keyId = null, keyMasked = null, ip = null, detail = null } = {}) {
        const entry = {
            id: `aud_${crypto.randomBytes(8).toString('hex')}`,
            timestamp: toIso(this._now()),
            action: cleanText(action, 64) || 'unknown',
            actor: cleanText(actor, 32) || 'system',
            outcome: outcome === 'failure' ? 'failure' : 'success',
            keyId: cleanText(keyId, 64),
            keyMasked: cleanText(keyMasked, 32),
            ip: cleanText(ip, 64),
            detail: cleanText(detail, 200)
        };

        this._entries.push(entry);
        if (this._entries.length > this._maxEntries) {
            this._entries.splice(0, this._entries.length - this._maxEntries);
        }
        this._save();
        return clone(entry);
    }

    /** Returns newest entries first. */
    list({ limit = 200 } = {}) {
        const safeLimit = Math.max(1, Math.min(this._maxEntries, Math.floor(Number(limit) || 200)));
        return clone(this._entries.slice(-safeLimit).reverse());
    }
}

// ---------------------------------------------------------------------------
// Per-bot voice settings
//   - bots:          manual backup VC saved from the dashboard (Phase 2)
//   - voiceControls: Phase 3 watchdog / auto-mute settings (additive key; the
//                    `bots` entries keep their exact { guildId, channelId } shape)
// ---------------------------------------------------------------------------

function isDefaultVoiceControls(controls) {
    return !controls.autoJoin.enabled
        && !controls.autoJoin.guildId
        && !controls.autoMute.enabled
        && controls.autoMute.sensitivity === DEFAULT_SENSITIVITY;
}

class BotSettingsStore {
    constructor({ file } = {}) {
        if (!file) throw new TypeError('BotSettingsStore requires a file path.');
        this.file = file;
        this._bots = {};
        this._voiceControls = {};
        this._load();
    }

    _load() {
        const data = readJsonFile(this.file, { version: 1, bots: {} });
        if (!data || typeof data !== 'object' || !data.bots || typeof data.bots !== 'object' || Array.isArray(data.bots)) {
            throw new StoreError(`Data file "${path.basename(this.file)}" has an invalid format.`);
        }

        for (const [id, setting] of Object.entries(data.bots)) {
            if (!setting || typeof setting !== 'object') continue;
            const guildId = cleanText(setting.guildId, 32);
            const channelId = cleanText(setting.channelId, 32);
            if (!channelId) continue;
            this._bots[String(id).toLowerCase()] = { guildId, channelId };
        }

        if (data.voiceControls && typeof data.voiceControls === 'object' && !Array.isArray(data.voiceControls)) {
            for (const [id, raw] of Object.entries(data.voiceControls)) {
                const controls = normalizeVoiceControls(raw);
                if (isDefaultVoiceControls(controls)) continue;
                this._voiceControls[String(id).toLowerCase()] = controls;
            }
        }
    }

    _save() {
        const payload = {
            version: 1,
            bots: this._bots
        };
        if (Object.keys(this._voiceControls).length > 0) payload.voiceControls = this._voiceControls;
        writeJsonAtomic(this.file, payload);
    }

    getBotVoice(id) {
        const setting = this._bots[String(id).toLowerCase()];
        return setting ? { ...setting } : null;
    }

    setBotVoice(id, { guildId = null, channelId }) {
        const botId = String(id).toLowerCase();
        const cleanChannel = cleanText(channelId, 32);
        if (!cleanChannel) throw new StoreError('channelId is required to save voice settings.');

        const setting = {
            guildId: cleanText(guildId, 32),
            channelId: cleanChannel
        };
        this._bots[botId] = setting;
        this._save();
        return { ...setting };
    }

    removeBotVoice(id) {
        const botId = String(id).toLowerCase();
        if (!this._bots[botId]) return false;
        delete this._bots[botId];
        this._save();
        return true;
    }

    list() {
        return clone(this._bots);
    }

    /** Returns normalized Phase 3 voice controls for one bot (defaults when unset). */
    getVoiceControls(id) {
        const botId = String(id).toLowerCase();
        return normalizeVoiceControls(this._voiceControls[botId] || null);
    }

    /** Replaces and persists the Phase 3 voice controls for one bot. */
    setVoiceControls(id, controls) {
        const botId = String(id).toLowerCase();
        const normalized = normalizeVoiceControls(controls);
        if (isDefaultVoiceControls(normalized)) delete this._voiceControls[botId];
        else this._voiceControls[botId] = normalized;
        this._save();
        return normalizeVoiceControls(normalized);
    }

    listVoiceControls() {
        return clone(this._voiceControls);
    }

    removeVoiceControls(id) {
        const botId = String(id).toLowerCase();
        if (!this._voiceControls[botId]) return false;
        delete this._voiceControls[botId];
        this._save();
        return true;
    }

    hasVoiceControls(id) {
        return Boolean(this._voiceControls[String(id).toLowerCase()]);
    }

    /** Removes both saved VC backup and Phase 3 controls for a deleted bot. */
    removeBotData(id) {
        const botId = String(id).toLowerCase();
        const hadVoice = Boolean(this._bots[botId]);
        const hadControls = Boolean(this._voiceControls[botId]);
        if (!hadVoice && !hadControls) return false;
        delete this._bots[botId];
        delete this._voiceControls[botId];
        this._save();
        return true;
    }
}

// ---------------------------------------------------------------------------
// Dynamically added bot configs (admin Add / Remove Bot)
// ---------------------------------------------------------------------------

const DYNAMIC_BOT_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const DISCORD_ID_PATTERN = /^\d{1,25}$/;

class DynamicBotError extends Error {
    constructor(message, code = 'VALIDATION_ERROR', statusCode = 400) {
        super(message);
        this.name = 'DynamicBotError';
        this.code = code;
        this.statusCode = statusCode;
    }
}

function maskBotToken(token) {
    const text = String(token || '');
    if (!text) return '••••••••';
    return text.length > 4 ? `••••••••${text.slice(-4)}` : '••••••••';
}

function cleanBotName(raw) {
    if (typeof raw !== 'string') throw new DynamicBotError('Bot name is required.');
    const name = raw.trim();
    if (!name) throw new DynamicBotError('Bot name is required.');
    if (name.length > 64) throw new DynamicBotError('Bot name must be at most 64 characters.');
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f]/.test(name)) throw new DynamicBotError('Bot name must not contain control characters.');
    return name;
}

function normalizeGuildId(raw) {
    if (raw === undefined || raw === null) return null;
    const text = String(raw).trim();
    if (!text) return null;
    if (!DISCORD_ID_PATTERN.test(text)) {
        throw new DynamicBotError('Guild ID must be a numeric Discord ID.');
    }
    return text;
}

function parseOptionalBoolean(value, label, fallback = false) {
    if (value === undefined || value === null || value === '') return fallback;
    if (typeof value === 'boolean') return value;
    if (value === 'true' || value === '1' || value === 1) return true;
    if (value === 'false' || value === '0' || value === 0) return false;
    throw new DynamicBotError(`${label} must be a boolean.`);
}

class DynamicBotStore {
    constructor({ file, now = Date.now } = {}) {
        if (!file) throw new TypeError('DynamicBotStore requires a file path.');
        this.file = file;
        this._now = now;
        this._records = new Map();
        this._load();
    }

    _load() {
        const data = readJsonFile(this.file, { version: 1, bots: [] });
        if (!data || typeof data !== 'object' || !Array.isArray(data.bots)) {
            throw new StoreError(`Data file "${path.basename(this.file)}" has an invalid format.`);
        }

        for (const raw of data.bots) {
            if (!raw || typeof raw !== 'object') continue;
            const id = String(raw.id || '').trim().toLowerCase();
            if (!DYNAMIC_BOT_ID_PATTERN.test(id) || this._records.has(id)) continue;

            let name;
            let token;
            let guildId;
            try {
                name = cleanBotName(raw.name);
                token = normalizeBotToken(raw.token, 'Bot token');
                guildId = normalizeGuildId(raw.guildId);
            } catch (error) {
                continue;
            }
            if ([...this._records.values()].some(record => record.token === token)) continue;

            const autoJoin = raw.autoJoin === true || (raw.autoJoin && raw.autoJoin.enabled === true);
            const autoMuteRaw = raw.autoMute;
            const autoMute = autoMuteRaw === true || (autoMuteRaw && autoMuteRaw.enabled === true);
            const sensitivityRaw = autoMuteRaw && typeof autoMuteRaw === 'object'
                ? autoMuteRaw.sensitivity
                : raw.sensitivity;
            const sensitivity = MUTE_SENSITIVITIES.includes(sensitivityRaw) ? sensitivityRaw : DEFAULT_SENSITIVITY;

            this._records.set(id, {
                id,
                name,
                token,
                guildId,
                autoJoin,
                autoMute,
                sensitivity,
                createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : toIso(this._now()),
                updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : toIso(this._now())
            });
        }
    }

    _save() {
        writeJsonAtomic(this.file, {
            version: 1,
            bots: [...this._records.values()]
        });
    }

    _public(record) {
        return {
            id: record.id,
            name: record.name,
            guildId: record.guildId,
            autoJoin: record.autoJoin,
            autoMute: record.autoMute,
            sensitivity: record.sensitivity,
            tokenMasked: maskBotToken(record.token),
            createdAt: record.createdAt,
            updatedAt: record.updatedAt
        };
    }

    size() {
        return this._records.size;
    }

    has(id) {
        return this._records.has(String(id).toLowerCase());
    }

    /**
     * Adds a dynamically configured bot and persists it to data/bots.json.
     * `reservedIds` lets callers reject ids already used by `.env` bots.
     */
    add(input = {}, { reservedIds = [] } = {}) {
        if (!input || typeof input !== 'object') throw new DynamicBotError('Request body must be an object.');
        const name = cleanBotName(input.name);

        let token;
        try {
            token = normalizeBotToken(input.token, 'Bot token');
        } catch (error) {
            throw new DynamicBotError(error.message);
        }

        const guildId = normalizeGuildId(input.guildId);
        const autoJoin = parseOptionalBoolean(input.autoJoin, 'autoJoin', false);
        const autoMute = parseOptionalBoolean(input.autoMute, 'autoMute', false);
        const sensitivity = input.sensitivity === undefined || input.sensitivity === null || input.sensitivity === ''
            ? DEFAULT_SENSITIVITY
            : String(input.sensitivity);
        if (!MUTE_SENSITIVITIES.includes(sensitivity)) {
            throw new DynamicBotError(`sensitivity must be one of: ${MUTE_SENSITIVITIES.join(', ')}.`);
        }

        let id;
        if (input.id !== undefined && input.id !== null && String(input.id).trim() !== '') {
            id = String(input.id).trim().toLowerCase();
            if (!DYNAMIC_BOT_ID_PATTERN.test(id)) {
                throw new DynamicBotError('Bot id must use 1-32 lowercase letters, digits, underscores or hyphens.');
            }
        } else {
            id = deriveBotId(name);
        }

        const reserved = new Set([...reservedIds, ...this._records.keys()].map(value => String(value).toLowerCase()));
        if (reserved.has(id)) {
            throw new DynamicBotError(`A bot with id "${id}" already exists.`, 'DUPLICATE_BOT', 409);
        }
        if ([...this._records.values()].some(record => record.token === token)) {
            throw new DynamicBotError('Another dynamically added bot already uses this token.', 'DUPLICATE_TOKEN', 409);
        }

        const timestamp = toIso(this._now());
        const record = {
            id,
            name,
            token,
            guildId,
            autoJoin,
            autoMute,
            sensitivity,
            createdAt: timestamp,
            updatedAt: timestamp
        };
        this._records.set(id, record);
        this._save();
        return clone(record);
    }

    /** Internal full record (includes token; never return this from an API). */
    get(id) {
        const record = this._records.get(String(id).toLowerCase());
        return record ? clone(record) : null;
    }

    getPublic(id) {
        const record = this._records.get(String(id).toLowerCase());
        return record ? this._public(record) : null;
    }

    listPublic() {
        return [...this._records.values()].map(record => this._public(record));
    }

    remove(id) {
        const key = String(id).toLowerCase();
        const record = this._records.get(key);
        if (!record) return null;
        this._records.delete(key);
        this._save();
        return this._public(record);
    }
}

module.exports = {
    StoreError,
    DynamicBotError,
    LicenseStore,
    AuditLog,
    BotSettingsStore,
    DynamicBotStore,
    normalizeLicenseKey,
    maskLicenseKey,
    generateLicenseKey,
    maskBotToken,
    LICENSE_KEY_PATTERN,
    LICENSE_ALPHABET,
    readJsonFile,
    writeJsonAtomic
};
