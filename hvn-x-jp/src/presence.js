'use strict';

/**
 * Presence helpers shared by the config loader, the bot instance and the
 * control API. Kept free of discord.js imports so it stays cheap to load and
 * easy to unit test; numeric values match discord.js `ActivityType`.
 */

const ACTIVITY_TYPES = Object.freeze({
    playing: 0,
    listening: 2,
    watching: 3,
    competing: 5
});

const ACTIVITY_TYPE_NAMES = Object.freeze(Object.keys(ACTIVITY_TYPES));
const STATUSES = Object.freeze(['online', 'idle', 'dnd', 'invisible']);
const ACTIVITY_TEXT_MAX_LENGTH = 128;

class PresenceError extends Error {
    constructor(message) {
        super(message);
        this.name = 'PresenceError';
        this.code = 'VALIDATION_ERROR';
    }
}

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Normalizes an activity type. Returns `null` for "none" (no activity).
 * Throws PresenceError for anything unsupported.
 */
function normalizeActivityType(raw, fallback = 'playing') {
    if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;

    const normalized = String(raw).trim().toLowerCase();
    if (normalized === 'none') return null;

    if (Object.prototype.hasOwnProperty.call(ACTIVITY_TYPES, normalized)) return normalized;

    throw new PresenceError(
        `Invalid activity type "${normalized}". Allowed: ${ACTIVITY_TYPE_NAMES.join(', ')}, none.`
    );
}

function normalizeStatus(raw, fallback = 'online') {
    if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;

    const normalized = String(raw).trim().toLowerCase().replace(/\s+/g, '_');
    const aliased = normalized === 'do_not_disturb' ? 'dnd' : normalized;

    if (STATUSES.includes(aliased)) return aliased;

    throw new PresenceError(`Invalid status "${normalized}". Allowed: ${STATUSES.join(', ')}.`);
}

function validateActivityText(raw) {
    if (typeof raw !== 'string') throw new PresenceError('Activity text must be a string.');

    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f]/.test(raw)) {
        throw new PresenceError('Activity text must not contain control characters.');
    }

    const text = raw.trim();
    if (!text) throw new PresenceError('Activity text must not be empty. Use null to clear the activity.');
    if (text.length > ACTIVITY_TEXT_MAX_LENGTH) {
        throw new PresenceError(`Activity text must be at most ${ACTIVITY_TEXT_MAX_LENGTH} characters.`);
    }

    return text;
}

function validateActivity(raw) {
    if (!isPlainObject(raw)) throw new PresenceError('Activity must be an object with "type" and "text", or null.');

    for (const key of Object.keys(raw)) {
        if (key !== 'type' && key !== 'text') {
            throw new PresenceError(`Unknown activity field "${key}". Allowed fields: type, text.`);
        }
    }

    const type = raw.type === undefined ? 'playing' : normalizeActivityType(raw.type);
    if (type === null) throw new PresenceError('Activity type cannot be "none". Use activity: null to clear the activity.');

    return { type, text: validateActivityText(raw.text) };
}

/**
 * Validates a partial presence update coming from the control API.
 * Returns a clean object containing only the fields that were supplied.
 */
function validatePresencePatch(patch) {
    if (!isPlainObject(patch)) throw new PresenceError('Presence update must be a JSON object.');

    const allowedKeys = new Set(['status', 'activity']);
    const keys = Object.keys(patch);

    if (!keys.length) throw new PresenceError('Presence update must include "status" and/or "activity".');

    for (const key of keys) {
        if (!allowedKeys.has(key)) {
            throw new PresenceError(`Unknown field "${key}". Allowed fields: status, activity.`);
        }
    }

    const result = {};

    if (Object.prototype.hasOwnProperty.call(patch, 'status')) {
        if (typeof patch.status !== 'string' || !patch.status.trim()) {
            throw new PresenceError(`Status must be one of: ${STATUSES.join(', ')}.`);
        }
        result.status = normalizeStatus(patch.status, null);
    }

    if (Object.prototype.hasOwnProperty.call(patch, 'activity')) {
        result.activity = patch.activity === null ? null : validateActivity(patch.activity);
    }

    return result;
}

function mergePresence(current, patch) {
    return {
        status: patch.status !== undefined ? patch.status : current.status,
        activity: Object.prototype.hasOwnProperty.call(patch, 'activity') ? patch.activity : current.activity
    };
}

/**
 * Converts our internal presence representation into the payload accepted by
 * discord.js `client.user.setPresence(...)`.
 */
function buildPresencePayload(presence) {
    const activity = presence && presence.activity;
    const status = presence && presence.status ? presence.status : 'online';

    return {
        status,
        activities: activity
            ? [{ name: activity.text, type: ACTIVITY_TYPES[activity.type] }]
            : []
    };
}

module.exports = {
    ACTIVITY_TYPES,
    ACTIVITY_TYPE_NAMES,
    ACTIVITY_TEXT_MAX_LENGTH,
    STATUSES,
    PresenceError,
    normalizeActivityType,
    normalizeStatus,
    validateActivityText,
    validateActivity,
    validatePresencePatch,
    mergePresence,
    buildPresencePayload
};
