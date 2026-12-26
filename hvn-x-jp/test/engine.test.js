'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { loadConfig } = require('../src/config');
const { createLogger } = require('../src/logger');
const { MultiBotEngine, BotNotFoundError, DuplicateBotError } = require('../src/engine');
const { createFakeFactory, waitFor, sleep } = require('./helpers/fakes');

const TOKENS = {
    alpha: 'alpha-token-0123456789abcdef',
    beta: 'beta-token-0123456789abcdef',
    gamma: 'gamma-token-0123456789abcdef'
};

function setup(envExtra = {}, behaviors = {}) {
    const env = {
        BOTS: 'alpha,beta,gamma',
        BOT_ALPHA_TOKEN: TOKENS.alpha,
        BOT_BETA_TOKEN: TOKENS.beta,
        BOT_GAMMA_TOKEN: TOKENS.gamma,
        BOT_ALPHA_NAME: 'Alpha',
        BOT_BETA_NAME: 'Beta',
        BOT_GAMMA_NAME: 'Gamma',
        BOT_GAMMA_AUTO_START: 'false',
        RESTART_LIMIT: '3',
        RESTART_BASE_MS: '5',
        RESTART_MAX_MS: '15',
        RESTART_STABLE_MS: '60000',
        RESTART_JITTER_RATIO: '0',
        LOGIN_TIMEOUT_MS: '80',
        RECONNECT_GRACE_MS: '25',
        ...envExtra
    };

    const config = loadConfig(env);
    const logger = createLogger({ silent: true, bufferSize: 500, secrets: config.secrets });
    const factory = createFakeFactory(behaviors);
    const engine = new MultiBotEngine({ bots: config.bots, logger, createClient: factory });

    return { env, config, logger, factory, engine };
}

test('engine registers bots, preserves secret tokens and exposes a safe snapshot', () => {
    const { engine, config } = setup();

    assert.equal(engine.bots.size, 3);
    assert.equal(engine.getBot('alpha').config.token, TOKENS.alpha);
    assert.equal(Object.keys(engine.getBot('alpha').config).includes('token'), false);

    const snapshot = engine.snapshot();
    assert.equal(snapshot.status, 'ok');
    assert.equal(typeof snapshot.uptime, 'number');
    assert.ok(snapshot.startedAt);
    assert.deepEqual(snapshot.summary, {
        total: 3,
        running: 0,
        connected: 0,
        starting: 0,
        recovering: 0,
        stopped: 3,
        failed: 0
    });
    assert.deepEqual(snapshot.bots.map(bot => bot.id), ['alpha', 'beta', 'gamma']);
    assert.deepEqual(snapshot.bots.map(bot => bot.state), ['stopped', 'stopped', 'stopped']);

    const serialized = JSON.stringify(snapshot);
    for (const token of Object.values(TOKENS)) assert.equal(serialized.includes(token), false);
});

test('startAll only auto-starts flagged bots and one failing bot does not block the others', async () => {
    const invalid = Object.assign(new Error('invalid token'), { code: 'TokenInvalid' });
    const { engine, factory, logger } = setup({}, { beta: { loginError: invalid } });

    const bots = await engine.startAll();
    const byId = Object.fromEntries(bots.map(bot => [bot.id, bot]));

    assert.equal(byId.alpha.state, 'running');
    assert.equal(byId.alpha.connected, true);
    assert.equal(byId.beta.state, 'failed');
    assert.equal(byId.beta.lastError.code, 'TokenInvalid');
    assert.equal(byId.gamma.state, 'stopped');
    assert.equal(factory.forBot('gamma').length, 0);

    assert.deepEqual(engine.summary(), {
        total: 3,
        running: 1,
        connected: 1,
        starting: 0,
        recovering: 0,
        stopped: 1,
        failed: 1
    });
    assert.equal(engine.status(), 'degraded');

    const serialized = JSON.stringify(engine.snapshot()) + JSON.stringify(engine.getLogs({ limit: 500 }));
    for (const token of Object.values(TOKENS)) assert.equal(serialized.includes(token), false);
    assert.match(engine.getLogs({ limit: 500 }).map(entry => entry.message).join('\n'), /Starting bots/);

    await engine.stopAll();
});

test('individual start, stop, restart and presence updates affect only the targeted bot', async () => {
    const { engine, factory } = setup();
    await engine.startAll();

    const betaClient = factory.latest('beta');

    // Stop alpha only.
    const stopped = await engine.stopBot('alpha');
    assert.equal(stopped.state, 'stopped');
    assert.equal(engine.getBot('beta').state, 'running');
    assert.equal(factory.latest('beta'), betaClient);
    assert.equal(betaClient.destroyed, false);
    assert.equal(engine.summary().running, 1);
    assert.equal(engine.summary().stopped, 2); // alpha + gamma (AUTO_START=false)
    assert.equal(engine.summary().failed, 0);

    // Start alpha again.
    const started = await engine.startBot('alpha');
    assert.equal(started.state, 'running');
    assert.equal(factory.forBot('alpha').length, 2);
    assert.equal(factory.latest('beta'), betaClient);

    // Restart beta only.
    const alphaClient = factory.latest('alpha');
    const restarted = await engine.restartBot('beta');
    assert.equal(restarted.state, 'running');
    assert.equal(factory.forBot('beta').length, 2);
    assert.equal(betaClient.destroyed, true);
    assert.equal(factory.latest('alpha'), alphaClient);
    assert.equal(alphaClient.destroyed, false);

    // Presence update on alpha only.
    const betaPresenceBefore = factory.latest('beta').lastPresence;
    const updated = engine.updateBotPresence('alpha', { status: 'idle', activity: { type: 'listening', text: 'Music' } });
    assert.equal(updated.status, 'idle');
    assert.deepEqual(updated.activity, { type: 'listening', text: 'Music' });
    assert.deepEqual(factory.latest('alpha').lastPresence, {
        status: 'idle',
        activities: [{ name: 'Music', type: 2 }]
    });
    assert.equal(factory.latest('beta').lastPresence, betaPresenceBefore);
    assert.deepEqual(betaPresenceBefore, {
        status: 'online',
        activities: [{ name: 'HvN × JP', type: 0 }]
    });

    await engine.stopAll();
    assert.deepEqual(engine.summary(), {
        total: 3,
        running: 0,
        connected: 0,
        starting: 0,
        recovering: 0,
        stopped: 3,
        failed: 0
    });
});

