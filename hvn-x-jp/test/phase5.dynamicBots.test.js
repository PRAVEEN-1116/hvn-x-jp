'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createApp } = require('../src/app');
const {
    createFakeFactory,
    createFakeVoiceLibrary,
    waitFor,
    sleep
} = require('./helpers/fakes');

const TOKENS = {
    alpha: 'alpha-token-0123456789abcdef',
    beta: 'beta-token-fedcba9876543210'
};
const NIGHT_TOKEN = 'night-watch-token-0123456789abcd9f3a';
const SECOND_TOKEN = 'second-bot-token-0123456789abcdef';
const ADMIN_PASSWORD = 'phase5-admin-password-123';

const GUILD_A = '100000000000000001';
const GUILD_B = '100000000000000002';
const CH_LOUNGE = '200000000000000001';
const CH_STAGE = '200000000000000002';
const CH_B = '300000000000000001';

function tempDir(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hvn-phase5-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

function makeGuilds({ lounge = [{ id: '111', username: 'alice' }, { id: '112', username: 'bob' }], stage = [{ id: '121', username: 'carol' }] } = {}) {
    return {
        [GUILD_A]: {
            name: 'Heaven HQ',
            memberCount: 4321,
            channels: [
                { id: CH_LOUNGE, name: 'General Lounge', type: 2, members: lounge },
                { id: CH_STAGE, name: 'Town Hall', type: 13, members: stage }
            ]
        },
        [GUILD_B]: {
            name: 'Beta Base',
            memberCount: 55,
            channels: [
                { id: CH_B, name: 'Beta Lounge', type: 2, members: [] }
            ]
        }
    };
}

function rawRequest(base, pathname, options = {}) {
    return fetch(base + pathname, options).then(async (response) => {
        const text = await response.text();
        let json = null;
        try { json = JSON.parse(text); } catch (error) { json = null; }
        return { response, status: response.status, text, json, headers: response.headers };
    });
}

function jsonOptions(method, body, headers = {}) {
    return {
        method,
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body)
    };
}

function cookiePair(setCookie) {
    assert.ok(setCookie, 'expected a Set-Cookie header');
    return setCookie.split(';')[0];
}

async function adminLogin(base, password = ADMIN_PASSWORD) {
    const login = await rawRequest(base, '/api/admin/login', jsonOptions('POST', { password }));
    assert.equal(login.status, 200);
    return cookiePair(login.headers.get('set-cookie'));
}

async function getLicenseCookie(base, adminCookie, label = 'Phase 5 tests') {
    const created = await rawRequest(base, '/api/admin/licenses', jsonOptions('POST', { label }, { Cookie: adminCookie }));
    assert.equal(created.status, 201);
    const login = await rawRequest(base, '/api/auth/license', jsonOptions('POST', { key: created.json.license.key }));
    assert.equal(login.status, 200);
    return cookiePair(login.headers.get('set-cookie'));
}

async function startApp(t, { dataDir = tempDir(t), guilds = makeGuilds(), adminPassword = ADMIN_PASSWORD } = {}) {
    const env = {
        PORT: '0',
        HOST: '127.0.0.1',
        BOTS: 'alpha,beta',
        BOT_ALPHA_TOKEN: TOKENS.alpha,
        BOT_BETA_TOKEN: TOKENS.beta,
        BOT_ALPHA_NAME: 'Alpha',
        BOT_BETA_NAME: 'Beta',
        ADMIN_PASSWORD: adminPassword,
        CONTROL_TOKEN: '',
        DATA_DIR: dataDir,
        STARTUP_STAGGER_MS: '0',
        RESTART_LIMIT: '3',
        RESTART_BASE_MS: '8',
        RESTART_MAX_MS: '20',
        RESTART_WINDOW_MS: '60000',
        RESTART_STABLE_MS: '60000',
        RESTART_JITTER_RATIO: '0',
        LOGIN_TIMEOUT_MS: '250',
        RECONNECT_GRACE_MS: '50',
        SHUTDOWN_TIMEOUT_MS: '1000',
        SSE_HEARTBEAT_MS: '60'
    };

    const factory = createFakeFactory({
        alpha: { guilds },
        beta: { guilds },
        default: { guilds }
    });
    const fakeVoice = createFakeVoiceLibrary();
    const app = createApp({
        env,
        createClient: factory,
        voiceLibrary: fakeVoice.library,
        stdout: { write() {} },
        stderr: { write() {} }
    });

    await app.listen();
    await app.startBots();
    const base = `http://127.0.0.1:${app.port}`;
    return { app, factory, env, dataDir, base, fakeVoice };
}

