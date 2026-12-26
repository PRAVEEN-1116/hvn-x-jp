'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { loadConfig } = require('../src/config');
const { createLogger } = require('../src/logger');
const { BotInstance } = require('../src/botInstance');
const { VoiceController, isVoiceChannelType, mapConnectionStatus } = require('../src/voice');
const { createFakeFactory, createFakeVoiceLibrary, waitFor, sleep } = require('./helpers/fakes');

const TOKEN = 'alpha-token-0123456789abcdef';

const GUILD_A = '100000000000000001';
const GUILD_B = '100000000000000002';
const CH_GENERAL = '200000000000000001';
const CH_STAGE = '200000000000000002';
const CH_TEXT = '200000000000000003';
const CH_UNCACHED = '200000000000000004';
const CH_NO_CONNECT = '200000000000000005';

const GUILDS = {
    [GUILD_A]: {
        name: 'Heaven HQ',
        memberCount: 4321,
        channels: [
            { id: CH_GENERAL, name: 'General Lounge', type: 2, members: 7 },
            { id: CH_STAGE, name: 'Town Hall', type: 13, members: 2 },
            { id: CH_TEXT, name: 'general-text', type: 0 },
            { id: CH_UNCACHED, name: 'Uncached Voice', type: 2, cached: false }
        ]
    },
    [GUILD_B]: {
        name: 'Second Server',
        memberCount: 12,
        channels: []
    }
};

const GUILDS_WITH_LOCKED = {
    [GUILD_A]: {
        ...GUILDS[GUILD_A],
        channels: [
            ...GUILDS[GUILD_A].channels,
            { id: CH_NO_CONNECT, name: 'Locked VC', type: 2, members: 1, connect: false }
        ]
    },
    [GUILD_B]: GUILDS[GUILD_B]
};

// ---------------------------------------------------------------------------
// VoiceController
// ---------------------------------------------------------------------------

test('isVoiceChannelType accepts guild voice (2) and stage (13) channels only', () => {
    assert.equal(isVoiceChannelType(2), true);
    assert.equal(isVoiceChannelType(13), true);
    assert.equal(isVoiceChannelType('2'), true);
    assert.equal(isVoiceChannelType(0), false);
    assert.equal(isVoiceChannelType(4), false);
    assert.equal(isVoiceChannelType(5), false);
    assert.equal(isVoiceChannelType(undefined), false);
});

test('mapConnectionStatus translates @discordjs/voice statuses', () => {
    assert.equal(mapConnectionStatus('ready'), 'connected');
    assert.equal(mapConnectionStatus('connecting'), 'connecting');
    assert.equal(mapConnectionStatus('signalling'), 'connecting');
    assert.equal(mapConnectionStatus('disconnected'), 'disconnected');
    assert.equal(mapConnectionStatus('destroyed'), 'idle');
    assert.equal(mapConnectionStatus('unknown'), 'connected');
});

