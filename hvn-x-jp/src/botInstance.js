'use strict';

const fs = require('node:fs');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { RestartPolicy } = require('./recovery');
const {
    buildPresencePayload,
    validatePresencePatch,
    mergePresence
} = require('./presence');
const { VoiceController, isVoiceChannelType, DEFAULT_VOICE_READY_TIMEOUT_MS } = require('./voice');
const {
    AUTO_MUTE_REASON,
    DEFAULT_VOICE_CONTROLS,
    LoudnessAnalyzer,
    TtsService,
    VoiceControlError,
    normalizeVoiceControls,
    validateTtsRequest,
    validateVoiceControlsPatch
} = require('./voiceTools');

/**
 * A single supervised Discord bot.
 *
 * States: stopped -> starting -> running -> (recovering -> starting ...) | failed
 * Manual controls (start / stop / restart) always win over automatic recovery.
 * Every Discord.js client is injected through `createClient`, which keeps the
 * lifecycle fully testable without real tokens or network access.
 */

const STATES = Object.freeze({
    STOPPED: 'stopped',
    STARTING: 'starting',
    RUNNING: 'running',
    RECOVERING: 'recovering',
    FAILED: 'failed'
});

// Discord gateway close codes that will never succeed on retry.
const FATAL_GATEWAY_CODES = Object.freeze(new Set([4004, 4010, 4011, 4012, 4013, 4014]));
// discord.js error codes / HTTP statuses that mean "do not retry automatically".
const NON_RETRYABLE_CODES = Object.freeze(new Set([
    'TokenInvalid',
    'TokenMissing',
    'DisallowedIntents',
    4004, 4010, 4011, 4012, 4013, 4014
]));

class BotError extends Error {
    constructor(code, message, statusCode) {
        super(message);
        this.name = 'BotError';
        this.code = code;
        if (Number.isInteger(statusCode)) this.statusCode = statusCode;
    }
}

const SNOWFLAKE_PATTERN = /^\d{1,25}$/;

function normalizeDiscordId(value, label) {
    const text = value === undefined || value === null ? '' : String(value).trim();
    if (!SNOWFLAKE_PATTERN.test(text)) {
        throw new BotError('VALIDATION_ERROR', `${label} must be a numeric Discord ID.`, 400);
    }
    return text;
}

function emptyVoiceState() {
    return {
        status: 'idle',
        guildId: null,
        channelId: null,
        channelName: null,
        guildName: null,
        savedGuildId: null,
        savedChannelId: null
    };
}

function isNonRetryable(error) {
    if (!error) return false;
    const code = error.code;
    if ((typeof code === 'string' || typeof code === 'number') && NON_RETRYABLE_CODES.has(code)) return true;
    if (error.status === 401) return true;
    return false;
}

function iso(timestamp) {
    return timestamp === null || timestamp === undefined ? null : new Date(timestamp).toISOString();
}

// Phase 3 tuning constants.
const RELAY_MAX_BUFFERED_BYTES = 512 * 1024;
const RELAY_PLAYER_BEHAVIORS = Object.freeze({ maxMissedFrames: 250, noSubscriber: 'pause' });
const VOICE_RECEIVE_SILENCE_MS = 1000;
// Discord's Connect permission bit (PermissionsBitField.Flags.Connect). Kept
// as a literal so tests and runtime do not need to import discord.js here.
const DISCORD_CONNECT_PERMISSION = 1n << 20n;

function createDefaultOpusDecoder() {
    // Installed dependency: prism-media (uses opusscript when no native Opus binding exists).
    // eslint-disable-next-line global-require
    const prism = require('prism-media');
    return new prism.opus.Decoder({ rate: 48000, channels: 2, frameSize: 960 });
}

function isBotMemberObject(member) {
    if (!member) return false;
    if (member.bot === true) return true;
    if (member.user && member.user.bot === true) return true;
    return false;
}

/** Converts mono s16le 48 kHz PCM into the stereo s16le layout Discord expects. */
function monoPcmToStereo(pcm) {
    const samples = Math.floor(pcm.length / 2);
    if (samples <= 0) return Buffer.alloc(0);
    const out = Buffer.allocUnsafe(samples * 4);
    for (let i = 0; i < samples; i += 1) {
        const sample = pcm.readInt16LE(i * 2);
        out.writeInt16LE(sample, i * 4);
        out.writeInt16LE(sample, i * 4 + 2);
    }
    return out;
}

function errorMessageOf(error) {
    if (!error) return 'Unknown error';
    return error.message ? String(error.message).slice(0, 240) : String(error).slice(0, 240);
}

class BotInstance extends EventEmitter {
    /**
     * @param {object} options
     * @param {object} options.config Bot config from config.js (token is non-enumerable).
     * @param {object} options.logger Logger (or child logger).
     * @param {(config: object, logger: object) => object} options.createClient Discord client factory.
     * @param {{ setTimeout?: Function, clearTimeout?: Function, now?: Function }} [options.timers]
     * @param {object} [options.voiceLibrary] Injected @discordjs/voice-compatible library (tests).
     * @param {{ guildId?: string|null, channelId?: string|null }} [options.initialVoice] Saved VC backup from the store.
     * @param {(id: string, setting: { guildId: string|null, channelId: string }) => void} [options.onVoiceSettingsChange]
     * @param {object} [options.initialVoiceControls] Persisted Phase 3 auto-join / auto-mute settings.
     * @param {(id: string, controls: object) => void} [options.onVoiceControlsChange]
     * @param {object} [options.ttsService] Injected TTS service (tests).
     * @param {() => import('node:stream').Transform} [options.audioDecoderFactory] Opus→PCM decoder factory (tests).
     */
    constructor({
        config,
        logger,
        createClient,
        timers = {},
        voiceLibrary = null,
        initialVoice = null,
        onVoiceSettingsChange = null,
        initialVoiceControls = null,
        onVoiceControlsChange = null,
        ttsService = null,
        audioDecoderFactory = null,
        getVoiceChannelOccupants = null,
        onVoiceChanged = null,
        onUserVoiceJoined = null,
        voiceReadyTimeoutMs = null
    }) {
        super();

        if (!config || !config.id) throw new TypeError('BotInstance requires a bot config with an id.');
        if (typeof createClient !== 'function') throw new TypeError('BotInstance requires a createClient function.');

        this.config = config;
        this.id = config.id;
        this.name = config.name || config.id;
        this.autoStart = config.autoStart !== false;
        this.logger = logger.child(`bot:${this.id}`, { bot: this.id });
        this._onVoiceSettingsChange = typeof onVoiceSettingsChange === 'function' ? onVoiceSettingsChange : null;
        this._onVoiceControlsChange = typeof onVoiceControlsChange === 'function' ? onVoiceControlsChange : null;
        this._onVoiceChanged = typeof onVoiceChanged === 'function' ? onVoiceChanged : null;
        this._onUserVoiceJoined = typeof onUserVoiceJoined === 'function' ? onUserVoiceJoined : null;
        this._ttsService = ttsService && typeof ttsService.synthesize === 'function'
            ? ttsService
            : new TtsService({ logger: this.logger });
        this._audioDecoderFactory = typeof audioDecoderFactory === 'function'
            ? audioDecoderFactory
            : createDefaultOpusDecoder;

        this._createClient = createClient;
        this._timers = {
            setTimeout: timers.setTimeout || setTimeout,
            clearTimeout: timers.clearTimeout || clearTimeout,
            now: timers.now || Date.now
        };

        const recovery = config.recovery || {};
        this.policy = new RestartPolicy({ ...recovery, now: () => this._now() });
        this.loginTimeoutMs = Number.isFinite(config.loginTimeoutMs) ? config.loginTimeoutMs : 30000;
        this.reconnectGraceMs = Number.isFinite(config.reconnectGraceMs) ? config.reconnectGraceMs : 30000;

        this.presence = {
            status: config.status || 'online',
            activity: config.activity ? { ...config.activity } : null
        };

        this.state = STATES.STOPPED;
        this.client = null;
        this.launch = null;
        this._launchSequence = 0;
        this.restartTimer = null;

        this.restarts = 0;
        this.lastError = null;
        this.account = null;
        this.launchStartedAtMs = null;
        this.readyAtMs = null;
        this.lastTransitionAtMs = this._now();
        this.nextRestartAtMs = null;

        const configuredVoiceReadyTimeout = Number.isFinite(voiceReadyTimeoutMs) && voiceReadyTimeoutMs > 0
            ? voiceReadyTimeoutMs
            : (Number.isFinite(config.voiceReadyTimeoutMs) && config.voiceReadyTimeoutMs > 0
                ? config.voiceReadyTimeoutMs
                : DEFAULT_VOICE_READY_TIMEOUT_MS);
        this.voiceReadyTimeoutMs = configuredVoiceReadyTimeout;
        this._voiceWatchdogs = new Map();
        this.voiceController = new VoiceController({
            library: voiceLibrary,
            logger: this.logger,
            botId: this.id,
            onStateChange: (event) => this._handleVoiceConnectionState(event)
        });
        this.voice = emptyVoiceState();
        if (initialVoice && typeof initialVoice === 'object') {
            this.voice.savedGuildId = initialVoice.guildId ? String(initialVoice.guildId) : null;
            this.voice.savedChannelId = initialVoice.channelId ? String(initialVoice.channelId) : null;
        }
        this.voiceControls = normalizeVoiceControls(initialVoiceControls || DEFAULT_VOICE_CONTROLS);
        this.serverInfo = null;

        // Phase 3 runtime state.
        this._loudListeners = new Map();
        this._speakingBinding = null;
        this._relay = null;
        this._relayGeneration = 0;
        this._ttsPlaying = false;
        this._soundboard = null;
        this._soundboardGeneration = 0;
        this._autoJoinGeneration = 0;
        this._autoJoinInFlight = null;
        this._getVoiceChannelOccupants = typeof getVoiceChannelOccupants === 'function'
            ? getVoiceChannelOccupants
            : null;
    }

    _now() {
        return this._timers.now();
    }

    _setTimer(fn, delayMs) {
        const timer = this._timers.setTimeout(fn, Math.max(0, delayMs));
        if (timer && typeof timer.unref === 'function') timer.unref();
        return timer;
    }

    _clearTimerObject(timer) {
        if (timer !== null && timer !== undefined) this._timers.clearTimeout(timer);
    }

    _clearLaunchTimer(launch, name) {
        if (!launch || !launch.timers[name]) return;
        this._clearTimerObject(launch.timers[name]);
        launch.timers[name] = null;
    }

    _clearLaunchTimers(launch) {
        if (!launch) return;
        for (const name of Object.keys(launch.timers)) this._clearLaunchTimer(launch, name);
    }

    _clearRestartTimer() {
        if (this.restartTimer) {
            this._clearTimerObject(this.restartTimer);
            this.restartTimer = null;
        }
    }

    _guildCount(client) {
        const size = client && client.guilds && client.guilds.cache && client.guilds.cache.size;
        return Number.isFinite(size) ? size : null;
    }

    _voiceSnapshot() {
        const voice = { ...this.voice };
        if (voice.guildId) {
            const status = this.voiceController.status(voice.guildId);
            if (status === 'idle') {
                voice.status = 'idle';
                voice.guildId = null;
                voice.channelId = null;
                voice.channelName = null;
                voice.guildName = null;
            } else {
                voice.status = status;
            }
        }
        return voice;
    }

    _clearVoiceWatchdog(guildId) {
        if (!this._voiceWatchdogs) return;
        const key = String(guildId);
        const timer = this._voiceWatchdogs.get(key);
        if (!timer) return;
        this._voiceWatchdogs.delete(key);
        this._clearTimerObject(timer);
    }

