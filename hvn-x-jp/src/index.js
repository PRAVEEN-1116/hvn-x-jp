'use strict';

require('dotenv').config({ quiet: true });

const { createApp } = require('./app');
const { createDiscordClient } = require('./discordFactory');

async function main() {
    let app;

    try {
        app = createApp({
            env: process.env,
            createClient: createDiscordClient
        });
    } catch (error) {
        const message = error && error.message ? error.message : String(error);
        if (error && error.name === 'ConfigError') {
            console.error(`Configuration error: ${message}`);
        } else {
            console.error(`Failed to initialize: ${message}`);
        }
        process.exitCode = 1;
        return null;
    }

    const { logger } = app;

    // A failure inside one bot must never take down the whole engine.
    // Bot event handlers catch their own errors first; these are last-resort
    // guards for anything thrown elsewhere in the process.
    process.on('uncaughtException', (error) => {
        logger.error('Uncaught exception (process kept alive)', { error });
    });
    process.on('unhandledRejection', (reason) => {
        logger.error('Unhandled promise rejection (process kept alive)', { error: reason });
    });

    let shuttingDown = false;

    const shutdown = async (signal) => {
        if (shuttingDown) return;
        shuttingDown = true;

        logger.info('Shutdown requested', { signal });

        const force = setTimeout(() => {
            logger.warn('Forced shutdown after timeout');
            process.exit(0);
        }, app.config.shutdownTimeoutMs);
        if (typeof force.unref === 'function') force.unref();

        try {
            await app.stop();
            logger.info('Shutdown complete');
            clearTimeout(force);
            process.exit(0);
        } catch (error) {
            logger.error('Error during shutdown', { error });
            clearTimeout(force);
            process.exit(1);
        }
    };

    process.on('SIGINT', () => { shutdown('SIGINT'); });
    process.on('SIGTERM', () => { shutdown('SIGTERM'); });

    try {
        await app.start();
    } catch (error) {
        if (error && (error.code === 'EADDRINUSE' || error.code === 'EACCES')) {
            logger.error('Could not start health server', { error });
        } else {
            logger.error('Failed to start application', { error });
        }
        process.exitCode = 1;
        return null;
    }

    return app;
}

if (require.main === module) {
    main().catch(error => {
        console.error('Fatal startup error:', error && error.message ? error.message : String(error));
        process.exitCode = 1;
    });
}

module.exports = { main };
