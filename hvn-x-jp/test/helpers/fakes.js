'use strict';

const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');

function createVoiceMember(def = {}, muteCalls = []) {
    const id = String(def.id !== undefined ? def.id : `voice-member-${muteCalls.length + 1}`);
    const isBot = def.bot === true || Boolean(def.user && def.user.bot === true);
    const username = def.username || (isBot ? `bot_${id}` : `user_${id}`);
    const member = {
        id,
        bot: isBot,
        user: { id, username, bot: isBot },
        voice: {
            serverMute: def.serverMute === true,
            setMute: async (mute, reason) => {
                muteCalls.push({ userId: id, mute: Boolean(mute), reason: reason || null });
                member.voice.serverMute = Boolean(mute);
                return member;
            }
        }
    };
    return member;
}

/**
 * Minimal discord.js Client stand-in used by the tests. It implements the
 * same events and methods BotInstance relies on (login, destroy, clientReady,
 * shardDisconnect, shardResume, shardError, error, invalidated, user.setPresence).
 *
 * Optional `behavior.guilds` (object keyed by numeric guild id) enriches the
 * guild cache with names, member counts, voice channels and a voice adapter:
 *   { [guildId]: { name, memberCount, voiceAdapterCreator, channels: [
 *       { id, name, type = 2, members, cached = true, connect = true }
 *   ] } }
 *
 * `connect: false` gives the channel a `permissionsFor()` double that denies
 * Discord's Connect bit (1n << 20n) while allowing everything else.
 *
 * `channels[].members` may be a count (`7`), a `{ size }` summary, or an array
 * of member definitions (`{ id, username?, bot?, serverMute? }`) used by the
 * Phase 3 voice state / auto-mute tests (see `simulateVoiceState`).
 */
function buildFakeGuild(def = {}, fallbackId) {
    const guildId = String(def.id || fallbackId);
    const allChannels = new Map();
    const cachedChannels = new Map();
    const muteCalls = [];
    const memberCache = new Map();

    for (const [index, channelDef] of (Array.isArray(def.channels) ? def.channels : []).entries()) {
        const channel = {
            id: String(channelDef.id !== undefined ? channelDef.id : `${guildId}-channel-${index}`),
            name: channelDef.name ? String(channelDef.name) : `channel-${index}`,
            type: channelDef.type === undefined ? 2 : Number(channelDef.type)
        };
        if (Array.isArray(channelDef.members)) {
            const members = new Map();
            for (const memberDef of channelDef.members) {
                const member = memberDef && memberDef.user && memberDef.voice
                    ? memberDef
                    : createVoiceMember(memberDef || {}, muteCalls);
                members.set(String(member.id), member);
                memberCache.set(String(member.id), member);
            }
            channel.members = members;
        } else if (channelDef.members !== undefined) {
            channel.members = channelDef.members !== null && typeof channelDef.members === 'object'
                ? channelDef.members
                : { size: Number(channelDef.members) || 0 };
        }
        if (channelDef.connect === false) {
            // Simulates a channel where the bot's role/member lacks Connect.
            channel.permissionsFor = () => ({ has: flag => flag !== (1n << 20n) });
        }
        allChannels.set(channel.id, channel);
        if (channelDef.cached !== false) cachedChannels.set(channel.id, channel);
    }

    const guild = {
        id: guildId,
        name: def.name ? String(def.name) : `Guild ${guildId}`,
        memberCount: Number.isFinite(def.memberCount) ? def.memberCount : 0,
        channels: {
            cache: cachedChannels,
            fetch: async (channelId) => {
                const channel = allChannels.get(String(channelId));
                if (!channel) {
                    const error = new Error(`Unknown channel ${channelId}`);
                    error.code = 10003;
                    throw error;
                }
                return channel;
            }
        },
        members: {
            cache: memberCache,
            me: { id: `bot-${guildId}`, bot: true, user: { id: `bot-${guildId}`, bot: true } },
            fetch: async (userId) => {
                const member = memberCache.get(String(userId));
                if (!member) {
                    const error = new Error(`Unknown member ${userId}`);
                    error.code = 10007;
                    throw error;
                }
                return member;
            }
        },
        voiceAdapterCreator: typeof def.voiceAdapterCreator === 'function' ? def.voiceAdapterCreator : () => ({})
    };

    Object.defineProperty(guild, '_test', {
        value: { muteCalls, memberCache, allChannels, guildId },
        enumerable: false
    });

    return guild;
}

