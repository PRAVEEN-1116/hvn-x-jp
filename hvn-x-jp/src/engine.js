'use strict';

const { BotInstance, BotError, STATES, normalizeDiscordId } = require('./botInstance');
const { TtsService } = require('./voiceTools');

/**
 * Multi-bot supervisor.
 *
 * Owns one independent BotInstance per configured bot. Every control action
 * targets a single bot and never blocks or affects the other bots. Bulk
 * startup staggers each launch (default ~2.5s) to avoid Discord rate limits.
 */

class BotNotFoundError extends Error {
    constructor(id) {
        super(`Bot "${id}" was not found.`);
        this.name = 'BotNotFoundError';
        this.code = 'BOT_NOT_FOUND';
        this.statusCode = 404;
    }
}

class DuplicateBotError extends Error {
    constructor(id) {
        super(`Bot "${id}" is already registered.`);
        this.name = 'DuplicateBotError';
        this.code = 'DUPLICATE_BOT';
    }
}

function normalizeStaggerMs(value) {
    const number = Number(value);
    if (!Number.isFinite(number) || number <= 0) return 0;
    return Math.min(60000, Math.floor(number));
}

class MultiBotEngine {
    constructor({
        bots = [],
        logger,
        createClient,
        timers = {},
        startupStaggerMs = 0,
        voiceLibrary = null,
        botSettings = null,
        ttsService = null,
        ttsFactory = null,
        audioDecoderFactory = null
    }) {
        if (!logger) throw new TypeError('MultiBotEngine requires a logger.');
        if (typeof createClient !== 'function') throw new TypeError('MultiBotEngine requires a createClient function.');

        this.logger = typeof logger.child === 'function' ? logger.child('engine') : logger;
        this._createClient = createClient;
        this._timers = {
            now: timers.now || Date.now,
            setTimeout: timers.setTimeout || setTimeout,
            clearTimeout: timers.clearTimeout || clearTimeout
        };
        this.startupStaggerMs = normalizeStaggerMs(startupStaggerMs);
        this.voiceLibrary = voiceLibrary;
        this.botSettings = botSettings;
        this.ttsService = ttsService && typeof ttsService.synthesize === 'function'
            ? ttsService
            : new TtsService({ logger: this.logger, ttsFactory });
        this._audioDecoderFactory = typeof audioDecoderFactory === 'function' ? audioDecoderFactory : null;

        this.startedAtMs = this._now();
        /** @type {Map<string, BotInstance>} */
        this.bots = new Map();

        this._launchGeneration = 0;
        this._pendingDelays = new Set();
        // While > 0, bot voice changes do not trigger Auto-Join rebalancing of
        // other bots (used by forced Join All / Leave All / bulk stop).
        this._autoJoinRebalanceDepth = 0;
        this._lastUserVoiceLog = null;

        for (const config of bots) this.registerBot(config);
    }

    _now() {
        return this._timers.now();
    }

    registerBot(config, { initialVoiceControls: providedVoiceControls = undefined } = {}) {
        const id = String(config.id).toLowerCase();
        if (this.bots.has(id)) throw new DuplicateBotError(id);

        // Copy the config without losing the non-enumerable secret token.
        const normalized = { ...config, id };
        Object.defineProperty(normalized, 'token', {
            value: config.token,
            enumerable: false,
            writable: false,
            configurable: false
        });

        const initialVoice = this.botSettings ? this.botSettings.getBotVoice(id) : null;
        const onVoiceSettingsChange = this.botSettings
            ? (botId, setting) => {
                const saved = this.botSettings.setBotVoice(botId, setting);
                return saved;
            }
            : null;
        const initialVoiceControls = providedVoiceControls !== undefined && providedVoiceControls !== null
            ? providedVoiceControls
            : (this.botSettings ? this.botSettings.getVoiceControls(id) : null);
        const onVoiceControlsChange = this.botSettings
            ? (botId, controls) => this.botSettings.setVoiceControls(botId, controls)
            : null;

        const instance = new BotInstance({
            config: normalized,
            logger: this.logger,
            createClient: this._createClient,
            timers: this._timers,
            voiceLibrary: this.voiceLibrary,
            initialVoice,
            onVoiceSettingsChange,
            initialVoiceControls,
            onVoiceControlsChange,
            ttsService: this.ttsService,
            audioDecoderFactory: this._audioDecoderFactory,
            getVoiceChannelOccupants: (guildId, channelId) => this.getVoiceChannelOccupants(guildId, channelId),
            onVoiceChanged: (botId, detail) => this._onBotVoiceChanged(botId, detail),
            onUserVoiceJoined: (botId, detail) => this._onUserVoiceJoined(botId, detail)
        });

        this.bots.set(id, instance);
        return instance;
    }

