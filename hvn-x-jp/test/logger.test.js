'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createLogger, redactString, sanitize, LEVELS } = require('../src/logger');

const SECRET = 'super-secret-token-0123456789abcdef';

function silentLogger(extra = {}) {
    return createLogger({ silent: true, bufferSize: 50, secrets: [SECRET], ...extra });
}

test('logs entries to the ring buffer with context, sequence ids and level filtering', () => {
    const logger = silentLogger({ level: 'debug', bufferSize: 3, now: () => Date.UTC(2026, 0, 2, 3, 4, 5) });

    const first = logger.debug('one');
    assert.equal(first.level, 'debug');
    logger.info('two', { value: 2 });
    const botLogger = logger.child('bot:main', { bot: 'main' });
    const warnEntry = botLogger.warn('three');
    const errorEntry = botLogger.error('four');

    assert.equal(warnEntry.scope, 'bot:main');
    assert.equal(warnEntry.timestamp, '2026-01-02T03:04:05.000Z');
    assert.deepEqual(warnEntry.meta, { bot: 'main' });
    assert.equal(errorEntry.level, 'error');

    const entries = logger.getEntries();
    assert.equal(entries.length, 3); // buffer limited to 3
    assert.deepEqual(entries.map(entry => entry.message), ['two', 'three', 'four']);
    assert.deepEqual(entries.map(entry => entry.id), [2, 3, 4]);

    assert.deepEqual(logger.getEntries({ level: 'warn' }).map(entry => entry.level), ['warn', 'error']);
    assert.deepEqual(logger.getEntries({ limit: 1 }).map(entry => entry.message), ['four']);
    assert.deepEqual(logger.getEntries({ sinceId: 3 }).map(entry => entry.message), ['four']);
    assert.deepEqual(logger.getEntries({ scope: 'bot:main' }).length, 2);
});

test('level filtering suppresses lower-level console output and buffer entries', () => {
    const logger = silentLogger({ level: 'warn' });
    assert.equal(logger.info('hidden'), undefined);
    assert.equal(logger.debug('hidden'), undefined);
    logger.warn('shown');
    logger.error('also shown');

    assert.deepEqual(logger.getEntries().map(entry => entry.level), ['warn', 'error']);
    assert.equal(LEVELS.warn > LEVELS.info, true);
});

test('redacts registered secrets, token-shaped strings and sensitive keys recursively', () => {
    const logger = silentLogger({ level: 'debug' });

    logger.info(`Connected with ${SECRET}`, {
        token: SECRET,
        authorization: 'Bearer abc',
        nested: {
            note: `raw ${SECRET} inside`,
            apiKey: 'my-api-key',
            list: [SECRET, { password: 'hunter2' }]
        },
        discordLooking: 'AAAAAAAAAAAAAAAAAAAAAAAA.BBBBBB.CCCCCCCCCCCCCCCCCCCCCCCC'
    });

    const [entry] = logger.getEntries();
    const serialized = JSON.stringify(entry);

    assert.equal(serialized.includes(SECRET), false);
    assert.equal(serialized.includes('hunter2'), false);
    assert.equal(serialized.includes('my-api-key'), false);
    assert.equal(serialized.includes('AAAAAAAAAAAAAAAAAAAAAAAA.BBBBBB'), false);
    assert.equal(entry.message, 'Connected with [REDACTED]');
    assert.equal(entry.meta.token, '[REDACTED]');
    assert.equal(entry.meta.authorization, '[REDACTED]');
    assert.equal(entry.meta.nested.note, 'raw [REDACTED] inside');
    assert.equal(entry.meta.nested.apiKey, '[REDACTED]');
    assert.deepEqual(entry.meta.nested.list, ['[REDACTED]', { password: '[REDACTED]' }]);
    assert.equal(entry.meta.discordLooking, '[REDACTED]');
});

test('sanitizes Error objects, circular references and deep structures without throwing', () => {
    const logger = silentLogger();
    const error = new Error(`boom ${SECRET}`);
    error.code = 'E_TEST';
    error.status = 401;

    const circular = { name: 'root' };
    circular.self = circular;

    const deep = { a: { b: { c: { d: { e: { f: 'too deep' } } } } } };

    const entry = logger.error('failed', { error, circular, deep, fn: () => {}, undef: undefined });

    assert.equal(entry.meta.error.name, 'Error');
    assert.equal(entry.meta.error.message, 'boom [REDACTED]');
    assert.equal(entry.meta.error.code, 'E_TEST');
    assert.equal(entry.meta.error.status, 401);
    assert.equal(entry.meta.circular.self, '[Circular]');
    assert.equal(JSON.stringify(entry.meta.deep).includes('MaxDepth'), true);
    assert.equal(JSON.stringify(entry).includes(SECRET), false);
    assert.equal('fn' in entry.meta, false);
});

test('subscribers receive entries and a throwing subscriber cannot break logging', () => {
    const logger = silentLogger();
    const received = [];
    const unsubscribe = logger.subscribe(entry => received.push(entry));
    logger.subscribe(() => { throw new Error('broken subscriber'); });

    logger.info('hello');
    logger.warn('world');

    assert.deepEqual(received.map(entry => entry.message), ['hello', 'world']);

    unsubscribe();
    logger.info('after unsubscribe');
    assert.equal(received.length, 2);

    const snapshot = logger.getEntries();
    snapshot.at(-1).message = 'mutated';
    assert.equal(logger.getEntries().at(-1).message, 'after unsubscribe');
});

test('getEntries returns defensive copies', () => {
    const logger = silentLogger();
    logger.info('original', { nested: { value: 1 } });

    const first = logger.getEntries();
    first[0].message = 'changed';
    first[0].meta.nested.value = 99;

    const second = logger.getEntries();
    assert.equal(second[0].message, 'original');
    assert.equal(second[0].meta.nested.value, 1);
});

test('redactString and sanitize are exported helpers and leave harmless text alone', () => {
    assert.equal(redactString('nothing secret here', [SECRET]), 'nothing secret here');
    assert.equal(redactString(`x ${SECRET} y`, [SECRET]), 'x [REDACTED] y');
    assert.equal(redactString('x abc y', ['abc']), 'x abc y'); // secrets < 4 chars are ignored
    assert.equal(redactString('normal log message', ['different-secret-value']), 'normal log message');
    assert.equal(redactString('a very long message '.repeat(400)).endsWith('…[truncated]'), true);

    assert.deepEqual(sanitize({ a: 1, b: [true, null] }, []), { a: 1, b: [true, null] });
    assert.equal(sanitize(undefined, []), undefined);
});

test('child logger merges scopes and contexts', () => {
    const logger = silentLogger();
    const child = logger.child('engine').child('bot:main', { bot: 'main' });
    child.info('hi', { attempt: 2 });

    const [entry] = logger.getEntries();
    assert.equal(entry.scope, 'engine:bot:main');
    assert.deepEqual(entry.meta, { bot: 'main', attempt: 2 });
});
