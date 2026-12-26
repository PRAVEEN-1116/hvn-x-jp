'use strict';

/**
 * Phase 3 voice-control helpers.
 *
 * This module is deliberately free of Discord / network side effects so the
 * loudness detector, settings validation and TTS wrapper can be unit tested.
 */

const SNOWFLAKE_PATTERN = /^\d{1,25}$/;
const MUTE_SENSITIVITIES = Object.freeze(['low', 'medium', 'high']);
const DEFAULT_SENSITIVITY = 'medium';
const AUTO_MUTE_REASON = 'Auto-muted: Loud mic / bass / echo detected';

const DEFAULT_VOICE_CONTROLS = Object.freeze({
    autoJoin: Object.freeze({ enabled: false, guildId: null }),
    autoMute: Object.freeze({ enabled: false, sensitivity: DEFAULT_SENSITIVITY })
});

const VOICE_CONTROL_PATCH_KEYS = Object.freeze([
    'autoJoin',
    'autoJoinGuildId',
    'autoMute',
    'sensitivity'
]);

class VoiceControlError extends Error {
    constructor(message, code = 'VALIDATION_ERROR') {
        super(message);
        this.name = 'VoiceControlError';
        this.code = code;
    }
}

function cleanGuildId(value) {
    if (value === null || value === undefined) return null;
    const text = String(value).trim();
    if (!text) return null;
    if (!SNOWFLAKE_PATTERN.test(text)) {
        throw new VoiceControlError('autoJoinGuildId must be a numeric Discord ID or null.');
    }
    return text;
}

function normalizeVoiceControls(raw) {
    const result = {
        autoJoin: { enabled: false, guildId: null },
        autoMute: { enabled: false, sensitivity: DEFAULT_SENSITIVITY }
    };
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return result;

    if (raw.autoJoin && typeof raw.autoJoin === 'object' && !Array.isArray(raw.autoJoin)) {
        result.autoJoin.enabled = raw.autoJoin.enabled === true;
        try {
            result.autoJoin.guildId = cleanGuildId(raw.autoJoin.guildId);
        } catch (error) {
            result.autoJoin.guildId = null;
        }
    }
    if (raw.autoMute && typeof raw.autoMute === 'object' && !Array.isArray(raw.autoMute)) {
        result.autoMute.enabled = raw.autoMute.enabled === true;
        if (MUTE_SENSITIVITIES.includes(raw.autoMute.sensitivity)) {
            result.autoMute.sensitivity = raw.autoMute.sensitivity;
        }
    }
    return result;
}

/** Validates a partial dashboard patch (returns only the provided keys). */
function validateVoiceControlsPatch(patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        throw new VoiceControlError('Request body must be a JSON object with voice control settings.');
    }

    const keys = Object.keys(patch);
    if (!keys.length) {
        throw new VoiceControlError('At least one voice control setting is required.');
    }
    for (const key of keys) {
        if (!VOICE_CONTROL_PATCH_KEYS.includes(key)) {
            throw new VoiceControlError(`Unknown voice control setting "${key}".`);
        }
        if (patch[key] === undefined) {
            throw new VoiceControlError(`Voice control setting "${key}" must not be undefined.`);
        }
    }

    const clean = {};
    if (Object.prototype.hasOwnProperty.call(patch, 'autoJoin')) {
        if (typeof patch.autoJoin !== 'boolean') {
            throw new VoiceControlError('autoJoin must be a boolean (true or false).');
        }
        clean.autoJoin = patch.autoJoin;
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'autoJoinGuildId')) {
        clean.autoJoinGuildId = cleanGuildId(patch.autoJoinGuildId);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'autoMute')) {
        if (typeof patch.autoMute !== 'boolean') {
            throw new VoiceControlError('autoMute must be a boolean (true or false).');
        }
        clean.autoMute = patch.autoMute;
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'sensitivity')) {
        if (typeof patch.sensitivity !== 'string' || !MUTE_SENSITIVITIES.includes(patch.sensitivity)) {
            throw new VoiceControlError(`sensitivity must be one of: ${MUTE_SENSITIVITIES.join(', ')}.`);
        }
        clean.sensitivity = patch.sensitivity;
    }
    return clean;
}

