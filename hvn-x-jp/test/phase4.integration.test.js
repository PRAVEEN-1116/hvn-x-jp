'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createApp } = require('../src/app');
const { loadConfig } = require('../src/config');
const { createLogger } = require('../src/logger');
const { MultiBotEngine } = require('../src/engine');
const {
    createFakeFactory,
    createFakeVoiceLibrary,
    simulateVoiceState,
    waitFor,
    sleep
} = require('./helpers/fakes');

const TOKENS = {
    alpha: 'alpha-token-0123456789abcdef',
    beta: 'beta-token-0123456789abcdef',
    gamma: 'gamma-token-0123456789abcdef'
};

const ADMIN_PASSWORD = 'phase4-admin-password-123';

const GUILD_A = '100000000000000001';
const GUILD_B = '100000000000000002';
const CH_LOUNGE = '200000000000000001';
const CH_STAGE = '200000000000000002';
const CH_B = '300000000000000001';
const CH_EXTRA = '200000000000000003';

function tempDir(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hvn-phase4-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

function makeGuilds({
    lounge = [{ id: '111', username: 'alice' }, { id: '112', username: 'bob' }],
    stage = [{ id: '121', username: 'carol' }],
    extra = null,
    loungeConnect = true,
    stageConnect = true
} = {}) {
    const channels = [
        { id: CH_LOUNGE, name: 'General Lounge', type: 2, members: lounge, ...(loungeConnect ? {} : { connect: false }) },
        { id: CH_STAGE, name: 'Town Hall', type: 13, members: stage, ...(stageConnect ? {} : { connect: false }) }
    ];
    if (extra !== null) {
        channels.push({ id: CH_EXTRA, name: 'Annex', type: 2, members: extra });
    }
    return {
        [GUILD_A]: {
            name: 'Heaven HQ',
            memberCount: 4321,
            channels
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

function cookieValue(cookie, name) {
    assert.ok(cookie.startsWith(`${name}=`), `expected ${name} cookie, got ${cookie.split('=')[0]}`);
    return decodeURIComponent(cookie.slice(name.length + 1));
}

// ---------------------------------------------------------------------------
// Persistent license / admin sessions across a full app restart
// ---------------------------------------------------------------------------

async function startApp(t, { dataDir = tempDir(t), guilds = makeGuilds() } = {}) {
    const env = {
        PORT: '0',
        HOST: '127.0.0.1',
        BOTS: 'alpha,beta',
        BOT_ALPHA_TOKEN: TOKENS.alpha,
        BOT_BETA_TOKEN: TOKENS.beta,
        BOT_ALPHA_NAME: 'Alpha',
        BOT_BETA_NAME: 'Beta',
        ADMIN_PASSWORD,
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

    const factory = createFakeFactory({ alpha: { guilds }, beta: { guilds } });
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

test('license and admin sessions survive a full app restart and are revoked with the key', async (t) => {
    const dataDir = tempDir(t);
    let licenseCookie;
    let adminCookie;
    let licenseId;

    // --- first boot: admin login, generate a key, license login ---------------
    const first = await startApp(t, { dataDir });
    try {
        const adminLogin = await rawRequest(first.base, '/api/admin/login', jsonOptions('POST', { password: ADMIN_PASSWORD }));
        assert.equal(adminLogin.status, 200);
        const adminSetCookie = adminLogin.headers.get('set-cookie');
        assert.match(adminSetCookie, /HttpOnly/);
        assert.match(adminSetCookie, /SameSite=Lax/);
        assert.match(adminSetCookie, /Max-Age=2592000/);
        adminCookie = cookiePair(adminSetCookie);

        const created = await rawRequest(first.base, '/api/admin/licenses', jsonOptions('POST', { label: 'Persisted' }, { Cookie: adminCookie }));
        assert.equal(created.status, 201);
        licenseId = created.json.license.id;
        const key = created.json.license.key;

        const licenseLogin = await rawRequest(first.base, '/api/auth/license', jsonOptions('POST', { key }));
        assert.equal(licenseLogin.status, 200);
        const licenseSetCookie = licenseLogin.headers.get('set-cookie');
        assert.match(licenseSetCookie, /HttpOnly/);
        assert.match(licenseSetCookie, /SameSite=Lax/);
        assert.match(licenseSetCookie, /Max-Age=2592000/);
        licenseCookie = cookiePair(licenseSetCookie);

        // Both opens work before the restart.
        const me = await rawRequest(first.base, '/api/auth/me', { headers: { Cookie: licenseCookie } });
        assert.equal(me.status, 200);
        assert.equal(me.json.authenticated, true);
        assert.equal(me.json.license.id, licenseId);

        // Session files store hashes only - never raw cookie tokens or the key.
        const licenseSessionText = fs.readFileSync(path.join(dataDir, 'sessions.json'), 'utf8');
        const adminSessionText = fs.readFileSync(path.join(dataDir, 'sessions-admin.json'), 'utf8');
        for (const token of [cookieValue(licenseCookie, 'hs_license'), cookieValue(adminCookie, 'hs_admin'), key]) {
            assert.equal(licenseSessionText.includes(token), false, 'license session file leaked a secret');
            assert.equal(adminSessionText.includes(token), false, 'admin session file leaked a secret');
        }
        assert.equal(licenseSessionText.includes('tokenHash'), true);
        assert.equal(adminSessionText.includes('tokenHash'), true);
    } finally {
        await first.app.stop();
    }

    // --- second boot: both cookies are still valid -----------------------------
    const second = await startApp(t, { dataDir });
    try {
        const me = await rawRequest(second.base, '/api/auth/me', { headers: { Cookie: licenseCookie } });
        assert.equal(me.status, 200);
        assert.equal(me.json.authenticated, true);
        assert.equal(me.json.license.id, licenseId);

        const session = await rawRequest(second.base, '/api/auth/session', { headers: { Cookie: licenseCookie } });
        assert.equal(session.json.authenticated, true);

        const adminSession = await rawRequest(second.base, '/api/admin/session', { headers: { Cookie: adminCookie } });
        assert.equal(adminSession.json.authenticated, true);

        // Protected control + admin APIs accept the persisted sessions.
        const bots = await rawRequest(second.base, '/api/bots', { headers: { Cookie: licenseCookie } });
        assert.equal(bots.status, 200);
        assert.equal(bots.json.bots.length, 2);
        const licenses = await rawRequest(second.base, '/api/admin/licenses', { headers: { Cookie: adminCookie } });
        assert.equal(licenses.status, 200);
        assert.equal(licenses.json.licenses.length, 1);

        // Revoking the key kills its persisted session immediately.
        const revoked = await rawRequest(second.base, `/api/admin/licenses/${licenseId}/revoke`, jsonOptions('POST', {}, { Cookie: adminCookie }));
        assert.equal(revoked.status, 200);
        const afterRevoke = await rawRequest(second.base, '/api/auth/me', { headers: { Cookie: licenseCookie } });
        assert.equal(afterRevoke.json.authenticated, false);
        assert.equal((await rawRequest(second.base, '/api/bots', { headers: { Cookie: licenseCookie } })).status, 401);
    } finally {
        await second.app.stop();
    }

    // --- third boot: revoked session stays dead, admin session stays alive ----
    const third = await startApp(t, { dataDir });
    try {
        assert.equal((await rawRequest(third.base, '/api/auth/me', { headers: { Cookie: licenseCookie } })).json.authenticated, false);
        assert.equal((await rawRequest(third.base, '/api/admin/session', { headers: { Cookie: adminCookie } })).json.authenticated, true);

        // A second key's session is killed by DELETE as well.
        const created = await rawRequest(third.base, '/api/admin/licenses', jsonOptions('POST', { label: 'Temp' }, { Cookie: adminCookie }));
        assert.equal(created.status, 201);
        const login = await rawRequest(third.base, '/api/auth/license', jsonOptions('POST', { key: created.json.license.key }));
        const tempCookie = cookiePair(login.headers.get('set-cookie'));
        assert.equal((await rawRequest(third.base, '/api/auth/me', { headers: { Cookie: tempCookie } })).json.authenticated, true);

        const removed = await rawRequest(third.base, `/api/admin/licenses/${created.json.license.id}`, {
            method: 'DELETE',
            headers: { Cookie: adminCookie }
        });
        assert.equal(removed.status, 200);
        assert.equal((await rawRequest(third.base, '/api/auth/me', { headers: { Cookie: tempCookie } })).json.authenticated, false);

        // Logging out the admin clears the persisted admin session.
        const logout = await rawRequest(third.base, '/api/admin/logout', jsonOptions('POST', {}, { Cookie: adminCookie }));
        assert.equal(logout.status, 200);
        assert.equal((await rawRequest(third.base, '/api/admin/session', { headers: { Cookie: adminCookie } })).json.authenticated, false);
    } finally {
        await third.app.stop();
    }

    // --- fourth boot: the admin cookie stays logged out ------------------------
    const fourth = await startApp(t, { dataDir });
    try {
        assert.equal((await rawRequest(fourth.base, '/api/auth/me', { headers: { Cookie: licenseCookie } })).json.authenticated, false);
        assert.equal((await rawRequest(fourth.base, '/api/admin/session', { headers: { Cookie: adminCookie } })).json.authenticated, false);
    } finally {
        await fourth.app.stop();
    }
});

// ---------------------------------------------------------------------------
// Auto-Join distribution: one managed bot per active voice channel
// ---------------------------------------------------------------------------

async function setupEngine(t, { bots = 'alpha,beta,gamma', guilds = makeGuilds(), envExtra = {}, fakeVoice = null } = {}) {
    const ids = bots.split(',');
    const env = {
        BOTS: bots,
        BOT_ALPHA_TOKEN: TOKENS.alpha,
        BOT_BETA_TOKEN: TOKENS.beta,
        BOT_GAMMA_TOKEN: TOKENS.gamma,
        BOT_ALPHA_NAME: 'Alpha',
        BOT_BETA_NAME: 'Beta',
        BOT_GAMMA_NAME: 'Gamma',
        DATA_DIR: tempDir(t),
        STARTUP_STAGGER_MS: '0',
        RESTART_LIMIT: '3',
        RESTART_BASE_MS: '5',
        RESTART_MAX_MS: '15',
        RESTART_WINDOW_MS: '60000',
        RESTART_STABLE_MS: '60000',
        RESTART_JITTER_RATIO: '0',
        LOGIN_TIMEOUT_MS: '250',
        RECONNECT_GRACE_MS: '50',
        ...envExtra
    };
    const config = loadConfig(env);
    const logger = createLogger({ silent: true, bufferSize: 1000, secrets: config.secrets });
    const behaviors = {};
    for (const id of ids) behaviors[id] = { guilds };
    const factory = createFakeFactory(behaviors);
    const voice = fakeVoice || createFakeVoiceLibrary();
    const engine = new MultiBotEngine({
        bots: config.bots,
        logger,
        createClient: factory,
        startupStaggerMs: 0,
        voiceLibrary: voice.library
    });

    t.after(async () => {
        try { engine.leaveAllVoice(); } catch (error) { /* ignore */ }
        try { await engine.stopAll(); } catch (error) { /* ignore */ }
    });

    await engine.startAll();
    return { engine, config, factory, fakeVoice: voice, logger };
}

function broadcastVoiceState(factory, ids, payload) {
    for (const id of ids) {
        const client = factory.latest(id);
        assert.ok(client, `expected a fake client for ${id}`);
        simulateVoiceState(client, payload);
    }
}

test('Auto-Join places one bot per active VC, keeps Auto-Mute on each, and skips occupied channels', async (t) => {
    const ids = ['alpha', 'beta', 'gamma'];
    const { engine, factory, fakeVoice } = await setupEngine(t);

    const enable = id => engine.getBot(id).updateVoiceControls({
        autoJoin: true,
        autoJoinGuildId: GUILD_A,
        autoMute: true
    });

    // LOUNGE has 2 humans (111, 112), STAGE has 1 human (121).
    await enable('alpha');
    await enable('beta');
    await enable('gamma');

    await waitFor(() => {
        const a = engine.getBot('alpha').snapshot().voice;
        const b = engine.getBot('beta').snapshot().voice;
        return a.status === 'connected' && b.status === 'connected';
    }, { message: 'alpha and beta auto-joined' });
    await sleep(40);

    // Exactly two joins: alpha -> most populated LOUNGE, beta -> next free STAGE.
    assert.equal(fakeVoice.joinCalls.length, 2);
    const callsByBot = Object.fromEntries(fakeVoice.joinCalls.map(call => [call.group, call]));
    assert.deepEqual(Object.keys(callsByBot).sort(), ['alpha', 'beta']);
    assert.equal(callsByBot.alpha.channelId, CH_LOUNGE);
    assert.equal(callsByBot.beta.channelId, CH_STAGE);
    assert.equal(callsByBot.alpha.guildId, GUILD_A);
    assert.equal(callsByBot.beta.guildId, GUILD_A);
    assert.equal(callsByBot.alpha.selfDeaf, false);
    assert.equal(callsByBot.alpha.selfMute, false);
    assert.equal(callsByBot.beta.selfDeaf, false);
    assert.equal(callsByBot.beta.selfMute, false);

    // Gamma stays idle because both active VCs are occupied by managed bots.
    assert.equal(engine.getBot('gamma').snapshot().voice.status, 'idle');
    assert.equal(fakeVoice.connections.length, 2);
    assert.deepEqual(engine.getVoiceChannelOccupants(GUILD_A, CH_LOUNGE), ['alpha']);
    assert.deepEqual(engine.getVoiceChannelOccupants(GUILD_A, CH_STAGE), ['beta']);

    // Auto-Mute is active on every occupied bot: each subscribed to the humans in its own VC.
    const alphaConnection = fakeVoice.connections.find(conn => conn.group === 'alpha');
    const betaConnection = fakeVoice.connections.find(conn => conn.group === 'beta');
    assert.equal(alphaConnection.receiver.streams.has('111'), true);
    assert.equal(alphaConnection.receiver.streams.has('112'), true);
    assert.equal(alphaConnection.receiver.streams.has('121'), false);
    assert.equal(betaConnection.receiver.streams.has('121'), true);
    assert.equal(betaConnection.receiver.streams.has('111'), false);

    // STAGE empties: beta leaves instead of piling into alpha's LOUNGE.
    broadcastVoiceState(factory, ids, { guildId: GUILD_A, channelId: null, userId: '121' });
    await waitFor(() => engine.getBot('beta').snapshot().voice.status === 'idle', { message: 'beta auto-leaves when its VC empties' });
    assert.equal(engine.getBot('alpha').snapshot().voice.channelId, CH_LOUNGE);
    assert.equal(fakeVoice.joinCalls.length, 2);

    // STAGE becomes active again (122 joins): exactly one idle bot (beta) takes the free VC; gamma still skips both.
    broadcastVoiceState(factory, ids, { guildId: GUILD_A, channelId: CH_STAGE, userId: '122' });
    await waitFor(() => {
        const voice = engine.getBot('beta').snapshot().voice;
        return voice.status === 'connected' && voice.channelId === CH_STAGE;
    }, { message: 'beta fills the newly active free VC' });
    assert.equal(fakeVoice.joinCalls.length, 3);
    assert.equal(fakeVoice.joinCalls[2].group, 'beta');
    assert.equal(fakeVoice.joinCalls[2].channelId, CH_STAGE);
    assert.equal(engine.getBot('gamma').snapshot().voice.status, 'idle');
    assert.equal(engine.getBot('alpha').snapshot().voice.channelId, CH_LOUNGE);

    // The active channel's audience leaves: beta leaves again, never joins occupied LOUNGE.
    broadcastVoiceState(factory, ids, { guildId: GUILD_A, channelId: null, userId: '122' });
    await waitFor(() => engine.getBot('beta').snapshot().voice.status === 'idle', { message: 'beta leaves empty STAGE' });
    assert.equal(fakeVoice.joinCalls.length, 3);

    // Last humans in LOUNGE leave: alpha disconnects too (no non-bot members in the guild).
    broadcastVoiceState(factory, ids, { guildId: GUILD_A, channelId: null, userId: '111' });
    broadcastVoiceState(factory, ids, { guildId: GUILD_A, channelId: null, userId: '112' });
    await waitFor(() => engine.getBot('alpha').snapshot().voice.status === 'idle', { message: 'alpha leaves when the guild is empty' });
    assert.equal(fakeVoice.joinCalls.length, 3);
    assert.equal(fakeVoice.connections.every(conn => conn.destroyed), true);
});

test('Sticky Occupied VC keeps bots in occupied channels when another VC becomes busier and re-claims after switching', async (t) => {
    const ids = ['alpha', 'beta', 'gamma'];
    const { engine, factory, fakeVoice } = await setupEngine(t);

    const enable = id => engine.getBot(id).updateVoiceControls({
        autoJoin: true,
        autoJoinGuildId: GUILD_A,
        autoMute: true
    });
    await enable('alpha');
    await enable('beta');
    await enable('gamma');

    // Initial distribution: alpha -> LOUNGE (111, 112), beta -> STAGE (121), gamma idle.
    await waitFor(() => {
        const alpha = engine.getBot('alpha').snapshot().voice;
        const beta = engine.getBot('beta').snapshot().voice;
        return alpha.status === 'connected' && alpha.channelId === CH_LOUNGE
            && beta.status === 'connected' && beta.channelId === CH_STAGE;
    }, { message: 'initial one-bot-per-VC distribution' });
    await sleep(20);
    assert.equal(fakeVoice.joinCalls.length, 2);
    assert.equal(engine.getBot('gamma').snapshot().voice.status, 'idle');

    // 112 moves LOUNGE -> STAGE, making STAGE busier (2 humans vs 1).
    // Sticky Occupied VC: neither connected bot abandons its occupied VC, gamma stays idle.
    broadcastVoiceState(factory, ids, { guildId: GUILD_A, channelId: CH_STAGE, userId: '112' });
    await sleep(40);
    assert.equal(engine.getBot('alpha').snapshot().voice.channelId, CH_LOUNGE);
    assert.equal(engine.getBot('beta').snapshot().voice.channelId, CH_STAGE);
    assert.equal(engine.getBot('gamma').snapshot().voice.status, 'idle');
    assert.equal(fakeVoice.joinCalls.length, 2);

    // 111 also leaves LOUNGE, so alpha's own VC becomes empty. STAGE is occupied
    // by sticky beta, so alpha leaves instead of stealing or stacking on STAGE.
    broadcastVoiceState(factory, ids, { guildId: GUILD_A, channelId: CH_STAGE, userId: '111' });
    await waitFor(() => engine.getBot('alpha').snapshot().voice.status === 'idle', {
        message: 'alpha leaves its emptied VC because every active VC is occupied'
    });
    assert.equal(engine.getBot('beta').snapshot().voice.status, 'connected');
    assert.equal(engine.getBot('beta').snapshot().voice.channelId, CH_STAGE);
    assert.equal(engine.getBot('gamma').snapshot().voice.status, 'idle');
    assert.equal(fakeVoice.joinCalls.length, 2);

    // 111 joins LOUNGE again: beta remains sticky in occupied STAGE and the first
    // idle bot (alpha) re-claims the newly active free LOUNGE; gamma stays idle.
    broadcastVoiceState(factory, ids, { guildId: GUILD_A, channelId: CH_LOUNGE, userId: '111' });
    await waitFor(() => {
        const alpha = engine.getBot('alpha').snapshot().voice;
        return alpha.status === 'connected' && alpha.channelId === CH_LOUNGE;
    }, { message: 'idle alpha claims newly active LOUNGE while sticky beta stays in STAGE' });
    await sleep(20);
    assert.equal(engine.getBot('beta').snapshot().voice.channelId, CH_STAGE);
    assert.equal(engine.getBot('gamma').snapshot().voice.status, 'idle');
    assert.equal(fakeVoice.joinCalls.length, 3);
    assert.equal(fakeVoice.joinCalls[2].group, 'alpha');
    assert.equal(fakeVoice.joinCalls[2].channelId, CH_LOUNGE);
    assert.deepEqual(engine.getVoiceChannelOccupants(GUILD_A, CH_LOUNGE), ['alpha']);
    assert.deepEqual(engine.getVoiceChannelOccupants(GUILD_A, CH_STAGE), ['beta']);
});

test('forced shared VC drains to one bot and the remaining idle bots distribute across active VCs', async (t) => {
    const ids = ['alpha', 'beta', 'gamma'];
    const { engine, factory, fakeVoice } = await setupEngine(t);

    const enable = id => engine.getBot(id).updateVoiceControls({
        autoJoin: true,
        autoJoinGuildId: GUILD_A,
        autoMute: true
    });
    await enable('alpha');
    await enable('beta');
    await enable('gamma');

    await waitFor(() => {
        const voices = ids.map(id => engine.getBot(id).snapshot().voice.status);
        return voices.includes('connected') && voices.filter(status => status === 'connected').length === 2;
    }, { message: 'initial distributed auto-join' });
    await sleep(30);
    assert.equal(fakeVoice.joinCalls.length, 2);

    // Leave the guild voice-free before forcing everyone into one channel.
    for (const userId of ['111', '112', '121']) {
        broadcastVoiceState(factory, ids, { guildId: GUILD_A, channelId: null, userId });
    }
    await waitFor(() => ids.every(id => engine.getBot(id).snapshot().voice.status === 'idle'), {
        message: 'all bots auto-left the empty guild'
    });

    // Join All bypasses 1-bot-per-VC: all three online bots share LOUNGE simultaneously.
    const forced = await engine.joinAllBots({ guildId: GUILD_A, channelId: CH_LOUNGE });
    assert.deepEqual(forced.joined.sort(), ['alpha', 'beta', 'gamma']);
    assert.deepEqual(forced.failed, []);
    for (const id of ids) {
        const voice = engine.getBot(id).snapshot().voice;
        assert.equal(voice.status, 'connected');
        assert.equal(voice.guildId, GUILD_A);
        assert.equal(voice.channelId, CH_LOUNGE);
    }
    assert.deepEqual(engine.getVoiceChannelOccupants(GUILD_A, CH_LOUNGE).sort(), ['alpha', 'beta', 'gamma']);

    // A human joins the shared VC: the lowest-id bot (alpha) keeps it, the others
    // leave instead of stacking multiple managed bots in one channel.
    broadcastVoiceState(factory, ids, { guildId: GUILD_A, channelId: CH_LOUNGE, userId: '111' });
    await waitFor(() => {
        const beta = engine.getBot('beta').snapshot().voice.status;
        const gamma = engine.getBot('gamma').snapshot().voice.status;
        return beta === 'idle' && gamma === 'idle';
    }, { message: 'lower-priority bots leave the shared VC' });
    assert.equal(engine.getBot('alpha').snapshot().voice.channelId, CH_LOUNGE);
    assert.deepEqual(engine.getVoiceChannelOccupants(GUILD_A, CH_LOUNGE), ['alpha']);

    // STAGE becomes active (112 joins): alpha is sticky in LOUNGE because human
    // 111 is still there, so idle beta claims STAGE and gamma stays idle.
    broadcastVoiceState(factory, ids, { guildId: GUILD_A, channelId: CH_STAGE, userId: '112' });
    await waitFor(() => {
        const beta = engine.getBot('beta').snapshot().voice;
        return beta.status === 'connected' && beta.channelId === CH_STAGE;
    }, { message: 'idle bot claims the newly active VC while sticky alpha stays' });
    await sleep(20);
    const alphaAfter = engine.getBot('alpha').snapshot().voice;
    assert.equal(alphaAfter.status, 'connected');
    assert.equal(alphaAfter.channelId, CH_LOUNGE);
    assert.equal(engine.getBot('gamma').snapshot().voice.status, 'idle');
    assert.deepEqual(engine.getVoiceChannelOccupants(GUILD_A, CH_LOUNGE), ['alpha']);
    assert.deepEqual(engine.getVoiceChannelOccupants(GUILD_A, CH_STAGE), ['beta']);

    // Leave All cleanly disconnects every bot and destroys each connection independently.
    const before = fakeVoice.connections.filter(conn => conn.destroyed === false).length;
    assert.ok(before >= 2);
    const bots = engine.leaveAllBots();
    assert.equal(bots.length, 3);
    for (const id of ids) {
        const voice = engine.getBot(id).snapshot().voice;
        assert.equal(voice.status, 'idle');
        assert.equal(voice.guildId, null);
        assert.equal(voice.channelId, null);
    }
    assert.equal(fakeVoice.connections.every(conn => conn.destroyed === true), true);
    assert.deepEqual(engine.getVoiceChannelOccupants(GUILD_A, CH_LOUNGE), []);
    assert.deepEqual(engine.getVoiceChannelOccupants(GUILD_A, CH_STAGE), []);
});

// ---------------------------------------------------------------------------
// HTTP: global load-server / join-all / leave-all
// ---------------------------------------------------------------------------

async function getControlCookie(base) {
    const adminLogin = await rawRequest(base, '/api/admin/login', jsonOptions('POST', { password: ADMIN_PASSWORD }));
    assert.equal(adminLogin.status, 200);
    const adminCookie = cookiePair(adminLogin.headers.get('set-cookie'));
    const created = await rawRequest(base, '/api/admin/licenses', jsonOptions('POST', { label: 'Global controls' }, { Cookie: adminCookie }));
    assert.equal(created.status, 201);
    const login = await rawRequest(base, '/api/auth/license', jsonOptions('POST', { key: created.json.license.key }));
    assert.equal(login.status, 200);
    return cookiePair(login.headers.get('set-cookie'));
}

test('global load-server / join-all / leave-all endpoints require auth and control every online bot', async (t) => {
    const ctx = await startApp(t);
    t.after(async () => {
        try { await ctx.app.stop(); } catch (error) { /* ignore */ }
    });
    const { base, fakeVoice } = ctx;

    // Unauthenticated calls are rejected on all three routes.
    assert.equal((await rawRequest(base, '/api/bots/load-server', jsonOptions('POST', { guildId: GUILD_A }))).status, 401);
    assert.equal((await rawRequest(base, '/api/bots/join-all', jsonOptions('POST', { guildId: GUILD_A, channelId: CH_LOUNGE }))).status, 401);
    assert.equal((await rawRequest(base, '/api/bots/leave-all', jsonOptions('POST', {}))).status, 401);

    const cookie = await getControlCookie(base);
    const auth = { Cookie: cookie };

    // Wrong methods are rejected and never fall through to /api/bots/:id.
    for (const route of ['/api/bots/load-server', '/api/bots/join-all', '/api/bots/leave-all']) {
        const wrong = await rawRequest(base, route, { headers: auth });
        assert.equal(wrong.status, 405, `GET ${route}`);
        assert.equal(wrong.headers.get('allow'), 'POST');
    }

    // load-server populates the global Target VC dropdown using any online bot.
    const loaded = await rawRequest(base, '/api/bots/load-server', jsonOptions('POST', { guildId: GUILD_A }, auth));
    assert.equal(loaded.status, 200);
    assert.equal(loaded.json.ok, true);
    assert.equal(loaded.json.action, 'load-server');
    assert.equal(loaded.json.botId, 'alpha');
    assert.equal(loaded.json.server.id, GUILD_A);
    assert.equal(loaded.json.server.name, 'Heaven HQ');
    assert.deepEqual(loaded.json.server.voiceChannels.map(channel => ({ id: channel.id, name: channel.name })), [
        { id: CH_LOUNGE, name: 'General Lounge' },
        { id: CH_STAGE, name: 'Town Hall' }
    ]);
    assert.deepEqual(loaded.json.bots.map(bot => bot.id), ['alpha', 'beta']);
    assert.equal(loaded.text.includes(TOKENS.alpha), false);
    assert.equal(loaded.text.includes(TOKENS.beta), false);

    // Invalid payloads fail validation cleanly.
    assert.equal((await rawRequest(base, '/api/bots/load-server', jsonOptions('POST', {}, auth))).status, 400);
    assert.equal((await rawRequest(base, '/api/bots/load-server', jsonOptions('POST', { guildId: 'not-an-id' }, auth))).status, 400);
    assert.equal((await rawRequest(base, '/api/bots/join-all', jsonOptions('POST', {}, auth))).status, 400);
    assert.equal((await rawRequest(base, '/api/bots/join-all', jsonOptions('POST', { channelId: 'nope' }, auth))).status, 400);

    // Join All forces every online bot into the SAME voice channel simultaneously
    // (bypassing the 1-bot-per-VC Auto-Join distribution).
    const joined = await rawRequest(base, '/api/bots/join-all', jsonOptions('POST', {
        guildId: GUILD_A,
        channelId: CH_LOUNGE
    }, auth));
    assert.equal(joined.status, 200);
    assert.equal(joined.json.ok, true);
    assert.equal(joined.json.action, 'join-all');
    assert.deepEqual(joined.json.joined.sort(), ['alpha', 'beta']);
    assert.deepEqual(joined.json.failed, []);
    assert.equal(fakeVoice.joinCalls.length, 2);
    assert.deepEqual(fakeVoice.joinCalls.map(call => [call.group, call.guildId, call.channelId]), [
        ['alpha', GUILD_A, CH_LOUNGE],
        ['beta', GUILD_A, CH_LOUNGE]
    ]);
    assert.equal(fakeVoice.connections.length, 2);
    assert.notEqual(fakeVoice.connections[0], fakeVoice.connections[1]);
    assert.equal(fakeVoice.library.getVoiceConnection(GUILD_A, 'alpha'), fakeVoice.connections[0]);
    assert.equal(fakeVoice.library.getVoiceConnection(GUILD_A, 'beta'), fakeVoice.connections[1]);
    for (const bot of joined.json.bots) {
        assert.equal(bot.voice.status, 'connected');
        assert.equal(bot.voice.guildId, GUILD_A);
        assert.equal(bot.voice.channelId, CH_LOUNGE);
        assert.equal(bot.voice.channelName, 'General Lounge');
    }
    assert.deepEqual(ctx.app.engine.getVoiceChannelOccupants(GUILD_A, CH_LOUNGE).sort(), ['alpha', 'beta']);

    // Manual Channel ID fallback: channelId alone resolves the guild from bot caches.
    const joinedManual = await rawRequest(base, '/api/bots/join-all', jsonOptions('POST', { channelId: CH_STAGE }, auth));
    assert.equal(joinedManual.status, 200);
    assert.deepEqual(joinedManual.json.joined.sort(), ['alpha', 'beta']);
    assert.equal(joinedManual.json.failed.length, 0);
    for (const bot of joinedManual.json.bots) {
        assert.equal(bot.voice.status, 'connected');
        assert.equal(bot.voice.guildId, GUILD_A);
        assert.equal(bot.voice.channelId, CH_STAGE);
    }
    assert.equal(fakeVoice.joinCalls.length, 4);
    assert.equal(fakeVoice.connections[0].destroyed, true, 'switching VCs destroys the previous alpha connection');
    assert.equal(fakeVoice.connections[1].destroyed, true, 'switching VCs destroys the previous beta connection');
    assert.equal(fakeVoice.connections[2].destroyed, false);
    assert.equal(fakeVoice.connections[3].destroyed, false);

    // Leave All disconnects every bot and clears each bot's independent connection.
    const left = await rawRequest(base, '/api/bots/leave-all', jsonOptions('POST', {}, auth));
    assert.equal(left.status, 200);
    assert.equal(left.json.ok, true);
    assert.equal(left.json.action, 'leave-all');
    assert.equal(left.json.bots.length, 2);
    for (const bot of left.json.bots) {
        assert.equal(bot.voice.status, 'idle');
        assert.equal(bot.voice.guildId, null);
        assert.equal(bot.voice.channelId, null);
    }
    assert.equal(fakeVoice.connections.every(conn => conn.destroyed), true);
    assert.equal(fakeVoice.library.getVoiceConnection(GUILD_A, 'alpha'), null);
    assert.equal(fakeVoice.library.getVoiceConnection(GUILD_A, 'beta'), null);
    assert.deepEqual(ctx.app.engine.getVoiceChannelOccupants(GUILD_A, CH_STAGE), []);

    // Leave All is idempotent when no bot is connected.
    const leftAgain = await rawRequest(base, '/api/bots/leave-all', jsonOptions('POST', {}, auth));
    assert.equal(leftAgain.status, 200);
    assert.ok(leftAgain.json.bots.every(bot => bot.voice.status === 'idle'));

    // Unresolvable channel: Join All reports per-bot failures without crashing.
    const badChannel = await rawRequest(base, '/api/bots/join-all', jsonOptions('POST', {
        guildId: GUILD_A,
        channelId: '299999999999999999'
    }, auth));
    assert.equal(badChannel.status, 200);
    assert.deepEqual(badChannel.json.joined, []);
    assert.equal(badChannel.json.failed.length, 2);
    assert.ok(badChannel.json.failed.every(entry => entry.code === 'CHANNEL_NOT_FOUND' || entry.code === 'GUILD_NOT_FOUND' || entry.code === 'VOICE_ERROR'));
});

test('user joining a free VC immediately dispatches an idle bot while the sticky bot stays in its occupied VC', async (t) => {
    const ids = ['alpha', 'beta', 'gamma'];
    const guilds = makeGuilds({ lounge: [{ id: '111', username: 'alice' }], stage: [] });
    const { engine, factory, fakeVoice, logger } = await setupEngine(t, { guilds });

    const enable = id => engine.getBot(id).updateVoiceControls({
        autoJoin: true,
        autoJoinGuildId: GUILD_A,
        autoMute: true
    });
    await enable('alpha');
    await enable('beta');

    // Only LOUNGE is active: alpha takes it, beta stays idle.
    await waitFor(() => {
        const voice = engine.getBot('alpha').snapshot().voice;
        return voice.status === 'connected' && voice.channelId === CH_LOUNGE;
    }, { message: 'alpha auto-joined LOUNGE' });
    await sleep(30);
    assert.equal(engine.getBot('beta').snapshot().voice.status, 'idle');
    assert.equal(fakeVoice.joinCalls.length, 1);

    // A new non-bot joins the free STAGE channel. Beta must dispatch immediately
    // while alpha remains sticky in occupied LOUNGE.
    broadcastVoiceState(factory, ids, { guildId: GUILD_A, channelId: CH_STAGE, userId: '112', username: 'bob' });
    await waitFor(() => {
        const voice = engine.getBot('beta').snapshot().voice;
        return voice.status === 'connected' && voice.channelId === CH_STAGE;
    }, { message: 'idle beta immediately dispatches to free STAGE' });
    await sleep(20);

    const alphaVoice = engine.getBot('alpha').snapshot().voice;
    assert.equal(alphaVoice.status, 'connected');
    assert.equal(alphaVoice.channelId, CH_LOUNGE);
    const betaVoice = engine.getBot('beta').snapshot().voice;
    assert.equal(betaVoice.status, 'connected');
    assert.equal(betaVoice.channelId, CH_STAGE);
    assert.equal(engine.getBot('gamma').snapshot().voice.status, 'idle'); // Auto-Join disabled
    assert.equal(fakeVoice.joinCalls.length, 2);
    assert.equal(fakeVoice.joinCalls[1].group, 'beta');
    assert.equal(fakeVoice.joinCalls[1].channelId, CH_STAGE);
    assert.deepEqual(engine.getVoiceChannelOccupants(GUILD_A, CH_LOUNGE), ['alpha']);
    assert.deepEqual(engine.getVoiceChannelOccupants(GUILD_A, CH_STAGE), ['beta']);

    // Clear log sequence: user joined VC2 -> alpha skipped (sticky VC1) -> beta dispatched VC2.
    const entries = logger.getEntries({ limit: 1000 });
    const isStageJoined = entry => entry.message === 'Non-bot user joined voice channel'
        && entry.meta && entry.meta.channelId === CH_STAGE && entry.meta.userId === '112';
    const isAlphaSticky = entry => entry.message === 'Auto-join skipped: bot is sticky in occupied voice channel'
        && entry.meta && entry.meta.bot === 'alpha' && entry.meta.channelId === CH_LOUNGE;
    const isBetaDispatch = entry => entry.message === 'Auto-join dispatching idle bot to free voice channel'
        && entry.meta && entry.meta.bot === 'beta' && entry.meta.channelId === CH_STAGE;

    const joinedIndex = entries.findIndex(isStageJoined);
    const stickyIndex = entries.findIndex(isAlphaSticky);
    const dispatchIndex = entries.findIndex(isBetaDispatch);
    assert.ok(joinedIndex >= 0, 'expected a user-joined-VC log');
    assert.ok(stickyIndex >= 0, 'expected a sticky-skip log for alpha');
    assert.ok(dispatchIndex >= 0, 'expected an idle-dispatch log for beta');
    assert.ok(joinedIndex < stickyIndex, 'user joined log should precede sticky skip');
    assert.ok(stickyIndex < dispatchIndex, 'sticky skip should precede idle dispatch');
    assert.equal(entries.filter(isStageJoined).length, 1, 'user join should be logged once even with multiple bots');
});

test('timed-out connecting joins are destroyed, released and never occupy a VC or block later dispatch', async (t) => {
    const ids = ['alpha', 'beta', 'gamma'];
    const guilds = makeGuilds({
        lounge: [{ id: '111', username: 'alice' }],
        stage: [{ id: '121', username: 'carol' }]
    });
    const fakeVoice = createFakeVoiceLibrary({ status: 'connecting' });
    const { engine, factory, fakeVoice: voice, logger } = await setupEngine(t, {
        guilds,
        fakeVoice,
        envExtra: { VOICE_READY_TIMEOUT_MS: '70' }
    });

    const enable = id => engine.getBot(id).updateVoiceControls({
        autoJoin: true,
        autoJoinGuildId: GUILD_A,
        autoMute: false
    });
    await enable('alpha');
    await enable('beta');

    // Both auto-joins get stuck in `connecting`; each must time out, destroy its
    // socket and become idle instead of claiming a VC forever.
    await waitFor(() => fakeVoice.joinCalls.length === 2, { message: 'both bots attempted joins' });
    await waitFor(() => {
        const alpha = engine.getBot('alpha');
        const beta = engine.getBot('beta');
        return alpha.snapshot().voice.status === 'idle'
            && beta.snapshot().voice.status === 'idle'
            && alpha._autoJoinInFlight === null
            && beta._autoJoinInFlight === null;
    }, { message: 'stuck connecting joins time out and release claims', timeout: 3000 });

    assert.equal(fakeVoice.connections.every(conn => conn.destroyed), true);
    assert.deepEqual(engine.getVoiceChannelOccupants(GUILD_A, CH_LOUNGE), []);
    assert.deepEqual(engine.getVoiceChannelOccupants(GUILD_A, CH_STAGE), []);
    assert.equal(engine.getBot('alpha').snapshot().voice.guildId, null);
    assert.equal(engine.getBot('beta').snapshot().voice.guildId, null);

    const warnings = logger.getEntries({ limit: 1000, level: 'warn' });
    assert.ok(warnings.some(entry => entry.message === 'Voice join timed out waiting for ready; connection cleared'
        && entry.meta && entry.meta.channelId));
    assert.ok(warnings.some(entry => entry.message === 'Auto-join failed'));

    // No failure cascade/retry loop: join attempts stay bounded while status is stuck.
    await sleep(220);
    assert.equal(fakeVoice.joinCalls.length, 2);

    // Once voice can reach ready, a new user join dispatches the now-idle bots
    // immediately (preferred new VC first, then the other active VC).
    fakeVoice.setDefaultStatus('ready');
    broadcastVoiceState(factory, ids, { guildId: GUILD_A, channelId: CH_LOUNGE, userId: '112', username: 'bob' });
    await waitFor(() => {
        const alpha = engine.getBot('alpha').snapshot().voice;
        const beta = engine.getBot('beta').snapshot().voice;
        return alpha.status === 'connected' && beta.status === 'connected';
    }, { message: 'idle bots dispatch once voice connections succeed' });
    await sleep(20);
    assert.equal(engine.getBot('alpha').snapshot().voice.channelId, CH_LOUNGE);
    assert.equal(engine.getBot('beta').snapshot().voice.channelId, CH_STAGE);
    assert.deepEqual(engine.getVoiceChannelOccupants(GUILD_A, CH_LOUNGE), ['alpha']);
    assert.deepEqual(engine.getVoiceChannelOccupants(GUILD_A, CH_STAGE), ['beta']);
    assert.equal(voice.connections.filter(conn => !conn.destroyed).length, 2);
});

test('Auto-Join skips active VCs missing Connect permission and dispatches idle bots to allowed free VCs', async (t) => {
    const ids = ['alpha', 'beta', 'gamma'];
    const guilds = makeGuilds({
        lounge: [{ id: '111', username: 'alice' }],
        stage: [{ id: '121', username: 'carol' }],
        stageConnect: false,
        extra: []
    });
    const { engine, factory, fakeVoice, logger } = await setupEngine(t, { guilds });
    const enable = id => engine.getBot(id).updateVoiceControls({
        autoJoin: true,
        autoJoinGuildId: GUILD_A,
        autoMute: false
    });
    await enable('alpha');
    await enable('beta');

    // alpha takes allowed LOUNGE; beta cannot take denied STAGE and stays idle.
    await waitFor(() => {
        const voice = engine.getBot('alpha').snapshot().voice;
        return voice.status === 'connected' && voice.channelId === CH_LOUNGE;
    }, { message: 'alpha auto-joins allowed LOUNGE' });
    await waitFor(() => logger.getEntries({ limit: 1000 }).some(entry =>
        entry.message === 'Auto-join skipped: missing Connect permission for active voice channel'
        && entry.meta && entry.meta.bot === 'beta'
        && Array.isArray(entry.meta.channels) && entry.meta.channels.some(c => c.channelId === CH_STAGE)
    ), { message: 'beta logs missing Connect permission for STAGE' });
    await sleep(30);
    assert.equal(engine.getBot('beta').snapshot().voice.status, 'idle');
    assert.equal(fakeVoice.joinCalls.length, 1);
    assert.equal(fakeVoice.joinCalls[0].group, 'alpha');
    assert.equal(fakeVoice.joinCalls[0].channelId, CH_LOUNGE);
    assert.equal(engine.getBot('beta')._autoJoinInFlight, null);

    // A user joins denied STAGE: alpha stays sticky in LOUNGE, beta still does not attempt STAGE.
    broadcastVoiceState(factory, ids, { guildId: GUILD_A, channelId: CH_STAGE, userId: '122', username: 'dave' });
    await sleep(40);
    assert.equal(fakeVoice.joinCalls.length, 1);
    assert.equal(engine.getBot('alpha').snapshot().voice.channelId, CH_LOUNGE);
    assert.equal(engine.getBot('beta').snapshot().voice.status, 'idle');

    // A user joins allowed empty EXTRA: idle beta dispatches there immediately.
    broadcastVoiceState(factory, ids, { guildId: GUILD_A, channelId: CH_EXTRA, userId: '123', username: 'erin' });
    await waitFor(() => {
        const voice = engine.getBot('beta').snapshot().voice;
        return voice.status === 'connected' && voice.channelId === CH_EXTRA;
    }, { message: 'beta dispatches to allowed EXTRA while STAGE is permission-blocked' });
    await sleep(20);
    assert.equal(fakeVoice.joinCalls.length, 2);
    assert.equal(fakeVoice.joinCalls[1].group, 'beta');
    assert.equal(fakeVoice.joinCalls[1].channelId, CH_EXTRA);
    assert.equal(fakeVoice.joinCalls.some(call => call.channelId === CH_STAGE), false);
    assert.equal(engine.getBot('alpha').snapshot().voice.channelId, CH_LOUNGE);
    assert.deepEqual(engine.getVoiceChannelOccupants(GUILD_A, CH_LOUNGE), ['alpha']);
    assert.deepEqual(engine.getVoiceChannelOccupants(GUILD_A, CH_EXTRA), ['beta']);

    // A manual join to denied STAGE fails fast with 403 VOICE_MISSING_PERMISSION and no socket.
    await assert.rejects(
        () => engine.getBot('gamma').joinVoice({ guildId: GUILD_A, channelId: CH_STAGE }),
        error => error.code === 'VOICE_MISSING_PERMISSION' && error.statusCode === 403
    );
    assert.equal(fakeVoice.joinCalls.length, 2);
});