function getFakeGuild(client, guildId) {
    const guild = client.guilds.cache.get(String(guildId));
    if (!guild || !guild._test) throw new Error(`Fake guild ${guildId} not found`);
    return guild;
}

function getFakeChannel(guild, channelId) {
    const channel = guild.channels.cache.get(String(channelId)) || guild._test.allChannels.get(String(channelId));
    if (!channel) throw new Error(`Fake channel ${channelId} not found`);
    return channel;
}

function ensureVoiceMember(guild, def = {}) {
    const internals = guild._test;
    const id = String(def.id !== undefined ? def.id : (def.user ? def.user.id : ''));
    if (!id) throw new Error('Voice member requires an id');
    if (internals.memberCache.has(id)) return internals.memberCache.get(id);
    const member = createVoiceMember({ ...def, id }, internals.muteCalls);
    internals.memberCache.set(id, member);
    return member;
}

function addMemberToFakeChannel(guild, channelId, member) {
    const channel = getFakeChannel(guild, channelId);
    if (!(channel.members instanceof Map)) channel.members = new Map();
    channel.members.set(String(member.id), member);
}

function removeMemberFromFakeChannel(guild, channelId, memberId) {
    const channel = getFakeChannel(guild, channelId);
    if (channel.members instanceof Map) channel.members.delete(String(memberId));
}

/**
 * Simulates a Discord voiceStateUpdate for a user: updates fake channel
 * membership maps and emits `voiceStateUpdate` on the client.
 *
 * @param {FakeDiscordClient} client
 * @param {object} options
 * @param {string} options.guildId
 * @param {string|null} [options.channelId] New channel (null = left voice)
 * @param {string} [options.userId]
 * @param {object} [options.member] Prebuilt member (or member definition)
 * @param {string|null} [options.oldChannelId] Override detected old channel
 * @param {boolean} [options.bot] Mark auto-created member as a bot
 */
function simulateVoiceState(client, { guildId, channelId = null, userId, member: memberInput, oldChannelId, bot = false, username } = {}) {
    const guild = getFakeGuild(client, guildId);
    const internals = guild._test;
    let member = memberInput || null;
    if (!member) {
        const id = String(userId !== undefined ? userId : '');
        if (!id) throw new Error('simulateVoiceState requires userId or member');
        member = internals.memberCache.get(id) || ensureVoiceMember(guild, { id, bot, username });
    }

    let previousChannelId = oldChannelId;
    if (previousChannelId === undefined) {
        previousChannelId = null;
        for (const channel of internals.allChannels.values()) {
            if (channel.members instanceof Map && channel.members.has(String(member.id))) {
                previousChannelId = String(channel.id);
                break;
            }
        }
    }

    if (previousChannelId && String(previousChannelId) !== String(channelId || '')) {
        removeMemberFromFakeChannel(guild, previousChannelId, member.id);
    }
    if (channelId) addMemberToFakeChannel(guild, channelId, member);

    const oldState = {
        id: String(member.id),
        guild: { id: String(guildId) },
        channelId: previousChannelId ? String(previousChannelId) : null,
        member
    };
    const newState = {
        id: String(member.id),
        guild: { id: String(guildId) },
        channelId: channelId ? String(channelId) : null,
        member
    };
    client.emit('voiceStateUpdate', oldState, newState);
    return { oldState, newState, member, guild };
}

