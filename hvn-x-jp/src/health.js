'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { WebSocketServer, WebSocket } = require('ws');

const {
    timingSafeTokenEquals,
    isSameOriginRequest,
    clientIp
} = require('./auth');
const { maskLicenseKey } = require('./dataStore');
const { MUTE_SENSITIVITIES, TTS_VOICES } = require('./voiceTools');
const { buildDynamicBotConfig } = require('./config');
const { DynamicBotError } = require('./dataStore');
const { validateClipMetadata, normalizeVolume } = require('./soundboard');

/**
 * Health, license/admin API, dashboard + admin static server, SSE log stream
 * and the control API.
 *
 * Public endpoints: `/`, `/admin`, static assets, `/health`, `/status`, plus
 * `/api/auth/*` and `/api/admin/*` (which enforce license/admin sessions).
 * Every other `/api/*` route requires either a valid license session cookie or
 * the configured `X-Control-Token` header. `/health` and `/status` contain no
 * secrets.
 */

const MAX_BODY_BYTES = 16 * 1024;
const MAX_SSE_CLIENTS = 25;
const MAX_LOGS_LIMIT = 500;
const MAX_RELAY_FRAME_BYTES = 256 * 1024;
const RELAY_WS_PATH = '/ws/voice-relay';
const LOG_LEVELS = ['debug', 'info', 'warn', 'error'];

const CSP = [
    "default-src 'self'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "img-src 'self' data:",
    "style-src 'self' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    "script-src 'self'",
    "connect-src 'self'",
    "object-src 'none'"
].join('; ');

class HttpError extends Error {
    constructor(statusCode, message, code = 'HTTP_ERROR') {
        super(message);
        this.name = 'HttpError';
        this.statusCode = statusCode;
        this.code = code;
    }
}

function normalizeRemoteAddress(address) {
    const value = String(address || '');
    return value.startsWith('::ffff:') ? value.slice(7) : value;
}

function isLoopbackAddress(address) {
    const value = normalizeRemoteAddress(address);
    if (value === '::1') return true;
    return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(value);
}

function hasValidControlToken(req, config) {
    const expected = config && config.controlToken;
    if (!expected) return false;
    const raw = req && req.headers ? req.headers['x-control-token'] : undefined;
    const provided = Array.isArray(raw) ? raw[0] : raw;
    return timingSafeTokenEquals(provided, expected);
}

/**
 * Control API authorization: a valid license session cookie OR the configured
 * CONTROL_TOKEN header. Loopback alone does not bypass the license login.
 */
function isControlAuthorized(req, config, auth) {
    if (hasValidControlToken(req, config)) return true;
    return Boolean(auth && typeof auth.getLicenseSession === 'function' && auth.getLicenseSession(req));
}

function readJsonBody(req, limit = MAX_BODY_BYTES, { allowEmpty = false } = {}) {
    return new Promise((resolve, reject) => {
        const contentType = String((req.headers && req.headers['content-type']) || '').toLowerCase();
        if (!contentType.startsWith('application/json')) {
            const declaredLength = Number(req.headers && req.headers['content-length']);
            const hasBody = Number.isFinite(declaredLength)
                ? declaredLength > 0
                : Boolean(req.headers && req.headers['transfer-encoding']);
            if (allowEmpty && !hasBody) {
                req.resume();
                resolve({});
                return;
            }
            reject(new HttpError(415, 'Content-Type must be application/json.', 'UNSUPPORTED_MEDIA_TYPE'));
            req.resume();
            return;
        }

        const chunks = [];
        let size = 0;
        let settled = false;
        let tooLarge = false;

        const fail = (error) => {
            if (settled) return;
            settled = true;
            reject(error);
        };

        req.on('data', chunk => {
            if (settled) return;
            size += chunk.length;
            if (size > limit) {
                tooLarge = true;
                req.resume();
                fail(new HttpError(413, 'Request body is too large.', 'PAYLOAD_TOO_LARGE'));
                return;
            }
            chunks.push(chunk);
        });

        req.on('end', () => {
            if (settled) return;
            if (tooLarge) return;
            if (!chunks.length) {
                if (allowEmpty) {
                    settled = true;
                    resolve({});
                    return;
                }
                fail(new HttpError(400, 'Request body is required.', 'EMPTY_BODY'));
                return;
            }

            let parsed;
            try {
                parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            } catch (error) {
                fail(new HttpError(400, 'Request body must be valid JSON.', 'INVALID_JSON'));
                return;
            }

            settled = true;
            resolve(parsed);
        });

        req.on('error', error => fail(error));
        req.on('aborted', () => fail(new HttpError(400, 'Request was aborted.', 'ABORTED')));
    });
}

function readRawBody(req, {
    limit = MAX_BODY_BYTES,
    tooLargeMessage = 'Request body is too large.',
    emptyMessage = 'Request body is required.'
} = {}) {
    return new Promise((resolve, reject) => {
        const declared = Number(req.headers && req.headers['content-length']);
        if (Number.isFinite(declared) && declared > limit) {
            req.resume();
            reject(new HttpError(413, tooLargeMessage, 'PAYLOAD_TOO_LARGE'));
            return;
        }

        const chunks = [];
        let size = 0;
        let settled = false;
        let tooLarge = false;

        const fail = (error) => {
            if (settled) return;
            settled = true;
            reject(error);
        };

        req.on('data', chunk => {
            if (settled) return;
            size += chunk.length;
            if (size > limit) {
                tooLarge = true;
                req.resume();
                fail(new HttpError(413, tooLargeMessage, 'PAYLOAD_TOO_LARGE'));
                return;
            }
            chunks.push(chunk);
        });

        req.on('end', () => {
            if (settled) return;
            if (tooLarge) return;
            if (!chunks.length) {
                fail(new HttpError(400, emptyMessage, 'EMPTY_FILE'));
                return;
            }
            settled = true;
            resolve(Buffer.concat(chunks));
        });

        req.on('error', error => fail(error));
        req.on('aborted', () => fail(new HttpError(400, 'Request was aborted.', 'ABORTED')));
    });
}

class HealthServer {
    constructor({ engine, logger, config, auth, publicDir, dynamicBots = null, soundboard = null }) {
        if (!engine) throw new TypeError('HealthServer requires an engine.');
        if (!logger) throw new TypeError('HealthServer requires a logger.');
        if (!config) throw new TypeError('HealthServer requires a config.');
        if (!auth) throw new TypeError('HealthServer requires an AuthService.');

        this.engine = engine;
        this.logger = typeof logger.child === 'function' ? logger.child('health') : logger;
        this.config = config;
        this.auth = auth;
        this.licenses = auth.licenses;
        this.audit = auth.audit;
        this.dynamicBots = dynamicBots;
        this.soundboard = soundboard;
        this.publicDir = publicDir || path.join(__dirname, '..', 'public');
        this.server = null;
        this.port = null;
        this.host = null;
        this.sseClients = new Set();
        this.relaySockets = new Set();
        this._wss = null;
        this._assets = this._loadAssets();
    }

