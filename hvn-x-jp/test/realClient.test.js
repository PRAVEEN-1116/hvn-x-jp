'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Client, GatewayIntentBits, Events, ActivityType, version } = require('discord.js');

const { createDiscordClient, BOT_INTENTS } = require('../src/discordFactory');
const { ACTIVITY_TYPES } = require('../src/presence');

test('discord.js is installed and is the official v14 client library', () => {
    assert.match(version, /^14\./);
    assert.equal(typeof Client, 'function');
    assert.equal(ActivityType.Playing, ACTIVITY_TYPES.playing);
    assert.equal(ActivityType.Listening, ACTIVITY_TYPES.listening);
    assert.equal(ActivityType.Watching, ACTIVITY_TYPES.watching);
    assert.equal(ActivityType.Competing, ACTIVITY_TYPES.competing);
});

test('createDiscordClient returns an official discord.js Client with minimal non-privileged intents', async () => {
    const client = createDiscordClient();

    try {
        assert.ok(client instanceof Client);
        assert.equal(client.isReady(), false);

        // Only Guilds + GuildVoiceStates: no privileged intents are requested.
        assert.deepEqual([...BOT_INTENTS].sort((a, b) => a - b), [
            GatewayIntentBits.Guilds,
            GatewayIntentBits.GuildVoiceStates
        ].sort((a, b) => a - b));

        assert.equal(client.options.intents.has(GatewayIntentBits.Guilds), true);
        assert.equal(client.options.intents.has(GatewayIntentBits.GuildVoiceStates), true);
        assert.equal(client.options.intents.has(GatewayIntentBits.GuildMembers), false);
        assert.equal(client.options.intents.has(GatewayIntentBits.GuildPresences), false);
        assert.equal(client.options.intents.has(GatewayIntentBits.MessageContent), false);
        assert.equal(client.options.intents.has(GatewayIntentBits.DirectMessages), false);

        // Official bot authentication entry points provided by discord.js.
        assert.equal(typeof client.login, 'function');
        assert.equal(typeof client.destroy, 'function');
        assert.equal(client.token, null);
    } finally {
        await client.destroy();
    }
});

test('every client event used by BotInstance exists in this discord.js version', () => {
    const required = [
        ['ClientReady', 'clientReady'],
        ['Error', 'error'],
        ['Warn', 'warn'],
        ['ShardDisconnect', 'shardDisconnect'],
        ['ShardReconnecting', 'shardReconnecting'],
        ['ShardResume', 'shardResume'],
        ['ShardError', 'shardError'],
        ['Invalidated', 'invalidated']
    ];

    for (const [key, expected] of required) {
        assert.equal(Events[key], expected, `Events.${key}`);
    }
});
