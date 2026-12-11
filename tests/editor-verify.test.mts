import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import { FindMissingModules } from '../dist/editor-verify.js';

// the output of `unity editors verify 6000.0.85f2 --json` (Unity CLI 1.3.0) on a hosted Windows runner
const fixture = JSON.parse(fs.readFileSync(new URL('./fixtures/cli/editors-verify-windows-6000.0.85f2.json', import.meta.url), 'utf-8'));

describe('FindMissingModules', () => {
    it('finds nothing missing when every requested module is reported ok', () => {
        assert.deepEqual(FindMissingModules(fixture.data, ['android', 'universal-windows-platform', 'windows-server']), []);
    });

    it('names a requested module the editor does not have', () => {
        assert.deepEqual(FindMissingModules(fixture.data, ['android', 'ios']), ['ios']);
    });

    it('does not count a component that is not ok, or one that is not a module', () => {
        const data = {
            components: [
                { component: 'editor', kind: 'editor', status: 'ok' },
                { component: 'android', kind: 'module', status: 'missing' },
            ],
        };
        assert.deepEqual(FindMissingModules(data, ['android', 'editor']), ['android', 'editor']);
    });

    it('returns undefined when the result has no component list', () => {
        assert.equal(FindMissingModules(null, ['android']), undefined);
        assert.equal(FindMissingModules({ modules: [] }, ['android']), undefined);
    });
});
