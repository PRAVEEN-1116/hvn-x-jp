'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const WebSocket = require('ws');

const { createApp } = require('../src/app');
const { createFakeFactory, createFakeVoiceLibrary, waitFor } = require('./helpers/fakes');

const ALPHA_TOKEN = 'alpha-token-0123456789abcdef';
const BETA_TOKEN = 'beta-token-fedcba9876543210';
const CONTROL_TOKEN = 'phase3-control-token-1234567890';
const ADMIN_PASSWORD = 'phase3-admin-password-123';

const GUILD_A = '100000000000000001';
const GUILD_B = '100000000000000002';
const CH_A_LOUNGE = '200000000000000001';
const CH_A_STAGE = '200000000000000002';
const CH_B_LOUNGE = '300000000000000001';

const GUILDS = {
    [GUILD_A]: {
        name: 'Heaven HQ',
        memberCount: 4321,
        channels: [
            { id: CH_A_LOUNGE, name: 'General Lounge', type: 2, members: [{ id: '111', username: 'alice' }] },
            { id: CH_A_STAGE, name: 'Town Hall', type: 13, members: [] }
        ]
    },
    [GUILD_B]: {
        name: 'Beta Base',
        memberCount: 55,
        channels: [
            { id: CH_B_LOUNGE, name: 'Beta Lounge', type: 2, members: [] }
        ]
    }
};

function makeTempDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'hvn-phase3-int-'));
}

function makePcm(samples) {
    const int16 = new Int16Array(samples.length);
    for (let i = 0; i < samples.length; i += 1) int16[i] = samples[i];
    return Buffer.from(int16.buffer, int16.byteOffset, int16.byteLength);
}

function createFakeTtsService() {
    const service = {
        calls: [],
        failNext: null,
        closedCount: 0,
        streams: [],
        async synthesize(request) {
            service.calls.push({ ...request });
            if (service.failNext) {
                const error = service.failNext;
                service.failNext = null;
                throw error;
            }
            const stream = new PassThrough();
            service.streams.push(stream);
            return {
                audioStream: stream,
                voice: request.voice,
                text: request.text,
                format: 'audio/mpeg',
                close() {
                    service.closedCount += 1;
                }
            };
        }
    };
    return service;
}

async function makeApp(t, envExtra = {}, behaviors = null) {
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
        CONTROL_TOKEN: '',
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
        ...envExtra
    };

    const factory = createFakeFactory(behaviors || {
        alpha: { guilds: GUILDS },
        beta: { guilds: GUILDS }
    });
    const fakeVoice = createFakeVoiceLibrary();
    const ttsService = createFakeTtsService();
    const app = createApp({
        env,
        createClient: factory,
        voiceLibrary: fakeVoice.library,
        ttsService,
        audioDecoderFactory: () => new PassThrough(),
        stdout: { write() {} },
        stderr: { write() {} }
    });

    await app.listen();
    const base = `http://127.0.0.1:${app.port}`;
    const wsBase = `ws://127.0.0.1:${app.port}/ws/voice-relay`;

    const stop = async () => {
        try {
            await app.stop();
        } finally {
            try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (error) { /* ignore */ }
        }
    };
    t.after(stop);

    return { app, factory, env, dataDir, base, wsBase, fakeVoice, ttsService };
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

async function getLicenseCookie(base) {
    const admin = await rawRequest(base, '/api/admin/login', jsonOptions('POST', { password: ADMIN_PASSWORD }));
    assert.equal(admin.status, 200);
    const adminCookie = cookiePair(admin.headers.get('set-cookie'));
    const created = await rawRequest(base, '/api/admin/licenses', jsonOptions('POST', { label: 'Phase 3' }, { Cookie: adminCookie }));
    assert.equal(created.status, 201);
    const login = await rawRequest(base, '/api/auth/license', jsonOptions('POST', { key: created.json.license.key }));
    assert.equal(login.status, 200);
    return cookiePair(login.headers.get('set-cookie'));
}