    _clearAllVoiceWatchdogs() {
        if (!this._voiceWatchdogs || this._voiceWatchdogs.size === 0) return;
        for (const key of [...this._voiceWatchdogs.keys()]) this._clearVoiceWatchdog(key);
    }

    _armVoiceWatchdog(guildId, reason = 'connecting-timeout') {
        const key = String(guildId);
        this._clearVoiceWatchdog(key);
        const timer = this._setTimer(() => {
            if (this._voiceWatchdogs.get(key) !== timer) return;
            this._voiceWatchdogs.delete(key);
            if (this.state !== STATES.RUNNING) return;
            if (!this.voice.guildId || String(this.voice.guildId) !== key) return;
            const status = this.voiceController.status(key);
            if (status === 'connected' || status === 'idle') return;
            this._dropVoiceConnection(key, { reason, status });
        }, this.voiceReadyTimeoutMs);
        this._voiceWatchdogs.set(key, timer);
    }

    _handleVoiceConnectionState(event) {
        if (!event || !event.guildId) return;
        if (this.state !== STATES.RUNNING) return;
        const key = String(event.guildId);
        const activeHere = Boolean(this.voice.guildId && String(this.voice.guildId) === key && this.voice.channelId);
        if (!activeHere) return;

        if (event.status === 'connected') {
            this._clearVoiceWatchdog(key);
            if (this.voice.status !== 'connected') {
                this.voice.status = 'connected';
                this.logger.info('Voice connection ready', {
                    guildId: key,
                    channelId: this.voice.channelId || undefined,
                    previousStatus: event.previousStatus
                });
            }
            return;
        }

        if (event.status === 'connecting') {
            this.logger.info('Voice connection reconnecting', {
                guildId: key,
                channelId: this.voice.channelId || undefined,
                previousStatus: event.previousStatus
            });
            this._armVoiceWatchdog(key, 'reconnect-timeout');
            return;
        }

        if (event.status === 'disconnected' || event.status === 'idle') {
            this._dropVoiceConnection(key, {
                reason: event.status === 'disconnected' ? 'connection-disconnected' : 'connection-destroyed',
                status: event.status
            });
        }
    }

    /**
     * Tears down a lost/stuck voice connection and marks this bot idle so it is
     * immediately available for Auto-Join instead of looking occupied forever.
     */
    _dropVoiceConnection(guildId, { reason = 'connection-lost', status = null } = {}) {
        const key = String(guildId);
        const activeHere = Boolean(this.voice.guildId && String(this.voice.guildId) === key);
        const channelId = activeHere ? this.voice.channelId : null;
        const savedGuildId = this.voice.savedGuildId;
        const savedChannelId = this.voice.savedChannelId;

        this._clearVoiceWatchdog(key);
        this._cleanupVoiceRuntime(reason);
        this.voiceController.leave(key, { silent: true });
        if (activeHere) {
            this.voice = { ...emptyVoiceState(), savedGuildId, savedChannelId };
            this._autoJoinGeneration += 1;
            if (this._autoJoinInFlight && String(this._autoJoinInFlight.guildId) === key) {
                this._autoJoinInFlight = null;
            }
        }

        const message = reason === 'reconnect-timeout' || reason === 'connecting-timeout'
            ? 'Voice connection stuck connecting; cleared and marked idle'
            : 'Voice connection lost; cleared and marked idle';
        this.logger.warn(message, {
            guildId: key,
            channelId: channelId || undefined,
            status: status || undefined,
            reason,
            timeoutMs: this.voiceReadyTimeoutMs
        });

        if (activeHere) this._notifyVoiceChanged(key, channelId);
    }

    _resetActiveVoice() {
        const hadActive = this.voiceController.activeGuildIds.length > 0 || Boolean(this.voice.guildId);
        this._cleanupVoiceRuntime('voice-reset');
        this._clearAllVoiceWatchdogs();
        this.voiceController.leaveAll();
        this._autoJoinInFlight = null;
        this._autoJoinGeneration += 1;
        this.voice = {
            ...emptyVoiceState(),
            savedGuildId: this.voice.savedGuildId,
            savedChannelId: this.voice.savedChannelId
        };
        this.serverInfo = null;
        return hadActive;
    }

    /** Tears down relay, TTS / soundboard playback, receiver subscriptions and loudness listeners. */
    _cleanupVoiceRuntime(reason = 'voice-reset') {
        this._unbindSpeaking();
        this._clearLoudListeners();
        this._stopRelay(reason);
        this._ttsPlaying = false;
        this._soundboard = null;
        this._clearAllVoiceWatchdogs();
    }

    snapshot() {
        let used = 0;
        try {
            used = this.policy.used;
        } catch (error) {
            used = 0;
        }

        return {
            id: this.id,
            name: this.name,
            origin: this.config.origin === 'dynamic' ? 'dynamic' : 'env',
            tokenMasked: this.config.tokenMasked || null,
            state: this.state,
            connected: this.state === STATES.RUNNING && Boolean(this.launch && this.launch.gatewayConnected),
            account: this.account ? { ...this.account } : null,
            activity: this.presence.activity ? { ...this.presence.activity } : null,
            status: this.presence.status,
            autoStart: this.autoStart,
            guildCount: this.client ? this._guildCount(this.client) : null,
            server: this.serverInfo ? {
                ...this.serverInfo,
                voiceChannels: Array.isArray(this.serverInfo.voiceChannels)
                    ? this.serverInfo.voiceChannels.map(channel => ({ ...channel }))
                    : []
            } : null,
            voice: this._voiceSnapshot(),
            voiceControls: this.getVoiceControls(),
            voiceRuntime: {
                relayActive: Boolean(this._relay),
                ttsPlaying: Boolean(this._ttsPlaying)
            },
            soundboard: this._soundboardSnapshot(),
            restarts: this.restarts,
            consecutiveFailures: used,
            maxRestarts: this.policy.maxRestarts,
            lastError: this.lastError ? { ...this.lastError } : null,
            nextRestartAt: iso(this.nextRestartAtMs),
            startedAt: iso(this.launchStartedAtMs),
            readyAt: iso(this.readyAtMs),
            lastTransitionAt: iso(this.lastTransitionAtMs)
        };
    }

    _transition(nextState) {
        this.state = nextState;
        this.lastTransitionAtMs = this._now();
        try {
            this.emit('state', this.snapshot());
        } catch (error) {
            this.logger.warn('State listener threw an error', { error });
        }
    }

    _settle(launch) {
        if (!launch || launch.settled) return;
        launch.settled = true;
        launch.resolveOutcome(this.snapshot());
    }

    _attach(launch, client) {
        const guard = (fn) => (...args) => {
            // Ignore events from superseded/destroyed clients.
            if (this.launch !== launch || this.client !== client || launch.failed) return;
            try {
                fn(...args);
            } catch (error) {
                this.logger.error('Unhandled error in bot event handler', { error });
                this._onFailure(launch, client, error, 'event-handler');
            }
        };

        const handlers = [
            ['clientReady', guard((readyClient) => {
                if (this.state === STATES.STARTING) {
                    this._onReady(launch, client, readyClient);
                } else if (this.state === STATES.RUNNING) {
                    this._onGatewayRestored(launch, client, 'Gateway re-identified; presence re-applied');
                }
            })],

            ['error', guard((error) => {
                this.logger.error('Discord client error', { error });
                if (isNonRetryable(error)) this._onFailure(launch, client, error, 'client-error');
            })],

            ['shardError', guard((error, shardId) => {
                this.logger.error('Gateway shard error', { error, shardId });
                if (isNonRetryable(error)) this._onFailure(launch, client, error, 'shard-error');
            })],

            ['warn', guard((message) => {
                this.logger.warn('Discord client warning', { message: String(message) });
            })],

            ['shardDisconnect', guard((event = {}, shardId) => {
                const code = event.code;
                const reason = event.reason ? String(event.reason) : undefined;

                launch.gatewayConnected = false;
                launch.disconnected = true;

                this.logger.warn('Gateway disconnected', { code, reason, shardId });

                if (FATAL_GATEWAY_CODES.has(code)) {
                    this._onFailure(
                        launch,
                        client,
                        new BotError(code, `Discord closed the gateway with fatal code ${code}.`),
                        'gateway-fatal'
                    );
                    return;
                }

                this._armDisconnectWatchdog(launch, client);
            })],

            ['shardReconnecting', guard((shardId) => {
                this.logger.info('Gateway reconnecting', { shardId });
            })],

            ['shardResume', guard((shardId, replayedEvents) => {
                this._onGatewayRestored(launch, client, 'Gateway resumed; presence re-applied', {
                    shardId,
                    replayedEvents
                });
            })],

            ['invalidated', guard(() => {
                this.logger.warn('Discord session invalidated; rebuilding client');
                this._onFailure(
                    launch,
                    client,
                    new BotError('SESSION_INVALIDATED', 'Discord invalidated the session.'),
                    'invalidated'
                );
            })],

            // Phase 3: auto-join / auto-leave watchdog + per-speaker loud-mic tracking.
            ['voiceStateUpdate', guard((oldState, newState) => {
                this._handleVoiceStateUpdate(oldState, newState);
            })]
        ];

        for (const [event, handler] of handlers) {
            client.on(event, handler);
        }

        launch.listeners = handlers;
    }

    _detach(launch) {
        if (!launch || !launch.client || !launch.listeners.length) return;
        const client = launch.client;
        for (const [event, handler] of launch.listeners) {
            try {
                if (typeof client.off === 'function') client.off(event, handler);
                else if (typeof client.removeListener === 'function') client.removeListener(event, handler);
            } catch (error) {
                // Listener cleanup is best-effort.
            }
        }
        launch.listeners = [];
    }

    _destroyClient(client) {
        if (!client) return;
        try {
            const result = typeof client.destroy === 'function' ? client.destroy() : undefined;
            if (result && typeof result.catch === 'function') {
                result.catch(error => this.logger.debug('Client destroy rejected', { error }));
            }
        } catch (error) {
            this.logger.warn('Error while destroying Discord client', { error });
        }
    }

    _applyPresence(launch, client) {
        const payload = buildPresencePayload(this.presence);

        try {
            const user = client.user;
            if (user && typeof user.setPresence === 'function') {
                user.setPresence(payload);
            } else if (typeof client.setPresence === 'function') {
                client.setPresence(payload);
            } else {
                this.logger.warn('Discord client does not support setting presence');
            }
        } catch (error) {
            // A cosmetic presence failure must never take the bot offline.
            this.logger.warn('Could not apply bot presence', { error });
        }
    }

    _armStableTimer(launch, client) {
        const stableAfterMs = this.policy.stableAfterMs;

        const markStable = () => {
            if (this.launch !== launch || this.client !== client || this.state !== STATES.RUNNING) return;

            const hadHistory = this.policy.used > 0 || this.lastError !== null;
            this.policy.reset();
            this.lastError = null;

            if (hadHistory) this.logger.info('Connection stable; recovery budget reset');
        };

        if (stableAfterMs <= 0) {
            markStable();
            return;
        }

        launch.timers.stable = this._setTimer(() => {
            launch.timers.stable = null;
            markStable();
        }, stableAfterMs);
    }

