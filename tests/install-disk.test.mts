import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as path from 'path';
import {
    ChooseInstallRoot,
    EstimateInstallBytes,
    FREE_SPACE_MARGIN_BYTES,
    RunWithInstallPath,
    SizeToBytes,
    WindowsDriveRoots,
} from '../dist/install-disk.js';

const GIB = 1024 * 1024 * 1024;
const modules = [
    { id: 'android', downloadSize: { value: 2 * GIB, unit: 'BYTE' }, installedSize: { value: 8 * GIB, unit: 'BYTE' } },
    { id: 'windows-il2cpp', downloadSize: { value: 1 * GIB, unit: 'BYTE' }, installedSize: { value: 1 * GIB, unit: 'BYTE' } },
];

describe('SizeToBytes', () => {
    it('converts the units the CLI reports and ignores what it does not know', () => {
        assert.equal(SizeToBytes({ value: 5, unit: 'BYTE' }), 5);
        assert.equal(SizeToBytes({ value: 2, unit: 'MEGABYTE' }), 2 * 1024 * 1024);
        assert.equal(SizeToBytes({ value: 2, unit: 'PARSEC' }), 0);
        assert.equal(SizeToBytes(undefined), 0);
    });
});

describe('EstimateInstallBytes', () => {
    it('adds download and installed size of each module, the editor and the Android children', () => {
        const withEditor = EstimateInstallBytes(modules, ['android', 'windows-il2cpp'], true);
        const modulesOnly = EstimateInstallBytes(modules, ['android', 'windows-il2cpp'], false);
        assert.equal(withEditor - modulesOnly, 10 * GIB);
        assert.equal(modulesOnly, (2 + 8 + 1 + 1 + 5) * GIB);
    });

    it('counts an unknown module as nothing', () => {
        assert.equal(EstimateInstallBytes(modules, ['nope'], false), 0);
        assert.equal(EstimateInstallBytes(undefined, ['windows-il2cpp'], false), 0);
    });
});

describe('WindowsDriveRoots', () => {
    it('lists the drives that exist', () => {
        assert.deepEqual(WindowsDriveRoots(root => root === 'C:\\' || root === 'D:\\'), ['C:\\', 'D:\\']);
    });
});

describe('ChooseInstallRoot', () => {
    const current = 'C:\\Program Files\\Unity\\Hub\\Editor';
    const freeOf = (map: { [root: string]: number }) => (target: string) => map[path.win32.parse(target).root.toUpperCase()];

    it('keeps the current folder when it has room', () => {
        assert.equal(ChooseInstallRoot(current, 10 * GIB, ['C:\\', 'D:\\'], freeOf({ 'C:\\': 60 * GIB, 'D:\\': 200 * GIB })), undefined);
    });

    it('moves to the drive with the most room when the current one is too small', () => {
        const choice = ChooseInstallRoot(current, 30 * GIB, ['C:\\', 'D:\\', 'E:\\'], freeOf({ 'C:\\': 28 * GIB, 'D:\\': 200 * GIB, 'E:\\': 100 * GIB }));
        assert.equal(choice?.installPath, path.win32.join('D:\\', 'Unity', 'Hub', 'Editor'));
        assert.equal(choice?.currentFree, 28 * GIB);
    });

    it('keeps the current folder when no other drive has room either', () => {
        assert.equal(ChooseInstallRoot(current, 30 * GIB, ['C:\\', 'D:\\'], freeOf({ 'C:\\': 28 * GIB, 'D:\\': 30 * GIB + FREE_SPACE_MARGIN_BYTES - 1 })), undefined);
    });

    it('keeps the current folder when its free space cannot be read', () => {
        assert.equal(ChooseInstallRoot(current, 30 * GIB, ['C:\\', 'D:\\'], () => undefined), undefined);
    });
});

describe('RunWithInstallPath', () => {
    const makeStore = (initial: string, failSetTo?: string) => {
        const state = { path: initial, sets: [] as string[] };
        return {
            state,
            store: {
                get: async () => state.path,
                set: async (value: string) => {
                    if (value === failSetTo) {
                        throw new Error('set failed');
                    }

                    state.sets.push(value);
                    state.path = value;
                },
            },
        };
    };

    it('uses the temporary path during the action and restores the original after it', async () => {
        const { state, store } = makeStore('C:\\Hub');
        const seen: string[] = [];
        const result = await RunWithInstallPath(store, 'C:\\Hub', 'D:\\Hub', async () => { seen.push(state.path); return 42; }, () => { });
        assert.equal(result, 42);
        assert.deepEqual(seen, ['D:\\Hub']);
        assert.equal(state.path, 'C:\\Hub');
        assert.deepEqual(state.sets, ['D:\\Hub', 'C:\\Hub']);
    });

    it('restores the original when the action fails and rethrows its error', async () => {
        const { state, store } = makeStore('C:\\Hub');
        await assert.rejects(RunWithInstallPath(store, 'C:\\Hub', 'D:\\Hub', async () => { throw new Error('boom'); }, () => { }), /boom/);
        assert.equal(state.path, 'C:\\Hub');
    });

    it('warns with the command to put it back when the restore fails, without hiding the result', async () => {
        const { store } = makeStore('C:\\Hub', 'C:\\Hub');
        const warnings: string[] = [];
        const result = await RunWithInstallPath(store, 'C:\\Hub', 'D:\\Hub', async () => 'ok', message => warnings.push(message));
        assert.equal(result, 'ok');
        assert.equal(warnings.length, 1);
        assert.match(warnings[0]!, /install-path --set "C:\\Hub"/);
    });

    it('does not run the action or change anything else when the switch fails, and still tries to restore', async () => {
        const { state, store } = makeStore('C:\\Hub', 'D:\\Hub');
        let ran = false;
        await assert.rejects(RunWithInstallPath(store, 'C:\\Hub', 'D:\\Hub', async () => { ran = true; }, () => { }), /set failed/);
        assert.equal(ran, false);
        assert.equal(state.path, 'C:\\Hub');
    });
});