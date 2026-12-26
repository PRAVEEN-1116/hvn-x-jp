'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');

const {
    AUTO_MUTE_REASON,
    DEFAULT_SENSITIVITY,
    DEFAULT_TTS_VOICE,
    DEFAULT_VOICE_CONTROLS,
    LOUDNESS_THRESHOLDS,
    LoudnessAnalyzer,
    MUTE_SENSITIVITIES,
    SUSTAIN_MS,
    TTS_OUTPUT_FORMAT,
    TTS_VOICE_IDS,
    TTS_VOICES,
    TtsService,
    VoiceControlError,
    analyzePcm16le,
    escapeSsmlText,
    normalizeVoiceControls,
    validateTtsRequest,
    validateVoiceControlsPatch
} = require('../src/voiceTools');
const { BotSettingsStore } = require('../src/dataStore');
const { createLogger } = require('../src/logger');

function tempDir(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hvn-voicetools-'));
    t.after(() => {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (error) { /* ignore */ }
    });
    return dir;
}

function makePcm(samples) {
    const int16 = new Int16Array(samples.length);
    for (let i = 0; i < samples.length; i += 1) int16[i] = samples[i];
    return Buffer.from(int16.buffer, int16.byteOffset, int16.byteLength);
}

function constantPcm(value, sampleCount = 960) {
    return makePcm(new Array(sampleCount).fill(value));
}

// ---------------------------------------------------------------------------
// Voice control settings validation
// ---------------------------------------------------------------------------

test('voice control defaults and normalization are defensive', () => {
    assert.equal(DEFAULT_SENSITIVITY, 'medium');
    assert.equal(AUTO_MUTE_REASON, 'Auto-muted: Loud mic / bass / echo detected');
    assert.deepEqual(MUTE_SENSITIVITIES, ['low', 'medium', 'high']);
    assert.deepEqual(JSON.parse(JSON.stringify(DEFAULT_VOICE_CONTROLS)), {
        autoJoin: { enabled: false, guildId: null },
        autoMute: { enabled: false, sensitivity: 'medium' }
    });

    for (const junk of [null, undefined, 42, 'yes', [], {}]) {
        assert.deepEqual(normalizeVoiceControls(junk), {
            autoJoin: { enabled: false, guildId: null },
            autoMute: { enabled: false, sensitivity: 'medium' }
        });
    }

    assert.deepEqual(normalizeVoiceControls({
        autoJoin: { enabled: true, guildId: 'not-numeric' },
        autoMute: { enabled: true, sensitivity: 'high' },
        ignored: true
    }), {
        autoJoin: { enabled: true, guildId: null },
        autoMute: { enabled: true, sensitivity: 'high' }
    });

    assert.deepEqual(normalizeVoiceControls({
        autoJoin: { enabled: 'yes', guildId: ' 100000000000000001 ' },
        autoMute: { enabled: 1, sensitivity: 'extreme' }
    }), {
        autoJoin: { enabled: false, guildId: '100000000000000001' },
        autoMute: { enabled: false, sensitivity: 'medium' }
    });
});

test('validateVoiceControlsPatch only accepts known, well-typed keys', () => {
    assert.deepEqual(validateVoiceControlsPatch({
        autoJoin: true,
        autoJoinGuildId: ' 123456789012345678 ',
        autoMute: false,
        sensitivity: 'low'
    }), {
        autoJoin: true,
        autoJoinGuildId: '123456789012345678',
        autoMute: false,
        sensitivity: 'low'
    });

    assert.deepEqual(validateVoiceControlsPatch({ autoJoinGuildId: null }), { autoJoinGuildId: null });
    assert.deepEqual(validateVoiceControlsPatch({ autoJoinGuildId: '   ' }), { autoJoinGuildId: null });

    const bad = [
        null,
        undefined,
        [],
        'x',
        {},
        { unknown: true },
        { autoJoin: 'yes' },
        { autoJoin: 1 },
        { autoMute: null },
        { sensitivity: 'extreme' },
        { sensitivity: 3 },
        { autoJoinGuildId: 'not-a-number' },
        { autoJoinGuildId: '123456789012345678901234567890' },
        { autoJoin: undefined }
    ];
    for (const patch of bad) {
        assert.throws(() => validateVoiceControlsPatch(patch), (error) => {
            assert.equal(error instanceof VoiceControlError, true);
            assert.equal(error.code, 'VALIDATION_ERROR');
            return true;
        }, `expected rejection for ${JSON.stringify(patch)}`);
    }
});

