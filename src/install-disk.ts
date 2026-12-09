import * as fs from 'fs';
import * as path from 'path';

const GIB = 1024 * 1024 * 1024;

/** What an editor needs on disk beyond its modules: the editor itself and its installer's working files. */
export const EDITOR_BASE_BYTES = 10 * GIB;

/** Extra room for the Android SDK, NDK and JDK that come with the Android module's child modules. */
export const ANDROID_CHILD_MODULES_BYTES = 5 * GIB;

/** Free space to keep beyond the estimate: installers extract next to their downloads, so an install peaks above its final size. */
export const FREE_SPACE_MARGIN_BYTES = 8 * GIB;

/** A size as the official CLI reports it. */
export interface CliSize {
    value?: number;
    unit?: string;
}

/** A module of `unity editors info`, with the sizes it reports. */
export interface CliModuleInfo {
    id: string;
    downloadSize?: CliSize;
    installedSize?: CliSize;
}

const UNIT_BYTES: { [unit: string]: number } = {
    BYTE: 1,
    KILOBYTE: 1024,
    MEGABYTE: 1024 * 1024,
    GIGABYTE: GIB,
};

/** A reported size in bytes; 0 when it is missing or in an unit this does not know. */
export function SizeToBytes(size: CliSize | undefined): number {
    const multiplier = UNIT_BYTES[String(size?.unit ?? 'BYTE').toUpperCase()];
    return typeof size?.value === 'number' && multiplier !== undefined ? size.value * multiplier : 0;
}

/**
 * The disk an install needs at its peak: the editor when it is not installed yet, and for each requested module its
 * download and its installed size, since an installer keeps both until it is done.
 * @param modules The release's modules from `unity editors info`, or undefined when they could not be read.
 * @param requested The module ids to install.
 * @param includeEditor Whether the editor itself is installed too.
 */
export function EstimateInstallBytes(modules: readonly CliModuleInfo[] | undefined, requested: readonly string[], includeEditor: boolean): number {
    let total = includeEditor ? EDITOR_BASE_BYTES : 0;

    for (const id of requested) {
        const module = modules?.find(candidate => candidate.id === id);
        total += SizeToBytes(module?.downloadSize) + SizeToBytes(module?.installedSize);
    }

    if (requested.includes('android')) {
        total += ANDROID_CHILD_MODULES_BYTES;
    }

    return total;
}

/** Free bytes on the volume that holds a path, using the nearest folder that exists; undefined when it cannot be read. */
export function FreeBytes(target: string): number | undefined {
    let current = path.resolve(target);

    for (let i = 0; i < 64; i++) {
        if (fs.existsSync(current)) {
            try {
                const stats = fs.statfsSync(current);
                return Number(stats.bavail) * Number(stats.bsize);
            } catch {
                return undefined;
            }
        }

        const parent = path.dirname(current);

        if (parent === current) {
            return undefined;
        }

        current = parent;
    }

    return undefined;
}

/** The drive roots that exist on a Windows host, such as `C:\` and `D:\`. */
export function WindowsDriveRoots(exists: (root: string) => boolean = fs.existsSync): string[] {
    const roots: string[] = [];

    for (let code = 'C'.charCodeAt(0); code <= 'Z'.charCodeAt(0); code++) {
        const root = `${String.fromCharCode(code)}:\\`;

        if (exists(root)) {
            roots.push(root);
        }
    }

    return roots;
}

export interface InstallRootChoice {
    /** The editor install folder to use. */
    installPath: string;
    /** Free bytes on the volume of the current install folder. */
    currentFree: number;
    /** Free bytes on the volume of the chosen folder. */
    chosenFree: number;
}

/**
 * Picks another drive for editor installs when the current one is too small for an install, which fails the module
 * installers with the official CLI's "Error happened while executing the installer" once the drive is full. Hosted
 * Windows runners keep about 28 GB free on C: and a lot more on D:.
 * @param currentInstallPath The folder editors install to now.
 * @param requiredBytes What the install needs, from {@link EstimateInstallBytes}.
 * @param roots The drive roots to consider.
 * @param free Reads the free bytes of a path.
 * @returns The folder to install to instead, or undefined when the current one has room or no other drive has more.
 */
export function ChooseInstallRoot(
    currentInstallPath: string,
    requiredBytes: number,
    roots: readonly string[],
    free: (target: string) => number | undefined = FreeBytes
): InstallRootChoice | undefined {
    const currentFree = free(currentInstallPath);
    const needed = requiredBytes + FREE_SPACE_MARGIN_BYTES;

    if (currentFree === undefined || currentFree >= needed) {
        return undefined;
    }

    // drive roots are Windows paths, so they are read as such on any host
    const currentRoot = path.win32.parse(path.win32.resolve(currentInstallPath)).root.toLowerCase();
    let best: { root: string; free: number } | undefined;

    for (const root of roots) {
        if (root.toLowerCase() === currentRoot) {
            continue;
        }

        const rootFree = free(root);

        if (rootFree !== undefined && rootFree >= needed && (!best || rootFree > best.free)) {
            best = { root, free: rootFree };
        }
    }

    return best ? { installPath: path.win32.join(best.root, 'Unity', 'Hub', 'Editor'), currentFree, chosenFree: best.free } : undefined;
}

/** Reads and writes the official CLI's global install path. */
export interface InstallPathStore {
    get(): Promise<string>;
    set(installPath: string): Promise<void>;
}

/**
 * Runs an action with the global install path switched, and puts the original back afterwards, also when the action
 * fails. The path is only restored when this call changed it.
 * @param store Reads and writes the install path.
 * @param original The path to restore.
 * @param temporary The path to run the action with.
 * @param action What runs with the temporary path.
 * @param warn Reports a path that could not be restored, which does not hide the action's own result.
 */
export async function RunWithInstallPath<T>(store: InstallPathStore, original: string, temporary: string, action: () => Promise<T>, warn: (message: string) => void): Promise<T> {
    try {
        await store.set(temporary);
        return await action();
    } finally {
        try {
            await store.set(original);
        } catch (error) {
            warn(`Could not restore the Unity Hub install path to ${original} (it is still ${temporary}): ${error}. Set it back with: unity editors install-path --set "${original}"`);
        }
    }
}
