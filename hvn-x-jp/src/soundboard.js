'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { readJsonFile, writeJsonAtomic, StoreError } = require('./dataStore');

/**
 * Soundboard clip store.
 *
 * Uploaded audio files live in `data/soundboard/` and their metadata is
 * persisted in `data/soundboard.json`:
 *   { version: 1, clips: [{ id, label, filename, createdAt }] }
 *
 * `filename` is always the generated, collision-free name on disk
 * (`clip_<hex>.<ext>`), never the user-supplied original filename, so user
 * input can never influence the storage path.
 */

const DEFAULT_MAX_CLIP_BYTES = 10 * 1024 * 1024;
const ALLOWED_EXTENSIONS = Object.freeze(['.mp3', '.wav', '.ogg']);
const MIME_BY_EXTENSION = Object.freeze({
    '.mp3': Object.freeze(['audio/mpeg', 'audio/mp3', 'audio/mpeg3', 'audio/x-mpeg-3', 'audio/x-mp3']),
    '.wav': Object.freeze(['audio/wav', 'audio/x-wav', 'audio/wave', 'audio/vnd.wave', 'audio/x-pn-wav']),
    '.ogg': Object.freeze(['audio/ogg', 'application/ogg', 'audio/vorbis', 'audio/x-ogg'])
});
const GENERIC_CONTENT_TYPES = Object.freeze(new Set(['', 'application/octet-stream', 'binary/octet-stream']));
// Generated ids look like `clip_<16 hex chars>`; loading also accepts any
// conservative legacy id so hand-edited metadata is not silently dropped.
const SAFE_CLIP_ID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;

class SoundboardError extends Error {
    constructor(message, code = 'VALIDATION_ERROR', statusCode = 400) {
        super(message);
        this.name = 'SoundboardError';
        this.code = code;
        this.statusCode = statusCode;
    }
}

function toIso(ms) {
    return new Date(ms).toISOString();
}

function cloneClip(clip) {
    return {
        id: clip.id,
        label: clip.label,
        filename: clip.filename,
        createdAt: clip.createdAt
    };
}

function normalizeLabel(value) {
    const text = value === undefined || value === null
        ? ''
        : String(value).replace(/[\u0000-\u001f\u007f]/g, '').trim();
    if (!text) throw new SoundboardError('Clip label is required.', 'VALIDATION_ERROR', 400);
    if (text.length > 64) {
        throw new SoundboardError('Clip label must be at most 64 characters.', 'VALIDATION_ERROR', 400);
    }
    return text;
}

function normalizeContentType(raw) {
    return String(raw || '').split(';')[0].trim().toLowerCase();
}

function normalizeOriginalFilename(value) {
    const raw = value === undefined || value === null ? '' : String(value);
    // eslint-disable-next-line no-control-regex
    const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim();
    const base = cleaned.replace(/\\/g, '/').split('/').pop() || '';
    if (!base || base === '.' || base === '..') {
        throw new SoundboardError(
            'A filename ending in .mp3, .wav or .ogg is required.',
            'VALIDATION_ERROR',
            400
        );
    }
    return base;
}

/**
 * Validates upload metadata (label, original filename extension and declared
 * Content-Type) before any audio bytes are read or stored.
 */
function validateClipMetadata({ label, filename, contentType } = {}) {
    const cleanLabel = normalizeLabel(label);
    const originalFilename = normalizeOriginalFilename(filename);
    const extension = path.extname(originalFilename).toLowerCase();

    if (!ALLOWED_EXTENSIONS.includes(extension)) {
        throw new SoundboardError(
            'Unsupported audio file type. Allowed formats: MP3, WAV, OGG.',
            'UNSUPPORTED_AUDIO_TYPE',
            415
        );
    }

    const normalizedType = normalizeContentType(contentType);
    if (!GENERIC_CONTENT_TYPES.has(normalizedType) && !MIME_BY_EXTENSION[extension].includes(normalizedType)) {
        throw new SoundboardError(
            `Unsupported Content-Type "${normalizedType}" for ${extension} files. Allowed formats: MP3, WAV, OGG.`,
            'UNSUPPORTED_AUDIO_TYPE',
            415
        );
    }

    return { label: cleanLabel, originalFilename, extension };
}

