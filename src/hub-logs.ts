import * as fs from 'fs';
import * as path from 'path';
import { HubDataDirectory } from './editor-uninstall';
import { Logger } from './logging';
import { SanitizeLogText } from './utilities';

/** The official CLI's own log, one JSON object per line. */
const HUB_CLI_LOG_NAME = 'cli-log.json';

/** How much of the log's end is read and printed. */
const MAX_TAIL_BYTES = 256 * 1024;
const MAX_TAIL_LINES = 80;
const MAX_LINE_LENGTH = 1500;

/** Keys whose values are never printed. */
const SECRET_KEY_PATTERN = /token|password|passwd|secret|authorization|cookie|credential|api[-_]?key|session/i;

/**
 * Unity Hub's log folder: `%APPDATA%\UnityHub\logs` on Windows, `~/Library/Application Support/UnityHub/logs` on
 * macOS and `$XDG_CONFIG_HOME|~/.config/UnityHub/logs` on Linux.
 */
export function HubLogDirectory(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string {
    return path.join(HubDataDirectory(platform, env), 'logs');
}

/** One entry of the official CLI's log. */
export interface HubLogEntry {
    level: string;
    time: string;
    module: string;
    message: string;
}

/** Replaces the values of secret-looking keys, at any depth. */
function redactObject(value: unknown, depth = 0): unknown {
    if (value === null || typeof value !== 'object') {
        return value;
    }

    // too deep to check each key, so nothing of it is printed
    if (depth > 6) {
        return '*****';
    }

    if (Array.isArray(value)) {
        return value.map(item => redactObject(item, depth + 1));
    }

    const result: { [key: string]: unknown } = {};

    for (const [key, item] of Object.entries(value)) {
        result[key] = SECRET_KEY_PATTERN.test(key) ? '*****' : redactObject(item, depth + 1);
    }

    return result;
}

/** Parses one line of the log; a line that is not JSON is kept as plain text. */
export function ParseHubLogLine(line: string): HubLogEntry | undefined {
    const text = line.trim();

    if (text.length === 0) {
        return undefined;
    }

    try {
        const parsed = JSON.parse(text) as { [key: string]: unknown };

        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            const safe = redactObject(parsed) as { [key: string]: unknown };
            const context = safe.context === undefined ? '' : ` ${JSON.stringify(safe.context)}`;
            return {
                level: String(safe.level ?? 'info'),
                time: String(safe.time ?? ''),
                module: String(safe.moduleName ?? ''),
                message: `${String(safe.msg ?? '')}${context}`,
            };
        }
    } catch {
        // not JSON: fall through
    }

    return { level: 'info', time: '', module: '', message: text };
}

/** Formats an entry as a single sanitized line: no emails and no token-like strings. */
export function FormatHubLogEntry(entry: HubLogEntry): string {
    const line = `${entry.time} ${entry.level} ${entry.module} ${entry.message}`.trim();
    // one line, and no `::` that could start a workflow command
    const safe = SanitizeLogText(line.replace(/[\r\n]+/g, ' ')).replace(/::/g, ': :');
    return safe.length > MAX_LINE_LENGTH ? `${safe.slice(0, MAX_LINE_LENGTH)}...` : safe;
}

/**
 * Reads the last entries of the official CLI's log.
 * @param directory The log folder. Defaults to Unity Hub's.
 * @param maxLines The most entries to return.
 * @returns The entries, oldest first, or an empty list when the log is missing or unreadable.
 */
export function ReadHubLogTail(directory: string = HubLogDirectory(), maxLines: number = MAX_TAIL_LINES): HubLogEntry[] {
    const file = path.join(directory, HUB_CLI_LOG_NAME);
    let fd: number | undefined;

    try {
        fd = fs.openSync(file, 'r');
        const size = fs.fstatSync(fd).size;
        const length = Math.min(size, MAX_TAIL_BYTES);
        const buffer = Buffer.alloc(length);
        fs.readSync(fd, buffer, 0, length, size - length);
        const lines = buffer.toString('utf-8').split(/\r?\n/);

        // a read that starts mid-file begins with a partial line
        if (size > length) {
            lines.shift();
        }

        return lines
            .map(ParseHubLogLine)
            .filter((entry): entry is HubLogEntry => entry !== undefined)
            .slice(-maxLines);
    } catch {
        return [];
    } finally {
        if (fd !== undefined) {
            try {
                fs.closeSync(fd);
            } catch {
                // nothing to do
            }
        }
    }
}

/**
 * The error-level messages of the entries, without repeats, so the failure that ends a run can name the real reason.
 * @param entries Entries from the log, oldest first.
 * @param maxMessages The most messages to return.
 */
export function SummarizeHubErrors(entries: readonly HubLogEntry[], maxMessages: number = 3): string[] {
    const seen = new Set<string>();
    const messages: string[] = [];

    for (const entry of entries) {
        if (entry.level !== 'error') {
            continue;
        }

        // the dependants of a failed item only repeat that it was blocked
        if (/Blocked because parent item/i.test(entry.message)) {
            continue;
        }

        const message = FormatHubLogEntry({ ...entry, time: '', level: '', module: '' });

        if (!seen.has(message)) {
            seen.add(message);
            messages.push(message);
        }
    }

    return messages.slice(0, maxMessages);
}

/**
 * Prints the end of the official CLI's log in a collapsed group, for a command that failed.
 * @param command The command that failed, for the group title.
 * @param directory The log folder. Defaults to Unity Hub's.
 * @returns The distinct error messages the log holds, to add to the error that ends the run.
 */
export function ReportHubLogOnFailure(command: string, directory: string = HubLogDirectory()): string[] {
    const logger = Logger.instance;
    const entries = ReadHubLogTail(directory);

    if (entries.length === 0) {
        logger.warn(`No Unity Hub log was found in ${directory}`);
        return [];
    }

    logger.startGroup(`Unity Hub log after "${command}" failed (${path.join(directory, HUB_CLI_LOG_NAME)})`);

    for (const entry of entries) {
        logger.info(FormatHubLogEntry(entry));
    }

    logger.endGroup();
    return SummarizeHubErrors(EntriesOfLastInvocation(entries, command));
}

/**
 * The entries from the last time the CLI started the given command, so the errors of an earlier command in the same log are not blamed.
 * @param entries Entries from the log, oldest first.
 * @param command The official CLI command, such as `install`.
 */
export function EntriesOfLastInvocation(entries: readonly HubLogEntry[], command: string): HubLogEntry[] {
    const marker = `"command":"${command}`;

    for (let i = entries.length - 1; i >= 0; i--) {
        const message = entries[i]?.message ?? '';

        if (message.startsWith('CLI invocation started') && message.includes(marker)) {
            return entries.slice(i);
        }
    }

    return [...entries];
}
