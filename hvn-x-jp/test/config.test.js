'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
    loadConfig,
    ConfigError,
    discoverBotIds,
    normalizeBotToken,
    deriveBotId,
    buildDynamicBotConfig,
    MIN_CONTROL_TOKEN_LENGTH,
    MIN_ADMIN_PASSWORD_LENGTH,
    DEFAULT_STARTUP_STAGGER_MS
} = require('../src/config');

const ALPHA_TOKEN = 'alpha-token-0123456789abcdef';
const BETA_TOKEN = 'beta-token-fedcba9876543210';

test('loadConfig applies defaults and reads named bots from BOTS', () => {
    const config = loadConfig({
        BOTS: 'Main,Alt',
        BOT_MAIN_TOKEN: `Bot ${ALPHA_TOKEN}`,
        BOT_ALT_TOKEN: BETA_TOKEN,
        BOT_MAIN_NAME: 'HvN Guardian',
        BOT_MAIN_ACTIVITY_TYPE: 'Watching',
        BOT_MAIN_ACTIVITY_TEXT: 'HvN × JP',
        BOT_MAIN_STATUS: 'Do Not Disturb',
        BOT_MAIN_AUTO_START: 'false',
        BOT_ALT_ACTIVITY_TYPE: 'listening',
        BOT_ALT_ACTIVITY_TEXT: 'Lo-fi beats'
    });

    assert.equal(config.host, '127.0.0.1');
    assert.equal(config.port, 3000);
    assert.equal(config.logLevel, 'info');
    assert.equal(config.hasControlToken, false);
    assert.deepEqual(config.bots.map(bot => bot.id), ['main', 'alt']);

    const [main, alt] = config.bots;

    assert.equal(main.token, ALPHA_TOKEN); // "Bot " prefix stripped for convenience
    assert.equal(main.envPrefix, 'BOT_MAIN_');
    assert.equal(main.name, 'HvN Guardian');
    assert.deepEqual(main.activity, { type: 'watching', text: 'HvN × JP' });
    assert.equal(main.status, 'dnd');
    assert.equal(main.autoStart, false);

    assert.equal(alt.token, BETA_TOKEN);
    assert.equal(alt.name, 'alt');
    assert.deepEqual(alt.activity, { type: 'listening', text: 'Lo-fi beats' });
    assert.equal(alt.status, 'online'); // DEFAULT_STATUS fallback
    assert.equal(alt.autoStart, true);

    assert.equal(main.recovery.maxRestarts, 5);
    assert.equal(main.loginTimeoutMs, 30000);
    assert.equal(main.reconnectGraceMs, 30000);
    assert.equal(main.voiceReadyTimeoutMs, 15000);
    assert.equal(config.voiceReadyTimeoutMs, 15000);
});

test('voice readiness timeout can be configured globally or per bot', () => {
    const config = loadConfig({
        BOTS: 'main,alt',
        BOT_MAIN_TOKEN: ALPHA_TOKEN,
        BOT_ALT_TOKEN: BETA_TOKEN,
        VOICE_READY_TIMEOUT_MS: '9000',
        BOT_ALT_VOICE_READY_TIMEOUT_MS: '4500'
    });
    assert.equal(config.voiceReadyTimeoutMs, 9000);
    assert.equal(config.bots[0].voiceReadyTimeoutMs, 9000);
    assert.equal(config.bots[1].voiceReadyTimeoutMs, 4500);
    assert.throws(
        () => loadConfig({
            BOTS: 'main',
            BOT_MAIN_TOKEN: ALPHA_TOKEN,
            VOICE_READY_TIMEOUT_MS: '1'
        }),
        error => error instanceof ConfigError && /VOICE_READY_TIMEOUT_MS/.test(error.message)
    );
});

test('tokens and control token are non-enumerable and never serialized', () => {
    const controlToken = 'control-secret-0123456789';
    const config = loadConfig({
        BOTS: 'main',
        BOT_MAIN_TOKEN: ALPHA_TOKEN,
        CONTROL_TOKEN: controlToken
    });

    assert.equal(config.controlToken, controlToken);
    assert.deepEqual([...config.secrets], [ALPHA_TOKEN, controlToken]);

    const configJson = JSON.stringify(config);
    const botJson = JSON.stringify(config.bots[0]);
    const spreadJson = JSON.stringify({ ...config, ...config.bots[0] });

    for (const serialized of [configJson, botJson, spreadJson]) {
        assert.equal(serialized.includes(ALPHA_TOKEN), false);
        assert.equal(serialized.includes(controlToken), false);
    }

    assert.equal(Object.keys(config).includes('controlToken'), false);
    assert.equal(Object.keys(config).includes('secrets'), false);
    assert.equal(Object.keys(config.bots[0]).includes('token'), false);
});