test('VoiceController joins, reports status, replaces same-guild connections and leaves', () => {
    const { library, connections, joinCalls } = createFakeVoiceLibrary({ status: 'ready' });
    const controller = new VoiceController({ library, botId: 'alpha' });
    const adapterA = () => ({});
    const adapterB = () => ({});

    assert.equal(controller.status(GUILD_A), 'idle');
    assert.deepEqual(controller.activeGuildIds, []);
    assert.throws(() => controller.join({ guild: {}, guildId: GUILD_A, channelId: CH_GENERAL }), /voice adapter/);

    const first = controller.join({ guild: { voiceAdapterCreator: adapterA }, guildId: GUILD_A, channelId: CH_GENERAL });
    assert.equal(first.status, 'connected');
    assert.equal(controller.status(GUILD_A), 'connected');
    assert.deepEqual(controller.activeGuildIds, [GUILD_A]);
    assert.equal(joinCalls.length, 1);
    assert.equal(joinCalls[0].guildId, GUILD_A);
    assert.equal(joinCalls[0].channelId, CH_GENERAL);
    assert.equal(joinCalls[0].adapterCreator, adapterA);
    assert.equal(joinCalls[0].selfDeaf, false);
    assert.equal(joinCalls[0].selfMute, false);
    assert.equal(joinCalls[0].group, 'alpha');

    // Second guild is independent.
    controller.join({ guild: { voiceAdapterCreator: adapterB }, guildId: GUILD_B, channelId: CH_STAGE });
    assert.deepEqual(controller.activeGuildIds, [GUILD_A, GUILD_B]);
    assert.equal(connections[1].options.adapterCreator, adapterB);

    // Joining the same guild again destroys the old connection first.
    const replacement = controller.join({ guild: { voiceAdapterCreator: adapterA }, guildId: GUILD_A, channelId: CH_STAGE });
    assert.equal(replacement.status, 'connected');
    assert.equal(connections[0].destroyed, true);
    assert.equal(connections[2].destroyed, false);
    assert.equal(controller.status(GUILD_A), 'connected');
    assert.equal(controller.activeGuildIds.length, 2);

    // Status changes are reflected.
    connections[2].state = { status: 'connecting' };
    assert.equal(controller.status(GUILD_A), 'connecting');
    connections[2].state = { status: 'disconnected' };
    assert.equal(controller.status(GUILD_A), 'disconnected');
    connections[2].state = { status: 'ready' };
    assert.equal(controller.status(GUILD_A), 'connected');

    assert.equal(controller.leave(GUILD_A), true);
    assert.equal(connections[2].destroyed, true);
    assert.equal(controller.status(GUILD_A), 'idle');
    assert.equal(controller.leave(GUILD_A), false);

    assert.equal(controller.leaveAll(), 1);
    assert.equal(connections[1].destroyed, true);
    assert.deepEqual(controller.activeGuildIds, []);
    assert.equal(controller.leaveAll(), 0);
});

test('VoiceController isolates bots in the same guild/VC by group and uses getVoiceConnection(guildId, botId)', () => {
    const fake = createFakeVoiceLibrary({ status: 'ready' });
    const lookupCalls = [];
    const getVoiceConnection = fake.library.getVoiceConnection;
    fake.library.getVoiceConnection = (guildId, group) => {
        lookupCalls.push([guildId, group]);
        return getVoiceConnection(guildId, group);
    };

    const alpha = new VoiceController({ library: fake.library, botId: 'alpha' });
    const beta = new VoiceController({ library: fake.library, botId: 'beta' });
    const guild = { voiceAdapterCreator: () => ({}) };

    alpha.join({ guild, guildId: GUILD_A, channelId: CH_GENERAL });
    beta.join({ guild, guildId: GUILD_A, channelId: CH_GENERAL });

    assert.equal(fake.joinCalls[0].group, 'alpha');
    assert.equal(fake.joinCalls[1].group, 'beta');
    assert.equal(fake.connections.length, 2);
    assert.notEqual(fake.connections[0], fake.connections[1]);
    assert.equal(alpha.getConnection(GUILD_A), fake.connections[0]);
    assert.equal(beta.getConnection(GUILD_A), fake.connections[1]);
    assert.equal(fake.library.getVoiceConnection(GUILD_A, 'alpha'), fake.connections[0]);
    assert.equal(fake.library.getVoiceConnection(GUILD_A, 'beta'), fake.connections[1]);
    assert.ok(lookupCalls.some(([guildId, group]) => guildId === GUILD_A && group === 'alpha'));
    assert.ok(lookupCalls.some(([guildId, group]) => guildId === GUILD_A && group === 'beta'));
    assert.equal(lookupCalls.every(call => call.length === 2 && typeof call[1] === 'string'), true);

    // Destroying alpha's connection leaves beta's connection intact.
    alpha.leave(GUILD_A);
    assert.equal(fake.connections[0].destroyed, true);
    assert.equal(fake.connections[1].destroyed, false);
    assert.equal(alpha.status(GUILD_A), 'idle');
    assert.equal(beta.status(GUILD_A), 'connected');
    assert.equal(beta.leave(GUILD_A), true);
    assert.equal(fake.connections[1].destroyed, true);
    assert.equal(beta.status(GUILD_A), 'idle');
});