function assertNoSecrets(text) {
    for (const secret of [ALPHA_TOKEN, BETA_TOKEN, ADMIN_PASSWORD, CONTROL_TOKEN]) {
        assert.equal(String(text).includes(secret), false, 'response leaked a secret');
    }
}

function openRelay(url, { headers = {}, ...rest } = {}) {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(url, { headers, ...rest });
        const messages = [];
        const waiters = [];
        let closeInfo = null;
        let closeWaiters = [];
        let opened = false;

        const checkWaiters = (message) => {
            for (const waiter of [...waiters]) {
                let matches = false;
                try { matches = waiter.predicate(message); } catch (error) { matches = false; }
                if (matches) {
                    waiters.splice(waiters.indexOf(waiter), 1);
                    clearTimeout(waiter.timer);
                    waiter.resolve(message);
                }
            }
        };

        ws.on('message', (data, isBinary) => {
            if (isBinary) return;
            try {
                const message = JSON.parse(data.toString('utf8'));
                messages.push(message);
                checkWaiters(message);
            } catch (error) { /* ignore non-JSON frames */ }
        });
        ws.on('close', (code, reason) => {
            closeInfo = { code, reason: reason ? reason.toString() : '' };
            for (const waiter of closeWaiters) {
                clearTimeout(waiter.timer);
                waiter.resolve(closeInfo);
            }
            closeWaiters = [];
        });
        ws.on('unexpected-response', (req, res) => {
            const statusCode = res.statusCode;
            res.resume();
            if (!opened) {
                opened = true;
                reject(Object.assign(new Error(`Unexpected response ${statusCode}`), { statusCode }));
            }
            ws.terminate();
        });
        ws.on('error', (error) => {
            if (!opened) {
                opened = true;
                reject(error);
            }
        });
        ws.on('open', () => {
            if (opened) return;
            opened = true;
            resolve({
                ws,
                messages,
                waitMessage(predicate, timeout = 3000) {
                    const existing = messages.find(predicate);
                    if (existing) return Promise.resolve(existing);
                    return new Promise((resolveMessage, rejectMessage) => {
                        const waiter = {
                            predicate,
                            resolve: resolveMessage,
                            timer: setTimeout(() => {
                                const index = waiters.indexOf(waiter);
                                if (index !== -1) waiters.splice(index, 1);
                                rejectMessage(new Error(`Timed out waiting for WebSocket message; saw ${JSON.stringify(messages.map(m => m.type))}`));
                            }, timeout)
                        };
                        waiters.push(waiter);
                    });
                },
                waitClose(timeout = 3000) {
                    if (closeInfo) return Promise.resolve(closeInfo);
                    return new Promise((resolveClose, rejectClose) => {
                        const waiter = {
                            resolve: resolveClose,
                            timer: setTimeout(() => rejectClose(new Error('Timed out waiting for WebSocket close')), timeout)
                        };
                        closeWaiters.push(waiter);
                    });
                },
                sendJson(value) { ws.send(JSON.stringify(value)); },
                sendText(value) { ws.send(String(value)); },
                sendBinary(buffer) { ws.send(buffer, { binary: true }); },
                close() { ws.close(); },
                terminate() { ws.terminate(); }
            });
        });
    });
}

async function expectWsStatus(url, options, expectedStatus) {
    await assert.rejects(() => openRelay(url, options), (error) => {
        assert.equal(error.statusCode, expectedStatus, `expected HTTP ${expectedStatus}, got ${error.statusCode || error.message}`);
        return true;
    });
}

// ---------------------------------------------------------------------------
// HTTP API: voice controls, auto-join, auto-mute wiring, TTS
// ---------------------------------------------------------------------------