    _armDisconnectWatchdog(launch, client) {
        this._clearLaunchTimer(launch, 'disconnect');

        launch.timers.disconnect = this._setTimer(() => {
            launch.timers.disconnect = null;
            if (this.launch !== launch || this.client !== client || launch.failed || this.state !== STATES.RUNNING) return;

            this.logger.warn('Gateway did not recover in time; rebuilding client', { graceMs: this.reconnectGraceMs });
            this._onFailure(
                launch,
                client,
                new BotError('GATEWAY_TIMEOUT', `Gateway did not recover within ${this.reconnectGraceMs}ms.`),
                'watchdog'
            );
        }, this.reconnectGraceMs);
    }

    async _launch(reason) {
        this._clearRestartTimer();
        this.nextRestartAtMs = null;
        this._resetActiveVoice();

        let resolveOutcome;
        const outcome = new Promise(resolve => {
            resolveOutcome = resolve;
        });

        const launch = {
            id: ++this._launchSequence,
            reason,
            client: null,
            listeners: [],
            timers: { login: null, stable: null, disconnect: null },
            settled: false,
            failed: false,
            gatewayConnected: false,
            disconnected: false,
            resolveOutcome
        };

        this.launch = launch;
        this.client = null;
        this.account = null;
        this.readyAtMs = null;
        this.launchStartedAtMs = this._now();

        if (reason === 'auto-recovery') {
            this.restarts += 1;
            this.logger.warn('Starting automatic recovery', {
                attempt: this.policy.used,
                maxRestarts: this.policy.maxRestarts
            });
        } else if (reason === 'manual-restart') {
            this.logger.info('Restarting bot');
        } else {
            this.logger.info('Starting bot');
        }

        this._transition(STATES.STARTING);

        let client;
        try {
            client = this._createClient(this.config, this.logger);
        } catch (error) {
            this._onFailure(launch, null, error, 'client-create');
            return outcome;
        }

        if (!client || typeof client.on !== 'function' || typeof client.login !== 'function') {
            this._onFailure(
                launch,
                null,
                new BotError('INVALID_CLIENT', 'Discord client factory did not return a valid client.'),
                'client-create'
            );
            return outcome;
        }

        launch.client = client;
        this.client = client;
        this._attach(launch, client);

        launch.timers.login = this._setTimer(() => {
            launch.timers.login = null;
            this._onFailure(
                launch,
                client,
                new BotError('LOGIN_TIMEOUT', `Login timed out after ${this.loginTimeoutMs}ms.`),
                'login-timeout'
            );
        }, this.loginTimeoutMs);

        let loginPromise;
        try {
            loginPromise = Promise.resolve(client.login(this.config.token));
        } catch (error) {
            this._onFailure(launch, client, error, 'login');
            return outcome;
        }

        loginPromise.then(
            () => this._onLoginResolved(launch, client),
            (error) => this._onFailure(launch, client, error, 'login')
        );

        return outcome;
    }

    _onLoginResolved(launch, client) {
        if (this.launch !== launch || this.client !== client || launch.failed) return;
        if (this.state !== STATES.STARTING || launch.settled) return;

        // Fallback: some client implementations resolve login() once ready
        // without emitting clientReady in the same tick.
        let ready = false;
        try {
            ready = typeof client.isReady === 'function' ? client.isReady() === true : Boolean(client.user);
        } catch (error) {
            ready = false;
        }
        if (ready) this._onReady(launch, client, client);
    }

    _onReady(launch, client, readyClient) {
        if (this.launch !== launch || this.client !== client || launch.failed) return;
        if (launch.settled && this.state === STATES.RUNNING) return;
        if (this.state !== STATES.STARTING) return;

        this._clearLaunchTimer(launch, 'login');
        this._clearLaunchTimer(launch, 'disconnect');

        launch.gatewayConnected = true;
        launch.disconnected = false;

        const user = (readyClient && readyClient.user) || client.user || null;
        this.account = user ? {
            id: user.id ?? null,
            username: user.username ?? null,
            globalName: user.globalName ?? null
        } : null;

        this.readyAtMs = this._now();
        this.lastError = null;
        this._applyPresence(launch, client);
        this._transition(STATES.RUNNING);
        this._settle(launch);

        const label = this.account && this.account.username
            ? `${this.account.username}${this.account.id ? ` (${this.account.id})` : ''}`
            : this.name;
        this.logger.info('Connected to Discord', { account: label, guilds: this._guildCount(client) ?? undefined });

        this._armStableTimer(launch, client);

        // If Auto-Join is already enabled, catch up with users waiting in a VC.
        if (this.voiceControls.autoJoin.enabled) {
            this._evaluateAutoJoinNow().catch(error => {
                this.logger.debug('Auto-join evaluation failed after ready', { error: errorMessageOf(error) });
            });
        }
    }

    _onGatewayRestored(launch, client, message, extra = {}) {
        if (this.launch !== launch || this.client !== client || launch.failed) return;
        if (this.state !== STATES.RUNNING) return;

        launch.gatewayConnected = true;
        launch.disconnected = false;
        this._clearLaunchTimer(launch, 'disconnect');
        this._applyPresence(launch, client);
        this.logger.info(message, extra);
    }

    _onFailure(launch, client, error, source) {
        if (!launch || this.launch !== launch || launch.failed) return;
        if (this.state === STATES.STOPPED || this.state === STATES.FAILED) return;

        launch.failed = true;
        launch.gatewayConnected = false;

        this._clearLaunchTimers(launch);
        this._detach(launch);
        if (client) this._destroyClient(client);
        if (this.client === client) this.client = null;

        const now = this._now();
        const rawCode = error && error.code !== undefined ? error.code : undefined;
        const summary = {
            name: (error && error.name) || 'Error',
            message: (error && error.message) ? String(error.message) : String(error),
            code: typeof rawCode === 'string' || typeof rawCode === 'number' ? rawCode : undefined,
            status: error && Number.isFinite(error.status) ? error.status : undefined,
            source,
            at: iso(now)
        };
        this.lastError = summary;
        this.account = null;
        this.readyAtMs = null;
        this._resetActiveVoice();

        if (isNonRetryable(error)) {
            this.logger.error('Bot stopped: non-recoverable Discord error', { source, error });
            this.nextRestartAtMs = null;
            this._transition(STATES.FAILED);
            this._settle(launch);
            return;
        }

        let decision;
        try {
            decision = this.policy.recordCrash(now);
        } catch (policyError) {
            this.logger.error('Recovery policy failed; stopping bot', { source, error: policyError });
            this.nextRestartAtMs = null;
            this._transition(STATES.FAILED);
            this._settle(launch);
            return;
        }

        if (!decision.allowed) {
            this.logger.error('Automatic recovery stopped: restart limit reached', {
                source,
                error,
                used: decision.used,
                maxRestarts: decision.maxRestarts
            });
            this.nextRestartAtMs = null;
            this._transition(STATES.FAILED);
            this._settle(launch);
            return;
        }

        this.nextRestartAtMs = now + decision.delayMs;
        this.logger.warn('Bot crashed; scheduling automatic restart', {
            source,
            error: summary.message,
            code: summary.code,
            attempt: decision.attempt,
            maxRestarts: decision.maxRestarts,
            delayMs: decision.delayMs
        });
        this._transition(STATES.RECOVERING);
        this._settle(launch);

        const failedLaunch = launch;
        this.restartTimer = this._setTimer(() => {
            this.restartTimer = null;
            if (this.state !== STATES.RECOVERING || this.launch !== failedLaunch) return;
            this.nextRestartAtMs = null;
            this._launch('auto-recovery').catch(errorLaunch => {
                this.logger.error('Automatic recovery launch failed unexpectedly', { error: errorLaunch });
            });
        }, decision.delayMs);
    }

    /**
     * Starts the bot. Idempotent while starting or running.
     * Resolves with a snapshot once the launch either connects, fails or is
     * stopped by a control call.
     */
    async start() {
        if (this.state === STATES.RUNNING || this.state === STATES.STARTING) return this.snapshot();

        this._clearRestartTimer();
        this.nextRestartAtMs = null;
        this.policy.reset();
        this.lastError = null;

        return this._launch('manual-start');
    }

    _halt({ log = true, reason = 'manual-stop' } = {}) {
        const launch = this.launch;
        if (launch) {
            launch.failed = true;
            launch.gatewayConnected = false;
            this._clearLaunchTimers(launch);
            this._detach(launch);
            this._settle(launch);
        }

        const client = this.client;
        this.client = null;
        this.launch = null;
        this._clearRestartTimer();
        this.nextRestartAtMs = null;
        this.account = null;
        this.readyAtMs = null;
        // Invalidate any in-flight Auto-Join so it cannot reconnect a stopped/removed bot.
        this._autoJoinGeneration += 1;
        this._autoJoinInFlight = null;
        this._resetActiveVoice();

        if (client) this._destroyClient(client);

        const wasActive = this.state !== STATES.STOPPED;
        this._transition(STATES.STOPPED);

        if (log && wasActive) this.logger.info('Bot stopped', { reason });
        return this.snapshot();
    }

    async stop() {
        return this._halt({ log: true, reason: 'manual-stop' });
    }

    async restart() {
        this._halt({ log: false, reason: 'manual-restart' });
        this.policy.reset();
        this.lastError = null;
        return this._launch('manual-restart');
    }

    /**
     * Reports an unexpected crash for a running/starting bot so the recovery
     * policy can take over. Returns true when the crash was handled.
     */
    reportCrash(error, source = 'reported') {
        const launch = this.launch;
        if (!launch || launch.failed || this.state === STATES.STOPPED || this.state === STATES.FAILED || this.state === STATES.RECOVERING) {
            this.logger.debug('Crash report ignored; bot is not running', { source, state: this.state });
            return false;
        }

        const normalized = error instanceof Error ? error : new Error(String(error));
        this._onFailure(launch, this.client, normalized, source);
        return true;
    }

    /**
     * Updates the desired presence (status and/or activity). Takes effect
     * immediately when running and is remembered across restarts.
     */
    updatePresence(patch) {
        const clean = validatePresencePatch(patch);
        const next = mergePresence(this.presence, clean);
        this.presence = next;

        if (this.state === STATES.RUNNING && this.launch && this.client) {
            this._applyPresence(this.launch, this.client);
        }

        this.logger.info('Presence updated', {
            status: next.status,
            activity: next.activity ? `${next.activity.type}: ${next.activity.text}` : null
        });

        return this.snapshot();
    }

    // --- per-bot server + voice channel controls ---------------------------------

    _readyClient() {
        if (this.state !== STATES.RUNNING || !this.client) {
            throw new BotError(
                'BOT_NOT_READY',
                `Bot "${this.id}" is not connected. Start the bot and wait until it is running before using server or voice controls.`,
                409
            );
        }
        return this.client;
    }

    _channelsCache(guild) {
        const cache = guild && guild.channels && guild.channels.cache;
        return cache && typeof cache.get === 'function' ? cache : null;
    }

    async _resolveGuild(guildId) {
        const client = this._readyClient();
        const cache = client.guilds && client.guilds.cache;
        let guild = cache && typeof cache.get === 'function' ? cache.get(guildId) : null;

        if (!guild && client.guilds && typeof client.guilds.fetch === 'function') {
            try {
                guild = await client.guilds.fetch(guildId);
            } catch (error) {
                guild = null;
            }
        }

        if (!guild) {
            throw new BotError(
                'GUILD_NOT_FOUND',
                `Bot "${this.id}" is not in server (guild) ${guildId}. Check that the Server ID is correct and that the bot is a member.`,
                404
            );
        }
        return guild;
    }

    async _tryResolveGuild(guildId) {
        try {
            return await this._resolveGuild(guildId);
        } catch (error) {
            if (error && error.code === 'GUILD_NOT_FOUND') return null;
            throw error;
        }
    }

