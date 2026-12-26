'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { computeBackoff, RestartPolicy, DEFAULT_POLICY } = require('../src/recovery');

test('computeBackoff grows exponentially, caps at maxDelayMs and never returns NaN', () => {
    const options = { baseDelayMs: 1000, maxDelayMs: 5000, jitterRatio: 0, random: () => 0 };

    assert.equal(computeBackoff(1, options), 1000);
    assert.equal(computeBackoff(2, options), 2000);
    assert.equal(computeBackoff(3, options), 4000);
    assert.equal(computeBackoff(4, options), 5000);
    assert.equal(computeBackoff(100, options), 5000);
    assert.equal(computeBackoff(0, options), 1000); // invalid attempt treated as 1
    assert.equal(computeBackoff(undefined, options), 1000);
});

test('computeBackoff adds upward jitter and respects the cap', () => {
    const half = () => 0.5;
    const max = () => 1;

    assert.equal(computeBackoff(1, { baseDelayMs: 1000, maxDelayMs: 5000, jitterRatio: 0.2, random: half }), 1100);
    assert.equal(computeBackoff(2, { baseDelayMs: 1000, maxDelayMs: 5000, jitterRatio: 0.2, random: half }), 2200);
    assert.equal(computeBackoff(10, { baseDelayMs: 1000, maxDelayMs: 5000, jitterRatio: 0.2, random: max }), 5000);
    assert.equal(computeBackoff(1, { baseDelayMs: 0, maxDelayMs: 0, jitterRatio: 0.5, random: max }), 0);
    assert.equal(computeBackoff(1, { baseDelayMs: 1000, maxDelayMs: 100, jitterRatio: 0, random: max }), 1000);
});

test('RestartPolicy allows maxRestarts crashes inside the sliding window then blocks', () => {
    let now = 1000;
    const policy = new RestartPolicy({
        maxRestarts: 2,
        windowMs: 100,
        baseDelayMs: 10,
        maxDelayMs: 40,
        jitterRatio: 0,
        now: () => now
    });

    const first = policy.recordCrash(now);
    assert.deepEqual(first, { allowed: true, attempt: 1, delayMs: 10, used: 1, maxRestarts: 2 });
    assert.equal(policy.remaining, 1);

    now = 1010;
    const second = policy.recordCrash(now);
    assert.deepEqual(second, { allowed: true, attempt: 2, delayMs: 20, used: 2, maxRestarts: 2 });
    assert.equal(policy.remaining, 0);

    now = 1020;
    const third = policy.recordCrash(now);
    assert.equal(third.allowed, false);
    assert.equal(third.delayMs, null);
    assert.equal(third.used, 3);
    assert.match(third.reason, /restart limit reached/i);
    assert.equal(policy.remaining, 0);

    // Once the old crashes fall out of the window the breaker closes again.
    now = 1200;
    const fourth = policy.recordCrash(now);
    assert.equal(fourth.allowed, true);
    assert.equal(fourth.attempt, 1);
    assert.equal(fourth.delayMs, 10);
});

test('RestartPolicy with maxRestarts 0 blocks the first crash (auto-recovery disabled)', () => {
    const policy = new RestartPolicy({ maxRestarts: 0, now: () => 5000 });
    const decision = policy.recordCrash(5000);

    assert.equal(decision.allowed, false);
    assert.equal(decision.used, 1);
    assert.equal(decision.delayMs, null);
    assert.match(decision.reason, /limit reached/i);
});

test('RestartPolicy reset clears history and backoff is capped', () => {
    let now = 0;
    const policy = new RestartPolicy({
        maxRestarts: 5,
        windowMs: 100000,
        baseDelayMs: 100,
        maxDelayMs: 250,
        jitterRatio: 0,
        now: () => now
    });

    assert.equal(policy.recordCrash().delayMs, 100);
    assert.equal(policy.recordCrash().delayMs, 200);
    assert.equal(policy.recordCrash().delayMs, 250);
    assert.equal(policy.recordCrash().delayMs, 250);
    assert.equal(policy.used, 4);

    policy.reset();
    assert.equal(policy.used, 0);
    assert.equal(policy.remaining, 5);
    assert.equal(policy.recordCrash().attempt, 1);
    assert.equal(policy.recordCrash().delayMs, 200);
});

test('RestartPolicy validates constructor options and exposes defaults', () => {
    assert.equal(DEFAULT_POLICY.maxRestarts, 5);
    assert.equal(DEFAULT_POLICY.baseDelayMs, 1000);

    assert.throws(() => new RestartPolicy({ maxRestarts: -1 }), RangeError);
    assert.throws(() => new RestartPolicy({ maxRestarts: 1.5 }), RangeError);
    assert.throws(() => new RestartPolicy({ windowMs: 0 }), RangeError);
    assert.throws(() => new RestartPolicy({ baseDelayMs: -5 }), RangeError);
    assert.throws(() => new RestartPolicy({ baseDelayMs: 100, maxDelayMs: 50 }), RangeError);
});
