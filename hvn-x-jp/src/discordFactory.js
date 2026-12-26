'use strict';

const { Client, GatewayIntentBits } = require('discord.js');

/**
 * Official Discord bot client factory (discord.js).
 *
 * Uses only non-privileged gateway intents. No self-bot / user-token
 * authentication exists anywhere in this project.
 */
const BOT_INTENTS = Object.freeze([
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildVoiceStates
]);

function createDiscordClient() {
    return new Client({ intents: [...BOT_INTENTS] });
}

module.exports = {
    BOT_INTENTS,
    createDiscordClient
};
