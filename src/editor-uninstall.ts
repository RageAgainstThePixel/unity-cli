import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Logger } from './logging';
import { getExecutableArchitectures, resolveEditorExecutable } from './unity-installer';

/** The process and file system calls an editor uninstall makes, swappable in tests. */
export interface EditorUninstallDeps {
    platform: NodeJS.Platform;
    /** Runs a command with no window and resolves with its exit code. */
    run(command: string, args: string[]): Promise<number>;
    exists(target: string): boolean;
    remove(target: string): Promise<void>;
    delay(ms: number): Promise<void>;
    /** Whether the process runs as root, so macOS and Linux removal needs no sudo. */
    isRoot(): boolean;
}

export const DefaultEditorUninstallDeps: EditorUninstallDeps = {
    platform: process.platform,
    run: (command, args) => new Promise<number>((resolve, reject) => {
        const child = spawn(command, args, { shell: false, stdio: 'inherit', windowsHide: true });
        child.once('error', reject);
        child.once('close', code => resolve(code ?? 1));
    }),
    exists: target => fs.existsSync(target),
    remove: target => fs.promises.rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 1000 }),
    delay: ms => new Promise(resolve => setTimeout(resolve, ms)),
    isRoot: () => typeof process.getuid === 'function' && process.getuid() === 0,
};

/**
 * Whether official CLI output says it has no editor for the requested version.
 * @param output The CLI's stdout and stderr.
 */
export function IsEditorNotFound(output: string): boolean {
    return /No editor found/i.test(output);
}

/**
 * The editor install folder that holds an editor executable: `<root>/Editor/Unity.exe` on Windows,
 * `<root>/Editor/Unity` on Linux and `<root>/Unity.app/Contents/MacOS/Unity` on macOS.
 * @param editorPath The editor executable.
 * @param platform The platform the editor is installed on.
 */
export function EditorInstallRoot(editorPath: string, platform: NodeJS.Platform = process.platform): string {
    const p = platform === 'win32' ? path.win32 : path.posix;
    const levels = platform === 'darwin' ? 4 : 2;
    let root = p.normalize(editorPath);

    for (let i = 0; i < levels; i++) {
        root = p.dirname(root);
    }

    return root;
}

/**
 * Throws unless a path is a Unity editor executable in its install layout: `Editor/Unity.exe` on Windows,
 * `Editor/Unity` on Linux and `Unity.app/Contents/MacOS/Unity` on macOS, so no other file's folder is removed.
 * @param editorPath The editor executable.
 * @param platform The platform the editor is installed on.
 */
export function AssertEditorLayout(editorPath: string, platform: NodeJS.Platform = process.platform): void {
    const p = platform === 'win32' ? path.win32 : path.posix;
    const parts = p.normalize(editorPath).split(/[\\/]+/);
    const tail = (count: number) => parts.slice(-count).join('/');
    const fold = (value: string) => platform === 'win32' || platform === 'darwin' ? value.toLowerCase() : value;
    const expected = platform === 'win32' ? 'Editor/Unity.exe' : platform === 'darwin' ? 'Unity.app/Contents/MacOS/Unity' : 'Editor/Unity';
    const count = expected.split('/').length;

    if (parts.length <= count + 1 || fold(tail(count)) !== fold(expected)) {
        throw new Error(`Not a Unity Editor executable in its install folder (expected .../${expected}): ${editorPath}`);
    }
}

/** Whether a folder name carries an editor version (6000.1.9f1, Unity 5.6.7f1), so removing it can't take a shared folder. */
function isVersionFolder(folder: string, platform: NodeJS.Platform): boolean {
    const p = platform === 'win32' ? path.win32 : path.posix;
    return /\d+\.\d+\.\d+/.test(p.basename(folder));
}

/**
 * Removes an installed editor without the official CLI, as v3 did: `Editor\Uninstall.exe /S` on Windows,
 * then the leftover install folder; `rm -rf` of the install folder on macOS and Linux. Throws if the folder is still there.
 * @param editorPath The editor executable.
 * @param deps Process and file system calls.
 * @param timeoutMs How long to wait for the Windows uninstaller to remove the editor.
 */