/** Validates a master volume value (0-100, integer after rounding). */
function normalizeVolume(value, fallback = 100) {
    if (value === undefined || value === null || value === '') return fallback;
    const number = typeof value === 'number' ? value : Number(String(value).trim());
    if (!Number.isFinite(number) || number < 0 || number > 100) {
        throw new SoundboardError('Volume must be a number between 0 and 100.', 'VALIDATION_ERROR', 400);
    }
    return Math.round(number);
}

function isSafeStoredFilename(filename) {
    if (typeof filename !== 'string' || !filename) return false;
    if (filename.includes('/') || filename.includes('\\') || filename.includes('..')) return false;
    if (filename !== path.basename(filename)) return false;
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f]/.test(filename)) return false;
    return ALLOWED_EXTENSIONS.includes(path.extname(filename).toLowerCase());
}

class SoundboardStore {
    constructor({ file, dir, now = Date.now, maxBytes = DEFAULT_MAX_CLIP_BYTES } = {}) {
        if (!file) throw new TypeError('SoundboardStore requires a metadata file path.');
        if (!dir) throw new TypeError('SoundboardStore requires a clip directory.');

        this.file = file;
        this.dir = dir;
        this._now = now;
        const limit = Number(maxBytes);
        this.maxBytes = Number.isFinite(limit) && limit >= 1
            ? Math.floor(limit)
            : DEFAULT_MAX_CLIP_BYTES;
        this._clips = new Map();

        fs.mkdirSync(this.dir, { recursive: true });
        this._load();
    }