test('VoiceController removes connections destroyed externally and survives library errors', () => {
    const { library, connections } = createFakeVoiceLibrary({ status: 'connecting' });
    const controller = new VoiceController({ library });
    const guild = { voiceAdapterCreator: () => ({}) };

    const joining = controller.join({ guild, guildId: GUILD_A, channelId: CH_GENERAL });
    assert.equal(joining.status, 'connecting');
    connections[0].destroy(); // emits Destroyed
    assert.deepEqual(controller.activeGuildIds, []);
    assert.equal(controller.status(GUILD_A), 'idle');

    assert.throws(() => controller.join({ guild: {}, guildId: GUILD_A, channelId: CH_GENERAL }), /voice adapter/);

    const failing = new VoiceController({ library: createFakeVoiceLibrary({ failJoin: new Error('rate limited') }).library });
    assert.throws(() => failing.join({ guild, guildId: GUILD_A, channelId: CH_GENERAL }), /rate limited/);
    assert.deepEqual(failing.activeGuildIds, []);

    const broken = new VoiceController({ library: { joinVoiceChannel: () => null } });
    assert.throws(() => broken.join({ guild, guildId: GUILD_A, channelId: CH_GENERAL }), /usable connection/);
});

test('real @discordjs/voice library loads lazily and exposes joinVoiceChannel', () => {
    const controller = new VoiceController();
    const library = controller._loadLibrary();
    assert.equal(typeof library.joinVoiceChannel, 'function');
    assert.equal(typeof library.VoiceConnectionStatus, 'object');
    assert.equal(controller._loadLibrary(), library);
});

// ---------------------------------------------------------------------------
// BotInstance server + voice controls
// ---------------------------------------------------------------------------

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
    const factory = createFakeFactory(options.behaviors || { alpha: options.alpha || {} });
    const fakeVoice = options.fakeVoice || createFakeVoiceLibrary();
    const bot = new BotInstance({
        config: config.bots[0],
        logger,
        createClient: factory,
        voiceLibrary: options.useRealVoice ? null : fakeVoice.library,
        initialVoice: options.initialVoice || null,
        onVoiceSettingsChange: options.onVoiceSettingsChange || null
    });
    if (!options.useRealVoice) t.after(() => bot.leaveVoice({ silent: true }));
    return { config, logger, factory, bot, ...fakeVoice, fakeVoice };
}

const guildBehavior = { alpha: { guilds: GUILDS } };

async function assertBotError(promiseOrFn, code, statusCode) {
    try {
        const value = typeof promiseOrFn === 'function' ? promiseOrFn() : promiseOrFn;
        if (value && typeof value.then === 'function') await value;
        assert.fail(`expected BotError ${code}`);
    } catch (error) {
        assert.equal(error.code, code, `expected ${code}, got ${error.code}: ${error.message}`);
        if (statusCode !== undefined) assert.equal(error.statusCode, statusCode);
        return error;
    }
}

test('server and voice controls require a running bot', async (t) => {
    const { bot } = setupBot(t, { behaviors: guildBehavior });

    await assertBotError(() => bot.loadServer(GUILD_A), 'BOT_NOT_READY', 409);
    await assertBotError(() => bot.joinVoice({ guildId: GUILD_A, channelId: CH_GENERAL }), 'BOT_NOT_READY', 409);
    assert.equal(bot.snapshot().server, null);
    assert.equal(bot.snapshot().voice.status, 'idle');

    await bot.start();
    await bot.stop();

    await assertBotError(() => bot.loadServer(GUILD_A), 'BOT_NOT_READY', 409);
    await assertBotError(() => bot.joinVoice({ guildId: GUILD_A, channelId: CH_GENERAL }), 'BOT_NOT_READY', 409);
});

