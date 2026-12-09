/** One entry of `unity editors verify <version> --json`'s `data.components`, as the CLI reports it. */
export interface CliVerifyComponent {
    component?: string;
    kind?: string;
    status?: string;
    path?: string;
}

/**
 * The requested modules that `unity editors verify` does not report as present. The command lists the editor and every
 * installed module by its id with a status of `ok` once its files are on disk.
 * @param data The `data` of the command's JSON result.
 * @param requested The module ids that must be installed.
 * @returns The ids that are missing or not ok, or undefined when the result does not have the expected shape.
 */
export function FindMissingModules(data: unknown, requested: readonly string[]): string[] | undefined {
    const components = (data as { components?: unknown } | null | undefined)?.components;

    if (!Array.isArray(components)) {
        return undefined;
    }

    const present = new Set<string>();

    for (const entry of components as CliVerifyComponent[]) {
        if (entry && entry.kind === 'module' && typeof entry.component === 'string' && entry.status === 'ok') {
            present.add(entry.component);
        }
    }

    return requested.filter(id => !present.has(id));
}
