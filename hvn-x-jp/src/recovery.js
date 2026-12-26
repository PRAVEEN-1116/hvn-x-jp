'use strict';

/**
 * Crash-recovery policy for individual bots.
 *
 * - `computeBackoff` is a pure function: exponential delay, capped, with
 *   optional upward jitter so a fleet of bots does not reconnect in lockstep.
 * - `RestartPolicy` is a sliding-window breaker: at most `maxRestarts`
 *   automatic restarts are allowed inside `windowMs`. A stable connection
 *   resets the window via `reset()`.
 */

const DEFAULT_POLICY = Object.freeze({
    maxRestarts: 5,
    windowMs: 5 * 60 * 1000,
    baseDelayMs: 1000,
    maxDelayMs: 30000,
    jitterRatio: 0.2,
    stableAfterMs: 30000
});

function computeBackoff(attempt, options = {}) {
    const baseDelayMs = Number.isFinite(options.baseDelayMs) ? Math.max(0, options.baseDelayMs) : DEFAULT_POLICY.baseDelayMs;
    const maxDelayMs = Number.isFinite(options.maxDelayMs) ? Math.max(baseDelayMs, options.maxDelayMs) : Math.max(baseDelayMs, DEFAULT_POLICY.maxDelayMs);
    const jitterRatio = Number.isFinite(options.jitterRatio) ? Math.min(1, Math.max(0, options.jitterRatio)) : DEFAULT_POLICY.jitterRatio;
    const random = typeof options.random === 'function' ? options.random : Math.random;

    const safeAttempt = Math.max(1, Math.floor(Number(attempt) || 1));
    const exponent = Math.min(30, safeAttempt - 1); // avoid Infinity
    const base = Math.min(maxDelayMs, baseDelayMs * 2 ** exponent);
    const jitter = base * jitterRatio * Math.min(1, Math.max(0, Number(random()) || 0));

    return Math.min(maxDelayMs, Math.round(base + jitter));
}

class RestartPolicy {
    constructor(options = {}) {
        const merged = { ...DEFAULT_POLICY, ...options };

        if (!Number.isInteger(merged.maxRestarts) || merged.maxRestarts < 0) {
            throw new RangeError('maxRestarts must be a non-negative integer.');
        }
        if (!Number.isFinite(merged.windowMs) || merged.windowMs <= 0) {
            throw new RangeError('windowMs must be a positive number.');
        }
        if (!Number.isFinite(merged.baseDelayMs) || merged.baseDelayMs < 0) {
            throw new RangeError('baseDelayMs must be a non-negative number.');
        }
        if (!Number.isFinite(merged.maxDelayMs) || merged.maxDelayMs < merged.baseDelayMs) {
            throw new RangeError('maxDelayMs must be greater than or equal to baseDelayMs.');
        }

        this.maxRestarts = merged.maxRestarts;
        this.windowMs = merged.windowMs;
        this.baseDelayMs = merged.baseDelayMs;
        this.maxDelayMs = merged.maxDelayMs;
        this.jitterRatio = Math.min(1, Math.max(0, Number.isFinite(merged.jitterRatio) ? merged.jitterRatio : DEFAULT_POLICY.jitterRatio));
        this.stableAfterMs = Math.max(0, Number.isFinite(merged.stableAfterMs) ? merged.stableAfterMs : DEFAULT_POLICY.stableAfterMs);
        this.random = typeof merged.random === 'function' ? merged.random : Math.random;
        this.now = typeof merged.now === 'function' ? merged.now : Date.now;

        this.failures = [];
    }

    prune(now = this.now()) {
        const cutoff = now - this.windowMs;
        this.failures = this.failures.filter(timestamp => timestamp > cutoff);
        return this.failures.length;
    }

    /**
     * Records a crash and decides whether an automatic restart is allowed.
     * @returns {{allowed: boolean, attempt: number, delayMs: number|null, used: number, maxRestarts: number, reason?: string}}
     */
    recordCrash(now = this.now()) {
        this.failures.push(now);
        this.prune(now);

        const used = this.failures.length;

        if (used > this.maxRestarts) {
            return {
                allowed: false,
                attempt: used,
                delayMs: null,
                used,
                maxRestarts: this.maxRestarts,
                reason: `Automatic restart limit reached (${this.maxRestarts} within ${Math.round(this.windowMs / 1000)}s).`
            };
        }

        return {
            allowed: true,
            attempt: used,
            delayMs: computeBackoff(used, {
                baseDelayMs: this.baseDelayMs,
                maxDelayMs: this.maxDelayMs,
                jitterRatio: this.jitterRatio,
                random: this.random
            }),
            used,
            maxRestarts: this.maxRestarts
        };
    }

    /** Clears the breaker history (manual start/restart or stable connection). */
    reset() {
        this.failures = [];
    }

    /** Number of auto restarts recorded in the current sliding window. */
    get used() {
        this.prune(this.now());
        return this.failures.length;
    }

    get remaining() {
        return Math.max(0, this.maxRestarts - this.used);
    }
}

module.exports = {
    DEFAULT_POLICY,
    computeBackoff,
    RestartPolicy
};