test('auto-discovers BOT_<ID>_TOKEN keys and sorts them naturally', () => {
    const env = {
        BOT_10_TOKEN: 'token-ten-0123456789abcdef',
        BOT_2_TOKEN: 'token-two-0123456789abcdef',
        BOT_1_TOKEN: 'token-one-0123456789abcdef',
        BOT_NOTES_TOKEN_HINT: 'not a token key',
        BOT_1_ACTIVITY_TYPE: 'watching'
    };

    assert.deepEqual(discoverBotIds(env), ['1', '2', '10']);

    const config = loadConfig(env);
    assert.deepEqual(config.bots.map(bot => bot.id), ['1', '2', '10']);
    assert.deepEqual(config.bots[0].activity, { type: 'watching', text: 'HvN × JP' });
    assert.equal(config.bots[0].envPrefix, 'BOT_1_');
});

test('missing token for a BOTS entry names the env key but never a token value', () => {
    assert.throws(
        () => loadConfig({
            BOTS: 'main,ghost',
            BOT_MAIN_TOKEN: ALPHA_TOKEN
        }),
        error => {
            assert.ok(error instanceof ConfigError);
            assert.match(error.message, /BOT_GHOST_TOKEN/);
            assert.equal(error.message.includes(ALPHA_TOKEN), false);
            return true;
        }
    );
});

test('rejects duplicate tokens and whitespace-containing tokens without leaking them', () => {
    for (const duplicate of [ALPHA_TOKEN, `Bot ${ALPHA_TOKEN}`]) {
        assert.throws(
            () => loadConfig({
                BOTS: 'one,two',
                BOT_ONE_TOKEN: ALPHA_TOKEN,
                BOT_TWO_TOKEN: duplicate
            }),
            error => {
                assert.ok(error instanceof ConfigError);
                assert.match(error.message, /same token/i);
                assert.equal(error.message.includes(ALPHA_TOKEN), false);
                return true;
            }
        );
    }

    assert.throws(
        () => loadConfig({ BOT_MAIN_TOKEN: 'token with spaces' }),
        error => {
            assert.ok(error instanceof ConfigError);
            assert.match(error.message, /BOT_MAIN_TOKEN/);
            assert.equal(error.message.includes('token with spaces'), false);
            return true;
        }
    );
});

test('validates BOTS ids and rejects duplicates', () => {
    assert.throws(() => loadConfig({ BOTS: 'bad id!', BOT_BAD_TOKEN: ALPHA_TOKEN }), error => {
        assert.ok(error instanceof ConfigError);
        assert.match(error.message, /BOTS: invalid bot id/);
        return true;
    });
    assert.throws(() => loadConfig({ BOTS: 'main,MAIN', BOT_MAIN_TOKEN: ALPHA_TOKEN }), error => {
        assert.ok(error instanceof ConfigError);
        assert.match(error.message, /more than once/);
        return true;
    });
});

test('supports removing activity via none, empty text, or type none', () => {
    const config = loadConfig({
        BOTS: 'a,b,c,d',
        BOT_A_TOKEN: 'token-a-0123456789abcdef',
        BOT_B_TOKEN: 'token-b-0123456789abcdef',
        BOT_C_TOKEN: 'token-c-0123456789abcdef',
        BOT_D_TOKEN: 'token-d-0123456789abcdef',
        BOT_A_ACTIVITY_TEXT: 'none',
        BOT_B_ACTIVITY_TEXT: '   ',
        BOT_C_ACTIVITY_TYPE: 'none',
        BOT_C_ACTIVITY_TEXT: 'Ignored',
        BOT_D_ACTIVITY_TEXT: 'Minecraft'
    });

    assert.equal(config.bots[0].activity, null);
    assert.equal(config.bots[1].activity, null);
    assert.equal(config.bots[2].activity, null);
    assert.deepEqual(config.bots[3].activity, { type: 'playing', text: 'Minecraft' });
});

