'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadConfig } = require('../src/config');
const { LicenseStore, AuditLog, maskLicenseKey } = require('../src/dataStore');
const {
    AuthService,
    LICENSE_COOKIE,
    ADMIN_COOKIE,
    LICENSE_SESSION_TTL_MS,
    ADMIN_SESSION_TTL_MS,
    LOGIN_MAX_ATTEMPTS,
    parseCookies,
    serializeCookie,
    isSecureRequest,
    timingSafeTokenEquals,
    clientIp
} = require('../src/auth');

const ADMIN_PASSWORD = 'sup3r-secret-admin-pass';

function setup(t, { adminPassword = ADMIN_PASSWORD } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hvn-auth-test-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const env = { DATA_DIR: dir };
    if (adminPassword !== undefined) env.ADMIN_PASSWORD = adminPassword;
    const config = loadConfig(env);
    const licenses = new LicenseStore({ file: path.join(dir, 'licenses.json') });
    const audit = new AuditLog({ file: path.join(dir, 'audit-log.json') });
    let now = Date.parse('2026-06-01T12:00:00.000Z');
    const clock = { advance(ms) { now += ms; } };
    const auth = new AuthService({ config, licenses, audit, now: () => now });

    return { dir, config, licenses, audit, auth, clock };
}

function cookieHeader(name, token) {
    return { cookie: `${name}=${encodeURIComponent(token)}` };
}

function tokenFromSetCookie(setCookie, name) {
    assert.match(setCookie, new RegExp(`^${name}=`));
    return decodeURIComponent(setCookie.split(';')[0].slice(name.length + 1));
}

test('active license key logs in, sets a strict HttpOnly cookie, and never exposes the raw key', (t) => {
    const { auth, licenses, audit } = setup(t);
    const record = licenses.generate({ label: 'Member' });

    const result = auth.loginWithLicense(record.key.toLowerCase().replace(/-/g, ' '), { ip: '127.0.0.1' });
    assert.equal(result.ok, true);
    assert.equal(typeof result.token, 'string');
    assert.ok(result.token.length >= 32);
    assert.deepEqual(result.license, {
        id: record.id,
        maskedKey: maskLicenseKey(record.key),
        label: 'Member',
        createdAt: record.createdAt
    });
    assert.equal(JSON.stringify(result).includes(record.key), false, 'login response must not echo the raw key');

    const setCookie = auth.licenseCookie(result.token, { headers: {} });
    assert.match(setCookie, new RegExp(`^${LICENSE_COOKIE}=`));
    assert.match(setCookie, /Path=\//);
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Lax/);
    assert.match(setCookie, new RegExp(`Max-Age=${LICENSE_SESSION_TTL_MS / 1000}`));
    assert.equal(setCookie.includes('Secure'), false);

    const req = { headers: cookieHeader(LICENSE_COOKIE, result.token) };
    const session = auth.getLicenseSession(req);
    assert.ok(session);
    assert.equal(session.license.id, record.id);
    assert.equal(session.license.maskedKey, maskLicenseKey(record.key));
    assert.equal(JSON.stringify(session).includes(record.key), false);
    assert.equal(auth.getLicenseSession({ headers: {} }), null);
    assert.equal(auth.getLicenseSession({ headers: cookieHeader(LICENSE_COOKIE, 'wrong-token') }), null);

    // Audit records only masked keys, never the full key.
    const auditText = JSON.stringify(audit.list());
    assert.equal(auditText.includes(record.key), false);
    assert.ok(audit.list().some(entry => entry.action === 'license.login' && entry.outcome === 'success' && entry.keyId === record.id));
    assert.ok(audit.list().some(entry => entry.keyMasked === maskLicenseKey(record.key)));

    // Logout drops the session and clears the cookie.
    assert.equal(auth.logoutLicense(req, { ip: '127.0.0.1' }), true);
    assert.equal(auth.getLicenseSession(req), null);
    assert.equal(auth.logoutLicense(req), false);
    const cleared = auth.clearLicenseCookie({ headers: {} });
    assert.match(cleared, new RegExp(`^${LICENSE_COOKIE}=;`));
    assert.match(cleared, /Max-Age=0/);
});

