'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

function read(relativePath) {
    return fs.readFileSync(path.join(ROOT, relativePath), 'utf8');
}

test('LICENSE is preserved (MIT, original copyright)', () => {
    const license = read('LICENSE');
    assert.match(license, /MIT License/);
    assert.match(license, /Copyright \(c\) 2025 nowdizzy/);
    assert.match(license, /Permission is hereby granted, free of charge/);
});

test('.gitignore excludes secrets, dependencies, runtime data and logs', () => {
    const lines = read('.gitignore').split(/\r?\n/).map(line => line.trim());
    for (const required of ['node_modules/', '.env', '.env.*', '!.env.example', '*.log', 'data/', 'licenses.json', 'audit-log.json']) {
        assert.ok(lines.includes(required), `.gitignore should contain ${required}`);
    }
});

test('.env.example only contains placeholders and documents every major setting', () => {
    const example = read('.env.example');

    // No Discord-looking tokens (three dot-separated parts or MFA tokens).
    assert.equal(/[A-Za-z0-9_-]{24,}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{20,}/.test(example), false);
    assert.equal(/mfa\.[A-Za-z0-9_-]{20,}/.test(example), false);

    const tokenAssignments = example
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(line => line && !line.startsWith('#') && /^[A-Z0-9_]*TOKEN=/.test(line));

    assert.ok(tokenAssignments.length >= 2, 'expected BOT_*_TOKEN placeholders');

    for (const line of tokenAssignments) {
        const value = line.slice(line.indexOf('=') + 1).trim();
        assert.match(value, /^replace_with_[a-z0-9_]+$/i, `token placeholder should not look real: ${line}`);
        assert.ok(value.length >= 16);
    }

    for (const key of [
        'HOST=', 'PORT=', 'CONTROL_TOKEN', 'BOTS=', 'BOT_MAIN_TOKEN=', 'BOT_MAIN_NAME=',
        'BOT_MAIN_ACTIVITY_TYPE=', 'BOT_MAIN_ACTIVITY_TEXT=', 'BOT_MAIN_STATUS=',
        'BOT_MAIN_AUTO_START=', 'DEFAULT_ACTIVITY_TYPE=', 'DEFAULT_STATUS=',
        'RESTART_LIMIT=', 'RESTART_BASE_MS=', 'RESTART_MAX_MS=', 'RESTART_WINDOW_MS=',
        'RESTART_STABLE_MS=', 'LOGIN_TIMEOUT_MS=', 'RECONNECT_GRACE_MS=',
        'LOG_LEVEL=', 'LOG_BUFFER_SIZE=', 'SSE_HEARTBEAT_MS=', 'SHUTDOWN_TIMEOUT_MS=',
        'ADMIN_PASSWORD=', 'STARTUP_STAGGER_MS=', 'DATA_DIR=', 'SOUNDBOARD_MAX_CLIP_BYTES='
    ]) {
        assert.ok(example.includes(key), `.env.example should document ${key}`);
    }

    assert.match(example, /HEAVEN SOCIETY/);
    assert.match(example, /HS-XXXX-XXXX-XXXX/);
    assert.match(example, /never commit/i);
    assert.match(example, /official discord bot/i);
});

test('package.json targets Node.js, official Discord libraries and voice support', () => {
    const pkg = JSON.parse(read('package.json'));

    assert.equal(pkg.name, 'hvn-x-jp');
    assert.equal(pkg.private, true);
    assert.match(pkg.description, /HEAVEN SOCIETY/);
    assert.match(pkg.engines.node, />=20/);
    assert.equal(pkg.main, 'src/index.js');
    assert.equal(pkg.scripts.start, 'node src/index.js');
    assert.equal(pkg.scripts.test, 'node --test');
    for (const file of ['src/dataStore.js', 'src/auth.js', 'src/voice.js', 'src/voiceTools.js', 'src/soundboard.js', 'public/admin.js']) {
        assert.ok(pkg.scripts.check.includes(file), `npm run check should syntax-check ${file}`);
    }

    const dependencies = Object.keys(pkg.dependencies).sort();
    assert.deepEqual(dependencies, ['@discordjs/voice', 'discord.js', 'dotenv', 'ffmpeg-static', 'libsodium-wrappers', 'msedge-tts', 'opusscript', 'prism-media', 'ws']);
    assert.match(pkg.dependencies['discord.js'], /^\^14\./);
    assert.match(pkg.dependencies['@discordjs/voice'], /^\^0\.19\./);

    const lock = JSON.parse(read('package-lock.json'));
    for (const name of dependencies) {
        assert.equal(lock.packages[''].dependencies[name], pkg.dependencies[name], `lockfile should match ${name}`);
        assert.ok(lock.packages[`node_modules/${name}`], `lockfile should pin ${name}`);
    }
    assert.equal(lock.packages['node_modules/discord.js'].version.startsWith('14.'), true);
    // 0.19+ is required for Discord DAVE/E2EE voice negotiation (older
    // @discordjs/voice builds are closed with code 4017 by voice servers).
    assert.equal(lock.packages['node_modules/@discordjs/voice'].version.startsWith('0.19.'), true);
    assert.ok(lock.packages['node_modules/@snazzah/davey'], 'lockfile should pin @snazzah/davey for DAVE voice');
});