    /** Returns the bot id already using a raw token, or null. */
    findBotByToken(token) {
        if (typeof token !== 'string' || !token) return null;
        for (const bot of this.bots.values()) {
            if (bot.config && bot.config.token === token) return bot.id;
        }
        return null;
    }

    /**
     * Registers a live bot (used by the admin Add Bot endpoint) and starts it
     * immediately unless `start` is false.
     */
    async addBot(config, { start = true, initialVoiceControls = undefined } = {}) {
        const instance = this.registerBot(config, { initialVoiceControls });
        if (start) {
            try {
                await instance.start();
            } catch (error) {
                this.logger.error('Unexpected error while starting dynamically added bot', {
                    bot: instance.id,
                    error
                });
            }
        }
        this._rebalanceAutoJoinBots();
        return instance;
    }

    /**
     * Fully removes a bot from the active manager: stops/disconnects it,
     * destroys its client, clears saved voice settings and rebalances Auto-Join.
     */
    async removeBot(id) {
        const botId = String(id).toLowerCase();
        const bot = this.bots.get(botId);
        if (!bot) throw new BotNotFoundError(id);

        this.bots.delete(botId);
        this._suspendAutoJoinRebalance();
        try {
            await bot.stop();
        } catch (error) {
            this.logger.warn('Error while stopping removed bot', { bot: botId, error });
        } finally {
            this._resumeAutoJoinRebalance();
        }

        if (this.botSettings) {
            try {
                if (typeof this.botSettings.removeBotData === 'function') {
                    this.botSettings.removeBotData(botId);
                } else {
                    this.botSettings.removeBotVoice(botId);
                    if (typeof this.botSettings.removeVoiceControls === 'function') {
                        this.botSettings.removeVoiceControls(botId);
                    }
                }
            } catch (error) {
                this.logger.warn('Could not clear saved voice settings for removed bot', { bot: botId, error });
            }
        }

        this.logger.info('Bot removed from active manager', { bot: botId });
        Promise.resolve().then(() => {
            if (this._autoJoinRebalanceDepth > 0) return;
            this._rebalanceAutoJoinBots({ exceptId: botId });
        }).catch(error => {
            this.logger.debug('Auto-join rebalance after bot removal failed', {
                error: error && error.message ? error.message : String(error)
            });
        });

        return { id: botId, name: bot.name };
    }

    hasBot(id) {
        return this.bots.has(String(id).toLowerCase());
    }

    getBot(id) {
        const bot = this.bots.get(String(id).toLowerCase());
        if (!bot) throw new BotNotFoundError(id);
        return bot;
    }

    listBots() {
        return [...this.bots.values()].map(bot => bot.snapshot());
    }

    summary() {
        const summary = {
            total: this.bots.size,
            running: 0,
            connected: 0,
            starting: 0,
            recovering: 0,
            stopped: 0,
            failed: 0
        };

        for (const bot of this.bots.values()) {
            summary[bot.state] = (summary[bot.state] || 0) + 1;
            if (bot.state === STATES.RUNNING && bot.launch && bot.launch.gatewayConnected) summary.connected += 1;
        }

        return summary;
    }

    status() {
        const summary = this.summary();
        return summary.failed > 0 || summary.recovering > 0 ? 'degraded' : 'ok';
    }

    snapshot() {
        return {
            status: this.status(),
            uptime: Math.max(0, Math.floor((this._now() - this.startedAtMs) / 1000)),
            startedAt: new Date(this.startedAtMs).toISOString(),
            summary: this.summary(),
            bots: this.listBots()
        };
    }

    _delay(ms) {
        return new Promise(resolve => {
            const entry = { timer: null, resolve };
            entry.timer = this._timers.setTimeout(() => {
                this._pendingDelays.delete(entry);
                resolve();
            }, ms);
            this._pendingDelays.add(entry);
        });
    }

    _cancelPendingDelays() {
        const pending = [...this._pendingDelays];
        this._pendingDelays.clear();
        for (const entry of pending) {
            try {
                this._timers.clearTimeout(entry.timer);
            } catch (error) {
                // Best-effort timer cleanup.
            }
            entry.resolve();
        }
    }

