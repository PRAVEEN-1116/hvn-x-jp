'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const {
    normalizeLicenseKey,
    maskLicenseKey,
    readJsonFile,
    writeJsonAtomic,
    StoreError
} = require('./dataStore');

/**
 * Authentication for the HEAVEN SOCIETY dashboard and admin panel.
 *
 * - License sessions: opaque random token in an HttpOnly, SameSite=Lax
 *   cookie. Only keys that are active in the license store can log in.
 * - Admin sessions: separate cookie, only issued when ADMIN_PASSWORD matches.
 * - When a sessions file is configured, session records are persisted as
 *   SHA-256 token hashes only (never the raw cookie token) so logins survive
 *   server restarts. Revoking or deleting a key invalidates its sessions.
 * - Session tokens never leave the server except in Set-Cookie headers.
 */

const LICENSE_COOKIE = 'hs_license';
const ADMIN_COOKIE = 'hs_admin';
const LICENSE_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const ADMIN_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const LOGIN_WINDOW_MS = 5 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 10;

function timingSafeTokenEquals(provided, expected) {
    if (typeof provided !== 'string' || typeof expected !== 'string') return false;
    const a = crypto.createHash('sha256').update(provided, 'utf8').digest();
    const b = crypto.createHash('sha256').update(expected, 'utf8').digest();
    return crypto.timingSafeEqual(a, b);
}

function parseCookies(header) {
    const cookies = {};
    if (typeof header !== 'string' || !header) return cookies;

    for (const part of header.split(';')) {
        const index = part.indexOf('=');
        if (index === -1) continue;
        const name = part.slice(0, index).trim();
        if (!name) continue;
        const rawValue = part.slice(index + 1).trim();
        try {
            cookies[name] = decodeURIComponent(rawValue);
        } catch (error) {
            cookies[name] = rawValue;
        }
    }
    return cookies;
}

function serializeCookie(name, value, { maxAgeSeconds, secure = false } = {}) {
    let cookie = `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax`;
    if (Number.isFinite(maxAgeSeconds)) cookie += `; Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`;
    if (secure) cookie += '; Secure';
    return cookie;
}

function isSecureRequest(req) {
    if (req && req.socket && req.socket.encrypted) return true;
    const headers = (req && req.headers) || {};
    const proto = headers['x-forwarded-proto'];
    if (typeof proto !== 'string') return false;
    return proto.split(',')[0].trim().toLowerCase() === 'https';
}

function isSameOriginRequest(req) {
    const headers = (req && req.headers) || {};
    const site = headers['sec-fetch-site'];
    if (site === 'cross-site') return false;

    const origin = headers.origin;
    if (!origin) return true;

    try {
        return new URL(origin).host === headers.host;
    } catch (error) {
        return false;
    }
}

function clientIp(req) {
    const headers = (req && req.headers) || {};
    const forwarded = headers['x-forwarded-for'];
    if (typeof forwarded === 'string' && forwarded.trim()) {
        return forwarded.split(',')[0].trim().slice(0, 64);
    }
    const address = req && req.socket && req.socket.remoteAddress;
    return typeof address === 'string' ? address.slice(0, 64) : 'unknown';
}

function hashSessionToken(token) {
    return crypto.createHash('sha256').update(String(token), 'utf8').digest('hex');
}

class SessionStore {
    constructor({
        ttlMs,
        now = Date.now,
        randomToken = () => crypto.randomBytes(32).toString('base64url'),
        file = null
    } = {}) {
        this.ttlMs = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : LICENSE_SESSION_TTL_MS;
        this._now = now;
        this._randomToken = randomToken;
        this._file = typeof file === 'string' && file ? file : null;
        this._sessions = new Map();
        if (this._file) this._load();
    }

    _load() {
        const data = readJsonFile(this._file, { version: 1, sessions: [] });
        if (!data || typeof data !== 'object' || !Array.isArray(data.sessions)) {
            throw new StoreError(`Data file "${path.basename(this._file)}" has an invalid format.`);
        }
        for (const entry of data.sessions) {
            if (!entry || typeof entry !== 'object') continue;
            if (typeof entry.tokenHash !== 'string' || !/^[a-f0-9]{64}$/.test(entry.tokenHash)) continue;
            if (!entry.data || typeof entry.data !== 'object' || Array.isArray(entry.data)) continue;
            const createdAt = Number(entry.createdAt);
            const expiresAt = Number(entry.expiresAt);
            if (!Number.isFinite(createdAt) || !Number.isFinite(expiresAt)) continue;
            this._sessions.set(entry.tokenHash, {
                data: { ...entry.data },
                createdAt,
                expiresAt
            });
        }
        this.prune();
    }

    _save() {
        if (!this._file) return;
        const sessions = [...this._sessions.entries()].map(([tokenHash, session]) => ({
            tokenHash,
            data: session.data,
            createdAt: session.createdAt,
            expiresAt: session.expiresAt
        }));
        writeJsonAtomic(this._file, { version: 1, sessions });
    }