test('BotSettingsStore persists Phase 3 voice controls without changing saved voice backups', (t) => {
    const file = path.join(tempDir(t), 'bot-settings.json');
    const store = new BotSettingsStore({ file });

    assert.deepEqual(store.getVoiceControls('alpha'), {
        autoJoin: { enabled: false, guildId: null },
        autoMute: { enabled: false, sensitivity: 'medium' }
    });
    assert.deepEqual(store.listVoiceControls(), {});

    // Saving a Phase 2 voice backup must not add empty voiceControls keys.
    store.setBotVoice('alpha', { guildId: '100000000000000001', channelId: '200000000000000001' });
    let onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(onDisk.bots.alpha, { guildId: '100000000000000001', channelId: '200000000000000001' });
    assert.equal(onDisk.voiceControls, undefined);

    // Non-default controls are persisted per bot.
    const saved = store.setVoiceControls('ALPHA', {
        autoJoin: { enabled: true, guildId: '100000000000000001' },
        autoMute: { enabled: true, sensitivity: 'high' }
    });
    assert.deepEqual(saved, {
        autoJoin: { enabled: true, guildId: '100000000000000001' },
        autoMute: { enabled: true, sensitivity: 'high' }
    });
    assert.deepEqual(store.getBotVoice('alpha'), { guildId: '100000000000000001', channelId: '200000000000000001' });

    const reloaded = new BotSettingsStore({ file });
    assert.deepEqual(reloaded.getBotVoice('alpha'), { guildId: '100000000000000001', channelId: '200000000000000001' });
    assert.deepEqual(reloaded.getVoiceControls('alpha'), saved);
    assert.deepEqual(reloaded.listVoiceControls(), { alpha: saved });

    onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(onDisk.bots.alpha, { guildId: '100000000000000001', channelId: '200000000000000001' });
    assert.deepEqual(onDisk.voiceControls.alpha, saved);

    // Returning to defaults drops the entry entirely.
    reloaded.setVoiceControls('alpha', DEFAULT_VOICE_CONTROLS);
    assert.deepEqual(reloaded.listVoiceControls(), {});
    onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(onDisk.voiceControls, undefined);
    assert.deepEqual(new BotSettingsStore({ file }).getVoiceControls('alpha'), {
        autoJoin: { enabled: false, guildId: null },
        autoMute: { enabled: false, sensitivity: 'medium' }
    });
});

// ---------------------------------------------------------------------------
// Loud-mic / bass / echo detector
// ---------------------------------------------------------------------------

test('analyzePcm16le measures RMS, peak and clipping for s16le PCM', () => {
    assert.deepEqual(analyzePcm16le(null), {
        samples: 0, rms: 0, peak: 0, peakNormalized: 0, clippedSamples: 0, clipRatio: 0
    });
    assert.equal(analyzePcm16le(Buffer.alloc(1)).samples, 0);

    const silence = analyzePcm16le(constantPcm(0, 100));
    assert.equal(silence.samples, 100);
    assert.equal(silence.rms, 0);
    assert.equal(silence.peak, 0);
    assert.equal(silence.clipRatio, 0);

    const halfScale = analyzePcm16le(constantPcm(-16384, 100));
    assert.ok(Math.abs(halfScale.rms - 0.5) < 0.001);
    assert.equal(halfScale.peak, 16384);
    assert.equal(halfScale.clippedSamples, 0);

    const hottest = analyzePcm16le(constantPcm(-32768, 50));
    assert.equal(hottest.peak, 32768);
    assert.equal(hottest.rms, 1);
    assert.equal(hottest.clippedSamples, 50);
    assert.equal(hottest.clipRatio, 1);

    // 10% clipped samples, rest silence.
    const sparse = new Array(100).fill(0);
    for (let i = 0; i < 10; i += 1) sparse[i] = 32767;
    const sparseStats = analyzePcm16le(makePcm(sparse));
    assert.equal(sparseStats.clippedSamples, 10);
    assert.ok(Math.abs(sparseStats.clipRatio - 0.1) < 1e-9);
});