test('global activity/status defaults apply to every bot unless overridden', () => {
    const config = loadConfig({
        BOTS: 'one,two',
        BOT_ONE_TOKEN: 'token-one-0123456789abcdef',
        BOT_TWO_TOKEN: 'token-two-0123456789abcdef',
        DEFAULT_ACTIVITY_TYPE: 'competing',
        DEFAULT_ACTIVITY_TEXT: 'HVN Cup',
        DEFAULT_STATUS: 'idle',
        DEFAULT_AUTO_START: 'false',
        BOT_TWO_STATUS: 'online',
        BOT_TWO_AUTO_START: 'true',
        BOT_TWO_ACTIVITY_TEXT: 'none'
    });

    assert.deepEqual(config.bots[0].activity, { type: 'competing', text: 'HVN Cup' });
    assert.equal(config.bots[0].status, 'idle');
    assert.equal(config.bots[0].autoStart, false);
    assert.equal(config.bots[1].activity, null);
    assert.equal(config.bots[1].status, 'online');
    assert.equal(config.bots[1].autoStart, true);
});

test('rejects invalid per-bot presence, boolean and recovery values', () => {
    const cases = [
        [{ BOT_MAIN_ACTIVITY_TYPE: 'streaming' }, /BOT_MAIN_ACTIVITY_TYPE/],
        [{ BOT_MAIN_STATUS: 'awayish' }, /BOT_MAIN_STATUS/],
        [{ BOT_MAIN_STATUS: 'offline' }, /BOT_MAIN_STATUS/],
        [{ BOT_MAIN_AUTO_START: 'maybe' }, /BOT_MAIN_AUTO_START/],
        [{ BOT_MAIN_ACTIVITY_TEXT: 'x'.repeat(129) }, /BOT_MAIN_ACTIVITY_TEXT/],
        [{ BOT_MAIN_ACTIVITY_TEXT: 'bad\u0000text' }, /BOT_MAIN_ACTIVITY_TEXT/],
        [{ BOT_MAIN_NAME: 'bad\nname' }, /BOT_MAIN_NAME/],
        [{ BOT_MAIN_NAME: 'n'.repeat(65) }, /BOT_MAIN_NAME/],
        [{ BOT_MAIN_RESTART_LIMIT: '-1' }, /BOT_MAIN_RESTART_LIMIT/],
        [{ BOT_MAIN_RESTART_BASE_MS: '500', BOT_MAIN_RESTART_MAX_MS: '100' }, /RESTART_MAX_MS/],
        [{ LOG_LEVEL: 'verbose' }, /LOG_LEVEL/],
        [{ HEALTH_PORT: '70000' }, /HEALTH_PORT/]
    ];

    for (const [extra, pattern] of cases) {
        assert.throws(
            () => loadConfig({ BOTS: 'main', BOT_MAIN_TOKEN: ALPHA_TOKEN, ...extra }),
            error => {
                assert.ok(error instanceof ConfigError, `expected ConfigError for ${JSON.stringify(extra)}`);
                assert.match(error.message, pattern);
                return true;
            }
        );
    }
});

test('CONTROL_TOKEN enforces a minimum length and is exposed only via non-enumerable properties', () => {
    assert.throws(
        () => loadConfig({ CONTROL_TOKEN: 'short' }),
        error => {
            assert.ok(error instanceof ConfigError);
            assert.match(error.message, new RegExp(String(MIN_CONTROL_TOKEN_LENGTH)));
            assert.equal(error.message.includes('short'), false);
            return true;
        }
    );

    assert.throws(() => loadConfig({ CONTROL_TOKEN: 'has space in a long control token' }), /whitespace/);

    const config = loadConfig({ CONTROL_TOKEN: 'long-enough-control-token' });
    assert.equal(config.hasControlToken, true);
    assert.equal(config.controlToken, 'long-enough-control-token');
    assert.equal(JSON.stringify(config).includes('long-enough-control-token'), false);
});

test('health port resolution prefers HEALTH_PORT over PORT', () => {
    assert.equal(loadConfig({ PORT: '8080' }).port, 8080);
    assert.equal(loadConfig({ PORT: '8080', HEALTH_PORT: '9090' }).port, 9090);
    assert.equal(loadConfig({ PORT: '8080', HEALTH_PORT: '' }).port, 8080);
    assert.equal(loadConfig({}).port, 3000);
    assert.equal(loadConfig({ HEALTH_PORT: '0' }).port, 0);
});

