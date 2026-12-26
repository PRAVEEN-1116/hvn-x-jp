'use strict';

/**
 * Structured logger with:
 * - a bounded in-memory ring buffer (for the logs API / live SSE feed),
 * - level filtering for console output,
 * - redaction of registered secrets, token-shaped strings and sensitive keys,
 * - child loggers with a scope + context (e.g. bot:<id>).
 */

const LEVELS = Object.freeze({ debug: 10, info: 20, warn: 30, error: 40 });
const LEVEL_NAMES = Object.freeze(Object.keys(LEVELS));
const SENSITIVE_KEY_PATTERN = /token|secret|password|passwd|authorization|cookie|api[-_]?key|credential/i;
const DISCORD_TOKEN_PATTERN = /(?:mfa\.[A-Za-z0-9_-]{20,}|[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{20,})/g;
const LICENSE_KEY_PATTERN = /(?<![A-Za-z0-9])HS-[A-Za-z0-9]{4}-[A-Za-z0-9]{4}-[A-Za-z0-9]{4}(?![A-Za-z0-9])/g;
const MAX_DEPTH = 5;
const MAX_ARRAY_ITEMS = 50;
const MAX_OBJECT_KEYS = 50;
const MAX_STRING_LENGTH = 4000;
const REDACTED = '[REDACTED]';

function redactString(value, secrets = []) {
    let text = String(value);
    if (!text) return text;

    for (const secret of secrets) {
        if (typeof secret !== 'string' || secret.length < 4) continue;
        if (text.includes(secret)) text = text.split(secret).join(REDACTED);
    }

    text = text.replace(DISCORD_TOKEN_PATTERN, REDACTED);
    text = text.replace(LICENSE_KEY_PATTERN, 'HS-****-****-****');

    if (text.length > MAX_STRING_LENGTH) text = `${text.slice(0, MAX_STRING_LENGTH)}…[truncated]`;
    return text;
}

function serializeError(error, secrets) {
    const result = {
        name: String(error.name || 'Error'),
        message: redactString(error.message || String(error), secrets)
    };
    if (error.code !== undefined) result.code = redactString(error.code, secrets);
    if (error.status !== undefined) result.status = error.status;
    if (error.stack) result.stack = redactString(error.stack, secrets);
    return result;
}

function sanitizeValue(value, secrets, depth, seen) {
    if (value === null || value === undefined) return value;

    const type = typeof value;

    if (type === 'string') return redactString(value, secrets);
    if (type === 'number') return Number.isFinite(value) ? value : String(value);
    if (type === 'boolean') return value;
    if (type === 'bigint') return value.toString();
    if (type === 'function' || type === 'symbol') return undefined;

    if (value instanceof Error) return serializeError(value, secrets);
    if (value instanceof Date) return value.toISOString();

    if (depth >= MAX_DEPTH) return '[MaxDepth]';

    if (seen.has(value)) return '[Circular]';
    seen.add(value);

    try {
        if (Array.isArray(value)) {
            const items = value.slice(0, MAX_ARRAY_ITEMS).map(item => sanitizeValue(item, secrets, depth + 1, seen));
            if (value.length > MAX_ARRAY_ITEMS) items.push(`…${value.length - MAX_ARRAY_ITEMS} more`);
            return items;
        }

        if (value instanceof Map) {
            const result = {};
            let count = 0;
            for (const [key, entryValue] of value) {
                if (count >= MAX_OBJECT_KEYS) break;
                count += 1;
                const safeKey = redactString(String(key), secrets);
                result[safeKey] = SENSITIVE_KEY_PATTERN.test(String(key))
                    ? REDACTED
                    : sanitizeValue(entryValue, secrets, depth + 1, seen);
            }
            return result;
        }
        if (value instanceof Set) {
            const items = [];
            for (const item of value) {
                if (items.length >= MAX_ARRAY_ITEMS) break;
                items.push(sanitizeValue(item, secrets, depth + 1, seen));
            }
            return items;
        }

        if (type === 'object') {
            const result = {};
            let count = 0;

            for (const key of Object.keys(value)) {
                if (count >= MAX_OBJECT_KEYS) break;
                count += 1;

                const safeKey = redactString(key, secrets);
                if (SENSITIVE_KEY_PATTERN.test(key)) {
                    result[safeKey] = REDACTED;
                    continue;
                }

                const sanitized = sanitizeValue(value[key], secrets, depth + 1, seen);
                if (sanitized !== undefined) result[safeKey] = sanitized;
            }

            return result;
        }

        return redactString(String(value), secrets);
    } finally {
        seen.delete(value);
    }
}

function sanitize(value, secrets) {
    if (value === undefined) return undefined;
    return sanitizeValue(value, secrets, 0, new WeakSet());
}

function formatEntry(entry) {
    const scope = entry.scope ? ` [${entry.scope}]` : '';
    let meta = '';

    if (entry.meta !== undefined) {
        try {
            meta = ` ${JSON.stringify(entry.meta)}`;
        } catch (error) {
            meta = ' "[unserializable meta]"';
        }
    }

    return `${entry.timestamp} ${entry.level.toUpperCase().padEnd(5)}${scope} ${entry.message}${meta}`;
}

class Logger {
    constructor(core, scope = '', context = {}) {
        this._core = core;
        this.scope = scope;
        this.context = context;

        for (const level of LEVEL_NAMES) {
            this[level] = (message, meta) => this.log(level, message, meta);
        }
    }

    get level() {
        return this._core.level;
    }

    child(scope, context = {}) {
        const nextScope = this.scope ? `${this.scope}:${scope}` : scope;
        return new Logger(this._core, nextScope, { ...this.context, ...context });
    }

    /** Registers an additional runtime secret (e.g. a dynamically added bot token). */
    addSecret(secret) {
        if (typeof secret !== 'string' || secret.length < 4) return this;
        if (!this._core.secrets.includes(secret)) {
            this._core.secrets.push(secret);
            this._core.secrets.sort((a, b) => b.length - a.length);
        }
        return this;
    }

    isLevelEnabled(level) {
        return LEVELS[level] >= LEVELS[this._core.level];
    }

    log(level, message, meta) {
        if (!Object.prototype.hasOwnProperty.call(LEVELS, level)) level = 'info';

        const core = this._core;
        if (LEVELS[level] < LEVELS[core.level]) return undefined;

        const { secrets } = core;
        let cleanMeta = sanitize(meta, secrets);

        if (Object.keys(this.context).length) {
            const context = sanitize(this.context, secrets);
            cleanMeta = cleanMeta === undefined
                ? context
                : (cleanMeta && typeof cleanMeta === 'object' && !Array.isArray(cleanMeta)
                    ? { ...context, ...cleanMeta }
                    : { ...context, detail: cleanMeta });
        }

        const entry = {
            id: ++core.sequence,
            timestamp: new Date(core.now()).toISOString(),
            level,
            scope: this.scope || null,
            message: redactString(message === undefined ? '' : message, secrets),
            meta: cleanMeta === undefined ? null : cleanMeta
        };

        core.buffer.push(entry);
        if (core.buffer.length > core.bufferSize) {
            core.buffer.splice(0, core.buffer.length - core.bufferSize);
        }

        if (!core.silent) {
            const line = formatEntry(entry);
            const stream = level === 'warn' || level === 'error' ? core.stderr : core.stdout;
            try {
                stream.write(`${line}\n`);
            } catch (error) {
                // Logging must never crash the process.
            }
        }

        for (const listener of [...core.subscribers]) {
            try {
                listener(entry);
            } catch (error) {
                // A broken subscriber must not break logging.
            }
        }

        return entry;
    }

    getEntries(options = {}) {
        const { limit = 100, level, sinceId, scope } = options;
        const minLevel = level && Object.prototype.hasOwnProperty.call(LEVELS, level) ? LEVELS[level] : 0;
        const safeLimit = Math.max(1, Math.min(this._core.bufferSize, Math.floor(Number(limit) || 100)));

        let entries = this._core.buffer.filter(entry => {
            if (LEVELS[entry.level] < minLevel) return false;
            if (sinceId !== undefined && entry.id <= sinceId) return false;
            if (scope && entry.scope !== scope) return false;
            return true;
        });

        if (entries.length > safeLimit) entries = entries.slice(entries.length - safeLimit);
        return structuredClone(entries);
    }

    subscribe(listener) {
        if (typeof listener !== 'function') throw new TypeError('Logger subscriber must be a function.');
        this._core.subscribers.add(listener);
        return () => this._core.subscribers.delete(listener);
    }

    clear() {
        this._core.buffer.length = 0;
        return this;
    }
}

function createLogger(options = {}) {
    const level = LEVEL_NAMES.includes(options.level) ? options.level : 'info';
    const bufferSize = Math.max(1, Math.min(10000, Math.floor(Number(options.bufferSize) || 300)));
    const now = typeof options.now === 'function' ? options.now : Date.now;
    const secrets = [...new Set((options.secrets || []).filter(secret => typeof secret === 'string' && secret.length >= 4))]
        .sort((a, b) => b.length - a.length);

    const core = {
        level,
        bufferSize,
        buffer: [],
        sequence: 0,
        subscribers: new Set(),
        secrets,
        silent: options.silent === true,
        stdout: options.stdout || process.stdout,
        stderr: options.stderr || process.stderr,
        now
    };

    return new Logger(core);
}

module.exports = {
    LEVELS,
    LEVEL_NAMES,
    REDACTED,
    Logger,
    createLogger,
    redactString,
    sanitize
};
