'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createApp } = require('../src/app');
const { createFakeFactory, createFakeVoiceLibrary } = require('./helpers/fakes');

const ALPHA_TOKEN = 'alpha-token-0123456789abcdef';
const BETA_TOKEN = 'beta-token-fedcba9876543210';
const CONTROL_TOKEN = 'phase2-control-token-1234567890';
const ADMIN_PASSWORD = 'phase2-admin-password-123';

const LICENSE_PATTERN = /^HS-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/;

const GUILD_A = '100000000000000001';
const GUILD_B = '100000000000000002';
const CH_A_LOUNGE = '200000000000000001';
const CH_A_STAGE = '200000000000000002';
const CH_A_TEXT = '200000000000000003';
const CH_B_LOUNGE = '300000000000000001';

const GUILDS = {
    [GUILD_A]: {
        name: 'Heaven HQ',
        memberCount: 4321,
        channels: [
            { id: CH_A_LOUNGE, name: 'General Lounge', type: 2, members: 5 },
            { id: CH_A_STAGE, name: 'Town Hall', type: 13, members: 2 },
            { id: CH_A_TEXT, name: 'text-chat', type: 0 }
        ]
    },
    [GUILD_B]: {
        name: 'Beta Base',
        memberCount: 55,
        channels: [
            { id: CH_B_LOUNGE, name: 'Beta Lounge', type: 2, members: 1 }
        ]
    }
};

function makeTempDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'hvn-phase2-int-'));
}