    /**
     * Launches target bots with `staggerMs` between each launch start. The
     * first bot starts immediately. A stopAll/restartAll call cancels pending
     * delays so bots never start after a bulk stop.
     */
    async _launchStaggered(targets, launch, staggerMs) {
        const generation = ++this._launchGeneration;
        const running = [];

        for (let index = 0; index < targets.length; index += 1) {
            if (index > 0 && staggerMs > 0) {
                await this._delay(staggerMs);
            }
            if (generation !== this._launchGeneration) break;

            const bot = targets[index];
            running.push(
                Promise.resolve()
                    .then(() => launch(bot))
                    .catch(error => {
                        this.logger.error('Unexpected error while launching bot', { bot: bot.id, error });
                    })
            );
        }

        await Promise.allSettled(running);
    }

    /**
     * Starts every bot whose AUTO_START flag is enabled (or all bots when
     * `autoStartOnly` is false). Launches are staggered (~2.5s by default).
     * One bot failing never prevents the others from starting.
     */
    async startAll({ autoStartOnly = true, staggerMs = this.startupStaggerMs } = {}) {
        const targets = [...this.bots.values()].filter(bot => !autoStartOnly || bot.autoStart);
        const gap = normalizeStaggerMs(staggerMs);

        if (!targets.length) {
            this.logger.info('No bots to start', { autoStartOnly, total: this.bots.size });
            return this.listBots();
        }

        this.logger.info('Starting bots', {
            count: targets.length,
            autoStartOnly,
            staggerMs: gap,
            bots: targets.map(bot => bot.id)
        });

        await this._launchStaggered(targets, async bot => {
            try {
                await bot.start();
            } catch (error) {
                this.logger.error('Unexpected error while starting bot', { bot: bot.id, error });
            }
        }, gap);

        return this.listBots();
    }

    async stopAll() {
        this._launchGeneration += 1;
        this._cancelPendingDelays();

        const bots = [...this.bots.values()];
        if (!bots.length) return [];

        this.logger.info('Stopping all bots', { count: bots.length });
        this._suspendAutoJoinRebalance();
        try {
            await Promise.allSettled(bots.map(async bot => {
                try {
                    await bot.stop();
                } catch (error) {
                    this.logger.error('Unexpected error while stopping bot', { bot: bot.id, error });
                }
            }));
        } finally {
            this._resumeAutoJoinRebalance();
        }

        return this.listBots();
    }

    async restartAll({ staggerMs = this.startupStaggerMs } = {}) {
        const bots = [...this.bots.values()];
        if (!bots.length) {
            this.logger.info('No bots to restart', { total: 0 });
            return [];
        }

        this.logger.info('Restarting all bots', { count: bots.length });
        this._launchGeneration += 1;
        this._cancelPendingDelays();

        await Promise.allSettled(bots.map(async bot => {
            try {
                await bot.stop();
            } catch (error) {
                this.logger.error('Unexpected error while stopping bot for restart', { bot: bot.id, error });
            }
        }));

        return this.startAll({ autoStartOnly: false, staggerMs });
    }

    /**
     * Managed bots currently genuinely occupying (connected to) a voice
     * channel, plus bots with an in-flight Auto-Join claim. Bots stuck in
     * `connecting`, `disconnected` or `idle` never block a VC forever.
     */
    getVoiceChannelOccupants(guildId, channelId) {
        const guildKey = String(guildId);
        const channelKey = String(channelId);
        const occupants = [];
        for (const bot of this.bots.values()) {
            let occupied = false;
            try {
                const voice = bot.snapshot().voice;
                occupied = Boolean(voice && voice.guildId && voice.channelId && voice.status === 'connected'
                    && String(voice.guildId) === guildKey && String(voice.channelId) === channelKey);
            } catch (error) {
                occupied = false;
            }
            if (!occupied && bot._autoJoinInFlight) {
                const pending = bot._autoJoinInFlight;
                occupied = String(pending.guildId) === guildKey && String(pending.channelId) === channelKey;
            }
            if (occupied) occupants.push(bot.id);
        }
        return occupants;
    }

    /** Returns configured bots that are online (running with a gateway connection). */
    listOnlineBots() {
        return [...this.bots.values()].filter(bot => {
            try {
                return bot.snapshot().connected === true;
            } catch (error) {
                return false;
            }
        });
    }

    _suspendAutoJoinRebalance() {
        this._autoJoinRebalanceDepth += 1;
    }

