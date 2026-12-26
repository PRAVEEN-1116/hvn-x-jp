'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createApp } = require('../src/app');
const {
    isControlAuthorized,
    isLoopbackAddress,
    timingSafeTokenEquals,
    isSameOriginRequest,
    normalizeRemoteAddress,
    MAX_LOGS_LIMIT,
    MAX_SSE_CLIENTS,
    MAX_BODY_BYTES
} = require('../src/health');
const { createFakeFactory, waitFor, sleep } = require('./helpers/fakes');

const ALPHA_TOKEN = 'alpha-token-0123456789abcdef';
const BETA_TOKEN = 'beta-token-fedcba9876543210';
const CONTROL_TOKEN = 'test-control-token-1234567890';
const ADMIN_PASSWORD = 'test-admin-password-123';

// Legacy integration tests focus on lifecycle/logs/SSE; they attach a test
// control token automatically. Tests that exercise auth pass `{ auth: false }`.
let autoAuthToken = null;

function makeTempDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'hvn-phase2-test-'));
}

async function makeApp(envExtra = {}, behaviors = {}, options = {}) {
    const dataDir = makeTempDir();
    const controlToken = Object.prototype.hasOwnProperty.call(envExtra, 'CONTROL_TOKEN')
        ? envExtra.CONTROL_TOKEN
        : CONTROL_TOKEN;
    autoAuthToken = controlToken || null;

    const env = {
        PORT: '0',
        HOST: '127.0.0.1',
        BOTS: 'alpha,beta',
        BOT_ALPHA_TOKEN: ALPHA_TOKEN,
        BOT_BETA_TOKEN: BETA_TOKEN,
        BOT_ALPHA_NAME: 'Alpha',
        BOT_BETA_NAME: 'Beta',
        BOT_ALPHA_ACTIVITY_TYPE: 'watching',
        BOT_ALPHA_ACTIVITY_TEXT: 'HvN × JP',
        BOT_BETA_ACTIVITY_TEXT: 'none',
        ADMIN_PASSWORD,
        DATA_DIR: dataDir,
        CONTROL_TOKEN: CONTROL_TOKEN,
        STARTUP_STAGGER_MS: '0',
        RESTART_LIMIT: '3',
        RESTART_BASE_MS: '8',
        RESTART_MAX_MS: '20',
        RESTART_WINDOW_MS: '60000',
        RESTART_STABLE_MS: '60000',
        RESTART_JITTER_RATIO: '0',
        LOGIN_TIMEOUT_MS: '100',
        RECONNECT_GRACE_MS: '30',
        SHUTDOWN_TIMEOUT_MS: '1000',
        SSE_HEARTBEAT_MS: '60',
        ...envExtra,
        ...(Object.prototype.hasOwnProperty.call(envExtra, 'DATA_DIR') ? {} : { DATA_DIR: dataDir })
    };

    const factory = createFakeFactory(behaviors);
    const app = createApp({
        env,
        createClient: factory,
        voiceLibrary: options.voiceLibrary || null,
        stdout: { write() {} },
        stderr: { write() {} }
    });

    const stop = app.stop.bind(app);
    app.stop = async () => {
        try {
            await stop();
        } finally {
            try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (error) { /* ignore */ }
        }
    };

    await app.listen();
    return { app, factory, env, dataDir, base: `http://127.0.0.1:${app.port}` };
}

async function rawRequest(base, path, options = {}) {
    const response = await fetch(base + path, options);
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch (error) { json = null; }
    return { response, status: response.status, text, json, headers: response.headers };
}

async function request(base, path, options = {}) {
    const { auth = true, headers = {}, ...rest } = options;
    const mergedHeaders = { ...headers };
    const hasControlHeader = Object.keys(mergedHeaders).some(key => key.toLowerCase() === 'x-control-token');
    if (auth && autoAuthToken && !hasControlHeader) mergedHeaders['X-Control-Token'] = autoAuthToken;
    return rawRequest(base, path, { ...rest, headers: mergedHeaders });
}

function jsonOptions(method, body, headers = {}) {
    return {
        method,
        headers: { 'Content-Type': 'application/json', ...headers },
        body: typeof body === 'string' ? body : JSON.stringify(body)
    };
}

function assertNoSecrets(text, secrets = [ALPHA_TOKEN, BETA_TOKEN]) {
    for (const secret of secrets) {
        assert.equal(String(text).includes(secret), false, 'response/log leaked a secret');
    }
}

