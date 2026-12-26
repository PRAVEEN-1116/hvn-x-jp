'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { loadConfig } = require('../src/config');
const { createLogger } = require('../src/logger');
const { BotInstance, STATES, isNonRetryable } = require('../src/botInstance');
const { createFakeFactory, waitFor, sleep } = require('./helpers/fakes');

const TOKEN = 'alpha-token-0123456789abcdef';

function setup(envExtra = {}, behaviors = {}) {
    const env = {
        BOTS: 'alpha',
        BOT_ALPHA_TOKEN: TOKEN,
        BOT_ALPHA_NAME: 'Alpha',
        BOT_ALPHA_ACTIVITY_TYPE: 'watching',
        BOT_ALPHA_ACTIVITY_TEXT: 'HvN × JP',
        BOT_ALPHA_STATUS: 'idle',
        RESTART_LIMIT: '3',
        RESTART_BASE_MS: '5',
        RESTART_MAX_MS: '15',
        RESTART_WINDOW_MS: '60000',
        RESTART_STABLE_MS: '60000',
        RESTART_JITTER_RATIO: '0',
        LOGIN_TIMEOUT_MS: '80',
        RECONNECT_GRACE_MS: '25',
        ...envExtra
    };

    const config = loadConfig(env);
    const logger = createLogger({ silent: true, bufferSize: 500, secrets: config.secrets });
    const factory = createFakeFactory(behaviors);
    const bot = new BotInstance({ config: config.bots[0], logger, createClient: factory });

    return { env, config, logger, factory, bot };
}

function logText(logger) {
    return logger.getEntries({ limit: 500 }).map(entry => `${entry.level} ${entry.scope || ''} ${entry.message}`).join('\n');
}

test('start authenticates with the token, becomes running and applies the configured presence', async () => {
    const { bot, factory, logger } = setup();

    const snapshot = await bot.start();

    assert.equal(snapshot.state, STATES.RUNNING);
    assert.equal(snapshot.connected, true);
    assert.equal(snapshot.id, 'alpha');
    assert.equal(snapshot.name, 'Alpha');
    assert.deepEqual(snapshot.account, { id: 'user-alpha-0', username: 'fake_alpha', globalName: null });
    assert.equal(snapshot.guildCount, 2);
    assert.deepEqual(snapshot.activity, { type: 'watching', text: 'HvN × JP' });
    assert.equal(snapshot.status, 'idle');
    assert.equal(snapshot.restarts, 0);
    assert.equal(snapshot.consecutiveFailures, 0);
    assert.equal(snapshot.lastError, null);
    assert.ok(snapshot.readyAt);

    const client = factory.latest('alpha');
    assert.deepEqual(client.loginCalls, [TOKEN]);
    assert.deepEqual(client.presenceHistory, [{
        status: 'idle',
        activities: [{ name: 'HvN × JP', type: 3 }]
    }]);

    const entries = logger.getEntries({ limit: 500 });
    const serialized = JSON.stringify(entries);
    assert.equal(serialized.includes(TOKEN), false);
    assert.equal(JSON.stringify(snapshot).includes(TOKEN), false);
    assert.match(logText(logger), /Connected to Discord/);

    // Starting an already running bot is idempotent and creates no extra client.
    const again = await bot.start();
    assert.equal(again.state, STATES.RUNNING);
    assert.equal(factory.forBot('alpha').length, 1);

    await bot.stop();
});

test('login resolving without a clientReady event still becomes running (fallback readiness)', async () => {
    const { bot, factory } = setup({}, { alpha: { emitReady: false } });

    const snapshot = await bot.start();

    assert.equal(snapshot.state, STATES.RUNNING);
    assert.equal(snapshot.connected, true);
    assert.equal(factory.latest('alpha').presenceHistory.length, 1);

    await bot.stop();
});