test('per-bot recovery, timeout and global recovery overrides are parsed', () => {
    const config = loadConfig({
        BOTS: 'main',
        BOT_MAIN_TOKEN: ALPHA_TOKEN,
        RESTART_LIMIT: '3',
        RESTART_BASE_MS: '100',
        RESTART_MAX_MS: '800',
        RESTART_WINDOW_MS: '60000',
        RESTART_STABLE_MS: '500',
        RESTART_JITTER_RATIO: '0.1',
        LOGIN_TIMEOUT_MS: '5000',
        RECONNECT_GRACE_MS: '4000',
        BOT_MAIN_RESTART_LIMIT: '7',
        BOT_MAIN_RESTART_BASE_MS: '50',
        BOT_MAIN_RESTART_MAX_MS: '250',
        BOT_MAIN_LOGIN_TIMEOUT_MS: '2500',
        BOT_MAIN_RECONNECT_GRACE_MS: '1500',
        LOG_BUFFER_SIZE: '50',
        SHUTDOWN_TIMEOUT_MS: '2000',
        SSE_HEARTBEAT_MS: '100'
    });

    const bot = config.bots[0];
    assert.deepEqual(bot.recovery, {
        maxRestarts: 7,
        baseDelayMs: 50,
        maxDelayMs: 250,
        windowMs: 60000,
        stableAfterMs: 500,
        jitterRatio: 0.1
    });
    assert.equal(bot.loginTimeoutMs, 2500);
    assert.equal(bot.reconnectGraceMs, 1500);
    assert.equal(config.recoveryDefaults.maxRestarts, 3);
    assert.equal(config.logBufferSize, 50);
    assert.equal(config.shutdownTimeoutMs, 2000);
    assert.equal(config.sseHeartbeatMs, 100);
});

test('an empty environment produces zero bots without throwing', () => {
    const config = loadConfig({});
    assert.deepEqual(config.bots, []);
    assert.deepEqual(config.secrets, []);
    assert.equal(config.hasControlToken, false);
    assert.equal(config.hasAdminPassword, false);
    assert.equal(config.adminPassword, undefined);
    assert.equal(config.startupStaggerMs, DEFAULT_STARTUP_STAGGER_MS);
    assert.equal(DEFAULT_STARTUP_STAGGER_MS, 2500);
    assert.equal(config.startupStaggerMs, 2500);
    assert.match(config.dataDir, /data$/);
});

test('Phase 2 settings: ADMIN_PASSWORD, STARTUP_STAGGER_MS and DATA_DIR are parsed safely', () => {
    const path = require('node:path');
    const config = loadConfig({
        BOTS: 'main',
        BOT_MAIN_TOKEN: ALPHA_TOKEN,
        ADMIN_PASSWORD: 'admin-secret-value',
        STARTUP_STAGGER_MS: '1200',
        DATA_DIR: './custom-data'
    });

    assert.equal(config.hasAdminPassword, true);
    assert.equal(config.adminPassword, 'admin-secret-value');
    assert.equal(config.startupStaggerMs, 1200);
    assert.equal(config.dataDir, path.resolve('./custom-data'));
    assert.ok(config.secrets.includes('admin-secret-value'));
    const serialized = JSON.stringify(config);
    assert.equal(serialized.includes('admin-secret-value'), false);
    assert.equal(serialized.includes(ALPHA_TOKEN), false);
    // Secrets stay non-enumerable even when config is spread/copied.
    assert.deepEqual(Object.keys(config).includes('adminPassword'), false);
    assert.deepEqual(Object.keys(config).includes('secrets'), false);

    assert.equal(loadConfig({ STARTUP_STAGGER_MS: '0' }).startupStaggerMs, 0);
    assert.equal(loadConfig({ STARTUP_STAGGER_MS: '60000' }).startupStaggerMs, 60000);
    assert.equal(loadConfig({ ADMIN_PASSWORD: '        ' }).hasAdminPassword, false);
    assert.equal(loadConfig({ STARTUP_STAGGER_MS: '' }).startupStaggerMs, 2500);

    for (const bad of ['-1', '60001', 'abc', '1.5']) {
        assert.throws(() => loadConfig({ STARTUP_STAGGER_MS: bad }), ConfigError, `STARTUP_STAGGER_MS=${bad}`);
    }

    assert.throws(
        () => loadConfig({ ADMIN_PASSWORD: 'x'.repeat(MIN_ADMIN_PASSWORD_LENGTH - 1) }),
        error => {
            assert.ok(error instanceof ConfigError);
            assert.match(error.message, new RegExp(String(MIN_ADMIN_PASSWORD_LENGTH)));
            assert.equal(error.message.includes('xxx'), false);
            return true;
        }
    );
    assert.throws(() => loadConfig({ ADMIN_PASSWORD: 'x'.repeat(201) }), ConfigError);
    assert.throws(() => loadConfig({ ADMIN_PASSWORD: 'good-pass\u0007word' }), ConfigError);
    assert.throws(() => loadConfig({ DATA_DIR: 'bad\u0000dir' }), ConfigError);
    // Just at the minimum length is accepted.
    assert.equal(loadConfig({ ADMIN_PASSWORD: 'x'.repeat(MIN_ADMIN_PASSWORD_LENGTH) }).hasAdminPassword, true);
});