test('LoudnessAnalyzer requires sustained loud audio and triggers only once', () => {
    const analyzer = new LoudnessAnalyzer({ sensitivity: 'medium' });
    const loud = constantPcm(20000); // rms ~0.61 > medium threshold (0.28)

    assert.equal(analyzer.ingest(loud, 0).shouldMute, false);
    assert.equal(analyzer.ingest(loud, 250).shouldMute, false);
    assert.equal(analyzer.ingest(loud, 500).shouldMute, false);
    assert.equal(analyzer.ingest(loud, 750).shouldMute, false);
    assert.equal(analyzer.ingest(loud, SUSTAIN_MS - 1).shouldMute, false);

    const fired = analyzer.ingest(loud, SUSTAIN_MS);
    assert.equal(fired.shouldMute, true);
    assert.equal(fired.loud, true);
    assert.equal(fired.sustainedMs, SUSTAIN_MS);
    assert.equal(fired.sensitivity, 'medium');

    // Never triggers a second time, even while still loud.
    assert.equal(analyzer.ingest(loud, SUSTAIN_MS + 100).shouldMute, false);
    assert.equal(analyzer.ingest(loud, SUSTAIN_MS + 2000).shouldMute, false);
});

test('LoudnessAnalyzer resets sustain on quiet audio, silence or chunk gaps > 250ms', () => {
    const analyzer = new LoudnessAnalyzer({ sensitivity: 'medium' });
    const loud = constantPcm(20000);
    const quiet = constantPcm(1000);

    // Quiet chunk breaks continuity.
    analyzer.ingest(loud, 0);
    analyzer.ingest(loud, 300);
    analyzer.ingest(quiet, 600);
    assert.equal(analyzer.lastResult.loud, false);
    assert.equal(analyzer.ingest(loud, 601).sustainedMs, 0);
    assert.equal(analyzer.ingest(loud, 850).sustainedMs, 249);
    analyzer.ingest(loud, 1100);
    analyzer.ingest(loud, 1350);
    assert.equal(analyzer.ingest(loud, 1600).shouldMute, false);
    assert.equal(analyzer.ingest(loud, 1601).shouldMute, true);

    // Gap > 250ms between loud chunks resets tracking.
    const gapAnalyzer = new LoudnessAnalyzer({ sensitivity: 'medium' });
    gapAnalyzer.ingest(loud, 0);
    gapAnalyzer.ingest(loud, 200);
    gapAnalyzer.ingest(loud, 500); // 300ms gap -> reset
    assert.equal(gapAnalyzer.lastResult.sustainedMs, 0);
    gapAnalyzer.ingest(loud, 700);
    gapAnalyzer.ingest(loud, 900);
    assert.equal(gapAnalyzer.lastResult.sustainedMs, 400);
    assert.equal(gapAnalyzer.ingest(loud, 1100).shouldMute, false);
    assert.equal(gapAnalyzer.ingest(loud, 1300).shouldMute, false);
    assert.equal(gapAnalyzer.lastResult.sustainedMs, 800);

    // A 250ms gap is tolerated (chunk arrival jitter).
    const jitter = new LoudnessAnalyzer({ sensitivity: 'medium' });
    for (let now = 0; now <= 1000; now += 250) jitter.ingest(loud, now);
    assert.equal(jitter.lastResult.sustainedMs, 1000);
    assert.equal(jitter.lastResult.shouldMute, true);
});

test('LoudnessAnalyzer sensitivity presets gate quiet vs clipped audio', () => {
    assert.deepEqual(LOUDNESS_THRESHOLDS.low, { rms: 0.45, clipRatio: 0.05 });
    assert.deepEqual(LOUDNESS_THRESHOLDS.medium, { rms: 0.28, clipRatio: 0.02 });
    assert.deepEqual(LOUDNESS_THRESHOLDS.high, { rms: 0.15, clipRatio: 0.005 });

    // 5000 / 32768 ~= 0.1526: loud only for high sensitivity.
    const moderate = constantPcm(5000);
    const medium = new LoudnessAnalyzer({ sensitivity: 'medium' });
    assert.equal(medium.ingest(moderate, 0).loud, false);
    const high = new LoudnessAnalyzer({ sensitivity: 'high' });
    assert.equal(high.ingest(moderate, 0).loud, true);
    for (let now = 250; now < SUSTAIN_MS; now += 250) {
        assert.equal(high.ingest(moderate, now).shouldMute, false);
    }
    assert.equal(high.ingest(moderate, SUSTAIN_MS).shouldMute, true);

    // 12000 / 32768 ~= 0.366: too quiet for low sensitivity.
    const strong = constantPcm(12000);
    assert.equal(new LoudnessAnalyzer({ sensitivity: 'low' }).ingest(strong, 0).loud, false);
    assert.equal(new LoudnessAnalyzer({ sensitivity: 'medium' }).ingest(strong, 0).loud, true);

    // Clipping triggers even on the strictest preset.
    const sparse = makePcm(new Array(100).fill(0).map((_, i) => (i < 8 ? 32767 : 0)));
    const lowClip = new LoudnessAnalyzer({ sensitivity: 'low' });
    assert.equal(lowClip.ingest(sparse, 0).loud, true);
    assert.equal(lowClip.ingest(sparse, 250).shouldMute, false);
    assert.equal(lowClip.ingest(sparse, 500).shouldMute, false);
    assert.equal(lowClip.ingest(sparse, 750).shouldMute, false);
    assert.equal(lowClip.ingest(sparse, 1000).shouldMute, true);
});

