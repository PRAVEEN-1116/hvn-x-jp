'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');

const { loadConfig } = require('../src/config');
const { createLogger } = require('../src/logger');
const { BotInstance } = require('../src/botInstance');
const { MultiBotEngine } = require('../src/engine');
const { AUTO_MUTE_REASON } = require('../src/voiceTools');
const {
    createFakeFactory,
    createFakeVoiceLibrary,
    simulateVoiceState,
    ensureVoiceMember,
    getVoiceMuteCalls,
    waitFor,
    sleep
} = require('./helpers/fakes');

const TOKEN = 'alpha-token-0123456789abcdef';

const GUILD_C = '100000000000000011';
const CH_LOUNGE = '200000000000000011';
const CH_STAGE = '200000000000000012';
const GUILD_D = '100000000000000012';
const CH_D_VOICE = '200000000000000013';

function makePcm(samples) {
    const int16 = new Int16Array(samples.length);
    for (let i = 0; i < samples.length; i += 1) int16[i] = samples[i];
    return Buffer.from(int16.buffer, int16.byteOffset, int16.byteLength);
}

function constantPcm(value, sampleCount = 960) {
    return makePcm(new Array(sampleCount).fill(value));
}

function makeGuilds({ loungeMembers = [], stageMembers = [] } = {}) {
    return {
        [GUILD_C]: {
            name: 'Phase Three HQ',
            memberCount: 99,
            channels: [
                { id: CH_LOUNGE, name: 'Lounge', type: 2, members: loungeMembers },
                { id: CH_STAGE, name: 'Stage', type: 13, members: stageMembers }
            ]
        },
        [GUILD_D]: {
            name: 'Quiet Server',
            memberCount: 5,
            channels: [
                { id: CH_D_VOICE, name: 'Quiet VC', type: 2, members: 0 }
            ]
        }
    };
}