    _resumeAutoJoinRebalance() {
        if (this._autoJoinRebalanceDepth > 0) this._autoJoinRebalanceDepth -= 1;
    }

    /**
     * Logs a non-bot user joining a voice channel exactly once even though
     * every managed bot receives the same Discord voiceStateUpdate.
     */
    _onUserVoiceJoined(botId, detail = {}) {
        const key = [
            detail.guildId || '',
            detail.channelId || '',
            detail.previousChannelId || '',
            detail.userId || ''
        ].join(':');
        const now = Date.now();
        if (this._lastUserVoiceLog && this._lastUserVoiceLog.key === key
            && now - this._lastUserVoiceLog.at < 500) {
            return;
        }
        this._lastUserVoiceLog = { key, at: now };
        this.logger.info('Non-bot user joined voice channel', {
            guildId: detail.guildId || undefined,
            channelId: detail.channelId || undefined,
            channelName: detail.channelName || undefined,
            previousChannelId: detail.previousChannelId || undefined,
            userId: detail.userId || undefined
        });
    }

    /**
     * Called after a bot joins, switches or leaves a voice channel. Idle
     * Auto-Join bots are re-evaluated on the next microtask so a channel that
     * was just freed (or a bot that just left it) is picked up by another bot
     * without waiting for the next Discord voiceStateUpdate.
     */
    _onBotVoiceChanged(botId, detail = {}) {
        if (this._autoJoinRebalanceDepth > 0) return;
        const guildId = detail && detail.guildId ? String(detail.guildId) : null;
        if (!guildId) return;
        Promise.resolve().then(() => {
            if (this._autoJoinRebalanceDepth > 0) return;
            this._rebalanceAutoJoinBots({ exceptId: botId, guildId });
        }).catch(error => {
            this.logger.debug('Auto-join rebalance failed', {
                error: error && error.message ? error.message : String(error)
            });
        });
    }

    _rebalanceAutoJoinBots({ exceptId = null, guildId = null } = {}) {
        for (const bot of this.bots.values()) {
            if (bot.id === exceptId) continue;
            try {
                if (bot._autoJoinInFlight) continue;
                const snap = bot.snapshot();
                if (!snap.connected || !snap.voiceControls || !snap.voiceControls.autoJoin.enabled) continue;
                const targetGuildId = snap.voiceControls.autoJoin.guildId;
                if (guildId && targetGuildId && String(targetGuildId) !== String(guildId)) continue;
                bot._evaluateAutoJoinNow().catch(error => {
                    this.logger.debug('Auto-join rebalance evaluation failed', {
                        bot: bot.id,
                        error: error && error.message ? error.message : String(error)
                    });
                });
            } catch (error) {
                this.logger.debug('Auto-join rebalance skipped bot', {
                    bot: bot.id,
                    error: error && error.message ? error.message : String(error)
                });
            }
        }
    }

    /**
     * Loads a guild + voice channel list using any online bot. The global
     * dashboard Join All bar uses this to populate its Target Voice Channel
     * dropdown without selecting a specific bot.
     */
    async loadGuildServer(guildId) {
        const guildKey = normalizeDiscordId(guildId, 'guildId');
        const targets = this.listOnlineBots();
        if (!targets.length) {
            throw new BotError('NO_ONLINE_BOTS', 'No online bots are available to load the server. Start at least one bot first.', 409);
        }
        let lastError = null;
        for (const bot of targets) {
            try {
                const snapshot = await bot.loadServer(guildKey);
                return { botId: bot.id, server: snapshot.server, bots: this.listBots() };
            } catch (error) {
                lastError = error;
            }
        }
        throw lastError || new BotError('GUILD_NOT_FOUND', `Could not load server ${guildKey}.`, 404);
    }