test('loadServer returns guild name, member count and cached voice channels for that bot only', async (t) => {
    const { bot, factory, config } = setupBot(t, { behaviors: guildBehavior });
    await bot.start();

    // Fetch fallback: remove the guild from cache and let client.guilds.fetch resolve it.
    const client = factory.latest('alpha');
    client.guilds.cache.delete(GUILD_A);

    const snapshot = await bot.loadServer(GUILD_A);
    assert.ok(snapshot.server);
    assert.equal(snapshot.server.id, GUILD_A);
    assert.equal(snapshot.server.name, 'Heaven HQ');
    assert.equal(snapshot.server.memberCount, 4321);
    assert.ok(!Number.isNaN(Date.parse(snapshot.server.loadedAt)));
    assert.deepEqual(snapshot.server.voiceChannels, [
        { id: CH_GENERAL, name: 'General Lounge', type: 2, members: 7 },
        { id: CH_STAGE, name: 'Town Hall', type: 13, members: 2 }
    ]);
    assert.equal(snapshot.voice.status, 'idle');

    // Second guild can be loaded too; it simply has no voice channels.
    const second = await bot.loadServer(GUILD_B);
    assert.equal(second.server.name, 'Second Server');
    assert.equal(second.server.memberCount, 12);
    assert.deepEqual(second.server.voiceChannels, []);

    // Validation errors never leak or mutate state.
    await assertBotError(() => bot.loadServer('not-a-guild'), 'VALIDATION_ERROR', 400);
    await assertBotError(() => bot.loadServer(''), 'VALIDATION_ERROR', 400);
    await assertBotError(() => bot.loadServer('999999999999999999'), 'GUILD_NOT_FOUND', 404);
    assert.equal(bot.snapshot().server.id, GUILD_B);

    // Snapshot is safe to serialize.
    assert.equal(JSON.stringify(bot.snapshot()).includes(TOKEN), false);
    assert.equal(JSON.stringify(bot.snapshot()).includes(config.controlToken || 'never-present'), false);

    await bot.stop();
});

test('joinVoice connects a loaded voice channel and enforces channel types and guild membership', async (t) => {
    const { bot, factory, joinCalls, connections } = setupBot(t, { behaviors: guildBehavior });
    await bot.start();
    await bot.loadServer(GUILD_A);

    const joined = await bot.joinVoice({ guildId: GUILD_A, channelId: CH_GENERAL });
    assert.equal(joined.voice.status, 'connected');
    assert.equal(joined.voice.guildId, GUILD_A);
    assert.equal(joined.voice.channelId, CH_GENERAL);
    assert.equal(joined.voice.channelName, 'General Lounge');
    assert.equal(joined.voice.guildName, 'Heaven HQ');
    assert.equal(joinCalls.length, 1);
    assert.equal(joinCalls[0].guildId, GUILD_A);
    assert.equal(joinCalls[0].channelId, CH_GENERAL);
    assert.equal(joinCalls[0].adapterCreator, factory.latest('alpha').guilds.cache.get(GUILD_A).voiceAdapterCreator);

    await assertBotError(() => bot.joinVoice({ guildId: GUILD_A, channelId: CH_TEXT }), 'INVALID_CHANNEL_TYPE', 400);
    await assertBotError(() => bot.joinVoice({ guildId: GUILD_A, channelId: '299999999999999999' }), 'CHANNEL_NOT_FOUND', 404);
    await assertBotError(() => bot.joinVoice({ guildId: '999999999999999999', channelId: CH_GENERAL }), 'GUILD_NOT_FOUND', 404);
    await assertBotError(() => bot.joinVoice({ guildId: GUILD_A, channelId: 'bad' }), 'VALIDATION_ERROR', 400);
    assert.equal(connections.length, 1);
    assert.equal(connections[0].destroyed, false, 'failed joins must not drop the active connection');
    assert.equal(bot.snapshot().voice.channelId, CH_GENERAL);

    // Joining again replaces the bot's previous connection (one active VC per bot).
    const moved = await bot.joinVoice({ guildId: GUILD_A, channelId: CH_STAGE });
    assert.equal(moved.voice.channelId, CH_STAGE);
    assert.equal(moved.voice.channelName, 'Town Hall');
    assert.equal(connections.length, 2);
    assert.equal(connections[0].destroyed, true);
    assert.equal(connections[1].destroyed, false);

    // A voice channel missing from the cache is fetched from the guild.
    await bot.loadServer(GUILD_A);
    const fetched = await bot.joinVoice({ guildId: GUILD_A, channelId: CH_UNCACHED });
    assert.equal(fetched.voice.channelId, CH_UNCACHED);
    assert.equal(fetched.voice.channelName, 'Uncached Voice');
    assert.equal(connections[1].destroyed, true);
    assert.equal(connections[2].destroyed, false);

    await bot.stop();
});