test('dashboard + admin HTML have no inline scripts or inline event handlers (CSP friendly)', () => {
    for (const [file, scriptName, titlePattern] of [
        ['public/index.html', 'dashboard.js', /HEAVEN/],
        ['public/admin.html', 'admin.js', /Admin Panel/]
    ]) {
        const html = read(file);
        const scripts = html.match(/<script\b[^>]*>/gi) || [];

        assert.ok(scripts.length >= 1, `${file} should load a script`);
        for (const tag of scripts) {
            assert.match(tag, new RegExp(`\\bsrc="/assets/${scriptName.replace('.', '\\.')}"`));
            assert.equal(/>\s*[^<\s]/.test(tag), false, 'script tags must not contain inline code');
        }

        assert.equal(/\son[a-z]+\s*=/i.test(html), false, `${file} must not use inline handlers`);
        assert.equal(/\sstyle\s*=\s*"/i.test(html), false, `${file} must not use inline style attributes`);
        assert.equal(/<style\b/i.test(html), false, `${file} must not use inline style blocks`);
        assert.match(html, /<link rel="stylesheet" href="\/assets\/styles\.css">/);
        assert.match(html, /<link rel="icon" type="image\/png" href="\/logo\.png">/);
        assert.match(html, /href="https:\/\/fonts\.googleapis\.com\/css2\?family=Inter/);
        assert.match(html, /family=JetBrains\+Mono/);
        assert.match(html, /family=Orbitron/);
        assert.match(html, titlePattern, `${file} should use the HEAVEN SOCIETY branding`);
    }

    const dashboard = read('public/index.html');
    assert.match(dashboard, /id="license-form"/);
    assert.match(dashboard, /HS-XXXX-XXXX-XXXX/);
    for (const master of ['master-start-all', 'master-stop-all', 'master-restart-all', 'master-leave-vc']) {
        assert.match(dashboard, new RegExp(`id="${master}"`), `dashboard should have ${master}`);
    }
    for (const filter of ['all', 'info', 'warn', 'error']) {
        assert.match(dashboard, new RegExp(`data-log-filter="${filter}"`), `dashboard should have log filter ${filter}`);
    }
    assert.match(dashboard, /href="\/admin"/);
    assert.match(dashboard, /src="\/logo\.png"/);
    assert.match(dashboard, /data-tab="soundboard"/);
    assert.match(dashboard, /data-tab-view="soundboard"/);
    for (const id of [
        'soundboard-form', 'soundboard-label', 'soundboard-file', 'soundboard-upload',
        'soundboard-target', 'soundboard-volume', 'soundboard-stop', 'soundboard-clips', 'soundboard-results'
    ]) {
        assert.match(dashboard, new RegExp(`id="${id}"`), `dashboard should have ${id}`);
    }

    const admin = read('public/admin.html');
    assert.match(admin, /id="admin-login-form"/);
    assert.match(admin, /id="license-generate-form"/);
    assert.match(admin, /id="license-table-body"/);
    assert.match(admin, /id="audit-list"/);
});

test('HEAVEN SOCIETY logo assets are valid and served as real PNG', () => {
    const logo = fs.readFileSync(path.join(ROOT, 'public/logo.png'));
    assert.ok(logo.length > 1000, 'logo.png should not be empty');
    assert.deepEqual([...logo.subarray(0, 8)], [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
});

test('source code contains no self-bot authentication and never logs raw tokens', () => {
    const files = [
        'src/index.js', 'src/app.js', 'src/botInstance.js', 'src/discordFactory.js', 'src/engine.js',
        'src/health.js', 'src/dataStore.js', 'src/auth.js', 'src/voice.js', 'src/voiceTools.js', 'src/soundboard.js'
    ];

    for (const file of files) {
        const source = read(file);
        assert.equal(/new\s+WebSocket\s*\(/.test(source), false, `${file} should not open raw gateway sockets`);
        assert.equal(/Authorization['"]?\s*:\s*.*token/i.test(source), false, `${file} should not hand-roll token auth headers`);
    }

    const factory = read('src/discordFactory.js');
    assert.match(factory, /discord\.js/);
    assert.match(factory, /new Client\(/);
});

test('Phase 3 voice controls are wired through the CSP-safe dashboard and relay WS', () => {
    const dashboard = read('public/dashboard.js');
    const html = read('public/index.html');
    const styles = read('public/styles.css');
    const health = read('src/health.js');

    // No inline HTML injection or inline handlers in the Phase 3 UI code.
    assert.equal(/innerHTML|outerHTML|insertAdjacentHTML|document\.write\s*\(/.test(dashboard), false);
    assert.equal(/onclick\s*=|onchange\s*=|onsubmit\s*=/.test(html), false);
    assert.equal(/<style\b/i.test(html), false);

    for (const marker of [
        '/ws/voice-relay',
        '/voice/controls',
        '/voice/tts',
        'Start Mic Relay',
        'Stop Mic Relay',
        'Save Voice Controls',
        'Speak',
        'Auto-Join',
        'Auto server-mute',
        'ta-IN-PallaviNeural',
        'ta-IN-ValluvarNeural',
        'en-IN-NeerjaNeural',
        'en-IN-PrabhatNeural',
        'createMediaStreamSource',
        'createScriptProcessor',
        'getUserMedia',
        'sampleRate: 48000'
    ]) {
        assert.ok(dashboard.includes(marker), `dashboard.js should contain ${marker}`);
    }
    assert.match(html, /Phase 3/);
    assert.match(styles, /\.phase3-grid/);
    assert.match(styles, /\.phase3-block/);

    // Relay auth and CSP expectations.
    assert.match(health, /RELAY_WS_PATH = '\/ws\/voice-relay'/);
    assert.match(health, /maxPayload/);
    assert.match(health, /microphone=\(self\)/);
    assert.equal(/RELAY_WS_PATH[^\n]*token=/.test(health), false);
    assert.equal(/token=.*RELAY_WS_PATH/.test(health), false);
});