// ---------------------------------------------------------------------------
// Loud-mic / bass / echo detector
// ---------------------------------------------------------------------------

const CLIP_SAMPLE_LEVEL = 32700; // int16 samples at or above this are considered clipped
const SUSTAIN_MS = 1000;
const MAX_CHUNK_GAP_MS = 250;

/**
 * Sensitivity presets. Lower sensitivity requires louder audio; higher
 * sensitivity catches quieter/less clipped audio.
 */
const LOUDNESS_THRESHOLDS = Object.freeze({
    low: Object.freeze({ rms: 0.45, clipRatio: 0.05 }),
    medium: Object.freeze({ rms: 0.28, clipRatio: 0.02 }),
    high: Object.freeze({ rms: 0.15, clipRatio: 0.005 })
});

function analyzePcm16le(buffer) {
    if (!buffer || typeof buffer.length !== 'number') {
        return { samples: 0, rms: 0, peak: 0, peakNormalized: 0, clippedSamples: 0, clipRatio: 0 };
    }
    const totalSamples = Math.floor(buffer.length / 2);
    if (totalSamples <= 0) {
        return { samples: 0, rms: 0, peak: 0, peakNormalized: 0, clippedSamples: 0, clipRatio: 0 };
    }

    let sumSquares = 0;
    let peak = 0;
    let clippedSamples = 0;

    for (let i = 0; i + 1 < buffer.length; i += 2) {
        const sample = buffer.readInt16LE(i);
        const absolute = sample === -32768 ? 32768 : Math.abs(sample);
        if (absolute > peak) peak = absolute;
        if (absolute >= CLIP_SAMPLE_LEVEL) clippedSamples += 1;
        const normalized = sample / 32768;
        sumSquares += normalized * normalized;
    }

    return {
        samples: totalSamples,
        rms: Math.sqrt(sumSquares / totalSamples),
        peak,
        peakNormalized: peak / 32768,
        clippedSamples,
        clipRatio: clippedSamples / totalSamples
    };
}

/**
 * Stateful per-speaker loudness tracker. Feed decoded PCM chunks (s16le,
 * 48 kHz stereo) with monotonically increasing timestamps. `shouldMute` fires
 * once when audio stays continuously loud for `sustainMs`.
 */
class LoudnessAnalyzer {
    constructor({
        sensitivity = DEFAULT_SENSITIVITY,
        sustainMs = SUSTAIN_MS,
        maxChunkGapMs = MAX_CHUNK_GAP_MS,
        thresholds = LOUDNESS_THRESHOLDS
    } = {}) {
        this.sensitivity = MUTE_SENSITIVITIES.includes(sensitivity) ? sensitivity : DEFAULT_SENSITIVITY;
        this.sustainMs = Number.isFinite(sustainMs) && sustainMs >= 0 ? sustainMs : SUSTAIN_MS;
        this.maxChunkGapMs = Number.isFinite(maxChunkGapMs) && maxChunkGapMs >= 0 ? maxChunkGapMs : MAX_CHUNK_GAP_MS;
        this.thresholds = thresholds;
        this._loudSince = null;
        this._lastChunkAt = null;
        this._triggered = false;
        this.lastResult = null;
    }

    /** Changes sensitivity; resets sustain tracking only when it actually changes. */
    setSensitivity(sensitivity) {
        if (!MUTE_SENSITIVITIES.includes(sensitivity) || sensitivity === this.sensitivity) return false;
        this.sensitivity = sensitivity;
        this._loudSince = null;
        this._triggered = false;
        return true;
    }

    /** Resets sustain/trigger state but keeps sensitivity. */
    resetSustain() {
        this._loudSince = null;
        this._lastChunkAt = null;
    }