test('invalid, revoked and deleted keys cannot sign in and logged failures stay masked', (t) => {
    const { auth, licenses, audit } = setup(t);
    const record = licenses.generate({ label: 'Temp' });

    const unknown = 'HS-AAAA-BBBB-CCCC';
    const failed = auth.loginWithLicense(unknown.toLowerCase(), { ip: '203.0.113.5' });
    assert.deepEqual(failed, { ok: false, reason: 'invalid' });
    const auditText = JSON.stringify(audit.list());
    assert.equal(auditText.includes(unknown), false);
    assert.equal(auditText.includes(unknown.toLowerCase()), false);
    assert.ok(audit.list().some(entry => entry.action === 'license.login' && entry.outcome === 'failure' && entry.keyMasked === 'HS-****-****-CCCC'));

    for (const bad of ['', '   ', null, undefined, 42, 'HS-1234', 'HS-OOOO-OOOO-OOOO']) {
        assert.equal(auth.loginWithLicense(bad).ok, false);
    }

    // Revoked key is rejected.
    const valid = auth.loginWithLicense(record.key, { ip: '127.0.0.1' });
    assert.equal(valid.ok, true);
    licenses.revoke(record.id);
    assert.equal(auth.loginWithLicense(record.key, { ip: '127.0.0.1' }).ok, false);
    // Existing session for the revoked key is also invalid.
    assert.equal(auth.getLicenseSession({ headers: cookieHeader(LICENSE_COOKIE, valid.token) }), null);

    // Deleted key is rejected.
    const second = licenses.generate();
    const secondLogin = auth.loginWithLicense(second.key, { ip: '127.0.0.1' });
    assert.equal(secondLogin.ok, true);
    licenses.remove(second.id);
    assert.equal(auth.loginWithLicense(second.key, { ip: '127.0.0.1' }).ok, false);
    assert.equal(auth.getLicenseSession({ headers: cookieHeader(LICENSE_COOKIE, secondLogin.token) }), null);
});

test('license sessions are invalidated on revoke/delete and expire after their TTL', (t) => {
    const { auth, licenses, clock } = setup(t);
    const one = licenses.generate();
    const two = licenses.generate();
    const three = licenses.generate();

    const sessionOne = auth.loginWithLicense(one.key);
    const sessionTwo = auth.loginWithLicense(two.key);
    const sessionThree = auth.loginWithLicense(three.key);
    const reqOne = { headers: cookieHeader(LICENSE_COOKIE, sessionOne.token) };
    const reqTwo = { headers: cookieHeader(LICENSE_COOKIE, sessionTwo.token) };
    const reqThree = { headers: cookieHeader(LICENSE_COOKIE, sessionThree.token) };

    assert.equal(auth.licenseSessions.size, 3);
    assert.equal(auth.invalidateLicenseSessions(one.id), 1);
    assert.equal(auth.getLicenseSession(reqOne), null);
    assert.equal(auth.getLicenseSession(reqTwo).license.id, two.id);

    // Deleting a license invalidates remaining sessions for that key only.
    licenses.remove(two.id);
    assert.equal(auth.getLicenseSession(reqTwo), null);
    assert.equal(auth.getLicenseSession(reqThree).license.id, three.id);

    // Session TTL (cookie lifetime) expires the session even though the key has no expiry.
    clock.advance(LICENSE_SESSION_TTL_MS - 1000);
    assert.ok(auth.getLicenseSession(reqThree));
    clock.advance(1000);
    assert.equal(auth.getLicenseSession(reqThree), null);
    assert.equal(auth.licenseSessions.size, 0);
    assert.equal(auth.loginWithLicense(three.key).ok, true, 'the key itself is still active after session expiry');
});