test('unknown bot ids throw BotNotFoundError from every control method', async () => {
    const { engine } = setup();

    for (const call of [
        () => engine.getBot('nope'),
        () => engine.updateBotPresence('nope', { status: 'idle' })
    ]) {
        assert.throws(call, error => {
            assert.ok(error instanceof BotNotFoundError);
            assert.equal(error.code, 'BOT_NOT_FOUND');
            assert.equal(error.statusCode, 404);
            return true;
        });
    }

    await assert.rejects(engine.startBot('nope'), BotNotFoundError);
    await assert.rejects(engine.stopBot('nope'), BotNotFoundError);
    await assert.rejects(engine.restartBot('nope'), BotNotFoundError);
});

test('registering a duplicate bot id is rejected', () => {
    const { engine, config } = setup();
    assert.throws(() => engine.registerBot(config.bots[0]), DuplicateBotError);
});

test('engine status becomes degraded while a bot is recovering and returns to ok afterwards', async () => {
    const { engine, factory } = setup({ RESTART_BASE_MS: '10', RESTART_MAX_MS: '20' });
    await engine.startAll();

    engine.getBot('alpha').reportCrash(new Error('boom'));
    assert.equal(engine.status(), 'degraded');
    assert.equal(engine.summary().recovering, 1);
    assert.equal(engine.getBot('alpha').snapshot().connected, false);

    await waitFor(() => {
        const snapshot = engine.snapshot();
        return snapshot.status === 'ok' && engine.getBot('alpha').snapshot().state === 'running';
    }, { message: 'engine to recover' });

    assert.equal(engine.getBot('alpha').snapshot().restarts, 1);
    assert.equal(factory.forBot('alpha').length, 2);

    await engine.stopAll();
});

test('startAll with autoStartOnly false starts every bot including AUTO_START=false ones', async () => {
    const { engine } = setup();

    const bots = await engine.startAll({ autoStartOnly: false });

    assert.deepEqual(bots.map(bot => bot.state), ['running', 'running', 'running']);
    assert.equal(engine.summary().connected, 3);

    await engine.stopAll();
});

test('stopAll cancels pending recovery timers and stops all bots', async () => {
    const { engine, factory } = setup({ RESTART_BASE_MS: '40', RESTART_MAX_MS: '40', RESTART_LIMIT: '3' });
    await engine.startAll();

    engine.getBot('alpha').reportCrash(new Error('boom'));
    assert.equal(engine.getBot('alpha').snapshot().state, 'recovering');

    await engine.stopAll();

    assert.deepEqual(engine.summary(), {
        total: 3,
        running: 0,
        connected: 0,
        starting: 0,
        recovering: 0,
        stopped: 3,
        failed: 0
    });

    await sleep(90);
    assert.equal(factory.forBot('alpha').length, 1);
    assert.ok(engine.listBots().every(bot => bot.state === 'stopped'));
});

test('engine log subscription receives bot-scoped entries without tokens', async () => {
    const { engine, logger } = setup();
    const received = [];
    const unsubscribe = engine.subscribe(entry => received.push(entry));

    await engine.startBot('alpha');
    engine.updateBotPresence('alpha', { status: 'dnd' });
    await engine.stopBot('alpha');
    unsubscribe();

    const serialized = JSON.stringify(received);
    for (const token of Object.values(TOKENS)) assert.equal(serialized.includes(token), false);

    const scopes = new Set(received.map(entry => entry.scope));
    assert.equal(scopes.has('engine:bot:alpha'), true);
    assert.equal(received.some(entry => entry.message === 'Presence updated'), true);
    assert.equal(received.some(entry => entry.message === 'Bot stopped'), true);

    const logs = engine.getLogs({ scope: 'engine:bot:alpha', limit: 100 });
    assert.ok(logs.length >= 3);
    assert.ok(logs.every(entry => entry.scope === 'engine:bot:alpha'));
    assert.equal(typeof logger.subscribe, 'function');
});

test('one bot crashing at startup does not prevent a second bot with the same options from starting', async () => {
    const errors = [new Error('temporary failure'), null];
    const { engine, factory } = setup(
        { BOTS: 'alpha,beta', BOT_GAMMA_TOKEN: undefined },
        {
            alpha: (index) => (index === 0 ? { loginError: errors[0] } : {}),
            beta: {}
        }
    );

    const bots = await engine.startAll();
    const byId = Object.fromEntries(bots.map(bot => [bot.id, bot]));

    assert.equal(byId.beta.state, 'running');
    assert.ok(['recovering', 'running'].includes(byId.alpha.state));

    await waitFor(() => engine.getBot('alpha').snapshot().state === 'running', { message: 'alpha recovery' });
    assert.equal(factory.forBot('alpha').length, 2);
    assert.equal(engine.summary().connected, 2);

    await engine.stopAll();
});