export async function UninstallEditorFromDisk(editorPath: string, deps: EditorUninstallDeps = DefaultEditorUninstallDeps, timeoutMs: number = 10 * 60 * 1000): Promise<void> {
    const logger = Logger.instance;
    const p = deps.platform === 'win32' ? path.win32 : path.posix;
    AssertEditorLayout(editorPath, deps.platform);
    const root = EditorInstallRoot(editorPath, deps.platform);

    if (deps.platform === 'win32') {
        const editorDir = p.dirname(editorPath);
        // an editor outside a version folder, such as C:\Unity\Editor, only loses its Editor folder
        const target = isVersionFolder(root, deps.platform) ? root : editorDir;
        const uninstaller = p.join(editorDir, 'Uninstall.exe');

        if (deps.exists(uninstaller)) {
            logger.info(`Running ${uninstaller} /S`);
            const exitCode = await deps.run(uninstaller, ['/S']);

            if (exitCode !== 0) {
                logger.warn(`${uninstaller} exited with code ${exitCode}`);
            }

            // the uninstaller relaunches itself from a temp copy and exits first, so the files go after it returns
            const deadline = Date.now() + timeoutMs;

            while (deps.exists(editorPath) && Date.now() < deadline) {
                await deps.delay(1000);
            }
        } else {
            logger.warn(`No uninstaller at ${uninstaller}; removing ${target}`);
        }

        if (deps.exists(target)) {
            await deps.remove(target);
        }

        if (deps.exists(target)) {
            throw new Error(`Failed to uninstall the Unity Editor: ${target} still exists.`);
        }

        logger.info(`Uninstalled the Unity Editor at ${target}`);
        return;
    }

    if (!isVersionFolder(root, deps.platform)) {
        throw new Error(`Refusing to remove ${root}: its name has no editor version.`);
    }

    const [command, args] = deps.isRoot() ? ['rm', ['-rf', root]] as const : ['sudo', ['rm', '-rf', root]] as const;
    logger.info(`${command} ${args.join(' ')}`);
    const exitCode = await deps.run(command, [...args]);

    if (exitCode !== 0 || deps.exists(root)) {
        throw new Error(`Failed to uninstall the Unity Editor: ${root} still exists (exit code ${exitCode}).`);
    }

    logger.info(`Uninstalled the Unity Editor at ${root}`);
}

/** Unity Hub's data folder, which holds its editors list (editors-v2.json) and custom install path (secondaryInstallPath.json). */
export function HubDataDirectory(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string {
    switch (platform) {
        case 'win32':
            return path.join(env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'UnityHub');
        case 'darwin':
            return path.join(os.homedir(), 'Library', 'Application Support', 'UnityHub');
        default:
            return path.join(env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'UnityHub');
    }
}

/** Unity Hub's default editor install folder. */
export function DefaultHubInstallPath(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string {
    switch (platform) {
        case 'win32':
            return path.join(env.ProgramFiles || 'C:\\Program Files', 'Unity', 'Hub', 'Editor');
        case 'darwin':
            return '/Applications/Unity/Hub/Editor';
        default:
            return path.join(os.homedir(), 'Unity', 'Hub', 'Editor');
    }
}

/** Reads a JSON file, or undefined when it is missing or not JSON. */
function readJson(file: string): unknown {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf-8'));
    } catch {
        return undefined;
    }
}

/**
 * The folders to look for an editor in: the given ones, Unity Hub's custom install path and its default one.
 * @param extra Folders to search first, such as the official CLI's install path.
 * @param hubDataDir Unity Hub's data folder.
 */
export function EditorSearchDirectories(extra: (string | undefined)[], hubDataDir: string = HubDataDirectory()): string[] {
    const secondary = readJson(path.join(hubDataDir, 'secondaryInstallPath.json'));
    const dirs = [...extra, typeof secondary === 'string' ? secondary : undefined, DefaultHubInstallPath()];
    const seen = new Set<string>();
    return dirs.filter((dir): dir is string => {
        if (!dir) { return false; }
        const key = path.resolve(dir).toLowerCase();
        if (seen.has(key)) { return false; }
        seen.add(key);
        return true;
    });
}

/**
 * Finds an installed editor on disk by its full version, in Unity Hub's editors list and the install folders.
 * @param version The full editor version, e.g. 6000.1.9f1.
 * @param architecture The editor architecture (x86_64 or arm64), if one was requested.
 * @param searchDirs The install folders to look in.
 * @param hubDataDir Unity Hub's data folder.
 * @returns The editor executable, or undefined when none is found.
 */
export function FindEditorOnDisk(version: string, architecture: string | undefined, searchDirs: string[], hubDataDir: string = HubDataDirectory()): string | undefined {
    const arch = architecture?.toLowerCase();
    // a binary known to be another architecture is skipped; one whose header can't be read is kept, as findCliEditor does
    const matches = (editorPath: string | undefined): editorPath is string => {
        if (!editorPath) { return false; }
        if (!arch) { return true; }
        const architectures = getExecutableArchitectures(editorPath);
        return !architectures || architectures.some(a => a.toLowerCase() === arch);
    };
    const hubList = readJson(path.join(hubDataDir, 'editors-v2.json')) as { data?: { version?: string; location?: string[] | string; architecture?: string }[] } | undefined;

    for (const entry of Array.isArray(hubList?.data) ? hubList.data : []) {
        if (entry?.version !== version || (arch && entry.architecture && entry.architecture.toLowerCase() !== arch)) {
            continue;
        }

        const location = Array.isArray(entry.location) ? entry.location[0] : entry.location;
        const editorPath = resolveEditorExecutable(location);

        if (matches(editorPath)) {
            return editorPath;
        }
    }

    const folders = [
        ...(arch ? [`${version}-${arch}`] : ['x86_64', 'arm64'].map(a => `${version}-${a}`)),
        version,
        `Unity ${version}`,
    ];

    for (const dir of searchDirs) {
        for (const folder of folders) {
            const editorPath = resolveEditorExecutable(path.join(dir, folder));

            if (matches(editorPath)) {
                return editorPath;
            }
        }
    }

    return undefined;
}