test('admin login requires ADMIN_PASSWORD, uses a separate cookie and can be disabled', (t) => {
    const { auth, audit } = setup(t);
    assert.equal(auth.adminEnabled, true);

    assert.deepEqual(auth.authenticateAdmin('wrong-password', { ip: '127.0.0.1' }), { ok: false, reason: 'invalid' });
    assert.equal(auth.authenticateAdmin('', { ip: '127.0.0.1' }).ok, false);
    assert.equal(auth.authenticateAdmin(null, { ip: '127.0.0.1' }).ok, false);

    const result = auth.authenticateAdmin(ADMIN_PASSWORD, { ip: '127.0.0.1' });
    assert.equal(result.ok, true);
    assert.equal(typeof result.token, 'string');
    assert.equal(JSON.stringify(result).includes(ADMIN_PASSWORD), false);

    const setCookie = auth.adminCookie(result.token, { headers: {} });
    assert.match(setCookie, new RegExp(`^${ADMIN_COOKIE}=`));
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Lax/);
    assert.match(setCookie, new RegExp(`Max-Age=${ADMIN_SESSION_TTL_MS / 1000}`));

    const req = { headers: cookieHeader(ADMIN_COOKIE, result.token) };
    assert.ok(auth.getAdminSession(req));
    // Admin cookie does not grant a license/control session and vice versa.
    assert.equal(auth.getLicenseSession(req), null);
    assert.equal(auth.getAdminSession({ headers: {} }), null);
    assert.equal(auth.getAdminSession({ headers: cookieHeader(ADMIN_COOKIE, 'wrong') }), null);

    assert.equal(auth.logoutAdmin(req, { ip: '127.0.0.1' }), true);
    assert.equal(auth.getAdminSession(req), null);
    assert.match(auth.clearAdminCookie({ headers: {} }), new RegExp(`^${ADMIN_COOKIE}=;.*Max-Age=0`));

    const auditText = JSON.stringify(audit.list());
    assert.equal(auditText.includes(ADMIN_PASSWORD), false);
    assert.ok(audit.list().some(entry => entry.action === 'admin.login' && entry.outcome === 'failure'));
    assert.ok(audit.list().some(entry => entry.action === 'admin.login' && entry.outcome === 'success'));

    // Disabled when ADMIN_PASSWORD is not configured.
    const disabled = setup(t, { adminPassword: '' });
    assert.equal(disabled.auth.adminEnabled, false);
    assert.deepEqual(disabled.auth.authenticateAdmin('anything', { ip: '127.0.0.1' }), { ok: false, reason: 'disabled' });
});

test('login limiter blocks repeated failures per IP and recovers after the window', (t) => {
    const { auth, licenses, clock } = setup(t);
    const key = licenses.generate().key;

    for (let i = 0; i < LOGIN_MAX_ATTEMPTS; i += 1) {
        assert.deepEqual(auth.loginWithLicense('HS-AAAA-BBBB-CCCC', { ip: '198.51.100.7' }), { ok: false, reason: 'invalid' });
    }

    const blocked = auth.loginWithLicense(key, { ip: '198.51.100.7' });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.reason, 'rate_limited');
    assert.ok(blocked.retryAfterMs > 0 && blocked.retryAfterMs <= 5 * 60 * 1000);

    // Another IP is unaffected.
    assert.equal(auth.loginWithLicense(key, { ip: '198.51.100.8' }).ok, true);

    // Admin login has its own limiter key.
    for (let i = 0; i < LOGIN_MAX_ATTEMPTS; i += 1) {
        assert.equal(auth.authenticateAdmin('wrong', { ip: '198.51.100.7' }).reason, 'invalid');
    }
    assert.equal(auth.authenticateAdmin(ADMIN_PASSWORD, { ip: '198.51.100.7' }).reason, 'rate_limited');

    clock.advance(5 * 60 * 1000 + 1);
    assert.equal(auth.loginWithLicense(key, { ip: '198.51.100.7' }).ok, true);
    assert.equal(auth.authenticateAdmin(ADMIN_PASSWORD, { ip: '198.51.100.7' }).ok, true);
});

