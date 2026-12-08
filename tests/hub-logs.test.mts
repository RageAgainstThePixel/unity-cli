import { describe, it, afterEach } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    FormatHubLogEntry,
    HubLogDirectory,
    ParseHubLogLine,
    ReadHubLogTail,
    SummarizeHubErrors,
} from '../dist/hub-logs.js';

const temps: string[] = [];

function tempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-logs-'));
    temps.push(dir);
    return dir;
}

afterEach(() => {
    for (const dir of temps.splice(0)) {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

describe('HubLogDirectory', () => {
    it('is the logs folder of the Hub data folder on every platform', () => {
        assert.equal(HubLogDirectory('win32', { APPDATA: 'C:\\Users\\a\\AppData\\Roaming' }), path.join('C:\\Users\\a\\AppData\\Roaming', 'UnityHub', 'logs'));
        assert.equal(HubLogDirectory('linux', { XDG_CONFIG_HOME: '/cfg' }), path.join('/cfg', 'UnityHub', 'logs'));
        assert.equal(HubLogDirectory('darwin', {}), path.join(os.homedir(), 'Library', 'Application Support', 'UnityHub', 'logs'));
    });
});

describe('ParseHubLogLine', () => {
    it('reads the level, module and message, with the context', () => {
        const entry = ParseHubLogLine('{"level":"error","time":"t","moduleName":"InstallDriver","msg":"Module android failed","context":{"code":"X"}}');
        assert.deepEqual(entry, { level: 'error', time: 't', module: 'InstallDriver', message: 'Module android failed {"code":"X"}' });
    });

    it('never keeps the value of a secret-looking key', () => {
        const entry = ParseHubLogLine('{"level":"info","msg":"m","context":{"accessToken":"abc","nested":{"password":"hunter22"},"ok":"fine"}}');
        assert.ok(entry);
        assert.ok(!entry.message.includes('abc'));
        assert.ok(!entry.message.includes('hunter22'));
        assert.ok(entry.message.includes('fine'));
    });

    it('keeps a line that is not JSON as plain text and drops blank lines', () => {
        assert.equal(ParseHubLogLine('plain text')?.message, 'plain text');
        assert.equal(ParseHubLogLine('   '), undefined);
    });
});

describe('FormatHubLogEntry', () => {
    it('masks emails and token-like strings', () => {
        const token = 'a'.repeat(40);
        const line = FormatHubLogEntry({ level: 'info', time: 't', module: 'm', message: `user me@example.com token ${token}` });
        assert.ok(!line.includes('me@example.com'));
        assert.ok(!line.includes(token));
    });
});

describe('ReadHubLogTail', () => {
    it('returns the last entries, oldest first', () => {
        const dir = tempDir();
        const lines = Array.from({ length: 10 }, (_, i) => JSON.stringify({ level: 'info', msg: `line ${i}` }));
        fs.writeFileSync(path.join(dir, 'cli-log.json'), lines.join('\n'));
        const entries = ReadHubLogTail(dir, 3);
        assert.deepEqual(entries.map(entry => entry.message), ['line 7', 'line 8', 'line 9']);
    });

    it('returns nothing when the log is missing', () => {
        assert.deepEqual(ReadHubLogTail(path.join(tempDir(), 'none')), []);
    });
});

describe('SummarizeHubErrors', () => {
    it('names the failed item and skips the items it blocked', () => {
        const entries = [
            { level: 'error', time: '', module: '', message: 'Module android failed to install: Error happened while executing the installer. Aborting.' },
            { level: 'error', time: '', module: '', message: 'Module cmake failed to install: Blocked because parent item "android" failed' },
            { level: 'info', time: '', module: '', message: 'done' },
        ];
        assert.deepEqual(SummarizeHubErrors(entries), ['Module android failed to install: Error happened while executing the installer. Aborting.']);
    });
});

describe('FormatHubLogEntry output safety', () => {
    it('is one line with no workflow command start', () => {
        const line = FormatHubLogEntry({ level: 'info', time: '', module: '', message: 'a\n::error::boom\r\n::endgroup::' });
        assert.ok(!line.includes('\n'));
        assert.ok(!line.includes('::'));
    });

    it('redacts secrets nested deeper than the depth limit', () => {
        const entry = ParseHubLogLine(JSON.stringify({ msg: 'm', context: { a: { b: { c: { d: { e: { f: { password: 'hunter22' } } } } } } } }));
        assert.ok(entry && !entry.message.includes('hunter22'));
    });
});
