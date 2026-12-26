'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createApp } = require('../src/app');
const { createFakeFactory, createFakeVoiceLibrary, waitFor } = require('./helpers/fakes');

const ALPHA_TOKEN = 'alpha-token-0123456789abcdef';
const BETA_TOKEN = 'beta-token-fedcba9876543210';
const GAMMA_TOKEN = 'gamma-token-9876543210abcdef';
const CONTROL_TOKEN = 'soundboard-control-token-12345';
const ADMIN_PASSWORD = 'soundboard-admin-password-123';

const GUILD_A = '100000000000000001';
const CH_A_LOUNGE = '200000000000000001';
const CLIP_LIMIT_BYTES = 1024;

const GUILDS = {
    [GUILD_A]: {
        name: 'Heaven HQ',
        memberCount: 4321,
        channels: [
            { id: CH_A_LOUNGE, name: 'General Lounge', type: 2, members: [{ id: '111', username: 'alice' }] }
        ]
    }
};

function makeTempDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'hvn-soundboard-int-'));
}

async function rawRequest(base, pathname, options = {}) {
    const response = await fetch(base + pathname, options);
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch (error) { json = null; }
    return { response, status: response.status, text, json, headers: response.headers };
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

async function makeApp(t) {
    const dataDir = makeTempDir();
    const env = {
        PORT: '0',
        HOST: '127.0.0.1',
        BOTS: 'alpha,beta',
        BOT_ALPHA_TOKEN: ALPHA_TOKEN,
        BOT_BETA_TOKEN: BETA_TOKEN,
        BOT_ALPHA_NAME: 'Alpha',
        BOT_BETA_NAME: 'Beta',
        ADMIN_PASSWORD,
        CONTROL_TOKEN,
        DATA_DIR: dataDir,
        STARTUP_STAGGER_MS: '0',
        RESTART_LIMIT: '3',
        RESTART_BASE_MS: '8',
        RESTART_MAX_MS: '20',
        RESTART_WINDOW_MS: '60000',
        RESTART_STABLE_MS: '60000',
        RESTART_JITTER_RATIO: '0',
        LOGIN_TIMEOUT_MS: '200',
        RECONNECT_GRACE_MS: '50',
        SHUTDOWN_TIMEOUT_MS: '1000',
        SSE_HEARTBEAT_MS: '60',
        SOUNDBOARD_MAX_CLIP_BYTES: String(CLIP_LIMIT_BYTES)
    };

    // `default` covers bots added dynamically through the admin API (Gamma).
    const factory = createFakeFactory({ default: { guilds: GUILDS } });
    const fakeVoice = createFakeVoiceLibrary();
    const app = createApp({
        env,
        createClient: factory,
        voiceLibrary: fakeVoice.library,
        ttsService: { async synthesize() { throw new Error('TTS is not used in soundboard tests'); } },
        audioDecoderFactory: () => new (require('node:stream').PassThrough)(),
        stdout: { write() {} },
        stderr: { write() {} }
    });

    await app.listen();
    const base = `http://127.0.0.1:${app.port}`;

    const stop = async () => {
        try {
            await app.stop();
        } finally {
            try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (error) { /* ignore */ }
        }
    };
    t.after(stop);

    return { app, base, dataDir, fakeVoice, factory };
}

function soundboardResources(fakeVoice, clipId) {
    const entries = [];
    for (const resource of fakeVoice.resources) {
        if (resource.metadata && resource.metadata.type === 'soundboard' && resource.metadata.clipId === clipId) {
            const player = fakeVoice.players.find(candidate => candidate.played.includes(resource));
            entries.push({ resource, player });
        }
    }
    return entries;
}

function soundboardResourcesFor(fakeVoice, clipId, botId, fromIndex = 0) {
    return soundboardResources(fakeVoice, clipId)
        .slice(fromIndex)
        .filter(entry => entry.resource.metadata.botId === botId);
}

test('Soundboard API stores clips, plays them concurrently on every connected bot in the same VC, skips off-VC bots, stops all and deletes', async (t) => {
    const ctx = await makeApp(t);
    const { app, base, dataDir, fakeVoice } = ctx;
    await app.startBots();
    const control = { headers: { 'X-Control-Token': CONTROL_TOKEN } };

    const botSnapshot = async (id) => {
        const res = await rawRequest(base, `/api/bots/${id}`, control);
        assert.equal(res.status, 200, `snapshot ${id}`);
        return res.json.bot;
    };

    // --- Dynamic third bot added through the admin API ------------------------
    const adminLogin = await rawRequest(base, '/api/admin/login', jsonOptions('POST', { password: ADMIN_PASSWORD }));
    assert.equal(adminLogin.status, 200);
    const adminCookie = cookiePair(adminLogin.headers.get('set-cookie'));
    const added = await rawRequest(base, '/api/admin/bots', jsonOptions('POST', {
        name: 'Gamma',
        token: GAMMA_TOKEN,
        guildId: GUILD_A
    }, { Cookie: adminCookie }));
    assert.equal(added.status, 201);
    const gammaId = added.json.bot.id;
    assert.equal(added.json.bot.origin, 'dynamic');
    await waitFor(async () => {
        const bot = await botSnapshot(gammaId);
        return bot.connected === true && bot.voice.status === 'idle';
    }, { message: 'dynamic gamma bot ready' });
    const botIds = ['alpha', 'beta', gammaId];
    assert.equal(botIds.length, 3);

    // --- Auth / origin guards --------------------------------------------------
    for (const [method, route, body] of [
        ['GET', '/api/soundboard/clips', null],
        ['POST', '/api/soundboard/clips?label=X&filename=x.mp3', Buffer.from([1, 2, 3])],
        ['POST', '/api/soundboard/play', { clipId: 'clip_x' }],
        ['POST', '/api/soundboard/stop', {}],
        ['DELETE', '/api/soundboard/clips/clip_x', null]
    ]) {
        const options = method === 'GET'
            ? {}
            : (Buffer.isBuffer(body) ? { method, headers: { 'Content-Type': 'audio/mpeg' }, body } : jsonOptions(method, body || {}));
        const res = await rawRequest(base, route, options);
        assert.equal(res.status, 401, `${method} ${route} without auth`);
        assert.equal(res.json.code, 'UNAUTHORIZED');
    }
    const crossOrigin = await rawRequest(base, '/api/soundboard/stop', jsonOptions('POST', {}, {
        ...control.headers,
        Origin: 'http://evil.example'
    }));
    assert.equal(crossOrigin.status, 403);
    assert.equal(crossOrigin.json.code, 'CROSS_ORIGIN_FORBIDDEN');

    // --- Empty clip library -----------------------------------------------------
    const initial = await rawRequest(base, '/api/soundboard/clips', control);
    assert.equal(initial.status, 200);
    assert.deepEqual(initial.json, {
        ok: true,
        clips: [],
        limits: { maxBytes: CLIP_LIMIT_BYTES, extensions: ['.mp3', '.wav', '.ogg'] }
    });
    assert.equal((await rawRequest(base, '/api/soundboard/clips/nope', { method: 'DELETE', headers: control.headers })).status, 404);

    // --- Upload validation ------------------------------------------------------
    const upload = (query, body, contentType) => rawRequest(base, `/api/soundboard/clips?${query}`, {
        method: 'POST',
        headers: { ...control.headers, 'Content-Type': contentType },
        body
    });

    const emptyLabel = await upload('label=&filename=x.mp3', Buffer.from([1, 2, 3]), 'audio/mpeg');
    assert.equal(emptyLabel.status, 400);
    assert.equal(emptyLabel.json.code, 'VALIDATION_ERROR');

    const longLabel = await upload(`label=${'x'.repeat(65)}&filename=x.mp3`, Buffer.from([1, 2, 3]), 'audio/mpeg');
    assert.equal(longLabel.status, 400);
    assert.equal(longLabel.json.code, 'VALIDATION_ERROR');

    for (const [filename, contentType] of [
        ['x.flac', 'audio/flac'],
        ['x.exe', 'application/octet-stream'],
        ['x.mp3', 'text/plain'],
        ['x.mp3', 'audio/ogg'],
        ['noextension', 'application/octet-stream']
    ]) {
        const res = await upload(`label=Bad&filename=${encodeURIComponent(filename)}`, Buffer.from([1, 2, 3]), contentType);
        assert.equal(res.status, 415, `${filename} ${contentType}`);
        assert.equal(res.json.code, 'UNSUPPORTED_AUDIO_TYPE');
    }

    const emptyBody = await upload('label=Empty&filename=empty.mp3', Buffer.alloc(0), 'audio/mpeg');
    assert.equal(emptyBody.status, 400);
    assert.equal(emptyBody.json.code, 'EMPTY_FILE');

    const tooBig = await upload('label=Big&filename=big.wav', Buffer.alloc(CLIP_LIMIT_BYTES + 1), 'audio/wav');
    assert.equal(tooBig.status, 413);
    assert.equal(tooBig.json.code, 'PAYLOAD_TOO_LARGE');

    const methodNotAllowed = await rawRequest(base, '/api/soundboard/clips', { method: 'PATCH', headers: control.headers });
    assert.equal(methodNotAllowed.status, 405);

    // --- Upload three real clips (raw binary body) ------------------------------
    const hornBytes = Buffer.from('ID3-fake-horn-mp3-bytes');
    const bruhBytes = Buffer.from('RIFF-fake-bruh-wav-bytes');
    const vineBytes = Buffer.from('OggS-fake-vine-ogg-bytes');

    const hornRes = await upload('label=Air%20Horn&filename=my%20horn.mp3', hornBytes, 'audio/mpeg');
    assert.equal(hornRes.status, 201);
    assert.equal(hornRes.json.ok, true);
    const horn = hornRes.json.clip;
    assert.deepEqual(Object.keys(horn).sort(), ['createdAt', 'filename', 'id', 'label']);
    assert.match(horn.id, /^clip_[0-9a-f]{16}$/);
    assert.equal(horn.label, 'Air Horn');
    assert.equal(horn.filename, `${horn.id}.mp3`);
    assert.equal(Number.isNaN(Date.parse(horn.createdAt)), false);

    const bruhRes = await upload('label=Bruh&filename=bruh.wav', bruhBytes, 'audio/wav');
    assert.equal(bruhRes.status, 201);
    const bruh = bruhRes.json.clip;
    assert.equal(bruh.filename, `${bruh.id}.wav`);

    const vineRes = await upload('label=Vine%20Boom&filename=vine.ogg', vineBytes, 'audio/ogg');
    assert.equal(vineRes.status, 201);
    const vine = vineRes.json.clip;
    assert.equal(vine.filename, `${vine.id}.ogg`);

    const clipDir = path.join(dataDir, 'soundboard');
    assert.deepEqual(fs.readFileSync(path.join(clipDir, horn.filename)), hornBytes);
    assert.deepEqual(fs.readFileSync(path.join(clipDir, bruh.filename)), bruhBytes);
    assert.deepEqual(fs.readFileSync(path.join(clipDir, vine.filename)), vineBytes);

    const metadata = JSON.parse(fs.readFileSync(path.join(dataDir, 'soundboard.json'), 'utf8'));
    assert.equal(metadata.version, 1);
    assert.deepEqual(metadata.clips.map(clip => clip.id).sort(), [horn.id, bruh.id, vine.id].sort());

    const listed = await rawRequest(base, '/api/soundboard/clips', control);
    assert.equal(listed.status, 200);
    assert.equal(listed.json.clips.length, 3);
    assert.deepEqual(listed.json.clips.find(clip => clip.id === horn.id), horn);
    assert.equal(listed.json.limits.maxBytes, CLIP_LIMIT_BYTES);

    // --- Play validation --------------------------------------------------------
    assert.equal((await rawRequest(base, '/api/soundboard/play', jsonOptions('POST', {}, control.headers))).status, 400);
    assert.equal((await rawRequest(base, '/api/soundboard/play', jsonOptions('POST', { clipId: 'clip_missing' }, control.headers))).status, 404);
    const badVolume = await rawRequest(base, '/api/soundboard/play', jsonOptions('POST', {
        clipId: horn.id,
        volume: 101
    }, control.headers));
    assert.equal(badVolume.status, 400);
    assert.equal(badVolume.json.code, 'VALIDATION_ERROR');
    assert.equal((await rawRequest(base, '/api/soundboard/play', jsonOptions('POST', { clipId: horn.id, target: 'ghost' }, control.headers))).status, 404);
    assert.equal((await rawRequest(base, '/api/soundboard/play', jsonOptions('POST', { clipId: horn.id, target: 5 }, control.headers))).status, 400);
    assert.equal(fakeVoice.players.length, 0, 'invalid play requests never start playback');

    // --- No bot in a VC yet: every bot is reported skipped, request is 409 ------
    const noVc = await rawRequest(base, '/api/soundboard/play', jsonOptions('POST', { clipId: horn.id }, control.headers));
    assert.equal(noVc.status, 409);
    assert.equal(noVc.json.ok, false);
    assert.equal(noVc.json.code, 'NO_BOTS_IN_VOICE');
    assert.match(noVc.json.error, /No connected bot is currently in a voice channel/);
    assert.equal(noVc.json.target, 'all');
    assert.equal(noVc.json.played, 0);
    assert.equal(noVc.json.skipped, 3);
    assert.equal(noVc.json.failed, 0);
    assert.deepEqual(
        noVc.json.results.map(item => [item.botId, item.name, item.status]).sort(),
        [['alpha', 'Alpha', 'skipped-not-connected'], ['beta', 'Beta', 'skipped-not-connected'], [gammaId, 'Gamma', 'skipped-not-connected']].sort()
    );
    assert.equal(fakeVoice.players.length, 0);

    // --- Alpha and Beta join the SAME voice channel -----------------------------
    for (const id of ['alpha', 'beta']) {
        const joined = await rawRequest(base, `/api/bots/${id}/voice/join`, jsonOptions('POST', {
            guildId: GUILD_A,
            channelId: CH_A_LOUNGE
        }, control.headers));
        assert.equal(joined.status, 200, `join ${id}`);
        assert.equal(joined.json.bot.voice.status, 'connected');
        assert.equal(joined.json.bot.voice.channelId, CH_A_LOUNGE);
    }
    const alphaBefore = await botSnapshot('alpha');
    const betaBefore = await botSnapshot('beta');
    assert.equal(alphaBefore.voice.guildId, GUILD_A);
    assert.equal(alphaBefore.voice.channelId, CH_A_LOUNGE);
    assert.equal(betaBefore.voice.guildId, GUILD_A);
    assert.equal(betaBefore.voice.channelId, CH_A_LOUNGE);
    assert.equal(fakeVoice.joinCalls.length, 2);
    assert.deepEqual(fakeVoice.joinCalls.map(call => call.group).sort(), ['alpha', 'beta']);
    assert.equal(fakeVoice.connections.length, 2, 'each bot owns an independent voice connection');

    // --- Concurrent playback on both bots + skipped dynamic bot -----------------
    const playHorn = await rawRequest(base, '/api/soundboard/play', jsonOptions('POST', {
        clipId: horn.id,
        target: 'all',
        volume: 37
    }, control.headers));
    assert.equal(playHorn.status, 200);
    assert.equal(playHorn.json.ok, true);
    assert.equal(playHorn.json.action, 'soundboard-play');
    assert.equal(playHorn.json.clip.id, horn.id);
    assert.equal(playHorn.json.target, 'all');
    assert.equal(playHorn.json.volume, 37);
    assert.equal(playHorn.json.played, 2);
    assert.equal(playHorn.json.skipped, 1);
    assert.equal(playHorn.json.failed, 0);

    const byBot = new Map(playHorn.json.results.map(item => [item.botId, item]));
    assert.equal(byBot.get('alpha').status, 'playing');
    assert.equal(byBot.get('alpha').clipId, horn.id);
    assert.equal(byBot.get('alpha').clipLabel, 'Air Horn');
    assert.equal(byBot.get('beta').status, 'playing');
    assert.equal(byBot.get('beta').clipLabel, 'Air Horn');
    assert.deepEqual(byBot.get(gammaId), {
        botId: gammaId,
        name: 'Gamma',
        status: 'skipped-not-connected'
    });

    const hornEntries = soundboardResources(fakeVoice, horn.id);
    assert.equal(hornEntries.length, 2, 'both bots in the same VC get their own AudioResource (no per-VC dedupe)');
    const alphaEntry = hornEntries.find(entry => entry.resource.metadata.botId === 'alpha');
    const betaEntry = hornEntries.find(entry => entry.resource.metadata.botId === 'beta');
    assert.ok(alphaEntry && betaEntry);
    assert.ok(alphaEntry.resource !== betaEntry.resource);
    assert.ok(alphaEntry.player !== betaEntry.player);
    assert.ok(alphaEntry.resource.input !== betaEntry.resource.input, 'each bot gets its own audio stream');
    assert.ok(alphaEntry.player.connection !== betaEntry.player.connection);
    for (const entry of [alphaEntry, betaEntry]) {
        assert.equal(entry.resource.options.inputType, 'arbitrary');
        assert.equal(entry.resource.options.inlineVolume, true);
        assert.equal(entry.resource.volume.value, 0.37);
        assert.equal(entry.resource.metadata.type, 'soundboard');
        assert.equal(entry.resource.metadata.label, 'Air Horn');
        assert.equal(entry.player.played[0], entry.resource);
        assert.equal(entry.player.connection.destroyed, false);
    }
    const alphaHornInput = alphaEntry.resource.input;
    const betaHornInput = betaEntry.resource.input;

    for (const id of ['alpha', 'beta']) {
        const bot = await botSnapshot(id);
        assert.deepEqual(bot.soundboard, {
            playing: true,
            clipId: horn.id,
            clipLabel: 'Air Horn',
            volume: 37
        });
        assert.equal(bot.voice.status, 'connected');
        assert.equal(bot.voice.channelId, CH_A_LOUNGE);
        assert.deepEqual(bot.voiceRuntime, { relayActive: false, ttsPlaying: false });
    }
    const gammaIdle = await botSnapshot(gammaId);
    assert.deepEqual(gammaIdle.soundboard, { playing: false, clipId: null, clipLabel: null, volume: 100 });
    assert.equal(gammaIdle.voice.status, 'idle');

    // --- One bot finishing does not interrupt the other -------------------------
    alphaEntry.player.finish();
    await waitFor(async () => {
        const bot = await botSnapshot('alpha');
        return bot.soundboard.playing === false;
    }, { message: 'alpha playback finished' });
    const alphaDone = await botSnapshot('alpha');
    assert.deepEqual(alphaDone.soundboard, { playing: false, clipId: null, clipLabel: null, volume: 100 });
    assert.equal(alphaDone.voice.status, 'connected');
    assert.equal(alphaHornInput.destroyed, true, 'finished playback releases its stream');
    const betaStill = await botSnapshot('beta');
    assert.equal(betaStill.soundboard.playing, true);
    assert.equal(betaStill.voice.status, 'connected');
    assert.equal(betaEntry.player.state.status, 'playing');
    assert.equal(betaHornInput.destroyed, false, 'the other bot keeps playing');
    assert.equal(betaEntry.player.stopped.length, 0);

    // --- Replaying replaces only the targeted bot's own playback ----------------
    const betaHornPlayer = betaEntry.player;
    const playBruh = await rawRequest(base, '/api/soundboard/play', jsonOptions('POST', {
        clipId: bruh.id,
        target: 'all',
        volume: 100
    }, control.headers));
    assert.equal(playBruh.status, 200);
    assert.equal(playBruh.json.played, 2);
    assert.equal(playBruh.json.skipped, 1);
    assert.equal(betaHornPlayer.stopped.includes(true), true, 'beta previous clip was replaced');
    assert.equal(betaHornInput.destroyed, true);
    const alphaBruh = soundboardResourcesFor(fakeVoice, bruh.id, 'alpha');
    const betaBruh = soundboardResourcesFor(fakeVoice, bruh.id, 'beta');
    assert.equal(alphaBruh.length, 1);
    assert.equal(betaBruh.length, 1);
    assert.equal(alphaBruh[0].resource.volume.value, 1);
    assert.equal(betaBruh[0].resource.volume.value, 1);
    assert.equal((await botSnapshot('alpha')).soundboard.clipId, bruh.id);
    assert.equal((await botSnapshot('beta')).soundboard.clipId, bruh.id);

    // --- Stop All (empty POST body, no Content-Type) leaves VCs connected -------
    const stopAll = await rawRequest(base, '/api/soundboard/stop', {
        method: 'POST',
        headers: control.headers
    });
    assert.equal(stopAll.status, 200);
    assert.equal(stopAll.json.ok, true);
    assert.equal(stopAll.json.action, 'soundboard-stop');
    assert.equal(stopAll.json.target, 'all');
    assert.deepEqual([...stopAll.json.stopped].sort(), ['alpha', 'beta']);
    const stopResults = new Map(stopAll.json.results.map(item => [item.botId, item]));
    assert.equal(stopResults.get('alpha').status, 'stopped');
    assert.equal(stopResults.get('alpha').stopped, true);
    assert.equal(stopResults.get('beta').status, 'stopped');
    assert.equal(stopResults.get(gammaId).status, 'idle');
    assert.equal(stopResults.get(gammaId).stopped, false);
    assert.equal(alphaBruh[0].player.stopped.includes(true), true);
    assert.equal(betaBruh[0].player.stopped.includes(true), true);

    for (const id of ['alpha', 'beta']) {
        const bot = await botSnapshot(id);
        assert.deepEqual(bot.soundboard, { playing: false, clipId: null, clipLabel: null, volume: 100 });
        assert.equal(bot.voice.status, 'connected', 'Stop must not disconnect bots from voice');
        assert.equal(bot.voice.channelId, CH_A_LOUNGE);
    }
    assert.equal(fakeVoice.connections.every(connection => connection.destroyed === false), true);

    // Stopping again is harmless.
    const stopAgain = await rawRequest(base, '/api/soundboard/stop', jsonOptions('POST', { target: 'all' }, control.headers));
    assert.equal(stopAgain.status, 200);
    assert.deepEqual(stopAgain.json.stopped, []);

    // --- Single-bot target + stop ----------------------------------------------
    const alphaHornBefore = soundboardResources(fakeVoice, horn.id).length;
    const playAlpha = await rawRequest(base, '/api/soundboard/play', jsonOptions('POST', {
        clipId: horn.id,
        target: 'alpha',
        volume: 50
    }, control.headers));
    assert.equal(playAlpha.status, 200);
    assert.equal(playAlpha.json.target, 'alpha');
    assert.equal(playAlpha.json.played, 1);
    assert.equal(playAlpha.json.skipped, 0);
    assert.equal(playAlpha.json.failed, 0);
    assert.deepEqual(playAlpha.json.results.map(item => [item.botId, item.status]), [['alpha', 'playing']]);
    const alphaOnly = soundboardResourcesFor(fakeVoice, horn.id, 'alpha', alphaHornBefore);
    assert.equal(alphaOnly.length, 1);
    assert.equal(alphaOnly[0].resource.volume.value, 0.5);
    assert.equal((await botSnapshot('alpha')).soundboard.playing, true);
    assert.equal((await botSnapshot('alpha')).soundboard.volume, 50);
    assert.equal((await botSnapshot('beta')).soundboard.playing, false);

    const stopAlpha = await rawRequest(base, '/api/soundboard/stop', jsonOptions('POST', { target: 'alpha' }, control.headers));
    assert.equal(stopAlpha.status, 200);
    assert.equal(stopAlpha.json.target, 'alpha');
    assert.deepEqual(stopAlpha.json.stopped, ['alpha']);
    assert.deepEqual(stopAlpha.json.results.map(item => item.botId), ['alpha']);
    assert.equal((await botSnapshot('alpha')).soundboard.playing, false);
    assert.equal((await botSnapshot('alpha')).voice.status, 'connected');

    // --- Target-specific errors -------------------------------------------------
    const gammaPlay = await rawRequest(base, '/api/soundboard/play', jsonOptions('POST', {
        clipId: horn.id,
        target: gammaId
    }, control.headers));
    assert.equal(gammaPlay.status, 409);
    assert.equal(gammaPlay.json.code, 'NO_BOTS_IN_VOICE');
    assert.match(gammaPlay.json.error, new RegExp(`Bot "${gammaId}" is not connected`));
    assert.deepEqual(gammaPlay.json.results, [
        { botId: gammaId, name: 'Gamma', status: 'skipped-not-connected' }
    ]);

    const ghostPlay = await rawRequest(base, '/api/soundboard/play', jsonOptions('POST', {
        clipId: horn.id,
        target: 'ghost'
    }, control.headers));
    assert.equal(ghostPlay.status, 404);
    assert.equal(ghostPlay.json.code, 'BOT_NOT_FOUND');

    // --- Dynamic bot joins the same VC and receives playback too -----------------
    const gammaJoin = await rawRequest(base, `/api/bots/${gammaId}/voice/join`, jsonOptions('POST', {
        guildId: GUILD_A,
        channelId: CH_A_LOUNGE
    }, control.headers));
    assert.equal(gammaJoin.status, 200);
    assert.equal(gammaJoin.json.bot.voice.status, 'connected');

    const vineBefore = soundboardResources(fakeVoice, vine.id).length;
    const playVine = await rawRequest(base, '/api/soundboard/play', jsonOptions('POST', {
        clipId: vine.id,
        target: 'all',
        volume: 80
    }, control.headers));
    assert.equal(playVine.status, 200);
    assert.equal(playVine.json.played, 3);
    assert.equal(playVine.json.skipped, 0);
    assert.equal(playVine.json.failed, 0);
    assert.deepEqual(
        playVine.json.results.map(item => [item.botId, item.status]).sort(),
        [['alpha', 'playing'], ['beta', 'playing'], [gammaId, 'playing']].sort()
    );
    const vineEntries = soundboardResources(fakeVoice, vine.id).slice(vineBefore);
    assert.equal(vineEntries.length, 3);
    assert.equal(new Set(vineEntries.map(entry => entry.resource)).size, 3);
    assert.equal(new Set(vineEntries.map(entry => entry.player)).size, 3);
    assert.equal(new Set(vineEntries.map(entry => entry.player.connection)).size, 3);
    for (const entry of vineEntries) {
        assert.equal(entry.resource.volume.value, 0.8);
        assert.equal(entry.player.state.status, 'playing');
        assert.equal(entry.player.connection.options.channelId, CH_A_LOUNGE);
    }
    for (const id of botIds) {
        const bot = await botSnapshot(id);
        assert.deepEqual(bot.soundboard, {
            playing: true,
            clipId: vine.id,
            clipLabel: 'Vine Boom',
            volume: 80
        });
        assert.equal(bot.voice.status, 'connected');
        assert.equal(bot.voice.channelId, CH_A_LOUNGE);
    }

    // Beta finishing alone must not stop Alpha or Gamma.
    const betaVine = vineEntries.find(entry => entry.resource.metadata.botId === 'beta');
    betaVine.player.finish();
    await waitFor(async () => (await botSnapshot('beta')).soundboard.playing === false, { message: 'beta vine finished' });
    for (const id of ['alpha', gammaId]) {
        const bot = await botSnapshot(id);
        assert.equal(bot.soundboard.playing, true);
        assert.equal(bot.soundboard.clipId, vine.id);
    }
    assert.equal(betaVine.resource.input.destroyed, true);

    const stopAllThree = await rawRequest(base, '/api/soundboard/stop', jsonOptions('POST', { target: 'all' }, control.headers));
    assert.equal(stopAllThree.status, 200);
    assert.deepEqual([...stopAllThree.json.stopped].sort(), ['alpha', gammaId].sort());
    for (const id of botIds) {
        const bot = await botSnapshot(id);
        assert.equal(bot.soundboard.playing, false);
        assert.equal(bot.voice.status, 'connected');
    }

    // --- Deleting a clip stops its playback and removes metadata + file ----------
    const playForDelete = await rawRequest(base, '/api/soundboard/play', jsonOptions('POST', {
        clipId: bruh.id,
        target: 'beta',
        volume: 65
    }, control.headers));
    assert.equal(playForDelete.status, 200);
    assert.equal(playForDelete.json.played, 1);
    assert.equal((await botSnapshot('beta')).soundboard.playing, true);
    const bruhPath = path.join(clipDir, bruh.filename);
    assert.equal(fs.existsSync(bruhPath), true);

    const deleted = await rawRequest(base, `/api/soundboard/clips/${bruh.id}`, { method: 'DELETE', headers: control.headers });
    assert.equal(deleted.status, 200);
    assert.equal(deleted.json.ok, true);
    assert.equal(deleted.json.clip.id, bruh.id);
    assert.equal(fs.existsSync(bruhPath), false, 'clip audio file is removed from disk');
    const betaAfterDelete = await botSnapshot('beta');
    assert.equal(betaAfterDelete.soundboard.playing, false);
    assert.equal(betaAfterDelete.voice.status, 'connected', 'deleting a playing clip does not disconnect the bot');

    const afterDelete = await rawRequest(base, '/api/soundboard/clips', control);
    assert.deepEqual(afterDelete.json.clips.map(clip => clip.id).sort(), [horn.id, vine.id].sort());
    assert.deepEqual(
        JSON.parse(fs.readFileSync(path.join(dataDir, 'soundboard.json'), 'utf8')).clips.map(clip => clip.id).sort(),
        [horn.id, vine.id].sort()
    );
    const deleteAgain = await rawRequest(base, `/api/soundboard/clips/${bruh.id}`, { method: 'DELETE', headers: control.headers });
    assert.equal(deleteAgain.status, 404);
    assert.equal(deleteAgain.json.code, 'CLIP_NOT_FOUND');
    const playDeleted = await rawRequest(base, '/api/soundboard/play', jsonOptions('POST', { clipId: bruh.id }, control.headers));
    assert.equal(playDeleted.status, 404);

    // Remaining clips still play on every connected bot (including the dynamic bot).
    const finalPlay = await rawRequest(base, '/api/soundboard/play', jsonOptions('POST', {
        clipId: horn.id,
        target: 'all',
        volume: 10
    }, control.headers));
    assert.equal(finalPlay.status, 200);
    assert.equal(finalPlay.json.played, 3);
    assert.equal(finalPlay.json.skipped, 0);
    const finalStop = await rawRequest(base, '/api/soundboard/stop', jsonOptions('POST', { target: 'all' }, control.headers));
    assert.equal(finalStop.status, 200);
    assert.deepEqual([...finalStop.json.stopped].sort(), ['alpha', 'beta', gammaId].sort());
});