function getVoiceMuteCalls(client, guildId) {
    return getFakeGuild(client, guildId)._test.muteCalls;
}

class FakeDiscordClient extends EventEmitter {
    constructor({ config, behavior = {}, index = 0 }) {
        super();

        this.config = config;
        this.botId = config.id;
        this.behavior = behavior;
        this.instanceIndex = index;

        this.loginCalls = [];
        this.presenceHistory = [];
        this.destroyCalls = 0;
        this.ready = false;
        this.destroyed = false;

        const guildCache = new Map();
        if (behavior.guilds && typeof behavior.guilds === 'object') {
            for (const [guildId, def] of Object.entries(behavior.guilds)) {
                const guild = buildFakeGuild(def, guildId);
                guildCache.set(guild.id, guild);
            }
        } else {
            guildCache.set('guild-1', { id: 'guild-1', name: 'Guild 1' });
            guildCache.set('guild-2', { id: 'guild-2', name: 'Guild 2' });
        }

        this.guilds = {
            cache: guildCache,
            fetch: async (guildId) => {
                const key = String(guildId);
                if (guildCache.has(key)) return guildCache.get(key);
                const def = behavior.guilds && typeof behavior.guilds === 'object' ? behavior.guilds[key] : null;
                if (def) {
                    const guild = buildFakeGuild(def, key);
                    guildCache.set(guild.id, guild);
                    return guild;
                }
                const error = new Error(`Unknown guild ${key}`);
                error.code = 10004;
                throw error;
            }
        };

        this.user = {
            id: `user-${config.id}-${index}`,
            username: behavior.username || `fake_${config.id}`,
            globalName: null,
            setPresence: (payload) => {
                if (behavior.presenceThrows) throw new Error('presence failed');
                this.presenceHistory.push(payload);
                this.lastPresence = payload;
            }
        };
    }

    isReady() {
        return this.ready && !this.destroyed;
    }

    emitReady() {
        this.ready = true;
        this.emit('clientReady', this);
    }

    async login(token) {
        this.loginCalls.push(token);

        const behavior = this.behavior;
        if (typeof behavior.login === 'function') return behavior.login(token, this);
        if (behavior.loginError) throw behavior.loginError;
        if (behavior.hangLogin) return new Promise(() => {});

        await Promise.resolve();

        if (behavior.emitReady === false) {
            // Login resolves and isReady() is true, but no event is emitted:
            // exercises the fallback readiness path.
            this.ready = true;
            return token;
        }

        this.emitReady();
        return token;
    }

    destroy() {
        this.destroyCalls += 1;
        this.destroyed = true;
        this.ready = false;
        return Promise.resolve();
    }
}

function resolveBehavior(behaviors, id, index, config) {
    const entry = Object.prototype.hasOwnProperty.call(behaviors, id) ? behaviors[id] : (behaviors.default || {});
    const value = typeof entry === 'function' ? entry(index, config) : entry;
    if (Array.isArray(value)) return value[index] || value[value.length - 1] || {};
    return value || {};
}

/**
 * @param {Record<string, object | object[] | Function>} behaviors Keyed by bot id.
 */
function createFakeFactory(behaviors = {}) {
    const clients = [];
    const calls = new Map();

    const factory = (config) => {
        const index = calls.get(config.id) || 0;
        calls.set(config.id, index + 1);

        const behavior = resolveBehavior(behaviors, config.id, index, config);
        const client = new FakeDiscordClient({ config, behavior, index });
        clients.push(client);
        return client;
    };

    factory.clients = clients;
    factory.calls = calls;
    factory.forBot = id => clients.filter(client => client.botId === id);
    factory.latest = id => {
        const list = factory.forBot(id);
        return list[list.length - 1];
    };

    return factory;
}

