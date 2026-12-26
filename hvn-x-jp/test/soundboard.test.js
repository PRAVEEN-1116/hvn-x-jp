'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
    SoundboardStore,
    SoundboardError,
    validateClipMetadata,
    normalizeVolume,
    DEFAULT_MAX_CLIP_BYTES
} = require('../src/soundboard');
const { StoreError } = require('../src/dataStore');

function makeTempDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'hvn-soundboard-'));
}

function makeStore(t, options = {}) {
    const root = makeTempDir();
    t.after(() => {
        try { fs.rmSync(root, { recursive: true, force: true }); } catch (error) { /* ignore */ }
    });
    const file = path.join(root, 'soundboard.json');
    const dir = path.join(root, 'soundboard');
    let tick = 0;
    const now = options.now || (() => Date.UTC(2026, 0, 2, 3, 4, 5) + (tick += 1000));
    const store = new SoundboardStore({ file, dir, now, maxBytes: options.maxBytes });
    return { root, file, dir, store, now };
}

function assertSoundboardError(fn, code, statusCode) {
    assert.throws(fn, (error) => {
        assert.ok(error instanceof SoundboardError, `expected SoundboardError, got ${error && error.name}`);
        assert.equal(error.code, code);
        assert.equal(error.statusCode, statusCode);
        return true;
    });
}

test('SoundboardStore persists clips, metadata and audio bytes across reloads', (t) => {
    const { file, dir, store } = makeStore(t);

    assert.equal(store.maxBytes, DEFAULT_MAX_CLIP_BYTES);
    assert.deepEqual(store.listClips(), []);
    assert.equal(store.size(), 0);
    assert.deepEqual(store.limits(), {
        maxBytes: DEFAULT_MAX_CLIP_BYTES,
        extensions: ['.mp3', '.wav', '.ogg']
    });

    const mp3Bytes = Buffer.from([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00, 0x01, 0x02]);
    const first = store.addClip({
        label: '  Air Horn  ',
        filename: 'My Air Horn.MP3',
        buffer: mp3Bytes,
        contentType: 'audio/mpeg'
    });

    assert.deepEqual(Object.keys(first).sort(), ['createdAt', 'filename', 'id', 'label']);
    assert.match(first.id, /^clip_[0-9a-f]{16}$/);
    assert.equal(first.label, 'Air Horn');
    assert.equal(first.filename, `${first.id}.mp3`);
    assert.equal(first.createdAt, '2026-01-02T03:04:06.000Z');

    const storedPath = path.join(dir, first.filename);
    assert.equal(fs.existsSync(storedPath), true);
    assert.deepEqual(fs.readFileSync(storedPath), mp3Bytes);
    assert.equal(path.dirname(storedPath), path.resolve(dir));

    const wav = store.addClip({
        label: 'Bruh',
        filename: 'bruh.wav',
        buffer: Buffer.from('RIFF-fake-wav-payload'),
        contentType: 'audio/x-wav; codecs=1'
    });
    assert.equal(wav.filename, `${wav.id}.wav`);
    assert.ok(wav.id !== first.id);

    const ogg = store.addClip({
        label: 'Vine Boom',
        filename: 'vine.ogg',
        buffer: Buffer.from('OggS-fake-ogg-payload'),
        contentType: 'application/octet-stream'
    });
    assert.equal(ogg.filename, `${ogg.id}.ogg`);

    // The persisted metadata file uses the versioned schema and the exact
    // public record shape; user-supplied original filenames never reach disk.
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(raw.version, 1);
    assert.equal(raw.clips.length, 3);
    for (const clip of raw.clips) {
        assert.deepEqual(Object.keys(clip).sort(), ['createdAt', 'filename', 'id', 'label']);
        assert.match(clip.filename, /^clip_[0-9a-f]{16}\.(mp3|wav|ogg)$/);
    }
    assert.equal(JSON.stringify(raw).includes('My Air Horn'), false);

    // Listing is newest-first and defensive (mutating returned objects/clips
    // cannot mutate store internals).
    const listed = store.listClips();
    assert.deepEqual(listed.map(clip => clip.id), [ogg.id, wav.id, first.id]);
    listed[0].label = 'mutated';
    listed.pop();
    assert.equal(store.listClips().length, 3);
    assert.equal(store.getClip(ogg.id).label, 'Vine Boom');

    const loaded = new SoundboardStore({ file, dir });
    assert.deepEqual(loaded.listClips(), store.listClips());
    assert.deepEqual(loaded.getClip(first.id), first);
    assert.equal(loaded.getClipPath(first.id), storedPath);
    assert.equal(fs.existsSync(path.join(dir, 'soundboard.json')), false, 'clips never leak into the clip dir');
});