    _load() {
        const data = readJsonFile(this.file, { version: 1, clips: [] });
        if (!data || typeof data !== 'object' || !Array.isArray(data.clips)) {
            throw new StoreError(`Data file "${path.basename(this.file)}" has an invalid format.`);
        }

        for (const raw of data.clips) {
            if (!raw || typeof raw !== 'object') continue;

            const id = typeof raw.id === 'string' ? raw.id.trim() : '';
            if (!SAFE_CLIP_ID_PATTERN.test(id) || this._clips.has(id)) continue;

            const filename = typeof raw.filename === 'string' ? raw.filename.trim() : '';
            if (!isSafeStoredFilename(filename)) continue;

            const label = typeof raw.label === 'string'
                ? raw.label.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 64) || 'Untitled clip'
                : 'Untitled clip';
            const createdAt = typeof raw.createdAt === 'string' && !Number.isNaN(Date.parse(raw.createdAt))
                ? raw.createdAt
                : toIso(this._now());

            this._clips.set(id, { id, label, filename, createdAt });
        }
    }

    _save() {
        writeJsonAtomic(this.file, {
            version: 1,
            clips: [...this._clips.values()].map(cloneClip)
        });
    }

    _newId() {
        for (let attempt = 0; attempt < 20; attempt += 1) {
            const id = `clip_${crypto.randomBytes(8).toString('hex')}`;
            if (this._clips.has(id)) continue;
            if (fs.existsSync(path.join(this.dir, `${id}.mp3`))) continue;
            if (fs.existsSync(path.join(this.dir, `${id}.wav`))) continue;
            if (fs.existsSync(path.join(this.dir, `${id}.ogg`))) continue;
            return id;
        }
        throw new SoundboardError('Could not allocate a unique clip id.', 'STORE_ERROR', 500);
    }

    /**
     * Validates and stores a new clip file. `filename` is the original upload
     * name (used only for its extension); the file on disk gets a generated
     * safe name. Returns the persisted public clip metadata.
     */
    addClip({ label, filename, buffer, contentType } = {}) {
        const meta = validateClipMetadata({ label, filename, contentType });

        const data = Buffer.isBuffer(buffer)
            ? buffer
            : (buffer instanceof Uint8Array ? Buffer.from(buffer) : null);
        if (!data) {
            throw new SoundboardError('An audio file is required.', 'VALIDATION_ERROR', 400);
        }
        if (data.length === 0) {
            throw new SoundboardError('The uploaded audio file is empty.', 'EMPTY_FILE', 400);
        }
        if (data.length > this.maxBytes) {
            throw new SoundboardError(
                `Audio file is too large. Maximum size is ${this.maxBytes} bytes.`,
                'CLIP_TOO_LARGE',
                413
            );
        }

        const id = this._newId();
        const storedFilename = `${id}${meta.extension}`;
        const target = path.join(this.dir, storedFilename);
        const temp = path.join(this.dir, `.${storedFilename}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);

        try {
            fs.mkdirSync(this.dir, { recursive: true });
            fs.writeFileSync(temp, data, { mode: 0o600 });
            fs.renameSync(temp, target);
        } catch (error) {
            try { fs.unlinkSync(temp); } catch (cleanupError) { /* ignore */ }
            throw new SoundboardError(`Could not store the audio file: ${error.message}`, 'STORE_ERROR', 500);
        }

        const clip = {
            id,
            label: meta.label,
            filename: storedFilename,
            createdAt: toIso(this._now())
        };

        this._clips.set(id, clip);
        try {
            this._save();
        } catch (error) {
            this._clips.delete(id);
            try { fs.unlinkSync(target); } catch (cleanupError) { /* ignore */ }
            throw error;
        }

        return cloneClip(clip);
    }

    getClip(id) {
        if (typeof id !== 'string' || !SAFE_CLIP_ID_PATTERN.test(id)) return null;
        const clip = this._clips.get(id);
        return clip ? cloneClip(clip) : null;
    }

    hasClip(id) {
        return typeof id === 'string' && this._clips.has(id);
    }

    /** Returns clips newest-first. */
    listClips() {
        return [...this._clips.values()]
            .map(cloneClip)
            .sort((a, b) => {
                const byDate = String(b.createdAt).localeCompare(String(a.createdAt));
                return byDate !== 0 ? byDate : String(b.id).localeCompare(String(a.id));
            });
    }

    size() {
        return this._clips.size;
    }

    /**
     * Resolves the absolute path of a stored clip file and verifies that it
     * still exists inside the soundboard directory.
     */
    getClipPath(clipOrId) {
        const clip = clipOrId && typeof clipOrId === 'object' ? clipOrId : this.getClip(clipOrId);
        if (!clip || !isSafeStoredFilename(clip.filename)) {
            throw new SoundboardError('Clip not found.', 'CLIP_NOT_FOUND', 404);
        }

        const root = path.resolve(this.dir);
        const filePath = path.resolve(root, clip.filename);
        const relative = path.relative(root, filePath);
        if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
            throw new SoundboardError('Clip not found.', 'CLIP_NOT_FOUND', 404);
        }

        let stat = null;
        try { stat = fs.statSync(filePath); } catch (error) { stat = null; }
        if (!stat || !stat.isFile()) {
            throw new SoundboardError('Clip audio file is missing. Upload it again.', 'CLIP_FILE_MISSING', 410);
        }
        return filePath;
    }

    /** Deletes a clip's metadata and its stored file. Returns the clip or null. */
    deleteClip(id) {
        const clip = this.getClip(id);
        if (!clip) return null;

        this._clips.delete(clip.id);
        try {
            this._save();
        } catch (error) {
            this._clips.set(clip.id, clip);
            throw error;
        }

        const filePath = path.join(this.dir, clip.filename);
        try {
            fs.unlinkSync(filePath);
        } catch (error) {
            if (error && error.code !== 'ENOENT') {
                // On Windows a just-stopped playback stream can hold the file
                // for a moment; retry best-effort without failing the delete.
                const retry = () => {
                    try { fs.unlinkSync(filePath); } catch (retryError) { /* ignore */ }
                };
                const timer = setTimeout(retry, 400);
                if (timer && typeof timer.unref === 'function') timer.unref();
            }
        }

        return clip;
    }

    limits() {
        return {
            maxBytes: this.maxBytes,
            extensions: [...ALLOWED_EXTENSIONS]
        };
    }
}

module.exports = {
    SoundboardStore,
    SoundboardError,
    validateClipMetadata,
    normalizeVolume,
    DEFAULT_MAX_CLIP_BYTES,
    ALLOWED_EXTENSIONS,
    MIME_BY_EXTENSION
};