function createFakeTtsService() {
    const service = {
        calls: [],
        failNext: null,
        returnNull: false,
        closedCount: 0,
        lastStream: null,
        async synthesize(request) {
            service.calls.push({ ...request });
            if (service.failNext) {
                const error = service.failNext;
                service.failNext = null;
                throw error;
            }
            if (service.returnNull) return null;
            const stream = new PassThrough();
            service.lastStream = stream;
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

function setupBot(t, options = {}) {
    const env = {
        BOTS: 'alpha',
        BOT_ALPHA_TOKEN: TOKEN,
        BOT_ALPHA_NAME: 'Alpha',
        RESTART_LIMIT: '3',
        RESTART_BASE_MS: '5',
        RESTART_MAX_MS: '15',
        RESTART_STABLE_MS: '60000',
        RESTART_JITTER_RATIO: '0',
        LOGIN_TIMEOUT_MS: '200',
        RECONNECT_GRACE_MS: '50',
        ...(options.envExtra || {})
    };
    const config = loadConfig(env);
    const logger = createLogger({ silent: true, bufferSize: 500, secrets: config.secrets });
    const behaviors = options.behaviors || { alpha: { guilds: makeGuilds() } };
    const factory = createFakeFactory(behaviors);
    const fakeVoice = options.fakeVoice || createFakeVoiceLibrary();
    const ttsService = options.ttsService || createFakeTtsService();
    const persisted = options.persisted || [];
    const stored = new Map();
    if (options.initialVoiceControls) stored.set('alpha', options.initialVoiceControls);

    const timers = {
        setTimeout: (fn, ms) => setTimeout(fn, ms),
        clearTimeout: (handle) => clearTimeout(handle),
        now: options.now || Date.now
    };

    const bot = new BotInstance({
        config: config.bots[0],
        logger,
        createClient: factory,
        timers,
        voiceLibrary: fakeVoice.library,
        initialVoice: options.initialVoice || null,
        onVoiceSettingsChange: options.onVoiceSettingsChange || null,
        initialVoiceControls: stored.get('alpha') || null,
        onVoiceControlsChange: options.onVoiceControlsChange || ((id, controls) => {
            persisted.push({ id, controls: JSON.parse(JSON.stringify(controls)) });
        }),
        ttsService: options.ttsService || (options.realTtsService ? null : ttsService),
        audioDecoderFactory: options.audioDecoderFactory || (() => new PassThrough())
    });
    if (options.realTtsService) {
        bot._ttsService = options.realTtsService;
    }

    t.after(async () => {
        try { bot.leaveVoice({ silent: true }); } catch (error) { /* ignore */ }
        try { await bot.stop(); } catch (error) { /* ignore */ }
    });

    return { bot, config, logger, factory, fakeVoice, ttsService, persisted };
}

function clientOf(factory) {
    const client = factory.latest('alpha');
    assert.ok(client, 'expected a fake client for alpha');
    return client;
}

function liveStream(connection, userId) {
    const stream = connection.receiver.streams.get(String(userId));
    assert.ok(stream, `expected a receiver subscription for ${userId}`);
    return stream;
}

// ---------------------------------------------------------------------------
// Voice controls settings
// ---------------------------------------------------------------------------

test('updateVoiceControls validates, persists and applies settings live', async (t) => {
    const { bot, factory, persisted } = setupBot(t, {
        behaviors: { alpha: { guilds: makeGuilds() } }
    });
    await bot.start();

    // Defaults are exposed on the snapshot without a persisted entry.
    assert.deepEqual(bot.snapshot().voiceControls, {
        autoJoin: { enabled: false, guildId: null },
        autoMute: { enabled: false, sensitivity: 'medium' }
    });
    assert.deepEqual(bot.snapshot().voiceRuntime, { relayActive: false, ttsPlaying: false });
    assert.equal(persisted.length, 0);

    // Enabling Auto-Mute alone works without a server.
    let snapshot = bot.updateVoiceControls({ autoMute: true, sensitivity: 'high' });
    assert.deepEqual(snapshot.voiceControls.autoMute, { enabled: true, sensitivity: 'high' });
    assert.equal(persisted.length, 1);
    assert.deepEqual(persisted[0], {
        id: 'alpha',
        controls: {
            autoJoin: { enabled: false, guildId: null },
            autoMute: { enabled: true, sensitivity: 'high' }
        }
    });

    // Enabling Auto-Join without any known server is rejected and not persisted.
    assert.throws(() => bot.updateVoiceControls({ autoJoin: true }), (error) => {
        assert.equal(error.code, 'VALIDATION_ERROR');
        assert.match(error.message, /autoJoinGuildId is required/);
        return true;
    });
    assert.equal(persisted.length, 1);
    assert.equal(bot.getVoiceControls().autoJoin.enabled, false);

    // Loading the server gives Auto-Join a guild to watch.
    await bot.loadServer(GUILD_D);
    snapshot = bot.updateVoiceControls({ autoJoin: true });
    assert.deepEqual(snapshot.voiceControls.autoJoin, { enabled: true, guildId: GUILD_D });
    assert.equal(persisted.length, 2);

    // Invalid settings never reach the persistence callback.
    for (const patch of [
        { sensitivity: 'extreme' },
        { autoJoin: 'yes' },
        { autoMute: 1 },
        { autoJoinGuildId: 'not-a-snowflake' },
        { bogus: true },
        {}
    ]) {
        assert.throws(() => bot.updateVoiceControls(patch), (error) => {
            assert.equal(error.code, 'VALIDATION_ERROR');
            return true;
        });
    }
    assert.equal(persisted.length, 2);

    // Saved VC backup is used as the fallback guild when serverInfo is absent.
    const savedFallback = setupBot(t, {
        initialVoice: { guildId: GUILD_C, channelId: CH_LOUNGE },
        behaviors: { alpha: { guilds: makeGuilds() } }
    });
    await savedFallback.bot.start();
    const withSaved = savedFallback.bot.updateVoiceControls({ autoJoin: true });
    assert.deepEqual(withSaved.voiceControls.autoJoin, { enabled: true, guildId: GUILD_C });

    // Explicit empty guild ID falls back to the known server too.
    const fallback = savedFallback.bot.updateVoiceControls({ autoJoinGuildId: null });
    assert.equal(fallback.voiceControls.autoJoin.guildId, GUILD_C);

    // Once Auto-Join is disabled, the guild ID can be cleared.
    savedFallback.bot.updateVoiceControls({ autoJoin: false, autoJoinGuildId: null });
    assert.deepEqual(savedFallback.bot.getVoiceControls().autoJoin, { enabled: false, guildId: null });

    // Removing Auto-Mute clears any receiver work immediately.
    bot.updateVoiceControls({ autoMute: false });
    assert.equal(bot.getVoiceControls().autoMute.enabled, false);
    assert.equal(factory.latest('alpha').botId, 'alpha');
});

test('updateVoiceControls reports persistence failures without mutating live state', async (t) => {
    const { bot } = setupBot(t, {
        onVoiceControlsChange: () => { throw new Error('disk full'); }
    });
    await bot.start();

    assert.throws(() => bot.updateVoiceControls({ sensitivity: 'low' }), (error) => {
        assert.equal(error.code, 'STORE_ERROR');
        assert.equal(error.statusCode, 500);
        return true;
    });
    assert.deepEqual(bot.getVoiceControls().autoMute, { enabled: false, sensitivity: 'medium' });
});

// ---------------------------------------------------------------------------
// Auto-join / auto-leave watchdog
// ---------------------------------------------------------------------------

test('auto-join stays sticky in an occupied VC, switches only when its own VC empties, and leaves when the guild is empty', async (t) => {
    const { bot, factory, fakeVoice } = setupBot(t, {
        initialVoiceControls: {
            autoJoin: { enabled: true, guildId: GUILD_C },
            autoMute: { enabled: false, sensitivity: 'medium' }
        }
    });
    await bot.start();
    const client = clientOf(factory);
    assert.equal(fakeVoice.joinCalls.length, 0, 'empty channels do not trigger auto-join');

    // A non-bot member joins -> the bot joins with selfDeaf: false, selfMute: false, group: bot id.
    simulateVoiceState(client, { guildId: GUILD_C, channelId: CH_LOUNGE, userId: '111' });
    await waitFor(() => fakeVoice.joinCalls.length === 1, { message: 'auto-join' });
    assert.equal(fakeVoice.joinCalls[0].guildId, GUILD_C);
    assert.equal(fakeVoice.joinCalls[0].channelId, CH_LOUNGE);
    assert.equal(fakeVoice.joinCalls[0].selfDeaf, false);
    assert.equal(fakeVoice.joinCalls[0].selfMute, false);
    assert.equal(fakeVoice.joinCalls[0].group, 'alpha');
    assert.equal(bot.snapshot().voice.status, 'connected');
    assert.equal(bot.snapshot().voice.channelId, CH_LOUNGE);

    // Another member joins the same channel: no second connection.
    simulateVoiceState(client, { guildId: GUILD_C, channelId: CH_LOUNGE, userId: '112' });
    await sleep(20);
    assert.equal(fakeVoice.joinCalls.length, 1);

    // Someone joins another channel (tie 1 vs 1) while 112 is still in LOUNGE:
    // Sticky Occupied VC keeps the bot in LOUNGE instead of chasing STAGE.
    simulateVoiceState(client, { guildId: GUILD_C, channelId: CH_STAGE, userId: '111' });
    await sleep(20);
    assert.equal(fakeVoice.joinCalls.length, 1);
    assert.equal(bot.snapshot().voice.channelId, CH_LOUNGE);

    // The bot ignores its own voiceStateUpdate and bot accounts.
    const ownId = client.user.id;
    const ownMember = ensureVoiceMember(client.guilds.cache.get(GUILD_C), { id: ownId, bot: true });
    simulateVoiceState(client, { guildId: GUILD_C, channelId: CH_LOUNGE, userId: ownMember.id });
    const otherBot = ensureVoiceMember(client.guilds.cache.get(GUILD_C), { id: '900', bot: true });
    simulateVoiceState(client, { guildId: GUILD_C, channelId: CH_LOUNGE, userId: otherBot.id });
    await sleep(20);
    assert.equal(fakeVoice.joinCalls.length, 1);

    // 112 leaves LOUNGE, so the bot's current VC is now empty while 111 is in
    // STAGE -> only now does it switch to the populated occupied channel.
    simulateVoiceState(client, { guildId: GUILD_C, channelId: null, userId: '112' });
    await waitFor(() => fakeVoice.joinCalls.length === 2, { message: 'switch after own VC empties' });
    assert.equal(fakeVoice.joinCalls[1].channelId, CH_STAGE);
    assert.equal(fakeVoice.joinCalls[1].group, 'alpha');
    assert.equal(fakeVoice.connections[0].destroyed, true);
    assert.equal(bot.snapshot().voice.channelId, CH_STAGE);

    // A user joining a different guild / channel is not watched.
    simulateVoiceState(client, { guildId: GUILD_D, channelId: CH_D_VOICE, userId: '555' });
    await sleep(20);
    assert.equal(fakeVoice.joinCalls.length, 2);

    // The last human in the guild leaves -> now (and only now) auto-leave.
    simulateVoiceState(client, { guildId: GUILD_C, channelId: null, userId: '111' });
    await waitFor(() => bot.snapshot().voice.status === 'idle', { message: 'auto-leave when guild has no humans' });
    assert.equal(fakeVoice.connections[1].destroyed, true);
    assert.equal(fakeVoice.joinCalls.length, 2);
    assert.equal(bot.snapshot().voice.channelId, null);

    // Someone joins LOUNGE again -> auto-join resumes.
    simulateVoiceState(client, { guildId: GUILD_C, channelId: CH_LOUNGE, userId: '222' });
    await waitFor(() => fakeVoice.joinCalls.length === 3, { message: 're-join' });
    assert.equal(fakeVoice.joinCalls[2].channelId, CH_LOUNGE);

    // Disabling Auto-Join stops the watchdog and leaves the current VC alone.
    bot.updateVoiceControls({ autoJoin: false });
    simulateVoiceState(client, { guildId: GUILD_C, channelId: CH_STAGE, userId: '223' });
    await sleep(20);
    assert.equal(fakeVoice.joinCalls.length, 3);
    assert.equal(bot.snapshot().voice.channelId, CH_LOUNGE);
});

test('auto-switch picks the most populated non-bot VC when the current VC becomes empty', async (t) => {
    const { bot, factory, fakeVoice } = setupBot(t, {
        behaviors: {
            alpha: {
                guilds: makeGuilds({
                    loungeMembers: [
                        { id: '111', username: 'alice' },
                        { id: '112', username: 'bob' }
                    ],
                    stageMembers: [{ id: '121', username: 'carol' }]
                })
            }
        },
        initialVoiceControls: {
            autoJoin: { enabled: true, guildId: GUILD_C },
            autoMute: { enabled: false, sensitivity: 'medium' }
        }
    });
    await bot.start();
    const client = clientOf(factory);

    // Catch-up picks the channel with the most non-bot members (LOUNGE: 2 vs STAGE: 1).
    await waitFor(() => fakeVoice.joinCalls.length === 1, { message: 'catch-up join' });
    assert.equal(fakeVoice.joinCalls[0].channelId, CH_LOUNGE);

    // LOUNGE drops to 1 human while STAGE has 1 -> tie keeps the current channel.
    simulateVoiceState(client, { guildId: GUILD_C, channelId: null, userId: '111' });
    await sleep(20);
    assert.equal(fakeVoice.joinCalls.length, 1);
    assert.equal(bot.snapshot().voice.channelId, CH_LOUNGE);

    // LOUNGE becomes empty (only bots remain) while STAGE still has a human -> move to STAGE.
    simulateVoiceState(client, { guildId: GUILD_C, channelId: null, userId: '112' });
    await waitFor(() => fakeVoice.joinCalls.length === 2, { message: 'switch to populated VC' });
    assert.equal(fakeVoice.joinCalls[1].channelId, CH_STAGE);
    assert.equal(fakeVoice.connections[0].destroyed, true);
    assert.equal(bot.snapshot().voice.status, 'connected');
    assert.equal(bot.snapshot().voice.channelId, CH_STAGE);

    // Only when STAGE is also empty (no non-bot members in any guild VC) does the bot leave.
    simulateVoiceState(client, { guildId: GUILD_C, channelId: null, userId: '121' });
    await waitFor(() => bot.snapshot().voice.status === 'idle', { message: 'leave after all VCs empty' });
    assert.equal(fakeVoice.connections[1].destroyed, true);
    assert.equal(fakeVoice.joinCalls.length, 2);
});

test('auto-join catch-up picks the most populated VC, not just the first cached channel', async (t) => {
    const { bot, fakeVoice } = setupBot(t, {
        behaviors: {
            alpha: {
                guilds: makeGuilds({
                    loungeMembers: [{ id: '111', username: 'alice' }],
                    stageMembers: [
                        { id: '121', username: 'carol' },
                        { id: '122', username: 'dave' }
                    ]
                })
            }
        },
        initialVoiceControls: {
            autoJoin: { enabled: true, guildId: GUILD_C },
            autoMute: { enabled: false, sensitivity: 'medium' }
        }
    });
    await bot.start();

    await waitFor(() => fakeVoice.joinCalls.length === 1, { message: 'catch-up join' });
    assert.equal(fakeVoice.joinCalls[0].channelId, CH_STAGE);
    assert.equal(fakeVoice.joinCalls[0].group, 'alpha');
});

test('auto-leave waits while any human remains in the channel', async (t) => {
    const { bot, factory, fakeVoice } = setupBot(t, {
        initialVoiceControls: {
            autoJoin: { enabled: true, guildId: GUILD_C },
            autoMute: { enabled: false, sensitivity: 'medium' }
        }
    });
    await bot.start();
    const client = clientOf(factory);

    simulateVoiceState(client, { guildId: GUILD_C, channelId: CH_LOUNGE, userId: '111' });
    await waitFor(() => fakeVoice.joinCalls.length === 1);
    simulateVoiceState(client, { guildId: GUILD_C, channelId: CH_LOUNGE, userId: '112' });

    const guild = client.guilds.cache.get(GUILD_C);
    // A bot member alone in the channel does not count as an audience.
    simulateVoiceState(client, { guildId: GUILD_C, channelId: CH_LOUNGE, userId: ensureVoiceMember(guild, { id: '901', bot: true }).id });

    simulateVoiceState(client, { guildId: GUILD_C, channelId: null, userId: '111' });
    await sleep(20);
    assert.equal(bot.snapshot().voice.status, 'connected', 'one human still in channel');

    simulateVoiceState(client, { guildId: GUILD_C, channelId: null, userId: '112' });
    await waitFor(() => bot.snapshot().voice.status === 'idle', { message: 'auto-leave after last human' });
    assert.equal(fakeVoice.connections[0].destroyed, true);
});

test('auto-join catches up with members already waiting when the bot becomes ready', async (t) => {
    const { bot, fakeVoice } = setupBot(t, {
        behaviors: {
            alpha: {
                guilds: makeGuilds({
                    loungeMembers: [
                        { id: '111', username: 'alice' },
                        { id: '902', username: 'other_bot', bot: true }
                    ]
                })
            }
        },
        initialVoiceControls: {
            autoJoin: { enabled: true, guildId: GUILD_C },
            autoMute: { enabled: true, sensitivity: 'medium' }
        }
    });
    await bot.start();

    await waitFor(() => fakeVoice.joinCalls.length === 1, { message: 'catch-up auto-join' });
    assert.equal(fakeVoice.joinCalls[0].channelId, CH_LOUNGE);
    assert.equal(fakeVoice.joinCalls[0].selfDeaf, false);

    // Auto-Mute was already on, so the human gets a receiver subscription.
    const connection = fakeVoice.connections[0];
    assert.equal(connection.receiver.streams.has('111'), true);
    assert.equal(connection.receiver.streams.has('902'), false);
});

// ---------------------------------------------------------------------------
// Auto loud-mic / bass / echo mute
// ---------------------------------------------------------------------------

test('auto-mute server-mutes a sustained loud speaker once and never auto-unmutes', async (t) => {
    let now = 1000000;
    const { bot, factory, fakeVoice } = setupBot(t, {
        now: () => now,
        behaviors: {
            alpha: {
                guilds: makeGuilds({
                    loungeMembers: [
                        { id: '111', username: 'alice' },
                        { id: '902', username: 'other_bot', bot: true }
                    ]
                })
            }
        }
    });
    await bot.start();
    const client = clientOf(factory);

    bot.updateVoiceControls({ autoMute: true, sensitivity: 'medium' });
    await bot.joinVoice({ guildId: GUILD_C, channelId: CH_LOUNGE });

    const connection = fakeVoice.connections[0];
    const stream = liveStream(connection, '111');
    assert.deepEqual(stream.options, { end: { behavior: 1, duration: 1000 } });
    assert.equal(connection.receiver.streams.has('902'), false, 'bots are never tracked');

    // Quiet audio and short loud bursts do not mute anybody.
    const loud = constantPcm(20000);
    const quiet = constantPcm(1000);
    stream.write(quiet);
    stream.write(loud);
    now += 300;
    stream.write(loud);
    now += 300;
    stream.write(quiet);
    now += 10;
    stream.write(loud);
    now += 500;
    stream.write(loud);
    await sleep(15);
    assert.deepEqual(getVoiceMuteCalls(client, GUILD_C), []);

    // Continuously loud for >= 1s triggers exactly one server mute.
    for (let i = 0; i < 4; i += 1) {
        now += 250;
        stream.write(loud);
    }
    await waitFor(() => getVoiceMuteCalls(client, GUILD_C).length === 1, { message: 'auto-mute call' });
    const muteCalls = getVoiceMuteCalls(client, GUILD_C);
    assert.deepEqual(muteCalls, [{ userId: '111', mute: true, reason: AUTO_MUTE_REASON }]);
    assert.equal(client.guilds.cache.get(GUILD_C).members.cache.get('111').voice.serverMute, true);

    // Further loud chunks and stream activity never produce an unmute.
    for (let i = 0; i < 6; i += 1) {
        now += 250;
        stream.write(loud);
    }
    stream.write(quiet);
    stream.end();
    await sleep(30);
    assert.equal(muteCalls.every(call => call.mute === true), true);
    assert.equal(muteCalls.length, 1, 'already-muted member is not muted twice');

    // A member speaking again (already server-muted) still is never unmuted.
    connection.emitSpeaking('111');
    await sleep(30);
    const again = connection.receiver.streams.get('111');
    if (again) {
        for (let i = 0; i < 6; i += 1) {
            now += 250;
            again.write(loud);
        }
    }
    await sleep(20);
    assert.equal(getVoiceMuteCalls(client, GUILD_C).every(call => call.mute === true), true);
});

test('auto-mute sensitivity changes apply live and media streams are cleaned up', async (t) => {
    let now = 2000000;
    const { bot, factory, fakeVoice } = setupBot(t, {
        now: () => now,
        behaviors: { alpha: { guilds: makeGuilds({ loungeMembers: [{ id: '111', username: 'alice' }] }) } }
    });
    await bot.start();
    const client = clientOf(factory);

    bot.updateVoiceControls({ autoMute: true, sensitivity: 'low' });
    await bot.joinVoice({ guildId: GUILD_C, channelId: CH_LOUNGE });
    const connection = fakeVoice.connections[0];
    const stream = liveStream(connection, '111');
    const loudish = constantPcm(12000); // rms ~0.37: below low threshold (0.45), above medium (0.28)

    const feed = (count, stepMs = 250) => {
        for (let i = 0; i < count; i += 1) {
            now += stepMs;
            stream.write(loudish);
        }
    };
    feed(6);
    await sleep(20);
    assert.equal(getVoiceMuteCalls(client, GUILD_C).length, 0, 'low sensitivity ignores moderate audio');

    bot.updateVoiceControls({ sensitivity: 'medium' });
    feed(6);
    await waitFor(() => getVoiceMuteCalls(client, GUILD_C).length === 1, { message: 'mute after sensitivity change' });
    assert.equal(getVoiceMuteCalls(client, GUILD_C)[0].mute, true);

    // Disabling Auto-Mute destroys receiver subscriptions.
    bot.updateVoiceControls({ autoMute: false });
    await waitFor(() => connection.receiver.streams.size === 0, { message: 'subscriptions cleared' });

    // Leaving the channel also tears down auto-mute subscriptions.
    bot.updateVoiceControls({ autoMute: true });
    await bot.joinVoice({ guildId: GUILD_C, channelId: CH_LOUNGE });
    const secondConnection = fakeVoice.connections[fakeVoice.connections.length - 1];
    assert.equal(secondConnection.receiver.streams.has('111'), true);
    bot.leaveVoice();
    assert.equal(secondConnection.receiver.streams.size === 0 || secondConnection.destroyed, true);
    assert.equal(bot._loudListeners.size, 0);
});

test('auto-mute listens for new speakers announced by the receiver and stops on bot stop', async (t) => {
    let now = 3000000;
    const { bot, factory, fakeVoice } = setupBot(t, {
        now: () => now,
        behaviors: { alpha: { guilds: makeGuilds({ loungeMembers: [] }) } }
    });
    await bot.start();
    const client = clientOf(factory);
    const guild = client.guilds.cache.get(GUILD_C);

    bot.updateVoiceControls({ autoMute: true, sensitivity: 'high' });
    await bot.joinVoice({ guildId: GUILD_C, channelId: CH_LOUNGE });
    const connection = fakeVoice.connections[0];
    assert.equal(connection.receiver.streams.size, 0);

    // speaking start arrives before the member is enumerable in channel.members.
    const speaker = ensureVoiceMember(guild, { id: '333', username: 'carol' });
    assert.equal(connection.receiver.streams.size, 0);
    connection.emitSpeaking('333');
    assert.equal(connection.receiver.streams.has('333'), true);
    const stream = connection.receiver.streams.get('333');

    const loud = constantPcm(20000);
    for (let i = 0; i < 6; i += 1) {
        now += 250;
        stream.write(loud);
    }
    await waitFor(() => getVoiceMuteCalls(client, GUILD_C).length === 1, { message: 'mute new speaker' });
    assert.equal(getVoiceMuteCalls(client, GUILD_C)[0].userId, '333');
    assert.equal(getVoiceMuteCalls(client, GUILD_C)[0].mute, true);
    assert.equal(speaker.voice.serverMute, true);

    // A receiver subscriber for a member joining while the bot is live is added too.
    simulateVoiceState(client, { guildId: GUILD_C, channelId: CH_LOUNGE, userId: '334' });
    assert.equal(connection.receiver.streams.has('334'), true);

    // Stopping the bot cleans up listeners and subscriptions.
    await bot.stop();
    assert.equal(bot._loudListeners.size, 0);
    assert.equal(connection.destroyed, true);
    assert.equal(bot.snapshot().voice.status, 'idle');
});

// ---------------------------------------------------------------------------
// Manual TTS
// ---------------------------------------------------------------------------

test('manual TTS requires a running, connected bot and validates input', async (t) => {
    const { bot, fakeVoice } = setupBot(t, { behaviors: { alpha: { guilds: makeGuilds() } } });

    // Not running yet.
    await assert.rejects(() => bot.speakTts({ text: 'Vanakkam' }), error => error.code === 'BOT_NOT_READY' && error.statusCode === 409);

    await bot.start();

    // Invalid payloads are rejected with VALIDATION_ERROR before synthesis.
    for (const payload of [{}, { text: '' }, { text: 'hi', voice: 'xx-XX-NopeNeural' }, { text: 'x'.repeat(501) }]) {
        await assert.rejects(() => bot.speakTts(payload), error => {
            assert.equal(error.code, 'VALIDATION_ERROR');
            assert.equal(error.name, 'VoiceControlError');
            return true;
        });
    }

    // Running but not in a voice channel.
    await assert.rejects(() => bot.speakTts({ text: 'Vanakkam' }), error => {
        assert.equal(error.code, 'VOICE_NOT_CONNECTED');
        assert.equal(error.statusCode, 409);
        return true;
    });
    assert.equal(fakeVoice.joinCalls.length, 0);
});

test('manual TTS synthesizes and plays into the active voice channel', async (t) => {
    const { bot, fakeVoice, ttsService } = setupBot(t, {
        behaviors: { alpha: { guilds: makeGuilds() } }
    });
    await bot.start();
    await bot.joinVoice({ guildId: GUILD_C, channelId: CH_LOUNGE });

    const result = await bot.speakTts({ text: '  Vanakkam <world> & friends  ', voice: 'ta-IN-ValluvarNeural' });
    assert.equal(result.voice, 'ta-IN-ValluvarNeural');
    assert.equal(result.text, 'Vanakkam <world> & friends');
    assert.equal(result.bot.voice.status, 'connected');
    assert.equal(result.bot.voiceRuntime.ttsPlaying, true);
    assert.deepEqual(ttsService.calls, [{ text: 'Vanakkam <world> & friends', voice: 'ta-IN-ValluvarNeural' }]);

    const resource = fakeVoice.resources[0];
    assert.equal(resource.options.inputType, 'arbitrary');
    assert.equal(resource.input, ttsService.lastStream);
    const player = fakeVoice.players[0];
    assert.equal(player.played[0], resource);
    assert.equal(fakeVoice.players.length, 1);
    assert.equal(ttsService.closedCount, 0);

    bot.leaveVoice();
    assert.equal(ttsService.closedCount, 1, 'leaving voice closes the TTS stream/socket');
    assert.equal(bot.snapshot().voiceRuntime.ttsPlaying, false);

    // Default voice is applied when omitted.
    await bot.joinVoice({ guildId: GUILD_C, channelId: CH_LOUNGE });
    const second = await bot.speakTts({ text: 'Default voice' });
    assert.equal(second.voice, 'ta-IN-PallaviNeural');
    assert.equal(bot.snapshot().voiceRuntime.ttsPlaying, true);

    // Natural end of playback resets the runtime flag and closes the TTS handle.
    fakeVoice.finishPlayback();
    await waitFor(() => bot.snapshot().voiceRuntime.ttsPlaying === false, { message: 'tts playback end' });
    assert.equal(ttsService.closedCount, 2);
});

test('manual TTS maps engine failures to TTS_ERROR (502)', async (t) => {
    const { bot, ttsService } = setupBot(t, {
        behaviors: { alpha: { guilds: makeGuilds() } }
    });
    await bot.start();
    await bot.joinVoice({ guildId: GUILD_C, channelId: CH_LOUNGE });

    ttsService.failNext = new Error('edge unreachable');
    await assert.rejects(() => bot.speakTts({ text: 'hello' }), error => {
        assert.equal(error.name, 'VoiceControlError');
        assert.equal(error.code, 'TTS_ERROR');
        assert.equal(error.statusCode, 502);
        assert.match(error.message, /edge unreachable/);
        return true;
    });
    assert.equal(bot.snapshot().voiceRuntime.ttsPlaying, false);

    ttsService.returnNull = true;
    await assert.rejects(() => bot.speakTts({ text: 'hello' }), error => error.code === 'TTS_ERROR' && error.statusCode === 502);
    assert.equal(bot.snapshot().voiceRuntime.ttsPlaying, false);
});

// ---------------------------------------------------------------------------
// Live voice relay
// ---------------------------------------------------------------------------

test('live relay requires a connected bot and streams mono PCM as stereo raw audio', async (t) => {
    const { bot, fakeVoice } = setupBot(t, { behaviors: { alpha: { guilds: makeGuilds() } } });
    await bot.start();

    assert.throws(() => bot.startRelay(), error => error.code === 'VOICE_NOT_CONNECTED' && error.statusCode === 409);
    assert.deepEqual(bot.relayStatus(), { active: false, botId: 'alpha' });

    await bot.joinVoice({ guildId: GUILD_C, channelId: CH_LOUNGE });
    const ended = [];
    const relay = bot.startRelay({ onEnded: (event) => ended.push(event) });

    assert.equal(bot.relayStatus().active, true);
    assert.equal(bot.snapshot().voiceRuntime.relayActive, true);
    const resource = fakeVoice.resources[0];
    assert.equal(resource.options.inputType, 'raw');
    const player = fakeVoice.players[0];
    assert.equal(player.behaviors.maxMissedFrames, 250);
    assert.equal(player.behaviors.noSubscriber, 'pause');
    assert.equal(player.played[0], resource);

    // Mono s16le frames are duplicated into stereo s16le and written to the stream.
    const received = [];
    resource.input.on('data', chunk => received.push(chunk));
    assert.equal(relay.write(makePcm([1000, -1000])), true);
    assert.equal(relay.write(makePcm([2000, -2000])), true);
    assert.equal(relay.write(Buffer.alloc(0)), false);
    assert.equal(relay.write(null), false);
    // Odd trailing byte is ignored; one sample is still forwarded.
    assert.equal(relay.write(Buffer.from([10, 0, 99])), true);

    const output = Buffer.concat(received);
    const samples = [];
    for (let i = 0; i + 1 < output.length; i += 2) samples.push(output.readInt16LE(i));
    assert.deepEqual(samples, [1000, 1000, -1000, -1000, 2000, 2000, -2000, -2000, 10, 10]);

    const status = bot.relayStatus();
    assert.equal(status.active, true);
    assert.equal(status.frames, 3);
    assert.equal(status.bytes, 10);
    assert.equal(typeof status.startedAt, 'string');

    // Stopping the relay ends playback and notifies the caller once.
    relay.close('test-stop');
    assert.deepEqual(ended, [{ reason: 'test-stop', error: null }]);
    assert.equal(bot.relayStatus().active, false);
    assert.equal(bot.snapshot().voiceRuntime.relayActive, false);
    assert.deepEqual(player.stopped, [true]);
    assert.equal(relay.write(makePcm([1])), false);
});

test('a new relay replaces the previous one and natural end or leave clean up', async (t) => {
    const { bot, fakeVoice } = setupBot(t, { behaviors: { alpha: { guilds: makeGuilds() } } });
    await bot.start();
    await bot.joinVoice({ guildId: GUILD_C, channelId: CH_LOUNGE });

    const firstEnded = [];
    bot.startRelay({ onEnded: event => firstEnded.push(event) });

    const secondEnded = [];
    bot.startRelay({ onEnded: event => secondEnded.push(event) });
    assert.deepEqual(firstEnded, [{ reason: 'replaced', error: null }]);
    assert.equal(fakeVoice.players[0].stopped[0], true);
    assert.equal(bot.relayStatus().active, true);
    assert.equal(fakeVoice.resources.length, 2);

    // Natural end (player becomes idle).
    fakeVoice.finishPlayback();
    assert.deepEqual(secondEnded, [{ reason: 'finished', error: null }]);
    assert.equal(bot.relayStatus().active, false);
    assert.equal(bot.snapshot().voiceRuntime.relayActive, false);

    // Leaving the voice channel stops an active relay.
    const thirdEnded = [];
    bot.startRelay({ onEnded: event => thirdEnded.push(event) });
    assert.equal(bot.relayStatus().active, true);
    bot.leaveVoice();
    assert.deepEqual(thirdEnded, [{ reason: 'leave-voice', error: null }]);
    assert.equal(bot.relayStatus().active, false);
    assert.equal(bot.snapshot().voice.status, 'idle');

    // Stopping the bot also stops an active relay.
    await bot.joinVoice({ guildId: GUILD_C, channelId: CH_LOUNGE });
    const fourthEnded = [];
    bot.startRelay({ onEnded: event => fourthEnded.push(event) });
    await bot.stop();
    assert.deepEqual(fourthEnded, [{ reason: 'voice-reset', error: null }]);
    assert.equal(bot.snapshot().voiceRuntime.relayActive, false);
});

test('TTS and live relay replace each other in both directions', async (t) => {
    const { bot, fakeVoice, ttsService } = setupBot(t, {
        behaviors: { alpha: { guilds: makeGuilds() } }
    });
    await bot.start();
    await bot.joinVoice({ guildId: GUILD_C, channelId: CH_LOUNGE });

    // TTS replaces an active relay.
    const relayEnded = [];
    const relay = bot.startRelay({ onEnded: event => relayEnded.push(event) });
    assert.equal(bot.snapshot().voiceRuntime.relayActive, true);
    await bot.speakTts({ text: 'TTS first' });
    assert.deepEqual(relayEnded, [{ reason: 'replaced-by-tts', error: null }]);
    assert.equal(relay.status().active, false);
    assert.equal(bot.snapshot().voiceRuntime.relayActive, false);
    assert.equal(bot.snapshot().voiceRuntime.ttsPlaying, true);
    assert.equal(ttsService.closedCount, 0);

    // A relay replaces active TTS playback.
    const relayEndedAgain = [];
    bot.startRelay({ onEnded: event => relayEndedAgain.push(event) });
    assert.equal(bot.snapshot().voiceRuntime.ttsPlaying, false);
    assert.equal(bot.snapshot().voiceRuntime.relayActive, true);
    assert.equal(ttsService.closedCount, 1, 'replaced TTS stream/socket is closed');
    assert.equal(fakeVoice.players[fakeVoice.players.length - 1].behaviors.maxMissedFrames, 250);
});

// ---------------------------------------------------------------------------
// Multi-bot isolation (same guild + same voice channel)
// ---------------------------------------------------------------------------

test('two bots can join the same guild and voice channel with unique groups and independent connections', async (t) => {
    const env = {
        BOTS: 'alpha,beta',
        BOT_ALPHA_TOKEN: TOKEN,
        BOT_ALPHA_NAME: 'Alpha',
        BOT_BETA_TOKEN: 'beta-token-0123456789abcdef',
        BOT_BETA_NAME: 'Beta',
        STARTUP_STAGGER_MS: '0',
        RESTART_LIMIT: '3',
        RESTART_BASE_MS: '5',
        RESTART_MAX_MS: '15',
        RESTART_STABLE_MS: '60000',
        RESTART_JITTER_RATIO: '0',
        LOGIN_TIMEOUT_MS: '200',
        RECONNECT_GRACE_MS: '50'
    };
    const config = loadConfig(env);
    const logger = createLogger({ silent: true, bufferSize: 500, secrets: config.secrets });
    const fakeVoice = createFakeVoiceLibrary();
    const factory = createFakeFactory({
        alpha: { guilds: makeGuilds() },
        beta: { guilds: makeGuilds() }
    });
    const engine = new MultiBotEngine({
        bots: config.bots,
        logger,
        createClient: factory,
        startupStaggerMs: 0,
        voiceLibrary: fakeVoice.library
    });

    t.after(async () => {
        try { engine.leaveAllVoice(); } catch (error) { /* ignore */ }
        try { await engine.stopAll(); } catch (error) { /* ignore */ }
    });

    await engine.startAll();

    // Both bots join the exact same guild + voice channel.
    await engine.joinBotVoice('alpha', { guildId: GUILD_C, channelId: CH_LOUNGE });
    await engine.joinBotVoice('beta', { guildId: GUILD_C, channelId: CH_LOUNGE });

    assert.equal(fakeVoice.joinCalls.length, 2);
    assert.equal(fakeVoice.joinCalls[0].guildId, GUILD_C);
    assert.equal(fakeVoice.joinCalls[1].guildId, GUILD_C);
    assert.equal(fakeVoice.joinCalls[0].channelId, CH_LOUNGE);
    assert.equal(fakeVoice.joinCalls[1].channelId, CH_LOUNGE);
    assert.equal(fakeVoice.joinCalls[0].group, 'alpha');
    assert.equal(fakeVoice.joinCalls[1].group, 'beta');
    assert.equal(fakeVoice.joinCalls.every(call => call.selfDeaf === false && call.selfMute === false), true);

    assert.equal(fakeVoice.connections.length, 2);
    assert.notEqual(fakeVoice.connections[0], fakeVoice.connections[1]);
    assert.equal(fakeVoice.connections[0].destroyed, false);
    assert.equal(fakeVoice.connections[1].destroyed, false);
    assert.equal(fakeVoice.library.getVoiceConnection(GUILD_C, 'alpha'), fakeVoice.connections[0]);
    assert.equal(fakeVoice.library.getVoiceConnection(GUILD_C, 'beta'), fakeVoice.connections[1]);
    assert.equal(fakeVoice.library.getVoiceConnection(GUILD_C), null, 'no shared default-group connection');

    for (const id of ['alpha', 'beta']) {
        const voice = engine.getBot(id).snapshot().voice;
        assert.equal(voice.status, 'connected');
        assert.equal(voice.guildId, GUILD_C);
        assert.equal(voice.channelId, CH_LOUNGE);
    }

    // Alpha leaving must not disturb beta's independent connection.
    engine.getBot('alpha').leaveVoice();
    assert.equal(fakeVoice.connections[0].destroyed, true);
    assert.equal(fakeVoice.connections[1].destroyed, false);
    assert.equal(engine.getBot('alpha').snapshot().voice.status, 'idle');
    assert.equal(engine.getBot('beta').snapshot().voice.status, 'connected');
    assert.equal(engine.getBot('beta').snapshot().voice.channelId, CH_LOUNGE);
    assert.equal(fakeVoice.library.getVoiceConnection(GUILD_C, 'alpha'), null);
    assert.equal(fakeVoice.library.getVoiceConnection(GUILD_C, 'beta'), fakeVoice.connections[1]);
});