test('joinVoice without a guildId resolves the channel via the loaded server or saved backup', async (t) => {
    const loaded = setupBot(t, { behaviors: guildBehavior });
    await loaded.bot.start();
    await loaded.bot.loadServer(GUILD_A);

    const joined = await loaded.bot.joinVoice({ channelId: CH_STAGE });
    assert.equal(joined.voice.guildId, GUILD_A);
    assert.equal(joined.voice.channelName, 'Town Hall');

    // A channel missing from the cache is fetched from the loaded guild.
    const fetched = await loaded.bot.joinVoice({ channelId: CH_UNCACHED });
    assert.equal(fetched.voice.guildId, GUILD_A);
    assert.equal(fetched.voice.channelId, CH_UNCACHED);
    assert.equal(fetched.voice.channelName, 'Uncached Voice');
    await loaded.bot.stop();

    // With a saved backup (no loaded server) joinVoice({}) uses the saved IDs.
    const saved = setupBot(t, {
        behaviors: guildBehavior,
        initialVoice: { guildId: GUILD_A, channelId: CH_GENERAL }
    });
    await saved.bot.start();
    const afterStart = saved.bot.snapshot();
    assert.equal(afterStart.server, null);
    assert.equal(afterStart.voice.savedGuildId, GUILD_A);
    assert.equal(afterStart.voice.savedChannelId, CH_GENERAL);

    const fromBackup = await saved.bot.joinVoice({});
    assert.equal(fromBackup.voice.guildId, GUILD_A);
    assert.equal(fromBackup.voice.channelId, CH_GENERAL);
    assert.equal(fromBackup.voice.channelName, 'General Lounge');
    await saved.bot.stop();
});

test('leaveVoice is independent, logout-safe and active voice is cleared on stop, restart and crash', async (t) => {
    const { bot, connections, logger } = setupBot(t, { behaviors: guildBehavior });
    await bot.start();
    await bot.loadServer(GUILD_A);

    await bot.joinVoice({ guildId: GUILD_A, channelId: CH_GENERAL });
    const left = bot.leaveVoice();
    assert.equal(left.voice.status, 'idle');
    assert.equal(left.voice.guildId, null);
    assert.equal(left.voice.channelId, null);
    assert.equal(left.voice.channelName, null);
    assert.equal(left.voice.guildName, null);
    assert.equal(connections[0].destroyed, true);
    assert.ok(logger.getEntries({ limit: 200 }).some(entry => entry.message === 'Left voice channel'));
    assert.equal(bot.leaveVoice().voice.status, 'idle');

    // Next join works again after leaving.
    await bot.joinVoice({ guildId: GUILD_A, channelId: CH_STAGE });
    assert.equal(connections[1].destroyed, false);
    assert.equal(bot.snapshot().voice.status, 'connected');

    // A connection destroyed outside the controller is reflected as idle.
    connections[1].destroy();
    const afterExternalDestroy = bot.snapshot().voice;
    assert.equal(afterExternalDestroy.status, 'idle');
    assert.equal(afterExternalDestroy.guildId, null);

    // External status change (e.g. disconnected) is visible in snapshots.
    await bot.joinVoice({ guildId: GUILD_A, channelId: CH_STAGE });
    connections[2].state = { status: 'disconnected' };
    assert.equal(bot.snapshot().voice.status, 'disconnected');
    assert.equal(bot.snapshot().voice.channelId, CH_STAGE);

    // Manual stop destroys the active voice connection.
    await bot.stop();
    assert.equal(connections[2].destroyed, true);
    assert.equal(bot.snapshot().voice.status, 'idle');
    assert.equal(bot.snapshot().server, null);

    // Restart also drops the voice connection and requires a fresh join.
    await bot.start();
    await bot.loadServer(GUILD_A);
    await bot.joinVoice({ guildId: GUILD_A, channelId: CH_GENERAL });
    const restartConnection = connections.at(-1);
    assert.equal(restartConnection.destroyed, false);
    await bot.restart();
    assert.equal(restartConnection.destroyed, true);
    assert.equal(bot.snapshot().voice.status, 'idle');
    assert.equal(bot.snapshot().state, 'running');

    // A crash also leaves voice immediately.
    await bot.loadServer(GUILD_A);
    await bot.joinVoice({ guildId: GUILD_A, channelId: CH_GENERAL });
    const crashConnection = connections.at(-1);
    bot.reportCrash(new Error('voice crash'), 'test');
    assert.equal(crashConnection.destroyed, true);
    assert.equal(bot.snapshot().voice.status, 'idle');
    assert.equal(bot.snapshot().state, 'recovering');

    await bot.stop();
});