    _loadAssets() {
        const assets = new Map();
        const files = [
            ['/', 'index.html', 'text/html; charset=utf-8'],
            ['/admin', 'admin.html', 'text/html; charset=utf-8'],
            ['/assets/styles.css', 'styles.css', 'text/css; charset=utf-8'],
            ['/assets/dashboard.js', 'dashboard.js', 'text/javascript; charset=utf-8'],
            ['/assets/admin.js', 'admin.js', 'text/javascript; charset=utf-8'],
            ['/logo.png', 'logo.png', 'image/png']
        ];

        for (const [route, filename, contentType] of files) {
            const filePath = path.join(this.publicDir, filename);
            try {
                assets.set(route, { body: fs.readFileSync(filePath), contentType });
            } catch (error) {
                this.logger.error('Could not load dashboard asset', { file: filename, error: error.message });
            }
        }

        return assets;
    }

    _securityHeaders(extra = {}) {
        return {
            'X-Content-Type-Options': 'nosniff',
            'X-Frame-Options': 'DENY',
            'Referrer-Policy': 'no-referrer',
            // Microphone is allowed for this same-origin dashboard only (Live Voice Relay).
            'Permissions-Policy': 'camera=(), microphone=(self), geolocation=()',
            'Cross-Origin-Opener-Policy': 'same-origin',
            'Cross-Origin-Resource-Policy': 'same-origin',
            'Content-Security-Policy': CSP,
            ...extra
        };
    }

    _sendJson(res, statusCode, payload, extraHeaders = {}) {
        if (res.writableEnded) return;
        const body = Buffer.from(JSON.stringify(payload), 'utf8');
        res.writeHead(statusCode, this._securityHeaders({
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': body.length,
            'Cache-Control': 'no-store',
            ...extraHeaders
        }));
        res.end(body);
    }

    _sendError(res, statusCode, message, code) {
        const payload = { ok: false, error: message };
        if (code) payload.code = code;
        this._sendJson(res, statusCode, payload);
    }

    _sendMethodNotAllowed(res, allowed) {
        this._sendJson(res, 405, {
            ok: false,
            error: `Method not allowed. Allowed: ${allowed.join(', ')}.`,
            code: 'METHOD_NOT_ALLOWED'
        }, { Allow: allowed.join(', ') });
    }

    _sendAsset(res, asset) {
        res.writeHead(200, this._securityHeaders({
            'Content-Type': asset.contentType,
            'Content-Length': asset.body.length,
            'Cache-Control': 'no-cache'
        }));
        res.end(asset.body);
    }

    _decodeId(raw) {
        try {
            return decodeURIComponent(raw);
        } catch (error) {
            throw new HttpError(400, 'Invalid id encoding.', 'INVALID_ID');
        }
    }

    async _handle(req, res) {
        const url = new URL(req.url, 'http://localhost');
        const pathname = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, '') : url.pathname;
        const method = (req.method || 'GET').toUpperCase();

        // --- Public static dashboard + admin page -----------------------------------
        if (method === 'GET' && this._assets.has(pathname)) {
            this._sendAsset(res, this._assets.get(pathname));
            return;
        }
        if (method === 'GET' && pathname === '/favicon.ico') {
            const logo = this._assets.get('/logo.png');
            if (logo) {
                this._sendAsset(res, logo);
            } else {
                res.writeHead(204, this._securityHeaders({ 'Cache-Control': 'no-store' }));
                res.end();
            }
            return;
        }
        if (this._assets.has(pathname) && method !== 'GET') {
            this._sendMethodNotAllowed(res, ['GET']);
            return;
        }
        if ((pathname === '/favicon.ico' || pathname === '/admin') && method !== 'GET') {
            this._sendMethodNotAllowed(res, ['GET']);
            return;
        }

        // --- Public health endpoints (no secrets) -----------------------------------
        if (pathname === '/health' || pathname === '/status') {
            if (method !== 'GET') {
                this._sendMethodNotAllowed(res, ['GET']);
                return;
            }
            this._sendJson(res, 200, this.engine.snapshot());
            return;
        }

        // --- API (auth, admin, control) ---------------------------------------------
        if (pathname === '/api' || pathname.startsWith('/api/')) {
            await this._handleApi(req, res, method, pathname, url);
            return;
        }