test('stop destroys the client, ignores late events and never triggers recovery', async () => {
    const { bot, factory } = setup();
    await bot.start();
    const client = factory.latest('alpha');

    const snapshot = await bot.stop();

    assert.equal(snapshot.state, STATES.STOPPED);
    assert.equal(snapshot.connected, false);
    assert.equal(snapshot.account, null);
    assert.equal(client.destroyed, true);
    assert.equal(client.destroyCalls, 1);

    // Late events from the destroyed client must be ignored.
    client.emit('shardDisconnect', { code: 1006, reason: 'late' }, 0);
    client.emit('clientReady', client);
    client.emit('invalidated');
    await sleep(40);

    assert.equal(bot.snapshot().state, STATES.STOPPED);
    assert.equal(factory.forBot('alpha').length, 1);

    // Stopping again is a harmless no-op.
    const again = await bot.stop();
    assert.equal(again.state, STATES.STOPPED);
    assert.equal(again.lastError, null);
});

test('restart replaces the client and re-applies presence', async () => {
    const { bot, factory } = setup();
    await bot.start();
    const first = factory.latest('alpha');

    const snapshot = await bot.restart();

    assert.equal(snapshot.state, STATES.RUNNING);
    assert.equal(snapshot.connected, true);
    assert.equal(snapshot.restarts, 0); // manual restarts are not counted as auto-recoveries

    const clients = factory.forBot('alpha');
    assert.equal(clients.length, 2);
    assert.equal(first.destroyed, true);
    assert.deepEqual(clients[1].loginCalls, [TOKEN]);
    assert.deepEqual(clients[1].lastPresence, {
        status: 'idle',
        activities: [{ name: 'HvN × JP', type: 3 }]
    });

    await bot.stop();
});

test('a running bot crash is automatically recovered with a new client', async () => {
    const { bot, factory, logger } = setup();
    await bot.start();
    const first = factory.latest('alpha');

    const handled = bot.reportCrash(new Error('simulated crash'), 'test');
    assert.equal(handled, true);

    const recovering = bot.snapshot();
    assert.equal(recovering.state, STATES.RECOVERING);
    assert.equal(recovering.connected, false);
    assert.equal(recovering.lastError.message, 'simulated crash');
    assert.equal(recovering.lastError.source, 'test');
    assert.ok(recovering.nextRestartAt);
    assert.equal(first.destroyed, true);

    const recovered = await waitFor(() => {
        const snapshot = bot.snapshot();
        return snapshot.state === STATES.RUNNING && snapshot.connected && factory.forBot('alpha').length === 2 ? snapshot : null;
    }, { message: 'automatic recovery to complete' });

    assert.equal(recovered.restarts, 1);
    assert.equal(recovered.lastError, null);
    assert.equal(recovered.nextRestartAt, null);
    assert.deepEqual(factory.latest('alpha').loginCalls, [TOKEN]);

    const text = logText(logger);
    assert.match(text, /Bot crashed; scheduling automatic restart/);
    assert.match(text, /Starting automatic recovery/);
    assert.match(text, /Connected to Discord/);
    assert.equal(JSON.stringify(logger.getEntries({ limit: 500 })).includes(TOKEN), false);

    await bot.stop();
});

test('automatic recovery stops at the restart limit and marks the bot failed', async () => {
    const networkError = new Error('network unreachable');
    const { bot, factory, logger } = setup(
        { RESTART_LIMIT: '2', RESTART_BASE_MS: '2', RESTART_MAX_MS: '5' },
        { alpha: { loginError: networkError } }
    );

    const initial = await bot.start();
    assert.equal(initial.state, STATES.RECOVERING);
    assert.equal(initial.lastError.message, 'network unreachable');
    assert.equal(initial.lastError.source, 'login');

    const failed = await waitFor(() => {
        const snapshot = bot.snapshot();
        return snapshot.state === STATES.FAILED ? snapshot : null;
    }, { message: 'bot to hit the restart limit' });

    assert.equal(failed.restarts, 2);
    assert.equal(failed.consecutiveFailures, 3); // 2 allowed restarts + the crash that tripped the breaker
    assert.equal(failed.maxRestarts, 2);
    assert.equal(failed.nextRestartAt, null);
    assert.equal(failed.lastError.message, 'network unreachable');
    assert.equal(factory.forBot('alpha').length, 3); // initial launch + 2 automatic restarts

    const text = logText(logger);
    assert.match(text, /Automatic recovery stopped: restart limit reached/);

    await sleep(30);
    assert.equal(factory.forBot('alpha').length, 3);
    assert.equal(bot.snapshot().state, STATES.FAILED);

    // Manual start after a failure resets the breaker and tries again.
    const manual = await bot.start();
    assert.ok([STATES.RECOVERING, STATES.RUNNING, STATES.FAILED].includes(manual.state));
    await bot.stop();
});

