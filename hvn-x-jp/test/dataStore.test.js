'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
    StoreError,
    DynamicBotError,
    LicenseStore,
    AuditLog,
    BotSettingsStore,
    DynamicBotStore,
    normalizeLicenseKey,
    maskLicenseKey,
    maskBotToken,
    generateLicenseKey,
    LICENSE_ALPHABET
} = require('../src/dataStore');

function tempDir(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hvn-store-test-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

test('normalizeLicenseKey accepts case, spaces and missing hyphens, rejects junk', () => {
    assert.equal(normalizeLicenseKey('hs-abcd-efgh-jklm'), 'HS-ABCD-EFGH-JKLM');
    assert.equal(normalizeLicenseKey('  HS ABCD EFGH JKLM  '), 'HS-ABCD-EFGH-JKLM');
    assert.equal(normalizeLicenseKey('HSABCDEFGHJKLM'), 'HS-ABCD-EFGH-JKLM');
    assert.equal(normalizeLicenseKey('HS-abcd-efgh-jkl'), null);
    assert.equal(normalizeLicenseKey('XX-ABCD-EFGH-JKLM'), null);
    assert.equal(normalizeLicenseKey('HS-ABCD-EFGH-JKLM-EXTRA'), null);
    assert.equal(normalizeLicenseKey(''), null);
    assert.equal(normalizeLicenseKey(null), null);
    assert.equal(normalizeLicenseKey(12345), null);
});

test('generateLicenseKey uses the unambiguous alphabet and HS-XXXX-XXXX-XXXX format', () => {
    for (let i = 0; i < 40; i += 1) {
        const key = generateLicenseKey();
        assert.match(key, /^HS-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
        for (const part of key.slice(3).split('-')) {
            for (const char of part) assert.ok(LICENSE_ALPHABET.includes(char), `unexpected char ${char}`);
        }
        assert.equal(/[O0I1]/.test(key.slice(3)), false);
        assert.equal(maskLicenseKey(key), `HS-****-****-${key.slice(-4)}`);
    }
    assert.equal(maskLicenseKey('not-a-key'), 'HS-****-****-****');
});

test('LicenseStore generates, finds, lists and counts keys without any expiry', (t) => {
    const file = path.join(tempDir(t), 'licenses.json');
    let now = Date.parse('2026-01-02T03:04:05.000Z');
    const store = new LicenseStore({ file, now: () => now });

    assert.deepEqual(store.counts(), { total: 0, active: 0, revoked: 0 });
    assert.deepEqual(store.list(), []);

    const first = store.generate({ label: '  Member\u0007 One  ' });
    assert.match(first.id, /^lic_[a-f0-9]{16}$/);
    assert.match(first.key, /^HS-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    assert.equal(first.status, 'active');
    assert.equal(first.label, 'Member One');
    assert.equal(first.createdAt, '2026-01-02T03:04:05.000Z');
    assert.equal(first.revokedAt, null);
    assert.equal('expiresAt' in first, false);
    assert.equal('expiresAt' in store.findById(first.id), false);

    now += 1000;
    const second = store.generate();
    assert.notEqual(second.key, first.key);
    assert.equal(second.label, null);
    assert.equal(second.createdAt, '2026-01-02T03:04:06.000Z');

    // Case-insensitive lookup finds only active keys.
    assert.equal(store.findActiveByKey(first.key.toLowerCase()).id, first.id);
    assert.equal(store.findActiveByKey(first.key.replace(/-/g, ' ')).id, first.id);
    assert.equal(store.findActiveByKey('HS-AAAA-BBBB-CCCC'), null);
    assert.equal(store.findActiveByKey('garbage'), null);

    // Newest first.
    assert.deepEqual(store.list().map(record => record.id), [second.id, first.id]);
    assert.deepEqual(store.counts(), { total: 2, active: 2, revoked: 0 });

    // Returned records are copies, not internal references.
    first.label = 'mutated';
    assert.equal(store.findById(first.id).label, 'Member One');

    // Only data files, no leftover temp files.
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ['licenses.json']);
});

test('LicenseStore revokes, removes and reloads persisted keys from disk', (t) => {
    const dir = tempDir(t);
    const file = path.join(dir, 'licenses.json');
    let now = Date.parse('2026-02-01T00:00:00.000Z');
    const store = new LicenseStore({ file, now: () => now });

    const active = store.generate({ label: 'keep' });
    const revoked = store.generate({ label: 'revoke me' });
    const removed = store.generate({ label: 'delete me' });

    now += 5000;
    const revokedRecord = store.revoke(revoked.id);
    assert.equal(revokedRecord.status, 'revoked');
    assert.equal(revokedRecord.revokedAt, '2026-02-01T00:00:05.000Z');
    assert.equal(store.findActiveByKey(revoked.key), null);
    assert.equal(store.revoke(revoked.id).revokedAt, '2026-02-01T00:00:05.000Z'); // idempotent
    assert.equal(store.revoke('lic_missing'), null);

    assert.equal(store.remove(removed.id).id, removed.id);
    assert.equal(store.findById(removed.id), null);
    assert.equal(store.remove(removed.id), null);

    assert.deepEqual(store.counts(), { total: 2, active: 1, revoked: 1 });
    assert.deepEqual(store.list({ status: 'active' }).map(record => record.id), [active.id]);
    assert.deepEqual(store.list({ status: 'revoked' }).map(record => record.id), [revoked.id]);
    assert.equal(store.list({ status: 'nope' }).length, 0);

    // Reload: state survives a restart.
    const reloaded = new LicenseStore({ file });
    assert.deepEqual(reloaded.counts(), { total: 2, active: 1, revoked: 1 });
    assert.equal(reloaded.findById(active.id).key, active.key);
    assert.equal(reloaded.findById(revoked.id).status, 'revoked');
    assert.equal(reloaded.findById(removed.id), null);
    assert.equal(reloaded.findActiveByKey(active.key).id, active.id);
    assert.equal(reloaded.findActiveByKey(revoked.key), null);
});

test('LicenseStore fails loudly on corrupt data files instead of silently rotating keys', (t) => {
    const dir = tempDir(t);
    const badJson = path.join(dir, 'bad.json');
    fs.writeFileSync(badJson, '{not json', 'utf8');
    assert.throws(() => new LicenseStore({ file: badJson }), StoreError);

    const badShape = path.join(dir, 'bad-shape.json');
    fs.writeFileSync(badShape, JSON.stringify({ keys: 'nope' }), 'utf8');
    assert.throws(() => new LicenseStore({ file: badShape }), StoreError);

    assert.throws(() => new LicenseStore({}), TypeError);
});

test('AuditLog records newest-first, survives reload, masks nothing extra and stays bounded', (t) => {
    const dir = tempDir(t);
    const file = path.join(dir, 'audit-log.json');
    let now = Date.parse('2026-03-01T10:00:00.000Z');
    const audit = new AuditLog({ file, now: () => now, maxEntries: 50 });

    const first = audit.record({
        action: 'license.generate',
        actor: 'admin',
        outcome: 'success',
        keyId: 'lic_1',
        keyMasked: 'HS-****-****-ABCD',
        ip: '127.0.0.1',
        detail: 'label: test'
    });
    assert.match(first.id, /^aud_[a-f0-9]{16}$/);
    assert.equal(first.timestamp, '2026-03-01T10:00:00.000Z');

    now += 1000;
    audit.record({ action: 'admin.login', actor: 'admin', outcome: 'failure', ip: '127.0.0.1', detail: 'Invalid admin password' });
    audit.record({ action: 'license.revoke', outcome: 'weird', keyId: 'lic_1', keyMasked: 'HS-****-****-ABCD' });

    const list = audit.list({ limit: 10 });
    assert.deepEqual(list.map(entry => entry.action), ['license.revoke', 'admin.login', 'license.generate']);
    assert.equal(list[0].outcome, 'success');
    assert.equal(list[1].outcome, 'failure');
    assert.equal(list[2].keyMasked, 'HS-****-****-ABCD');
    assert.equal(list[2].detail, 'label: test');

    // limit slices from the newest end, still newest-first.
    assert.deepEqual(audit.list({ limit: 2 }).map(entry => entry.action), ['license.revoke', 'admin.login']);

    const reloaded = new AuditLog({ file });
    assert.deepEqual(reloaded.list({ limit: 10 }).map(entry => entry.action), ['license.revoke', 'admin.login', 'license.generate']);
    assert.equal(reloaded.list({ limit: 1 })[0].action, 'license.revoke');

    // Bounded: only the newest 50 entries are kept.
    for (let i = 0; i < 60; i += 1) audit.record({ action: `action.${i}`, actor: 'admin' });
    const bounded = new AuditLog({ file, maxEntries: 50 });
    const entries = bounded.list({ limit: 1000 });
    assert.equal(entries.length, 50);
    assert.equal(entries[0].action, 'action.59');
    assert.equal(entries[49].action, 'action.10');
});

test('BotSettingsStore persists one saved voice backup per bot', (t) => {
    const file = path.join(tempDir(t), 'bot-settings.json');
    const store = new BotSettingsStore({ file });

    assert.equal(store.getBotVoice('alpha'), null);
    assert.deepEqual(store.list(), {});

    assert.deepEqual(store.setBotVoice('ALPHA', { guildId: '123456789012345678', channelId: '223456789012345678' }), {
        guildId: '123456789012345678',
        channelId: '223456789012345678'
    });
    store.setBotVoice('beta', { guildId: null, channelId: '323456789012345678' });

    assert.deepEqual(store.getBotVoice('alpha'), { guildId: '123456789012345678', channelId: '223456789012345678' });
    assert.deepEqual(store.getBotVoice('beta'), { guildId: null, channelId: '323456789012345678' });
    assert.throws(() => store.setBotVoice('alpha', { guildId: '1', channelId: '' }), StoreError);

    const reloaded = new BotSettingsStore({ file });
    assert.deepEqual(reloaded.list(), {
        alpha: { guildId: '123456789012345678', channelId: '223456789012345678' },
        beta: { guildId: null, channelId: '323456789012345678' }
    });
    assert.equal(reloaded.removeBotVoice('alpha'), true);
    assert.equal(reloaded.removeBotVoice('alpha'), false);
    assert.equal(new BotSettingsStore({ file }).getBotVoice('alpha'), null);
    assert.deepEqual(new BotSettingsStore({ file }).getBotVoice('beta'), { guildId: null, channelId: '323456789012345678' });
});

test('BotSettingsStore.removeBotData clears both a saved voice backup and Phase 3 voice controls', (t) => {
    const file = path.join(tempDir(t), 'bot-settings.json');
    const store = new BotSettingsStore({ file });
    store.setBotVoice('dynamic-one', { guildId: '123456789012345678', channelId: '223456789012345678' });
    store.setVoiceControls('dynamic-one', {
        autoJoin: { enabled: true, guildId: '123456789012345678' },
        autoMute: { enabled: true, sensitivity: 'high' }
    });
    store.setBotVoice('keep-me', { guildId: '123456789012345678', channelId: '323456789012345678' });
    store.setVoiceControls('keep-me', {
        autoJoin: { enabled: false },
        autoMute: { enabled: false, sensitivity: 'low' }
    });
    assert.equal(store.hasVoiceControls('dynamic-one'), true);

    assert.equal(store.removeBotData('DYNAMIC-ONE'), true);
    assert.equal(store.getBotVoice('dynamic-one'), null);
    assert.equal(store.hasVoiceControls('dynamic-one'), false);
    assert.equal(store.getVoiceControls('dynamic-one').autoJoin.enabled, false);
    assert.equal(store.getVoiceControls('dynamic-one').autoJoin.guildId, null);
    // Idempotent when nothing remains, and does not disturb other bots.
    assert.equal(store.removeBotData('dynamic-one'), false);
    assert.ok(store.getBotVoice('keep-me'));
    assert.equal(store.getVoiceControls('keep-me').autoMute.sensitivity, 'low');

    const reloaded = new BotSettingsStore({ file });
    assert.equal(reloaded.getBotVoice('dynamic-one'), null);
    assert.equal(reloaded.hasVoiceControls('dynamic-one'), false);
    assert.equal(reloaded.getVoiceControls('dynamic-one').autoJoin.enabled, false);
    assert.ok(reloaded.getBotVoice('keep-me'));
});

test('DynamicBotStore validates, persists, masks raw tokens and reloads', (t) => {
    const dir = tempDir(t);
    const file = path.join(dir, 'bots.json');
    let now = Date.parse('2026-04-01T00:00:00.000Z');
    const store = new DynamicBotStore({ file, now: () => now });
    const token = 'dynamic-store-token-0123456789abcdef';

    assert.equal(store.size(), 0);
    assert.deepEqual(store.listPublic(), []);
    assert.equal(maskBotToken(token), '••••••••cdef');
    assert.equal(maskBotToken('abc'), '••••••••');

    // Invalid inputs never include raw token values in their messages.
    const badInputs = [
        [{}, /Bot name is required/i],
        [{ name: '   ', token }, /Bot name is required/i],
        [{ name: 'x'.repeat(65), token }, /at most 64/i],
        [{ name: 'Bad\u0007Name', token }, /control characters/i],
        [{ name: 'Night Watch' }, /Bot token is required/i],
        [{ name: 'Night Watch', token: 'has space inside' }, /whitespace/i],
        [{ name: 'Night Watch', token: 'bad\u0007token' }, /control characters/i],
        [{ name: 'Night Watch', token: 'x'.repeat(513) }, /too long/i],
        [{ name: 'Night Watch', token, guildId: 'not-a-guild' }, /numeric Discord ID/i],
        [{ name: 'Night Watch', token, guildId: '1'.repeat(26) }, /numeric Discord ID/i],
        [{ name: 'Night Watch', token, autoJoin: 'maybe' }, /autoJoin must be a boolean/i],
        [{ name: 'Night Watch', token, autoMute: 'nope' }, /autoMute must be a boolean/i],
        [{ name: 'Night Watch', token, sensitivity: 'extreme' }, /sensitivity must be one of/i],
        [{ id: 'Bad Id!', name: 'Night Watch', token }, /Bot id must use/i]
    ];
    for (const [input, pattern] of badInputs) {
        assert.throws(() => store.add(input), (error) => {
            assert.ok(error instanceof DynamicBotError, `expected DynamicBotError for ${JSON.stringify(Object.keys(input))}`);
            assert.match(error.message, pattern);
            assert.equal(error.statusCode, 400);
            assert.equal(error.message.includes(token), false);
            return true;
        });
    }
    assert.equal(store.size(), 0);

    const record = store.add({
        name: '  Night Watch  ',
        token: `Bot ${token} `,
        guildId: ' 123456789012345678 ',
        autoJoin: 'true',
        autoMute: 1,
        sensitivity: 'high'
    });
    assert.equal(record.id, 'night-watch');
    assert.equal(record.name, 'Night Watch');
    assert.equal(record.token, token);
    assert.equal(record.guildId, '123456789012345678');
    assert.equal(record.autoJoin, true);
    assert.equal(record.autoMute, true);
    assert.equal(record.sensitivity, 'high');
    assert.equal(record.createdAt, '2026-04-01T00:00:00.000Z');
    assert.equal(record.updatedAt, '2026-04-01T00:00:00.000Z');

    const publicView = store.getPublic('NIGHT-WATCH');
    assert.deepEqual(Object.keys(publicView).sort(), [
        'autoJoin', 'autoMute', 'createdAt', 'guildId', 'id', 'name', 'sensitivity', 'tokenMasked', 'updatedAt'
    ]);
    assert.equal(publicView.tokenMasked, '••••••••cdef');
    assert.equal('token' in publicView, false);
    assert.equal(JSON.stringify(store.listPublic()).includes(token), false);

    // Raw token only lives in the persisted file and the internal get() accessor.
    const disk = fs.readFileSync(file, 'utf8');
    assert.equal(disk.includes(token), true);
    const parsed = JSON.parse(disk);
    assert.equal(parsed.version, 1);
    assert.equal(parsed.bots.length, 1);
    assert.equal(parsed.bots[0].token, token);

    // Duplicate ids/tokens and .env-reserved ids are rejected before writing.
    assert.throws(() => store.add({ name: 'Night Watch', token: 'another-token-0123456789abcdef' }), (error) => {
        assert.ok(error instanceof DynamicBotError);
        assert.equal(error.code, 'DUPLICATE_BOT');
        assert.equal(error.statusCode, 409);
        return true;
    });
    assert.throws(() => store.add({ name: 'Second Bot', token }), (error) => {
        assert.ok(error instanceof DynamicBotError);
        assert.equal(error.code, 'DUPLICATE_TOKEN');
        assert.equal(error.statusCode, 409);
        assert.equal(error.message.includes(token), false);
        return true;
    });
    assert.throws(
        () => store.add({ name: 'Alpha', token: 'reserved-token-0123456789abcdef' }, { reservedIds: ['ALPHA'] }),
        error => error instanceof DynamicBotError && error.code === 'DUPLICATE_BOT'
    );
    assert.equal(store.size(), 1);

    now += 5000;
    const second = store.add({ name: 'Second Bot', token: 'second-token-0123456789abcdef', guildId: '' });
    assert.equal(second.id, 'second-bot');
    assert.equal(second.guildId, null);
    assert.equal(second.autoJoin, false);
    assert.equal(second.autoMute, false);
    assert.equal(second.sensitivity, 'medium');
    assert.equal(second.createdAt, '2026-04-01T00:00:05.000Z');

    // Reload keeps valid records, skips malformed ones and keeps tokens masked publicly.
    const reloaded = new DynamicBotStore({ file });
    assert.equal(reloaded.size(), 2);
    assert.equal(reloaded.get('night-watch').token, token);
    assert.equal(reloaded.getPublic('second-bot').tokenMasked, '••••••••cdef');
    assert.equal(JSON.stringify(reloaded.listPublic()).includes('second-token-0123456789abcdef'), false);

    const removed = reloaded.remove('NIGHT-WATCH');
    assert.equal(removed.id, 'night-watch');
    assert.equal('token' in removed, false);
    assert.equal(reloaded.remove('night-watch'), null);
    assert.equal(new DynamicBotStore({ file }).size(), 1);
    assert.equal(new DynamicBotStore({ file }).has('night-watch'), false);

    // Corrupt root shape fails loudly instead of silently overwriting the file.
    const badShape = path.join(dir, 'bad-shape.json');
    fs.writeFileSync(badShape, JSON.stringify({ version: 1, bots: 'nope' }), 'utf8');
    assert.throws(() => new DynamicBotStore({ file: badShape }), StoreError);
    assert.throws(() => new DynamicBotStore({}), TypeError);
});