test('SoundboardStore validates labels, extensions, content types, emptiness and size', (t) => {
    const { store, dir, file } = makeStore(t, { maxBytes: 16 });
    const base = { label: 'Valid', filename: 'valid.mp3', buffer: Buffer.from([1, 2, 3]), contentType: 'audio/mpeg' };

    assertSoundboardError(() => store.addClip({ ...base, label: '' }), 'VALIDATION_ERROR', 400);
    assertSoundboardError(() => store.addClip({ ...base, label: '   ' }), 'VALIDATION_ERROR', 400);
    assertSoundboardError(() => store.addClip({ ...base, label: 'x'.repeat(65) }), 'VALIDATION_ERROR', 400);
    assertSoundboardError(() => store.addClip({ ...base, filename: '' }), 'VALIDATION_ERROR', 400);
    assertSoundboardError(() => store.addClip({ ...base, filename: 'audio' }), 'UNSUPPORTED_AUDIO_TYPE', 415);
    assertSoundboardError(() => store.addClip({ ...base, filename: 'valid.flac' }), 'UNSUPPORTED_AUDIO_TYPE', 415);
    assertSoundboardError(() => store.addClip({ ...base, filename: 'valid.exe' }), 'UNSUPPORTED_AUDIO_TYPE', 415);
    assertSoundboardError(() => store.addClip({ ...base, contentType: 'text/plain' }), 'UNSUPPORTED_AUDIO_TYPE', 415);
    assertSoundboardError(() => store.addClip({ ...base, contentType: 'audio/ogg' }), 'UNSUPPORTED_AUDIO_TYPE', 415);
    assertSoundboardError(() => store.addClip({ ...base, buffer: Buffer.alloc(0) }), 'EMPTY_FILE', 400);
    assertSoundboardError(() => store.addClip({ ...base, buffer: null }), 'VALIDATION_ERROR', 400);
    assertSoundboardError(() => store.addClip({ ...base, buffer: Buffer.alloc(17) }), 'CLIP_TOO_LARGE', 413);

    // Nothing was written for any rejected upload.
    assert.deepEqual(store.listClips(), []);
    assert.equal(fs.readdirSync(dir).length, 0);
    assert.equal(fs.existsSync(file), false);

    // Boundary size is accepted; generic/missing content types are accepted.
    const max = store.addClip({ label: 'Max', filename: 'max.wav', buffer: Buffer.alloc(16), contentType: '' });
    assert.equal(store.getClip(max.id).label, 'Max');
    const generic = store.addClip({ ...base, label: 'Generic', contentType: 'application/octet-stream' });
    assert.equal(store.getClip(generic.id).filename, `${generic.id}.mp3`);

    // Control characters are stripped from labels; path components from the
    // original filename are ignored and only the extension is used.
    const traversal = store.addClip({
        label: 'Bad\u0000\u001fLabel',
        filename: '..\\..\\..\\evil.mp3',
        buffer: Buffer.from([9, 9]),
        contentType: 'audio/mp3'
    });
    assert.equal(traversal.label, 'BadLabel');
    assert.equal(traversal.filename, `${traversal.id}.mp3`);
    assert.equal(fs.existsSync(path.join(dir, traversal.filename)), true);
    assert.equal(fs.existsSync(path.join(path.dirname(dir), 'evil.mp3')), false);

    // validateClipMetadata and normalizeVolume are usable on their own.
    assert.deepEqual(validateClipMetadata({ label: ' Clip ', filename: 'C:\\Music\\Song.OGG', contentType: 'audio/ogg' }), {
        label: 'Clip',
        originalFilename: 'Song.OGG',
        extension: '.ogg'
    });
    assert.equal(normalizeVolume(undefined), 100);
    assert.equal(normalizeVolume(null, 55), 55);
    assert.equal(normalizeVolume(0), 0);
    assert.equal(normalizeVolume('42.6'), 43);
    assert.equal(normalizeVolume(100), 100);
    for (const bad of [-1, 101, 'loud', Number.NaN, Infinity, {}]) {
        assertSoundboardError(() => normalizeVolume(bad), 'VALIDATION_ERROR', 400);
    }
});