test('LoudnessAnalyzer setSensitivity switches thresholds and resets tracking only on change', () => {
    const analyzer = new LoudnessAnalyzer({ sensitivity: 'low' });
    const strong = constantPcm(12000); // loud on medium, not on low

    analyzer.ingest(strong, 0);
    assert.equal(analyzer.lastResult.loud, false);
    assert.equal(analyzer.setSensitivity('low'), false);
    assert.equal(analyzer.setSensitivity('nope'), false);

    assert.equal(analyzer.setSensitivity('medium'), true);
    assert.equal(analyzer.sensitivity, 'medium');
    assert.equal(analyzer.lastResult.loud, false, 'tracking is reset after switching');
    assert.equal(analyzer.ingest(strong, 100).sustainedMs, 0);
    assert.equal(analyzer.ingest(strong, 350).sustainedMs, 250);
    assert.equal(analyzer.ingest(strong, 600).sustainedMs, 500);
    assert.equal(analyzer.ingest(strong, 850).sustainedMs, 750);
    assert.equal(analyzer.ingest(strong, 1100).shouldMute, true);

    // Switching after a trigger allows detection again under the new preset.
    analyzer.setSensitivity('high');
    assert.equal(analyzer.ingest(strong, 1200).shouldMute, false);
    assert.equal(analyzer.ingest(strong, 1450).shouldMute, false);
    assert.equal(analyzer.ingest(strong, 1700).shouldMute, false);
    assert.equal(analyzer.ingest(strong, 1950).shouldMute, false);
    assert.equal(analyzer.ingest(strong, 2200).shouldMute, true);
});

// ---------------------------------------------------------------------------
// Manual TTS
// ---------------------------------------------------------------------------

test('TTS voice catalog and request validation', () => {
    assert.deepEqual(TTS_VOICE_IDS, [
        'ta-IN-PallaviNeural',
        'ta-IN-ValluvarNeural',
        'en-IN-NeerjaNeural',
        'en-IN-PrabhatNeural'
    ]);
    assert.equal(DEFAULT_TTS_VOICE, 'ta-IN-PallaviNeural');
    assert.equal(TTS_OUTPUT_FORMAT, 'audio-24khz-48kbitrate-mono-mp3');
    assert.equal(TTS_VOICES.length, 4);
    for (const voice of TTS_VOICES) {
        assert.equal(typeof voice.label, 'string');
        assert.ok(voice.label.length > 0);
        assert.ok(['ta-IN', 'en-IN'].includes(voice.locale));
    }

    assert.deepEqual(validateTtsRequest({ text: '  Hello\u0000 world \n ' }), {
        text: 'Hello world',
        voice: DEFAULT_TTS_VOICE
    });
    assert.deepEqual(validateTtsRequest({ text: 'Vanakkam', voice: 'en-IN-NeerjaNeural' }), {
        text: 'Vanakkam',
        voice: 'en-IN-NeerjaNeural'
    });
    assert.equal(validateTtsRequest({ text: 'x'.repeat(500) }).text.length, 500);

    const bad = [
        null,
        [],
        'text',
        {},
        { text: 42 },
        { text: '   ' },
        { text: '\u0001\u0002' },
        { text: 'x'.repeat(501) },
        { text: 'hi', voice: 'fr-FR-DeniseNeural' },
        { text: 'hi', voice: 123 }
    ];
    for (const body of bad) {
        assert.throws(() => validateTtsRequest(body), (error) => {
            assert.equal(error instanceof VoiceControlError, true);
            assert.equal(error.code, 'VALIDATION_ERROR');
            return true;
        });
    }
});