async function stopQuietly(ctx) {
    if (!ctx) return;
    try { await ctx.app.stop(); } catch (error) { /* ignore */ }
}

const maskOf = token => `••••••••${token.slice(-4)}`;

// ---------------------------------------------------------------------------
// Admin auth + invalid input handling
// ---------------------------------------------------------------------------

test('admin bot add/remove endpoints require an admin session and reject invalid input', async (t) => {
    const ctx = await startApp(t);
    try {
        const { base, app } = ctx;

        // Unauthenticated callers get 401 on every admin bot route.
        for (const [method, route, body] of [
            ['GET', '/api/admin/bots', null],
            ['POST', '/api/admin/bots', { name: 'Night Watch', token: NIGHT_TOKEN }],
            ['DELETE', '/api/admin/bots/night-watch', null]
        ]) {
            const options = method === 'GET' ? {} : jsonOptions(method, body || {});
            const res = await rawRequest(base, route, options);
            assert.equal(res.status, 401, `${method} ${route} without session`);
            assert.equal(res.json.code, 'UNAUTHORIZED');
        }

        const adminCookie = await adminLogin(base);
        const licenseCookie = await getLicenseCookie(base, adminCookie);
        const auth = { Cookie: adminCookie };
        const licenseAuth = { Cookie: licenseCookie };

        // A license session is enough for the control API but never for admin routes.
        for (const [method, route, body] of [
            ['GET', '/api/admin/bots', null],
            ['POST', '/api/admin/bots', { name: 'Night Watch', token: NIGHT_TOKEN }],
            ['DELETE', '/api/admin/bots/night-watch', null]
        ]) {
            const options = method === 'GET'
                ? { headers: licenseAuth }
                : jsonOptions(method, body || {}, licenseAuth);
            const res = await rawRequest(base, route, options);
            assert.equal(res.status, 401, `${method} ${route} with license only`);
        }

        // Method checks happen after admin auth.
        const wrongSiteMethod = await rawRequest(base, '/api/admin/bots', jsonOptions('PUT', {}, auth));
        assert.equal(wrongSiteMethod.status, 405);
        assert.equal(wrongSiteMethod.headers.get('allow'), 'GET, POST');
        const wrongBotMethod = await rawRequest(base, '/api/admin/bots/night-watch', { headers: auth });
        assert.equal(wrongBotMethod.status, 405);
        assert.equal(wrongBotMethod.headers.get('allow'), 'DELETE');

        // Invalid payloads are rejected with 400 and never leak the submitted token.
        const invalidCases = [
            ['empty body', {}],
            ['missing name', { token: NIGHT_TOKEN }],
            ['blank name', { name: '   ', token: NIGHT_TOKEN }],
            ['name too long', { name: 'N'.repeat(65), token: NIGHT_TOKEN }],
            ['name control char', { name: 'Night\u0007Watch', token: NIGHT_TOKEN }],
            ['missing token', { name: 'Night Watch' }],
            ['blank token', { name: 'Night Watch', token: '   ' }],
            ['token with spaces', { name: 'Night Watch', token: 'night watch token value' }],
            ['token control char', { name: 'Night Watch', token: 'night\u0007watch-token' }],
            ['token too long', { name: 'Night Watch', token: 'x'.repeat(513) }],
            ['non-numeric guildId', { name: 'Night Watch', token: NIGHT_TOKEN, guildId: 'not-a-guild' }],
            ['guildId too long', { name: 'Night Watch', token: NIGHT_TOKEN, guildId: '1'.repeat(26) }],
            ['invalid autoJoin', { name: 'Night Watch', token: NIGHT_TOKEN, autoJoin: 'maybe' }],
            ['invalid autoMute', { name: 'Night Watch', token: NIGHT_TOKEN, autoMute: 'sometimes' }],
            ['invalid sensitivity', { name: 'Night Watch', token: NIGHT_TOKEN, sensitivity: 'extreme' }]
        ];
        for (const [label, body] of invalidCases) {
            const res = await rawRequest(base, '/api/admin/bots', jsonOptions('POST', body, auth));
            assert.equal(res.status, 400, label);
            assert.equal(res.json.ok, false, label);
            assert.equal(res.json.code, 'VALIDATION_ERROR', label);
            if (typeof body.token === 'string' && body.token.trim().length > 8) {
                assert.equal(res.text.includes(body.token.trim()), false, `${label} leaked the token`);
            }
            if (typeof body.token === 'string' && body.token.includes('night\u0007watch-token')) {
                assert.equal(res.text.includes('night\u0007watch-token'), false, `${label} leaked the control-char token`);
            }
        }

        const malformed = await rawRequest(base, '/api/admin/bots', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...auth },
            body: '{"name": "Broken", "token": '
        });
        assert.equal(malformed.status, 400);
        assert.equal(malformed.json.code, 'INVALID_JSON');

        assert.equal(app.engine.bots.size, 2);
        assert.equal(app.dynamicBots.size(), 0);

        // A token already used by a .env bot is rejected and rolled back from the store.
        const envTokenClash = await rawRequest(base, '/api/admin/bots', jsonOptions('POST', {
            name: 'Alpha Clone',
            token: TOKENS.alpha
        }, auth));
        assert.equal(envTokenClash.status, 409);
        assert.equal(envTokenClash.json.code, 'DUPLICATE_TOKEN');
        assert.match(envTokenClash.json.error, /already used by bot "alpha"/);
        assert.equal(envTokenClash.text.includes(TOKENS.alpha), false);
        assert.equal(app.engine.bots.size, 2);
        assert.equal(app.dynamicBots.size(), 0);
        assert.equal(app.dynamicBots.has('alpha-clone'), false);

        // Nothing invalid was left persisted on disk.
        const store = new (require('../src/dataStore').DynamicBotStore)({ file: path.join(ctx.dataDir, 'bots.json') });
        assert.equal(store.size(), 0);

        // Admin GET still returns an empty masked list.
        const list = await rawRequest(base, '/api/admin/bots', { headers: auth });
        assert.equal(list.status, 200);
        assert.deepEqual(list.json.bots, []);
    } finally {
        await stopQuietly(ctx);
    }

    // When ADMIN_PASSWORD is unset the admin API reports 503 ADMIN_DISABLED before auth.
    const disabled = await startApp(t, { adminPassword: '' });
    try {
        for (const [method, route, body] of [
            ['GET', '/api/admin/bots', null],
            ['POST', '/api/admin/bots', { name: 'Night Watch', token: NIGHT_TOKEN }],
            ['DELETE', '/api/admin/bots/night-watch', null]
        ]) {
            const options = method === 'GET' ? {} : jsonOptions(method, body || {});
            const res = await rawRequest(disabled.base, route, options);
            assert.equal(res.status, 503, `${method} ${route} with admin disabled`);
            assert.equal(res.json.code, 'ADMIN_DISABLED');
        }
    } finally {
        await stopQuietly(disabled);
    }
});

