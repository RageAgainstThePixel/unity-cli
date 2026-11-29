import { describe, it, afterEach } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    EditorInstallRoot,
    EditorSearchDirectories,
    FindEditorOnDisk,
    IsEditorNotFound,
    UninstallEditorFromDisk,
} from '../dist/editor-uninstall.js';
import type { EditorUninstallDeps } from '../dist/editor-uninstall.js';

/** Mocked process and file system calls over an in-memory set of paths. */
function fakeDeps(platform: NodeJS.Platform, files: string[], onRun: (command: string, args: string[], files: Set<string>) => number) {
    const existing = new Set(files);
    const runs: { command: string; args: string[] }[] = [];
    const removed: string[] = [];
    const deps: EditorUninstallDeps = {
        platform,
        run: async (command, args) => {
            runs.push({ command, args });
            return onRun(command, args, existing);
        },
        exists: target => existing.has(target),
        remove: async target => {
            removed.push(target);
            for (const file of [...existing]) {
                if (file === target || file.startsWith(`${target}${platform === 'win32' ? '\\' : '/'}`)) {
                    existing.delete(file);
                }
            }
        },
        delay: async () => { },
        isRoot: () => false,
    };
    return { deps, runs, removed, existing };
}

describe('IsEditorNotFound', () => {
    it('matches the official CLI error', () => {
        assert.equal(IsEditorNotFound('Error: No editor found for version "6000.1.9f1".'), true);
        assert.equal(IsEditorNotFound('Error: something else'), false);
    });
});

describe('EditorInstallRoot', () => {
    it('walks up from the executable on each platform', () => {
        assert.equal(EditorInstallRoot('C:\\Program Files\\Unity\\Hub\\Editor\\6000.1.9f1\\Editor\\Unity.exe', 'win32'), 'C:\\Program Files\\Unity\\Hub\\Editor\\6000.1.9f1');
        assert.equal(EditorInstallRoot('/Applications/Unity/Hub/Editor/6000.1.9f1/Unity.app/Contents/MacOS/Unity', 'darwin'), '/Applications/Unity/Hub/Editor/6000.1.9f1');
        assert.equal(EditorInstallRoot('/home/u/Unity/Hub/Editor/6000.1.9f1/Editor/Unity', 'linux'), '/home/u/Unity/Hub/Editor/6000.1.9f1');
    });
});

describe('UninstallEditorFromDisk on Windows', () => {
    const root = 'C:\\Program Files\\Unity\\Hub\\Editor\\6000.1.9f1';
    const exe = `${root}\\Editor\\Unity.exe`;
    const uninstaller = `${root}\\Editor\\Uninstall.exe`;

    it('runs Uninstall.exe /S, waits for the editor to go and removes the leftover folder', async () => {
        let polls = 0;
        const { deps, runs, removed, existing } = fakeDeps('win32', [root, `${root}\\Editor`, exe, uninstaller, `${root}\\modules.json`], () => 0);
        const exists = deps.exists;
        // the uninstaller's temp copy removes the editor a few polls after the launched process exits
        deps.exists = target => {
            if (target === exe && runs.length > 0 && ++polls >= 3) {
                existing.delete(exe);
                existing.delete(uninstaller);
            }
            return exists(target);
        };
        await UninstallEditorFromDisk(exe, deps);
        assert.deepEqual(runs, [{ command: uninstaller, args: ['/S'] }]);
        assert.ok(polls >= 3);
        assert.deepEqual(removed, [root]);
        assert.equal(existing.has(root), false);
    });

    it('removes the folder when there is no uninstaller', async () => {
        const { deps, runs, removed } = fakeDeps('win32', [root, `${root}\\Editor`, exe], () => 0);
        await UninstallEditorFromDisk(exe, deps);
        assert.equal(runs.length, 0);
        assert.deepEqual(removed, [root]);
    });

    it('fails when the folder is still there', async () => {
        const { deps } = fakeDeps('win32', [root, `${root}\\Editor`, exe, uninstaller], () => 1);
        deps.remove = async () => { };
        await assert.rejects(UninstallEditorFromDisk(exe, deps, 0), /still exists/);
    });

    it('refuses a file that is not the editor executable', async () => {
        const { deps, runs, removed } = fakeDeps('win32', ['C:\\work', 'C:\\work\\README.md'], () => 0);
        await assert.rejects(UninstallEditorFromDisk('C:\\work\\README.md', deps), /Not a Unity Editor executable/);
        await assert.rejects(UninstallEditorFromDisk('C:\\6000.1.9f1\\custom\\Unity.exe', deps), /Not a Unity Editor executable/);
        assert.equal(runs.length + removed.length, 0);
    });

    it('only removes the Editor folder of an install outside a version folder', async () => {
        const { deps, removed } = fakeDeps('win32', ['C:\\Unity', 'C:\\Unity\\Editor', 'C:\\Unity\\Editor\\Unity.exe'], () => 0);
        await UninstallEditorFromDisk('C:\\Unity\\Editor\\Unity.exe', deps);
        assert.deepEqual(removed, ['C:\\Unity\\Editor']);
    });
});