test('cookie, request and same-origin helper functions behave safely', () => {
    assert.deepEqual(parseCookies('a=1; b=hello%20world; broken; =x; c='), { a: '1', b: 'hello world', c: '' });
    assert.deepEqual(parseCookies(undefined), {});

    const secureCookie = serializeCookie('name', 'value', { maxAgeSeconds: 60, secure: true });
    assert.equal(secureCookie, 'name=value; Path=/; HttpOnly; SameSite=Lax; Max-Age=60; Secure');
    assert.equal(serializeCookie('name', 'v'), 'name=v; Path=/; HttpOnly; SameSite=Lax');

    assert.equal(isSecureRequest({ socket: { encrypted: true } }), true);
    assert.equal(isSecureRequest({ headers: { 'x-forwarded-proto': 'https, http' } }), true);
    assert.equal(isSecureRequest({ headers: { 'x-forwarded-proto': 'http' } }), false);
    assert.equal(isSecureRequest({ headers: {}, socket: {} }), false);

    // Secure flag is added behind an HTTPS proxy.
    const fakeConfig = { adminPassword: ADMIN_PASSWORD };
    const auth = new AuthService({
        config: fakeConfig,
        licenses: { findById() { return null; } },
        audit: { record() {} }
    });
    assert.match(auth.licenseCookie('tok', { headers: { 'x-forwarded-proto': 'https' } }), /; Secure$/);

    assert.equal(clientIp({ headers: { 'x-forwarded-for': '203.0.113.9, 10.0.0.1' }, socket: { remoteAddress: '127.0.0.1' } }), '203.0.113.9');
    assert.equal(clientIp({ headers: {}, socket: { remoteAddress: '127.0.0.1' } }), '127.0.0.1');
    assert.equal(clientIp({ headers: {} }), 'unknown');

    assert.equal(timingSafeTokenEquals('abc', 'abc'), true);
    assert.equal(timingSafeTokenEquals('abc', 'abd'), false);
    assert.equal(timingSafeTokenEquals('abc', ''), false);
    assert.equal(timingSafeTokenEquals(undefined, 'abc'), false);
});

