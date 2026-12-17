import { Logger, LogLevel } from './logging';
import { UnitySecurityAlertError } from './unity-security';
import { UNITY_CLI_TESTS_FAILED_EXIT_CODE, UnityCliError } from './unity-cli';

/** Annotation title for a failure a later rerun can clear because a license seat was taken. */
export const LICENSE_EXHAUSTED_MARKER = 'unity-license-exhausted';

/** Annotation title for a network or CDN failure a later rerun can clear. */
export const TRANSIENT_FAILURE_MARKER = 'unity-transient-failure';

// only phrases that name a seat or activation limit: the licensing client's generic "seat activation failed" and
// "acquiring license failed" also cover a wrong password or a revoked license, which a rerun would only repeat.
// Literal alternations only, so matching stays linear on any message.
const LICENSE_EXHAUSTED_PATTERN = /activations? limit|maximum number of activations|max activations|no free seats?|no available seats?|seat limit|0 free entitlements|sign-in rate limit|no remaining license|429 too many requests/i;
// a refused connection usually means a wrong host or port, which a rerun repeats, so it is not listed; "retryable exit code"
// is the installer's network, install-locked or timeout exit after its own retry
const TRANSIENT_PATTERN = /HTTP 5\d\d|Bad Gateway|Service Unavailable|Gateway Time-?out|ECONNRESET|ECONNABORTED|ETIMEDOUT|EAI_AGAIN|socket hang up|retryable exit code/i;
// Gradle lines for a dependency download that failed; Maven Central answers shared runner addresses with 429 now and then,
// and Gradle then fails the whole resolution even when another repository has the artifact
const GRADLE_DOWNLOAD_PATTERN = /could not resolve plugin artifact|Failed to get resource: (?:GET|HEAD)|Received status code (?:429|5\d\d)|Could not (?:GET|HEAD) '/i;

/** Prefixes the Gradle line a failed run names, so the failure is marked transient rather than by the line's wording. */
export const GRADLE_DOWNLOAD_FAILURE = 'Gradle could not download a dependency';

/**
 * The marker for a failure a rerun after other jobs finish can clear, if the message names one.
 * @param message The error message.
 * @returns The marker, or undefined for a failure a rerun would repeat.
 */
export function ClassifyFailure(message: string): string | undefined {
    // only classify the final failure, not an earlier CLI error appended as context after a fallback
    const primary = message.split('\nBefore the fallback:')[0] ?? message;

    // ahead of the license check, whose "429 too many requests" a Gradle line can also contain
    if (primary.includes(GRADLE_DOWNLOAD_FAILURE)) {
        return TRANSIENT_FAILURE_MARKER;
    }

    if (LICENSE_EXHAUSTED_PATTERN.test(primary)) {
        return LICENSE_EXHAUSTED_MARKER;
    }

    // Node reports a download cut off mid-stream with a bare "aborted"
    if (TRANSIENT_PATTERN.test(primary) || /^(Error: )?aborted$/.test(primary.trim())) {
        return TRANSIENT_FAILURE_MARKER;
    }

    return undefined;
}

/**
 * The first line that names an exhausted license seat, such as the licensing client's "0 free entitlements" in the
 * Editor log of a run that stopped on exit 198, so the error that ends the run can carry it.
 * @param lines The lines to look through.
 * @returns The line, trimmed, or undefined when none names one.
 */
export function FindLicenseExhaustedLine(lines: readonly string[]): string | undefined {
    return lines.map(line => line.trim()).find(line => ClassifyFailure(line) === LICENSE_EXHAUSTED_MARKER);
}

/**
 * The first line that names a Gradle dependency download that failed, such as "could not resolve plugin artifact" in
 * the Editor log of an Android build, so the error that ends the run can carry it.
 * @param lines The lines to look through.
 * @returns The line, trimmed, or undefined when none names one.
 */
export function FindGradleDownloadLine(lines: readonly string[]): string | undefined {
    return lines.map(line => line.trim()).find(line => GRADLE_DOWNLOAD_PATTERN.test(line));
}

/**
 * Logs a command failure. Failures a rerun can clear get a notice annotation titled with their marker, which the
 * rerun workflow looks for; every failure is then logged as an error as before. The marker is a notice because GitHub
 * keeps only 10 error annotations per step, and a step that already reported editor errors would drop it.
 * @param error The error that ended the command.
 */
export function ReportFailure(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);

    // a titled error annotation, so the alert reads as Unity's own on the run summary; a rerun would only repeat it
    if (error instanceof UnitySecurityAlertError) {
        Logger.instance.annotate(LogLevel.ERROR, message, undefined, undefined, undefined, undefined, undefined, error.title);
        return;
    }

    // the official CLI's exit 8 means tests ran and failed, which a rerun repeats whatever the message says
    const marker = error instanceof UnityCliError && error.exitCode === UNITY_CLI_TESTS_FAILED_EXIT_CODE
        ? undefined
        : ClassifyFailure(message);

    if (marker) {
        Logger.instance.annotate(LogLevel.INFO, `Retryable failure: ${message}`, undefined, undefined, undefined, undefined, undefined, marker);
    }

    // the official CLI already annotated its own error in github format, so this line stays in the log only, at every log level
    if (error instanceof UnityCliError && error.annotated) {
        Logger.instance.ci(message);
        return;
    }

    Logger.instance.error(message);
}