test('escapeSsmlText escapes XML-sensitive characters', () => {
    assert.equal(escapeSsmlText('A & B <C> "D" \'E\''), 'A &amp; B &lt;C&gt; "D" \'E\'');
});

function makeFakeTtsFactory() {
    const calls = [];
    const factory = (options) => {
        const instance = {
            options,
            metadata: null,
            text: null,
            closed: false,
            stream: new PassThrough(),
            failSetMetadata: null,
            failToStream: null,
            async setMetadata(voice, format) {
                if (instance.failSetMetadata) throw instance.failSetMetadata;
                instance.metadata = { voice, format };
            },
            async toStream(text) {
                if (instance.failToStream) throw instance.failToStream;
                instance.text = text;
                return { audioStream: instance.stream, metadataStream: new PassThrough() };
            },
            close() {
                instance.closed = true;
            }
        };
        calls.push(instance);
        return instance;
    };
    return { factory, calls };
}

test('TtsService synthesizes escaped text, closes its socket and wraps failures', async () => {
    const logger = createLogger({ silent: true });
    const { factory, calls } = makeFakeTtsFactory();
    const service = new TtsService({ logger, ttsFactory: factory, connectionTimeoutMs: 1234, synthesisTimeoutMs: 4321 });

    // Invalid requests never touch the TTS engine.
    await assert.rejects(() => service.synthesize({ text: '' }), error => error.code === 'VALIDATION_ERROR');
    assert.equal(calls.length, 0);

    const result = await service.synthesize({ text: 'Tom & Jerry <3', voice: 'en-IN-PrabhatNeural' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].options.connectionTimeoutMs, 1234);
    assert.equal(calls[0].options.synthesisTimeoutMs, 4321);
    assert.deepEqual(calls[0].metadata, { voice: 'en-IN-PrabhatNeural', format: TTS_OUTPUT_FORMAT });
    assert.equal(calls[0].text, 'Tom &amp; Jerry &lt;3');
    assert.equal(result.voice, 'en-IN-PrabhatNeural');
    assert.equal(result.text, 'Tom & Jerry <3');
    assert.equal(result.format, 'audio/mpeg');
    assert.equal(result.audioStream, calls[0].stream);
    assert.equal(calls[0].closed, false);

    // Consuming and ending the audio stream releases the Edge TTS socket.
    result.audioStream.resume();
    result.audioStream.end();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls[0].closed, true);
    result.close();
    assert.equal(calls[0].closed, true);

    // Default voice is applied and missing close() is tolerated.
    const minimalFactory = () => ({
        async setMetadata() {},
        async toStream() {
            return { audioStream: new PassThrough() };
        }
    });
    const minimal = await new TtsService({ logger, ttsFactory: minimalFactory }).synthesize({ text: 'ok' });
    assert.equal(minimal.voice, DEFAULT_TTS_VOICE);
    minimal.close();

    // Engine errors become TTS_ERROR (HTTP 502) and close the socket.
    const failing = makeFakeTtsFactory();
    const brokenFactory = (options) => {
        const instance = failing.factory(options);
        instance.failToStream = new Error('edge unreachable');
        return instance;
    };
    const serviceFail = new TtsService({ logger, ttsFactory: brokenFactory });
    await assert.rejects(() => serviceFail.synthesize({ text: 'hello' }), (error) => {
        assert.equal(error instanceof VoiceControlError, true);
        assert.equal(error.code, 'TTS_ERROR');
        assert.equal(error.statusCode, 502);
        assert.match(error.message, /Text-to-speech failed: edge unreachable/);
        return true;
    });
    const lastCall = failing.calls[failing.calls.length - 1];
    assert.equal(lastCall.closed, true);

    // Malformed engine result also maps to TTS_ERROR.
    const emptyFactory = () => ({
        async setMetadata() {},
        async toStream() { return {}; }
    });
    await assert.rejects(() => new TtsService({ logger, ttsFactory: emptyFactory }).synthesize({ text: 'x' }), error => {
        assert.equal(error.code, 'TTS_ERROR');
        assert.equal(error.statusCode, 502);
        return true;
    });
});