test('dynamic bot config helpers normalize tokens, derive ids and keep tokens non-enumerable', () => {
    assert.equal(normalizeBotToken(`  Bot ${ALPHA_TOKEN}  `), ALPHA_TOKEN);
    assert.equal(normalizeBotToken(BETA_TOKEN), BETA_TOKEN);
    for (const bad of [undefined, null, 42, '', '   ', `has space ${ALPHA_TOKEN}`, 'bad\u0007token', 'x'.repeat(513)]) {
        assert.throws(() => normalizeBotToken(bad, 'Bot token'), (error) => {
            assert.ok(error instanceof ConfigError);
            if (typeof bad === 'string' && bad.length > 50) assert.equal(error.message.includes(bad), false);
            return true;
        });
    }

    assert.equal(deriveBotId('Night Watch'), 'night-watch');
    assert.equal(deriveBotId('  HvN_Awesome!! Bot  '), 'hvn_awesome-bot');
    assert.equal(deriveBotId('Alpha'), 'alpha');
    assert.equal(deriveBotId('...'), 'bot');
    assert.equal(deriveBotId('x'.repeat(100)), 'x'.repeat(32));

    const baseConfig = loadConfig({});
    const built = buildDynamicBotConfig({
        id: 'NIGHT-WATCH',
        name: '  Night Watch  ',
        token: `Bot ${ALPHA_TOKEN}`,
        guildId: '123456789012345678'
    }, baseConfig);

    assert.equal(built.id, 'night-watch');
    assert.equal(built.name, 'Night Watch');
    assert.equal(built.origin, 'dynamic');
    assert.equal(built.guildId, '123456789012345678');
    assert.equal(built.token, ALPHA_TOKEN);
    assert.equal(built.tokenMasked, '••••••••cdef');
    assert.equal(built.status, 'online');
    assert.equal(built.autoStart, true);
    assert.equal(built.activity.type, 'playing');
    assert.match(built.activity.text, /HvN/);
    assert.equal(built.recovery.maxRestarts, 5);
    assert.equal(built.loginTimeoutMs, 30000);
    assert.equal(built.reconnectGraceMs, 30000);

    assert.deepEqual(Object.keys(built).includes('token'), false);
    const descriptor = Object.getOwnPropertyDescriptor(built, 'token');
    assert.equal(descriptor.enumerable, false);
    assert.equal(descriptor.writable, false);
    assert.equal(descriptor.configurable, false);
    const serialized = JSON.stringify(built);
    assert.equal(serialized.includes(ALPHA_TOKEN), false);
    assert.equal(serialized.includes('••••••••cdef'), true);

    for (const bad of [
        null,
        {},
        { id: 'Bad Id!', name: 'Night Watch', token: ALPHA_TOKEN },
        { id: 'night-watch', name: '   ', token: ALPHA_TOKEN },
        { id: 'night-watch', name: 'x'.repeat(65), token: ALPHA_TOKEN },
        { id: 'night-watch', name: 'Bad\u0007Name', token: ALPHA_TOKEN },
        { id: 'night-watch', name: 'Night Watch' },
        { id: 'night-watch', name: 'Night Watch', token: `bad token ${ALPHA_TOKEN}` }
    ]) {
        assert.throws(() => buildDynamicBotConfig(bad, baseConfig), (error) => {
            assert.ok(error instanceof ConfigError);
            assert.equal(error.message.includes(ALPHA_TOKEN), false);
            return true;
        });
    }
});
