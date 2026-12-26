'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ActivityType } = require('discord.js');

const {
    ACTIVITY_TYPES,
    ACTIVITY_TYPE_NAMES,
    STATUSES,
    PresenceError,
    normalizeActivityType,
    normalizeStatus,
    validateActivityText,
    validateActivity,
    validatePresencePatch,
    mergePresence,
    buildPresencePayload
} = require('../src/presence');

test('activity type constants match discord.js ActivityType', () => {
    assert.equal(ACTIVITY_TYPES.playing, ActivityType.Playing);
    assert.equal(ACTIVITY_TYPES.listening, ActivityType.Listening);
    assert.equal(ACTIVITY_TYPES.watching, ActivityType.Watching);
    assert.equal(ACTIVITY_TYPES.competing, ActivityType.Competing);
    assert.deepEqual(ACTIVITY_TYPE_NAMES, ['playing', 'listening', 'watching', 'competing']);
    assert.deepEqual(STATUSES, ['online', 'idle', 'dnd', 'invisible']);
});

test('normalizeActivityType handles case, blanks and none', () => {
    assert.equal(normalizeActivityType('WATCHING'), 'watching');
    assert.equal(normalizeActivityType('  listening '), 'listening');
    assert.equal(normalizeActivityType('', 'playing'), 'playing');
    assert.equal(normalizeActivityType(undefined, 'competing'), 'competing');
    assert.equal(normalizeActivityType('none'), null);
    assert.equal(normalizeActivityType('None'), null);

    assert.throws(() => normalizeActivityType('streaming'), PresenceError);
    assert.throws(() => normalizeActivityType('custom'), PresenceError);
    assert.throws(() => normalizeActivityType('gaming'), PresenceError);
});

test('normalizeStatus handles aliases and rejects unknown statuses', () => {
    assert.equal(normalizeStatus('ONLINE'), 'online');
    assert.equal(normalizeStatus('idle'), 'idle');
    assert.equal(normalizeStatus('dnd'), 'dnd');
    assert.equal(normalizeStatus('Do Not Disturb'), 'dnd');
    assert.equal(normalizeStatus('invisible'), 'invisible');
    assert.equal(normalizeStatus(undefined, 'idle'), 'idle');
    assert.equal(normalizeStatus(''), 'online');

    assert.throws(() => normalizeStatus('offline'), PresenceError);
    assert.throws(() => normalizeStatus('away'), PresenceError);
});

test('validateActivityText trims, enforces limits and blocks control characters', () => {
    assert.equal(validateActivityText('  Valorant  '), 'Valorant');
    assert.equal(validateActivityText('x'.repeat(128)).length, 128);

    assert.throws(() => validateActivityText(''), PresenceError);
    assert.throws(() => validateActivityText('   '), PresenceError);
    assert.throws(() => validateActivityText('x'.repeat(129)), PresenceError);
    assert.throws(() => validateActivityText('bad\ntext'), PresenceError);
    assert.throws(() => validateActivityText('bad\u0007text'), PresenceError);
    assert.throws(() => validateActivityText(42), PresenceError);
});

test('validateActivity accepts type/text objects and rejects junk', () => {
    assert.deepEqual(validateActivity({ text: 'Minecraft' }), { type: 'playing', text: 'Minecraft' });
    assert.deepEqual(validateActivity({ type: 'Watching', text: ' YouTube ' }), { type: 'watching', text: 'YouTube' });

    assert.throws(() => validateActivity({ type: 'none', text: 'x' }), PresenceError);
    assert.throws(() => validateActivity({ type: 'playing', text: 'x', url: 'https://example.com' }), PresenceError);
    assert.throws(() => validateActivity('Minecraft'), PresenceError);
    assert.throws(() => validateActivity(null), PresenceError);
    assert.throws(() => validateActivity({ type: 'playing' }), PresenceError);
});

test('validatePresencePatch accepts partial updates only and rejects unknown fields', () => {
    assert.deepEqual(validatePresencePatch({ status: 'idle' }), { status: 'idle' });
    assert.deepEqual(validatePresencePatch({ activity: null }), { activity: null });
    assert.deepEqual(validatePresencePatch({ status: 'dnd', activity: { type: 'watching', text: 'YouTube' } }), {
        status: 'dnd',
        activity: { type: 'watching', text: 'YouTube' }
    });

    assert.throws(() => validatePresencePatch({}), PresenceError);
    assert.throws(() => validatePresencePatch(null), PresenceError);
    assert.throws(() => validatePresencePatch([]), PresenceError);
    assert.throws(() => validatePresencePatch('idle'), PresenceError);
    assert.throws(() => validatePresencePatch({ status: '' }), PresenceError);
    assert.throws(() => validatePresencePatch({ status: '   ' }), PresenceError);
    assert.throws(() => validatePresencePatch({ status: 5 }), PresenceError);
    assert.throws(() => validatePresencePatch({ status: 'online', token: 'x' }), PresenceError);
    assert.throws(() => validatePresencePatch({ activity: { type: 'listening', text: 'x', secret: 'y' } }), PresenceError);
    assert.throws(() => validatePresencePatch({ activity: 'Minecraft' }), PresenceError);
});

test('mergePresence applies patches without clobbering unspecified fields', () => {
    const current = { status: 'online', activity: { type: 'playing', text: 'Valorant' } };

    assert.deepEqual(mergePresence(current, { status: 'idle' }), {
        status: 'idle',
        activity: { type: 'playing', text: 'Valorant' }
    });
    assert.deepEqual(mergePresence(current, { activity: null }), {
        status: 'online',
        activity: null
    });
    assert.deepEqual(mergePresence(current, { activity: { type: 'watching', text: 'YouTube' } }), {
        status: 'online',
        activity: { type: 'watching', text: 'YouTube' }
    });
});

test('buildPresencePayload produces discord.js-compatible presence objects', () => {
    assert.deepEqual(buildPresencePayload({ status: 'dnd', activity: { type: 'watching', text: 'HvN × JP' } }), {
        status: 'dnd',
        activities: [{ name: 'HvN × JP', type: ActivityType.Watching }]
    });

    assert.deepEqual(buildPresencePayload({ status: 'online', activity: null }), {
        status: 'online',
        activities: []
    });

    assert.deepEqual(buildPresencePayload({ status: 'idle', activity: { type: 'competing', text: 'Cup' } }), {
        status: 'idle',
        activities: [{ name: 'Cup', type: ActivityType.Competing }]
    });
});
