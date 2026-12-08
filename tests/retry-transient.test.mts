import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { IsTransientNetworkError, RetryTransient } from '../dist/utilities.js';

const noSleep = async () => undefined;

function codeError(code: string, message = code): Error {
    return Object.assign(new Error(message), { code });
}

describe('IsTransientNetworkError', () => {
    it('accepts dropped connections, timeouts, DNS failures and 408, 429 and 5xx responses', () => {
        for (const error of [
            new Error('aborted'),
            codeError('ECONNRESET'),
            codeError('ETIMEDOUT'),
            codeError('ENOTFOUND', 'getaddrinfo ENOTFOUND cdn.packages.unity.com'),
            codeError('EAI_AGAIN'),
            new Error('socket hang up'),
            new Error('GET https://x failed: HTTP 503'),
            new Error('GET https://x failed: HTTP 429'),
            new Error('GET https://x timed out'),
        ]) {
            assert.equal(IsTransientNetworkError(error), true, error.message);
        }
    });

    it('rejects failures a second try would repeat', () => {
        for (const error of [
            new Error('GET https://x failed: HTTP 404'),
            new Error('SHA-256 mismatch for https://x: expected a, got b'),
            new Error('redirected to http:'),
        ]) {
            assert.equal(IsTransientNetworkError(error), false, error.message);
        }
    });
});

describe('RetryTransient', () => {
    it('returns the result of the first success after transient failures, with growing waits', async () => {
        let calls = 0;
        const waits: number[] = [];
        const result = await RetryTransient('test', async () => {
            if (++calls < 3) { throw new Error('aborted'); }
            return 'ok';
        }, { baseDelayMs: 100, sleep: async ms => { waits.push(ms); } });
        assert.equal(result, 'ok');
        assert.equal(calls, 3);
        assert.deepEqual(waits, [100, 200]);
    });

    it('caps the wait', async () => {
        const waits: number[] = [];
        await assert.rejects(RetryTransient('test', async () => { throw new Error('aborted'); }, { attempts: 5, baseDelayMs: 1000, maxDelayMs: 2500, sleep: async ms => { waits.push(ms); } }));
        assert.deepEqual(waits, [1000, 2000, 2500, 2500]);
    });

    it('gives up after the tries and throws the last error', async () => {
        let calls = 0;
        await assert.rejects(RetryTransient('test', async () => { calls++; throw codeError('ECONNRESET', `reset ${calls}`); }, { attempts: 3, sleep: noSleep }), /reset 3/);
        assert.equal(calls, 3);
    });

    it('does not retry a failure that is not transient', async () => {
        let calls = 0;
        await assert.rejects(RetryTransient('test', async () => { calls++; throw new Error('HTTP 404'); }, { sleep: noSleep }), /404/);
        assert.equal(calls, 1);
    });
});