test('Phase 3 voice control API persists settings, auto-joins, auto-mutes and plays TTS', async (t) => {
    const ctx = await makeApp(t, {
        CONTROL_TOKEN
    });
    const { app, base, dataDir, fakeVoice, ttsService } = ctx;
    await app.startBots();
    const control = { headers: { 'X-Control-Token': CONTROL_TOKEN } };

    // Permissions-Policy allows the same-origin dashboard microphone (Live Relay).
    const page = await rawRequest(base, '/');
    assert.equal(page.status, 200);
    const policy = page.headers.get('permissions-policy');
    assert.ok(policy.includes('microphone=(self)'), `expected microphone=(self) in ${policy}`);
    assert.equal(policy.includes('microphone=()'), false);
    assert.equal(page.headers.get('content-security-policy').includes("connect-src 'self'"), true);

    // Every new API route requires authorization.
    assert.equal((await rawRequest(base, '/api/bots/alpha/voice/controls')).status, 401);
    assert.equal((await rawRequest(base, '/api/bots/alpha/voice/controls', jsonOptions('PATCH', { sensitivity: 'low' }))).status, 401);
    assert.equal((await rawRequest(base, '/api/bots/alpha/voice/tts', jsonOptions('POST', { text: 'hi' }))).status, 401);
    assert.equal((await rawRequest(base, '/api/bots/alpha/voice/relay')).status, 401);

    // Cross-origin state changes are rejected even with a valid control token.
    const crossOrigin = await rawRequest(base, '/api/bots/alpha/voice/controls', jsonOptions('PATCH', { sensitivity: 'low' }, {
        'X-Control-Token': CONTROL_TOKEN,
        Origin: 'http://evil.example'
    }));
    assert.equal(crossOrigin.status, 403);

    // Fleet snapshot advertises Phase 3 metadata and per-bot state.
    const fleet = await rawRequest(base, '/api/bots', control);
    assert.equal(fleet.status, 200);
    assert.deepEqual(fleet.json.ttsVoices.map(voice => voice.id), [
        'ta-IN-PallaviNeural',
        'ta-IN-ValluvarNeural',
        'en-IN-NeerjaNeural',
        'en-IN-PrabhatNeural'
    ]);
    assert.deepEqual(fleet.json.muteSensitivities, ['low', 'medium', 'high']);
    for (const bot of fleet.json.bots) {
        assert.deepEqual(bot.voiceControls, {
            autoJoin: { enabled: false, guildId: null },
            autoMute: { enabled: false, sensitivity: 'medium' }
        });
        assert.deepEqual(bot.voiceRuntime, { relayActive: false, ttsPlaying: false });
        assert.equal(bot.voice.status, 'idle');
    }
    assertNoSecrets(fleet.text);

    // Defaults can be read per bot.
    const initialControls = await rawRequest(base, '/api/bots/alpha/voice/controls', control);
    assert.equal(initialControls.status, 200);
    assert.deepEqual(initialControls.json.voiceControls, {
        autoJoin: { enabled: false, guildId: null },
        autoMute: { enabled: false, sensitivity: 'medium' }
    });
    assert.equal((await rawRequest(base, '/api/bots/ghost/voice/controls', control)).status, 404);

    // Validation and error mapping for PATCH /voice/controls.
    const invalidPatches = [
        [{ sensitivity: 'extreme' }, 400, 'VALIDATION_ERROR'],
        [{ autoJoin: 'yes' }, 400, 'VALIDATION_ERROR'],
        [{ autoMute: 1 }, 400, 'VALIDATION_ERROR'],
        [{ autoJoinGuildId: 'abc' }, 400, 'VALIDATION_ERROR'],
        [{ bogus: true }, 400, 'VALIDATION_ERROR'],
        [{}, 400, 'VALIDATION_ERROR'],
        [{ autoJoin: true }, 400, 'VALIDATION_ERROR'] // no known server yet -> autoJoinGuildId required
    ];
    for (const [body, status, code] of invalidPatches) {
        const result = await rawRequest(base, '/api/bots/alpha/voice/controls', jsonOptions('PATCH', body, control.headers));
        assert.equal(result.status, status, `body ${JSON.stringify(body)}`);
        assert.equal(result.json.code, code, `body ${JSON.stringify(body)}`);
    }
    const wrongType = await rawRequest(base, '/api/bots/alpha/voice/controls', {
        method: 'PATCH',
        headers: { ...control.headers, 'Content-Type': 'text/plain' },
        body: '{}'
    });
    assert.equal(wrongType.status, 415);
    assert.equal((await rawRequest(base, '/api/bots/alpha/voice/controls', { method: 'POST', headers: control.headers })).status, 405);
    assert.equal((await rawRequest(base, '/api/bots/ghost/voice/controls', jsonOptions('PATCH', { sensitivity: 'low' }, control.headers))).status, 404);

    // Save alpha's settings: auto-join the guild where alice is waiting + auto-mute.
    const saved = await rawRequest(base, '/api/bots/alpha/voice/controls', jsonOptions('PATCH', {
        autoJoin: true,
        autoJoinGuildId: GUILD_A,
        autoMute: true,
        sensitivity: 'high'
    }, control.headers));
    assert.equal(saved.status, 200);
    assert.equal(saved.json.ok, true);
    assert.equal(saved.json.action, 'voice-controls');
    assert.deepEqual(saved.json.voiceControls, {
        autoJoin: { enabled: true, guildId: GUILD_A },
        autoMute: { enabled: true, sensitivity: 'high' }
    });
    assert.deepEqual(saved.json.bot.voiceControls, saved.json.voiceControls);
    assertNoSecrets(saved.text);

    // Auto-Join immediately catches up with alice waiting in General Lounge.
    await waitFor(async () => {
        const snapshot = await rawRequest(base, '/api/bots/alpha', control);
        return snapshot.json.bot.voice.status === 'connected';
    }, { message: 'auto-join triggered by settings update' });
    assert.equal(fakeVoice.joinCalls.length, 1);
    assert.equal(fakeVoice.joinCalls[0].guildId, GUILD_A);
    assert.equal(fakeVoice.joinCalls[0].channelId, CH_A_LOUNGE);
    assert.equal(fakeVoice.joinCalls[0].selfDeaf, false);
    assert.equal(fakeVoice.joinCalls[0].selfMute, false);
    assert.equal(fakeVoice.joinCalls[0].group, 'alpha');

    // Auto-Mute subscribed to the human already in the channel.
    const connection = fakeVoice.connections[0];
    assert.equal(connection.receiver.streams.has('111'), true);

    // Settings persisted to disk per bot, without overwriting Phase 2 fields.
    const onDisk = JSON.parse(fs.readFileSync(path.join(dataDir, 'bot-settings.json'), 'utf8'));
    assert.deepEqual(onDisk.voiceControls.alpha, {
        autoJoin: { enabled: true, guildId: GUILD_A },
        autoMute: { enabled: true, sensitivity: 'high' }
    });
    assert.equal(onDisk.voiceControls.beta, undefined);

    // Beta is independent: its sensitivity change leaves alpha alone.
    const betaSaved = await rawRequest(base, '/api/bots/beta/voice/controls', jsonOptions('PATCH', {
        autoMute: true,
        sensitivity: 'low'
    }, control.headers));
    assert.equal(betaSaved.status, 200);
    assert.deepEqual(betaSaved.json.voiceControls, {
        autoJoin: { enabled: false, guildId: null },
        autoMute: { enabled: true, sensitivity: 'low' }
    });
    const alphaControls = await rawRequest(base, '/api/bots/alpha/voice/controls', control);
    assert.equal(alphaControls.json.voiceControls.autoMute.sensitivity, 'high');
    const betaControls = await rawRequest(base, '/api/bots/beta/voice/controls', control);
    assert.deepEqual(betaControls.json.voiceControls, betaSaved.json.voiceControls);

    // TTS input validation and error mapping.
    const ttsValidation = [
        [{}, 400],
        [{ text: '' }, 400],
        [{ text: '   ' }, 400],
        [{ text: 'hello', voice: 'xx-XX-UnknownNeural' }, 400],
        [{ text: 'x'.repeat(501) }, 400]
    ];
    for (const [body, status] of ttsValidation) {
        const result = await rawRequest(base, '/api/bots/alpha/voice/tts', jsonOptions('POST', body, control.headers));
        assert.equal(result.status, status, `body ${JSON.stringify(body).slice(0, 80)}`);
        assert.equal(result.json.code, 'VALIDATION_ERROR');
    }
    assert.equal(ttsService.calls.length, 0);
    const ttsWrongType = await rawRequest(base, '/api/bots/alpha/voice/tts', {
        method: 'POST',
        headers: { ...control.headers, 'Content-Type': 'text/plain' },
        body: 'hello'
    });
    assert.equal(ttsWrongType.status, 415);
    assert.equal((await rawRequest(base, '/api/bots/alpha/voice/tts', control)).status, 405);
    assert.equal((await rawRequest(base, '/api/bots/ghost/voice/tts', jsonOptions('POST', { text: 'hi' }, control.headers))).status, 404);

    // Beta is running but not connected to a voice channel.
    const betaTts = await rawRequest(base, '/api/bots/beta/voice/tts', jsonOptions('POST', { text: 'Hello' }, control.headers));
    assert.equal(betaTts.status, 409);
    assert.equal(betaTts.json.code, 'VOICE_NOT_CONNECTED');
    assert.equal(ttsService.calls.length, 0);

    // Alpha plays synthesized audio into its active voice channel.
    const spoken = await rawRequest(base, '/api/bots/alpha/voice/tts', jsonOptions('POST', {
        text: 'Vanakkam <alpha> & beta',
        voice: 'ta-IN-ValluvarNeural'
    }, control.headers));
    assert.equal(spoken.status, 200);
    assert.equal(spoken.json.ok, true);
    assert.equal(spoken.json.action, 'voice-tts');
    assert.equal(spoken.json.voice, 'ta-IN-ValluvarNeural');
    assert.equal(spoken.json.text, 'Vanakkam <alpha> & beta');
    assert.equal(spoken.json.bot.voiceRuntime.ttsPlaying, true);
    assert.deepEqual(ttsService.calls, [{ text: 'Vanakkam <alpha> & beta', voice: 'ta-IN-ValluvarNeural' }]);
    const firstTtsResource = fakeVoice.resources[fakeVoice.resources.length - 1];
    assert.equal(firstTtsResource.options.inputType, 'arbitrary');
    assert.equal(firstTtsResource.input, ttsService.streams[0]);
    assertNoSecrets(spoken.text);

    // A second TTS request is accepted (it replaces the first playback).
    const spokenAgain = await rawRequest(base, '/api/bots/alpha/voice/tts', jsonOptions('POST', { text: 'Second line' }, control.headers));
    assert.equal(spokenAgain.status, 200);
    assert.equal(spokenAgain.json.voice, 'ta-IN-PallaviNeural');
    assert.deepEqual(ttsService.calls[1], { text: 'Second line', voice: 'ta-IN-PallaviNeural' });
    assert.equal(ttsService.closedCount, 1, 'the replaced TTS handle is closed');

    // Natural end of playback clears the runtime flag.
    fakeVoice.finishPlayback();
    await waitFor(async () => {
        const snapshot = await rawRequest(base, '/api/bots/alpha', control);
        return snapshot.json.bot.voiceRuntime.ttsPlaying === false;
    }, { message: 'tts playback completion' });
    assert.equal(ttsService.closedCount, 2);
    assert.equal((await rawRequest(base, '/api/bots/alpha', control)).json.bot.voice.status, 'connected');

    // Engine failure maps to 502 TTS_ERROR without leaking internals.
    ttsService.failNext = new Error('edge socket closed');
    const failed = await rawRequest(base, '/api/bots/alpha/voice/tts', jsonOptions('POST', { text: 'Will fail' }, control.headers));
    assert.equal(failed.status, 502);
    assert.equal(failed.json.code, 'TTS_ERROR');
    assert.match(failed.json.error, /edge socket closed/);
    assertNoSecrets(failed.text);

    // Relay status endpoint reports idle for both bots.
    const relayStatus = await rawRequest(base, '/api/bots/alpha/voice/relay', control);
    assert.equal(relayStatus.status, 200);
    assert.deepEqual(relayStatus.json.relay, { active: false, botId: 'alpha' });
    assert.equal((await rawRequest(base, '/api/bots/beta/voice/relay', control)).json.relay.active, false);
});