test('SoundboardStore deletes clips, protects paths and ignores malformed metadata', (t) => {
    const { file, dir, store } = makeStore(t);
    const first = store.addClip({ label: 'One', filename: 'one.mp3', buffer: Buffer.from([1]), contentType: 'audio/mpeg' });
    const second = store.addClip({ label: 'Two', filename: 'two.wav', buffer: Buffer.from([2, 2]), contentType: 'audio/wav' });

    assert.equal(store.getClip('clip_does_not_exist'), null);
    assert.equal(store.getClip('../soundboard.json'), null);
    assert.equal(store.deleteClip('clip_does_not_exist'), null);
    assertSoundboardError(() => store.getClipPath('clip_does_not_exist'), 'CLIP_NOT_FOUND', 404);
    assertSoundboardError(
        () => store.getClipPath({ id: 'clip_x', filename: '../soundboard.json' }),
        'CLIP_NOT_FOUND',
        404
    );

    const removed = store.deleteClip(first.id);
    assert.deepEqual(removed, first);
    assert.equal(fs.existsSync(path.join(dir, first.filename)), false);
    assert.equal(store.getClip(first.id), null);
    assert.deepEqual(store.listClips().map(clip => clip.id), [second.id]);

    // Missing audio file is reported distinctly from a missing record.
    fs.unlinkSync(path.join(dir, second.filename));
    assertSoundboardError(() => store.getClipPath(second.id), 'CLIP_FILE_MISSING', 410);

    // Deletion is persisted immediately.
    const reloaded = new SoundboardStore({ file, dir });
    assert.deepEqual(reloaded.listClips().map(clip => clip.id), [second.id]);
    assert.equal(reloaded.deleteClip(second.id).id, second.id);
    assert.deepEqual(new SoundboardStore({ file, dir }).listClips(), []);

    // Hand-edited/malformed entries are skipped instead of exposing unsafe paths.
    fs.writeFileSync(file, JSON.stringify({
        version: 1,
        clips: [
            null,
            { id: 'clip_good', label: 'Good', filename: 'clip_good.mp3', createdAt: '2026-01-01T00:00:00.000Z' },
            { id: 'clip_good', label: 'Duplicate', filename: 'clip_dup.mp3', createdAt: '2026-01-01T00:00:00.000Z' },
            { id: 'bad id', label: 'Bad id', filename: 'bad.mp3', createdAt: '2026-01-01T00:00:00.000Z' },
            { id: 'clip_escape', label: 'Escape', filename: '../soundboard.json', createdAt: '2026-01-01T00:00:00.000Z' },
            { id: 'clip_proto', label: 'Proto', filename: 'clip_proto.ogg', createdAt: 'not-a-date' }
        ]
    }));
    const sanitized = new SoundboardStore({ file, dir });
    assert.deepEqual(sanitized.listClips().map(clip => clip.id).sort(), ['clip_good', 'clip_proto']);
    const proto = sanitized.getClip('clip_proto');
    assert.equal(proto.label, 'Proto');
    assert.equal(Number.isNaN(Date.parse(proto.createdAt)), false);
    assert.equal(proto.filename, 'clip_proto.ogg');
});

test('SoundboardStore rejects corrupt metadata files and invalid construction', (t) => {
    const { file, dir } = makeStore(t);
    fs.mkdirSync(path.dirname(file), { recursive: true });

    fs.writeFileSync(file, '{not json');
    assert.throws(() => new SoundboardStore({ file, dir }), (error) => {
        assert.ok(error instanceof StoreError);
        return true;
    });

    fs.writeFileSync(file, JSON.stringify({ version: 1, clips: 'nope' }));
    assert.throws(() => new SoundboardStore({ file, dir }), (error) => {
        assert.ok(error instanceof StoreError);
        return true;
    });

    assert.throws(() => new SoundboardStore({ dir }), /metadata file path/);
    assert.throws(() => new SoundboardStore({ file }), /clip directory/);
});