async function makeApp(envExtra = {}, behaviors = {}, options = {}) {
    const dataDir = makeTempDir();
    const env = {
        PORT: '0',
        HOST: '127.0.0.1',
        BOTS: 'alpha,beta',
        BOT_ALPHA_TOKEN: ALPHA_TOKEN,
        BOT_BETA_TOKEN: BETA_TOKEN,
        BOT_ALPHA_NAME: 'Alpha',
        BOT_BETA_NAME: 'Beta',
        BOT_ALPHA_ACTIVITY_TYPE: 'watching',
        BOT_ALPHA_ACTIVITY_TEXT: 'HvN Ã— JP',
        BOT_BETA_ACTIVITY_TEXT: 'none',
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

    const factory = createFakeFactory(behaviors);
    const app = createApp({
        env,
        createClient: factory,
        voiceLibrary: options.voiceLibrary || null,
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

    return { app, factory, env, dataDir, base, stop };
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

function assertNoSecrets(text, secrets = []) {
    const all = [ALPHA_TOKEN, BETA_TOKEN, ADMIN_PASSWORD, ...secrets];
    for (const secret of all) {
        assert.equal(String(text).includes(secret), false, 'response leaked a secret');
    }
}

async function loginAdmin(base, password = ADMIN_PASSWORD) {
    const result = await rawRequest(base, '/api/admin/login', jsonOptions('POST', { password }));
    return { ...result, cookie: result.status === 200 ? cookiePair(result.headers.get('set-cookie')) : null };
}

async function loginLicense(base, key) {
    const result = await rawRequest(base, '/api/auth/license', jsonOptions('POST', { key }));
    return { ...result, cookie: result.status === 200 ? cookiePair(result.headers.get('set-cookie')) : null };
}

// ---------------------------------------------------------------------------
// License login, sessions, control API and CSRF
// ---------------------------------------------------------------------------

test('license login via an admin-generated key unlocks the control API; logout ends the session', async (t) => {
    const ctx = await makeApp();
    t.after(ctx.stop);
    const { app, base } = ctx;
    await app.startBots();

    // Dashboard + login page are public.
    const page = await rawRequest(base, '/');
    assert.equal(page.status, 200);
    assert.match(page.text, /id="license-form"/);
    assertNoSecrets(page.text);

    const anonymous = await rawRequest(base, '/api/bots');
    assert.equal(anonymous.status, 401);
    assert.equal(anonymous.json.code, 'UNAUTHORIZED');

    const admin = await loginAdmin(base);
    assert.equal(admin.status, 200);
    assert.equal(admin.cookie.startsWith('hs_admin='), true);

    // The admin cookie alone must not authorize the control API.
    const adminOnly = await rawRequest(base, '/api/bots', { headers: { Cookie: admin.cookie } });
    assert.equal(adminOnly.status, 401);

    const created = await rawRequest(base, '/api/admin/licenses', jsonOptions('POST', { label: 'Member One' }, { Cookie: admin.cookie }));
    assert.equal(created.status, 201);
    const key = created.json.license.key;
    assert.match(key, LICENSE_PATTERN);

    // Wrong key / malformed body.
    const wrong = await loginLicense(base, 'HS-AAAA-BBBB-CCCC');
    assert.equal(wrong.status, 401);
    assert.equal(wrong.json.code, 'INVALID_LICENSE');
    assert.equal(wrong.headers.get('set-cookie'), null);

    const empty = await rawRequest(base, '/api/auth/license', jsonOptions('POST', {}));
    assert.equal(empty.status, 400);
    assert.equal(empty.json.code, 'VALIDATION_ERROR');

    const wrongMethod = await rawRequest(base, '/api/auth/license');
    assert.equal(wrongMethod.status, 405);
    assert.equal(wrongMethod.headers.get('allow'), 'POST');

    // Login accepts lowercase / space-separated keys and never echoes the raw key.
    const login = await loginLicense(base, key.toLowerCase().replace(/-/g, ' '));
    assert.equal(login.status, 200);
    assert.equal(login.json.ok, true);
    assert.deepEqual(login.json.license, {
        id: created.json.license.id,
        maskedKey: `HS-****-****-${key.slice(-4)}`,
        label: 'Member One',
        createdAt: created.json.license.createdAt
    });
    assert.equal('expiresAt' in login.json.license, false);
    assert.equal(login.text.includes(key), false);
    assert.equal(login.text.includes(key.toLowerCase()), false);
    assertNoSecrets(login.text);

    const setCookie = login.headers.get('set-cookie');
    assert.match(setCookie, /^hs_license=/);
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Lax/);
    assert.match(setCookie, /Max-Age=2592000/);
    assert.match(setCookie, /Path=\//);
    assert.equal(setCookie.includes('Secure'), false, 'plain local HTTP must not set Secure');

    const memberOnly = await rawRequest(base, '/api/bots', { headers: { Cookie: login.cookie } });
    assert.equal(memberOnly.status, 200);
    assert.equal(memberOnly.json.bots.length, 2);
    assertNoSecrets(memberOnly.text);

    const session = await rawRequest(base, '/api/auth/session', { headers: { Cookie: login.cookie } });
    assert.equal(session.status, 200);
    assert.equal(session.json.authenticated, true);
    assert.equal(session.json.license.id, created.json.license.id);
    assert.equal(session.text.includes(key), false);

    // A license session cannot access the admin API.
    const adminRoute = await rawRequest(base, '/api/admin/licenses', { headers: { Cookie: login.cookie } });
    assert.equal(adminRoute.status, 401);
    assert.equal(adminRoute.json.code, 'UNAUTHORIZED');

    // Control routes work with the license cookie (no control token configured).
    const stopped = await rawRequest(base, '/api/bots/alpha/stop', { method: 'POST', headers: { Cookie: login.cookie } });
    assert.equal(stopped.status, 200);
    assert.equal(stopped.json.bot.state, 'stopped');
    const logs = await rawRequest(base, '/api/logs?limit=100', { headers: { Cookie: login.cookie } });
    assert.equal(logs.status, 200);
    assert.ok(logs.json.logs.some(entry => entry.message === 'Bot stopped'));

    // Cross-origin writes are rejected even with a valid session / key.
    const evilOrigin = await rawRequest(base, '/api/auth/license', jsonOptions('POST', { key }, {
        Origin: 'https://evil.example'
    }));
    assert.equal(evilOrigin.status, 403);
    assert.equal(evilOrigin.json.code, 'CROSS_ORIGIN_FORBIDDEN');

    const crossStart = await rawRequest(base, '/api/bots/alpha/start', {
        method: 'POST',
        headers: { Cookie: login.cookie, Origin: 'https://evil.example' }
    });
    assert.equal(crossStart.status, 403);
    assert.equal(crossStart.json.code, 'CROSS_ORIGIN_FORBIDDEN');

    const crossSite = await rawRequest(base, '/api/auth/logout', {
        method: 'POST',
        headers: { Cookie: login.cookie, 'Sec-Fetch-Site': 'cross-site' }
    });
    assert.equal(crossSite.status, 403);

    // Same-origin writes are accepted.
    const sameOriginStart = await rawRequest(base, '/api/bots/alpha/start', {
        method: 'POST',
        headers: { Cookie: login.cookie, Origin: base }
    });
    assert.equal(sameOriginStart.status, 200);
    assert.equal(sameOriginStart.json.bot.state, 'running');

    // Logout clears the cookie and invalidates the session server-side.
    const logout = await rawRequest(base, '/api/auth/logout', {
        method: 'POST',
        headers: { Cookie: login.cookie, Origin: base }
    });
    assert.equal(logout.status, 200);
    assert.match(logout.headers.get('set-cookie'), /^hs_license=;.*Max-Age=0/);

    const afterLogout = await rawRequest(base, '/api/bots', { headers: { Cookie: login.cookie } });
    assert.equal(afterLogout.status, 401);

    const sessionAfter = await rawRequest(base, '/api/auth/session', { headers: { Cookie: login.cookie } });
    assert.equal(sessionAfter.json.authenticated, false);
    assert.equal(sessionAfter.json.license, null);

    const logoutMethod = await rawRequest(base, '/api/auth/logout');
    assert.equal(logoutMethod.status, 405);
    assert.equal(logoutMethod.headers.get('allow'), 'POST');
});

// ---------------------------------------------------------------------------
// Admin panel API
// ---------------------------------------------------------------------------

test('admin panel generates, lists, revokes and deletes keys, invalidates sessions and audits without leaking secrets', async (t) => {
    const ctx = await makeApp();
    t.after(ctx.stop);
    const { app, base } = ctx;
    await app.startBots();

    // Session probe before login.
    const preSession = await rawRequest(base, '/api/admin/session');
    assert.deepEqual(preSession.json, { ok: true, enabled: true, authenticated: false });

    const preList = await rawRequest(base, '/api/admin/licenses');
    assert.equal(preList.status, 401);
    assert.equal(preList.json.code, 'UNAUTHORIZED');

    // Wrong password / missing password.
    const badLogin = await loginAdmin(base, 'definitely-wrong-password');
    assert.equal(badLogin.status, 401);
    assert.equal(badLogin.json.code, 'INVALID_CREDENTIALS');
    assert.equal(badLogin.headers.get('set-cookie'), null);
    assert.equal(badLogin.text.includes('definitely-wrong-password'), false);
    assertNoSecrets(badLogin.text);

    const missing = await rawRequest(base, '/api/admin/login', jsonOptions('POST', {}));
    assert.equal(missing.status, 400);
    assert.equal(missing.json.code, 'VALIDATION_ERROR');

    const login = await loginAdmin(base);
    assert.equal(login.status, 200);
    assert.deepEqual(login.json, { ok: true });
    const setCookie = login.headers.get('set-cookie');
    assert.match(setCookie, /^hs_admin=/);
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Lax/);
    assert.match(setCookie, /Max-Age=2592000/);
    assertNoSecrets(login.text);
    const adminHeaders = { Cookie: login.cookie };

    const session = await rawRequest(base, '/api/admin/session', { headers: adminHeaders });
    assert.deepEqual(session.json, { ok: true, enabled: true, authenticated: true });

    // Empty list.
    const empty = await rawRequest(base, '/api/admin/licenses', { headers: adminHeaders });
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.json, { ok: true, licenses: [], counts: { total: 0, active: 0, revoked: 0 } });

    // Generate two keys.
    const first = await rawRequest(base, '/api/admin/licenses', jsonOptions('POST', { label: 'Alpha Member' }, adminHeaders));
    assert.equal(first.status, 201);
    assert.equal(first.json.ok, true);
    assert.equal(first.json.license.status, 'active');
    assert.equal(first.json.license.label, 'Alpha Member');
    assert.equal('expiresAt' in first.json.license, false);
    assert.match(first.json.license.key, LICENSE_PATTERN);
    assert.deepEqual(first.json.counts, { total: 1, active: 1, revoked: 0 });
    const keyOne = first.json.license;

    const second = await rawRequest(base, '/api/admin/licenses', jsonOptions('POST', {}, adminHeaders));
    assert.equal(second.status, 201);
    assert.equal(second.json.license.label, null);
    assert.deepEqual(second.json.counts, { total: 2, active: 2, revoked: 0 });
    const keyTwo = second.json.license;
    assert.notEqual(keyTwo.key, keyOne.key);

    // List is newest-first and includes full keys for the authenticated admin.
    const list = await rawRequest(base, '/api/admin/licenses', { headers: adminHeaders });
    assert.equal(list.status, 200);
    assert.deepEqual(list.json.licenses.map(record => record.id), [keyTwo.id, keyOne.id]);
    assert.equal(list.json.licenses[1].key, keyOne.key);
    assert.deepEqual(list.json.counts, { total: 2, active: 2, revoked: 0 });

    const activeOnly = await rawRequest(base, '/api/admin/licenses?status=active', { headers: adminHeaders });
    assert.equal(activeOnly.json.licenses.length, 2);
    const revokedOnly = await rawRequest(base, '/api/admin/licenses?status=revoked', { headers: adminHeaders });
    assert.equal(revokedOnly.json.licenses.length, 0);

    const badStatus = await rawRequest(base, '/api/admin/licenses?status=bogus', { headers: adminHeaders });
    assert.equal(badStatus.status, 400);
    assert.equal(badStatus.json.code, 'INVALID_STATUS');

    const wrongListMethod = await rawRequest(base, '/api/admin/licenses', { method: 'PUT', headers: { ...adminHeaders, 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(wrongListMethod.status, 405);
    assert.equal(wrongListMethod.headers.get('allow'), 'GET, POST');

    // Member logs in with key one.
    const memberOne = await loginLicense(base, keyOne.key);
    assert.equal(memberOne.status, 200);
    assert.equal((await rawRequest(base, '/api/bots', { headers: { Cookie: memberOne.cookie } })).status, 200);

    // Revoke key one: existing member session is invalidated immediately.
    const revoked = await rawRequest(base, `/api/admin/licenses/${keyOne.id}/revoke`, {
        method: 'POST',
        headers: adminHeaders
    });
    assert.equal(revoked.status, 200);
    assert.equal(revoked.json.license.status, 'revoked');
    assert.ok(revoked.json.license.revokedAt);
    assert.deepEqual(revoked.json.counts, { total: 2, active: 1, revoked: 1 });

    assert.equal((await rawRequest(base, '/api/bots', { headers: { Cookie: memberOne.cookie } })).status, 401);
    const loginRevoked = await loginLicense(base, keyOne.key);
    assert.equal(loginRevoked.status, 401);
    assert.equal(loginRevoked.json.code, 'INVALID_LICENSE');

    // Revoking twice is idempotent.
    const revokedAgain = await rawRequest(base, `/api/admin/licenses/${keyOne.id}/revoke`, {
        method: 'POST',
        headers: adminHeaders
    });
    assert.equal(revokedAgain.status, 200);
    assert.equal(revokedAgain.json.license.revokedAt, revoked.json.license.revokedAt);

    const revokeMissing = await rawRequest(base, '/api/admin/licenses/lic_missing/revoke', {
        method: 'POST',
        headers: adminHeaders
    });
    assert.equal(revokeMissing.status, 404);
    assert.equal(revokeMissing.json.code, 'LICENSE_NOT_FOUND');

    const revokeGet = await rawRequest(base, `/api/admin/licenses/${keyOne.id}/revoke`, { headers: adminHeaders });
    assert.equal(revokeGet.status, 405);
    assert.equal(revokeGet.headers.get('allow'), 'POST');

    // Filter now reflects the revocation.
    const revokedList = await rawRequest(base, '/api/admin/licenses?status=revoked', { headers: adminHeaders });
    assert.deepEqual(revokedList.json.licenses.map(record => record.id), [keyOne.id]);

    // Member logs in with key two, then admin deletes it.
    const memberTwo = await loginLicense(base, keyTwo.key);
    assert.equal(memberTwo.status, 200);

    const deleted = await rawRequest(base, `/api/admin/licenses/${keyTwo.id}`, {
        method: 'DELETE',
        headers: adminHeaders
    });
    assert.equal(deleted.status, 200);
    assert.deepEqual(deleted.json.deleted, {
        id: keyTwo.id,
        maskedKey: `HS-****-****-${keyTwo.key.slice(-4)}`
    });
    assert.equal(deleted.text.includes(keyTwo.key), false);
    assert.deepEqual(deleted.json.counts, { total: 1, active: 0, revoked: 1 });

    assert.equal((await rawRequest(base, '/api/bots', { headers: { Cookie: memberTwo.cookie } })).status, 401);
    assert.equal((await loginLicense(base, keyTwo.key)).status, 401);

    const deleteAgain = await rawRequest(base, `/api/admin/licenses/${keyTwo.id}`, {
        method: 'DELETE',
        headers: adminHeaders
    });
    assert.equal(deleteAgain.status, 404);
    assert.equal(deleteAgain.json.code, 'LICENSE_NOT_FOUND');

    const deleteGet = await rawRequest(base, `/api/admin/licenses/${keyTwo.id}`, { headers: adminHeaders });
    assert.equal(deleteGet.status, 405);
    assert.equal(deleteGet.headers.get('allow'), 'DELETE');

    // Audit log: newest-first, complete actions, never the raw keys/password.
    const audit = await rawRequest(base, '/api/admin/audit?limit=200', { headers: adminHeaders });
    assert.equal(audit.status, 200);
    const actions = audit.json.entries.map(entry => entry.action);
    for (const expected of ['license.delete', 'license.revoke', 'license.generate', 'admin.login', 'license.login', 'admin.logout']) {
        if (expected === 'admin.logout') continue;
        assert.ok(actions.includes(expected), `audit should include ${expected}`);
    }
    assert.ok(audit.json.entries.some(entry => entry.action === 'admin.login' && entry.outcome === 'failure'));
    assert.ok(audit.json.entries.some(entry => entry.action === 'admin.login' && entry.outcome === 'success'));
    assert.ok(audit.json.entries.some(entry => entry.action === 'license.login' && entry.outcome === 'failure'));
    assert.equal(audit.text.includes(keyOne.key), false);
    assert.equal(audit.text.includes(keyTwo.key), false);
    assert.equal(audit.text.includes(ADMIN_PASSWORD), false);
    assert.equal(audit.text.includes('definitely-wrong-password'), false);
    assert.ok(audit.json.entries.some(entry => entry.keyMasked === `HS-****-****-${keyOne.key.slice(-4)}`));

    const limitedAudit = await rawRequest(base, '/api/admin/audit?limit=2', { headers: adminHeaders });
    assert.equal(limitedAudit.json.entries.length, 2);
    assert.equal(limitedAudit.json.entries[0].id, audit.json.entries[0].id);
    const badLimit = await rawRequest(base, '/api/admin/audit?limit=0', { headers: adminHeaders });
    assert.equal(badLimit.status, 400);
    assert.equal(badLimit.json.code, 'INVALID_LIMIT');
    const wrongAuditMethod = await rawRequest(base, '/api/admin/audit', { method: 'POST', headers: adminHeaders });
    assert.equal(wrongAuditMethod.status, 405);
    assert.equal(wrongAuditMethod.headers.get('allow'), 'GET');

    // Admin logout invalidates the admin cookie.
    const logout = await rawRequest(base, '/api/admin/logout', { method: 'POST', headers: adminHeaders });
    assert.equal(logout.status, 200);
    assert.match(logout.headers.get('set-cookie'), /^hs_admin=;.*Max-Age=0/);
    const afterLogout = await rawRequest(base, '/api/admin/licenses', { headers: adminHeaders });
    assert.equal(afterLogout.status, 401);
    const sessionAfter = await rawRequest(base, '/api/admin/session', { headers: adminHeaders });
    assert.equal(sessionAfter.json.authenticated, false);

    // Persisted state on disk matches.
    const persisted = JSON.parse(fs.readFileSync(path.join(ctx.dataDir, 'licenses.json'), 'utf8'));
    assert.equal(JSON.stringify(persisted).includes(keyTwo.key), false, 'deleted keys are removed from storage');
    const auditPersisted = JSON.parse(fs.readFileSync(path.join(ctx.dataDir, 'audit-log.json'), 'utf8'));
    assert.equal(JSON.stringify(auditPersisted).includes(keyOne.key), false);
    assert.equal(JSON.stringify(auditPersisted).includes(ADMIN_PASSWORD), false);
});

test('admin panel is disabled without ADMIN_PASSWORD while license login and controls still work', async (t) => {
    const ctx = await makeApp({ ADMIN_PASSWORD: '' });
    t.after(ctx.stop);
    const { app, base } = ctx;
    await app.startBots();

    const session = await rawRequest(base, '/api/admin/session');
    assert.deepEqual(session.json, { ok: true, enabled: false, authenticated: false });

    const login = await rawRequest(base, '/api/admin/login', jsonOptions('POST', { password: 'anything-at-all' }));
    assert.equal(login.status, 503);
    assert.equal(login.json.code, 'ADMIN_DISABLED');
    assert.equal(login.headers.get('set-cookie'), null);

    const list = await rawRequest(base, '/api/admin/licenses');
    assert.equal(list.status, 503);
    assert.equal(list.json.code, 'ADMIN_DISABLED');

    const adminPage = await rawRequest(base, '/admin');
    assert.equal(adminPage.status, 200);
    assert.match(adminPage.text, /HEAVEN <span class="accent">SOCIETY<\/span>/);

    // License login remains fully functional.
    const record = app.licenses.generate({ label: 'No-admin member' });
    const member = await loginLicense(base, record.key);
    assert.equal(member.status, 200);
    const bots = await rawRequest(base, '/api/bots', { headers: { Cookie: member.cookie } });
    assert.equal(bots.status, 200);
    assert.equal(bots.json.bots.length, 2);
});

test('repeated failed license and admin logins are rate limited with Retry-After', async (t) => {
    const ctx = await makeApp();
    t.after(ctx.stop);
    const { app, base } = ctx;
    await app.startBots();
    const record = app.licenses.generate({ label: 'Rate limit member' });

    for (let i = 0; i < 10; i += 1) {
        const failed = await loginLicense(base, 'HS-AAAA-BBBB-CCCC');
        assert.equal(failed.status, 401, `attempt ${i + 1}`);
    }

    const blocked = await loginLicense(base, record.key);
    assert.equal(blocked.status, 429);
    assert.equal(blocked.json.code, 'RATE_LIMITED');
    assert.equal(blocked.headers.get('set-cookie'), null);
    const retryAfter = Number(blocked.headers.get('retry-after'));
    assert.ok(Number.isInteger(retryAfter) && retryAfter >= 1 && retryAfter <= 300);

    // The admin limiter is independent of the license limiter.
    const admin = await loginAdmin(base);
    assert.equal(admin.status, 200);

    for (let i = 0; i < 10; i += 1) {
        const failed = await loginAdmin(base, 'wrong-admin-password');
        assert.equal(failed.status, 401, `admin attempt ${i + 1}`);
    }
    const adminBlocked = await loginAdmin(base);
    assert.equal(adminBlocked.status, 429);
    assert.equal(adminBlocked.json.code, 'RATE_LIMITED');
    assert.ok(Number(adminBlocked.headers.get('retry-after')) >= 1);

    // Existing valid admin session keeps working while login is throttled.
    const list = await rawRequest(base, '/api/admin/licenses', { headers: { Cookie: admin.cookie } });
    assert.equal(list.status, 200);
});

// ---------------------------------------------------------------------------
// Master bar + per-bot server / voice controls over HTTP
// ---------------------------------------------------------------------------

test('master controls and per-bot server/VC endpoints work independently over HTTP', async (t) => {
    const fakeVoice = createFakeVoiceLibrary();
    const ctx = await makeApp(
        { CONTROL_TOKEN },
        { alpha: { guilds: GUILDS }, beta: { guilds: GUILDS } },
        { voiceLibrary: fakeVoice.library }
    );
    t.after(ctx.stop);
    const { app, factory, base, dataDir } = ctx;

    const control = { headers: { 'X-Control-Token': CONTROL_TOKEN } };
    const post = (pathname, body) => rawRequest(base, pathname, body === undefined
        ? { method: 'POST', ...control }
        : jsonOptions('POST', body, control.headers));

    // Nothing is running before Start All.
    const before = await rawRequest(base, '/api/bots', control);
    assert.equal(before.status, 200);
    assert.deepEqual(before.json.bots.map(bot => bot.state), ['stopped', 'stopped']);

    // Master endpoints enforce method + auth.
    assert.equal((await rawRequest(base, '/api/master/start-all')).status, 401);
    assert.equal((await rawRequest(base, '/api/master/start-all', control)).status, 405);
    const unknownMaster = await post('/api/master/explode', {});
    assert.equal(unknownMaster.status, 404);
    assert.equal(unknownMaster.json.code, 'NOT_FOUND');

    // Start All starts both bots (even auto-start=false ones).
    const started = await post('/api/master/start-all', {});
    assert.equal(started.status, 200);
    assert.equal(started.json.action, 'start-all');
    assert.equal(started.json.status, 'ok');
    assert.deepEqual(started.json.bots.map(bot => bot.state), ['running', 'running']);
    assert.equal(started.json.summary.connected, 2);
    assert.deepEqual(started.json.bots.map(bot => bot.voice.status), ['idle', 'idle']);
    assertNoSecrets(started.text, [CONTROL_TOKEN]);
    assert.equal(factory.forBot('alpha').length, 1);
    assert.equal(factory.forBot('beta').length, 1);

    // Load Server for alpha only.
    const alphaServer = await post('/api/bots/alpha/server', { guildId: GUILD_A });
    assert.equal(alphaServer.status, 200);
    assert.equal(alphaServer.json.action, 'load-server');
    assert.equal(alphaServer.json.server.id, GUILD_A);
    assert.equal(alphaServer.json.server.name, 'Heaven HQ');
    assert.equal(alphaServer.json.server.memberCount, 4321);
    assert.ok(!Number.isNaN(Date.parse(alphaServer.json.server.loadedAt)));
    assert.deepEqual(alphaServer.json.server.voiceChannels, [
        { id: CH_A_LOUNGE, name: 'General Lounge', type: 2, members: 5 },
        { id: CH_A_STAGE, name: 'Town Hall', type: 13, members: 2 }
    ]);
    assert.equal(alphaServer.json.bot.server.id, GUILD_A);
    assert.equal(alphaServer.json.bot.voice.status, 'idle');
    assertNoSecrets(alphaServer.text, [CONTROL_TOKEN]);

    // Beta is unaffected by alpha's server load.
    const betaSnapshot = await rawRequest(base, '/api/bots/beta', control);
    assert.equal(betaSnapshot.status, 200);
    assert.equal(betaSnapshot.json.bot.server, null);

    // Load Server for beta using the serverId alias.
    const betaServer = await post('/api/bots/beta/server', { serverId: GUILD_B });
    assert.equal(betaServer.status, 200);
    assert.equal(betaServer.json.server.name, 'Beta Base');
    assert.equal(betaServer.json.server.memberCount, 55);
    assert.deepEqual(betaServer.json.server.voiceChannels, [
        { id: CH_B_LOUNGE, name: 'Beta Lounge', type: 2, members: 1 }
    ]);
    const alphaStill = await rawRequest(base, '/api/bots/alpha', control);
    assert.equal(alphaStill.json.bot.server.id, GUILD_A);

    // Server validation + error mapping.
    const badId = await post('/api/bots/alpha/server', { guildId: 'not-a-guild' });
    assert.equal(badId.status, 400);
    assert.equal(badId.json.code, 'VALIDATION_ERROR');
    const missingGuild = await post('/api/bots/alpha/server', { guildId: '999999999999999999' });
    assert.equal(missingGuild.status, 404);
    assert.equal(missingGuild.json.code, 'GUILD_NOT_FOUND');
    const missingBot = await post('/api/bots/ghost/server', { guildId: GUILD_A });
    assert.equal(missingBot.status, 404);
    assert.equal(missingBot.json.code, 'BOT_NOT_FOUND');
    assert.equal((await rawRequest(base, '/api/bots/alpha/server', control)).status, 405);
    const notJson = await rawRequest(base, '/api/bots/alpha/server', {
        method: 'POST',
        headers: { ...control.headers, 'Content-Type': 'text/plain' },
        body: JSON.stringify({ guildId: GUILD_A })
    });
    assert.equal(notJson.status, 415);
    assert.equal(notJson.json.code, 'UNSUPPORTED_MEDIA_TYPE');

    // Join VC for alpha only.
    const alphaJoined = await post('/api/bots/alpha/voice/join', { guildId: GUILD_A, channelId: CH_A_LOUNGE });
    assert.equal(alphaJoined.status, 200);
    assert.equal(alphaJoined.json.action, 'voice-join');
    assert.equal(alphaJoined.json.bot.voice.status, 'connected');
    assert.equal(alphaJoined.json.bot.voice.guildId, GUILD_A);
    assert.equal(alphaJoined.json.bot.voice.channelId, CH_A_LOUNGE);
    assert.equal(alphaJoined.json.bot.voice.channelName, 'General Lounge');
    assert.equal(alphaJoined.json.bot.voice.guildName, 'Heaven HQ');
    assert.equal(fakeVoice.joinCalls.length, 1);
    assert.equal(fakeVoice.joinCalls[0].guildId, GUILD_A);
    assert.equal(fakeVoice.joinCalls[0].channelId, CH_A_LOUNGE);
    assert.equal(fakeVoice.joinCalls[0].selfDeaf, false);
    assert.equal(fakeVoice.joinCalls[0].selfMute, false);
    assert.equal(fakeVoice.joinCalls[0].group, 'alpha');
    assertNoSecrets(alphaJoined.text, [CONTROL_TOKEN]);

    const betaStillIdle = await rawRequest(base, '/api/bots/beta', control);
    assert.equal(betaStillIdle.json.bot.voice.status, 'idle');

    // Join VC for beta using its loaded server (guildId omitted).
    const betaJoined = await post('/api/bots/beta/voice/join', { channelId: CH_B_LOUNGE });
    assert.equal(betaJoined.status, 200);
    assert.equal(betaJoined.json.bot.voice.status, 'connected');
    assert.equal(betaJoined.json.bot.voice.guildId, GUILD_B);
    assert.equal(betaJoined.json.bot.voice.guildName, 'Beta Base');
    assert.equal(betaJoined.json.bot.voice.channelName, 'Beta Lounge');
    assert.equal(fakeVoice.joinCalls.length, 2);
    assert.equal(fakeVoice.connections[0].destroyed, false);
    assert.equal(fakeVoice.connections[1].destroyed, false);

    // Alpha's connection is still alive on its own channel.
    const alphaAfterBeta = await rawRequest(base, '/api/bots/alpha', control);
    assert.equal(alphaAfterBeta.json.bot.voice.channelId, CH_A_LOUNGE);
    assert.equal(alphaAfterBeta.json.bot.voice.status, 'connected');

    // Join validation + error mapping.
    const textChannel = await post('/api/bots/alpha/voice/join', { guildId: GUILD_A, channelId: CH_A_TEXT });
    assert.equal(textChannel.status, 400);
    assert.equal(textChannel.json.code, 'INVALID_CHANNEL_TYPE');
    const unknownChannel = await post('/api/bots/alpha/voice/join', { guildId: GUILD_A, channelId: '299999999999999999' });
    assert.equal(unknownChannel.status, 404);
    assert.equal(unknownChannel.json.code, 'CHANNEL_NOT_FOUND');
    const unknownGuild = await post('/api/bots/alpha/voice/join', { guildId: '999999999999999999', channelId: CH_A_LOUNGE });
    assert.equal(unknownGuild.status, 404);
    assert.equal(unknownGuild.json.code, 'GUILD_NOT_FOUND');
    const emptyBody = await rawRequest(base, '/api/bots/alpha/voice/join', {
        method: 'POST',
        headers: { ...control.headers, 'Content-Type': 'application/json' },
        body: ''
    });
    assert.equal(emptyBody.status, 400);
    assert.equal(emptyBody.json.code, 'EMPTY_BODY');
    const badJson = await rawRequest(base, '/api/bots/alpha/voice/join', {
        method: 'POST',
        headers: { ...control.headers, 'Content-Type': 'application/json' },
        body: '{oops'
    });
    assert.equal(badJson.status, 400);
    assert.equal(badJson.json.code, 'INVALID_JSON');
    const missingVoiceBot = await post('/api/bots/ghost/voice/join', { channelId: CH_A_LOUNGE });
    assert.equal(missingVoiceBot.status, 404);
    assert.equal(missingVoiceBot.json.code, 'BOT_NOT_FOUND');
    assert.equal((await rawRequest(base, '/api/bots/alpha/voice/join', control)).status, 405);
    assert.equal((await rawRequest(base, '/api/bots/alpha/voice/leave', control)).status, 405);

    // Failed joins must not disturb existing connections.
    assert.equal(fakeVoice.joinCalls.length, 2);
    assert.equal(fakeVoice.connections[0].destroyed, false);
    assert.equal(fakeVoice.connections[1].destroyed, false);
    assert.equal((await rawRequest(base, '/api/bots/alpha', control)).json.bot.voice.channelId, CH_A_LOUNGE);

    // Save VC backup for alpha without changing the live connection.
    const saved = await post('/api/bots/alpha/voice/settings', { guildId: GUILD_A, channelId: CH_A_STAGE });
    assert.equal(saved.status, 200);
    assert.equal(saved.json.action, 'voice-settings');
    assert.equal(saved.json.bot.voice.status, 'connected');
    assert.equal(saved.json.bot.voice.channelId, CH_A_LOUNGE);
    assert.equal(saved.json.bot.voice.savedGuildId, GUILD_A);
    assert.equal(saved.json.bot.voice.savedChannelId, CH_A_STAGE);
    assert.equal(fakeVoice.joinCalls.length, 2, 'saving a backup must not join voice');
    assert.deepEqual(app.botSettings.getBotVoice('alpha'), { guildId: GUILD_A, channelId: CH_A_STAGE });
    assert.equal(app.botSettings.getBotVoice('beta'), null);
    const savedOnDisk = JSON.parse(fs.readFileSync(path.join(dataDir, 'bot-settings.json'), 'utf8'));
    assert.deepEqual(savedOnDisk.bots.alpha, { guildId: GUILD_A, channelId: CH_A_STAGE });
    assert.equal(savedOnDisk.bots.beta, undefined);

    const invalidSave = await post('/api/bots/alpha/voice/settings', { channelId: 'bad' });
    assert.equal(invalidSave.status, 400);
    assert.equal(invalidSave.json.code, 'VALIDATION_ERROR');
    assert.deepEqual(app.botSettings.getBotVoice('alpha'), { guildId: GUILD_A, channelId: CH_A_STAGE });

    // Leave VC for alpha only.
    const alphaLeft = await post('/api/bots/alpha/voice/leave');
    assert.equal(alphaLeft.status, 200);
    assert.equal(alphaLeft.json.action, 'voice-leave');
    assert.equal(alphaLeft.json.bot.voice.status, 'idle');
    assert.equal(alphaLeft.json.bot.voice.channelId, null);
    assert.equal(alphaLeft.json.bot.voice.savedChannelId, CH_A_STAGE, 'backup survives leaving');
    assert.equal(fakeVoice.connections[0].destroyed, true);
    assert.equal(fakeVoice.connections[1].destroyed, false);
    assert.equal((await rawRequest(base, '/api/bots/beta', control)).json.bot.voice.status, 'connected');

    // Rejoin alpha explicitly, then Leave All VC disconnects everyone.
    const alphaRejoined = await post('/api/bots/alpha/voice/join', { guildId: GUILD_A, channelId: CH_A_LOUNGE });
    assert.equal(alphaRejoined.status, 200);
    assert.equal(alphaRejoined.json.bot.voice.status, 'connected');
    assert.equal(fakeVoice.joinCalls.length, 3);

    const leftAll = await post('/api/master/leave-all-vc', {});
    assert.equal(leftAll.status, 200);
    assert.equal(leftAll.json.action, 'leave-all-vc');
    assert.ok(leftAll.json.bots.every(bot => bot.voice.status === 'idle'));
    assert.equal(fakeVoice.connections[1].destroyed, true);
    assert.equal(fakeVoice.connections[2].destroyed, true);
    const alphaFinalVoice = (await rawRequest(base, '/api/bots/alpha', control)).json.bot.voice;
    assert.equal(alphaFinalVoice.savedChannelId, CH_A_STAGE);

    // Stop All / Restart All.
    const stoppedAll = await post('/api/master/stop-all', {});
    assert.equal(stoppedAll.status, 200);
    assert.equal(stoppedAll.json.action, 'stop-all');
    assert.deepEqual(stoppedAll.json.bots.map(bot => bot.state), ['stopped', 'stopped']);
    assert.equal(stoppedAll.json.summary.running, 0);
    assert.equal(factory.latest('alpha').destroyed, true);

    const restartedAll = await post('/api/master/restart-all', {});
    assert.equal(restartedAll.status, 200);
    assert.equal(restartedAll.json.action, 'restart-all');
    assert.deepEqual(restartedAll.json.bots.map(bot => bot.state), ['running', 'running']);
    assert.equal(restartedAll.json.summary.connected, 2);
    assert.equal(factory.forBot('alpha').length, 2);
    assert.equal(factory.forBot('beta').length, 2);
    assert.ok(restartedAll.json.bots.every(bot => bot.voice.status === 'idle'));
    assert.ok(restartedAll.json.bots.every(bot => bot.server === null));
    // Saved backup is restored into the fresh bot instance after a restart.
    assert.deepEqual(restartedAll.json.bots.find(bot => bot.id === 'alpha').voice.savedGuildId, GUILD_A);

    // A final Start All query through the license cookie path is not needed here;
    // verify the control token was never echoed anywhere.
    assertNoSecrets(restartedAll.text, [CONTROL_TOKEN]);

    const finalLogs = await rawRequest(base, '/api/logs?limit=500', control);
    assert.equal(finalLogs.status, 200);
    assertNoSecrets(finalLogs.text, [CONTROL_TOKEN]);
});

test('a voice connection failure maps to 502 VOICE_ERROR without leaking internals', async (t) => {
    const failingVoice = createFakeVoiceLibrary({ failJoin: new Error('voice backend unavailable') });
    const ctx = await makeApp(
        { CONTROL_TOKEN },
        { alpha: { guilds: GUILDS }, beta: { guilds: GUILDS } },
        { voiceLibrary: failingVoice.library }
    );
    t.after(ctx.stop);
    const { base } = ctx;
    const control = { headers: { 'X-Control-Token': CONTROL_TOKEN } };

    const started = await rawRequest(base, '/api/master/start-all', { method: 'POST', ...control });
    assert.equal(started.status, 200);
    const loaded = await rawRequest(base, '/api/bots/alpha/server', jsonOptions('POST', { guildId: GUILD_A }, control.headers));
    assert.equal(loaded.status, 200);

    const joined = await rawRequest(base, '/api/bots/alpha/voice/join', jsonOptions('POST', {
        guildId: GUILD_A,
        channelId: CH_A_LOUNGE
    }, control.headers));
    assert.equal(joined.status, 502);
    assert.equal(joined.json.ok, false);
    assert.equal(joined.json.code, 'VOICE_ERROR');

    // Bot stays healthy and idle; other bot is unaffected.
    const alpha = await rawRequest(base, '/api/bots/alpha', control);
    assert.equal(alpha.json.bot.state, 'running');
    assert.equal(alpha.json.bot.voice.status, 'idle');
    const beta = await rawRequest(base, '/api/bots/beta', control);
    assert.equal(beta.json.bot.state, 'running');
    assert.equal(beta.json.bot.voice.status, 'idle');
});