// ---------------------------------------------------------------------------
// Live add / remove + token masking + persistence across restarts
// ---------------------------------------------------------------------------

test('admin can add and start a bot live, tokens stay masked, and removal cleans up and persists', async (t) => {
    const dataDir = tempDir(t);
    let ctx = await startApp(t, { dataDir });
    let adminCookie;
    let licenseCookie;
    const botsFile = path.join(dataDir, 'bots.json');

    try {
        adminCookie = await adminLogin(ctx.base);
        licenseCookie = await getLicenseCookie(ctx.base, adminCookie);
        const auth = { Cookie: adminCookie };
        const licenseAuth = { Cookie: licenseCookie };

        // --- Live add ---------------------------------------------------------
        const added = await rawRequest(ctx.base, '/api/admin/bots', jsonOptions('POST', {
            name: 'Night Watch',
            token: `Bot ${NIGHT_TOKEN}`,
            guildId: GUILD_A,
            autoJoin: true,
            autoMute: true,
            sensitivity: 'high'
        }, auth));
        assert.equal(added.status, 201);
        assert.equal(added.json.ok, true);
        assert.equal(added.json.action, 'bot-add');
        assert.equal(added.json.bot.id, 'night-watch');
        assert.equal(added.json.bot.name, 'Night Watch');
        assert.equal(added.json.bot.origin, 'dynamic');
        assert.equal(added.json.bot.tokenMasked, maskOf(NIGHT_TOKEN));
        assert.equal(added.json.bot.state, 'running');
        assert.equal(added.json.bot.connected, true);
        assert.equal(added.json.dynamicBot.id, 'night-watch');
        assert.equal(added.json.dynamicBot.guildId, GUILD_A);
        assert.equal(added.json.dynamicBot.autoJoin, true);
        assert.equal(added.json.dynamicBot.autoMute, true);
        assert.equal(added.json.dynamicBot.sensitivity, 'high');
        assert.equal(added.json.dynamicBot.tokenMasked, maskOf(NIGHT_TOKEN));
        assert.equal('token' in added.json.dynamicBot, false);
        assert.equal(added.text.includes(NIGHT_TOKEN), false);
        assert.equal(added.text.includes('"token":'), false);
        assert.equal(added.text.includes(TOKENS.alpha), false);
        assert.equal(added.json.summary.total, 3);

        // The new bot was really registered with the official token and started.
        assert.equal(ctx.app.engine.hasBot('night-watch'), true);
        const nightClient = ctx.factory.latest('night-watch');
        assert.ok(nightClient);
        assert.deepEqual(nightClient.loginCalls, [NIGHT_TOKEN]);
        assert.equal(nightClient.destroyed, false);
        assert.equal(ctx.app.engine.getBot('night-watch').snapshot().origin, 'dynamic');

        // Dynamic bot defaults are persisted and Auto-Join immediately puts it in the active VC.
        await waitFor(() => {
            const voice = ctx.app.engine.getBot('night-watch').snapshot().voice;
            return voice.status === 'connected' && voice.channelId === CH_LOUNGE;
        }, { message: 'dynamically added bot auto-joined an active VC' });
        const dynamicJoin = ctx.fakeVoice.joinCalls.find(call => call.group === 'night-watch');
        assert.ok(dynamicJoin);
        assert.equal(dynamicJoin.guildId, GUILD_A);
        assert.equal(dynamicJoin.channelId, CH_LOUNGE);
        assert.deepEqual(ctx.app.engine.getVoiceChannelOccupants(GUILD_A, CH_LOUNGE), ['night-watch']);

        const controls = ctx.app.botSettings.getVoiceControls('night-watch');
        assert.equal(controls.autoJoin.enabled, true);
        assert.equal(controls.autoJoin.guildId, GUILD_A);
        assert.equal(controls.autoMute.enabled, true);
        assert.equal(controls.autoMute.sensitivity, 'high');

        // Raw token is persisted server-side for restarts, never in bot-settings.
        assert.equal(fs.existsSync(botsFile), true);
        const disk = fs.readFileSync(botsFile, 'utf8');
        assert.equal(disk.includes(NIGHT_TOKEN), true);
        assert.equal(disk.includes(TOKENS.alpha), false);
        assert.equal(fs.readFileSync(path.join(dataDir, 'bot-settings.json'), 'utf8').includes(NIGHT_TOKEN), false);
        const persisted = JSON.parse(disk);
        assert.equal(persisted.bots.length, 1);
        assert.equal(persisted.bots[0].token, NIGHT_TOKEN);

        // --- Masking across every public / admin response ---------------------
        const botsList = await rawRequest(ctx.base, '/api/bots', { headers: licenseAuth });
        assert.equal(botsList.status, 200);
        assert.equal(botsList.json.bots.length, 3);
        const nightSnapshot = botsList.json.bots.find(bot => bot.id === 'night-watch');
        assert.equal(nightSnapshot.origin, 'dynamic');
        assert.equal(nightSnapshot.tokenMasked, maskOf(NIGHT_TOKEN));
        assert.equal('token' in nightSnapshot, false);
        assert.equal(botsList.text.includes(NIGHT_TOKEN), false);
        assert.equal(botsList.text.includes(TOKENS.alpha), false);
        assert.equal(botsList.text.includes(TOKENS.beta), false);
        assert.equal(botsList.text.includes('"token":'), false);

        const adminList = await rawRequest(ctx.base, '/api/admin/bots', { headers: auth });
        assert.equal(adminList.status, 200);
        assert.equal(adminList.json.bots.length, 1);
        assert.equal(adminList.json.bots[0].id, 'night-watch');
        assert.equal(adminList.json.bots[0].tokenMasked, maskOf(NIGHT_TOKEN));
        assert.equal(adminList.text.includes(NIGHT_TOKEN), false);
        assert.equal(adminList.text.includes('"token":'), false);

        const logs = await rawRequest(ctx.base, '/api/logs', { headers: licenseAuth });
        assert.equal(logs.status, 200);
        assert.match(logs.text, /Dynamic bot added and started/);
        assert.equal(logs.text.includes(NIGHT_TOKEN), false);
        assert.equal(logs.text.includes(TOKENS.alpha), false);

        const audit = await rawRequest(ctx.base, '/api/admin/audit', { headers: auth });
        assert.equal(audit.status, 200);
        assert.ok(audit.json.entries.some(entry => entry.action === 'bot.add' && entry.keyId === 'night-watch'));
        assert.equal(audit.text.includes(NIGHT_TOKEN), false);
        assert.equal(fs.readFileSync(path.join(dataDir, 'audit-log.json'), 'utf8').includes(NIGHT_TOKEN), false);

        // --- Duplicate id / duplicate token rejected without side effects -----
        const dupName = await rawRequest(ctx.base, '/api/admin/bots', jsonOptions('POST', {
            name: 'Night Watch',
            token: SECOND_TOKEN
        }, auth));
        assert.equal(dupName.status, 409);
        assert.equal(dupName.json.code, 'DUPLICATE_BOT');
        assert.equal(dupName.text.includes(NIGHT_TOKEN), false);
        assert.equal(dupName.text.includes(SECOND_TOKEN), false);

        const dupToken = await rawRequest(ctx.base, '/api/admin/bots', jsonOptions('POST', {
            name: 'Second Bot',
            token: NIGHT_TOKEN
        }, auth));
        assert.equal(dupToken.status, 409);
        assert.equal(dupToken.json.code, 'DUPLICATE_TOKEN');
        assert.equal(dupToken.text.includes(NIGHT_TOKEN), false);
        assert.equal(ctx.app.engine.hasBot('second-bot'), false);
        assert.equal(ctx.factory.forBot('second-bot').length, 0);
        assert.equal(ctx.app.dynamicBots.size(), 1);
        assert.equal(ctx.app.engine.bots.size, 3);

        // Save a Phase 2 VC backup for the dynamic bot so removal cleanup can be verified.
        ctx.app.botSettings.setBotVoice('night-watch', { guildId: GUILD_A, channelId: CH_STAGE });

        // --- Restart 1: persisted dynamic bot reloads, starts and stays masked --
        await stopQuietly(ctx);
        ctx = await startApp(t, { dataDir });
        const revived = ctx;

        const revivedAdmin = await rawRequest(revived.base, '/api/admin/session', { headers: auth });
        assert.equal(revivedAdmin.json.authenticated, true);
        const revivedLicense = await rawRequest(revived.base, '/api/auth/me', { headers: licenseAuth });
        assert.equal(revivedLicense.json.authenticated, true);

        assert.equal(revived.app.dynamicBots.size(), 1);
        assert.equal(revived.app.engine.hasBot('night-watch'), true);
        const revivedNightClient = revived.factory.latest('night-watch');
        assert.ok(revivedNightClient);
        assert.deepEqual(revivedNightClient.loginCalls, [NIGHT_TOKEN]);
        assert.equal(revived.app.botSettings.getBotVoice('night-watch').channelId, CH_STAGE);
        assert.equal(revived.app.botSettings.getVoiceControls('night-watch').autoJoin.enabled, true);
        await waitFor(() => {
            const voice = revived.app.engine.getBot('night-watch').snapshot().voice;
            return voice.status === 'connected' && voice.channelId === CH_LOUNGE;
        }, { message: 'reloaded dynamic bot auto-joined after restart' });

        const revivedList = await rawRequest(revived.base, '/api/bots', { headers: licenseAuth });
        assert.equal(revivedList.status, 200);
        assert.equal(revivedList.json.bots.length, 3);
        assert.equal(revivedList.text.includes(NIGHT_TOKEN), false);

        // --- Live removal ------------------------------------------------------
        const removed = await rawRequest(revived.base, '/api/admin/bots/night-watch', {
            method: 'DELETE',
            headers: auth
        });
        assert.equal(removed.status, 200);
        assert.equal(removed.json.ok, true);
        assert.equal(removed.json.action, 'bot-remove');
        assert.equal(removed.json.removed.id, 'night-watch');
        assert.equal(removed.json.removed.tokenMasked, maskOf(NIGHT_TOKEN));
        assert.equal('token' in removed.json.removed, false);
        assert.equal(removed.text.includes(NIGHT_TOKEN), false);
        assert.equal(removed.text.includes('"token":'), false);
        assert.equal(removed.json.bots.length, 2);
        assert.equal(removed.json.bots.every(bot => bot.id !== 'night-watch'), true);
        assert.deepEqual(removed.json.dynamicBots, []);

        // Engine + client + voice connection were all cleaned up immediately.
        assert.equal(revived.app.engine.hasBot('night-watch'), false);
        assert.equal(revived.app.engine.bots.size, 2);
        assert.equal(revived.app.dynamicBots.size(), 0);
        assert.equal(revivedNightClient.destroyed, true);
        assert.ok(revivedNightClient.destroyCalls >= 1);
        const nightConnections = revived.fakeVoice.connections.filter(conn => conn.group === 'night-watch');
        assert.ok(nightConnections.length >= 1);
        assert.equal(nightConnections.every(conn => conn.destroyed === true), true);
        assert.deepEqual(revived.app.engine.getVoiceChannelOccupants(GUILD_A, CH_LOUNGE), []);

        // Saved voice backup + Phase 3 controls were both removed.
        assert.equal(revived.app.botSettings.getBotVoice('night-watch'), null);
        assert.equal(revived.app.botSettings.hasVoiceControls('night-watch'), false);
        assert.equal(revived.app.botSettings.getVoiceControls('night-watch').autoJoin.enabled, false);

        // Persisted config and audit trail no longer contain the dynamic bot.
        const afterDisk = JSON.parse(fs.readFileSync(botsFile, 'utf8'));
        assert.deepEqual(afterDisk.bots, []);
        assert.equal(fs.readFileSync(botsFile, 'utf8').includes(NIGHT_TOKEN), false);
        assert.equal(fs.readFileSync(path.join(dataDir, 'bot-settings.json'), 'utf8').includes('night-watch'), false);
        assert.equal(fs.readFileSync(path.join(dataDir, 'audit-log.json'), 'utf8').includes(NIGHT_TOKEN), false);
        const auditAfter = await rawRequest(revived.base, '/api/admin/audit', { headers: auth });
        assert.ok(auditAfter.json.entries.some(entry => entry.action === 'bot.remove' && entry.keyId === 'night-watch'));

        const botsAfter = await rawRequest(revived.base, '/api/bots', { headers: licenseAuth });
        assert.equal(botsAfter.status, 200);
        assert.equal(botsAfter.json.bots.length, 2);
        assert.equal(botsAfter.json.bots.some(bot => bot.id === 'night-watch'), false);
        assert.equal(botsAfter.text.includes(NIGHT_TOKEN), false);

        // Removing again is 404; .env bots cannot be removed from the dashboard.
        const again = await rawRequest(revived.base, '/api/admin/bots/night-watch', { method: 'DELETE', headers: auth });
        assert.equal(again.status, 404);
        assert.equal(again.json.code, 'BOT_NOT_FOUND');

        const envRemove = await rawRequest(revived.base, '/api/admin/bots/alpha', { method: 'DELETE', headers: auth });
        assert.equal(envRemove.status, 409);
        assert.equal(envRemove.json.code, 'BOT_CONFIGURED_IN_ENV');
        assert.equal(revived.app.engine.hasBot('alpha'), true);
        assert.equal(revived.app.engine.bots.size, 2);

        // --- Restart 2: removed dynamic bot stays gone -------------------------
        await stopQuietly(ctx);
        ctx = await startApp(t, { dataDir });
        assert.equal(ctx.app.dynamicBots.size(), 0);
        assert.equal(ctx.app.engine.hasBot('night-watch'), false);
        assert.equal(ctx.app.engine.bots.size, 2);
        assert.deepEqual(ctx.app.engine.listBots().map(bot => bot.id).sort(), ['alpha', 'beta']);
        assert.equal(ctx.app.botSettings.getBotVoice('night-watch'), null);
        assert.equal(ctx.app.botSettings.hasVoiceControls('night-watch'), false);
        assert.equal(ctx.factory.forBot('night-watch').length, 0);
    } finally {
        await stopQuietly(ctx);
    }
});