test('saveVoiceSetting validates IDs, persists through callback and guards store failures', async (t) => {
    const savedCalls = [];
    const { bot, connections } = setupBot(t, {
        behaviors: guildBehavior,
        initialVoice: { guildId: GUILD_A, channelId: CH_STAGE },
        onVoiceSettingsChange: (botId, setting) => savedCalls.push({ botId, ...setting })
    });
    await bot.start();

    const saved = bot.saveVoiceSetting({ guildId: GUILD_A, channelId: CH_GENERAL });
    assert.deepEqual(savedCalls, [{ botId: 'alpha', guildId: GUILD_A, channelId: CH_GENERAL }]);
    assert.equal(saved.voice.savedGuildId, GUILD_A);
    assert.equal(saved.voice.savedChannelId, CH_GENERAL);
    assert.equal(saved.voice.status, 'idle', 'saving a backup must not join the channel');
    assert.equal(connections.length, 0);

    // Without a guildId only the channel backup is stored.
    const channelOnly = bot.saveVoiceSetting({ channelId: CH_STAGE });
    assert.deepEqual(savedCalls.at(-1), { botId: 'alpha', guildId: null, channelId: CH_STAGE });
    assert.equal(channelOnly.voice.savedGuildId, null);
    assert.equal(channelOnly.voice.savedChannelId, CH_STAGE);

    await assertBotError(() => bot.saveVoiceSetting({ channelId: '' }), 'VALIDATION_ERROR', 400);
    await assertBotError(() => bot.saveVoiceSetting({ channelId: 'abc' }), 'VALIDATION_ERROR', 400);
    await assertBotError(() => bot.saveVoiceSetting({ guildId: 'abc', channelId: CH_GENERAL }), 'VALIDATION_ERROR', 400);
    assert.equal(savedCalls.length, 2);

    // Store failure surfaces as STORE_ERROR and leaves the in-memory backup unchanged.
    const failing = setupBot(t, {
        behaviors: guildBehavior,
        onVoiceSettingsChange: () => { throw new Error('disk full'); }
    });
    const before = failing.bot.snapshot().voice;
    await assertBotError(() => failing.bot.saveVoiceSetting({ guildId: GUILD_A, channelId: CH_GENERAL }), 'STORE_ERROR', 500);
    assert.equal(failing.bot.snapshot().voice.savedGuildId, before.savedGuildId);
    assert.equal(failing.bot.snapshot().voice.savedChannelId, before.savedChannelId);

    await bot.stop();
});