    /**
     * Forces every online bot into the same voice channel simultaneously
     * (intentional bypass of the 1-bot-per-VC Auto-Join distribution).
     */
    async joinAllBots({ guildId = null, channelId } = {}) {
        const channelKey = normalizeDiscordId(channelId, 'channelId');
        const hasGuildId = guildId !== null && guildId !== undefined && String(guildId).trim() !== '';
        const guildKey = hasGuildId ? normalizeDiscordId(guildId, 'guildId') : null;

        const targets = this.listOnlineBots();
        if (!targets.length) {
            throw new BotError('NO_ONLINE_BOTS', 'No online bots are available to join voice. Start at least one bot first.', 409);
        }

        let results;
        this._suspendAutoJoinRebalance();
        try {
            results = await Promise.allSettled(targets.map(async bot => {
                await bot.joinVoice({ guildId: guildKey, channelId: channelKey });
                return bot.id;
            }));
        } finally {
            this._resumeAutoJoinRebalance();
        }

        const joined = [];
        const failed = [];
        results.forEach((result, index) => {
            const botId = targets[index].id;
            if (result.status === 'fulfilled') {
                joined.push(botId);
            } else {
                failed.push({
                    botId,
                    error: result.reason && result.reason.message ? result.reason.message : String(result.reason),
                    code: result.reason && result.reason.code ? result.reason.code : 'VOICE_ERROR'
                });
            }
        });

        if (joined.length > 0) {
            this.logger.info('All online bots joined voice channel', {
                guildId: guildKey || undefined,
                channelId: channelKey,
                bots: joined
            });
        }

        return { joined, failed, bots: this.listBots() };
    }

    /** Disconnects every bot from its voice channel (independent per bot). */
    leaveAllBots() {
        return this.leaveAllVoice();
    }

    /** Disconnects every bot from its voice channel (independent per bot). */
    leaveAllVoice() {
        const bots = [...this.bots.values()];
        let left = 0;
        this._suspendAutoJoinRebalance();
        try {
            for (const bot of bots) {
                try {
                    const before = bot.snapshot().voice;
                    const wasActive = Boolean(before.guildId) || before.status !== 'idle';
                    bot.leaveVoice();
                    if (wasActive) left += 1;
                } catch (error) {
                    this.logger.error('Unexpected error while leaving voice channel', { bot: bot.id, error });
                }
            }
        } finally {
            this._resumeAutoJoinRebalance();
        }
        if (left > 0) this.logger.info('Left all voice channels', { bots: left });
        return this.listBots();
    }

    async startBot(id) {
        return this.getBot(id).start();
    }

    async stopBot(id) {
        return this.getBot(id).stop();
    }

    async restartBot(id) {
        return this.getBot(id).restart();
    }

    updateBotPresence(id, patch) {
        return this.getBot(id).updatePresence(patch);
    }

    async loadBotServer(id, guildId) {
        return this.getBot(id).loadServer(guildId);
    }

    async joinBotVoice(id, payload) {
        return this.getBot(id).joinVoice(payload);
    }

    leaveBotVoice(id) {
        return this.getBot(id).leaveVoice();
    }

    saveBotVoice(id, payload) {
        return this.getBot(id).saveVoiceSetting(payload);
    }

    // --- Phase 3: voice control system ------------------------------------------

    getBotVoiceControls(id) {
        return this.getBot(id).getVoiceControls();
    }

    updateBotVoiceControls(id, patch) {
        return this.getBot(id).updateVoiceControls(patch);
    }

    async speakBotTts(id, payload) {
        return this.getBot(id).speakTts(payload);
    }

    getBotRelayStatus(id) {
        return this.getBot(id).relayStatus();
    }

    // --- Soundboard clip fan-out ------------------------------------------------