describe('UninstallEditorFromDisk on macOS and Linux', () => {
    const root = '/Applications/Unity/Hub/Editor/6000.1.9f1';
    const exe = `${root}/Unity.app/Contents/MacOS/Unity`;

    it('removes the install folder with sudo rm -rf', async () => {
        const { deps, runs } = fakeDeps('darwin', [root, exe], (_command, _args, files) => {
            files.delete(root);
            files.delete(exe);
            return 0;
        });
        await UninstallEditorFromDisk(exe, deps);
        assert.deepEqual(runs, [{ command: 'sudo', args: ['rm', '-rf', root] }]);
    });

    it('skips sudo as root', async () => {
        const linuxRoot = '/opt/unity/6000.1.9f1';
        const { deps, runs } = fakeDeps('linux', [linuxRoot], (_command, _args, files) => {
            files.delete(linuxRoot);
            return 0;
        });
        deps.isRoot = () => true;
        await UninstallEditorFromDisk(`${linuxRoot}/Editor/Unity`, deps);
        assert.deepEqual(runs, [{ command: 'rm', args: ['-rf', linuxRoot] }]);
    });

    it('refuses a flat layout', async () => {
        const { deps, runs } = fakeDeps('linux', ['/opt/6000.1.9f1'], () => 0);
        await assert.rejects(UninstallEditorFromDisk('/opt/6000.1.9f1/custom/Unity', deps), /Not a Unity Editor executable/);
        await assert.rejects(UninstallEditorFromDisk('/opt/6000.1.9f1/Unity.app/Contents/MacOS/Unity', { ...deps, platform: 'linux' }), /Not a Unity Editor executable/);
        assert.equal(runs.length, 0);
    });

    it('refuses a folder without a version in its name', async () => {
        const { deps, runs } = fakeDeps('linux', ['/opt/unity'], () => 0);
        await assert.rejects(UninstallEditorFromDisk('/opt/unity/Editor/Unity', deps), /Refusing/);
        assert.equal(runs.length, 0);
    });

    it('fails when rm leaves the folder', async () => {
        const { deps } = fakeDeps('linux', ['/opt/unity/6000.1.9f1'], () => 1);
        await assert.rejects(UninstallEditorFromDisk('/opt/unity/6000.1.9f1/Editor/Unity', deps), /still exists/);
    });
});

describe('FindEditorOnDisk', () => {
    const temp: string[] = [];

    afterEach(() => {
        for (const dir of temp.splice(0)) {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    /** Makes a fake editor executable under an install folder. */
    function makeEditor(installDir: string, folder: string): string {
        const exe = process.platform === 'darwin'
            ? path.join(installDir, folder, 'Unity.app', 'Contents', 'MacOS', 'Unity')
            : path.join(installDir, folder, 'Editor', process.platform === 'win32' ? 'Unity.exe' : 'Unity');
        fs.mkdirSync(path.dirname(exe), { recursive: true });
        fs.writeFileSync(exe, '');
        return exe;
    }

    function tempDir(): string {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unity-cli-uninstall-'));
        temp.push(dir);
        return dir;
    }

    it('finds a version folder in the Hub custom install path', () => {
        const hub = tempDir();
        const install = tempDir();
        fs.writeFileSync(path.join(hub, 'secondaryInstallPath.json'), JSON.stringify(install));
        const exe = makeEditor(install, '6000.1.9f1');
        assert.equal(FindEditorOnDisk('6000.1.9f1', undefined, EditorSearchDirectories([], hub), hub), exe);
    });

    it('prefers the Hub editors list', () => {
        const hub = tempDir();
        const elsewhere = tempDir();
        const exe = makeEditor(elsewhere, 'custom');
        fs.writeFileSync(path.join(hub, 'editors-v2.json'), JSON.stringify({
            schema_version: '2',
            data: [{ version: '6000.1.9f1', location: [exe], manual: false, architecture: 'x86_64' }],
        }));
        assert.equal(FindEditorOnDisk('6000.1.9f1', undefined, [], hub), exe);
        assert.equal(FindEditorOnDisk('6000.1.9f1', 'arm64', [], hub), undefined);
    });

    it('skips a macOS binary of another architecture', { skip: process.platform !== 'darwin' }, () => {
        const hub = tempDir();
        const install = tempDir();
        const exe = makeEditor(install, '6000.1.9f1');
        const header = Buffer.alloc(32);
        header.writeUInt32BE(0xcffaedfe, 0);
        header.writeUInt32LE(0x01000007, 4);
        fs.writeFileSync(exe, header);
        assert.equal(FindEditorOnDisk('6000.1.9f1', 'arm64', [install], hub), undefined);
        assert.equal(FindEditorOnDisk('6000.1.9f1', 'x86_64', [install], hub), exe);
    });

    it('matches architecture folders and returns undefined when nothing is installed', () => {
        const hub = tempDir();
        const install = tempDir();
        const exe = makeEditor(install, '6000.1.9f1-arm64');
        assert.equal(FindEditorOnDisk('6000.1.9f1', 'arm64', [install], hub), exe);
        assert.equal(FindEditorOnDisk('6000.2.0f1', undefined, [install], hub), undefined);
    });
});
