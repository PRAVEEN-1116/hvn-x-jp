'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadConfig } = require('../src/config');
const { createLogger } = require('../src/logger');
const { MultiBotEngine, BotNotFoundError } = require('../src/engine');
const { BotSettingsStore } = require('../src/dataStore');
const { createFakeFactory, createFakeVoiceLibrary, waitFor, sleep } = require('./helpers/fakes');

const TOKENS = {
    alpha: 'alpha-token-0123456789abcdef',
    beta: 'beta-token-0123456789abcdef',
    gamma: 'gamma-token-0123456789abcdef'
};

const GUILD_A = '100000000000000001';
const GUILD_B = '100000000000000002';
const ALPHA_GENERAL = '200000000000000001';
const ALPHA_STAGE = '200000000000000002';
const BETA_LOUNGE = '300000000000000001';
const BETA_SAVED = '300000000000000002';

function tempDir(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hvn-engine-phase2-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

function guildsFor() {
    return {
        [GUILD_A]: {
            name: 'Heaven HQ',
            memberCount: 4321,
            channels: [
                { id: ALPHA_GENERAL, name: 'General Lounge', type: 2, members: 4 },
                { id: ALPHA_STAGE, name: 'Town Hall', type: 13, members: 1 }
            ]
        },
        [GUILD_B]: {
            name: 'Beta Base',
            memberCount: 55,
            channels: [
                { id: BETA_LOUNGE, name: 'Beta Lounge', type: 2, members: 2 },
                { id: BETA_SAVED, name: 'Saved VC', type: 2, members: 0 }
            ]
        }
    };
}

function setup(t, { envExtra = {}, behaviors = {}, botSettings = null, voiceLibrary = null } = {}) {
    const dataDir = envExtra.DATA_DIR || tempDir(t);
    const env = {
        BOTS: 'alpha,beta,gamma',
        BOT_ALPHA_TOKEN: TOKENS.alpha,
        BOT_BETA_TOKEN: TOKENS.beta,
        BOT_GAMMA_TOKEN: TOKENS.gamma,
        BOT_ALPHA_NAME: 'Alpha',
        BOT_BETA_NAME: 'Beta',
        BOT_GAMMA_NAME: 'Gamma',
        DATA_DIR: dataDir,
        RESTART_LIMIT: '3',
        RESTART_BASE_MS: '5',
        RESTART_MAX_MS: '15',
        RESTART_WINDOW_MS: '60000',
        RESTART_STABLE_MS: '60000',
        RESTART_JITTER_RATIO: '0',
        LOGIN_TIMEOUT_MS: '300',
        RECONNECT_GRACE_MS: '80',
        ...envExtra
    };

    const config = loadConfig(env);
    const logger = createLogger({ silent: true, bufferSize: 1000, secrets: config.secrets });
    const factory = createFakeFactory(behaviors);
    const engine = new MultiBotEngine({
        bots: config.bots,
        logger,
        createClient: factory,
        startupStaggerMs: config.startupStaggerMs,
        voiceLibrary,
        botSettings
    });

    return { env, config, logger, factory, engine };
}

function defaultGuildBehaviors(options = {}) {
    const create = () => {
        const behavior = { guilds: guildsFor() };
        if (options.loginError) behavior.loginError = options.loginError;
        return behavior;
    };
    return { alpha: create, beta: create, gamma: create };
}

// ---------------------------------------------------------------------------
// Bulk startup staggering
// ---------------------------------------------------------------------------

test('startAll staggers bot launches by STARTUP_STAGGER_MS and keeps the first launch immediate', async (t) => {
    const created = [];
    const behaviors = {};
    for (const id of ['alpha', 'beta', 'gamma']) {
        behaviors[id] = () => {
            created.push({ id, at: Date.now() });
            return {};
        };
    }

    const { engine, config, logger } = setup(t, {
        envExtra: { STARTUP_STAGGER_MS: '45' },
        behaviors
    });
    assert.equal(config.startupStaggerMs, 45);
    assert.equal(engine.startupStaggerMs, 45);

    const startedAt = Date.now();
    const bots = await engine.startAll();
    const elapsed = Date.now() - startedAt;

    assert.deepEqual(bots.map(bot => bot.state), ['running', 'running', 'running']);
    assert.deepEqual(created.map(entry => entry.id), ['alpha', 'beta', 'gamma']);

    // First client is created immediately; subsequent ones are spaced out.
    assert.ok(created[0].at - startedAt < 35, `first launch was delayed by ${created[0].at - startedAt}ms`);
    assert.ok(created[1].at - created[0].at >= 30, `gap 1 was ${created[1].at - created[0].at}ms`);
    assert.ok(created[2].at - created[1].at >= 30, `gap 2 was ${created[2].at - created[1].at}ms`);
    assert.ok(elapsed >= 70, `startAll finished too early (${elapsed}ms)`);

    const startLog = logger.getEntries({ limit: 500 }).find(entry => entry.message === 'Starting bots');
    assert.equal(startLog.meta.count, 3);
    assert.equal(startLog.meta.staggerMs, 45);

    await engine.stopAll();
});

test('a failing launch during staggered startAll does not block or delay the remaining bots', async (t) => {
    const invalid = Object.assign(new Error('invalid token'), { code: 'TokenInvalid' });
    const behaviors = defaultGuildBehaviors();
    behaviors.beta = { loginError: invalid };

    const { engine, factory } = setup(t, {
        envExtra: {
            STARTUP_STAGGER_MS: '20',
            BOTS: 'alpha,beta,gamma'
        },
        behaviors
    });

    const bots = await engine.startAll();
    const byId = Object.fromEntries(bots.map(bot => [bot.id, bot]));
    assert.equal(byId.alpha.state, 'running');
    assert.equal(byId.beta.state, 'failed');
    assert.equal(byId.beta.lastError.code, 'TokenInvalid');
    assert.equal(byId.gamma.state, 'running');
    assert.equal(factory.forBot('gamma').length, 1);
    assert.equal(engine.summary().connected, 2);
    assert.equal(engine.summary().failed, 1);

    await engine.stopAll();
    assert.ok(engine.listBots().every(bot => bot.state === 'stopped'));
});

test('stopAll cancels pending staggered launches so no bot starts afterwards', async (t) => {
    const { engine, factory } = setup(t, {
        envExtra: { STARTUP_STAGGER_MS: '90' },
        behaviors: {}
    });

    const launch = engine.startAll();
    await waitFor(() => engine.getBot('alpha').snapshot().state === 'running', {
        timeout: 2000,
        interval: 5,
        message: 'alpha to start immediately'
    });
    assert.equal(factory.forBot('alpha').length, 1);
    assert.equal(factory.forBot('beta').length, 0);
    assert.equal(factory.forBot('gamma').length, 0);

    await engine.stopAll();
    await launch; // resolves promptly because the pending delay is cancelled
    await sleep(140); // longer than one stagger interval

    assert.equal(factory.forBot('beta').length, 0, 'beta must not start after stopAll');
    assert.equal(factory.forBot('gamma').length, 0, 'gamma must not start after stopAll');
    assert.equal(factory.forBot('alpha').length, 1);
    assert.equal(factory.latest('alpha').destroyed, true);
    assert.deepEqual(engine.listBots().map(bot => bot.state), ['stopped', 'stopped', 'stopped']);
});

test('a new startAll supersedes a pending staggered launch', async (t) => {
    const { engine, factory } = setup(t, {
        envExtra: { STARTUP_STAGGER_MS: '60', BOT_BETA_AUTO_START: 'false' },
        behaviors: {}
    });

    const first = engine.startAll(); // alpha only (beta autoStart false, gamma autoStart default true)
    // Wait for alpha and cancel via stopAll before gamma's staggered delay fires.
    await waitFor(() => engine.getBot('alpha').snapshot().state === 'running', { timeout: 2000, interval: 5 });
    await engine.stopAll();
    await first;
    assert.equal(factory.forBot('alpha').length, 1);
    assert.equal(factory.forBot('gamma').length, 0);

    // Fresh start creates new clients and starts normally.
    const restarted = await engine.startAll({ staggerMs: 0 });
    assert.deepEqual(restarted.map(bot => bot.state), ['running', 'stopped', 'running']);
    assert.equal(factory.forBot('alpha').length, 2);
    assert.equal(factory.forBot('gamma').length, 1);

    await engine.stopAll();
});

test('restartAll stops and restarts every bot including AUTO_START=false ones', async (t) => {
    const { engine, factory, logger } = setup(t, {
        envExtra: { STARTUP_STAGGER_MS: '0', BOT_GAMMA_AUTO_START: 'false' },
        behaviors: {}
    });

    const initial = await engine.startAll();
    assert.deepEqual(initial.map(bot => bot.state), ['running', 'running', 'stopped']);
    const alphaClient = factory.latest('alpha');
    const betaClient = factory.latest('beta');
    assert.equal(factory.forBot('gamma').length, 0);

    const restarted = await engine.restartAll({ staggerMs: 0 });
    assert.deepEqual(restarted.map(bot => bot.state), ['running', 'running', 'running']);
    assert.equal(engine.summary().connected, 3);
    assert.equal(alphaClient.destroyed, true);
    assert.equal(betaClient.destroyed, true);
    assert.equal(factory.forBot('alpha').length, 2);
    assert.equal(factory.forBot('beta').length, 2);
    assert.equal(factory.forBot('gamma').length, 1);
    assert.ok(logger.getEntries({ limit: 200 }).some(entry => entry.message === 'Restarting all bots'));

    // Restarting a zero-bot engine is a harmless no-op.
    const empty = new MultiBotEngine({
        bots: loadConfig({}).bots,
        logger: createLogger({ silent: true }),
        createClient: createFakeFactory()
    });
    assert.deepEqual(await empty.restartAll(), []);
});

// ---------------------------------------------------------------------------
// Per-bot server + voice control pass-throughs
// ---------------------------------------------------------------------------

test('server, voice join/leave and saved backups stay independent per bot and persist in BotSettingsStore', async (t) => {
    const dataDir = tempDir(t);
    const settingsFile = path.join(dataDir, 'bot-settings.json');
    const botSettings = new BotSettingsStore({ file: settingsFile });
    const fakeVoice = createFakeVoiceLibrary();
    const { engine, factory, logger } = setup(t, {
        envExtra: { DATA_DIR: dataDir, STARTUP_STAGGER_MS: '0' },
        behaviors: defaultGuildBehaviors(),
        botSettings,
        voiceLibrary: fakeVoice.library
    });
    await engine.startAll();

    // Loading a server only affects the targeted bot.
    const alphaLoaded = await engine.loadBotServer('alpha', GUILD_A);
    assert.equal(alphaLoaded.server.name, 'Heaven HQ');
    assert.equal(engine.getBot('beta').snapshot().server, null);

    const betaLoaded = await engine.loadBotServer('beta', GUILD_B);
    assert.equal(betaLoaded.server.name, 'Beta Base');
    assert.equal(betaLoaded.server.voiceChannels.length, 2);
    assert.equal(engine.getBot('alpha').snapshot().server.id, GUILD_A);

    // Joining voice only affects the targeted bot.
    const alphaJoined = await engine.joinBotVoice('alpha', { guildId: GUILD_A, channelId: ALPHA_GENERAL });
    assert.equal(alphaJoined.voice.status, 'connected');
    assert.equal(alphaJoined.voice.channelId, ALPHA_GENERAL);
    assert.equal(engine.getBot('beta').snapshot().voice.status, 'idle');
    assert.equal(fakeVoice.joinCalls.length, 1);

    const betaJoined = await engine.joinBotVoice('beta', { guildId: GUILD_B, channelId: BETA_LOUNGE });
    assert.equal(betaJoined.voice.status, 'connected');
    assert.equal(betaJoined.voice.guildName, 'Beta Base');
    assert.equal(engine.getBot('alpha').snapshot().voice.channelId, ALPHA_GENERAL);
    assert.equal(fakeVoice.joinCalls.length, 2);
    assert.equal(fakeVoice.connections[0].destroyed, false);
    assert.equal(fakeVoice.connections[1].destroyed, false);

    // Leaving voice only affects the targeted bot.
    const alphaLeft = engine.leaveBotVoice('alpha');
    assert.equal(alphaLeft.voice.status, 'idle');
    assert.equal(fakeVoice.connections[0].destroyed, true);
    assert.equal(engine.getBot('beta').snapshot().voice.status, 'connected');
    assert.equal(fakeVoice.connections[1].destroyed, false);

    // Saving a manual backup persists through the engine-owned store.
    const betaSaved = engine.saveBotVoice('beta', { guildId: GUILD_B, channelId: BETA_SAVED });
    assert.equal(betaSaved.voice.savedGuildId, GUILD_B);
    assert.equal(betaSaved.voice.savedChannelId, BETA_SAVED);
    assert.equal(betaSaved.voice.status, 'connected', 'saving a backup must not drop the active voice connection');
    assert.deepEqual(botSettings.getBotVoice('beta'), { guildId: GUILD_B, channelId: BETA_SAVED });
    assert.deepEqual(new BotSettingsStore({ file: settingsFile }).getBotVoice('beta'), { guildId: GUILD_B, channelId: BETA_SAVED });
    assert.equal(botSettings.getBotVoice('alpha'), null);

    // Leave All VC disconnects every bot, preserving saved backups.
    const leftAll = engine.leaveAllVoice();
    assert.ok(leftAll.every(bot => bot.voice.status === 'idle'));
    assert.equal(fakeVoice.connections[1].destroyed, true);
    assert.equal(engine.getBot('beta').snapshot().voice.savedChannelId, BETA_SAVED);
    assert.ok(logger.getEntries({ limit: 300 }).some(entry => entry.message === 'Left all voice channels'));

    // Engine log stream never leaks tokens.
    const serialized = JSON.stringify(engine.snapshot()) + JSON.stringify(engine.getLogs({ limit: 500 }));
    for (const token of Object.values(TOKENS)) assert.equal(serialized.includes(token), false);

    await engine.stopAll();

    // A fresh engine (simulated restart) restores the saved backup for beta only.
    const fakeVoice2 = createFakeVoiceLibrary();
    const second = setup(t, {
        envExtra: { DATA_DIR: dataDir, STARTUP_STAGGER_MS: '0' },
        behaviors: defaultGuildBehaviors(),
        botSettings: new BotSettingsStore({ file: settingsFile }),
        voiceLibrary: fakeVoice2.library
    });
    const restoredBeta = second.engine.getBot('beta').snapshot().voice;
    assert.equal(restoredBeta.savedGuildId, GUILD_B);
    assert.equal(restoredBeta.savedChannelId, BETA_SAVED);
    assert.equal(second.engine.getBot('alpha').snapshot().voice.savedChannelId, null);
    assert.equal(second.engine.getBot('gamma').snapshot().voice.savedChannelId, null);

    await second.engine.startAll({ staggerMs: 0 });
    const joinedFromBackup = await second.engine.joinBotVoice('beta', {});
    assert.equal(joinedFromBackup.voice.guildId, GUILD_B);
    assert.equal(joinedFromBackup.voice.channelId, BETA_SAVED);
    assert.equal(joinedFromBackup.voice.channelName, 'Saved VC');
    assert.equal(second.engine.getBot('alpha').snapshot().voice.status, 'idle');

    await second.engine.stopAll();
    assert.equal(factory.forBot('alpha').length, 1);
});

test('engine voice/server controls reject unknown bot ids consistently', async (t) => {
    const { engine } = setup(t, { envExtra: { STARTUP_STAGGER_MS: '0' } });

    await assert.rejects(engine.loadBotServer('nope', GUILD_A), BotNotFoundError);
    await assert.rejects(engine.joinBotVoice('nope', { channelId: ALPHA_GENERAL }), BotNotFoundError);
    assert.throws(() => engine.leaveBotVoice('nope'), BotNotFoundError);
    assert.throws(() => engine.saveBotVoice('nope', { channelId: ALPHA_GENERAL }), BotNotFoundError);
});

test('default engine stagger is zero unless configured, and invalid values normalise to zero', (t) => {
    const { engine } = setup(t, { envExtra: { STARTUP_STAGGER_MS: '0' } });
    assert.equal(engine.startupStaggerMs, 0);

    const config = { BOTS: 'alpha', BOT_ALPHA_TOKEN: TOKENS.alpha };
    const logger = createLogger({ silent: true });
    const factory = createFakeFactory();
    assert.equal(new MultiBotEngine({ bots: loadConfig(config).bots, logger, createClient: factory }).startupStaggerMs, 0);
    assert.equal(new MultiBotEngine({ bots: [], logger, createClient: factory, startupStaggerMs: -5 }).startupStaggerMs, 0);
    assert.equal(new MultiBotEngine({ bots: [], logger, createClient: factory, startupStaggerMs: 999999 }).startupStaggerMs, 60000);
});