    create(data = {}) {
        this.prune();
        const now = this._now();
        const token = this._randomToken();
        const session = {
            data: { ...data },
            createdAt: now,
            expiresAt: now + this.ttlMs
        };
        this._sessions.set(hashSessionToken(token), session);
        this._save();
        return { token, createdAt: now, expiresAt: session.expiresAt };
    }

    get(token) {
        if (typeof token !== 'string' || !token) return null;
        const key = hashSessionToken(token);
        const session = this._sessions.get(key);
        if (!session) return null;
        if (session.expiresAt <= this._now()) {
            this._sessions.delete(key);
            this._save();
            return null;
        }
        return session;
    }

    delete(token) {
        if (typeof token !== 'string' || !token) return false;
        const removed = this._sessions.delete(hashSessionToken(token));
        if (removed) this._save();
        return removed;
    }

    deleteWhere(predicate) {
        let removed = 0;
        for (const [key, session] of this._sessions) {
            if (predicate(session.data, key)) {
                this._sessions.delete(key);
                removed += 1;
            }
        }
        if (removed > 0) this._save();
        return removed;
    }

    prune() {
        const now = this._now();
        let changed = false;
        for (const [key, session] of this._sessions) {
            if (session.expiresAt <= now) {
                this._sessions.delete(key);
                changed = true;
            }
        }
        if (changed) this._save();
    }

    get size() {
        this.prune();
        return this._sessions.size;
    }
}

class LoginLimiter {
    constructor({ maxAttempts = LOGIN_MAX_ATTEMPTS, windowMs = LOGIN_WINDOW_MS, now = Date.now } = {}) {
        this.maxAttempts = maxAttempts;
        this.windowMs = windowMs;
        this._now = now;
        this._failures = new Map();
    }

    _pruneKey(key, now) {
        const list = this._failures.get(key);
        if (!list) return [];
        const fresh = list.filter(timestamp => timestamp > now - this.windowMs);
        if (fresh.length) this._failures.set(key, fresh);
        else this._failures.delete(key);
        return fresh;
    }

    check(key) {
        const now = this._now();
        const fresh = this._pruneKey(key, now);
        if (fresh.length < this.maxAttempts) return { blocked: false, retryAfterMs: 0 };
        const oldest = fresh[0];
        return {
            blocked: true,
            retryAfterMs: Math.max(0, oldest + this.windowMs - now)
        };
    }

    recordFailure(key) {
        const now = this._now();
        const fresh = this._pruneKey(key, now);
        fresh.push(now);
        this._failures.set(key, fresh);
    }

    reset(key) {
        this._failures.delete(key);
    }
}

function publicLicenseRecord(record) {
    return {
        id: record.id,
        maskedKey: maskLicenseKey(record.key),
        label: record.label || null,
        createdAt: record.createdAt
    };
}

class AuthService {
    constructor({
        config,
        licenses,
        audit,
        logger,
        now = Date.now,
        sessionsFile = null,
        adminSessionsFile = null
    } = {}) {
        if (!config) throw new TypeError('AuthService requires a config.');
        if (!licenses) throw new TypeError('AuthService requires a LicenseStore.');
        if (!audit) throw new TypeError('AuthService requires an AuditLog.');

        this.config = config;
        this.licenses = licenses;
        this.audit = audit;
        this.logger = logger || { info() {}, warn() {}, error() {}, debug() {} };
        this.adminEnabled = typeof config.adminPassword === 'string' && config.adminPassword.length > 0;

        const baseFile = typeof sessionsFile === 'string' && sessionsFile ? sessionsFile : null;
        const adminFile = typeof adminSessionsFile === 'string' && adminSessionsFile
            ? adminSessionsFile
            : (baseFile ? baseFile.replace(/(\.json)?$/i, '-admin.json') : null);

        this.licenseSessions = new SessionStore({ ttlMs: LICENSE_SESSION_TTL_MS, now, file: baseFile });
        this.adminSessions = new SessionStore({ ttlMs: ADMIN_SESSION_TTL_MS, now, file: adminFile });
        this.limiter = new LoginLimiter({ now });
    }

    // --- license sessions ----------------------------------------------------

    _licenseCookieValue(req) {
        const cookies = parseCookies(req && req.headers && req.headers.cookie);
        return cookies[LICENSE_COOKIE] || null;
    }

    _adminCookieValue(req) {
        const cookies = parseCookies(req && req.headers && req.headers.cookie);
        return cookies[ADMIN_COOKIE] || null;
    }

    /**
     * Returns `{ token, license }` when the request carries a valid session
     * cookie whose license is still active, otherwise null.
     */
    getLicenseSession(req) {
        const token = this._licenseCookieValue(req);
        if (!token) return null;

        const session = this.licenseSessions.get(token);
        if (!session || !session.data || !session.data.licenseId) return null;

        const record = this.licenses.findById(session.data.licenseId);
        if (!record || record.status !== 'active') {
            // The key was revoked or deleted while this session was alive.
            this.licenseSessions.delete(token);
            return null;
        }

        return { token, license: publicLicenseRecord(record) };
    }