test('non-retryable Discord auth errors fail immediately without automatic restarts', async () => {
    const invalid = Object.assign(new Error('An invalid token was provided.'), { code: 'TokenInvalid' });
    const { bot, factory } = setup({}, { alpha: { loginError: invalid } });

    const snapshot = await bot.start();

    assert.equal(snapshot.state, STATES.FAILED);
    assert.equal(snapshot.connected, false);
    assert.equal(snapshot.restarts, 0);
    assert.equal(snapshot.lastError.code, 'TokenInvalid');
    assert.equal(snapshot.lastError.source, 'login');
    assert.equal(snapshot.nextRestartAt, null);
    assert.equal(factory.forBot('alpha').length, 1);

    await sleep(30);
    assert.equal(factory.forBot('alpha').length, 1);
    assert.equal(bot.snapshot().state, STATES.FAILED);
});

test('isNonRetryable classifies Discord errors and fatal gateway codes', () => {
    for (const code of ['TokenInvalid', 'TokenMissing', 'DisallowedIntents', 4004, 4010, 4011, 4012, 4013, 4014]) {
        assert.equal(isNonRetryable({ code }), true, `expected code ${code} to be non-retryable`);
    }
    assert.equal(isNonRetryable({ status: 401 }), true);
    assert.equal(isNonRetryable(Object.assign(new Error('x'), { code: 'ECONNRESET' })), false);
    assert.equal(isNonRetryable({ code: 4007 }), false);
    assert.equal(isNonRetryable(null), false);
});

test('login timeout is treated as a recoverable crash (or failure when limit is 0)', async () => {
    const { bot, factory } = setup(
        { RESTART_LIMIT: '0', LOGIN_TIMEOUT_MS: '20' },
        { alpha: { hangLogin: true } }
    );

    const startedAt = Date.now();
    const snapshot = await bot.start();

    assert.equal(snapshot.state, STATES.FAILED);
    assert.equal(snapshot.lastError.code, 'LOGIN_TIMEOUT');
    assert.equal(snapshot.lastError.source, 'login-timeout');
    assert.equal(snapshot.restarts, 0);
    assert.ok(Date.now() - startedAt >= 15);
    assert.equal(factory.latest('alpha').destroyed, true);
    assert.equal(factory.forBot('alpha').length, 1);
});

test('stop during recovery cancels the pending automatic restart', async () => {
    const { bot, factory } = setup({ RESTART_LIMIT: '3', RESTART_BASE_MS: '40', RESTART_MAX_MS: '40' });
    await bot.start();

    bot.reportCrash(new Error('boom'));
    assert.equal(bot.snapshot().state, STATES.RECOVERING);

    const stopped = await bot.stop();
    assert.equal(stopped.state, STATES.STOPPED);
    assert.equal(stopped.nextRestartAt, null);

    await sleep(90);
    assert.equal(factory.forBot('alpha').length, 1);
    assert.equal(bot.snapshot().state, STATES.STOPPED);
});

test('manual start while recovering launches immediately and resets the recovery budget', async () => {
    const { bot, factory } = setup({ RESTART_LIMIT: '2', RESTART_BASE_MS: '5000', RESTART_MAX_MS: '5000' });
    await bot.start();

    bot.reportCrash(new Error('boom'));
    assert.equal(bot.snapshot().state, STATES.RECOVERING);
    assert.equal(bot.snapshot().consecutiveFailures, 1);

    const startedAt = Date.now();
    const snapshot = await bot.start();
    const elapsed = Date.now() - startedAt;

    assert.equal(snapshot.state, STATES.RUNNING);
    assert.equal(snapshot.connected, true);
    assert.equal(snapshot.consecutiveFailures, 0);
    assert.equal(snapshot.restarts, 0); // the pending automatic restart never ran
    assert.ok(elapsed < 1000, `manual start should not wait for the 5s recovery timer (took ${elapsed}ms)`);
    assert.equal(factory.forBot('alpha').length, 2);

    await bot.stop();
});