test('license and admin sessions persist across restarts with hashed tokens and revoke/delete/logout invalidate them', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hvn-auth-persist-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const env = { DATA_DIR: dir, ADMIN_PASSWORD };
    const config = loadConfig(env);
    const licensesFile = path.join(dir, 'licenses.json');
    const auditFile = path.join(dir, 'audit-log.json');
    const sessionsFile = path.join(dir, 'sessions.json');
    const adminSessionsFile = path.join(dir, 'sessions-admin.json');
    let now = Date.parse('2026-06-01T12:00:00.000Z');

    const makeAuth = () => new AuthService({
        config,
        licenses: new LicenseStore({ file: licensesFile }),
        audit: new AuditLog({ file: auditFile }),
        now: () => now,
        sessionsFile
    });

    const first = makeAuth();
    const record = first.licenses.generate({ label: 'Persisted' });
    const login = first.loginWithLicense(record.key, { ip: '127.0.0.1' });
    assert.equal(login.ok, true);
    const admin = first.authenticateAdmin(ADMIN_PASSWORD, { ip: '127.0.0.1' });
    assert.equal(admin.ok, true);

    // Both session files exist and hold only SHA-256 token hashes (never raw tokens).
    for (const [file, token] of [[sessionsFile, login.token], [adminSessionsFile, admin.token]]) {
        const text = fs.readFileSync(file, 'utf8');
        assert.equal(text.includes(token), false, `${path.basename(file)} must not store the raw token`);
        const parsed = JSON.parse(text);
        assert.equal(parsed.version, 1);
        assert.equal(parsed.sessions.length, 1);
        assert.match(parsed.sessions[0].tokenHash, /^[a-f0-9]{64}$/);
        assert.notEqual(parsed.sessions[0].tokenHash, token);
        assert.equal(text.includes(record.key), false);
        assert.equal(text.includes(ADMIN_PASSWORD), false);
    }

    const reqLicense = { headers: cookieHeader(LICENSE_COOKIE, login.token) };
    const reqAdmin = { headers: cookieHeader(ADMIN_COOKIE, admin.token) };

    // A fresh AuthService instance (simulating a server restart) accepts both cookies.
    const restarted = makeAuth();
    const restored = restarted.getLicenseSession(reqLicense);
    assert.ok(restored);
    assert.equal(restored.license.id, record.id);
    assert.ok(restarted.getAdminSession(reqAdmin));

    // License logout removes the persisted session for the next restart too.
    assert.equal(restarted.logoutLicense(reqLicense), true);
    assert.equal(restarted.getLicenseSession(reqLicense), null);
    const afterLogout = makeAuth();
    assert.equal(afterLogout.getLicenseSession(reqLicense), null);
    assert.equal(JSON.parse(fs.readFileSync(sessionsFile, 'utf8')).sessions.length, 0);

    // Admin session also survives a restart until explicit logout.
    assert.ok(afterLogout.getAdminSession(reqAdmin));
    assert.equal(afterLogout.logoutAdmin(reqAdmin), true);
    assert.equal(makeAuth().getAdminSession(reqAdmin), null);

    // Revoking a key invalidates its persisted session across restarts.
    const second = makeAuth();
    const login2 = second.loginWithLicense(record.key, { ip: '198.51.100.1' });
    assert.equal(login2.ok, true);
    const req2 = { headers: cookieHeader(LICENSE_COOKIE, login2.token) };
    assert.ok(makeAuth().getLicenseSession(req2), 'session persisted before revocation');
    second.licenses.revoke(record.id);
    assert.equal(makeAuth().getLicenseSession(req2), null);

    // Deleting a key removes its persisted sessions as well.
    const record2 = second.licenses.generate({ label: 'Delete me' });
    const login3 = second.loginWithLicense(record2.key, { ip: '198.51.100.2' });
    assert.equal(login3.ok, true);
    const req3 = { headers: cookieHeader(LICENSE_COOKIE, login3.token) };
    assert.ok(makeAuth().getLicenseSession(req3));
    second.licenses.remove(record2.id);
    assert.equal(makeAuth().getLicenseSession(req3), null);

    // The 30-day session expires even if the key is still active (keys have no expiry).
    const record3 = second.licenses.generate({ label: 'TTL' });
    const login4 = second.loginWithLicense(record3.key, { ip: '198.51.100.3' });
    assert.equal(login4.ok, true);
    const req4 = { headers: cookieHeader(LICENSE_COOKIE, login4.token) };
    assert.ok(makeAuth().getLicenseSession(req4));
    now += LICENSE_SESSION_TTL_MS + 1;
    assert.equal(makeAuth().getLicenseSession(req4), null);
    assert.equal(second.loginWithLicense(record3.key, { ip: '198.51.100.4' }).ok, true, 'the key itself is still active');

    // The admin session has the same 30-day lifetime.
    const admin2 = makeAuth().authenticateAdmin(ADMIN_PASSWORD, { ip: '198.51.100.5' });
    assert.equal(admin2.ok, true);
    const reqAdmin2 = { headers: cookieHeader(ADMIN_COOKIE, admin2.token) };
    assert.ok(makeAuth().getAdminSession(reqAdmin2));
    now += ADMIN_SESSION_TTL_MS + 1;
    assert.equal(makeAuth().getAdminSession(reqAdmin2), null);
});
