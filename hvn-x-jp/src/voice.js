'use strict';

/**
 * Thin wrapper around `@discordjs/voice`.
 *
 * The library is loaded lazily (and can be injected in tests) so the rest of
 * the engine stays usable without opening a voice socket. One VoiceController
 * belongs to exactly one BotInstance, so connections for different bots are
 * fully independent.
 *
 * Phase 3 additions: connections are joined undeafened (`selfDeaf: false`)
 * and unmuted (`selfMute: false`) so the bot can receive audio, per-user Opus
 * receive subscriptions can be opened for the loud-mic detector, and one
 * audio resource (TTS or live relay) can be played into the active connection
 * at a time.
 *
 * Multi-bot isolation: each controller joins with a unique `group` (the bot
 * id) and looks connections up with `getVoiceConnection(guildId, botId)`, so
 * two bots can join the same guild and even the same voice channel without
 * colliding in @discordjs/voice's global connection registry.
 */

const VOICE_CHANNEL_TYPES = Object.freeze(new Set([2, 13])); // GuildVoice, GuildStageVoice
const DEFAULT_RECEIVE_SILENCE_MS = 1000;
const DEFAULT_VOICE_READY_TIMEOUT_MS = 15000;

function isVoiceChannelType(type) {
    return VOICE_CHANNEL_TYPES.has(Number(type));
}

function mapConnectionStatus(status) {
    switch (status) {
        case 'ready':
            return 'connected';
        case 'connecting':
        case 'signalling':
            return 'connecting';
        case 'disconnected':
            return 'disconnected';
        case 'destroyed':
            return 'idle';
        default:
            return 'connected';
    }
}

class VoiceController {
    constructor({ library = null, logger, botId = null, group = null, onStateChange = null } = {}) {
        this._library = library;
        this.logger = logger || { info() {}, warn() {}, error() {}, debug() {} };
        const requestedGroup = botId !== null && botId !== undefined && String(botId).trim() !== ''
            ? botId
            : group;
        this._group = requestedGroup !== null && requestedGroup !== undefined && String(requestedGroup).trim() !== ''
            ? String(requestedGroup)
            : 'default';
        this.group = this._group;
        this._connections = new Map();
        this._playback = new Map();
        this._stateListeners = new Map();
        this._onStateChange = typeof onStateChange === 'function' ? onStateChange : null;
    }

    _releaseStateListener(guildKey, connection = null) {
        const record = this._stateListeners.get(guildKey);
        if (!record) return;
        if (connection && record.connection !== connection) return;
        this._stateListeners.delete(guildKey);
        if (typeof record.connection.off === 'function') {
            try { record.connection.off('stateChange', record.handler); } catch (error) { /* best-effort */ }
        } else if (typeof record.connection.removeListener === 'function') {
            try { record.connection.removeListener('stateChange', record.handler); } catch (error) { /* best-effort */ }
        }
    }

    _emitStateChange({ guildId, channelId, previousStatus, status, rawStatus }) {
        if (!this._onStateChange || status === previousStatus) return;
        try {
            this._onStateChange({
                guildId: String(guildId),
                channelId: channelId !== null && channelId !== undefined ? String(channelId) : null,
                group: this._group,
                status,
                previousStatus,
                rawStatus
            });
        } catch (error) {
            this.logger.warn('Voice state listener failed', { guildId: String(guildId), error });
        }
    }

    _loadLibrary() {
        if (!this._library) {
            // Installed dependency: @discordjs/voice (+ libsodium-wrappers).
            // eslint-disable-next-line global-require
            this._library = require('@discordjs/voice');
        }
        return this._library;
    }

    _stateOf(connection) {
        const status = connection && connection.state ? connection.state.status : undefined;
        return mapConnectionStatus(status);
    }

    getConnection(guildId) {
        const key = String(guildId);
        let connection = null;

        // The library registry is scoped by (guildId, group=botId), so a
        // connection owned by another bot in the same guild is never picked up.
        if (this._library && typeof this._library.getVoiceConnection === 'function') {
            try {
                connection = this._library.getVoiceConnection(key, this._group) || null;
            } catch (error) {
                connection = null;
            }
        }

        if (!connection) {
            const tracked = this._connections.get(key) || null;
            if (tracked) {
                const status = tracked.state && tracked.state.status;
                if (status === 'destroyed') this._connections.delete(key);
                else connection = tracked;
            }
        }

        if (connection) this._connections.set(key, connection);
        else this._connections.delete(key);
        return connection;
    }