async function openSse(base, path, headers = {}) {
    const controller = new AbortController();
    const response = await fetch(base + path, {
        headers: {
            Accept: 'text/event-stream',
            ...(autoAuthToken ? { 'X-Control-Token': autoAuthToken } : {}),
            ...headers
        },
        signal: controller.signal
    });

    if (!response.ok) {
        const text = await response.text();
        return { response, controller, body: text };
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    const readChunk = async (timeoutMs = 2000) => {
        let timer;
        try {
            const result = await Promise.race([
                reader.read(),
                new Promise((resolve, reject) => {
                    timer = setTimeout(() => reject(new Error('Timed out reading SSE stream')), timeoutMs);
                })
            ]);
            if (result.done) return false;
            buffer += decoder.decode(result.value, { stream: true });
            return true;
        } finally {
            clearTimeout(timer);
        }
    };

    const readUntil = async (predicate, timeoutMs = 2000) => {
        const startedAt = Date.now();
        while (!predicate(buffer)) {
            if (Date.now() - startedAt > timeoutMs) throw new Error(`SSE condition not met. Buffer: ${buffer.slice(-400)}`);
            const more = await readChunk(Math.max(10, timeoutMs - (Date.now() - startedAt)));
            if (!more) break;
        }
        if (!predicate(buffer)) throw new Error(`SSE stream ended before condition. Buffer: ${buffer.slice(-400)}`);
        return buffer;
    };

    const close = async () => {
        try { await reader.cancel(); } catch (error) { /* ignore */ }
        controller.abort();
    };

    return { response, controller, readChunk, readUntil, close, get buffer() { return buffer; } };
}

// ---------------------------------------------------------------------------
// Pure auth helpers
// ---------------------------------------------------------------------------

test('loopback detection handles IPv4, IPv6 and IPv4-mapped addresses', () => {
    assert.equal(normalizeRemoteAddress('::ffff:127.0.0.1'), '127.0.0.1');
    assert.equal(isLoopbackAddress('127.0.0.1'), true);
    assert.equal(isLoopbackAddress('127.8.9.10'), true);
    assert.equal(isLoopbackAddress('::1'), true);
    assert.equal(isLoopbackAddress('::ffff:127.0.0.1'), true);
    assert.equal(isLoopbackAddress('10.0.0.5'), false);
    assert.equal(isLoopbackAddress('::ffff:10.0.0.5'), false);
    assert.equal(isLoopbackAddress('203.0.113.9'), false);
    assert.equal(isLoopbackAddress(''), false);
    assert.equal(isLoopbackAddress(undefined), false);
});

test('isControlAuthorized accepts the control token or an active license session, never loopback alone', () => {
    const openConfig = { controlToken: undefined };
    const tokenConfig = { controlToken: CONTROL_TOKEN };
    const noSession = { getLicenseSession: () => null };
    const activeSession = { getLicenseSession: () => ({ license: { id: 'lic_1', maskedKey: 'HS-****-****-ABCD' } }) };
    const loopbackReq = { headers: {}, socket: { remoteAddress: '127.0.0.1' } };

    // Loopback alone no longer bypasses authentication.
    assert.equal(isControlAuthorized(loopbackReq, openConfig, noSession), false);
    assert.equal(isControlAuthorized(loopbackReq, tokenConfig, noSession), false);

    // License session works whether or not a control token is configured.
    assert.equal(isControlAuthorized(loopbackReq, openConfig, activeSession), true);
    assert.equal(isControlAuthorized(loopbackReq, tokenConfig, activeSession), true);

    // Control token header works without a session.
    const wrong = { headers: { 'x-control-token': 'wrong' }, socket: { remoteAddress: '10.1.2.3' } };
    const right = { headers: { 'x-control-token': CONTROL_TOKEN }, socket: { remoteAddress: '10.1.2.3' } };
    const rightArray = { headers: { 'x-control-token': [CONTROL_TOKEN] }, socket: { remoteAddress: '10.1.2.3' } };
    assert.equal(isControlAuthorized(wrong, tokenConfig, noSession), false);
    assert.equal(isControlAuthorized(right, tokenConfig, noSession), true);
    assert.equal(isControlAuthorized(rightArray, tokenConfig, noSession), true);
    assert.equal(isControlAuthorized(right, openConfig, noSession), false);

    // Without a license header parser, only the token header can authorize.
    assert.equal(isControlAuthorized(right, tokenConfig, null), true);
    assert.equal(isControlAuthorized(loopbackReq, openConfig, null), false);
});

test('timingSafeTokenEquals and isSameOriginRequest behave as expected', () => {
    assert.equal(timingSafeTokenEquals(CONTROL_TOKEN, CONTROL_TOKEN), true);
    assert.equal(timingSafeTokenEquals('wrong', CONTROL_TOKEN), false);
    assert.equal(timingSafeTokenEquals(undefined, CONTROL_TOKEN), false);
    assert.equal(timingSafeTokenEquals(CONTROL_TOKEN, undefined), false);

    assert.equal(isSameOriginRequest({ headers: {} }), true);
    assert.equal(isSameOriginRequest({ headers: { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000' } }), true);
    assert.equal(isSameOriginRequest({ headers: { host: '127.0.0.1:3000', origin: 'https://evil.example' } }), false);
    assert.equal(isSameOriginRequest({ headers: { host: '127.0.0.1:3000', origin: 'not a url' } }), false);
    assert.equal(isSameOriginRequest({ headers: { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000', 'sec-fetch-site': 'cross-site' } }), false);
    assert.equal(MAX_BODY_BYTES, 16 * 1024);
    assert.equal(MAX_LOGS_LIMIT, 500);
    assert.equal(MAX_SSE_CLIENTS > 0, true);
});

// ---------------------------------------------------------------------------
// Public endpoints + dashboard
// ---------------------------------------------------------------------------

test('health endpoints, static dashboard and security headers are public and leak no tokens', async (t) => {
    const { app, base } = await makeApp();
    t.after(() => app.stop());
    await app.startBots();

    for (const path of ['/health', '/status']) {
        const { status, headers, json, text } = await request(base, path);
        assert.equal(status, 200);
        assert.match(headers.get('content-type'), /application\/json/);
        assert.equal(headers.get('cache-control'), 'no-store');
        assert.equal(headers.get('x-content-type-options'), 'nosniff');
        assert.equal(headers.get('x-frame-options'), 'DENY');
        assert.match(headers.get('content-security-policy'), /default-src 'self'/);
        assert.equal(json.status, 'ok');
        assert.equal(typeof json.uptime, 'number');
        assert.ok(json.startedAt);
        assert.deepEqual(json.summary, {
            total: 2, running: 2, connected: 2, starting: 0, recovering: 0, stopped: 0, failed: 0
        });
        assert.equal(json.bots.length, 2);
        assert.equal(json.bots[0].name, 'Alpha');
        assert.deepEqual(json.bots[0].activity, { type: 'watching', text: 'HvN × JP' });
        assert.equal(json.bots[1].activity, null);
        assertNoSecrets(text);
    }

    const root = await request(base, '/');
    assert.equal(root.status, 200);
    assert.match(root.headers.get('content-type'), /text\/html/);
    const csp = root.headers.get('content-security-policy');
    assert.match(csp, /script-src 'self'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(csp, /style-src 'self' https:\/\/fonts\.googleapis\.com/);
    assert.match(csp, /font-src 'self' https:\/\/fonts\.gstatic\.com/);
    assert.match(root.text, /HEAVEN <span class="accent">SOCIETY<\/span>/);
    assert.match(root.text, /\/assets\/dashboard\.js/);
    assert.match(root.text, /src="\/logo\.png"/);
    assert.match(root.text, /HS-XXXX-XXXX-XXXX/);
    assert.equal(root.text.includes('onclick='), false);
    assert.equal(root.text.includes('<script>'), false);
    assertNoSecrets(root.text);

    const js = await request(base, '/assets/dashboard.js');
    assert.equal(js.status, 200);
    assert.match(js.headers.get('content-type'), /text\/javascript/);
    assert.match(js.text, /\/api\/events/);
    assert.match(js.text, /\/api\/master\//);
    assert.match(js.text, /\/voice\/join/);

    const css = await request(base, '/assets/styles.css');
    assert.equal(css.status, 200);
    assert.match(css.headers.get('content-type'), /text\/css/);
    assert.match(css.text, /#05070B/);
    assert.match(css.text, /#0D1117/);
    assert.match(css.text, /#1E293B/);
    assert.match(css.text, /#00D4FF/);

    const logo = await request(base, '/logo.png');
    assert.equal(logo.status, 200);
    assert.match(logo.headers.get('content-type'), /image\/png/);

    const favicon = await request(base, '/favicon.ico');
    assert.equal(favicon.status, 200);
    assert.match(favicon.headers.get('content-type'), /image\/png/);

    const adminPage = await request(base, '/admin');
    assert.equal(adminPage.status, 200);
    assert.match(adminPage.headers.get('content-type'), /text\/html/);
    assert.match(adminPage.text, /HEAVEN <span class="accent">SOCIETY<\/span>/);
    assert.match(adminPage.text, /\/assets\/admin\.js/);
    assert.equal(adminPage.text.includes('onclick='), false);
    assertNoSecrets(adminPage.text);

    const adminJs = await request(base, '/assets/admin.js');
    assert.equal(adminJs.status, 200);
    assert.match(adminJs.headers.get('content-type'), /text\/javascript/);
    assert.match(adminJs.text, /\/api\/admin\/licenses/);

    const traversal = await request(base, '/assets/..%2Fsrc%2Fconfig.js');
    assert.equal(traversal.status, 404);
    const unknown = await request(base, '/does-not-exist');
    assert.equal(unknown.status, 404);
    assert.equal(unknown.json.code, 'NOT_FOUND');

    const healthPost = await request(base, '/health', { method: 'POST' });
    assert.equal(healthPost.status, 405);
    assert.equal(healthPost.headers.get('allow'), 'GET');
    assert.equal(healthPost.json.code, 'METHOD_NOT_ALLOWED');

    const rootPost = await request(base, '/', { method: 'POST' });
    assert.equal(rootPost.status, 405);

    const api = await request(base, '/api/bots');
    assert.equal(api.status, 200);
    assert.equal(api.json.ok, true);
    assert.equal(api.json.bots.length, 2);
    assertNoSecrets(api.text);

    // Authentication is required even on loopback.
    const unauth = await request(base, '/api/bots', { auth: false });
    assert.equal(unauth.status, 401);
    assert.equal(unauth.json.code, 'UNAUTHORIZED');
});

// ---------------------------------------------------------------------------
// Control API
// ---------------------------------------------------------------------------

test('individual start, stop and restart work through the control API without affecting other bots', async (t) => {
    const { app, factory, base } = await makeApp();
    t.after(() => app.stop());
    await app.startBots();

    const alphaBefore = factory.latest('alpha');
    const betaBefore = factory.latest('beta');

    const stopped = await request(base, '/api/bots/alpha/stop', { method: 'POST' });
    assert.equal(stopped.status, 200);
    assert.equal(stopped.json.ok, true);
    assert.equal(stopped.json.action, 'stop');
    assert.equal(stopped.json.bot.state, 'stopped');
    assert.equal(alphaBefore.destroyed, true);
    assert.equal(betaBefore.destroyed, false);
    assertNoSecrets(stopped.text);

    const healthAfterStop = await request(base, '/health');
    assert.equal(healthAfterStop.json.summary.running, 1);
    assert.equal(healthAfterStop.json.summary.connected, 1);
    assert.equal(healthAfterStop.json.summary.stopped, 1);
    assert.equal(healthAfterStop.json.status, 'ok');

    const beta = await request(base, '/api/bots/beta');
    assert.equal(beta.status, 200);
    assert.equal(beta.json.bot.id, 'beta');
    assert.equal(beta.json.bot.state, 'running');
    assert.equal(factory.latest('beta'), betaBefore);

    const started = await request(base, '/api/bots/alpha/start', { method: 'POST' });
    assert.equal(started.status, 200);
    assert.equal(started.json.action, 'start');
    assert.equal(started.json.bot.state, 'running');
    assert.equal(started.json.bot.connected, true);
    assert.equal(factory.forBot('alpha').length, 2);
    assert.equal(factory.latest('beta'), betaBefore);

    // Starting an already running bot is idempotent.
    const startedAgain = await request(base, '/api/bots/alpha/start', { method: 'POST' });
    assert.equal(startedAgain.status, 200);
    assert.equal(startedAgain.json.bot.state, 'running');
    assert.equal(factory.forBot('alpha').length, 2);

    const alphaRunning = factory.latest('alpha');
    const restarted = await request(base, '/api/bots/beta/restart', { method: 'POST' });
    assert.equal(restarted.status, 200);
    assert.equal(restarted.json.action, 'restart');
    assert.equal(restarted.json.bot.state, 'running');
    assert.equal(factory.forBot('beta').length, 2);
    assert.equal(betaBefore.destroyed, true);
    assert.equal(factory.latest('alpha'), alphaRunning);
    assert.equal(alphaRunning.destroyed, false);

    const stoppedBeta = await request(base, '/api/bots/beta/stop', { method: 'POST' });
    assert.equal(stoppedBeta.json.bot.state, 'stopped');
    const health = await request(base, '/health');
    assert.equal(health.json.bots.find(bot => bot.id === 'beta').state, 'stopped');
    assert.equal(health.json.bots.find(bot => bot.id === 'alpha').state, 'running');

    // Unknown bots / routes / methods.
    const missing = await request(base, '/api/bots/ghost/start', { method: 'POST' });
    assert.equal(missing.status, 404);
    assert.equal(missing.json.code, 'BOT_NOT_FOUND');
    assertNoSecrets(missing.text);

    const wrongMethod = await request(base, '/api/bots/alpha/start');
    assert.equal(wrongMethod.status, 405);
    assert.equal(wrongMethod.headers.get('allow'), 'POST');

    const wrongBotMethod = await request(base, '/api/bots/alpha', { method: 'POST' });
    assert.equal(wrongBotMethod.status, 405);
    assert.equal(wrongBotMethod.headers.get('allow'), 'GET');

    const unknownApi = await request(base, '/api/nope');
    assert.equal(unknownApi.status, 404);
    assert.equal(unknownApi.json.code, 'NOT_FOUND');

    const logs = await request(base, '/api/logs?limit=200');
    assert.equal(logs.status, 200);
    assert.ok(logs.json.logs.some(entry => entry.scope === 'engine:bot:alpha' && entry.message === 'Bot stopped'));
    assert.ok(logs.json.logs.some(entry => entry.message === 'Restarting bot'));
    assertNoSecrets(logs.text);
});

test('presence API validates input, updates only the target bot and rejects cross-origin writes', async (t) => {
    const { app, factory, base } = await makeApp();
    t.after(() => app.stop());
    await app.startBots();

    const updated = await request(base, '/api/bots/alpha/presence', jsonOptions('PATCH', {
        status: 'dnd',
        activity: { type: 'Watching', text: '  HvN × JP  ' }
    }));
    assert.equal(updated.status, 200);
    assert.equal(updated.json.bot.status, 'dnd');
    assert.deepEqual(updated.json.bot.activity, { type: 'watching', text: 'HvN × JP' });
    assert.deepEqual(factory.latest('alpha').lastPresence, {
        status: 'dnd',
        activities: [{ name: 'HvN × JP', type: 3 }]
    });
    assert.deepEqual(factory.latest('beta').lastPresence, { status: 'online', activities: [] }); // beta untouched by alpha's update
    assertNoSecrets(updated.text);

    const statusOnly = await request(base, '/api/bots/alpha/presence', jsonOptions('PATCH', { status: 'idle' }));
    assert.equal(statusOnly.status, 200);
    assert.equal(statusOnly.json.bot.status, 'idle');
    assert.deepEqual(statusOnly.json.bot.activity, { type: 'watching', text: 'HvN × JP' });

    const cleared = await request(base, '/api/bots/alpha/presence', jsonOptions('PATCH', { activity: null }));
    assert.equal(cleared.status, 200);
    assert.equal(cleared.json.bot.activity, null);
    assert.equal(cleared.json.bot.status, 'idle');
    assert.deepEqual(factory.latest('alpha').lastPresence, { status: 'idle', activities: [] });

    const setBeta = await request(base, '/api/bots/beta/presence', jsonOptions('PATCH', {
        status: 'online',
        activity: { text: 'Minecraft' }
    }));
    assert.equal(setBeta.status, 200);
    assert.deepEqual(setBeta.json.bot.activity, { type: 'playing', text: 'Minecraft' });
    assert.deepEqual(factory.latest('beta').lastPresence, {
        status: 'online',
        activities: [{ name: 'Minecraft', type: 0 }]
    });
    assert.equal(factory.latest('alpha').lastPresence.activities.length, 0);

    // Invalid payloads
    const invalidStatus = await request(base, '/api/bots/alpha/presence', jsonOptions('PATCH', { status: 'offline' }));
    assert.equal(invalidStatus.status, 400);
    assert.equal(invalidStatus.json.code, 'VALIDATION_ERROR');

    for (const body of [
        { foo: 1 },
        { status: '' },
        { activity: { type: 'none', text: 'x' } },
        { activity: { type: 'listening', text: '' } },
        { activity: { type: 'listening', text: 'x', extra: true } },
        { activity: 'Minecraft' },
        {}
    ]) {
        const invalid = await request(base, '/api/bots/alpha/presence', jsonOptions('PATCH', body));
        assert.equal(invalid.status, 400, `expected 400 for ${JSON.stringify(body)}`);
        assert.equal(invalid.json.ok, false);
    }

    const invalidJson = await request(base, '/api/bots/alpha/presence', jsonOptions('PATCH', '{not-json'));
    assert.equal(invalidJson.status, 400);
    assert.equal(invalidJson.json.code, 'INVALID_JSON');

    const wrongType = await request(base, '/api/bots/alpha/presence', {
        method: 'PATCH',
        headers: { 'Content-Type': 'text/plain' },
        body: JSON.stringify({ status: 'online' })
    });
    assert.equal(wrongType.status, 415);
    assert.equal(wrongType.json.code, 'UNSUPPORTED_MEDIA_TYPE');

    const emptyBody = await request(base, '/api/bots/alpha/presence', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: ''
    });
    assert.equal(emptyBody.status, 400);
    assert.equal(emptyBody.json.code, 'EMPTY_BODY');

    const tooLarge = await request(base, '/api/bots/alpha/presence', jsonOptions('PATCH', {
        status: 'online',
        activity: { type: 'playing', text: 'x'.repeat(MAX_BODY_BYTES + 100) }
    }));
    assert.equal(tooLarge.status, 413);
    assert.equal(tooLarge.json.code, 'PAYLOAD_TOO_LARGE');

    const missingBot = await request(base, '/api/bots/ghost/presence', jsonOptions('PATCH', { status: 'online' }));
    assert.equal(missingBot.status, 404);
    assert.equal(missingBot.json.code, 'BOT_NOT_FOUND');

    const wrongMethod = await request(base, '/api/bots/alpha/presence');
    assert.equal(wrongMethod.status, 405);
    assert.equal(wrongMethod.headers.get('allow'), 'PATCH');

    // State is untouched after all failed requests.
    assert.deepEqual(app.engine.getBot('alpha').snapshot().activity, null);
    assert.equal(app.engine.getBot('alpha').snapshot().status, 'idle');

    // CSRF / cross-origin protection on writes
    const crossOrigin = await request(base, '/api/bots/alpha/presence', jsonOptions('PATCH', { status: 'online' }, {
        Origin: 'https://evil.example'
    }));
    assert.equal(crossOrigin.status, 403);
    assert.equal(crossOrigin.json.code, 'CROSS_ORIGIN_FORBIDDEN');

    const crossSiteFetch = await request(base, '/api/bots/alpha/stop', {
        method: 'POST',
        headers: { 'Sec-Fetch-Site': 'cross-site', Origin: base }
    });
    assert.equal(crossSiteFetch.status, 403);
    assert.equal(app.engine.getBot('alpha').snapshot().state, 'running');

    const sameOrigin = await request(base, '/api/bots/alpha/presence', jsonOptions('PATCH', { status: 'online' }, {
        Origin: base,
        'Sec-Fetch-Site': 'same-origin'
    }));
    assert.equal(sameOrigin.status, 200);
    assert.equal(sameOrigin.json.bot.status, 'online');
});

test('automatic crash recovery is visible through health and logs, and manual stop prevents further restarts', async (t) => {
    const { app, factory, base } = await makeApp();
    t.after(() => app.stop());
    await app.startBots();

    const initialHealth = await request(base, '/health');
    assert.equal(initialHealth.json.status, 'ok');

    app.engine.getBot('alpha').reportCrash(new Error('integration crash'), 'integration-test');

    const degraded = await request(base, '/health');
    assert.equal(degraded.json.status, 'degraded');
    assert.equal(degraded.json.summary.recovering, 1);
    const recoveringBot = degraded.json.bots.find(bot => bot.id === 'alpha');
    assert.equal(recoveringBot.state, 'recovering');
    assert.equal(recoveringBot.connected, false);
    assert.equal(recoveringBot.lastError.message, 'integration crash');
    assert.equal(recoveringBot.lastError.source, 'integration-test');
    assertNoSecrets(degraded.text);

    await waitFor(async () => {
        const health = await request(base, '/health');
        const alpha = health.json.bots.find(bot => bot.id === 'alpha');
        return health.json.status === 'ok' && alpha.state === 'running' && alpha.connected && alpha.restarts === 1;
    }, { timeout: 3000, interval: 15, message: 'alpha to recover via the API' });

    assert.equal(factory.forBot('alpha').length, 2);
    assert.equal(factory.forBot('beta').length, 1);

    const logs = await request(base, '/api/logs?limit=300');
    const messages = logs.json.logs.map(entry => entry.message);
    assert.ok(messages.includes('Bot crashed; scheduling automatic restart'));
    assert.ok(messages.includes('Starting automatic recovery'));
    assert.ok(messages.includes('Connected to Discord'));
    assertNoSecrets(logs.text);

    // Manual stop must cancel any recovery and stay stopped.
    const stopped = await request(base, '/api/bots/alpha/stop', { method: 'POST' });
    assert.equal(stopped.json.bot.state, 'stopped');
    await sleep(60);
    const finalHealth = await request(base, '/health');
    const alpha = finalHealth.json.bots.find(bot => bot.id === 'alpha');
    assert.equal(alpha.state, 'stopped');
    assert.equal(factory.forBot('alpha').length, 2);
});

// ---------------------------------------------------------------------------
// Logs + SSE
// ---------------------------------------------------------------------------

test('logs API filters entries and SSE streams live logs with heartbeats and replay', async (t) => {
    const { app, base } = await makeApp();
    t.after(() => app.stop());
    await app.startBots();

    const all = await request(base, '/api/logs?limit=500');
    assert.equal(all.status, 200);
    assert.ok(all.json.logs.length >= 2);
    for (const entry of all.json.logs) {
        assert.equal(typeof entry.id, 'number');
        assert.equal(typeof entry.timestamp, 'string');
        assert.ok(['debug', 'info', 'warn', 'error'].includes(entry.level));
        assert.equal(typeof entry.message, 'string');
    }
    assertNoSecrets(all.text);

    const limited = await request(base, '/api/logs?limit=2');
    assert.equal(limited.json.logs.length, 2);

    const warnings = await request(base, '/api/logs?level=warn&limit=100');
    assert.ok(warnings.json.logs.every(entry => entry.level === 'warn' || entry.level === 'error'));

    const maxId = all.json.logs.at(-1).id;
    await request(base, '/api/bots/alpha/presence', jsonOptions('PATCH', { status: 'idle' }));
    const since = await request(base, '/api/logs?sinceId=' + maxId);
    assert.ok(since.json.logs.length >= 1);
    assert.ok(since.json.logs.every(entry => entry.id > maxId));
    assert.ok(since.json.logs.some(entry => entry.message === 'Presence updated'));

    for (const query of ['level=nope', 'limit=0', 'limit=501', 'limit=abc', 'sinceId=-1', 'sinceId=abc']) {
        const bad = await request(base, '/api/logs?' + query);
        assert.equal(bad.status, 400, `expected 400 for ${query}`);
    }

    const stream = await openSse(base, '/api/events?replay=0');
    assert.equal(stream.response.status, 200);
    assert.match(stream.response.headers.get('content-type'), /text\/event-stream/);
    assert.match(stream.response.headers.get('cache-control'), /no-cache/);
    assert.equal(stream.response.headers.get('x-accel-buffering'), 'no');

    await stream.readUntil(text => text.includes('event: ready'));
    assert.match(stream.buffer, /event: ready\ndata: \{"replayed":0\}/);

    await request(base, '/api/bots/alpha/stop', { method: 'POST' });
    await stream.readUntil(text => text.includes('event: log') && text.includes('"Bot stopped"'));
    assert.equal(stream.buffer.includes(ALPHA_TOKEN), false);
    assert.match(stream.buffer, /"scope":"engine:bot:alpha"/);

    // Heartbeat comments keep the connection alive.
    await stream.readUntil(text => text.includes(': ping'));
    assertNoSecrets(stream.buffer);

    await stream.close();
    await waitFor(() => app.health.sseClients.size === 0, { timeout: 1000, message: 'SSE client cleanup' });

    // Replay includes recent entries and reports how many were replayed.
    const replay = await openSse(base, '/api/events?replay=5');
    await replay.readUntil(text => text.includes('event: ready'));
    const readyLine = replay.buffer.split('\n').find(line => line.startsWith('data: {"replayed"'));
    const replayed = JSON.parse(readyLine.slice('data: '.length)).replayed;
    assert.ok(replayed >= 1 && replayed <= 5);
    assert.ok((replay.buffer.match(/event: log/g) || []).length >= 1);
    await replay.close();
    await waitFor(() => app.health.sseClients.size === 0, { timeout: 1000, message: 'replay SSE cleanup' });

    const invalidReplay = await openSse(base, '/api/events?replay=abc');
    assert.equal(invalidReplay.response.status, 400);
    assert.match(invalidReplay.body, /INVALID_REPLAY/);

    const wrongMethod = await request(base, '/api/events', { method: 'POST' });
    assert.equal(wrongMethod.status, 405);
    assert.equal(wrongMethod.headers.get('allow'), 'GET');
});

// ---------------------------------------------------------------------------
// Auth modes
// ---------------------------------------------------------------------------

test('with CONTROL_TOKEN set, every /api route requires it while /health stays public', async (t) => {
    const { app, factory, base } = await makeApp({ CONTROL_TOKEN });
    t.after(() => app.stop());
    await app.startBots();

    const secrets = [ALPHA_TOKEN, BETA_TOKEN, CONTROL_TOKEN];

    const health = await request(base, '/health');
    assert.equal(health.status, 200);
    assertNoSecrets(health.text, secrets);

    const root = await request(base, '/');
    assert.equal(root.status, 200);
    assertNoSecrets(root.text, secrets);

    for (const [method, path, body] of [
        ['GET', '/api/bots'],
        ['GET', '/api/bots/alpha'],
        ['POST', '/api/bots/alpha/stop'],
        ['PATCH', '/api/bots/alpha/presence', { status: 'idle' }],
        ['GET', '/api/logs'],
        ['GET', '/api/events']
    ]) {
        const noToken = await request(base, path, {
            ...(method === 'GET' ? { method } : jsonOptions(method, body)),
            auth: false
        });
        assert.equal(noToken.status, 401, `${method} ${path} without token`);
        assert.equal(noToken.json.code, 'UNAUTHORIZED');
        assertNoSecrets(noToken.text, secrets);

        const wrongToken = await request(base, path, {
            ...(method === 'GET' ? { method } : jsonOptions(method, body)),
            headers: {
                ...(method === 'GET' ? {} : { 'Content-Type': 'application/json' }),
                'X-Control-Token': 'wrong-token-000000000000'
            }
        });
        assert.equal(wrongToken.status, 401, `${method} ${path} with wrong token`);
    }

    // Query-string tokens are not accepted.
    const queryToken = await request(base, `/api/bots?token=${CONTROL_TOKEN}`, { auth: false });
    assert.equal(queryToken.status, 401);

    assert.equal(app.engine.getBot('alpha').snapshot().state, 'running');
    assert.equal(app.engine.getBot('alpha').snapshot().status, 'online');
    assert.equal(factory.latest('alpha').lastPresence.status, 'online');

    const auth = { 'X-Control-Token': CONTROL_TOKEN };

    const bots = await request(base, '/api/bots', { headers: auth });
    assert.equal(bots.status, 200);
    assert.equal(bots.json.bots.length, 2);
    assertNoSecrets(bots.text, secrets);

    const stopped = await request(base, '/api/bots/alpha/stop', { method: 'POST', headers: auth });
    assert.equal(stopped.status, 200);
    assert.equal(stopped.json.bot.state, 'stopped');
    assertNoSecrets(stopped.text, secrets);

    const presence = await request(base, '/api/bots/beta/presence', jsonOptions('PATCH', { status: 'dnd' }, auth));
    assert.equal(presence.status, 200);
    assert.equal(presence.json.bot.status, 'dnd');

    const logs = await request(base, '/api/logs?limit=200', { headers: auth });
    assert.equal(logs.status, 200);
    assert.ok(logs.json.logs.length > 0);
    assertNoSecrets(logs.text, secrets);

    // The control header still requires the correct value; the token is never logged.
    const stream = await openSse(base, '/api/events?replay=0', auth);
    assert.equal(stream.response.status, 200);
    await stream.readUntil(text => text.includes('event: ready'));
    await request(base, '/api/bots/alpha/start', { method: 'POST', headers: auth });
    await stream.readUntil(text => text.includes('"Starting bot"'));
    assertNoSecrets(stream.buffer, secrets);
    await stream.close();
    await waitFor(() => app.health.sseClients.size === 0, { timeout: 1000, message: 'auth SSE cleanup' });
});

test('login and session endpoints are public; control endpoints reject anonymous callers', async (t) => {
    const { app, base } = await makeApp({ CONTROL_TOKEN: '' });
    t.after(() => app.stop());
    await app.startBots();

    const session = await request(base, '/api/auth/session', { auth: false });
    assert.equal(session.status, 200);
    assert.deepEqual(session.json, { ok: true, authenticated: false, license: null });

    const adminSession = await request(base, '/api/admin/session', { auth: false });
    assert.equal(adminSession.status, 200);
    assert.equal(adminSession.json.enabled, true);
    assert.equal(adminSession.json.authenticated, false);

    const bots = await request(base, '/api/bots', { auth: false });
    assert.equal(bots.status, 401);
    assert.equal(bots.json.code, 'UNAUTHORIZED');

    const adminList = await request(base, '/api/admin/licenses', { auth: false });
    assert.equal(adminList.status, 401);
    assert.equal(adminList.json.code, 'UNAUTHORIZED');

    const loginWithoutKey = await rawRequest(base, '/api/auth/license', jsonOptions('POST', {}));
    assert.equal(loginWithoutKey.status, 400);
    assert.equal(loginWithoutKey.json.code, 'VALIDATION_ERROR');
});

// ---------------------------------------------------------------------------
// Zero-bot startup + shutdown
// ---------------------------------------------------------------------------

test('app starts with zero bots, serves health/dashboard and logs a setup hint', async (t) => {
    const loggerLines = [];
    const dataDir = makeTempDir();
    const app = createApp({
        env: {
            PORT: '0',
            HOST: '127.0.0.1',
            SSE_HEARTBEAT_MS: '60',
            DATA_DIR: dataDir,
            CONTROL_TOKEN
        },
        createClient: createFakeFactory(),
        stdout: { write: line => loggerLines.push(line) },
        stderr: { write: line => loggerLines.push(line) }
    });
    t.after(async () => {
        await app.stop();
        try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (error) { /* ignore */ }
    });

    await app.start();
    const base = `http://127.0.0.1:${app.port}`;
    const auth = { headers: { 'X-Control-Token': CONTROL_TOKEN } };

    const health = await request(base, '/health');
    assert.equal(health.status, 200);
    assert.equal(health.json.status, 'ok');
    assert.deepEqual(health.json.summary, {
        total: 0, running: 0, connected: 0, starting: 0, recovering: 0, stopped: 0, failed: 0
    });
    assert.deepEqual(health.json.bots, []);

    const bots = await request(base, '/api/bots', auth);
    assert.equal(bots.status, 200);
    assert.deepEqual(bots.json.bots, []);

    const logs = await request(base, '/api/logs?limit=50', auth);
    assert.ok(logs.json.logs.some(entry => /No bots configured/.test(entry.message)));
    assert.ok(loggerLines.some(line => /No bots configured/.test(line)));
    assert.ok(loggerLines.some(line => /Health server listening/.test(line)));
});

test('shutdown closes active SSE connections and is safe to call twice', async () => {
    const { app, base } = await makeApp();
    await app.startBots();

    const stream = await openSse(base, '/api/events?replay=0');
    await stream.readUntil(text => text.includes('event: ready'));

    await app.stop();
    await app.stop();

    assert.equal(app.health.sseClients.size, 0);

    // The stream may still deliver buffered frames before reporting done.
    let closed = false;
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
        try {
            const more = await stream.readChunk(Math.max(10, deadline - Date.now()));
            if (!more) {
                closed = true;
                break;
            }
        } catch (error) {
            closed = true; // aborted stream also counts as closed
            break;
        }
    }
    assert.equal(closed, true);
    assert.equal(app.health.server, null);
});