        this._sendJson(res, 404, { ok: false, error: 'Not found.', code: 'NOT_FOUND' });
    }

    _sendRateLimited(res, retryAfterMs) {
        const seconds = Math.max(1, Math.ceil((Number(retryAfterMs) || 0) / 1000));
        this._sendJson(res, 429, {
            ok: false,
            error: `Too many attempts. Try again in ${seconds} second${seconds === 1 ? '' : 's'}.`,
            code: 'RATE_LIMITED'
        }, { 'Retry-After': String(seconds) });
    }

    async _handleApi(req, res, method, pathname, url) {
        const mutating = method !== 'GET' && method !== 'HEAD';
        if (mutating && !isSameOriginRequest(req)) {
            this._sendError(res, 403, 'Cross-origin control requests are not allowed.', 'CROSS_ORIGIN_FORBIDDEN');
            return;
        }
        const ip = clientIp(req);

        // --- License login / session / logout (public, cookie based) ---------------
        if (pathname === '/api/auth/session' || pathname === '/api/auth/me') {
            if (method !== 'GET') {
                this._sendMethodNotAllowed(res, ['GET']);
                return;
            }
            const session = this.auth.getLicenseSession(req);
            this._sendJson(res, 200, {
                ok: true,
                authenticated: Boolean(session),
                license: session ? session.license : null
            });
            return;
        }

        if (pathname === '/api/auth/license') {
            if (method !== 'POST') {
                this._sendMethodNotAllowed(res, ['POST']);
                return;
            }
            const body = await readJsonBody(req);
            const rawKey = body && typeof body === 'object'
                ? (body.key !== undefined ? body.key : body.licenseKey)
                : undefined;
            if (typeof rawKey !== 'string' || !rawKey.trim()) {
                this._sendError(res, 400, 'A license key is required.', 'VALIDATION_ERROR');
                return;
            }

            const result = this.auth.loginWithLicense(rawKey, { ip });
            if (!result.ok) {
                if (result.reason === 'rate_limited') {
                    this._sendRateLimited(res, result.retryAfterMs);
                    return;
                }
                this._sendError(res, 401, 'Invalid or revoked license key.', 'INVALID_LICENSE');
                return;
            }

            this._sendJson(res, 200, { ok: true, license: result.license }, {
                'Set-Cookie': this.auth.licenseCookie(result.token, req)
            });
            return;
        }

        if (pathname === '/api/auth/logout') {
            if (method !== 'POST') {
                this._sendMethodNotAllowed(res, ['POST']);
                return;
            }
            this.auth.logoutLicense(req, { ip });
            this._sendJson(res, 200, { ok: true }, {
                'Set-Cookie': this.auth.clearLicenseCookie(req)
            });
            return;
        }

        // --- Admin login / session / logout (public, cookie based) -----------------
        if (pathname === '/api/admin/session') {
            if (method !== 'GET') {
                this._sendMethodNotAllowed(res, ['GET']);
                return;
            }
            const session = this.auth.getAdminSession(req);
            this._sendJson(res, 200, {
                ok: true,
                enabled: this.auth.adminEnabled,
                authenticated: Boolean(session)
            });
            return;
        }

        if (pathname === '/api/admin/login') {
            if (method !== 'POST') {
                this._sendMethodNotAllowed(res, ['POST']);
                return;
            }
            if (!this.auth.adminEnabled) {
                req.resume();
                this._sendError(
                    res,
                    503,
                    'Admin panel is disabled. Set ADMIN_PASSWORD in the server environment and restart.',
                    'ADMIN_DISABLED'
                );
                return;
            }

            const body = await readJsonBody(req);
            const password = body && typeof body === 'object' ? body.password : undefined;
            if (typeof password !== 'string' || !password) {
                this._sendError(res, 400, 'Admin password is required.', 'VALIDATION_ERROR');
                return;
            }

            const result = this.auth.authenticateAdmin(password, { ip });
            if (!result.ok) {
                if (result.reason === 'rate_limited') {
                    this._sendRateLimited(res, result.retryAfterMs);
                    return;
                }
                this._sendError(res, 401, 'Invalid admin password.', 'INVALID_CREDENTIALS');
                return;
            }

            this._sendJson(res, 200, { ok: true }, {
                'Set-Cookie': this.auth.adminCookie(result.token, req)
            });
            return;
        }

        if (pathname === '/api/admin/logout') {
            if (method !== 'POST') {
                this._sendMethodNotAllowed(res, ['POST']);
                return;
            }
            this.auth.logoutAdmin(req, { ip });
            this._sendJson(res, 200, { ok: true }, {
                'Set-Cookie': this.auth.clearAdminCookie(req)
            });
            return;
        }

        // --- Protected admin API ----------------------------------------------------
        if (pathname === '/api/admin' || pathname.startsWith('/api/admin/')) {
            if (!this.auth.adminEnabled) {
                this._sendError(
                    res,
                    503,
                    'Admin panel is disabled. Set ADMIN_PASSWORD in the server environment and restart.',
                    'ADMIN_DISABLED'
                );
                return;
            }
            if (!this.auth.getAdminSession(req)) {
                this._sendError(res, 401, 'Admin authentication required.', 'UNAUTHORIZED');
                return;
            }
            await this._handleAdminApi(req, res, method, pathname, url, ip);
            return;
        }

        // --- Protected control API --------------------------------------------------
        if (!isControlAuthorized(req, this.config, this.auth)) {
            this._sendError(
                res,
                401,
                'Unauthorized. Sign in with a license key or provide a valid X-Control-Token header.',
                'UNAUTHORIZED'
            );
            return;
        }

        // --- Soundboard (clip library + concurrent playback) -------------------------
        if (pathname === '/api/soundboard' || pathname.startsWith('/api/soundboard/')) {
            await this._handleSoundboardApi(req, res, method, pathname, url);
            return;
        }

        // --- Master controls --------------------------------------------------------
        if (pathname.startsWith('/api/master/')) {
            if (method !== 'POST') {
                this._sendMethodNotAllowed(res, ['POST']);
                return;
            }
            const action = pathname.slice('/api/master/'.length);
            let bots;
            if (action === 'start-all') {
                bots = await this.engine.startAll({ autoStartOnly: false });
            } else if (action === 'stop-all') {
                bots = await this.engine.stopAll();
            } else if (action === 'restart-all') {
                bots = await this.engine.restartAll();
            } else if (action === 'leave-all-vc') {
                bots = this.engine.leaveAllVoice();
            } else {
                this._sendError(res, 404, 'API route not found.', 'NOT_FOUND');
                return;
            }

            this._sendJson(res, 200, {
                ok: true,
                action,
                status: this.engine.status(),
                summary: this.engine.summary(),
                bots
            });
            return;
        }

        // GET /api/bots
        if (pathname === '/api/bots') {
            if (method !== 'GET') {
                this._sendMethodNotAllowed(res, ['GET']);
                return;
            }
            this._sendJson(res, 200, {
                ok: true,
                status: this.engine.status(),
                summary: this.engine.summary(),
                bots: this.engine.listBots(),
                ttsVoices: TTS_VOICES,
                muteSensitivities: MUTE_SENSITIVITIES
            });
            return;
        }

        // POST /api/bots/load-server (load guild + voice channels using any online bot)
        if (pathname === '/api/bots/load-server') {
            if (method !== 'POST') {
                this._sendMethodNotAllowed(res, ['POST']);
                return;
            }
            const body = await readJsonBody(req);
            const rawGuildId = body && typeof body === 'object'
                ? (body.guildId !== undefined ? body.guildId : body.serverId)
                : undefined;
            const loaded = await this.engine.loadGuildServer(rawGuildId);
            this._sendJson(res, 200, {
                ok: true,
                action: 'load-server',
                botId: loaded.botId,
                server: loaded.server,
                bots: loaded.bots
            });
            return;
        }

        // POST /api/bots/join-all (forces every online bot into one VC)
        if (pathname === '/api/bots/join-all') {
            if (method !== 'POST') {
                this._sendMethodNotAllowed(res, ['POST']);
                return;
            }
            const body = await readJsonBody(req);
            const payload = body && typeof body === 'object' ? body : {};
            const rawGuildId = payload.guildId !== undefined ? payload.guildId : payload.serverId;
            const result = await this.engine.joinAllBots({
                guildId: rawGuildId !== undefined && rawGuildId !== null && String(rawGuildId).trim() !== ''
                    ? rawGuildId
                    : null,
                channelId: payload.channelId
            });
            this._sendJson(res, 200, {
                ok: true,
                action: 'join-all',
                joined: result.joined,
                failed: result.failed,
                status: this.engine.status(),
                summary: this.engine.summary(),
                bots: result.bots
            });
            return;
        }

        // POST /api/bots/leave-all (disconnects every bot from voice)
        if (pathname === '/api/bots/leave-all') {
            if (method !== 'POST') {
                this._sendMethodNotAllowed(res, ['POST']);
                return;
            }
            const bots = this.engine.leaveAllBots();
            this._sendJson(res, 200, {
                ok: true,
                action: 'leave-all',
                status: this.engine.status(),
                summary: this.engine.summary(),
                bots
            });
            return;
        }

        // GET /api/bots/:id
        let match = /^\/api\/bots\/([^/]+)$/.exec(pathname);
        if (match) {
            if (method !== 'GET') {
                this._sendMethodNotAllowed(res, ['GET']);
                return;
            }
            const id = this._decodeId(match[1]);
            const bot = this.engine.getBot(id).snapshot();
            this._sendJson(res, 200, { ok: true, bot });
            return;
        }

        // POST /api/bots/:id/(start|stop|restart)
        match = /^\/api\/bots\/([^/]+)\/(start|stop|restart)$/.exec(pathname);
        if (match) {
            if (method !== 'POST') {
                this._sendMethodNotAllowed(res, ['POST']);
                return;
            }
            const id = this._decodeId(match[1]);
            const action = match[2];

            let bot;
            if (action === 'start') bot = await this.engine.startBot(id);
            else if (action === 'stop') bot = await this.engine.stopBot(id);
            else bot = await this.engine.restartBot(id);

            this._sendJson(res, 200, { ok: true, action, bot });
            return;
        }

        // PATCH /api/bots/:id/presence
        match = /^\/api\/bots\/([^/]+)\/presence$/.exec(pathname);
        if (match) {
            if (method !== 'PATCH') {
                this._sendMethodNotAllowed(res, ['PATCH']);
                return;
            }
            const id = this._decodeId(match[1]);
            const body = await readJsonBody(req);
            const bot = this.engine.updateBotPresence(id, body);
            this._sendJson(res, 200, { ok: true, bot });
            return;
        }

        // POST /api/bots/:id/server (load guild + voice channels for this bot)
        match = /^\/api\/bots\/([^/]+)\/server$/.exec(pathname);
        if (match) {
            if (method !== 'POST') {
                this._sendMethodNotAllowed(res, ['POST']);
                return;
            }
            const id = this._decodeId(match[1]);
            const body = await readJsonBody(req);
            const rawGuildId = body && typeof body === 'object'
                ? (body.guildId !== undefined ? body.guildId : body.serverId)
                : undefined;
            const bot = await this.engine.loadBotServer(id, rawGuildId);
            this._sendJson(res, 200, { ok: true, action: 'load-server', bot, server: bot.server });
            return;
        }

        // POST /api/bots/:id/voice/(join|leave|settings)
        match = /^\/api\/bots\/([^/]+)\/voice\/(join|leave|settings)$/.exec(pathname);
        if (match) {
            const id = this._decodeId(match[1]);
            const action = match[2];

            if (method !== 'POST') {
                this._sendMethodNotAllowed(res, ['POST']);
                return;
            }

            if (action === 'leave') {
                const bot = this.engine.leaveBotVoice(id);
                this._sendJson(res, 200, { ok: true, action: 'voice-leave', bot });
                return;
            }

            const body = await readJsonBody(req);
            let bot;
            if (action === 'join') bot = await this.engine.joinBotVoice(id, body || {});
            else bot = this.engine.saveBotVoice(id, body || {});

            this._sendJson(res, 200, { ok: true, action: `voice-${action}`, bot });
            return;
        }

        // GET/PATCH /api/bots/:id/voice/controls (Phase 3 auto-join + auto-mute settings)
        match = /^\/api\/bots\/([^/]+)\/voice\/controls$/.exec(pathname);
        if (match) {
            const id = this._decodeId(match[1]);
            if (method === 'GET') {
                this._sendJson(res, 200, { ok: true, voiceControls: this.engine.getBotVoiceControls(id) });
                return;
            }
            if (method !== 'PATCH') {
                this._sendMethodNotAllowed(res, ['GET', 'PATCH']);
                return;
            }
            const body = await readJsonBody(req);
            const bot = this.engine.updateBotVoiceControls(id, body);
            this._sendJson(res, 200, {
                ok: true,
                action: 'voice-controls',
                voiceControls: bot.voiceControls,
                bot
            });
            return;
        }

        // POST /api/bots/:id/voice/tts (Phase 3 manual TTS)
        match = /^\/api\/bots\/([^/]+)\/voice\/tts$/.exec(pathname);
        if (match) {
            if (method !== 'POST') {
                this._sendMethodNotAllowed(res, ['POST']);
                return;
            }
            const id = this._decodeId(match[1]);
            const body = await readJsonBody(req);
            const result = await this.engine.speakBotTts(id, body || {});
            this._sendJson(res, 200, {
                ok: true,
                action: 'voice-tts',
                voice: result.voice,
                text: result.text,
                bot: result.bot
            });
            return;
        }

        // GET /api/bots/:id/voice/relay (Phase 3 live relay status)
        match = /^\/api\/bots\/([^/]+)\/voice\/relay$/.exec(pathname);
        if (match) {
            if (method !== 'GET') {
                this._sendMethodNotAllowed(res, ['GET']);
                return;
            }
            const id = this._decodeId(match[1]);
            const relay = this.engine.getBotRelayStatus(id);
            this._sendJson(res, 200, { ok: true, botId: id, relay });
            return;
        }

        // GET /api/logs
        if (pathname === '/api/logs') {
            if (method !== 'GET') {
                this._sendMethodNotAllowed(res, ['GET']);
                return;
            }

            const options = {};

            const level = url.searchParams.get('level');
            if (level !== null && level !== '') {
                if (!LOG_LEVELS.includes(level)) {
                    throw new HttpError(400, `Invalid level. Allowed: ${LOG_LEVELS.join(', ')}.`, 'INVALID_LEVEL');
                }
                options.level = level;
            }

            const limit = url.searchParams.get('limit');
            if (limit !== null && limit !== '') {
                const value = Number(limit);
                if (!Number.isInteger(value) || value < 1 || value > MAX_LOGS_LIMIT) {
                    throw new HttpError(400, `limit must be an integer between 1 and ${MAX_LOGS_LIMIT}.`, 'INVALID_LIMIT');
                }
                options.limit = value;
            }

            const sinceId = url.searchParams.get('sinceId');
            if (sinceId !== null && sinceId !== '') {
                const value = Number(sinceId);
                if (!Number.isInteger(value) || value < 0) {
                    throw new HttpError(400, 'sinceId must be a non-negative integer.', 'INVALID_SINCE_ID');
                }
                options.sinceId = value;
            }

            this._sendJson(res, 200, { ok: true, logs: this.engine.getLogs(options) });
            return;
        }

        // GET /api/events (SSE live log stream)
        if (pathname === '/api/events') {
            if (method !== 'GET') {
                this._sendMethodNotAllowed(res, ['GET']);
                return;
            }
            this._openEventStream(req, res, url);
            return;
        }

        this._sendError(res, 404, 'API route not found.', 'NOT_FOUND');
    }

    async _handleSoundboardApi(req, res, method, pathname, url) {
        if (!this.soundboard) {
            this._sendError(res, 503, 'Soundboard is not available on this server.', 'SOUNDBOARD_UNAVAILABLE');
            return;
        }

        // GET /api/soundboard/clips (list) + POST /api/soundboard/clips (raw upload)
        if (pathname === '/api/soundboard/clips') {
            if (method === 'GET') {
                this._sendJson(res, 200, {
                    ok: true,
                    clips: this.soundboard.listClips(),
                    limits: this.soundboard.limits()
                });
                return;
            }
            if (method !== 'POST') {
                this._sendMethodNotAllowed(res, ['GET', 'POST']);
                return;
            }

            const headerValue = (name) => {
                const raw = req.headers ? req.headers[name] : undefined;
                return Array.isArray(raw) ? raw[0] : raw;
            };
            const label = url.searchParams.get('label') ?? headerValue('x-clip-label') ?? '';
            const filename = url.searchParams.get('filename') ?? headerValue('x-clip-filename') ?? '';
            const contentType = headerValue('content-type') || '';

            // Reject bad metadata before buffering the audio bytes.
            try {
                validateClipMetadata({ label, filename, contentType });
            } catch (error) {
                req.resume();
                throw error;
            }

            const maxBytes = this.soundboard.maxBytes;
            const buffer = await readRawBody(req, {
                limit: maxBytes,
                tooLargeMessage: `Audio file is too large. Maximum size is ${maxBytes} bytes.`,
                emptyMessage: 'An audio file is required.'
            });
            const clip = this.soundboard.addClip({ label, filename, buffer, contentType });
            this.logger.info('Soundboard clip uploaded', {
                clipId: clip.id,
                label: clip.label,
                bytes: buffer.length
            });
            this._sendJson(res, 201, { ok: true, clip });
            return;
        }

        // DELETE /api/soundboard/clips/:id
        let match = /^\/api\/soundboard\/clips\/([^/]+)$/.exec(pathname);
        if (match) {
            if (method !== 'DELETE') {
                this._sendMethodNotAllowed(res, ['DELETE']);
                return;
            }
            const id = this._decodeId(match[1]);
            const existing = this.soundboard.getClip(id);
            if (!existing) {
                this._sendError(res, 404, 'Clip not found.', 'CLIP_NOT_FOUND');
                return;
            }
            if (this.engine && typeof this.engine.stopSoundboardClip === 'function') {
                try { this.engine.stopSoundboardClip(id); } catch (error) { /* best-effort */ }
            }
            const deleted = this.soundboard.deleteClip(id);
            if (!deleted) {
                this._sendError(res, 404, 'Clip not found.', 'CLIP_NOT_FOUND');
                return;
            }
            this.logger.info('Soundboard clip deleted', { clipId: deleted.id, label: deleted.label });
            this._sendJson(res, 200, { ok: true, clip: deleted });
            return;
        }

        // POST /api/soundboard/play
        if (pathname === '/api/soundboard/play') {
            if (method !== 'POST') {
                this._sendMethodNotAllowed(res, ['POST']);
                return;
            }
            const body = await readJsonBody(req);
            if (!body || typeof body !== 'object' || Array.isArray(body)) {
                throw new HttpError(400, 'Request body must be a JSON object.', 'VALIDATION_ERROR');
            }
            const rawClipId = body.clipId !== undefined ? body.clipId : body.id;
            if (typeof rawClipId !== 'string' || !rawClipId.trim()) {
                throw new HttpError(400, 'clipId is required.', 'VALIDATION_ERROR');
            }
            const clip = this.soundboard.getClip(rawClipId.trim());
            if (!clip) throw new HttpError(404, 'Clip not found.', 'CLIP_NOT_FOUND');

            let target = 'all';
            if (body.target !== undefined && body.target !== null) {
                if (typeof body.target !== 'string') {
                    throw new HttpError(400, 'target must be "all" or a bot id.', 'VALIDATION_ERROR');
                }
                const trimmed = body.target.trim();
                if (trimmed) target = trimmed;
            }
            const volume = normalizeVolume(body.volume);
            const filePath = this.soundboard.getClipPath(clip);
            const result = await this.engine.playSoundboardClip({ clip, filePath, target, volume });

            if (result.played === 0) {
                if (result.failed > 0) {
                    const detail = result.results
                        .filter(item => item.status === 'error')
                        .map(item => `${item.botId}: ${item.error}`)
                        .join('; ');
                    this._sendJson(res, 502, {
                        ok: false,
                        error: `Could not play the clip on any targeted bot${detail ? ` (${detail})` : ''}.`,
                        code: 'SOUNDBOARD_PLAYBACK_FAILED',
                        ...result
                    });
                } else {
                    const message = result.target === 'all'
                        ? 'No connected bot is currently in a voice channel. Join a bot to a voice channel first.'
                        : `Bot "${result.target}" is not connected to a voice channel.`;
                    this._sendJson(res, 409, {
                        ok: false,
                        error: message,
                        code: 'NO_BOTS_IN_VOICE',
                        ...result
                    });
                }
                return;
            }

            this._sendJson(res, 200, { ok: true, action: 'soundboard-play', ...result });
            return;
        }

        // POST /api/soundboard/stop
        if (pathname === '/api/soundboard/stop') {
            if (method !== 'POST') {
                this._sendMethodNotAllowed(res, ['POST']);
                return;
            }
            const body = await readJsonBody(req, MAX_BODY_BYTES, { allowEmpty: true });
            if (!body || typeof body !== 'object' || Array.isArray(body)) {
                throw new HttpError(400, 'Request body must be a JSON object.', 'VALIDATION_ERROR');
            }
            let target = 'all';
            if (body.target !== undefined && body.target !== null) {
                if (typeof body.target !== 'string') {
                    throw new HttpError(400, 'target must be "all" or a bot id.', 'VALIDATION_ERROR');
                }
                const trimmed = body.target.trim();
                if (trimmed) target = trimmed;
            }
            const result = await this.engine.stopSoundboard({ target });
            this._sendJson(res, 200, { ok: true, action: 'soundboard-stop', ...result });
            return;
        }

        this._sendError(res, 404, 'API route not found.', 'NOT_FOUND');
    }

    async _handleAdminApi(req, res, method, pathname, url, ip) {
        // /api/admin/licenses (GET list, POST generate)
        if (pathname === '/api/admin/licenses') {
            if (method === 'GET') {
                const status = url.searchParams.get('status');
                if (status !== null && status !== '' && !['all', 'active', 'revoked'].includes(status)) {
                    throw new HttpError(400, 'status must be one of: all, active, revoked.', 'INVALID_STATUS');
                }
                const filter = status === 'active' || status === 'revoked' ? { status } : {};
                this._sendJson(res, 200, {
                    ok: true,
                    licenses: this.licenses.list(filter),
                    counts: this.licenses.counts()
                });
                return;
            }

            if (method === 'POST') {
                const body = await readJsonBody(req);
                const label = body && typeof body === 'object' && typeof body.label === 'string' ? body.label : null;
                const record = this.licenses.generate({ label });
                this.audit.record({
                    action: 'license.generate',
                    actor: 'admin',
                    outcome: 'success',
                    keyId: record.id,
                    keyMasked: maskLicenseKey(record.key),
                    ip,
                    detail: record.label ? `label: ${record.label}` : null
                });
                this.logger.info('License key generated', {
                    keyId: record.id,
                    key: maskLicenseKey(record.key),
                    label: record.label || undefined
                });
                this._sendJson(res, 201, { ok: true, license: record, counts: this.licenses.counts() });
                return;
            }

            this._sendMethodNotAllowed(res, ['GET', 'POST']);
            return;
        }

        // GET /api/admin/audit
        if (pathname === '/api/admin/audit') {
            if (method !== 'GET') {
                this._sendMethodNotAllowed(res, ['GET']);
                return;
            }
            let limit = 200;
            const limitRaw = url.searchParams.get('limit');
            if (limitRaw !== null && limitRaw !== '') {
                const value = Number(limitRaw);
                if (!Number.isInteger(value) || value < 1 || value > 1000) {
                    throw new HttpError(400, 'limit must be an integer between 1 and 1000.', 'INVALID_LIMIT');
                }
                limit = value;
            }
            this._sendJson(res, 200, { ok: true, entries: this.audit.list({ limit }) });
            return;
        }

        // POST /api/admin/licenses/:id/revoke
        let match = /^\/api\/admin\/licenses\/([^/]+)\/revoke$/.exec(pathname);
        if (match) {
            if (method !== 'POST') {
                this._sendMethodNotAllowed(res, ['POST']);
                return;
            }
            const id = this._decodeId(match[1]);
            const existing = this.licenses.findById(id);
            if (!existing) {
                this._sendError(res, 404, 'License key not found.', 'LICENSE_NOT_FOUND');
                return;
            }

            let record = existing;
            if (existing.status !== 'revoked') {
                record = this.licenses.revoke(id);
                this.auth.invalidateLicenseSessions(id);
                this.audit.record({
                    action: 'license.revoke',
                    actor: 'admin',
                    outcome: 'success',
                    keyId: record.id,
                    keyMasked: maskLicenseKey(record.key),
                    ip
                });
                this.logger.info('License key revoked', {
                    keyId: record.id,
                    key: maskLicenseKey(record.key)
                });
            }

            this._sendJson(res, 200, { ok: true, license: record, counts: this.licenses.counts() });
            return;
        }

        // DELETE /api/admin/licenses/:id
        match = /^\/api\/admin\/licenses\/([^/]+)$/.exec(pathname);
        if (match) {
            if (method !== 'DELETE') {
                this._sendMethodNotAllowed(res, ['DELETE']);
                return;
            }
            const id = this._decodeId(match[1]);
            const existing = this.licenses.findById(id);
            if (!existing) {
                this._sendError(res, 404, 'License key not found.', 'LICENSE_NOT_FOUND');
                return;
            }

            this.licenses.remove(id);
            this.auth.invalidateLicenseSessions(id);
            this.audit.record({
                action: 'license.delete',
                actor: 'admin',
                outcome: 'success',
                keyId: existing.id,
                keyMasked: maskLicenseKey(existing.key),
                ip
            });
            this.logger.info('License key deleted', {
                keyId: existing.id,
                key: maskLicenseKey(existing.key)
            });

            this._sendJson(res, 200, {
                ok: true,
                deleted: { id: existing.id, maskedKey: maskLicenseKey(existing.key) },
                counts: this.licenses.counts()
            });
            return;
        }

        // --- Admin: dynamic Add / Remove Bot ----------------------------------------
        // /api/admin/bots (GET list dynamically added bots, POST add & start)
        if (pathname === '/api/admin/bots') {
            if (method === 'GET') {
                const bots = this.dynamicBots ? this.dynamicBots.listPublic() : [];
                this._sendJson(res, 200, { ok: true, bots, summary: this.engine.summary(), status: this.engine.status() });
                return;
            }
            if (method === 'POST') {
                if (!this.dynamicBots) throw new HttpError(503, 'Dynamic bot storage is not configured.', 'DYNAMIC_BOTS_UNAVAILABLE');
                const body = await readJsonBody(req);
                const payload = body && typeof body === 'object' ? body : {};
                const rawToken = payload.token !== undefined ? payload.token : payload.botToken;
                const rawGuild = payload.guildId !== undefined
                    ? payload.guildId
                    : (payload.defaultGuildId !== undefined ? payload.defaultGuildId : payload.serverId);

                let record;
                try {
                    record = this.dynamicBots.add({
                        name: payload.name,
                        token: rawToken,
                        guildId: rawGuild,
                        autoJoin: payload.autoJoin,
                        autoMute: payload.autoMute,
                        sensitivity: payload.sensitivity
                    }, { reservedIds: [...this.engine.bots.keys()] });
                } catch (error) {
                    if (error && error.code === 'DUPLICATE_BOT') {
                        throw new DynamicBotError(error.message, 'DUPLICATE_BOT', 409);
                    }
                    throw error;
                }

                // Reject tokens already used by .env bots (checked before saving is
                // preferable, so verify against the live engine and roll back on clash).
                const tokenOwner = this.engine.findBotByToken(record.token);
                if (tokenOwner) {
                    this.dynamicBots.remove(record.id);
                    throw new DynamicBotError(`That bot token is already used by bot "${tokenOwner}".`, 'DUPLICATE_TOKEN', 409);
                }

                let instance;
                try {
                    const dynamicConfig = buildDynamicBotConfig(record, this.config);
                    const controls = {
                        autoJoin: { enabled: Boolean(record.autoJoin), guildId: record.guildId || null },
                        autoMute: { enabled: Boolean(record.autoMute), sensitivity: record.sensitivity }
                    };
                    const botSettings = this.engine.botSettings;
                    if (botSettings && typeof botSettings.setVoiceControls === 'function') {
                        botSettings.setVoiceControls(record.id, controls);
                    }
                    if (typeof this.engine.logger.addSecret === 'function') {
                        this.engine.logger.addSecret(record.token);
                    }
                    const rootLogger = this.logger;
                    // Ensure the root/core logger (shared with the health child) knows the token.
                    if (rootLogger && typeof rootLogger.addSecret === 'function') rootLogger.addSecret(record.token);
                    instance = await this.engine.addBot(dynamicConfig, {
                        start: payload.start !== false,
                        initialVoiceControls: controls
                    });
                } catch (error) {
                    try { this.dynamicBots.remove(record.id); } catch (cleanupError) { /* ignore */ }
                    try {
                        if (this.engine.hasBot(record.id)) await this.engine.removeBot(record.id);
                    } catch (cleanupError) { /* ignore */ }
                    throw error;
                }

                this.audit.record({
                    action: 'bot.add',
                    actor: 'admin',
                    outcome: 'success',
                    keyId: record.id,
                    keyMasked: record.tokenMasked,
                    ip,
                    detail: `dynamic bot ${record.name}`.slice(0, 200)
                });
                this.logger.info('Dynamic bot added and started', {
                    bot: record.id,
                    name: record.name,
                    tokenMasked: record.tokenMasked
                });

                this._sendJson(res, 201, {
                    ok: true,
                    action: 'bot-add',
                    bot: instance.snapshot(),
                    dynamicBot: this.dynamicBots.getPublic(record.id),
                    status: this.engine.status(),
                    summary: this.engine.summary()
                });
                return;
            }

            this._sendMethodNotAllowed(res, ['GET', 'POST']);
            return;
        }

        // DELETE /api/admin/bots/:botId (remove dynamically added bot only)
        const botMatch = /^\/api\/admin\/bots\/([^/]+)$/.exec(pathname);
        if (botMatch) {
            if (method !== 'DELETE') {
                this._sendMethodNotAllowed(res, ['DELETE']);
                return;
            }
            if (!this.dynamicBots) throw new HttpError(503, 'Dynamic bot storage is not configured.', 'DYNAMIC_BOTS_UNAVAILABLE');
            const botId = this._decodeId(botMatch[1]).trim().toLowerCase();
            const record = this.dynamicBots.getPublic(botId);
            if (!record) {
                if (this.engine.hasBot(botId)) {
                    this._sendError(
                        res,
                        409,
                        `Bot "${botId}" is configured in .env and cannot be removed from the dashboard.`,
                        'BOT_CONFIGURED_IN_ENV'
                    );
                    return;
                }
                this._sendError(res, 404, `Bot "${botId}" was not found.`, 'BOT_NOT_FOUND');
                return;
            }

            try {
                if (this.engine.hasBot(botId)) await this.engine.removeBot(botId);
            } catch (error) {
                this.logger.warn('Could not remove dynamic bot from engine', { bot: botId, error });
                if (!(error && error.code === 'BOT_NOT_FOUND')) throw error;
            }
            const removed = this.dynamicBots.remove(botId) || record;

            this.audit.record({
                action: 'bot.remove',
                actor: 'admin',
                outcome: 'success',
                keyId: removed.id,
                keyMasked: removed.tokenMasked,
                ip,
                detail: `dynamic bot ${removed.name}`.slice(0, 200)
            });
            this.logger.info('Dynamic bot removed', { bot: removed.id, name: removed.name });

            this._sendJson(res, 200, {
                ok: true,
                action: 'bot-remove',
                removed,
                status: this.engine.status(),
                summary: this.engine.summary(),
                bots: this.engine.listBots(),
                dynamicBots: this.dynamicBots.listPublic()
            });
            return;
        }

        this._sendError(res, 404, 'API route not found.', 'NOT_FOUND');
    }

    _openEventStream(req, res, url) {
        if (this.sseClients.size >= MAX_SSE_CLIENTS) {
            this._sendError(res, 503, 'Too many live log subscribers.', 'TOO_MANY_SUBSCRIBERS');
            return;
        }

        let replay = 120;
        const replayParam = url.searchParams.get('replay');
        if (replayParam !== null && replayParam !== '') {
            const value = Number(replayParam);
            if (!Number.isInteger(value) || value < 0 || value > MAX_LOGS_LIMIT) {
                throw new HttpError(400, `replay must be an integer between 0 and ${MAX_LOGS_LIMIT}.`, 'INVALID_REPLAY');
            }
            replay = value;
        }

        res.writeHead(200, this._securityHeaders({
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            'Connection': 'keep-alive',
            'X-Accel-Buffering': 'no'
        }));
        if (typeof res.flushHeaders === 'function') res.flushHeaders();

        const client = {
            res,
            closed: false,
            heartbeat: null,
            unsubscribe: null,
            cleanup: null
        };

        const write = (chunk) => {
            if (client.closed || res.writableEnded || res.destroyed) return;
            try {
                res.write(chunk);
            } catch (error) {
                client.cleanup();
            }
        };

        const sendLog = (entry) => {
            write(`event: log\ndata: ${JSON.stringify(entry)}\n\n`);
        };

        const cleanup = () => {
            if (client.closed) return;
            client.closed = true;
            if (client.heartbeat) {
                clearInterval(client.heartbeat);
                client.heartbeat = null;
            }
            if (client.unsubscribe) {
                try { client.unsubscribe(); } catch (error) { /* ignore */ }
                client.unsubscribe = null;
            }
            this.sseClients.delete(client);
            if (!res.writableEnded && !res.destroyed) {
                try { res.end(); } catch (error) { /* ignore */ }
            }
        };

        client.cleanup = cleanup;
        client.heartbeat = setInterval(() => write(': ping\n\n'), this.config.sseHeartbeatMs);
        if (typeof client.heartbeat.unref === 'function') client.heartbeat.unref();

        this.sseClients.add(client);

        const backlog = replay > 0 ? this.engine.getLogs({ limit: replay }) : [];
        for (const entry of backlog) sendLog(entry);
        write(`event: ready\ndata: ${JSON.stringify({ replayed: backlog.length })}\n\n`);

        client.unsubscribe = this.engine.subscribe(sendLog);

        req.on('close', cleanup);
        res.on('close', cleanup);
        res.on('error', cleanup);
    }

    // --- Phase 3: Live Voice Relay WebSocket ------------------------------------

    _getWss() {
        if (!this._wss) {
            this._wss = new WebSocketServer({
                noServer: true,
                maxPayload: MAX_RELAY_FRAME_BYTES,
                perMessageDeflate: false
            });
            this._wss.on('error', (error) => {
                this.logger.warn('Relay WebSocket server error', { error: error && error.message ? error.message : error });
            });
        }
        return this._wss;
    }

    _rejectUpgrade(socket, statusCode, code, message) {
        if (!socket || socket.destroyed) return;
        try {
            const body = JSON.stringify({ ok: false, error: message, code });
            const reason = http.STATUS_CODES[statusCode] || 'Error';
            socket.write(
                `HTTP/1.1 ${statusCode} ${reason}\r\n`
                + 'Connection: close\r\n'
                + 'Content-Type: application/json; charset=utf-8\r\n'
                + `Content-Length: ${Buffer.byteLength(body)}\r\n`
                + 'Cache-Control: no-store\r\n'
                + '\r\n'
                + body
            );
        } catch (error) { /* best-effort */ }
        try { socket.destroy(); } catch (error) { /* best-effort */ }
    }

    _handleUpgrade(req, socket, head) {
        if (socket && typeof socket.on === 'function') socket.on('error', () => {});
        let url;
        try {
            url = new URL(req.url || '/', 'http://localhost');
        } catch (error) {
            this._rejectUpgrade(socket, 400, 'BAD_REQUEST', 'Invalid request URL.');
            return;
        }

        if (url.pathname !== RELAY_WS_PATH) {
            this._rejectUpgrade(socket, 404, 'NOT_FOUND', 'WebSocket route not found.');
            return;
        }
        const method = (req.method || 'GET').toUpperCase();
        if (method !== 'GET') {
            this._rejectUpgrade(socket, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed.');
            return;
        }
        // Same-origin + license cookie or X-Control-Token header only (never a query token).
        if (!isSameOriginRequest(req)) {
            this._rejectUpgrade(socket, 403, 'CROSS_ORIGIN_FORBIDDEN', 'Cross-origin control requests are not allowed.');
            return;
        }
        if (!isControlAuthorized(req, this.config, this.auth)) {
            this._rejectUpgrade(socket, 401, 'UNAUTHORIZED', 'Unauthorized. Sign in with a license key or provide a valid X-Control-Token header.');
            return;
        }

        const botId = url.searchParams.get('bot');
        if (!botId || !String(botId).trim() || String(botId).length > 64) {
            this._rejectUpgrade(socket, 400, 'VALIDATION_ERROR', 'A bot query parameter is required.');
            return;
        }

        let bot;
        try {
            bot = this.engine.getBot(botId);
        } catch (error) {
            this._rejectUpgrade(socket, 404, 'BOT_NOT_FOUND', error.message || 'Bot was not found.');
            return;
        }

        const snapshot = bot.snapshot();
        if (snapshot.state !== 'running') {
            this._rejectUpgrade(socket, 409, 'BOT_NOT_READY', `Bot "${bot.id}" is not connected. Start the bot before starting a live relay.`);
            return;
        }
        if (!snapshot.voice.guildId || snapshot.voice.status === 'idle') {
            this._rejectUpgrade(socket, 409, 'VOICE_NOT_CONNECTED', `Bot "${bot.id}" is not connected to a voice channel. Join a voice channel first.`);
            return;
        }

        try {
            this._getWss().handleUpgrade(req, socket, head, (ws) => {
                this._handleRelaySocket(ws, bot);
            });
        } catch (error) {
            this.logger.warn('Relay WebSocket upgrade failed', { error: error && error.message ? error.message : error });
            try { socket.destroy(); } catch (destroyError) { /* ignore */ }
        }
    }

    _handleRelaySocket(ws, bot) {
        // ws emits 'error' events; always listen so a client reset cannot crash the server.
        ws.on('error', (error) => {
            this.logger.debug('Relay WebSocket error', { botId: bot.id, error: error && error.message ? error.message : error });
        });

        const sendJson = (payload) => {
            if (ws.readyState !== WebSocket.OPEN) return;
            try { ws.send(JSON.stringify(payload)); } catch (error) { /* ignore */ }
        };

        let relay;
        const entry = { ws, botId: bot.id, relay: null, closed: false };
        let endNotified = false;
        const notifyEnded = (reason) => {
            if (endNotified) return;
            endNotified = true;
            sendJson({ type: 'stopped', botId: bot.id, reason });
            try {
                if (ws.readyState === WebSocket.OPEN) ws.close(1000, 'relay ended');
            } catch (error) { /* ignore */ }
        };

        try {
            relay = bot.startRelay({ onEnded: ({ reason }) => notifyEnded(reason) });
        } catch (error) {
            const code = error && error.code ? error.code : 'VOICE_ERROR';
            const message = error && error.message ? String(error.message).slice(0, 240) : 'Could not start live relay.';
            sendJson({ type: 'error', botId: bot.id, code, message });
            try { ws.close(1011, 'relay failed'); } catch (closeError) { /* ignore */ }
            return;
        }

        entry.relay = relay;
        this.relaySockets.add(entry);

        const cleanup = () => {
            if (entry.closed) return;
            entry.closed = true;
            this.relaySockets.delete(entry);
            try { relay.close('client-closed'); } catch (error) { /* ignore */ }
        };

        ws.on('message', (data, isBinary) => {
            if (entry.closed) return;
            if (!isBinary) {
                let message = null;
                try {
                    const text = Buffer.isBuffer(data) ? data.toString('utf8') : String(data);
                    message = JSON.parse(text);
                } catch (error) {
                    return;
                }
                if (message && message.type === 'stop') {
                    notifyEnded('client-stop');
                    try { relay.close('client-stop'); } catch (error) { /* ignore */ }
                    return;
                }
                if (message && message.type === 'ping') sendJson({ type: 'pong' });
                return;
            }
            if (!relay.status().active) {
                notifyEnded('voice-disconnected');
                return;
            }
            const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
            relay.write(chunk);
        });

        ws.on('close', cleanup);
        ws.on('error', cleanup);

        sendJson({ type: 'ready', botId: bot.id, voice: bot.snapshot().voice });
    }

    _mapError(error) {
        if (error instanceof HttpError) {
            return { statusCode: error.statusCode, message: error.message, code: error.code };
        }
        if (error && error.name === 'SoundboardError') {
            return {
                statusCode: Number.isInteger(error.statusCode) ? error.statusCode : 400,
                message: error.message || 'Soundboard request failed.',
                code: error.code || 'VALIDATION_ERROR'
            };
        }
        if (error && error.code === 'BOT_NOT_FOUND') {
            return { statusCode: 404, message: error.message, code: 'BOT_NOT_FOUND' };
        }
        if (error && (error.code === 'DUPLICATE_BOT' || error.code === 'DUPLICATE_TOKEN' || error.name === 'DuplicateBotError')) {
            return { statusCode: 409, message: error.message, code: error.code || 'DUPLICATE_BOT' };
        }
        if (error && error.name === 'ConfigError') {
            return { statusCode: 400, message: error.message, code: 'VALIDATION_ERROR' };
        }
        if (error && (error.code === 'VALIDATION_ERROR' || error.name === 'PresenceError')) {
            return { statusCode: 400, message: error.message, code: 'VALIDATION_ERROR' };
        }
        if (error && (error.name === 'VoiceControlError' || error.code === 'TTS_ERROR')) {
            const statusCode = error.code === 'TTS_ERROR'
                ? (Number.isInteger(error.statusCode) ? error.statusCode : 502)
                : 400;
            return { statusCode, message: error.message || 'Voice control request failed.', code: error.code || 'VALIDATION_ERROR' };
        }
        if (error && error.statusCode && Number.isInteger(error.statusCode) && error.statusCode < 500) {
            return { statusCode: error.statusCode, message: error.message || 'Request failed.', code: error.code || 'REQUEST_FAILED' };
        }
        if (error && error.code === 'VOICE_CONNECT_TIMEOUT') {
            return {
                statusCode: Number.isInteger(error.statusCode) ? error.statusCode : 504,
                message: error.message || 'Voice connection timed out.',
                code: 'VOICE_CONNECT_TIMEOUT'
            };
        }
        if (error && error.code === 'VOICE_ERROR') {
            return { statusCode: 502, message: error.message || 'Voice connection failed.', code: 'VOICE_ERROR' };
        }
        return { statusCode: 500, message: 'Internal server error.', code: 'INTERNAL_ERROR' };
    }

    async _onRequest(req, res) {
        try {
            await this._handle(req, res);
        } catch (error) {
            const mapped = this._mapError(error);

            if (mapped.statusCode >= 500) {
                this.logger.error('Request failed with an unexpected error', {
                    error,
                    method: req.method,
                    url: req.url ? req.url.split('?')[0] : undefined
                });
            }

            if (!res.headersSent) {
                this._sendError(res, mapped.statusCode, mapped.message, mapped.code);
            } else if (!res.writableEnded) {
                try { res.end(); } catch (endError) { /* ignore */ }
            }
        }
    }

    listen() {
        if (this.server) return Promise.reject(new Error('Health server is already listening.'));

        return new Promise((resolve, reject) => {
            const server = http.createServer((req, res) => {
                this._onRequest(req, res);
            });
            this.server = server;

            // Long-lived SSE streams must not be cut off by request timeouts.
            server.requestTimeout = 0;
            server.headersTimeout = 60000;
            server.keepAliveTimeout = 65000;

            const onError = (error) => {
                this.server = null;
                this.logger.error('Health server error', { error });
                reject(error);
            };
            server.once('error', onError);

            // WebSocket upgrades (Live Voice Relay) share the HTTP server/auth.
            server.on('upgrade', (req, socket, head) => {
                try {
                    this._handleUpgrade(req, socket, head);
                } catch (error) {
                    this.logger.warn('Unexpected WebSocket upgrade error', { error: error && error.message ? error.message : error });
                    try { socket.destroy(); } catch (destroyError) { /* ignore */ }
                }
            });

            server.listen(this.config.port, this.config.host, () => {
                server.removeListener('error', onError);
                server.on('error', (error) => {
                    this.logger.error('Health server error', { error });
                });

                const address = server.address();
                this.port = address && typeof address === 'object' ? address.port : this.config.port;
                this.host = this.config.host;

                const displayHost = this.host.includes(':') ? `[${this.host}]` : this.host;
                this.logger.info('Health server listening', {
                    url: `http://${displayHost}:${this.port}`,
                    health: '/health',
                    dashboard: '/',
                    admin: '/admin',
                    controlApi: 'license-key or X-Control-Token'
                });

                resolve({ host: this.host, port: this.port });
            });
        });
    }

    close() {
        const server = this.server;
        this.server = null;

        for (const client of [...this.sseClients]) client.cleanup();

        // Stop every live relay and close its WebSocket.
        for (const entry of [...this.relaySockets]) {
            try { if (entry.relay) entry.relay.close('server-closed'); } catch (error) { /* ignore */ }
            try { entry.ws.terminate(); } catch (error) { /* ignore */ }
            this.relaySockets.delete(entry);
        }
        if (this._wss) {
            for (const client of this._wss.clients) {
                try { client.terminate(); } catch (error) { /* ignore */ }
            }
        }

        if (!server) return Promise.resolve();

        return new Promise((resolve) => {
            server.close(() => resolve());
            if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
        });
    }
}

module.exports = {
    HealthServer,
    HttpError,
    CSP,
    MAX_BODY_BYTES,
    MAX_SSE_CLIENTS,
    MAX_LOGS_LIMIT,
    MAX_RELAY_FRAME_BYTES,
    RELAY_WS_PATH,
    LOG_LEVELS,
    normalizeRemoteAddress,
    isLoopbackAddress,
    timingSafeTokenEquals,
    hasValidControlToken,
    isControlAuthorized,
    isSameOriginRequest,
    clientIp,
    readRawBody
};