// ---------------------------------------------------------------------------
// Live removal rebalances Auto-Join for idle bots
// ---------------------------------------------------------------------------

test('removing a dynamic bot stops it, frees its VC and rebalances idle Auto-Join bots', async (t) => {
    // Only LOUNGE is active so the idle static bot has a free channel after removal.
    const guilds = makeGuilds({ stage: [] });
    const ctx = await startApp(t, { guilds });
    try {
        const { base, app } = ctx;
        const adminCookie = await adminLogin(base);
        const auth = { Cookie: adminCookie };

        const added = await rawRequest(base, '/api/admin/bots', jsonOptions('POST', {
            name: 'Night Watch',
            token: NIGHT_TOKEN,
            guildId: GUILD_A,
            autoJoin: true
        }, auth));
        assert.equal(added.status, 201);
        await waitFor(() => {
            const voice = app.engine.getBot('night-watch').snapshot().voice;
            return voice.status === 'connected' && voice.channelId === CH_LOUNGE;
        }, { message: 'dynamic bot claimed LOUNGE' });

        // alpha has Auto-Join enabled but stays idle while the dynamic bot holds LOUNGE.
        await app.engine.getBot('alpha').updateVoiceControls({
            autoJoin: true,
            autoJoinGuildId: GUILD_A
        });
        await sleep(30);
        assert.equal(app.engine.getBot('alpha').snapshot().voice.status, 'idle');
        assert.equal(ctx.fakeVoice.joinCalls.filter(call => call.group === 'alpha').length, 0);

        // Removing the dynamic bot disconnects it and immediately rebalances alpha into LOUNGE.
        const removed = await rawRequest(base, '/api/admin/bots/night-watch', {
            method: 'DELETE',
            headers: auth
        });
        assert.equal(removed.status, 200);
        await waitFor(() => {
            const voice = app.engine.getBot('alpha').snapshot().voice;
            return voice.status === 'connected' && voice.channelId === CH_LOUNGE;
        }, { message: 'idle alpha auto-joined the freed VC after live removal' });

        const alphaJoin = ctx.fakeVoice.joinCalls.find(call => call.group === 'alpha');
        assert.ok(alphaJoin);
        assert.equal(alphaJoin.guildId, GUILD_A);
        assert.equal(alphaJoin.channelId, CH_LOUNGE);
        assert.deepEqual(app.engine.getVoiceChannelOccupants(GUILD_A, CH_LOUNGE), ['alpha']);
        assert.equal(ctx.fakeVoice.connections.filter(conn => conn.group === 'night-watch')
            .every(conn => conn.destroyed === true), true);
        assert.equal(app.botSettings.hasVoiceControls('night-watch'), false);
    } finally {
        await stopQuietly(ctx);
    }
});