test('a stable running connection resets the recovery budget so future crashes recover again', async () => {
    const { bot, factory, logger } = setup({
        RESTART_LIMIT: '1',
        RESTART_BASE_MS: '4',
        RESTART_MAX_MS: '8',
        RESTART_STABLE_MS: '25'
    });

    await bot.start();
    bot.reportCrash(new Error('first crash'));

    await waitFor(() => bot.snapshot().state === STATES.RUNNING && factory.forBot('alpha').length === 2, {
        message: 'first recovery'
    });
    await sleep(50); // stable timer fires at 25ms

    const stable = bot.snapshot();
    assert.equal(stable.consecutiveFailures, 0);
    assert.equal(stable.lastError, null);
    assert.equal(stable.restarts, 1);

    // With the budget reset this second crash gets a fresh restart even though limit is 1.
    bot.reportCrash(new Error('second crash'));
    const recovered = await waitFor(() => {
        const snapshot = bot.snapshot();
        return snapshot.state === STATES.RUNNING && factory.forBot('alpha').length === 3 ? snapshot : null;
    }, { message: 'second recovery after stable reset' });

    assert.equal(recovered.restarts, 2);
    assert.match(logText(logger), /Connection stable; recovery budget reset/);

    await bot.stop();
});

test('gateway disconnect marks the bot disconnected; shardResume restores presence without a restart', async () => {
    const { bot, factory } = setup({ RECONNECT_GRACE_MS: '25' });
    await bot.start();
    const client = factory.latest('alpha');

    client.emit('shardDisconnect', { code: 1006, reason: 'connection lost' }, 0);
    assert.equal(bot.snapshot().state, STATES.RUNNING);
    assert.equal(bot.snapshot().connected, false);

    client.emit('shardReconnecting', 0);
    client.emit('shardResume', 0, 2);

    const resumed = bot.snapshot();
    assert.equal(resumed.connected, true);
    assert.equal(client.presenceHistory.length, 2);

    await sleep(50); // longer than the watchdog grace period
    assert.equal(factory.forBot('alpha').length, 1);
    assert.equal(bot.snapshot().state, STATES.RUNNING);

    await bot.stop();
});

test('gateway watchdog rebuilds the client when the connection never recovers', async () => {
    const { bot, factory, logger } = setup({ RECONNECT_GRACE_MS: '20' });
    await bot.start();
    const first = factory.latest('alpha');

    first.emit('shardDisconnect', { code: 1006, reason: 'silent drop' }, 0);
    assert.equal(bot.snapshot().connected, false);

    const recovered = await waitFor(() => {
        const snapshot = bot.snapshot();
        return snapshot.state === STATES.RUNNING && snapshot.connected && factory.forBot('alpha').length === 2 ? snapshot : null;
    }, { message: 'watchdog recovery' });

    assert.equal(recovered.restarts, 1);
    assert.equal(first.destroyed, true);
    assert.match(logText(logger), /Gateway did not recover in time/);

    await bot.stop();
});

test('a fatal gateway close code marks the bot failed without retrying', async () => {
    const { bot, factory } = setup();
    await bot.start();
    const client = factory.latest('alpha');

    client.emit('shardDisconnect', { code: 4004, reason: 'Authentication failed.' }, 0);

    const snapshot = bot.snapshot();
    assert.equal(snapshot.state, STATES.FAILED);
    assert.equal(snapshot.lastError.code, 4004);
    assert.equal(snapshot.lastError.source, 'gateway-fatal');
    assert.equal(snapshot.restarts, 0);
    assert.equal(client.destroyed, true);

    await sleep(30);
    assert.equal(factory.forBot('alpha').length, 1);
});

test('retryable client errors are logged without killing the bot; non-retryable ones fail it', async () => {
    const { bot, factory, logger } = setup();
    await bot.start();
    const client = factory.latest('alpha');

    client.emit('error', Object.assign(new Error('temporary network error'), { code: 'ECONNRESET' }));
    client.emit('shardError', new Error('transient shard error'), 0);
    client.emit('warn', 'rate limited');
    assert.equal(bot.snapshot().state, STATES.RUNNING);
    assert.equal(factory.forBot('alpha').length, 1);
    assert.match(logText(logger), /Discord client error/);
    assert.match(logText(logger), /Discord client warning/);

    client.emit('error', Object.assign(new Error('disallowed intents'), { code: 'DisallowedIntents' }));
    assert.equal(bot.snapshot().state, STATES.FAILED);
    assert.equal(bot.snapshot().lastError.code, 'DisallowedIntents');
});