    async _resolveVoiceChannel(guild, channelId) {
        const cache = this._channelsCache(guild);
        let channel = cache ? cache.get(channelId) : null;

        if (!channel && guild.channels && typeof guild.channels.fetch === 'function') {
            try {
                channel = await guild.channels.fetch(channelId);
            } catch (error) {
                channel = null;
            }
        }

        if (!channel) {
            throw new BotError(
                'CHANNEL_NOT_FOUND',
                `Voice channel ${channelId} was not found in server ${String(guild.id || '')}.`,
                404
            );
        }
        if (!isVoiceChannelType(channel.type)) {
            throw new BotError('INVALID_CHANNEL_TYPE', `Channel ${channelId} is not a voice channel.`, 400);
        }
        return channel;
    }

    _buildServerInfo(guild, requestedId) {
        const voiceChannels = [];
        const cache = guild && guild.channels && guild.channels.cache;
        if (cache && typeof cache.values === 'function') {
            for (const channel of cache.values()) {
                if (!channel || !isVoiceChannelType(channel.type)) continue;
                const members = channel.members && Number.isFinite(channel.members.size) ? channel.members.size : null;
                voiceChannels.push({
                    id: String(channel.id),
                    name: channel.name ? String(channel.name) : String(channel.id),
                    type: Number(channel.type),
                    members
                });
            }
        }
        voiceChannels.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));

        const memberCount = Number.isFinite(guild.memberCount) ? guild.memberCount : null;
        return {
            id: String(guild.id || requestedId),
            name: guild.name ? String(guild.name) : `Server ${requestedId}`,
            memberCount,
            voiceChannels,
            loadedAt: iso(this._now())
        };
    }

    /**
     * Fetches a guild the bot is a member of and stores its voice channels for
     * this bot only. Never affects other bots.
     */
    async loadServer(guildId) {
        const id = normalizeDiscordId(guildId, 'guildId');
        const guild = await this._resolveGuild(id);
        this.serverInfo = this._buildServerInfo(guild, id);

        this.logger.info('Loaded server for voice controls', {
            guildId: this.serverInfo.id,
            guildName: this.serverInfo.name,
            voiceChannels: this.serverInfo.voiceChannels.length
        });
        return this.snapshot();
    }

    async _findGuildForChannel(channelId) {
        const candidates = [];
        if (this.serverInfo && this.serverInfo.id && !candidates.includes(this.serverInfo.id)) {
            candidates.push(this.serverInfo.id);
        }
        if (this.voice.savedGuildId && !candidates.includes(this.voice.savedGuildId)) {
            candidates.push(this.voice.savedGuildId);
        }

        for (const id of candidates) {
            const guild = await this._tryResolveGuild(id);
            if (!guild) continue;
            const cache = this._channelsCache(guild);
            if (cache && cache.get(channelId)) return guild;
        }

        const client = this._readyClient();
        const guildCache = client.guilds && client.guilds.cache;
        if (guildCache && typeof guildCache.values === 'function') {
            for (const guild of guildCache.values()) {
                const cache = this._channelsCache(guild);
                const channel = cache ? cache.get(channelId) : null;
                if (channel && isVoiceChannelType(channel.type)) return guild;
            }
        }

        // If the loaded/saved guild simply did not have the channel cached, let
        // _resolveVoiceChannel try guild.channels.fetch() on it.
        for (const id of candidates) {
            const guild = await this._tryResolveGuild(id);
            if (guild) return guild;
        }
        return null;
    }

    async joinVoice({ guildId = null, channelId = null } = {}) {
        let rawChannelId = channelId;
        if (rawChannelId === null || rawChannelId === undefined || String(rawChannelId).trim() === '') {
            rawChannelId = this.voice.savedChannelId;
        }
        const targetChannelId = normalizeDiscordId(rawChannelId, 'channelId');

        const hasGuildId = guildId !== null && guildId !== undefined && String(guildId).trim() !== '';
        let guild;
        if (hasGuildId) {
            guild = await this._resolveGuild(normalizeDiscordId(guildId, 'guildId'));
        } else {
            guild = await this._findGuildForChannel(targetChannelId);
        }

        if (!guild) {
            throw new BotError(
                'GUILD_NOT_FOUND',
                `Could not find a server containing voice channel ${targetChannelId}. Load the server first or save a VC backup with a server ID.`,
                404
            );
        }

        const channel = await this._resolveVoiceChannel(guild, targetChannelId);
        const resolvedGuildId = String(guild.id || guildId || this.serverInfo && this.serverInfo.id || '');
        const guildName = guild.name ? String(guild.name) : resolvedGuildId;
        const channelName = channel.name ? String(channel.name) : targetChannelId;

        // Fail fast with an actionable error when Discord would otherwise
        // silently ignore the voice gateway join (no VOICE_STATE_UPDATE) and
        // leave the socket stuck in `signalling`/`connecting`.
        if (!this._canConnectToVoiceChannel(channel, guild)) {
            throw new BotError(
                'VOICE_MISSING_PERMISSION',
                `Bot "${this.name}" is missing the Connect permission for voice channel "${channelName}" (${targetChannelId}) in "${guildName}". Grant Connect on that channel (or its category) to this bot or its role.`,
                403
            );
        }

        // One active voice channel per bot: replace any previous connection.
        const previousGuildId = this.voice.guildId ? String(this.voice.guildId) : null;
        const previousChannelId = this.voice.channelId ? String(this.voice.channelId) : null;
        const hadActiveVoice = Boolean(previousGuildId || this.voiceController.activeGuildIds.length > 0);
        const savedGuildId = this.voice.savedGuildId;
        const savedChannelId = this.voice.savedChannelId;

        this._cleanupVoiceRuntime('switch-voice');
        this.voice = { ...emptyVoiceState(), savedGuildId, savedChannelId };
        this.voiceController.leaveAll();

        let result;
        try {
            // Undeafened and unmuted so the receiver can decode speaking users
            // and audio playback works normally.
            result = this.voiceController.join({
                guild,
                guildId: resolvedGuildId,
                channelId: targetChannelId,
                selfDeaf: false,
                selfMute: false
            });
        } catch (error) {
            this.logger.warn('Could not join voice channel', {
                guildId: resolvedGuildId,
                channelId: targetChannelId,
                error
            });
            if (hadActiveVoice) this._notifyVoiceChanged(previousGuildId, previousChannelId);
            const message = error && error.message ? String(error.message).slice(0, 240) : 'Unknown voice error.';
            throw new BotError('VOICE_ERROR', `Could not join voice channel: ${message}`, 502);
        }

        // Do not expose `connecting` as a live occupied VC: wait (bounded) until
        // @discordjs/voice reports `ready`, otherwise destroy the stuck socket.
        if (result.status !== 'connected') {
            try {
                await this.voiceController.waitForReady(resolvedGuildId, { timeoutMs: this.voiceReadyTimeoutMs });
            } catch (error) {
                const reason = error && error.code ? error.code : 'VOICE_CONNECT_FAILED';
                const isTimeout = reason === 'VOICE_CONNECT_TIMEOUT';
                const stalledConnection = this.voiceController.getConnection(resolvedGuildId);
                const stalledState = stalledConnection && stalledConnection.state ? stalledConnection.state : null;
                const stalledPackets = stalledConnection && stalledConnection.packets ? stalledConnection.packets : null;
                const ownVoiceState = guild.voiceStates && guild.voiceStates.cache && this.client && this.client.user
                    ? guild.voiceStates.cache.get(this.client.user.id)
                    : null;
                const diagnostics = {
                    rawStatus: stalledState && stalledState.status !== undefined ? stalledState.status : null,
                    networkingCode: stalledState && stalledState.networking && stalledState.networking.state
                        ? stalledState.networking.state.code
                        : null,
                    hasStatePacket: Boolean(stalledPackets && stalledPackets.state),
                    hasServerPacket: Boolean(stalledPackets && stalledPackets.server),
                    voiceEndpoint: stalledPackets && stalledPackets.server && stalledPackets.server.endpoint
                        ? String(stalledPackets.server.endpoint)
                        : null,
                    ownVoiceChannelId: ownVoiceState && ownVoiceState.channelId ? ownVoiceState.channelId : null
                };
                this.voiceController.leave(resolvedGuildId, { silent: true });
                this._cleanupVoiceRuntime('voice-connect-failed');
                this.voice = {
                    ...emptyVoiceState(),
                    savedGuildId: this.voice.savedGuildId,
                    savedChannelId: this.voice.savedChannelId
                };
                this.logger.warn(
                    isTimeout
                        ? 'Voice join timed out waiting for ready; connection cleared'
                        : 'Voice connection closed before becoming ready; cleared',
                    {
                        guildId: resolvedGuildId,
                        guildName,
                        channelId: targetChannelId,
                        channelName,
                        timeoutMs: this.voiceReadyTimeoutMs,
                        reason,
                        error: errorMessageOf(error),
                        ...diagnostics
                    }
                );
                if (hadActiveVoice) this._notifyVoiceChanged(previousGuildId, previousChannelId);
                throw new BotError(
                    isTimeout ? 'VOICE_CONNECT_TIMEOUT' : 'VOICE_ERROR',
                    isTimeout
                        ? `Voice channel connection timed out after ${this.voiceReadyTimeoutMs}ms.`
                        : `Could not join voice channel: ${errorMessageOf(error)}`,
                    isTimeout ? 504 : 502
                );
            }
        }

        if (this.voiceController.status(resolvedGuildId) !== 'connected') {
            this.voiceController.leave(resolvedGuildId, { silent: true });
            this._cleanupVoiceRuntime('voice-connect-failed');
            this.voice = {
                ...emptyVoiceState(),
                savedGuildId: this.voice.savedGuildId,
                savedChannelId: this.voice.savedChannelId
            };
            this.logger.warn('Voice connection was not ready after join; connection cleared', {
                guildId: resolvedGuildId,
                channelId: targetChannelId,
                status: this.voiceController.status(resolvedGuildId)
            });
            if (hadActiveVoice) this._notifyVoiceChanged(previousGuildId, previousChannelId);
            throw new BotError('VOICE_ERROR', 'Voice connection did not become ready.', 502);
        }

        this.voice = {
            ...this.voice,
            status: 'connected',
            guildId: resolvedGuildId,
            channelId: targetChannelId,
            channelName,
            guildName
        };

        this.logger.info('Joined voice channel', {
            guildId: resolvedGuildId,
            guildName,
            channelId: targetChannelId,
            channelName,
            status: 'connected'
        });

        // Phase 3: hook up receiver events and loud-mic tracking for this connection.
        this._bindSpeaking(resolvedGuildId);
        if (this.voiceControls.autoMute.enabled) this._syncLoudListeners();
        this._notifyVoiceChanged(resolvedGuildId, targetChannelId);

        return this.snapshot();
    }

    /** Leaves whatever voice channel this bot is currently connected to. */
    leaveVoice({ silent = false } = {}) {
        const guildId = this.voice.guildId || this.voiceController.activeGuildIds[0] || null;
        const channelId = this.voice.channelId;
        const hadActive = Boolean(guildId) || this.voiceController.activeGuildIds.length > 0;
        const savedGuildId = this.voice.savedGuildId;
        const savedChannelId = this.voice.savedChannelId;

        this._cleanupVoiceRuntime('leave-voice');
        this._autoJoinInFlight = null;
        this._autoJoinGeneration += 1;
        this.voice = { ...emptyVoiceState(), savedGuildId, savedChannelId };
        this.voiceController.leaveAll();

        if (hadActive && !silent) {
            this.logger.info('Left voice channel', { guildId, channelId });
        }
        if (hadActive) this._notifyVoiceChanged(guildId, channelId);
        return this.snapshot();
    }

    /**
     * Tells the supervisor that this bot entered/left/switched a voice channel
     * so idle Auto-Join bots can be re-evaluated against the freed or newly
     * occupied channel (keeps the 1-bot-per-VC distribution converging).
     */
    _notifyVoiceChanged(guildId, channelId) {
        if (!this._onVoiceChanged) return;
        try {
            this._onVoiceChanged(this.id, { guildId: guildId ? String(guildId) : null, channelId: channelId ? String(channelId) : null });
        } catch (error) {
            this.logger.debug('Voice change listener failed', { error: errorMessageOf(error) });
        }
    }

    /** Persists a manual per-bot VC backup ID (does not join the channel). */
    saveVoiceSetting({ guildId = null, channelId } = {}) {
        const savedChannelId = normalizeDiscordId(channelId, 'channelId');
        const hasGuildId = guildId !== null && guildId !== undefined && String(guildId).trim() !== '';
        const savedGuildId = hasGuildId ? normalizeDiscordId(guildId, 'guildId') : null;

        if (this._onVoiceSettingsChange) {
            try {
                this._onVoiceSettingsChange(this.id, { guildId: savedGuildId, channelId: savedChannelId });
            } catch (error) {
                this.logger.error('Could not persist saved voice channel', { error });
                throw new BotError('STORE_ERROR', 'Could not save the voice channel backup.', 500);
            }
        }

        this.voice.savedGuildId = savedGuildId;
        this.voice.savedChannelId = savedChannelId;

        this.logger.info('Saved voice channel backup', {
            guildId: savedGuildId || undefined,
            channelId: savedChannelId
        });
        return this.snapshot();
    }

    // --- Phase 3: voice control system -------------------------------------------

    _guildFromCache(guildId) {
        const cache = this.client && this.client.guilds && this.client.guilds.cache;
        if (!cache || typeof cache.get !== 'function' || guildId === null || guildId === undefined) return null;
        return cache.get(String(guildId)) || null;
    }

    _channelFromCache(guildId, channelId) {
        const guild = this._guildFromCache(guildId);
        const cache = this._channelsCache(guild);
        if (!cache || channelId === null || channelId === undefined) return null;
        return cache.get(String(channelId)) || null;
    }

    /**
     * Returns false only when it can be positively determined that this bot
     * lacks Discord's Connect permission on the channel. Missing member data
     * or test doubles default to true so the real join attempt can run.
     */
    _canConnectToVoiceChannel(channel, guild = null) {
        if (!channel || typeof channel.permissionsFor !== 'function') return true;
        const resolvedGuild = guild
            || channel.guild
            || (channel.guildId ? this._guildFromCache(channel.guildId) : null)
            || null;
        const me = resolvedGuild && resolvedGuild.members ? resolvedGuild.members.me : null;
        if (!me) return true;
        try {
            const permissions = channel.permissionsFor(me);
            if (!permissions || typeof permissions.has !== 'function') return true;
            return permissions.has(DISCORD_CONNECT_PERMISSION);
        } catch (error) {
            return true;
        }
    }

    /**
     * Logs a single warning for each active voice channel this bot cannot join
     * because the bot's role/member is missing the Connect permission there.
     */
    _logPermissionBlockedChannels(guildId, scan, guild = null) {
        if (!scan || !Array.isArray(scan.channels)) return false;
        const blocked = [];
        for (const candidate of scan.channels) {
            if (candidate.count === null || candidate.count === undefined || candidate.count <= 0) continue;
            if (!candidate.channel) continue;
            if (this._canConnectToVoiceChannel(candidate.channel, guild)) continue;
            blocked.push({
                channelId: candidate.channelId,
                channelName: candidate.channel.name ? String(candidate.channel.name) : undefined
            });
        }
        if (!blocked.length) return false;
        this.logger.warn('Auto-join skipped: missing Connect permission for active voice channel', {
            guildId,
            channels: blocked
        });
        return true;
    }

    /** Returns member-like objects for a channel, or null when only an aggregate size is known. */
    _channelMemberList(channel) {
        const members = channel && channel.members;
        if (!members) return null;
        if (Array.isArray(members)) return members;
        if (typeof members.values === 'function') return [...members.values()];
        if (typeof members[Symbol.iterator] === 'function') return [...members];
        return null;
    }

    _isOwnBotMember(member) {
        if (!member) return false;
        const ownId = this.client && this.client.user ? this.client.user.id : null;
        const memberId = member.id !== undefined ? member.id : (member.user ? member.user.id : undefined);
        return Boolean(ownId && memberId !== undefined && String(memberId) === String(ownId));
    }

    /**
     * Counts non-bot users in a voice channel. Returns null when membership
     * cannot be enumerated (never guesses, so auto-leave cannot misfire).
     */
    _countNonBotMembers(channel) {
        const list = this._channelMemberList(channel);
        if (!list) return null;
        let count = 0;
        for (const member of list) {
            if (!member) continue;
            if (isBotMemberObject(member)) continue;
            if (this._isOwnBotMember(member)) continue;
            count += 1;
        }
        return count;
    }

    _isBotVoiceState(state) {
        if (!state) return false;
        if (isBotMemberObject(state.member)) return true;
        const id = state.id !== undefined ? state.id : null;
        const ownId = this.client && this.client.user ? this.client.user.id : null;
        if (ownId && id !== null && String(id) === String(ownId)) return true;
        const users = this.client && this.client.users && this.client.users.cache;
        if (id !== null && users && typeof users.get === 'function') {
            const user = users.get(String(id));
            if (user && user.bot === true) return true;
        }
        return false;
    }

    _isOwnVoiceState(state) {
        if (!state) return false;
        const ownId = this.client && this.client.user ? this.client.user.id : null;
        return Boolean(ownId && state.id !== undefined && String(state.id) === String(ownId));
    }

    _autoJoinGuildId() {
        return this.voiceControls.autoJoin.guildId
            || (this.serverInfo && this.serverInfo.id)
            || this.voice.savedGuildId
            || null;
    }

    _isVoiceConnectedToGuild(guildId) {
        const key = String(guildId);
        if (!this.voice.guildId || String(this.voice.guildId) !== key) return false;
        if (!this.voice.channelId || this.voice.status === 'idle') return false;
        try {
            // Only a genuinely ready connection counts as occupying a VC.
            // `connecting`/`disconnected` sockets are transient or stale and
            // must never keep a bot sticky or block another bot forever.
            return this.voiceController.status(key) === 'connected';
        } catch (error) {
            return this.voice.status === 'connected';
        }
    }

    /** Enumerates every voice channel in the guild with its non-bot member count. */
    _scanGuildVoiceChannels(guildId) {
        const key = String(guildId);
        const guild = this._guildFromCache(key);
        const cache = this._channelsCache(guild);
        if (!cache || typeof cache.values !== 'function') return null;

        const channels = [];
        let hasUnknown = false;
        for (const channel of cache.values()) {
            if (!channel || !isVoiceChannelType(channel.type)) continue;
            const count = this._countNonBotMembers(channel);
            if (count === null) hasUnknown = true;
            channels.push({ channel, channelId: String(channel.id), count });
        }
        return { channels, hasUnknown };
    }

    /**
     * Returns true when this bot may occupy the channel on its own. During
     * auto-join/auto-switch a channel already occupied (or being joined) by
     * another managed bot is skipped. A bot already in the channel keeps it
     * only when it has priority (lowest bot id among managed occupants), so a
     * shared/forced channel drains down to one bot instead of everyone leaving.
     */
    _isChannelAvailableForAutoJoin(guildId, channelId, { currentChannelId = null } = {}) {
        const guild = this._guildFromCache(guildId);
        const channel = this._channelFromCache(guildId, channelId);
        if (channel && !this._canConnectToVoiceChannel(channel, guild)) return false;
        if (typeof this._getVoiceChannelOccupants !== 'function') return true;
        let occupants = [];
        try {
            occupants = this._getVoiceChannelOccupants(String(guildId), String(channelId)) || [];
        } catch (error) {
            return true;
        }
        const others = occupants.map(String).filter(id => id !== this.id);
        const isCurrent = currentChannelId !== null && currentChannelId !== undefined
            && String(channelId) === String(currentChannelId);
        if (isCurrent) return !others.some(id => id < this.id);
        return others.length === 0;
    }

    /**
     * Picks the voice channel with the most non-bot members. Ties prefer the
     * channel that just received a user, then the bot's current channel.
     * `channelAvailable` lets the engine exclude VCs held by other managed bots.
     */
    _pickBestVoiceChannel(scan, { preferredChannelId = null, currentChannelId = null, channelAvailable = null } = {}) {
        const preferred = preferredChannelId !== null && preferredChannelId !== undefined
            ? String(preferredChannelId)
            : null;
        const current = currentChannelId !== null && currentChannelId !== undefined
            ? String(currentChannelId)
            : null;
        let best = null;
        for (const candidate of scan.channels) {
            if (candidate.count === null || candidate.count <= 0) continue;
            if (typeof channelAvailable === 'function' && !channelAvailable(candidate)) continue;
            if (!best) {
                best = candidate;
                continue;
            }
            if (candidate.count > best.count) {
                best = candidate;
                continue;
            }
            if (candidate.count !== best.count) continue;

            const bestIsPreferred = preferred !== null && best.channelId === preferred;
            const candidateIsPreferred = preferred !== null && candidate.channelId === preferred;
            if (candidateIsPreferred && !bestIsPreferred) {
                best = candidate;
                continue;
            }
            if (candidateIsPreferred || bestIsPreferred) continue;

            const bestIsCurrent = current !== null && best.channelId === current;
            const candidateIsCurrent = current !== null && candidate.channelId === current;
            if (candidateIsCurrent && !bestIsCurrent) best = candidate;
        }
        return best;
    }

    /**
     * Sticky Occupied VC rule: while this bot's current VC still contains at
     * least one non-bot member it must stay put instead of chasing another VC.
     * Unknown member counts are treated as occupied (conservative).
     */
    _currentChannelRetainsAudience(scan, currentChannelId) {
        const candidate = scan.channels.find(item => item.channelId === String(currentChannelId));
        if (!candidate) return true;
        return candidate.count === null || candidate.count === undefined || candidate.count > 0;
    }

    /** True when a connected bot occupies its current VC and must remain sticky. */
    _shouldStaySticky(guildId, scan, currentChannelId) {
        if (!currentChannelId) return false;
        if (!this._currentChannelRetainsAudience(scan, currentChannelId)) return false;
        return this._isChannelAvailableForAutoJoin(guildId, currentChannelId, { currentChannelId });
    }

    /**
     * Reconciles Auto-Join / Auto-Leave against ALL voice channels in the
     * watched guild. A bot already occupying a VC with any non-bot member
     * stays there (Sticky Occupied VC). Idle/disconnected bots claim the most
     * populated free active VC; a bot whose current VC emptied switches or
     * leaves only when no active VC remains.
     */
    _reconcileAutoJoin(guildId, { incomingChannelId = null } = {}) {
        if (this.state !== STATES.RUNNING || !this.voiceControls.autoJoin.enabled) return;
        if (this._autoJoinInFlight) return;
        const key = String(guildId);
        const targetGuildId = this._autoJoinGuildId();
        if (targetGuildId && String(targetGuildId) !== key) return;

        const incoming = incomingChannelId !== null && incomingChannelId !== undefined
            ? String(incomingChannelId)
            : null;
        const scan = this._scanGuildVoiceChannels(key);

        if (!scan) {
            // Guild/channel cache unavailable: fall back to the channel from
            // voiceStateUpdate, but never abandon a connected VC blindly.
            if (!incoming) return;
            const connectedHere = this._isVoiceConnectedToGuild(key);
            if (connectedHere) return;
            if (!this._isChannelAvailableForAutoJoin(key, incoming, { currentChannelId: null })) return;
            this._autoJoinChannel(key, incoming, { reason: 'join' }).catch(error => {
                this.logger.warn('Auto-join failed', {
                    guildId: key,
                    channelId: incoming,
                    error: errorMessageOf(error)
                });
            });
            return;
        }

        if (incoming) {
            let candidate = scan.channels.find(item => item.channelId === incoming);
            if (!candidate) {
                candidate = { channel: null, channelId: incoming, count: 1 };
                scan.channels.push(candidate);
            } else if (candidate.count === null || candidate.count < 1) {
                // A non-bot just joined this channel; count it even if the cache lagged.
                candidate.count = 1;
            }
        }

        const connectedHere = this._isVoiceConnectedToGuild(key);
        const currentChannelId = connectedHere && this.voice.channelId ? String(this.voice.channelId) : null;

        // Sticky Occupied VC: keep the current VC while any non-bot user is still there.
        if (connectedHere && this._shouldStaySticky(key, scan, currentChannelId)) {
            if (incoming && incoming !== currentChannelId) {
                const current = scan.channels.find(item => item.channelId === currentChannelId);
                const audienceCount = current && current.count !== null && current.count !== undefined
                    ? current.count
                    : null;
                this.logger.info('Auto-join skipped: bot is sticky in occupied voice channel', {
                    reason: 'sticky-occupied-vc',
                    guildId: key,
                    channelId: currentChannelId,
                    channelName: this.voice.channelName || undefined,
                    audienceCount: audienceCount === null ? undefined : audienceCount,
                    incomingChannelId: incoming
                });
            }
            return;
        }

        const target = this._pickBestVoiceChannel(scan, {
            preferredChannelId: incoming,
            currentChannelId,
            channelAvailable: candidate => this._isChannelAvailableForAutoJoin(key, candidate.channelId, { currentChannelId })
        });

        if (!target) {
            this._logPermissionBlockedChannels(key, scan, this._guildFromCache(key));
            this._autoLeaveIfEmpty(key);
            return;
        }
        if (connectedHere && currentChannelId === target.channelId) return;

        this._autoJoinChannel(key, target.channelId, {
            reason: connectedHere ? 'switch' : 'join',
            incomingChannelId: incoming
        }).catch(error => {
            this.logger.warn('Auto-join failed', {
                guildId: key,
                channelId: target.channelId,
                error: errorMessageOf(error)
            });
        });
    }

    /** Handles Discord voiceStateUpdate for the Auto-Join / Auto-Leave watchdog and auto-mute sync. */
    _handleVoiceStateUpdate(oldState, newState) {
        if (this.state !== STATES.RUNNING || !this.client) return;

        try {
            const autoJoin = this.voiceControls.autoJoin;
            const autoMute = this.voiceControls.autoMute;
            if (!autoJoin.enabled && !autoMute.enabled) return;

            const guildIdRaw = (newState && newState.guild && newState.guild.id)
                || (oldState && oldState.guild && oldState.guild.id);
            if (!guildIdRaw) return;
            const guildId = String(guildIdRaw);

            // Ignore the bot's own state changes (prevents join/leave feedback loops).
            if (this._isOwnVoiceState(newState) || this._isOwnVoiceState(oldState)) return;

            const isBot = this._isBotVoiceState(newState) || this._isBotVoiceState(oldState);

            if (autoJoin.enabled && !isBot) {
                const targetGuildId = this._autoJoinGuildId();
                if (!targetGuildId || guildId === String(targetGuildId)) {
                    const newChannelId = newState && newState.channelId ? String(newState.channelId) : null;
                    const previousChannelId = oldState && oldState.channelId ? String(oldState.channelId) : null;
                    if (newChannelId && newChannelId !== previousChannelId) {
                        const channel = this._channelFromCache(guildId, newChannelId);
                        const userId = newState && newState.id !== undefined ? String(newState.id) : undefined;
                        const detail = {
                            guildId,
                            channelId: newChannelId,
                            channelName: channel && channel.name ? String(channel.name) : undefined,
                            previousChannelId: previousChannelId || undefined,
                            userId
                        };
                        if (this._onUserVoiceJoined) {
                            try {
                                this._onUserVoiceJoined(this.id, detail);
                            } catch (error) {
                                this.logger.debug('User voice join listener failed', { error: errorMessageOf(error) });
                            }
                        } else {
                            this.logger.info('Non-bot user joined voice channel', detail);
                        }
                    }
                    this._reconcileAutoJoin(guildId, { incomingChannelId: newChannelId });
                }
            }

            if (autoMute.enabled && this.voice.guildId === guildId) {
                this._syncLoudListeners();
            }
        } catch (error) {
            this.logger.warn('Voice state handler failed', { error: errorMessageOf(error) });
        }
    }

    async _autoJoinChannel(guildId, channelId, { reason = 'join', incomingChannelId = null } = {}) {
        if (this.state !== STATES.RUNNING || !this.voiceControls.autoJoin.enabled) return;
        if (this._autoJoinInFlight) return;
        const key = String(guildId);
        const targetChannelId = String(channelId);
        if (this._isVoiceConnectedToGuild(key) && String(this.voice.channelId) === targetChannelId) return;

        const targetChannel = this._channelFromCache(key, targetChannelId);
        const targetGuild = this._guildFromCache(key);
        if (targetChannel && !this._canConnectToVoiceChannel(targetChannel, targetGuild)) {
            this.logger.warn('Auto-join skipped: missing Connect permission for voice channel', {
                reason: 'missing-connect-permission',
                guildId: key,
                channelId: targetChannelId,
                channelName: targetChannel.name ? String(targetChannel.name) : undefined
            });
            return;
        }
        this.logger.info(
            reason === 'switch'
                ? 'Auto-join dispatching bot to switch voice channel'
                : 'Auto-join dispatching idle bot to free voice channel',
            {
                reason,
                guildId: key,
                channelId: targetChannelId,
                channelName: targetChannel && targetChannel.name ? String(targetChannel.name) : undefined,
                incomingChannelId: incomingChannelId || undefined
            }
        );

        const generation = ++this._autoJoinGeneration;
        const claim = { guildId: key, channelId: targetChannelId, generation };
        this._autoJoinInFlight = claim;
        let joined = false;
        try {
            await this.joinVoice({ guildId: key, channelId: targetChannelId });
            joined = true;
            if (generation === this._autoJoinGeneration) {
                this.logger.info(
                    reason === 'switch' ? 'Auto-switched voice channel' : 'Auto-joined voice channel',
                    { guildId: key, channelId: targetChannelId }
                );
            }
        } catch (error) {
            this.logger.warn('Auto-join failed', { guildId: key, channelId: targetChannelId, error: errorMessageOf(error) });
            return;
        } finally {
            if (this._autoJoinInFlight === claim) this._autoJoinInFlight = null;
        }

        // If the audience moved or left while the join was in flight, follow it or leave.
        if (joined && generation === this._autoJoinGeneration) {
            this._reconcileAutoJoin(key);
        }
    }

    _autoLeaveIfEmpty(guildId) {
        const key = String(guildId);
        if (!this._isVoiceConnectedToGuild(key)) return false;

        const scan = this._scanGuildVoiceChannels(key);
        if (!scan) return false;
        if (scan.hasUnknown) return false;

        // Reached only when no unoccupied active voice channel is available to
        // this bot (or every channel is empty). Unknown member lists never
        // trigger a disconnect (conservative).
        this.logger.info('Auto-leaving voice channel: no available active voice channel', {
            guildId: key,
            channelId: this.voice.channelId,
            channelName: this.voice.channelName || undefined
        });
        this.leaveVoice({ silent: true });
        return true;
    }

    /** Joins (or switches to) the most populated non-empty channel of the Auto-Join guild. */
    async _evaluateAutoJoinNow() {
        if (this.state !== STATES.RUNNING || !this.voiceControls.autoJoin.enabled) return;
        if (this._autoJoinInFlight) return;

        const guildId = this._autoJoinGuildId();
        if (!guildId) return;
        const key = String(guildId);
        const scan = this._scanGuildVoiceChannels(key);
        if (!scan) return;

        const connectedHere = this._isVoiceConnectedToGuild(key);
        const currentChannelId = connectedHere && this.voice.channelId ? String(this.voice.channelId) : null;

        // Sticky Occupied VC: a bot already in a VC with any non-bot member stays.
        if (connectedHere && this._shouldStaySticky(key, scan, currentChannelId)) return;

        const target = this._pickBestVoiceChannel(scan, {
            currentChannelId,
            channelAvailable: candidate => this._isChannelAvailableForAutoJoin(key, candidate.channelId, { currentChannelId })
        });
        if (!target) {
            if (!connectedHere) this._logPermissionBlockedChannels(key, scan, this._guildFromCache(key));
            this._autoLeaveIfEmpty(key);
            return;
        }
        if (connectedHere && currentChannelId === target.channelId) return;

        await this._autoJoinChannel(key, target.channelId, { reason: connectedHere ? 'switch' : 'join' });
    }

    // --- loud-mic / bass / echo detection ---------------------------------------

    _bindSpeaking(guildId) {
        this._unbindSpeaking();
        const connection = this.voiceController.getConnection(guildId);
        const receiver = connection && connection.receiver;
        const speaking = receiver && receiver.speaking;
        if (!speaking || typeof speaking.on !== 'function') return;

        const handler = (userId) => {
            if (this.state !== STATES.RUNNING) return;
            try {
                this._onSpeakingStart(guildId, userId);
            } catch (error) {
                this.logger.debug('Speaking handler error', { guildId, userId: String(userId), error: errorMessageOf(error) });
            }
        };
        speaking.on('start', handler);
        this._speakingBinding = { guildId, speaking, handler };
    }

    _unbindSpeaking() {
        const binding = this._speakingBinding;
        this._speakingBinding = null;
        if (!binding) return;
        try {
            if (typeof binding.speaking.off === 'function') binding.speaking.off('start', binding.handler);
            else if (typeof binding.speaking.removeListener === 'function') binding.speaking.removeListener('start', binding.handler);
        } catch (error) { /* best-effort */ }
    }

    _findMemberSync(channel, guildId, userId) {
        const id = String(userId);
        const list = channel ? this._channelMemberList(channel) : null;
        if (list) {
            for (const member of list) {
                if (!member) continue;
                const memberId = member.id !== undefined ? member.id : (member.user ? member.user.id : undefined);
                if (memberId !== undefined && String(memberId) === id) return member;
            }
        }
        const guild = this._guildFromCache(guildId);
        const cache = guild && guild.members && guild.members.cache;
        if (cache && typeof cache.get === 'function') {
            const member = cache.get(id);
            if (member) return member;
        }
        return null;
    }

    async _resolveMember(guildId, userId) {
        const id = String(userId);
        const channel = this.voice.guildId === guildId && this.voice.channelId
            ? this._channelFromCache(guildId, this.voice.channelId)
            : null;
        const cached = this._findMemberSync(channel, guildId, id);
        if (cached) return cached;

        const guild = this._guildFromCache(guildId) || await this._tryResolveGuild(guildId);
        if (!guild) return null;
        const members = guild.members;
        if (members && members.cache && typeof members.cache.get === 'function') {
            const member = members.cache.get(id);
            if (member) return member;
        }
        if (members && typeof members.fetch === 'function') {
            try {
                return await members.fetch(id);
            } catch (error) {
                return null;
            }
        }
        return null;
    }

    _onSpeakingStart(guildId, userId) {
        if (!this.voiceControls.autoMute.enabled) return;
        if (this.voice.guildId !== guildId) return;
        const id = String(userId);
        const ownId = this.client && this.client.user ? this.client.user.id : null;
        if (ownId && id === String(ownId)) return;
        if (this._loudListeners.has(id)) return;

        const channel = this.voice.channelId ? this._channelFromCache(guildId, this.voice.channelId) : null;
        const member = this._findMemberSync(channel, guildId, id);
        if (member && isBotMemberObject(member)) return;

        this._attachLoudListener(guildId, id);
    }

    /** Keeps receiver subscriptions aligned with the non-bot members of the bot's channel. */
    _syncLoudListeners() {
        if (
            this.state !== STATES.RUNNING
            || !this.voiceControls.autoMute.enabled
            || !this.voice.guildId
            || !this.voice.channelId
        ) {
            this._clearLoudListeners();
            return;
        }

        const guildId = this.voice.guildId;
        const channel = this._channelFromCache(guildId, this.voice.channelId);
        if (!channel) return;

        const list = this._channelMemberList(channel);
        const desired = new Set();
        if (list) {
            const ownId = this.client && this.client.user ? this.client.user.id : null;
            for (const member of list) {
                if (!member || isBotMemberObject(member)) continue;
                const id = member.id !== undefined ? member.id : (member.user ? member.user.id : undefined);
                if (id === undefined) continue;
                if (ownId && String(id) === String(ownId)) continue;
                desired.add(String(id));
            }
        }

        for (const userId of [...this._loudListeners.keys()]) {
            if (!desired.has(userId)) this._removeLoudListener(userId, 'left-channel');
        }
        for (const userId of desired) {
            if (!this._loudListeners.has(userId)) {
                const member = this._findMemberSync(channel, guildId, userId);
                if (member && isBotMemberObject(member)) continue;
                this._attachLoudListener(guildId, userId);
            }
        }
    }

    _attachLoudListener(guildId, userId) {
        const id = String(userId);
        const existing = this._loudListeners.get(id);
        if (existing) return existing;

        let stream;
        try {
            stream = this.voiceController.subscribeToUser(guildId, id, { silenceMs: VOICE_RECEIVE_SILENCE_MS });
        } catch (error) {
            this.logger.debug('Could not subscribe to speaker audio', { userId: id, guildId, error: errorMessageOf(error) });
            return null;
        }
        if (!stream || typeof stream.on !== 'function' || typeof stream.pipe !== 'function') return null;

        let decoder;
        try {
            decoder = this._audioDecoderFactory();
        } catch (error) {
            this.logger.warn('Could not create Opus decoder for speaker', { userId: id, guildId, error: errorMessageOf(error) });
            try { if (typeof stream.destroy === 'function') stream.destroy(); } catch (destroyError) { /* ignore */ }
            return null;
        }
        if (!decoder || typeof decoder.on !== 'function') return null;

        const entry = {
            userId: id,
            guildId,
            stream,
            decoder,
            analyzer: new LoudnessAnalyzer({ sensitivity: this.voiceControls.autoMute.sensitivity }),
            cleaned: false
        };
        entry.cleanup = (reason) => {
            if (entry.cleaned) return;
            entry.cleaned = true;
            if (this._loudListeners.get(id) === entry) this._loudListeners.delete(id);
            try { if (typeof decoder.destroy === 'function') decoder.destroy(); } catch (error) { /* ignore */ }
            try { if (typeof stream.destroy === 'function' && !stream.destroyed) stream.destroy(); } catch (error) { /* ignore */ }
            if (reason !== 'stream-ended' && reason !== 'cleared') {
                this.logger.debug('Stopped listening to speaker', { userId: id, guildId, reason });
            }
        };

        this._loudListeners.set(id, entry);

        stream.on('error', (error) => {
            this.logger.debug('Voice receive stream error', { userId: id, guildId, error: errorMessageOf(error) });
            entry.cleanup('stream-error');
        });
        decoder.on('error', (error) => {
            this.logger.debug('Voice Opus decoder error', { userId: id, guildId, error: errorMessageOf(error) });
            entry.cleanup('decoder-error');
        });
        decoder.on('data', (chunk) => {
            try {
                this._handleSpeakerAudio(entry, chunk);
            } catch (error) {
                this.logger.debug('Loudness analysis failed', { userId: id, guildId, error: errorMessageOf(error) });
            }
        });
        const onEnded = () => entry.cleanup('stream-ended');
        stream.once('end', onEnded);
        stream.once('close', onEnded);
        decoder.once('end', onEnded);
        decoder.once('close', onEnded);

        try {
            stream.pipe(decoder);
        } catch (error) {
            this.logger.debug('Could not pipe speaker audio into decoder', { userId: id, guildId, error: errorMessageOf(error) });
            entry.cleanup('pipe-error');
            return null;
        }

        this.logger.debug('Listening to speaker for loud-mic detection', { userId: id, guildId });
        return entry;
    }

    _removeLoudListener(userId, reason) {
        const entry = this._loudListeners.get(String(userId));
        if (!entry) return false;
        entry.cleanup(reason);
        return true;
    }

    _clearLoudListeners() {
        for (const entry of [...this._loudListeners.values()]) {
            try { entry.cleanup('cleared'); } catch (error) { /* best-effort */ }
        }
        this._loudListeners.clear();
    }

    _handleSpeakerAudio(entry, chunk) {
        if (!this.voiceControls.autoMute.enabled) return;
        if (!entry || entry.cleaned || this._loudListeners.get(entry.userId) !== entry) return;
        if (!chunk || typeof chunk.length !== 'number' || chunk.length < 2) return;

        let buffer;
        if (Buffer.isBuffer(chunk)) buffer = chunk;
        else if (chunk instanceof Uint8Array) buffer = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        else return;
        if (buffer.length < 2) return;

        const result = entry.analyzer.ingest(buffer, this._now());
        if (result.shouldMute) {
            this._muteLoudMember(entry.guildId, entry.userId, result).catch(error => {
                this.logger.warn('Auto-mute failed', { userId: entry.userId, guildId: entry.guildId, error: errorMessageOf(error) });
            });
        }
    }

    async _muteLoudMember(guildId, userId, result) {
        let member = null;
        try {
            member = await this._resolveMember(guildId, userId);
        } catch (error) {
            member = null;
        }
        if (!member || !member.voice || typeof member.voice.setMute !== 'function') {
            this.logger.warn('Auto-mute skipped: member voice state is unavailable', { userId, guildId });
            return;
        }
        if (member.voice.serverMute === true) return;

        try {
            // Server mute only. The bot never calls setMute(false) automatically.
            await member.voice.setMute(true, AUTO_MUTE_REASON);
        } catch (error) {
            this.logger.warn('Auto-mute failed', { userId, guildId, error: errorMessageOf(error) });
            return;
        }

        this.logger.warn('Auto-muted member: loud mic / bass / echo detected', {
            userId,
            guildId,
            sensitivity: result.sensitivity,
            rms: Math.round(result.rms * 1000) / 1000,
            clipRatio: Math.round(result.clipRatio * 1000) / 1000,
            sustainedMs: Math.round(result.sustainedMs)
        });
    }

    // --- Phase 3 settings -------------------------------------------------------

    getVoiceControls() {
        return normalizeVoiceControls(this.voiceControls);
    }

    /**
     * Validates, persists and applies Phase 3 voice controls for this bot.
     * Accepted patch keys: autoJoin, autoJoinGuildId, autoMute, sensitivity.
     */
    updateVoiceControls(patch) {
        const clean = validateVoiceControlsPatch(patch);
        const next = normalizeVoiceControls(this.voiceControls);

        if (Object.prototype.hasOwnProperty.call(clean, 'autoJoin')) next.autoJoin.enabled = clean.autoJoin;
        if (Object.prototype.hasOwnProperty.call(clean, 'autoJoinGuildId')) next.autoJoin.guildId = clean.autoJoinGuildId;
        if (Object.prototype.hasOwnProperty.call(clean, 'autoMute')) next.autoMute.enabled = clean.autoMute;
        if (Object.prototype.hasOwnProperty.call(clean, 'sensitivity')) next.autoMute.sensitivity = clean.sensitivity;

        if (next.autoJoin.enabled && !next.autoJoin.guildId) {
            const fallback = (this.serverInfo && this.serverInfo.id) || this.voice.savedGuildId || null;
            if (fallback) next.autoJoin.guildId = String(fallback);
            else {
                throw new VoiceControlError(
                    'autoJoinGuildId is required when enabling Auto-Join. Load the server or provide its Server (Guild) ID.',
                    'VALIDATION_ERROR'
                );
            }
        }

        const previous = this.voiceControls;
        const normalized = normalizeVoiceControls(next);

        if (this._onVoiceControlsChange) {
            try {
                this._onVoiceControlsChange(this.id, normalizeVoiceControls(normalized));
            } catch (error) {
                this.logger.error('Could not persist voice controls', { error });
                throw new BotError('STORE_ERROR', 'Could not save voice control settings.', 500);
            }
        }

        this.voiceControls = normalized;

        // Apply live.
        for (const entry of this._loudListeners.values()) {
            entry.analyzer.setSensitivity(normalized.autoMute.sensitivity);
        }
        if (!normalized.autoMute.enabled) this._clearLoudListeners();
        else if (this.state === STATES.RUNNING && this.voice.guildId) this._syncLoudListeners();

        if (normalized.autoJoin.enabled && !previous.autoJoin.enabled && this.state === STATES.RUNNING) {
            this._evaluateAutoJoinNow().catch(error => {
                this.logger.debug('Auto-join evaluation failed', { error: errorMessageOf(error) });
            });
        }

        this.logger.info('Voice controls updated', {
            autoJoin: normalized.autoJoin.enabled,
            autoJoinGuildId: normalized.autoJoin.guildId || undefined,
            autoMute: normalized.autoMute.enabled,
            sensitivity: normalized.autoMute.sensitivity
        });
        return this.snapshot();
    }

    // --- Manual TTS -------------------------------------------------------------

    _requireVoiceConnection() {
        this._readyClient();
        const guildId = this.voice.guildId;
        const connected = Boolean(guildId)
            && Boolean(this.voice.channelId)
            && this.voice.status !== 'idle'
            && this.voiceController.status(guildId) !== 'idle'
            && Boolean(this.voiceController.getConnection(guildId));
        if (!connected) {
            throw new BotError(
                'VOICE_NOT_CONNECTED',
                `Bot "${this.id}" is not connected to a voice channel. Join a voice channel first.`,
                409
            );
        }
        return guildId;
    }

    /** Synthesizes text with Edge TTS and plays it into the bot's active voice channel. */
    async speakTts(payload = {}) {
        this._readyClient();
        const request = validateTtsRequest(payload);
        const guildId = this._requireVoiceConnection();

        let tts;
        try {
            tts = await this._ttsService.synthesize(request);
        } catch (error) {
            if (error && error.name === 'VoiceControlError') throw error;
            const wrapped = new VoiceControlError(`Text-to-speech failed: ${errorMessageOf(error)}`, 'TTS_ERROR');
            wrapped.statusCode = 502;
            throw wrapped;
        }
        if (!tts || !tts.audioStream) {
            const wrapped = new VoiceControlError('Text-to-speech failed: no audio stream was returned.', 'TTS_ERROR');
            wrapped.statusCode = 502;
            throw wrapped;
        }

        // TTS takes over playback from a live relay (if running).
        this._stopRelay('replaced-by-tts');

        const closeTts = () => {
            try { if (tts && typeof tts.close === 'function') tts.close(); } catch (error) { /* best-effort */ }
        };
        const voice = tts.voice || request.voice;
        let playback;
        try {
            playback = this.voiceController.playStream(guildId, tts.audioStream, {
                inputType: 'arbitrary',
                onEnd: ({ reason }) => {
                    closeTts();
                    this._ttsPlaying = false;
                    this.logger.info('TTS playback finished', { guildId, voice, reason });
                },
                onError: (error) => {
                    closeTts();
                    this._ttsPlaying = false;
                    this.logger.warn('TTS playback failed', { guildId, voice, error: errorMessageOf(error) });
                }
            });
        } catch (error) {
            closeTts();
            const message = errorMessageOf(error);
            throw new BotError('VOICE_ERROR', `Could not play TTS audio: ${message}`, 502);
        }

        this._ttsPlaying = this.voiceController.isPlaying(guildId);
        this.logger.info('TTS playback started', {
            guildId,
            voice,
            chars: request.text.length,
            playback: Boolean(playback)
        });
        return { voice, text: request.text, bot: this.snapshot() };
    }

    // --- Soundboard clip playback ------------------------------------------------

    /** True only while voice.status is the strict `connected` state. */
    isVoiceConnected() {
        try {
            const voice = this._voiceSnapshot();
            return Boolean(voice.guildId && voice.channelId && voice.status === 'connected');
        } catch (error) {
            return false;
        }
    }

    _soundboardSnapshot() {
        const active = this._soundboard;
        if (!active || active.finished) {
            return { playing: false, clipId: null, clipLabel: null, volume: 100 };
        }
        return {
            playing: true,
            clipId: active.clipId,
            clipLabel: active.clipLabel,
            volume: active.volume
        };
    }

    _finishSoundboard(playback, { reason = 'finished', error = null } = {}) {
        if (!playback || playback.finished) return;
        playback.finished = true;
        if (this._soundboard === playback) this._soundboard = null;

        try {
            if (playback.stream && !playback.stream.destroyed) playback.stream.destroy();
        } catch (destroyError) { /* best-effort */ }

        if (error) {
            this.logger.warn('Soundboard playback failed', {
                guildId: playback.guildId,
                clipId: playback.clipId,
                label: playback.clipLabel,
                reason,
                error: errorMessageOf(error)
            });
        } else {
            this.logger.info('Soundboard playback ended', {
                guildId: playback.guildId,
                clipId: playback.clipId,
                label: playback.clipLabel,
                reason
            });
        }
    }

    /**
     * Plays a stored soundboard clip into this bot's current voice channel
     * through its own VoiceController / AudioPlayer. Any previous playback of
     * this bot (soundboard clip, TTS or relay) is replaced; other bots have
     * separate controllers, players and streams and are never affected.
     */
    playSoundboardClip({ clip, filePath, volume = 100, inputStream = null } = {}) {
        this._readyClient();
        if (!clip || typeof clip !== 'object' || !clip.id) {
            throw new BotError('VALIDATION_ERROR', 'Clip metadata is required.', 400);
        }
        if (!inputStream && (!filePath || typeof filePath !== 'string')) {
            throw new BotError('VALIDATION_ERROR', 'Clip file path is required.', 400);
        }

        const voice = this._voiceSnapshot();
        if (!(voice.guildId && voice.channelId && voice.status === 'connected')) {
            throw new BotError(
                'VOICE_NOT_CONNECTED',
                `Bot "${this.id}" is not connected to a voice channel. Join a voice channel first.`,
                409
            );
        }
        const guildId = String(voice.guildId);

        const requestedVolume = Number(volume);
        const masterVolume = Number.isFinite(requestedVolume)
            ? Math.min(100, Math.max(0, Math.round(requestedVolume)))
            : 100;
        const normalizedVolume = Math.min(1, Math.max(0, masterVolume / 100));

        // A live relay cannot share the voice connection with clip playback.
        this._stopRelay('replaced-by-soundboard');

        let stream = inputStream;
        if (!stream) {
            stream = fs.createReadStream(filePath);
            stream.on('error', (error) => {
                this.logger.warn('Soundboard audio stream error', {
                    guildId,
                    clipId: clip.id,
                    error: errorMessageOf(error)
                });
            });
        }

        const playback = {
            id: ++this._soundboardGeneration,
            guildId,
            clipId: clip.id,
            clipLabel: clip.label || clip.id,
            volume: masterVolume,
            startedAtMs: this._now(),
            stream,
            finished: false
        };
        // Install the new state before playStream so the old playback's onEnd
        // callback (fired while replacing) cannot clear the new clip state.
        this._soundboard = playback;

        let handle;
        try {
            handle = this.voiceController.playStream(guildId, stream, {
                inputType: 'arbitrary',
                inlineVolume: true,
                volume: normalizedVolume,
                metadata: { type: 'soundboard', clipId: clip.id, label: playback.clipLabel, botId: this.id },
                onEnd: ({ reason } = {}) => this._finishSoundboard(playback, { reason }),
                onError: (error) => this._finishSoundboard(playback, { reason: 'error', error })
            });
        } catch (error) {
            this._finishSoundboard(playback, { reason: 'failed', error });
            const message = errorMessageOf(error);
            throw new BotError('VOICE_ERROR', `Could not play soundboard clip: ${message}`, 502);
        }

        this.logger.info('Soundboard playback started', {
            guildId,
            clipId: clip.id,
            label: playback.clipLabel,
            volume: masterVolume
        });

        return {
            botId: this.id,
            clipId: clip.id,
            clipLabel: playback.clipLabel,
            volume: masterVolume,
            startedAt: iso(playback.startedAtMs),
            playback: Boolean(handle)
        };
    }

    /**
     * Stops playback on this bot without disconnecting it from voice. When
     * `clipId` is given only a matching soundboard clip is stopped; otherwise
     * any active playback (soundboard, TTS or relay) is stopped.
     */
    stopSoundboardPlayback({ reason = 'stopped', clipId = null } = {}) {
        const active = this._soundboard;
        if (clipId !== null && clipId !== undefined) {
            if (!active || active.clipId !== String(clipId)) return false;
        }

        const guildId = active
            ? active.guildId
            : (this.voice.guildId ? String(this.voice.guildId) : null);

        if (!guildId) {
            if (active) this._finishSoundboard(active, { reason });
            return Boolean(active);
        }

        let stopped = false;
        try {
            stopped = this.voiceController.stopPlayback(guildId, { reason });
        } catch (error) {
            this.logger.warn('Could not stop soundboard playback', {
                guildId,
                error: errorMessageOf(error)
            });
        }
        // Clear state even when the controller had already dropped the entry.
        if (active) this._finishSoundboard(active, { reason });
        return stopped || Boolean(active);
    }

    // --- Live voice relay -------------------------------------------------------

    /**
     * Opens a live PCM relay into the bot's active voice channel. The caller
     * writes raw mono s16le 48 kHz PCM chunks and closes the returned handle.
     */
    startRelay({ onEnded = null } = {}) {
        const guildId = this._requireVoiceConnection();
        this._stopRelay('replaced');
        // Replace any TTS playback too.
        this.voiceController.stopPlayback(guildId, { reason: 'replaced-by-relay' });

        const input = new PassThrough({ highWaterMark: 64 * 1024 });
        input.on('error', (error) => {
            this.logger.debug('Relay input stream error', { guildId, error: errorMessageOf(error) });
        });

        const relay = {
            id: ++this._relayGeneration,
            guildId,
            input,
            startedAtMs: this._now(),
            frames: 0,
            bytes: 0,
            droppedChunks: 0,
            finished: false,
            onEnded: typeof onEnded === 'function' ? onEnded : null
        };

        const finishRelay = (reason, error = null) => {
            if (relay.finished) return;
            relay.finished = true;
            if (this._relay === relay) this._relay = null;
            try { if (!input.writableEnded) input.end(); } catch (endError) { /* ignore */ }
            try { if (!input.destroyed) input.destroy(); } catch (destroyError) { /* ignore */ }

            if (error) {
                this.logger.warn('Live voice relay ended with error', {
                    guildId,
                    reason,
                    error: errorMessageOf(error)
                });
            } else {
                this.logger.info('Live voice relay stopped', {
                    guildId,
                    reason,
                    frames: relay.frames,
                    bytes: relay.bytes,
                    droppedChunks: relay.droppedChunks
                });
            }
            if (relay.onEnded) {
                try { relay.onEnded({ reason, error }); } catch (callbackError) {
                    this.logger.debug('Relay end callback threw', { error: errorMessageOf(callbackError) });
                }
            }
        };
        relay.finish = finishRelay;
        this._relay = relay;

        try {
            this.voiceController.playStream(guildId, input, {
                inputType: 'raw',
                playerOptions: { behaviors: { ...RELAY_PLAYER_BEHAVIORS } },
                onEnd: ({ reason }) => finishRelay(reason),
                onError: (error) => finishRelay('error', error)
            });
        } catch (error) {
            relay.finished = true;
            if (this._relay === relay) this._relay = null;
            try { input.destroy(); } catch (destroyError) { /* ignore */ }
            const message = errorMessageOf(error);
            throw new BotError('VOICE_ERROR', `Could not start live relay: ${message}`, 502);
        }

        this.logger.info('Live voice relay started', { guildId, source: 'browser-mic' });
        return {
            write: (pcm) => this._writeRelay(relay, pcm),
            close: (reason = 'stopped') => this._stopRelay(reason, relay),
            status: () => this.relayStatus()
        };
    }

    _writeRelay(relay, pcm) {
        if (!relay || relay.finished || this._relay !== relay) return false;
        if (!pcm || typeof pcm.length !== 'number' || pcm.length < 2) return false;
        const buffer = Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm);
        const usable = buffer.length - (buffer.length % 2);
        if (usable <= 0) return false;

        const input = relay.input;
        if (input.writableEnded || input.destroyed) return false;
        if (input.writableLength > RELAY_MAX_BUFFERED_BYTES) {
            relay.droppedChunks += 1;
            return false;
        }

        const stereo = monoPcmToStereo(buffer.subarray(0, usable));
        relay.frames += 1;
        relay.bytes += usable;
        return input.write(stereo);
    }

    _stopRelay(reason = 'stopped', onlyRelay = null) {
        const relay = this._relay;
        if (!relay) {
            if (onlyRelay && !onlyRelay.finished) onlyRelay.finish(reason);
            return false;
        }
        if (onlyRelay && onlyRelay !== relay) return false;

        const stopped = this.voiceController.stopPlayback(relay.guildId, { reason });
        if (!stopped) relay.finish(reason);
        return true;
    }

    relayStatus() {
        const relay = this._relay;
        if (!relay) return { active: false, botId: this.id };
        return {
            active: true,
            botId: this.id,
            startedAt: iso(relay.startedAtMs),
            frames: relay.frames,
            bytes: relay.bytes,
            droppedChunks: relay.droppedChunks
        };
    }

    markStoppedFromFailure() {
        return this.state === STATES.FAILED;
    }
}

module.exports = {
    STATES,
    BotError,
    BotInstance,
    normalizeDiscordId,
    isNonRetryable,
    FATAL_GATEWAY_CODES,
    NON_RETRYABLE_CODES,
    monoPcmToStereo
};