    _threshold() {
        return this.thresholds[this.sensitivity] || this.thresholds[DEFAULT_SENSITIVITY];
    }

    ingest(buffer, nowMs = Date.now()) {
        const now = Number.isFinite(nowMs) ? nowMs : Date.now();
        const stats = analyzePcm16le(buffer);
        const threshold = this._threshold();

        // A long silence/gap in decoded packets breaks continuity.
        if (this._loudSince !== null && this._lastChunkAt !== null && now - this._lastChunkAt > this.maxChunkGapMs) {
            this._loudSince = null;
        }
        this._lastChunkAt = now;

        const loud = stats.samples > 0
            && (stats.rms >= threshold.rms || stats.clipRatio >= threshold.clipRatio);

        let sustainedMs = 0;
        let shouldMute = false;

        if (loud) {
            if (this._loudSince === null) this._loudSince = now;
            sustainedMs = Math.max(0, now - this._loudSince);
            if (!this._triggered && sustainedMs >= this.sustainMs) {
                this._triggered = true;
                shouldMute = true;
            }
        } else {
            this._loudSince = null;
        }

        const result = {
            loud,
            rms: stats.rms,
            peak: stats.peak,
            peakNormalized: stats.peakNormalized,
            clippedSamples: stats.clippedSamples,
            clipRatio: stats.clipRatio,
            samples: stats.samples,
            sustainedMs,
            shouldMute,
            sensitivity: this.sensitivity,
            thresholdRms: threshold.rms,
            thresholdClipRatio: threshold.clipRatio
        };
        this.lastResult = result;
        return result;
    }
}

// ---------------------------------------------------------------------------
// Manual TTS
// ---------------------------------------------------------------------------

const TTS_VOICES = Object.freeze([
    Object.freeze({ id: 'ta-IN-PallaviNeural', label: 'Tamil - Pallavi (Female)', locale: 'ta-IN' }),
    Object.freeze({ id: 'ta-IN-ValluvarNeural', label: 'Tamil - Valluvar (Male)', locale: 'ta-IN' }),
    Object.freeze({ id: 'en-IN-NeerjaNeural', label: 'English (India) - Neerja (Female)', locale: 'en-IN' }),
    Object.freeze({ id: 'en-IN-PrabhatNeural', label: 'English (India) - Prabhat (Male)', locale: 'en-IN' })
]);
const TTS_VOICE_IDS = Object.freeze(TTS_VOICES.map(voice => voice.id));
const DEFAULT_TTS_VOICE = TTS_VOICE_IDS[0];
const MAX_TTS_TEXT_LENGTH = 500;
const TTS_OUTPUT_FORMAT = 'audio-24khz-48kbitrate-mono-mp3';

function validateTtsRequest(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new VoiceControlError('Request body must be a JSON object with text and voice.');
    }
    if (typeof body.text !== 'string') {
        throw new VoiceControlError('TTS text is required.');
    }
    // Strip ASCII control characters except tab/newline, then trim.
    // eslint-disable-next-line no-control-regex
    const text = body.text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
    if (!text) throw new VoiceControlError('TTS text is required.');
    if (text.length > MAX_TTS_TEXT_LENGTH) {
        throw new VoiceControlError(`TTS text must be at most ${MAX_TTS_TEXT_LENGTH} characters long.`);
    }

    let voice = body.voice === undefined || body.voice === null ? DEFAULT_TTS_VOICE : body.voice;
    if (typeof voice !== 'string') {
        throw new VoiceControlError('TTS voice must be a supported voice name.');
    }
    voice = voice.trim();
    if (!TTS_VOICE_IDS.includes(voice)) {
        throw new VoiceControlError(`Unsupported TTS voice. Allowed: ${TTS_VOICE_IDS.join(', ')}.`);
    }
    return { text, voice };
}

