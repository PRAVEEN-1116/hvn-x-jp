const http = require('http');

const PORT = Number(process.env.PORT) || 3000;

const stats = {
    startedAt: new Date().toISOString(),
    rounds: 0,
    lastRoundAt: null,
    activeGame: [],
    accounts: []
};

function snapshot() {
    return {
        status: 'ok',
        uptime: Math.floor(process.uptime()),
        startedAt: stats.startedAt,
        rotation: {
            rounds: stats.rounds,
            lastRoundAt: stats.lastRoundAt,
            activeGame: stats.activeGame
        },
        accounts: stats.accounts
    };
}

const server = http.createServer((req, res) => {
    if (req.url === '/' || req.url === '/health' || req.url === '/status') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(snapshot()));
        return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
});

server.on('error', (error) => {
    console.error(`Health server error: ${error.message}`);
});

server.listen(PORT, '0.0.0.0', () => {
    console.log(`🌐 Health server listening on 0.0.0.0:${PORT}`);
});

module.exports = { server, stats };