// ---------------------------------------------------------------------------
// Live Voice Relay over WebSocket
// ---------------------------------------------------------------------------

test('Live Voice Relay WebSocket enforces auth/origin and streams PCM into the active call', async (t) => {
    const ctx = await makeApp(t, { CONTROL_TOKEN });
    const { app, base, wsBase, fakeVoice } = ctx;
    await app.startBots();
    const control = { headers: { 'X-Control-Token': CONTROL_TOKEN } };
    const licenseCookie = await getLicenseCookie(base);

    // Alpha connects to its voice channel; beta stays idle.
    const joined = await rawRequest(base, '/api/bots/alpha/voice/join', jsonOptions('POST', {
        guildId: GUILD_A,
        channelId: CH_A_LOUNGE
    }, control.headers));
    assert.equal(joined.status, 200);
    assert.equal(joined.json.bot.voice.status, 'connected');
    assert.equal(fakeVoice.joinCalls.length, 1);

    // --- upgrade rejections -------------------------------------------------
    await expectWsStatus(`${wsBase}?bot=alpha`, {}, 401); // no cookie/header
    await expectWsStatus(`${wsBase}?bot=alpha&token=${CONTROL_TOKEN}`, {}, 401); // query token is ignored
    await expectWsStatus(`${wsBase}?bot=alpha`, {
        headers: { Cookie: licenseCookie, Origin: 'http://evil.example' }
    }, 403);
    await expectWsStatus(`${wsBase}?bot=alpha`, {
        headers: { Cookie: licenseCookie, 'Sec-Fetch-Site': 'cross-site' }
    }, 403);
    await expectWsStatus(`${wsBase}`, { headers: { Cookie: licenseCookie } }, 400); // missing bot
    await expectWsStatus(`${wsBase}?bot=ghost`, { headers: { Cookie: licenseCookie } }, 404);
    await expectWsStatus(`${wsBase}?bot=beta`, { headers: { Cookie: licenseCookie } }, 409); // idle bot
    await expectWsStatus(`ws://127.0.0.1:${app.port}/ws/other?bot=alpha`, { headers: { Cookie: licenseCookie } }, 404);
    assert.equal(fakeVoice.players.length, 0, 'rejected upgrades never start playback');

    // --- browser-style cookie session --------------------------------------
    const session = await openRelay(`${wsBase}?bot=alpha`, { headers: { Cookie: licenseCookie } });
    const ready = await session.waitMessage((message) => message.type === 'ready');
    assert.equal(ready.botId, 'alpha');
    assert.equal(ready.voice.channelId, CH_A_LOUNGE);
    assert.equal(ready.voice.status, 'connected');

    const relayResource = fakeVoice.resources[fakeVoice.resources.length - 1];
    assert.equal(relayResource.options.inputType, 'raw');
    const player = fakeVoice.players[fakeVoice.players.length - 1];
    assert.equal(player.behaviors.maxMissedFrames, 250);
    assert.equal(player.behaviors.noSubscriber, 'pause');
    const received = [];
    relayResource.input.on('data', chunk => received.push(chunk));

    // Send raw mono s16le PCM frames like the browser mic stream.
    session.sendBinary(makePcm([1000, -1000, 3000, -3000]));
    const relayActive = await waitFor(async () => {
        const status = await rawRequest(base, '/api/bots/alpha/voice/relay', control);
        return status.json.relay.active && status.json.relay.frames >= 1 ? status.json.relay : false;
    }, { message: 'relay frames received' });
    assert.equal(relayActive.bytes, 8);
    assert.equal(relayActive.droppedChunks, 0);
    assert.equal(typeof relayActive.startedAt, 'string');
    assert.equal((await rawRequest(base, '/api/bots/alpha', control)).json.bot.voiceRuntime.relayActive, true);

    // Backend duplicates mono samples into stereo for Discord.
    await waitFor(() => Buffer.concat(received).length >= 16, { message: 'stereo PCM output' });
    const output = Buffer.concat(received);
    const samples = [];
    for (let i = 0; i + 1 < output.length; i += 2) samples.push(output.readInt16LE(i));
    assert.deepEqual(samples.slice(0, 8), [1000, 1000, -1000, -1000, 3000, 3000, -3000, -3000]);

    // Non-binary control frames: ping/pong, malformed JSON ignored, other types ignored.
    session.sendText('{not valid json');
    session.sendJson({ type: 'hello' });
    session.sendJson({ type: 'ping' });
    const pong = await session.waitMessage(message => message.type === 'pong');
    assert.equal(pong.type, 'pong');

    // Clean stop from the client: stopped notice, close frame, playback released.
    session.sendJson({ type: 'stop' });
    const stopped = await session.waitMessage(message => message.type === 'stopped');
    assert.equal(stopped.botId, 'alpha');
    assert.equal(stopped.reason, 'client-stop');
    const closeInfo = await session.waitClose();
    assert.equal(closeInfo.code, 1000);
    assert.equal(player.stopped.includes(true), true);
    await waitFor(async () => {
        const status = await rawRequest(base, '/api/bots/alpha/voice/relay', control);
        return status.json.relay.active === false;
    }, { message: 'relay stopped' });
    assert.equal((await rawRequest(base, '/api/bots/alpha', control)).json.bot.voiceRuntime.relayActive, false);

    // --- abrupt disconnect cleans up the relay -----------------------------
    const second = await openRelay(`${wsBase}?bot=alpha`, { headers: { 'X-Control-Token': CONTROL_TOKEN } });
    await second.waitMessage(message => message.type === 'ready');
    second.sendBinary(makePcm([500, -500]));
    await waitFor(async () => {
        const status = await rawRequest(base, '/api/bots/alpha/voice/relay', control);
        return status.json.relay.active && status.json.relay.frames >= 1;
    }, { message: 'second relay active' });
    second.terminate();
    await waitFor(async () => {
        const status = await rawRequest(base, '/api/bots/alpha/voice/relay', control);
        return status.json.relay.active === false;
    }, { message: 'relay cleanup after client disconnect' });

    // --- TTS replaces a live relay and closes its socket --------------------
    const third = await openRelay(`${wsBase}?bot=alpha`, { headers: { Cookie: licenseCookie } });
    await third.waitMessage(message => message.type === 'ready');
    const spoken = await rawRequest(base, '/api/bots/alpha/voice/tts', jsonOptions('POST', { text: 'Relay replaced' }, control.headers));
    assert.equal(spoken.status, 200);
    const thirdStopped = await third.waitMessage(message => message.type === 'stopped');
    assert.equal(thirdStopped.reason, 'replaced-by-tts');
    assert.equal((await third.waitClose()).code, 1000);
    assert.equal((await rawRequest(base, '/api/bots/alpha/voice/relay', control)).json.relay.active, false);
    assert.equal((await rawRequest(base, '/api/bots/alpha', control)).json.bot.voiceRuntime.ttsPlaying, true);
    fakeVoice.finishPlayback();
    await waitFor(async () => {
        const snapshot = await rawRequest(base, '/api/bots/alpha', control);
        return snapshot.json.bot.voiceRuntime.ttsPlaying === false;
    }, { message: 'tts finished' });

    // --- leaving the voice channel ends the relay ---------------------------
    const fourth = await openRelay(`${wsBase}?bot=alpha`, { headers: { Cookie: licenseCookie } });
    await fourth.waitMessage(message => message.type === 'ready');
    fourth.sendBinary(makePcm([100, 100]));
    const left = await rawRequest(base, '/api/bots/alpha/voice/leave', { method: 'POST', headers: control.headers });
    assert.equal(left.status, 200);
    assert.equal(left.json.bot.voice.status, 'idle');
    const fourthStopped = await fourth.waitMessage(message => message.type === 'stopped');
    assert.equal(fourthStopped.reason, 'leave-voice');
    assert.equal((await fourth.waitClose()).code, 1000);
    assert.equal((await rawRequest(base, '/api/bots/alpha/voice/relay', control)).json.relay.active, false);

    // Once the bot is no longer connected, upgrades are refused again.
    await expectWsStatus(`${wsBase}?bot=alpha`, { headers: { Cookie: licenseCookie } }, 409);
});