/** Escapes plain text so it can be embedded inside the Edge TTS SSML template. */
function escapeSsmlText(text) {
    return String(text)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

class TtsService {
    /**
     * @param {object} [options]
     * @param {object} [options.logger]
     * @param {(options: object) => object} [options.ttsFactory] Test double for MsEdgeTTS.
     */
    constructor({ logger = null, ttsFactory = null, connectionTimeoutMs = 10000, synthesisTimeoutMs = 30000, outputFormat = TTS_OUTPUT_FORMAT } = {}) {
        this.logger = logger || { info() {}, warn() {}, error() {}, debug() {} };
        this._ttsFactory = typeof ttsFactory === 'function' ? ttsFactory : null;
        this.connectionTimeoutMs = connectionTimeoutMs;
        this.synthesisTimeoutMs = synthesisTimeoutMs;
        this.outputFormat = outputFormat;
    }

    _createTts() {
        const options = {
            connectionTimeoutMs: this.connectionTimeoutMs,
            synthesisTimeoutMs: this.synthesisTimeoutMs
        };
        if (this._ttsFactory) return this._ttsFactory(options);
        // Installed dependency: msedge-tts (Edge read-aloud neural voices).
        // eslint-disable-next-line global-require
        const { MsEdgeTTS } = require('msedge-tts');
        return new MsEdgeTTS(options);
    }

    /**
     * Synthesizes text into an MP3 Readable. Validation errors have code
     * VALIDATION_ERROR; engine/network failures are wrapped as TTS_ERROR.
     */
    async synthesize({ text, voice } = {}) {
        const request = validateTtsRequest({ text, voice });
        let tts = null;
        try {
            tts = this._createTts();
            if (!tts || typeof tts.setMetadata !== 'function' || typeof tts.toStream !== 'function') {
                throw new Error('TTS engine is unavailable.');
            }
            await tts.setMetadata(request.voice, this.outputFormat);
            // The library interpolates the text into SSML, so escape it as plain text.
            const result = await tts.toStream(escapeSsmlText(request.text));
            const audioStream = result && result.audioStream;
            if (!audioStream || typeof audioStream.on !== 'function') {
                throw new Error('TTS engine did not return an audio stream.');
            }

            let closed = false;
            const close = () => {
                if (closed) return;
                closed = true;
                try {
                    if (tts && typeof tts.close === 'function') tts.close();
                } catch (error) { /* best-effort socket cleanup */ }
            };
            // Release the Edge socket once the audio stream has finished (or failed).
            audioStream.once('end', close);
            audioStream.once('close', close);
            audioStream.once('error', close);

            return {
                audioStream,
                voice: request.voice,
                text: request.text,
                format: 'audio/mpeg',
                close
            };
        } catch (error) {
            try {
                if (tts && typeof tts.close === 'function') tts.close();
            } catch (closeError) { /* ignore */ }
            const wrapped = new VoiceControlError(
                `Text-to-speech failed: ${error && error.message ? String(error.message).slice(0, 200) : 'unknown error'}`,
                'TTS_ERROR'
            );
            wrapped.statusCode = 502;
            throw wrapped;
        }
    }
}

module.exports = {
    SNOWFLAKE_PATTERN,
    MUTE_SENSITIVITIES,
    DEFAULT_SENSITIVITY,
    AUTO_MUTE_REASON,
    DEFAULT_VOICE_CONTROLS,
    VOICE_CONTROL_PATCH_KEYS,
    VoiceControlError,
    normalizeVoiceControls,
    validateVoiceControlsPatch,
    LOUDNESS_THRESHOLDS,
    CLIP_SAMPLE_LEVEL,
    SUSTAIN_MS,
    MAX_CHUNK_GAP_MS,
    analyzePcm16le,
    LoudnessAnalyzer,
    TTS_VOICES,
    TTS_VOICE_IDS,
    DEFAULT_TTS_VOICE,
    MAX_TTS_TEXT_LENGTH,
    TTS_OUTPUT_FORMAT,
    validateTtsRequest,
    escapeSsmlText,
    TtsService
};