    join({ guild, guildId, channelId, selfDeaf = false, selfMute = false }) {
        const library = this._loadLibrary();

        if (!guild || typeof guild.voiceAdapterCreator !== 'function') {
            throw new Error('Server does not expose a voice adapter; make sure the bot is connected and in the server.');
        }

        const key = String(guildId);

        // Replace any previous connection of this bot to the same guild.
        this.leave(guildId, { silent: true });

        const voiceDebug = process.env.VOICE_DEBUG === '1' || process.env.VOICE_DEBUG === 'true';
        const connection = library.joinVoiceChannel({
            channelId,
            guildId,
            adapterCreator: guild.voiceAdapterCreator,
            selfDeaf: selfDeaf === true,
            selfMute: selfMute === true,
            group: this._group,
            // Opt-in low-level voice handshake trace for diagnosing stuck `connecting`.
            debug: voiceDebug
        });

        if (!connection || typeof connection.on !== 'function' || typeof connection.destroy !== 'function') {
            throw new Error('Voice library did not return a usable connection.');
        }

        this._connections.set(key, connection);

        if (voiceDebug) {
            connection.on('debug', (message) => {
                const safe = String(message)
                    .replace(/("token"\s*:\s*")[^"]*(")/g, '$1[redacted]$2')
                    .replace(/("secret_key"\s*:\s*)\[[^\]]*\]/g, '$1[redacted]')
                    .slice(0, 500);
                this.logger.info('Voice debug', { guildId, channelId, group: this._group, message: safe });
            });
        }

        connection.on('error', (error) => {
            this.logger.warn('Voice connection error', { guildId, channelId, group: this._group, error });
        });

        const handleStateChange = (oldState, newState) => {
            const previousStatus = mapConnectionStatus(oldState && oldState.status);
            const status = mapConnectionStatus(newState && newState.status);
            const rawStatus = newState && newState.status !== undefined ? newState.status : undefined;
            this._emitStateChange({
                guildId: key,
                channelId,
                previousStatus,
                status,
                rawStatus
            });
        };
        if (typeof connection.on === 'function') {
            connection.on('stateChange', handleStateChange);
            this._stateListeners.set(key, { connection, handler: handleStateChange });
        }

        const status = library.VoiceConnectionStatus;
        if (status && status.Disconnected) {
            connection.on(status.Disconnected, () => {
                this.logger.warn('Voice connection disconnected', { guildId, channelId, group: this._group });
            });
        }
        if (status && status.Destroyed) {
            connection.on(status.Destroyed, () => {
                this._releaseStateListener(key, connection);
                if (this._connections.get(key) === connection) {
                    this._connections.delete(key);
                    this.stopPlayback(key, { reason: 'connection-destroyed' });
                }
            });
        }

        return { connection, status: this._stateOf(connection) };
    }

    status(guildId) {
        const connection = this.getConnection(guildId);
        return connection ? this._stateOf(connection) : 'idle';
    }

    /**
     * Waits until a voice connection reaches the `ready` state. Rejects with a
     * coded error when it times out, disconnects, or is destroyed/replaced.
     * This keeps a stuck `connecting` socket from looking occupied forever.
     */
    waitForReady(guildId, { timeoutMs = DEFAULT_VOICE_READY_TIMEOUT_MS } = {}) {
        const key = String(guildId);
        const connection = this.getConnection(key);
        const makeError = (code, message) => {
            const error = new Error(message);
            error.code = code;
            return error;
        };

        if (!connection) {
            return Promise.reject(makeError('VOICE_DESTROYED', 'No active voice connection is available.'));
        }
        const initialStatus = this._stateOf(connection);
        if (initialStatus === 'connected') {
            return Promise.resolve({ connection, status: 'connected' });
        }
        if (initialStatus === 'idle') {
            return Promise.reject(makeError('VOICE_DESTROYED', 'Voice connection was destroyed before it became ready.'));
        }
        if (initialStatus === 'disconnected') {
            return Promise.reject(makeError('VOICE_DISCONNECTED', 'Voice connection disconnected before it became ready.'));
        }

        const limit = Number.isFinite(timeoutMs) && timeoutMs > 0
            ? timeoutMs
            : DEFAULT_VOICE_READY_TIMEOUT_MS;

        return new Promise((resolve, reject) => {
            let settled = false;
            let timer = null;
            let poll = null;

            const cleanup = () => {
                if (timer) clearTimeout(timer);
                timer = null;
                if (poll) clearInterval(poll);
                poll = null;
                if (typeof connection.off === 'function') {
                    try { connection.off('stateChange', check); } catch (error) { /* best-effort */ }
                } else if (typeof connection.removeListener === 'function') {
                    try { connection.removeListener('stateChange', check); } catch (error) { /* best-effort */ }
                }
            };

            const finish = (error, value) => {
                if (settled) return;
                settled = true;
                cleanup();
                if (error) reject(error);
                else resolve(value);
            };

            const check = () => {
                if (settled) return;
                if (this._connections.get(key) !== connection) {
                    finish(makeError('VOICE_DESTROYED', 'Voice connection was replaced or destroyed before it became ready.'));
                    return;
                }
                const status = this._stateOf(connection);
                if (status === 'connected') {
                    finish(null, { connection, status: 'connected' });
                } else if (status === 'idle') {
                    finish(makeError('VOICE_DESTROYED', 'Voice connection was destroyed before it became ready.'));
                } else if (status === 'disconnected') {
                    finish(makeError('VOICE_DISCONNECTED', 'Voice connection disconnected before it became ready.'));
                }
            };

            if (typeof connection.on === 'function') connection.on('stateChange', check);
            // Fallback for test doubles that only mutate `connection.state`.
            poll = setInterval(check, 15);
            timer = setTimeout(() => {
                finish(makeError('VOICE_CONNECT_TIMEOUT', `Voice connection did not become ready within ${limit}ms.`));
            }, limit);
            check();
        });
    }

    // --- audio playback (TTS / live mic relay) ---------------------------------

    _loadPlaybackLibrary() {
        const library = this._loadLibrary();
        if (typeof library.createAudioPlayer !== 'function' || typeof library.createAudioResource !== 'function') {
            throw new Error('Voice library does not support audio playback.');
        }
        return library;
    }

    /** Creates an @discordjs/voice AudioResource from an input stream / file. */
    createResource(input, options = {}) {
        const library = this._loadPlaybackLibrary();
        return library.createAudioResource(input, options);
    }

    /**
     * Plays an audio resource into the bot's active voice connection. Replaces
     * any playback already running for that guild. Callbacks fire once:
     * onEnd({ reason }) for natural/manual/destroyed stops, onError(error).
     */
    playResource(guildId, resource, { onEnd = null, onError = null, playerOptions } = {}) {
        const library = this._loadPlaybackLibrary();
        const connection = this.getConnection(guildId);
        if (!connection) throw new Error('Bot is not connected to a voice channel.');
        if (!resource) throw new Error('An audio resource is required.');
        if (typeof connection.subscribe !== 'function') throw new Error('Voice connection cannot play audio.');

        // Replace any current playback (e.g. TTS replaces relay or vice versa).
        this.stopPlayback(guildId, { reason: 'replaced' });

        const player = library.createAudioPlayer(playerOptions);
        if (!player || typeof player.play !== 'function' || typeof player.on !== 'function') {
            throw new Error('Voice library did not return a usable audio player.');
        }

        const entry = {
            guildId,
            player,
            subscription: null,
            resource,
            onEnd: typeof onEnd === 'function' ? onEnd : null,
            onError: typeof onError === 'function' ? onError : null,
            cleaned: false
        };
        this._playback.set(guildId, entry);

        const finish = (outcome) => {
            if (entry.cleaned) return;
            entry.cleaned = true;
            if (this._playback.get(guildId) === entry) this._playback.delete(guildId);

            if (entry.subscription && typeof entry.subscription.unsubscribe === 'function') {
                try { entry.subscription.unsubscribe(); } catch (error) { /* best-effort */ }
            }
            entry.subscription = null;

            if (outcome.error) {
                if (entry.onError) {
                    try { entry.onError(outcome.error); } catch (error) {
                        this.logger.warn('Playback error callback threw', { guildId, error });
                    }
                }
            } else if (entry.onEnd) {
                try { entry.onEnd({ reason: outcome.reason || 'finished' }); } catch (error) {
                    this.logger.warn('Playback end callback threw', { guildId, error });
                }
            }
        };

        const playerStatus = library.AudioPlayerStatus;
        const idleStatus = playerStatus && playerStatus.Idle ? playerStatus.Idle : 'idle';
        player.on(idleStatus, () => finish({ reason: 'finished' }));
        player.on('error', (error) => {
            finish({ error });
            try { if (typeof player.stop === 'function') player.stop(true); } catch (stopError) { /* ignore */ }
        });

        const playStream = resource && resource.playStream;
        if (playStream && typeof playStream.on === 'function') {
            playStream.on('error', (error) => {
                finish({ error });
                try { if (typeof player.stop === 'function') player.stop(true); } catch (stopError) { /* ignore */ }
            });
        }

        try {
            const subscription = connection.subscribe(player);
            entry.subscription = subscription || null;
            player.play(resource);
        } catch (error) {
            finish({ error });
            throw error;
        }

        return {
            player,
            stop: (reason = 'stopped') => this.stopPlayback(guildId, { reason })
        };
    }

    /**
     * Wraps a raw readable stream into an AudioResource (via `inputType`) and
     * plays it. `inputType` accepts the @discordjs/voice StreamType values:
     * 'arbitrary' (transcode with FFmpeg, e.g. MP3/WAV/OGG files or MP3 TTS),
     * 'raw' (s16le 48 kHz stereo PCM), 'opus', 'ogg/opus', 'webm/opus'.
     *
     * `inlineVolume: true` adds the library's VolumeTransformer pipeline and
     * `volume` (0-1) is applied before playback starts.
     */
    playStream(guildId, input, {
        inputType = 'arbitrary',
        onEnd = null,
        onError = null,
        playerOptions,
        metadata,
        inlineVolume = false,
        volume
    } = {}) {
        const library = this._loadPlaybackLibrary();
        const resourceOptions = { inputType };
        if (metadata !== undefined) resourceOptions.metadata = metadata;
        if (inlineVolume) resourceOptions.inlineVolume = true;
        const resource = library.createAudioResource(input, resourceOptions);

        if (typeof volume === 'number' && Number.isFinite(volume)
            && resource && resource.volume && typeof resource.volume.setVolume === 'function') {
            try {
                resource.volume.setVolume(volume);
            } catch (error) {
                this.logger.warn('Could not apply playback volume', { guildId: String(guildId), error });
            }
        }

        return this.playResource(guildId, resource, { onEnd, onError, playerOptions });
    }

    /** Stops the active playback for a guild, if any. Returns true when stopped. */
    stopPlayback(guildId, { reason = 'stopped' } = {}) {
        const entry = this._playback.get(guildId);
        if (!entry) return false;

        // Invalidate first so any resulting 'idle' event from player.stop() is ignored.
        entry.cleaned = true;
        this._playback.delete(guildId);

        if (entry.subscription && typeof entry.subscription.unsubscribe === 'function') {
            try { entry.subscription.unsubscribe(); } catch (error) { /* best-effort */ }
        }
        entry.subscription = null;
        try {
            if (entry.player && typeof entry.player.stop === 'function') entry.player.stop(true);
        } catch (error) { /* best-effort */ }

        if (entry.onEnd) {
            try { entry.onEnd({ reason }); } catch (error) {
                this.logger.warn('Playback end callback threw', { guildId, error });
            }
        }
        return true;
    }

    isPlaying(guildId) {
        return this._playback.has(guildId);
    }

    get activePlaybackGuildIds() {
        return [...this._playback.keys()];
    }

    // --- voice receive (loud-mic detector) -------------------------------------

    /**
     * Subscribes to a user's Opus audio stream on the bot's connection. The
     * stream ends automatically after `silenceMs` of silence (or on destroy).
     */
    subscribeToUser(guildId, userId, { silenceMs = DEFAULT_RECEIVE_SILENCE_MS } = {}) {
        const connection = this.getConnection(guildId);
        if (!connection) return null;
        const receiver = connection.receiver;
        if (!receiver || typeof receiver.subscribe !== 'function') return null;

        let options;
        try {
            const library = this._loadLibrary();
            const behavior = library.EndBehaviorType ? library.EndBehaviorType.AfterSilence : undefined;
            if (Number.isFinite(behavior)) {
                options = { end: { behavior, duration: silenceMs } };
            }
        } catch (error) {
            options = undefined;
        }
        return options ? receiver.subscribe(userId, options) : receiver.subscribe(userId);
    }

    // --- leave / cleanup --------------------------------------------------------

    leave(guildId, { silent = false } = {}) {
        const key = String(guildId);
        const connection = this.getConnection(key);
        this._releaseStateListener(key, connection);
        if (!connection) {
            this.stopPlayback(key, { reason: 'left-voice' });
            return false;
        }

        this.stopPlayback(key, { reason: 'left-voice' });
        this._connections.delete(key);
        try {
            connection.destroy();
        } catch (error) {
            if (!silent) this.logger.warn('Error while destroying voice connection', { guildId: key, group: this._group, error });
        }
        return true;
    }

    leaveAll() {
        const guildIds = new Set([
            ...this._connections.keys(),
            ...this._playback.keys(),
            ...this._stateListeners.keys()
        ]);
        const library = this._library;
        if (library && typeof library.getVoiceConnections === 'function') {
            try {
                const grouped = library.getVoiceConnections(this._group);
                if (grouped && typeof grouped.keys === 'function') {
                    for (const guildId of grouped.keys()) guildIds.add(String(guildId));
                }
            } catch (error) {
                // Best-effort: local maps below still cover our own connections.
            }
        }
        let left = 0;
        for (const guildId of guildIds) {
            if (this.leave(guildId)) left += 1;
        }
        return left;
    }

    get activeGuildIds() {
        return [...this._connections.keys()];
    }
}

module.exports = {
    VoiceController,
    VOICE_CHANNEL_TYPES,
    DEFAULT_RECEIVE_SILENCE_MS,
    DEFAULT_VOICE_READY_TIMEOUT_MS,
    isVoiceChannelType,
    mapConnectionStatus
};