function waitFor(predicate, { timeout = 3000, interval = 5, message = 'condition' } = {}) {
    return new Promise((resolve, reject) => {
        const startedAt = Date.now();

        const tick = async () => {
            try {
                const result = await predicate();
                if (result) {
                    resolve(result);
                    return;
                }
            } catch (error) {
                reject(error);
                return;
            }

            if (Date.now() - startedAt > timeout) {
                reject(new Error(`Timed out after ${timeout}ms waiting for ${message}`));
                return;
            }

            setTimeout(tick, interval);
        };

        tick();
    });
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * In-memory stand-in for the small slice of `@discordjs/voice` that
 * VoiceController uses. Every connection is an EventEmitter with a mutable
 * `state.status`, a `receiver` (speaking emitter + subscribe streams) and a
 * `subscribe(player)` hook. Playback is driven by fake AudioPlayers whose
 * `finish()` emits the Idle status.
 *
 * Phase 3 helpers:
 *   - `connection.emitSpeaking(userId)` fires a receiver speaking 'start'.
 *   - `connection.receiver.streams.get(userId)` is the PassThrough stream the
 *     bot subscribed to (write Opus/PCM data into it in tests).
 *   - `fakeVoice.finishPlayback(index = -1)` ends the newest/nth fake player.
 */
function createFakeVoiceLibrary({ status = 'ready', failJoin = null } = {}) {
    let defaultStatus = status;
    const connections = [];
    const connectionsByGroup = new Map();
    const joinCalls = [];
    const players = [];
    const resources = [];
    const subscriptions = [];

    function groupMapFor(group) {
        const key = group === undefined || group === null ? 'default' : String(group);
        if (!connectionsByGroup.has(key)) connectionsByGroup.set(key, new Map());
        return connectionsByGroup.get(key);
    }

    function createFakePlayer(options = {}) {
        const player = new EventEmitter();
        player.options = options || {};
        player.behaviors = options && options.behaviors ? options.behaviors : {};
        player.played = [];
        player.stopped = [];
        player.state = { status: 'idle' };
        player.connection = null;
        player.finish = () => {
            player.state = { status: 'idle' };
            player.emit('idle');
        };
        player.play = (resource) => {
            player.played.push(resource);
            player.state = { status: 'playing' };
        };
        player.stop = (force = false) => {
            player.stopped.push(Boolean(force));
            // Like the real player, stop() does not emit Idle synchronously
            // when force-stopped; VoiceController invokes onEnd explicitly.
            player.state = { status: 'idle' };
        };
        players.push(player);
        return player;
    }

    const library = {
        VoiceConnectionStatus: {
            Ready: 'ready',
            Connecting: 'connecting',
            Signalling: 'signalling',
            Disconnected: 'disconnected',
            Destroyed: 'destroyed'
        },
        AudioPlayerStatus: {
            Idle: 'idle',
            Buffering: 'buffering',
            Playing: 'playing',
            Paused: 'paused',
            AutoPaused: 'auto-paused'
        },
        StreamType: {
            Arbitrary: 'arbitrary',
            OggOpus: 'ogg/opus',
            Opus: 'opus',
            Raw: 'raw',
            WebmOpus: 'webm/opus'
        },
        EndBehaviorType: {
            Manual: 0,
            AfterSilence: 1,
            AfterDuration: 2
        },
        createAudioResource: (input, options = {}) => {
            const resource = {
                input,
                options: { ...options },
                metadata: options && options.metadata !== undefined ? options.metadata : null,
                playStream: input && typeof input.on === 'function' ? input : null
            };
            if (options && options.inlineVolume) {
                resource.volume = {
                    value: 1,
                    setVolume: function setVolume(value) { this.value = value; return this; },
                    setVolumeDecibels: function setVolumeDecibels(db) { this.value = Math.pow(10, db / 20); return this; },
                    setVolumeLogarithmic: function setVolumeLogarithmic(value) { this.value = Math.pow(value, 1.660964); return this; }
                };
            }
            resources.push(resource);
            return resource;
        },
        createAudioPlayer: (options = {}) => createFakePlayer(options),
        joinVoiceChannel: (options) => {
            joinCalls.push(options);
            if (failJoin) throw (failJoin instanceof Error ? failJoin : new Error(String(failJoin)));

            const group = options && options.group !== undefined && options.group !== null
                ? String(options.group)
                : 'default';
            const guildKey = String(options.guildId);
            const groupMap = groupMapFor(group);
            const existing = groupMap.get(guildKey);
            if (existing && !existing.destroyed) return existing;

            const connection = new EventEmitter();
            connection.options = options;
            connection.group = group;
            connection.state = { status: defaultStatus };
            connection.destroyed = false;
            connection.setStatus = (nextStatus) => {
                const previous = connection.state;
                if (previous && previous.status === nextStatus) {
                    connection.state = { status: nextStatus };
                    return;
                }
                connection.state = { status: nextStatus };
                connection.emit('stateChange', previous, connection.state);
                connection.emit(nextStatus, previous, connection.state);
            };

            const speaking = new EventEmitter();
            const streams = new Map();
            const receiver = {
                speaking,
                subscriptions: streams,
                streams,
                subscribeCount: 0,
                subscribe: (userId, subscribeOptions) => {
                    receiver.subscribeCount += 1;
                    const id = String(userId);
                    const stream = new PassThrough();
                    stream.userId = id;
                    stream.options = subscribeOptions || null;
                    stream.ended = false;
                    streams.set(id, stream);
                    stream.once('close', () => {
                        if (streams.get(id) === stream) streams.delete(id);
                    });
                    return stream;
                }
            };
            connection.receiver = receiver;
            connection.emitSpeaking = (userId) => speaking.emit('start', String(userId));
            connection.subscribe = (player) => {
                const record = { connection, player, unsubscribed: false };
                subscriptions.push(record);
                if (player && typeof player === 'object') player.connection = connection;
                return {
                    unsubscribe: () => {
                        if (record.unsubscribed) return;
                        record.unsubscribed = true;
                    }
                };
            };

            connection.destroy = () => {
                if (connection.destroyed) return;
                const previous = connection.state;
                connection.destroyed = true;
                connection.state = { status: 'destroyed' };
                if (groupMap.get(guildKey) === connection) groupMap.delete(guildKey);
                for (const stream of [...streams.values()]) {
                    try { stream.destroy(); } catch (error) { /* ignore */ }
                }
                if (!previous || previous.status !== 'destroyed') {
                    connection.emit('stateChange', previous, connection.state);
                }
                connection.emit('destroyed');
            };
            groupMap.set(guildKey, connection);
            connections.push(connection);
            return connection;
        },
        getVoiceConnection: (guildId, group = 'default') => {
            const groupMap = connectionsByGroup.get(String(group));
            if (!groupMap) return null;
            const connection = groupMap.get(String(guildId)) || null;
            return connection && !connection.destroyed ? connection : null;
        },
        getVoiceConnections: (group = 'default') => connectionsByGroup.get(String(group)) || new Map()
    };

    function finishPlayback(index = players.length - 1) {
        const player = index < 0 ? players[players.length - 1] : players[index];
        if (player) player.finish();
        return player;
    }

    function finishAllPlayback() {
        for (const player of [...players]) player.finish();
    }

    function setDefaultStatus(nextStatus) {
        defaultStatus = nextStatus;
    }

    return {
        library,
        connections,
        joinCalls,
        players,
        resources,
        subscriptions,
        finishPlayback,
        finishAllPlayback,
        setDefaultStatus
    };
}

module.exports = {
    FakeDiscordClient,
    createFakeFactory,
    createFakeVoiceLibrary,
    buildFakeGuild,
    getFakeGuild,
    getFakeChannel,
    ensureVoiceMember,
    addMemberToFakeChannel,
    removeMemberFromFakeChannel,
    simulateVoiceState,
    getVoiceMuteCalls,
    waitFor,
    sleep
};