test('a saved backup is preserved across stop/restart and used to join automatically on request', async (t) => {
    const { bot, connections } = setupBot(t, { behaviors: guildBehavior });
    await bot.start();

    bot.saveVoiceSetting({ guildId: GUILD_A, channelId: CH_STAGE });
    await bot.stop();
    assert.equal(bot.snapshot().voice.savedGuildId, GUILD_A);
    assert.equal(bot.snapshot().voice.savedChannelId, CH_STAGE);

    await bot.start();
    await bot.restart();
    // Active voice state resets, but the saved backup remains.
    assert.equal(bot.snapshot().voice.status, 'idle');
    assert.equal(bot.snapshot().voice.savedGuildId, GUILD_A);
    assert.equal(bot.snapshot().voice.savedChannelId, CH_STAGE);

    const joined = await bot.joinVoice({});
    assert.equal(joined.voice.guildId, GUILD_A);
    assert.equal(joined.voice.channelId, CH_STAGE);
    assert.equal(joined.voice.channelName, 'Town Hall');
    assert.equal(connections.length, 1);
    assert.equal(connections[0].destroyed, false);

    await bot.stop();
    assert.equal(connections[0].destroyed, true);
});

test('VoiceController.waitForReady resolves on ready and rejects on timeout or disconnect', async () => {
    const fake = createFakeVoiceLibrary({ status: 'connecting' });
    const controller = new VoiceController({ library: fake.library, botId: 'alpha' });
    const guild = { voiceAdapterCreator: () => ({}) };

    controller.join({ guild, guildId: GUILD_A, channelId: CH_GENERAL });
    assert.equal(controller.status(GUILD_A), 'connecting');
    const waiting = controller.waitForReady(GUILD_A, { timeoutMs: 250 });
    fake.connections[0].setStatus('ready');
    const ready = await waiting;
    assert.equal(ready.status, 'connected');

    controller.leave(GUILD_A, { silent: true });
    controller.join({ guild, guildId: GUILD_A, channelId: CH_GENERAL });
    await assert.rejects(
        controller.waitForReady(GUILD_A, { timeoutMs: 30 }),
        error => {
            assert.equal(error.code, 'VOICE_CONNECT_TIMEOUT');
            return true;
        }
    );

    controller.leave(GUILD_A, { silent: true });
    controller.join({ guild, guildId: GUILD_A, channelId: CH_GENERAL });
    const waitingForDisconnect = controller.waitForReady(GUILD_A, { timeoutMs: 250 });
    fake.connections.at(-1).setStatus('disconnected');
    await assert.rejects(
        waitingForDisconnect,
        error => {
            assert.equal(error.code, 'VOICE_DISCONNECTED');
            return true;
        }
    );
    controller.leaveAll();
});

test('joinVoice waits for ready and never exposes connecting as a live connected VC', async (t) => {
    const fakeVoice = createFakeVoiceLibrary({ status: 'connecting' });
    const { bot, connections, joinCalls } = setupBot(t, {
        behaviors: guildBehavior,
        fakeVoice,
        envExtra: { VOICE_READY_TIMEOUT_MS: '300' }
    });
    await bot.start();
    await bot.loadServer(GUILD_A);

    const pending = bot.joinVoice({ guildId: GUILD_A, channelId: CH_GENERAL });
    await waitFor(() => joinCalls.length === 1, { message: 'voice join call' });
    await sleep(15);
    assert.equal(bot.snapshot().voice.status, 'idle');
    assert.equal(bot.snapshot().voice.guildId, null);
    assert.equal(bot._isVoiceConnectedToGuild(GUILD_A), false);

    connections[0].setStatus('ready');
    const joined = await pending;
    assert.equal(joined.voice.status, 'connected');
    assert.equal(joined.voice.guildId, GUILD_A);
    assert.equal(joined.voice.channelId, CH_GENERAL);
    assert.equal(bot._isVoiceConnectedToGuild(GUILD_A), true);
    await bot.stop();
});

