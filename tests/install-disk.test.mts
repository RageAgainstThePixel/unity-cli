import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as path from 'path';
import {
    ChooseInstallRoot,
    EstimateInstallBytes,
    FREE_SPACE_MARGIN_BYTES,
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