    /**
     * Plays a stored clip on every currently connected managed bot (including
     * dynamically added bots) or on one selected bot. There is deliberately no
     * per-VC deduplication: every connected bot gets its own independent
     * player/resource even when several bots share the same voice channel.
     */
    async playSoundboardClip({ clip, filePath, target = 'all', volume = 100 } = {}) {
        if (!clip || typeof clip !== 'object' || !clip.id) {
            throw new BotError('VALIDATION_ERROR', 'Clip metadata is required.', 400);
        }
        const rawTarget = target === undefined || target === null ? 'all' : String(target).trim();
        const isAll = rawTarget === '' || rawTarget.toLowerCase() === 'all';
        const normalizedTarget = isAll ? 'all' : rawTarget;

        const targets = isAll ? [...this.bots.values()] : [this.getBot(normalizedTarget)];

        const tasks = targets.map(async bot => {
            let connected = false;
            try {
                if (typeof bot.isVoiceConnected === 'function') {
                    connected = bot.isVoiceConnected();
                } else {
                    const voice = bot.snapshot().voice;
                    connected = Boolean(voice && voice.status === 'connected');
                }
            } catch (error) {
                connected = false;
            }
            if (!connected) {
                return { botId: bot.id, name: bot.name, status: 'skipped-not-connected' };
            }
            try {
                const played = await bot.playSoundboardClip({ clip, filePath, volume });
                return {
                    botId: bot.id,
                    name: bot.name,
                    status: 'playing',
                    clipId: clip.id,
                    clipLabel: played && played.clipLabel ? played.clipLabel : clip.label,
                    volume: played && Number.isFinite(played.volume) ? played.volume : volume
                };
            } catch (error) {
                return {
                    botId: bot.id,
                    name: bot.name,
                    status: 'error',
                    error: error && error.message ? error.message : String(error),
                    code: error && error.code ? error.code : 'SOUNDBOARD_PLAYBACK_FAILED'
                };
            }
        });

        const settled = await Promise.allSettled(tasks);
        const results = settled.map((outcome, index) => {
            if (outcome.status === 'fulfilled') return outcome.value;
            const bot = targets[index];
            const reason = outcome.reason;
            return {
                botId: bot.id,
                name: bot.name,
                status: 'error',
                error: reason && reason.message ? reason.message : String(reason),
                code: reason && reason.code ? reason.code : 'SOUNDBOARD_PLAYBACK_FAILED'
            };
        });

        const played = results.filter(item => item.status === 'playing');
        const skipped = results.filter(item => item.status === 'skipped-not-connected');
        const failed = results.filter(item => item.status === 'error');

        if (played.length > 0) {
            this.logger.info('Soundboard clip played', {
                clipId: clip.id,
                label: clip.label,
                target: normalizedTarget,
                volume,
                bots: played.map(item => item.botId),
                skipped: skipped.length,
                failed: failed.length
            });
        } else {
            this.logger.info('Soundboard clip not played', {
                clipId: clip.id,
                label: clip.label,
                target: normalizedTarget,
                skipped: skipped.map(item => item.botId),
                failed: failed.map(item => `${item.botId}: ${item.error}`)
            });
        }

        return {
            clip: { id: clip.id, label: clip.label, filename: clip.filename, createdAt: clip.createdAt },
            target: normalizedTarget,
            volume,
            results,
            played: played.length,
            skipped: skipped.length,
            failed: failed.length
        };
    }

    /**
     * Stops playback on every bot (default) or one selected bot without
     * disconnecting any bot from its voice channel.
     */
    async stopSoundboard({ target = 'all' } = {}) {
        const rawTarget = target === undefined || target === null ? 'all' : String(target).trim();
        const isAll = rawTarget === '' || rawTarget.toLowerCase() === 'all';
        const normalizedTarget = isAll ? 'all' : rawTarget;
        const targets = isAll ? [...this.bots.values()] : [this.getBot(normalizedTarget)];

        const tasks = targets.map(async bot => {
            try {
                const stopped = bot.stopSoundboardPlayback({ reason: 'soundboard-stop' });
                return {
                    botId: bot.id,
                    name: bot.name,
                    stopped: Boolean(stopped),
                    status: stopped ? 'stopped' : 'idle'
                };
            } catch (error) {
                return {
                    botId: bot.id,
                    name: bot.name,
                    stopped: false,
                    status: 'error',
                    error: error && error.message ? error.message : String(error)
                };
            }
        });

        const settled = await Promise.allSettled(tasks);
        const results = settled.map((outcome, index) => {
            if (outcome.status === 'fulfilled') return outcome.value;
            const bot = targets[index];
            const reason = outcome.reason;
            return {
                botId: bot.id,
                name: bot.name,
                stopped: false,
                status: 'error',
                error: reason && reason.message ? reason.message : String(reason)
            };
        });

        const stopped = results.filter(item => item.stopped).map(item => item.botId);
        this.logger.info('Soundboard stop requested', { target: normalizedTarget, stopped });
        return { target: normalizedTarget, stopped, results };
    }

    /** Stops playback of one specific clip across all bots (used before delete). */
    stopSoundboardClip(clipId) {
        const id = String(clipId);
        const stopped = [];
        for (const bot of this.bots.values()) {
            try {
                if (bot.stopSoundboardPlayback({ reason: 'clip-deleted', clipId: id })) stopped.push(bot.id);
            } catch (error) {
                this.logger.debug('Could not stop deleted clip on bot', {
                    bot: bot.id,
                    clipId: id,
                    error: error && error.message ? error.message : String(error)
                });
            }
        }
        return stopped;
    }

    getLogs(options) {
        return this.logger.getEntries(options);
    }

    subscribe(listener) {
        return this.logger.subscribe(listener);
    }
}

module.exports = {
    MultiBotEngine,
    BotNotFoundError,
    DuplicateBotError,
    normalizeStaggerMs
};
