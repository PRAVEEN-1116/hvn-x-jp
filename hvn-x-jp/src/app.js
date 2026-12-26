'use strict';

const path = require('node:path');
const { loadConfig, buildDynamicBotConfig } = require('./config');
const { createLogger } = require('./logger');
const { MultiBotEngine } = require('./engine');
const { HealthServer } = require('./health');
const { createDiscordClient } = require('./discordFactory');
const { LicenseStore, AuditLog, BotSettingsStore, DynamicBotStore } = require('./dataStore');
const { SoundboardStore } = require('./soundboard');
const { AuthService } = require('./auth');

/**
 * Wires config, logger, JSON stores, engine, auth and health server together.
 * Kept separate from index.js so integration tests can inject a fake Discord
 * client factory and capture output without touching real tokens or the network.
 */
function createApp({
    env = process.env,
    createClient = createDiscordClient,
    voiceLibrary = null,
    ttsFactory = null,
    ttsService = null,
    audioDecoderFactory = null,
    stdout = process.stdout,
    stderr = process.stderr
} = {}) {
    const config = loadConfig(env);
    const logger = createLogger({
        level: config.logLevel,
        bufferSize: config.logBufferSize,
        secrets: config.secrets,
        stdout,
        stderr
    });

    const dataDir = config.dataDir;
    const licenses = new LicenseStore({ file: path.join(dataDir, 'licenses.json') });
    const audit = new AuditLog({ file: path.join(dataDir, 'audit-log.json') });
    const botSettings = new BotSettingsStore({ file: path.join(dataDir, 'bot-settings.json') });
    const dynamicBots = new DynamicBotStore({ file: path.join(dataDir, 'bots.json') });
    const soundboard = new SoundboardStore({
        file: path.join(dataDir, 'soundboard.json'),
        dir: path.join(dataDir, 'soundboard'),
        maxBytes: config.soundboardMaxClipBytes
    });
    const auth = new AuthService({
        config,
        licenses,
        audit,
        logger,
        sessionsFile: path.join(dataDir, 'sessions.json')
    });

    const engine = new MultiBotEngine({
        bots: config.bots,
        logger,
        createClient,
        startupStaggerMs: config.startupStaggerMs,
        voiceLibrary,
        botSettings,
        ttsFactory,
        ttsService,
        audioDecoderFactory
    });

    // Load dynamically added bots persisted in data/bots.json (admin Add Bot).
    for (const record of dynamicBots.listPublic()) {
        const full = dynamicBots.get(record.id);
        if (!full) continue;
        try {
            let dynamicConfig;
            try {
                dynamicConfig = buildDynamicBotConfig(full, config);
            } catch (error) {
                logger.warn('Skipping invalid persisted dynamic bot', { bot: record.id, error: error.message });
                continue;
            }
            if (engine.hasBot(dynamicConfig.id)) {
                logger.warn('Skipping persisted dynamic bot because its id is already used by .env', { bot: dynamicConfig.id });
                continue;
            }
            const tokenOwner = engine.findBotByToken(dynamicConfig.token);
            if (tokenOwner) {
                logger.warn('Skipping persisted dynamic bot because its token is already in use', { bot: dynamicConfig.id });
                continue;
            }
            if (!botSettings.hasVoiceControls(dynamicConfig.id)) {
                botSettings.setVoiceControls(dynamicConfig.id, {
                    autoJoin: { enabled: Boolean(full.autoJoin), guildId: full.guildId || null },
                    autoMute: { enabled: Boolean(full.autoMute), sensitivity: full.sensitivity }
                });
            }
            logger.addSecret(dynamicConfig.token);
            engine.registerBot(dynamicConfig);
            logger.info('Loaded persisted dynamic bot', { bot: dynamicConfig.id, name: dynamicConfig.name });
        } catch (error) {
            logger.warn('Could not load persisted dynamic bot', { bot: record.id, error: error.message });
        }
    }

    const health = new HealthServer({ engine, logger, config, auth, dynamicBots, soundboard });

    let started = false;

    async function listen() {
        return health.listen();
    }

    async function startBots({ autoStartOnly = true } = {}) {
        return engine.startAll({ autoStartOnly });
    }

    /**
     * Starts the HTTP server first so health checks pass immediately, then
     * launches the bots in the background (staggered). Pass `{ awaitBots: true }`
     * to wait for all launches.
     */
    async function start({ awaitBots = false } = {}) {
        if (started) return appAPI;

        try {
            await listen();
        } catch (error) {
            started = false;
            throw error;
        }
        started = true;

        if (!engine.bots.size) {
            logger.warn('No bots configured. Set BOT_<ID>_TOKEN (and optional BOT_<ID>_* settings) in .env, or add a bot from Bot Manager as admin.');
        } else {
            logger.info('HEAVEN SOCIETY - Member VC Dashboard ready', {
                bots: [...engine.bots.keys()],
                health: '/health',
                dashboard: '/',
                admin: '/admin',
                adminPanel: config.hasAdminPassword ? 'password-protected' : 'disabled (set ADMIN_PASSWORD)',
                licenseLogin: true,
                startupStaggerMs: config.startupStaggerMs
            });
        }

        const launch = engine.startAll().catch(error => {
            logger.error('Bot startup failed unexpectedly', { error });
        });

        if (awaitBots) await launch;

        return appAPI;
    }

    async function stop() {
        await engine.stopAll();
        await health.close();
        started = false;
    }

    const appAPI = {
        config,
        logger,
        engine,
        health,
        licenses,
        audit,
        botSettings,
        dynamicBots,
        soundboard,
        auth,
        listen,
        startBots,
        start,
        stop,
        get port() {
            return health.port;
        },
        get url() {
            if (!health.port) return null;
            const host = health.host.includes(':') ? `[${health.host}]` : health.host;
            return `http://${host}:${health.port}`;
        }
    };

    return appAPI;
}

module.exports = { createApp };