test('joinVoice destroys a stuck connecting socket on timeout or early disconnect and marks the bot idle', async (t) => {
    const fakeVoice = createFakeVoiceLibrary({ status: 'connecting' });
    const { bot, connections, logger, joinCalls } = setupBot(t, {
        behaviors: guildBehavior,
        fakeVoice,
        envExtra: { VOICE_READY_TIMEOUT_MS: '50' }
    });
    await bot.start();
    await bot.loadServer(GUILD_A);

    await assertBotError(
        () => bot.joinVoice({ guildId: GUILD_A, channelId: CH_GENERAL }),
        'VOICE_CONNECT_TIMEOUT',
        504
    );
    assert.equal(connections[0].destroyed, true);
    assert.equal(bot.snapshot().voice.status, 'idle');
    assert.equal(bot.snapshot().voice.guildId, null);
    assert.equal(bot.snapshot().voice.channelId, null);
    assert.ok(logger.getEntries({ limit: 300 }).some(entry =>
        entry.message === 'Voice join timed out waiting for ready; connection cleared'
        && entry.meta && entry.meta.channelId === CH_GENERAL));

    // A connection that disconnects before reaching ready is cleared immediately (502 VOICE_ERROR).
    const pending = bot.joinVoice({ guildId: GUILD_A, channelId: CH_STAGE });
    const assertion = assertBotError(pending, 'VOICE_ERROR', 502);
    await waitFor(() => joinCalls.length === 2, { message: 'second join call' });
    connections[1].setStatus('disconnected');
    await assertion;
    assert.equal(connections[1].destroyed, true);
    assert.equal(bot.snapshot().voice.status, 'idle');
    assert.equal(bot.snapshot().voice.channelId, null);
    assert.ok(logger.getEntries({ limit: 300 }).some(entry =>
        entry.message === 'Voice connection closed before becoming ready; cleared'));
    await bot.stop();
});

test('joinVoice fails fast without touching voice sockets when the bot lacks Connect permission', async (t) => {
    const { bot, connections, joinCalls, logger } = setupBot(t, {
        behaviors: { alpha: { guilds: GUILDS_WITH_LOCKED } }
    });
    await bot.start();

    await assertBotError(
        () => bot.joinVoice({ guildId: GUILD_A, channelId: CH_NO_CONNECT }),
        'VOICE_MISSING_PERMISSION',
        403
    );
    assert.equal(joinCalls.length, 0);
    assert.equal(connections.length, 0);
    assert.equal(bot.snapshot().voice.status, 'idle');
    assert.equal(bot.snapshot().voice.guildId, null);

    // An existing live connection is preserved when a switch target is forbidden.
    await bot.joinVoice({ guildId: GUILD_A, channelId: CH_GENERAL });
    assert.equal(bot.snapshot().voice.channelId, CH_GENERAL);
    await assertBotError(
        () => bot.joinVoice({ guildId: GUILD_A, channelId: CH_NO_CONNECT }),
        'VOICE_MISSING_PERMISSION',
        403
    );
    assert.equal(bot.snapshot().voice.status, 'connected');
    assert.equal(bot.snapshot().voice.channelId, CH_GENERAL);
    assert.equal(connections[0].destroyed, false);
    assert.equal(joinCalls.length, 1);
    assert.ok(!logger.getEntries({ limit: 300 }).some(entry =>
        entry.message === 'Voice join timed out waiting for ready; connection cleared'));
    await bot.stop();
});

test('a connected bot that drops back to connecting is cleaned up by the readiness watchdog', async (t) => {
    const fakeVoice = createFakeVoiceLibrary({ status: 'ready' });
    const { bot, connections, logger } = setupBot(t, {
        behaviors: guildBehavior,
        fakeVoice,
        envExtra: { VOICE_READY_TIMEOUT_MS: '60' }
    });
    await bot.start();
    await bot.loadServer(GUILD_A);

    const joined = await bot.joinVoice({ guildId: GUILD_A, channelId: CH_GENERAL });
    assert.equal(joined.voice.status, 'connected');
    const connection = connections[0];

    connection.setStatus('connecting');
    assert.equal(bot.snapshot().voice.status, 'connecting');
    assert.equal(bot._isVoiceConnectedToGuild(GUILD_A), false, 'connecting is not a live occupied VC');

    await waitFor(() => bot.snapshot().voice.status === 'idle' && connection.destroyed, {
        message: 'watchdog clears stuck connecting connection',
        timeout: 1500
    });
    assert.equal(bot.snapshot().voice.channelId, null);
    assert.ok(logger.getEntries({ limit: 300 }).some(entry =>
        entry.message === 'Voice connection stuck connecting; cleared and marked idle'
        && entry.level === 'warn'));
    await bot.stop();
});