test('invalidated sessions trigger automatic recovery', async () => {
    const { bot, factory } = setup({ RESTART_BASE_MS: '4', RESTART_MAX_MS: '8' });
    await bot.start();

    factory.latest('alpha').emit('invalidated');

    assert.equal(bot.snapshot().state, STATES.RECOVERING);
    const recovered = await waitFor(() => {
        const snapshot = bot.snapshot();
        return snapshot.state === STATES.RUNNING && factory.forBot('alpha').length === 2 ? snapshot : null;
    }, { message: 'recovery after invalidated event' });

    assert.equal(recovered.restarts, 1);
    await bot.stop();
});

test('updatePresence applies live updates, persists while stopped and rejects invalid input', async () => {
    const { bot, factory, logger } = setup();
    await bot.start();
    const client = factory.latest('alpha');

    const updated = bot.updatePresence({ status: 'dnd' });
    assert.equal(updated.status, 'dnd');
    assert.deepEqual(updated.activity, { type: 'watching', text: 'HvN × JP' });
    assert.deepEqual(client.lastPresence, {
        status: 'dnd',
        activities: [{ name: 'HvN × JP', type: 3 }]
    });

    const changedActivity = bot.updatePresence({ activity: { type: 'Competing', text: '  HVN Cup ' } });
    assert.equal(changedActivity.status, 'dnd');
    assert.deepEqual(changedActivity.activity, { type: 'competing', text: 'HVN Cup' });
    assert.deepEqual(client.lastPresence, {
        status: 'dnd',
        activities: [{ name: 'HVN Cup', type: 5 }]
    });

    const cleared = bot.updatePresence({ activity: null });
    assert.equal(cleared.activity, null);
    assert.deepEqual(client.lastPresence, { status: 'dnd', activities: [] });

    const callsBefore = client.presenceHistory.length;
    assert.throws(() => bot.updatePresence({ activity: { type: 'none', text: 'x' } }), /none/i);
    assert.throws(() => bot.updatePresence({ unknown: true }), /Unknown field/);
    assert.throws(() => bot.updatePresence({ status: 'offline' }), /Invalid status/);
    assert.equal(client.presenceHistory.length, callsBefore);
    assert.deepEqual(bot.snapshot().activity, null);

    await bot.stop();
    const offlineUpdate = bot.updatePresence({ status: 'online', activity: { type: 'listening', text: 'Lo-fi' } });
    assert.equal(offlineUpdate.state, STATES.STOPPED);
    assert.deepEqual(offlineUpdate.activity, { type: 'listening', text: 'Lo-fi' });

    await bot.start();
    assert.deepEqual(factory.latest('alpha').lastPresence, {
        status: 'online',
        activities: [{ name: 'Lo-fi', type: 2 }]
    });

    const serialized = JSON.stringify(logger.getEntries({ limit: 500 }));
    assert.equal(serialized.includes(TOKEN), false);
    await bot.stop();
});

test('a failing setPresence call is logged as a warning and does not take the bot offline', async () => {
    const { bot, logger } = setup({}, { alpha: { presenceThrows: true } });

    const snapshot = await bot.start();

    assert.equal(snapshot.state, STATES.RUNNING);
    assert.equal(snapshot.connected, true);
    assert.match(logText(logger), /Could not apply bot presence/);

    await bot.stop();
});

test('an invalid client from the factory fails the bot cleanly', async () => {
    const config = loadConfig({
        BOTS: 'alpha',
        BOT_ALPHA_TOKEN: TOKEN,
        RESTART_LIMIT: '0'
    });
    const logger = createLogger({ silent: true, secrets: config.secrets });
    const bot = new BotInstance({
        config: config.bots[0],
        logger,
        createClient: () => ({})
    });

    const snapshot = await bot.start();

    assert.equal(snapshot.state, STATES.FAILED);
    assert.equal(snapshot.lastError.code, 'INVALID_CLIENT');
    assert.equal(snapshot.lastError.source, 'client-create');
});