    loginWithLicense(rawKey, { ip = null } = {}) {
        const limiterKey = `license:${ip || 'unknown'}`;
        const limit = this.limiter.check(limiterKey);
        if (limit.blocked) {
            return { ok: false, reason: 'rate_limited', retryAfterMs: limit.retryAfterMs };
        }

        const normalized = normalizeLicenseKey(rawKey);
        const record = normalized ? this.licenses.findActiveByKey(normalized) : null;

        if (!record) {
            this.limiter.recordFailure(limiterKey);
            this.audit.record({
                action: 'license.login',
                actor: 'license',
                outcome: 'failure',
                keyMasked: maskLicenseKey(normalized || rawKey),
                ip,
                detail: 'Invalid or revoked license key'
            });
            return { ok: false, reason: 'invalid' };
        }

        this.limiter.reset(limiterKey);
        const session = this.licenseSessions.create({ licenseId: record.id });
        this.audit.record({
            action: 'license.login',
            actor: 'license',
            outcome: 'success',
            keyId: record.id,
            keyMasked: maskLicenseKey(record.key),
            ip
        });
        this.logger.info('License login successful', { license: maskLicenseKey(record.key), keyId: record.id });
        return { ok: true, token: session.token, license: publicLicenseRecord(record) };
    }

    logoutLicense(req, { ip = null } = {}) {
        const token = this._licenseCookieValue(req);
        if (!token) return false;

        const session = this.licenseSessions.get(token);
        const removed = this.licenseSessions.delete(token);
        if (session && session.data && session.data.licenseId) {
            const record = this.licenses.findById(session.data.licenseId);
            this.audit.record({
                action: 'license.logout',
                actor: 'license',
                outcome: 'success',
                keyId: session.data.licenseId,
                keyMasked: record ? maskLicenseKey(record.key) : null,
                ip
            });
        }
        return removed;
    }

    invalidateLicenseSessions(licenseId) {
        const removed = this.licenseSessions.deleteWhere(data => data && data.licenseId === licenseId);
        if (removed > 0) this.logger.info('Revoked license sessions invalidated', { keyId: licenseId, sessions: removed });
        return removed;
    }

    // --- admin sessions ------------------------------------------------------

    authenticateAdmin(password, { ip = null } = {}) {
        if (!this.adminEnabled) return { ok: false, reason: 'disabled' };

        const limiterKey = `admin:${ip || 'unknown'}`;
        const limit = this.limiter.check(limiterKey);
        if (limit.blocked) {
            return { ok: false, reason: 'rate_limited', retryAfterMs: limit.retryAfterMs };
        }

        const provided = typeof password === 'string' ? password : '';
        if (!provided || !timingSafeTokenEquals(provided, this.config.adminPassword)) {
            this.limiter.recordFailure(limiterKey);
            this.audit.record({
                action: 'admin.login',
                actor: 'admin',
                outcome: 'failure',
                ip,
                detail: 'Invalid admin password'
            });
            return { ok: false, reason: 'invalid' };
        }

        this.limiter.reset(limiterKey);
        const session = this.adminSessions.create({ role: 'admin' });
        this.audit.record({
            action: 'admin.login',
            actor: 'admin',
            outcome: 'success',
            ip
        });
        this.logger.info('Admin login successful', { ip });
        return { ok: true, token: session.token };
    }

    getAdminSession(req) {
        const token = this._adminCookieValue(req);
        if (!token) return null;
        const session = this.adminSessions.get(token);
        if (!session) return null;
        return { token, session };
    }

    logoutAdmin(req, { ip = null } = {}) {
        const token = this._adminCookieValue(req);
        if (!token) return false;

        const session = this.adminSessions.get(token);
        const removed = this.adminSessions.delete(token);
        if (session) {
            this.audit.record({
                action: 'admin.logout',
                actor: 'admin',
                outcome: 'success',
                ip
            });
        }
        return removed;
    }

    // --- cookies -------------------------------------------------------------

    licenseCookie(token, req) {
        return serializeCookie(LICENSE_COOKIE, token, {
            maxAgeSeconds: LICENSE_SESSION_TTL_MS / 1000,
            secure: isSecureRequest(req)
        });
    }

    clearLicenseCookie(req) {
        return serializeCookie(LICENSE_COOKIE, '', { maxAgeSeconds: 0, secure: isSecureRequest(req) });
    }

    adminCookie(token, req) {
        return serializeCookie(ADMIN_COOKIE, token, {
            maxAgeSeconds: ADMIN_SESSION_TTL_MS / 1000,
            secure: isSecureRequest(req)
        });
    }

    clearAdminCookie(req) {
        return serializeCookie(ADMIN_COOKIE, '', { maxAgeSeconds: 0, secure: isSecureRequest(req) });
    }
}

module.exports = {
    LICENSE_COOKIE,
    ADMIN_COOKIE,
    LICENSE_SESSION_TTL_MS,
    ADMIN_SESSION_TTL_MS,
    LOGIN_MAX_ATTEMPTS,
    LOGIN_WINDOW_MS,
    AuthService,
    SessionStore,
    hashSessionToken,
    LoginLimiter,
    timingSafeTokenEquals,
    parseCookies,
    serializeCookie,
    isSecureRequest,
    isSameOriginRequest,
    clientIp,
    publicLicenseRecord
};
