import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { spawn } from 'child_process';
import { Logger, LogLevel } from './logging';
import { UnityEditor } from './unity-editor';
import {
    FormatCliWarning,
    GetLegacySecurityAlert,
    GetUnitySecurityAlert,
    IsSecurityAlertAllowedByEnv,
    IsSecurityCliWarning,
    ReportUnitySecurityAlert,
} from './unity-security';
import { UnityVersion } from './unity-version';
import { FindAbsolutePath, HasErrorAnnotation, UnityCli, UnityCliError } from './unity-cli';
import { IsPathUnder } from './process-tracker';
import { ClearExecutableStack } from './elf';
import { ReportHubLogOnFailure } from './hub-logs';
import { DefaultHubInstallPath } from './editor-uninstall';
import { FindMissingModules } from './editor-verify';
import { ChooseInstallRoot, RunWithInstallPath, CliModuleInfo, EstimateInstallBytes, WindowsDriveRoots } from './install-disk';
import {
    DownloadFile,
    FetchText,
    RetryApiCall,
    DownloadOptions,
    Exec,
    GetTempDir,
} from './utilities';
import {
    UnityReleasesClient,
    GetUnityReleasesData,
    UnityRelease,
} from '@rage-against-the-pixel/unity-releases-api';

/** Exit codes the official CLI documents as retryable: network, install locked and timeout. */
const RETRYABLE_EXIT_CODES = [7, 9, 14];

/** The official CLI's exit code for an install where an item failed (INSTALL_FAILED). */
const INSTALL_FAILED_EXIT_CODE = 6;

/** Hub log text that names a full disk, which a second try would only repeat. */
const DISK_FULL_PATTERN = /no space left|not enough (?:disk )?space|ENOSPC|disk (?:is )?full/i;

/**
 * Packages the Unity Linux Editor needs that Ubuntu runners do not ship.
 * Some of them are only in jammy, so its archive is added as a source.
 */
const LINUX_EDITOR_DEPENDENCIES_SCRIPT = `#!/bin/sh
set -e
# an Ubuntu jammy source only works on Ubuntu; a Debian or other apt host would break its own apt-get update
if grep -qs '^ID=ubuntu$' /etc/os-release; then
  # a host that already lists jammy (Ubuntu 22.04, or an earlier run) gets no second entry, which apt would reject
  # if its Signed-By differed from the existing one
  if ! grep -qsE '^[^#]*[[:space:]]jammy([[:space:]]|$)' /etc/apt/sources.list /etc/apt/sources.list.d/*.list /etc/apt/sources.list.d/*.sources; then
    # the host's own Ubuntu mirror also carries jammy and sits next to the runner, where archive.ubuntu.com has taken
    # a minute per request and run past the apt-get update limit. Only an Ubuntu archive (a URL ending in /ubuntu)
    # serves jammy, so other repositories are passed over, and the security mirror gives way to the main one. GitHub's
    # runners list their mirrors in a file (mirror+file:), which is reused as it is, keeping apt's fallback between them
    mirror=""
    for uri in $( { sed -n 's/^URIs://p' /etc/apt/sources.list.d/*.sources; sed -n 's/^deb[[:space:]]//p' /etc/apt/sources.list /etc/apt/sources.list.d/*.list; } 2> /dev/null | tr ' \\t' '\\n\\n' | grep -v security); do
      case "$uri" in
        mirror+file:/*)
          if grep -qsE '^https?://[^[:space:]]+/ubuntu/?([[:space:]]|$)' "\${uri#mirror+file:}"; then
            mirror="$uri"
            break
          fi
          ;;
        http://*/ubuntu|http://*/ubuntu/|https://*/ubuntu|https://*/ubuntu/)
          mirror="$uri"
          break
          ;;
      esac
    done
    if [ -z "$mirror" ]; then
      mirror="https://archive.ubuntu.com/ubuntu"
    fi
    keyring=/usr/share/keyrings/ubuntu-archive-keyring.gpg
    options=""
    if [ -f "$keyring" ]; then
      options="[signed-by=$keyring] "
    fi
    echo "deb $options$mirror jammy main universe" > /etc/apt/sources.list.d/jammy.list
  fi
  if [ -f /etc/apt/sources.list.d/jammy.list ]; then
    # jammy only supplies packages the host release lacks; it never replaces the host's own packages
    printf 'Package: *\\nPin: release n=jammy\\nPin-Priority: 100\\n' > /etc/apt/preferences.d/unity-cli-jammy
  fi
fi
export DEBIAN_FRONTEND=noninteractive
# a stalled mirror must not hold the job: apt retries slow requests, and each step has a hard limit
APT_OPTS="-o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30 -o Acquire::Retries=3 -o DPkg::Lock::Timeout=120"
timeout 300 apt-get $APT_OPTS update
# some hosted runners list no Ubuntu archive for their own release (only jammy and Microsoft's packages), so apt has no
# packages to match jammy's against and the install below cannot be solved; the release's own archive is added then
codename=$(sed -n 's/^VERSION_CODENAME=//p' /etc/os-release)
if grep -qs '^ID=ubuntu$' /etc/os-release && [ -n "$codename" ] && [ "$codename" != "jammy" ] && ! apt-cache policy 2> /dev/null | grep -q "o=Ubuntu,.*n=$codename,"; then
  echo "apt lists no Ubuntu archive for $codename; adding archive.ubuntu.com"
  keyring=/usr/share/keyrings/ubuntu-archive-keyring.gpg
  options=""
  if [ -f "$keyring" ]; then
    options="[signed-by=$keyring] "
  fi
  printf 'deb %shttps://archive.ubuntu.com/ubuntu %s main universe\\ndeb %shttps://archive.ubuntu.com/ubuntu %s-updates main universe\\n' "$options" "$codename" "$options" "$codename" > /etc/apt/sources.list.d/unity-cli-release.list
  timeout 300 apt-get $APT_OPTS update
fi
# without pulseaudio, FMOD logs audio device errors on 2019 and 2020 editors; it pulls in about 38 MB,
# which the runners' Azure mirror has taken over 10 minutes to serve. Ubuntu 26.04 only ships libxml2.so.16, so libxml2
# comes from jammy there for the libxml2.so.2 the editor links against
timeout 1200 apt-get $APT_OPTS install -y --no-install-recommends xvfb libgtk2.0-0 libglu1-mesa libgconf-2-4 libncurses5 pulseaudio libxml2
`;

/** ffmpeg is only for video capture and import, so it is opt-in with UNITY_CLI_LINUX_FFMPEG=true. */
const LINUX_FFMPEG_SCRIPT = `timeout 300 apt-get $APT_OPTS install -y --no-install-recommends ffmpeg || echo "Skipped ffmpeg: the install did not finish"
`;

/**
 * SHA-256 of the fixed installers unity-cli downloads, recorded from the files Unity and Ubuntu serve today.
 * A download that does not match is deleted instead of installed.
 */
const PINNED_DOWNLOAD_SHA256: { [url: string]: string } = {
    'https://beta.unity3d.com/download/UnitySetup-4.7.2.exe': '30e462dfe9c2ef176e4d1c78742ab777099ae5cfab3b46502af6c426b7e4e8a7',
    'https://beta.unity3d.com/download/unity-4.7.2.dmg': '2fcaa916624b2eecc1686a943d5b7806fb5bdaf01df7b4a544103f114b85f40b',
    'https://archive.ubuntu.com/ubuntu/pool/main/o/openssl/libssl1.0.0_1.0.2g-1ubuntu4.20_amd64.deb': '8003f9866297dd0fe77cc771470a06803d1d1b860350ad91dd212e38c36a20d2',
    'https://archive.ubuntu.com/ubuntu/pool/main/o/openssl/libssl1.1_1.1.0g-2ubuntu4_amd64.deb': '82e424d50e144320319414a1964d3a980abde4bc39fc7d8c2885819328cb5cb4',
};

/** Unity 5.x target support installer names, keyed by module id. */
/** The PlaybackEngines folder each archive module installs into, where it differs from `<name>Support`. */
const ARCHIVE_PLAYBACK_ENGINE_FOLDERS: { [moduleName: string]: string } = {
    'Android': 'AndroidPlayer',
    'Linux': 'LinuxStandaloneSupport',
    'Mac': 'MacStandaloneSupport',
    'Windows': 'WindowsStandaloneSupport',
};

const ARCHIVE_MODULE_NAMES: { [module: string]: string } = {
    'android': 'Android',
    'ios': 'iOS',
    'appletv': 'AppleTV',
    'webgl': 'WebGL',
    'linux': 'Linux',
    'linux-il2cpp': 'Linux',
    'mac': 'Mac',
    'mac-il2cpp': 'Mac',
    'windows': 'Windows',
    'windows-il2cpp': 'Windows',
    'universal-windows-platform': 'Metro',
    'facebook-games': 'Facebook-Games',
    'samsungtv': 'Samsung-TV',
    'tizen': 'Tizen',
};

/**
 * How a Unity Security Alert on the requested editor is handled: `enforce` stops the setup, `allow` warns and continues.
 */
export type SecurityAlertPolicy = 'enforce' | 'allow';

export interface GetEditorOptions {
    /**
     * How a Unity Security Alert on the editor is handled: the Releases API label for 2017 and newer, a fixed alert for
     * 4.x and 5.x. Defaults to `allow` with UNITY_ALLOW_SECURITY_ALERT, otherwise `enforce`.
     */
    securityAlert?: SecurityAlertPolicy;
    /** The command to re-run with --allow-security-alert, shown when an alert stops it. */
    rerunCommand?: string;
}

/** The policy when none is given: `allow` with UNITY_ALLOW_SECURITY_ALERT=1 or true, otherwise `enforce`. */
export function DefaultSecurityAlertPolicy(): SecurityAlertPolicy {
    return IsSecurityAlertAllowedByEnv() ? 'allow' : 'enforce';
}

/**
 * Finds or installs Unity Editors.
 * - 2017.4 and newer install through the official Unity CLI (`unity install`).
 * - 5.x installs from Unity's download archive, because the official CLI reads one-digit majors as Unity 6 shorthand.
 * - 4.x installs from Unity's legacy installers.
 */
export class UnityInstaller {
    private readonly logger: Logger = Logger.instance;
    private cli: UnityCli | undefined;
    /** The 5.x release being installed from the archive, and its installers' published integrity values. */
    private archiveVersion: UnityVersion | undefined;
    private archiveIntegrity: Map<string, string> | undefined;
    /** Whether the caller chose the install folder, which is then never moved to another drive. */
    private installPathChosen = false;

    /**
     * @param cli The official Unity CLI to use. Installed on demand when omitted.
     */
    constructor(cli: UnityCli | undefined = undefined) {
        this.cli = cli;
    }

    /**
     * Gets the official Unity CLI, installing it when needed.
     */
    public async GetCli(): Promise<UnityCli> {
        if (!this.cli) {
            this.cli = await UnityCli.Get();
        }

        return this.cli;
    }

    /**
     * Sets the directory editors are installed to.
     * @param installPath The directory to install editors to.
     */
    public async SetInstallPath(installPath: string): Promise<void> {
        const cli = await this.GetCli();
        await cli.SetInstallPath(path.resolve(installPath));
        this.installPathChosen = true;
    }

    /**
     * Gets the directory editors are installed to.
     */
    public async GetInstallPath(): Promise<string> {
        const cli = await this.GetCli();
        return await cli.GetInstallPath();
    }

    /**
     * Finds the requested Unity Editor, installing it and any missing modules when needed.
     * @param unityVersion The Unity version to find or install. Partial versions such as 2021.3.x resolve to the newest matching release.
     * @param modules The module ids to install alongside the editor.
     * @param channels The release channels to accept when resolving a partial version: f, p, b, a or x. Default is ['f'].
     */
    public async GetEditor(unityVersion: UnityVersion, modules: string[] = [], channels: string[] = ['f'], options: GetEditorOptions = {}): Promise<UnityEditor> {
        this.logger.ci(`Getting release info for Unity ${unityVersion.toString()}...`);
        const resolvedVersion = await this.resolveVersion(unityVersion, channels);
        let editorPath: string;

        const policy = options.securityAlert ?? DefaultSecurityAlertPolicy();

        // the Releases API does not list 4.x and 5.x, so their fixed alert is reported before anything is found or downloaded
        if (resolvedVersion.isLessThan('2017.0.0')) {
            await this.CheckSecurityAlert(resolvedVersion, policy, options.rerunCommand);
        }

        if (resolvedVersion.isLegacy()) {
            editorPath = await this.installLegacyEditor(resolvedVersion);
        } else if (resolvedVersion.isLessThan('2017.0.0')) {
            editorPath = await this.installArchiveEditor(resolvedVersion, modules);
        } else {
            editorPath = await this.installCliEditor(resolvedVersion, modules, policy, options.rerunCommand);
        }

        await fs.promises.access(editorPath, fs.constants.X_OK);
        await this.patchBeeBackend(editorPath);
        await this.patchLicensingClientStack(editorPath);
        return new UnityEditor(path.normalize(editorPath), resolvedVersion);
    }

    /**
     * Resolves a partial or changeset-less version to an exact release with its changeset.
     * 4.x versions are returned as they are, since no release service lists them.
     * @param unityVersion The requested version.
     * @param channels The release channels to accept.
     */
    public async resolveVersion(unityVersion: UnityVersion, channels: string[] = ['f']): Promise<UnityVersion> {
        if (unityVersion.isLegacy() || (unityVersion.isFullyQualified() && unityVersion.changeset)) {
            return unityVersion;
        }

        try {
            const release = await UnityInstaller.GetEditorReleaseInfo(unityVersion, channels);
            return new UnityVersion(release.version, release.shortRevision, unityVersion.architecture);
        } catch (error) {
            // fail closed for partial versions: never install "6000.6" and hope it picks a release
            if (!unityVersion.isFullyQualified()) {
                const message = error instanceof Error ? error.message : String(error);
                throw new Error(`Failed to resolve Unity ${unityVersion.toString()} for channel(s) [${channels.join(', ')}]: ${message}`);
            }

            this.logger.warn(`Failed to get Unity release info for ${unityVersion.toString()}! falling back to the release notes page...\n${error}`);

            try {
                return await UnityInstaller.fallbackVersionLookup(unityVersion);
            } catch (fallbackError) {
                this.logger.warn(`Failed to lookup changeset for Unity ${unityVersion.toString()}!\n${fallbackError}`);
                return unityVersion;
            }
        }
    }

    private async installCliEditor(unityVersion: UnityVersion, modules: string[], policy: SecurityAlertPolicy, rerunCommand: string | undefined): Promise<string> {
        const cli = await this.GetCli();
        const info = await this.getEditorInfo(cli, unityVersion);
        // before anything is found, registered or downloaded
        await this.checkSecurityAlert(unityVersion, info.warnings, policy === 'allow', rerunCommand);
        let editorPath = await this.findCliEditor(cli, unityVersion);
        const requestedModules = modules.length > 0 ? this.filterModules(info.modules, unityVersion, modules) : [];

        if (!editorPath) {
            if (process.platform === 'linux') {
                await this.installLinuxDependencies(unityVersion);
            }

            const roomy = await this.chooseRoomyInstallDrive(cli, requestedModules, info.moduleInfo);
            const install = async (): Promise<string | undefined> => {
                this.logger.ci(`Installing Unity ${unityVersion.toString()}...`);
                const args = ['install', unityVersion.version];

                if (unityVersion.changeset) {
                    args.push('--changeset', unityVersion.changeset);
                }

                args.push('--architecture', unityVersion.architecture.toLowerCase());

                if (requestedModules.length > 0) {
                    for (const module of requestedModules) {
                        this.logger.ci(`  > with module: ${module}`);
                    }

                    args.push('--module', ...requestedModules, '--child-modules');
                }

                args.push('--accept-eula', '--yes');
                await this.execWithRetry(cli, args);
                // found, and registered with the CLI, while the install folder it sits in is still the current one
                return await this.findCliEditor(cli, unityVersion);
            };

            if (roomy) {
                editorPath = await RunWithInstallPath(
                    { get: () => cli.GetInstallPath(), set: installPath => cli.SetInstallPath(installPath) },
                    roomy.current,
                    roomy.installPath,
                    install,
                    message => this.logger.warn(message));
            } else {
                editorPath = await install();
            }

            if (!editorPath) {
                throw new Error(`Unity ${unityVersion.toString()} was installed, but its editor could not be found`);
            }

            if (roomy) {
                await this.ensureEditorRegistered(cli, unityVersion, editorPath);
            }        } else if (requestedModules.length > 0) {
            this.logger.ci(`Installing modules for Unity ${unityVersion.toString()}: ${requestedModules.join(', ')}`);
            await this.execWithRetry(cli, [
                'install-modules',
                '--editor-version', unityVersion.version,
                '--architecture', unityVersion.architecture.toLowerCase(),
                '--module', ...requestedModules,
                '--child-modules',
                '--accept-eula',
                '--yes'
            ], { version: unityVersion.version, architecture: unityVersion.architecture.toLowerCase(), modules: requestedModules });
        }

        if (unityVersion.isGreaterThanOrEqualTo('6000.0.0')) {
            // so the editor opens without the terms dialog
            const result = await cli.Run(['terms', 'accept', unityVersion.version, '--architecture', unityVersion.architecture.toLowerCase(), '--yes']);

            if (result.exitCode !== 0) {
                this.logger.debug(`unity terms accept exited with code ${result.exitCode}:\n${result.stdout}${result.stderr}`);
            }
        }

        return editorPath;
    }

    private async execWithRetry(cli: UnityCli, args: string[], verify?: { version: string; architecture: string; modules: string[] }): Promise<void> {
        let attempt = 0;
        let reported: { attempt: number; reasons: string[] } | undefined;
        const run = async (runArgs: string[]) => {
            attempt++;
            return await cli.Run(runArgs, { stream: true });
        };
        // the Hub log is printed once for each failed attempt; the reasons are the last attempt's
        const hubReasons = (): string[] => {
            if (reported?.attempt !== attempt) {
                reported = { attempt, reasons: ReportHubLogOnFailure(args[0] ?? 'install') };
            }

            return reported.reasons;
        };
        // downloads that finished are kept, so a retried install does not fetch them again
        const resumable = (runArgs: string[]) => runArgs[0] === 'install' && !runArgs.includes('--resume') ? [...runArgs, '--resume'] : runArgs;
        let result = await run(args);

        if (RETRYABLE_EXIT_CODES.includes(result.exitCode)) {
            this.logger.warn(`unity ${args[0]} failed with exit code ${result.exitCode}, retrying...`);
            result = await run(resumable(args));
        }

        // INSTALL_FAILED: one item's installer failed. A full disk repeats, so only another failure is tried again
        if (result.exitCode === INSTALL_FAILED_EXIT_CODE && !(args[0] === 'install-modules' && `${result.stdout}${result.stderr}`.includes('No modules found to install'))) {
            const reasons = hubReasons();

            if (!reasons.some(reason => DISK_FULL_PATTERN.test(reason))) {
                this.logger.warn(`unity ${args[0]} failed with exit code ${result.exitCode}${reasons.length > 0 ? ` (${reasons.join('; ')})` : ''}, retrying once...`);
                result = await run(resumable(args));
            }
        }

        // install-modules fails when every requested module is already installed
        if (result.exitCode !== 0 && args[0] === 'install-modules' && `${result.stdout}${result.stderr}`.includes('No modules found to install')) {
            // the CLI says this when nothing is left to install, which a module whose installer failed earlier must not look like
            await this.verifyModulesInstalled(cli, verify);
            this.logger.info('The requested modules are already installed.');
            return;
        }

        if (result.exitCode !== 0) {
            // a retryable code that outlasts the retry is named as one, so ClassifyFailure marks it for a later rerun
            const retryable = RETRYABLE_EXIT_CODES.includes(result.exitCode) ? 'retryable ' : '';
            // the CLI's own output stops at "INSTALL_FAILED"; the reason is only in its log file
            const reasons = hubReasons();
            const reason = reasons.length > 0 ? `: ${reasons.join('; ')}` : '';
            throw new UnityCliError(`unity ${args.join(' ')} failed with ${retryable}exit code ${result.exitCode}${reason}`, result.exitCode, HasErrorAnnotation(`${result.stdout}\n${result.stderr}`));
        }
    }

    /**
     * Fails when the CLI does not report a requested module as installed. `unity editors verify` lists the editor and
     * each installed module by id with a status; when its result has another shape the modules cannot be checked, which
     * is warned about and the install stands.
     */
    private async verifyModulesInstalled(cli: UnityCli, verify: { version: string; architecture: string; modules: string[] } | undefined): Promise<void> {
        if (!verify || verify.modules.length === 0) {
            return;
        }

        const { exitCode, envelope } = await cli.RunJson<unknown>(['editors', 'verify', verify.version, '--architecture', verify.architecture]);
        const missing = FindMissingModules(envelope?.data, verify.modules);

        if (missing === undefined) {
            this.logger.warn(`Could not confirm the modules of Unity ${verify.version} with unity editors verify (exit code ${exitCode}, no component list in its result); trusting the CLI's report that they are installed`);
            return;
        }

        if (missing.length > 0) {
            throw new UnityCliError(`unity install-modules found nothing to install, but ${missing.join(', ')} ${missing.length > 1 ? 'are' : 'is'} not installed for Unity ${verify.version}`, INSTALL_FAILED_EXIT_CODE, false);
        }
    }
    /**
     * Reads a release's modules and warnings with `unity editors info`.
     * @returns The module ids, undefined when they could not be read, and the warnings the CLI returned.
     */
    private async getEditorInfo(cli: UnityCli, unityVersion: UnityVersion): Promise<{ modules: string[] | undefined; moduleInfo: CliModuleInfo[] | undefined; warnings: unknown[] }> {
        const { exitCode, envelope } = await cli.RunJson<{ modules?: CliModuleInfo[] }>(['editors', 'info', unityVersion.version]);
        const warnings = Array.isArray(envelope?.warnings) ? envelope.warnings : [];
        const moduleInfo = exitCode === 0 ? envelope?.data?.modules : undefined;
        return { modules: moduleInfo?.map(module => module.id), moduleInfo, warnings };
    }

    /**
     * Picks the drive with room when the default one is too small for this install. A full drive fails the module
     * installers with "Error happened while executing the installer", and hosted Windows runners keep about 28 GB free
     * on C:, which an editor with the Android, UWP and Windows modules can use up.
     * The official CLI only installs to its global install path, so the install runs with that path switched and the
     * caller puts it back afterwards: the user's Hub setting is never left changed. Only the default folder is moved;
     * a folder chosen with --install-path or the CLI stays.
     */
    private async chooseRoomyInstallDrive(cli: UnityCli, requestedModules: string[], moduleInfo: CliModuleInfo[] | undefined): Promise<{ current: string; installPath: string } | undefined> {
        if (process.platform !== 'win32' || this.installPathChosen) {
            return undefined;
        }

        try {
            const current = await cli.GetInstallPath();

            if (path.resolve(current).toLowerCase() !== path.resolve(DefaultHubInstallPath()).toLowerCase()) {
                return undefined;
            }

            const choice = ChooseInstallRoot(current, EstimateInstallBytes(moduleInfo, requestedModules, true), WindowsDriveRoots());

            if (!choice) {
                return undefined;
            }

            const gb = (bytes: number) => (bytes / (1024 * 1024 * 1024)).toFixed(1);
            this.logger.warn(`${current} has ${gb(choice.currentFree)} GB free, too little for this install. Installing to ${choice.installPath} (${gb(choice.chosenFree)} GB free) instead; the Unity Hub install path is put back afterwards.`);
            return { current, installPath: choice.installPath };
        } catch (error) {
            this.logger.warn(`Could not check the free disk space for the install: ${error}`);
            return undefined;
        }
    }

    /**
     * Makes sure the CLI still finds an editor that was installed outside its install path once that path is back.
     */
    private async ensureEditorRegistered(cli: UnityCli, unityVersion: UnityVersion, editorPath: string): Promise<void> {
        const { exitCode, envelope } = await cli.RunJson(['editors', 'path', unityVersion.version]);

        if (exitCode === 0 && envelope?.success !== false && resolveEditorExecutable(FindAbsolutePath(envelope?.data))) {
            return;
        }

        this.logger.warn(`The CLI does not list Unity ${unityVersion.version} after the install path was restored, registering ${editorPath}`);
        const result = await cli.Run(['editors', 'add', editorPath]);

        if (result.exitCode !== 0) {
            this.logger.warn(`unity editors add exited with code ${result.exitCode}`);
        }
    }
    /**
     * Stops on a Unity Security Alert unless it is allowed. The official CLI's own security warning is printed as it
     * is when it has one; otherwise the Unity Releases API label is. Other CLI warnings are logged as warnings.
     * @param unityVersion The exact release.
     * @param cliWarnings The warnings from `unity editors info`.
     * @param allow Whether the alert was allowed with --allow-security-alert or UNITY_ALLOW_SECURITY_ALERT.
     */
    /**
     * Checks an exact release for a Unity Security Alert, the same way every command that installs or selects an editor
     * does: a warning with the opt-in, otherwise an error that stops the command.
     * @param unityVersion The exact release.
     * @param policy `allow` or `enforce`. Defaults to `allow` with UNITY_ALLOW_SECURITY_ALERT, otherwise `enforce`.
     * @param rerunCommand The command to re-run with --allow-security-alert, shown when the alert stops it.
     */
    public async CheckSecurityAlert(unityVersion: UnityVersion, policy: SecurityAlertPolicy = DefaultSecurityAlertPolicy(), rerunCommand: string | undefined = undefined): Promise<void> {
        if (unityVersion.isLessThan('2017.0.0')) {
            const alert = GetLegacySecurityAlert(unityVersion);

            if (alert) {
                ReportUnitySecurityAlert(alert, policy === 'allow', rerunCommand);
            }

            return;
        }

        const info = await this.getEditorInfo(await this.GetCli(), unityVersion);
        await this.checkSecurityAlert(unityVersion, info.warnings, policy === 'allow', rerunCommand);
    }

    private async checkSecurityAlert(unityVersion: UnityVersion, cliWarnings: unknown[], allow: boolean, rerunCommand: string | undefined): Promise<void> {
        const cliSecurityWarnings = cliWarnings.filter(IsSecurityCliWarning).map(FormatCliWarning).filter(text => text.length > 0);
        this.reportCliWarnings(cliWarnings.filter(warning => !IsSecurityCliWarning(warning)));
        const alert = await GetUnitySecurityAlert(unityVersion);

        if (cliSecurityWarnings.length > 0) {
            // the official CLI's own text in place of the label's, with the patched release from the Releases API
            const summary = [...cliSecurityWarnings, ...(alert?.patched ? [alert.patched] : [])].join(' | ');
            ReportUnitySecurityAlert({ version: unityVersion.version, summary, details: [] }, allow, rerunCommand);
        } else if (alert) {
            ReportUnitySecurityAlert(alert, allow, rerunCommand);
        }
    }

    private reportCliWarnings(warnings: unknown[]): void {
        for (const warning of warnings) {
            const text = FormatCliWarning(warning);

            // an annotation escapes line breaks, so CLI text cannot start a workflow command of its own
            if (text.length > 0) {
                this.logger.annotate(LogLevel.WARN, text);
            }
        }
    }

    /**
     * Drops modules the release does not offer, since `unity install` fails on an unknown module id.
     */
    private filterModules(available: string[] | undefined, unityVersion: UnityVersion, modules: string[]): string[] {
        if (!available || available.length === 0) {
            this.logger.debug(`Could not read the module list for Unity ${unityVersion.version}, requesting modules as given`);
            return [...modules];
        }

        const supported: string[] = [];

        for (const module of modules) {
            if (available.includes(module)) {
                supported.push(module);
            } else {
                this.logger.warn(`Unity ${unityVersion.version} has no ${module} module on ${process.platform}, skipping it`);
            }
        }

        return supported;
    }

    /**
     * Looks up an installed editor with `unity editors path`, registering one that sits in the install path but that the CLI does not know about yet.
     */
    private async findCliEditor(cli: UnityCli, unityVersion: UnityVersion): Promise<string | undefined> {
        const { exitCode, envelope } = await cli.RunJson(['editors', 'path', unityVersion.version]);

        // editors path takes no architecture, so the binary is checked to not return another architecture's install
        const matchesArchitecture = (editorPath: string) => {
            const architectures = getExecutableArchitectures(editorPath);
            const matches = !architectures || architectures.includes(unityVersion.architecture);

            if (!matches) {
                this.logger.debug(`Skipping ${editorPath}: built for ${architectures!.join(', ')}, not ${unityVersion.architecture}`);
            }

            return matches;
        };

        if (exitCode === 0 && envelope?.success !== false) {
            const editorPath = resolveEditorExecutable(FindAbsolutePath(envelope?.data));

            if (editorPath && matchesArchitecture(editorPath)) {
                this.logger.debug(`Found installed editor: "${editorPath}"`);
                return editorPath;
            }
        }

        let installPath: string;

        try {
            installPath = await cli.GetInstallPath();
        } catch (error) {
            this.logger.debug(`${error}`);
            return undefined;
        }

        // the architecture-specific folder first; the plain one only when its binary is the requested architecture
        const candidates = [
            path.join(installPath, `${unityVersion.version}-${unityVersion.architecture.toLowerCase()}`),
            path.join(installPath, unityVersion.version),
        ];

        for (const candidate of candidates) {
            const editorPath = resolveEditorExecutable(candidate);

            if (editorPath && matchesArchitecture(editorPath)) {
                this.logger.info(`Registering existing Unity ${unityVersion.version} at ${editorPath}`);
                const result = await cli.Run(['editors', 'add', editorPath]);

                if (result.exitCode !== 0) {
                    this.logger.warn(`unity editors add exited with code ${result.exitCode}`);
                }

                return editorPath;
            }
        }

        return undefined;
    }

    private async getLegacyInstallPath(): Promise<string> {
        try {
            return await this.GetInstallPath();
        } catch (error) {
            this.logger.debug(`Falling back to the default editor install path: ${error}`);

            switch (process.platform) {
                case 'win32':
                    return path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Unity', 'Hub', 'Editor');
                case 'darwin':
                    return '/Applications/Unity/Hub/Editor';
                default:
                    return path.join(os.homedir(), 'Unity', 'Hub', 'Editor');
            }
        }
    }

    /**
     * Installs Unity 5.x from the download archive.
     */
    private async installArchiveEditor(unityVersion: UnityVersion, modules: string[]): Promise<string> {
        if (!unityVersion.changeset) {
            throw new Error(`Unity ${unityVersion.toString()} needs a changeset to install from the download archive`);
        }

        UnityInstaller.assertArchiveVersion(unityVersion);
        this.archiveVersion = unityVersion;
        this.archiveIntegrity = undefined;
        const installPath = await this.getLegacyInstallPath();
        const installDir = path.join(installPath, unityVersion.version);
        const baseUrl = `https://download.unity3d.com/download_unity/${unityVersion.changeset}`;
        const moduleNames = this.getArchiveModuleNames(unityVersion, modules);

        switch (process.platform) {
            case 'win32': {
                let editorPath = resolveEditorExecutable(installDir);

                if (!editorPath) {
                    this.logger.ci(`Installing Unity ${unityVersion.toString()}...`);
                    await this.runWindowsInstaller(`${baseUrl}/Windows64EditorInstaller/UnitySetup64-${unityVersion.version}.exe`, installDir);
                    editorPath = resolveEditorExecutable(installDir);
                }

                if (!editorPath) {
                    throw new Error(`Failed to install Unity ${unityVersion.toString()} to ${installDir}`);
                }

                for (const moduleName of moduleNames) {
                    const engineFolder = ARCHIVE_PLAYBACK_ENGINE_FOLDERS[moduleName] ?? `${moduleName}Support`;

                    // Windows paths are case-insensitive, so the folder name's case does not matter here
                    if (fs.existsSync(path.join(installDir, 'Editor', 'Data', 'PlaybackEngines', engineFolder))) {
                        continue;
                    }

                    this.logger.ci(`  > with module: ${moduleName}`);
                    await this.runWindowsInstaller(`${baseUrl}/TargetSupportInstaller/UnitySetup-${moduleName}-Support-for-Editor-${unityVersion.version}.exe`, installDir);
                }

                return editorPath;
            }
            case 'darwin': {
                let editorPath = resolveEditorExecutable(installDir);
                const modulePackages = moduleNames.map(name => `${baseUrl}/MacEditorTargetInstaller/UnitySetup-${name}-Support-for-Editor-${unityVersion.version}.pkg`);

                if (editorPath) {
                    if (modulePackages.length > 0) {
                        // the target support packages install into /Applications/Unity/PlaybackEngines, so they are moved into this editor afterwards
                        this.logger.ci(`Installing modules for Unity ${unityVersion.toString()}: ${moduleNames.join(', ')}`);
                        await this.installMacPackages(modulePackages);
                        await this.moveMacPlaybackEngines(installDir);
                    }

                    return editorPath;
                }

                this.logger.ci(`Installing Unity ${unityVersion.toString()}...`);
                await this.installMacPackages([`${baseUrl}/MacEditorInstaller/Unity-${unityVersion.version}.pkg`, ...modulePackages]);
                await this.moveMacApplicationsUnity(installDir);
                editorPath = resolveEditorExecutable(installDir);

                if (!editorPath) {
                    throw new Error(`Failed to install Unity ${unityVersion.toString()} to ${installDir}`);
                }

                return editorPath;
            }
            default:
                throw new Error(`Unity ${unityVersion.toString()} is not supported on ${process.platform}`);
        }
    }

    /**
     * Gets the checksum a download must match before it is installed: a pinned SHA-256 for the fixed installers,
     * or the Unity Releases API integrity value for 5.x archive installers. Fails closed when neither is known.
     * @param url The download URL.
     */
    private async getDownloadOptions(url: string): Promise<DownloadOptions> {
        const pinned = PINNED_DOWNLOAD_SHA256[url];

        if (pinned) {
            return { sha256: pinned };
        }

        const archive = url.match(/^https:\/\/download\.unity3d\.com\/download_unity\/([0-9a-f]{12})\//);

        if (archive && this.archiveVersion) {
            if (!this.archiveIntegrity) {
                this.archiveIntegrity = await UnityInstaller.getReleaseIntegrity(this.archiveVersion);
            }

            const integrity = this.archiveIntegrity.get(url);

            if (integrity) {
                return { integrity };
            }
        }

        throw new Error(`No checksum is known for ${url}, so it is not installed`);
    }

    /**
     * Maps each installer URL of a release (editor and modules) to the integrity value the Unity Releases API publishes for it.
     * @param unityVersion The exact release.
     */
    private static async getReleaseIntegrity(unityVersion: UnityVersion): Promise<Map<string, string>> {
        const integrity = new Map<string, string>();
        const releasesClient = new UnityReleasesClient();
        const data = await RetryApiCall(`Reading the checksums for Unity ${unityVersion.version}`, () => releasesClient.api.Release.getUnityReleases({
            url: '/unity/editor/release/v1/releases',
            query: { version: unityVersion.version, limit: 5 },
        } as GetUnityReleasesData));

        const collect = (entries: unknown): void => {
            if (!Array.isArray(entries)) { return; }

            for (const entry of entries as { url?: string; integrity?: string; modules?: unknown }[]) {
                if (entry.url && entry.integrity) {
                    integrity.set(entry.url, entry.integrity);
                }

                collect(entry.modules);
            }
        };

        for (const release of data?.results ?? []) {
            if (release.version === unityVersion.version) {
                collect((release as unknown as { downloads?: unknown }).downloads);
            }
        }

        return integrity;
    }

    private getArchiveModuleNames(unityVersion: UnityVersion, modules: string[]): string[] {
        const hostModule = process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'Mac' : 'Linux';
        const names: string[] = [];

        for (const module of modules) {
            const name = ARCHIVE_MODULE_NAMES[module];

            if (!name) {
                this.logger.warn(`Unity ${unityVersion.version} has no ${module} module in the download archive, skipping it`);
            } else if (name !== hostModule && !names.includes(name)) {
                names.push(name);
            }
        }

        return names;
    }

    /**
     * Runs a Unity NSIS installer silently. NSIS needs `/D=` last and unquoted, so the command line is passed verbatim, without a shell.
     */
    private async runWindowsInstaller(url: string, installDir: string): Promise<void> {
        if (/["\r\n]/.test(installDir)) {
            throw new Error(`Invalid install directory: ${installDir}`);
        }

        const installerPath = tempInstallerPath('.exe');
        await DownloadFile(url, installerPath, await this.getDownloadOptions(url));
        this.logger.info(`Running ${path.basename(url)}...`);

        try {
            const exitCode = await new Promise<number>((resolve, reject) => {
                const child = spawn(installerPath, ['/S', `/D=${installDir}`], {
                    shell: false,
                    stdio: 'ignore',
                    windowsVerbatimArguments: true,
                });
                child.on('error', reject);
                child.on('close', (code) => resolve(code ?? 1));
            });

            if (exitCode !== 0) {
                throw new Error(`${path.basename(url)} failed with exit code ${exitCode}`);
            }
        } finally {
            await fs.promises.rm(installerPath, { force: true });
        }
    }

    private async installMacPackages(urls: string[]): Promise<void> {
        for (const url of urls) {
            const pkgPath = tempInstallerPath('.pkg');
            await DownloadFile(url, pkgPath, await this.getDownloadOptions(url));

            try {
                await Exec('sudo', ['installer', '-pkg', pkgPath, '-target', '/'], { silent: true, showCommand: true });
            } finally {
                await fs.promises.rm(pkgPath, { force: true });
            }
        }
    }

    /**
     * Moves target support that macOS packages installed to /Applications/Unity/PlaybackEngines into an existing versioned editor.
     */
    private async moveMacPlaybackEngines(targetPath: string): Promise<void> {
        const sourcePath = path.join('/Applications', 'Unity', 'PlaybackEngines');

        if (!fs.existsSync(sourcePath)) {
            throw new Error(`The module packages did not install anything into ${sourcePath}`);
        }

        const destinationPath = path.join(targetPath, 'PlaybackEngines');
        await fs.promises.mkdir(destinationPath, { recursive: true });
        // the parent too, since removing PlaybackEngines afterwards needs write permission on it
        await claimMacInstalledItem(path.dirname(sourcePath), false);
        await claimMacInstalledItem(sourcePath, true);

        for (const item of await fs.promises.readdir(sourcePath)) {
            await moveMacInstalledItem(path.join(sourcePath, item), path.join(destinationPath, item));
        }

        await fs.promises.rm(sourcePath, { recursive: true, force: true });
    }

    /**
     * Moves an editor that a macOS package installed to /Applications/Unity into its versioned folder.
     */
    private async moveMacApplicationsUnity(targetPath: string): Promise<void> {
        const unityAppPath = path.join('/Applications', 'Unity');

        if (!fs.existsSync(path.join(unityAppPath, 'Unity.app'))) {
            throw new Error('Failed to find /Applications/Unity/Unity.app after installation.');
        }

        this.logger.debug(`Moving ${unityAppPath} to ${targetPath}...`);
        await fs.promises.mkdir(targetPath, { recursive: true });
        // the folder itself, so its entries can be moved out; the Hub folder inside it is left as it is
        await claimMacInstalledItem(unityAppPath, false);

        for (const item of await fs.promises.readdir(unityAppPath)) {
            // the editor install path itself lives in /Applications/Unity/Hub
            if (item === 'Hub') {
                continue;
            }

            const source = path.join(unityAppPath, item);
            await claimMacInstalledItem(source, true);
            await moveMacInstalledItem(source, path.join(targetPath, item));
        }

        await fs.promises.chmod(targetPath, 0o755);
    }

    /**
     * Rejects versions and changesets that are not plain Unity release identifiers before they become URLs and paths.
     */
    private static assertArchiveVersion(unityVersion: UnityVersion): void {
        if (!/^\d{1,2}\.\d{1,2}\.\d{1,2}(?:[abcfpx]\d{1,3})?$/.test(unityVersion.version)) {
            throw new Error(`Invalid Unity version: ${unityVersion.version}`);
        }

        if (unityVersion.changeset && !/^[0-9a-f]{12}$/i.test(unityVersion.changeset)) {
            throw new Error(`Invalid Unity changeset: ${unityVersion.changeset}`);
        }
    }

    /**
     * Installs Unity 4.x from Unity's legacy installers.
     */
    private async installLegacyEditor(unityVersion: UnityVersion): Promise<string> {
        UnityInstaller.assertArchiveVersion(unityVersion);
        const installPath = await this.getLegacyInstallPath();
        const installDir = path.join(installPath, `Unity ${unityVersion.version}`);
        let editorPath = resolveEditorExecutable(installDir);

        if (editorPath) {
            return editorPath;
        }

        this.logger.ci(`Installing Unity ${unityVersion.toString()}...`);

        switch (process.platform) {
            case 'win32': {
                await this.runWindowsInstaller(`https://beta.unity3d.com/download/UnitySetup-${unityVersion.version}.exe`, installDir);
                break;
            }
            case 'darwin': {
                const url = `https://beta.unity3d.com/download/unity-${unityVersion.version}.dmg`;
                const installerPath = tempInstallerPath('.dmg');
                await DownloadFile(url, installerPath, await this.getDownloadOptions(url));
                let mountPoint = '';

                try {
                    const output = await Exec('hdiutil', ['attach', installerPath, '-nobrowse'], { silent: true, showCommand: true });
                    const mountPointMatch = output.match(/\/Volumes\/Unity Installer.*$/m);

                    if (!mountPointMatch || mountPointMatch.length === 0) {
                        throw new Error(`Failed to find mount point in hdiutil output: ${output}`);
                    }

                    mountPoint = mountPointMatch[0];
                    const pkgPath = path.join(mountPoint, 'Unity.pkg');
                    await fs.promises.access(pkgPath, fs.constants.R_OK);
                    await Exec('sudo', ['installer', '-pkg', pkgPath, '-target', '/', '-verboseR'], { silent: true, showCommand: true });
                    await this.moveMacApplicationsUnity(installDir);
                } finally {
                    try {
                        if (mountPoint.length > 0) {
                            await Exec('hdiutil', ['detach', mountPoint, '-quiet'], { silent: true, showCommand: true });
                        }
                    } finally {
                        await fs.promises.rm(installerPath, { force: true });
                    }
                }
                break;
            }
            default:
                throw new Error(`Unity ${unityVersion.toString()} is not supported on ${process.platform}`);
        }

        editorPath = resolveEditorExecutable(installDir);

        if (!editorPath) {
            throw new Error(`Failed to install Unity ${unityVersion.toString()} to ${installDir}`);
        }

        return editorPath;
    }

    /**
     * Installs the system packages the Linux editor needs, and the older libssl that 2019.1 to 2021.x link against.
     */
    private async installLinuxDependencies(unityVersion: UnityVersion): Promise<void> {
        if (process.env.UNITY_CLI_LINUX_DEPENDENCIES_INSTALLED !== 'true') {
            try {
                // streamed, so a slow mirror shows where it stalls
                // sudo drops the caller's environment, so the opt-in is read here rather than in the script
                const ffmpeg = process.env.UNITY_CLI_LINUX_FFMPEG === 'true' ? LINUX_FFMPEG_SCRIPT : '';
                await Exec('sudo', ['sh', '-c', `${LINUX_EDITOR_DEPENDENCIES_SCRIPT}${ffmpeg}apt-get clean\n`], { silent: false, showCommand: true });
                process.env.UNITY_CLI_LINUX_DEPENDENCIES_INSTALLED = 'true';
                this.logger.CI_setEnvironmentVariable('UNITY_CLI_LINUX_DEPENDENCIES_INSTALLED', 'true');
            } catch (error) {
                this.logger.warn(`Failed to install Linux editor dependencies: ${error}`);
            }
        }

        const arch = process.arch === 'x64' ? 'amd64' : process.arch;
        let debName: string | undefined;

        if (['2019.1', '2019.2'].some(v => unityVersion.version.startsWith(v))) {
            debName = `libssl1.0.0_1.0.2g-1ubuntu4.20_${arch}.deb`;
        } else if (
            ['2019.3', '2019.4'].some(v => unityVersion.version.startsWith(v)) ||
            unityVersion.version.startsWith('2020.') ||
            unityVersion.version.startsWith('2021.')
        ) {
            debName = `libssl1.1_1.1.0g-2ubuntu4_${arch}.deb`;
        }

        if (debName) {
            const downloadPath = tempInstallerPath('.deb');
            const url = `https://archive.ubuntu.com/ubuntu/pool/main/o/openssl/${debName}`;
            await DownloadFile(url, downloadPath, await this.getDownloadOptions(url));

            try {
                await Exec('sudo', ['dpkg', '-i', downloadPath]);
            } finally {
                await fs.promises.rm(downloadPath, { force: true });
            }
        }
    }

    /**
     * Patches the Bee Backend for Unity Linux Editor.
     * https://discussions.unity.com/t/linux-editor-stuck-on-loading-because-of-bee-backend-w-workaround/854480
     * @param editorPath The path to the Unity Editor executable.
     */
    private async patchBeeBackend(editorPath: string): Promise<void> {
        if (process.platform === 'linux') {
            const dataPath = path.join(path.dirname(editorPath), 'Data');
            const beeBackend = path.join(dataPath, 'bee_backend');
            const dotBeeBackend = path.join(dataPath, '.bee_backend');
            // linking fails with EEXIST once patched and ENOENT without a bee_backend, so nothing is checked before it is used
            try {
                await fs.promises.link(beeBackend, dotBeeBackend);
            } catch (error) {
                const code = (error as NodeJS.ErrnoException).code;

                if (code === 'ENOENT') {
                    return;
                }

                if (code !== 'EEXIST') {
                    throw error;
                }

                // patched before; only a run that stopped before the wrapper landed leaves .bee_backend without bee_backend
                try {
                    await fs.promises.access(beeBackend);
                    return;
                } catch {
                    this.logger.ci('Restoring the Bee Backend wrapper an earlier run did not finish...');
                }
            }

            this.logger.ci(`Patching Unity Linux Editor for Bee Backend...`);
            const wrapperSource: string = `#!/bin/bash
# https://discussions.unity.com/t/linux-editor-stuck-on-loading-because-of-bee-backend-w-workaround/854480
set -e
args=("$@")
for ((i = 0; i < "\${#args[@]}"; ++i)); do
    case \${args[i]} in
    --stdin-canary)
        unset "args[i]"
        break
        ;;
    esac
done
"$(dirname "$0")/.$(basename "$0")" "\${args[@]}"`
            // written under a temporary name and renamed over bee_backend, so a stop at any point leaves either the
            // original (still linked as .bee_backend) or the whole wrapper, never neither
            const tempWrapper = path.join(dataPath, `.bee_backend.${randomUUID()}.tmp`);
            await fs.promises.writeFile(tempWrapper, wrapperSource, { encoding: 'utf-8', mode: 0o755, flag: 'wx' });
            await fs.promises.rename(tempWrapper, beeBackend);
        }
    }

    /**
     * Clears the executable stack flag on the editor's bundled Unity Licensing Client libraries.
     * glibc 2.41 and later (Ubuntu 26.04) refuse to load a library that asks for one, so the 2020.x client's
     * libbindings.so fails, the client never opens its channel, and the editor exits 199 waiting for it.
     * @param editorPath The path to the Unity Editor executable.
     */
    private async patchLicensingClientStack(editorPath: string): Promise<void> {
        if (process.platform !== 'linux') {
            return;
        }

        const licensingPath = path.join(path.dirname(editorPath), 'Data', 'Resources', 'Licensing');
        let entries: string[];

        try {
            entries = await fs.promises.readdir(licensingPath, { recursive: true });
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
                return;
            }

            throw error;
        }

        for (const entry of entries.filter(name => /\.so(\.\d+)*$/.test(name))) {
            const library = path.join(licensingPath, entry);

            try {
                if (await ClearExecutableStack(library)) {
                    this.logger.ci(`Cleared the executable stack flag on ${library}`);
                }
            } catch (error) {
                this.logger.warn(`Failed to clear the executable stack flag on ${library}: ${error}`);
            }
        }
    }

    /**
     * Gets the specified Unity release info from the Unity Releases API.
     * Supports querying by exact version or by prefix (e.g., "2020", "2020.1", "2021.x", "2021.3.x").
     * @param unityVersion The Unity version to get the release info for.
     * @param channels Letter channels to accept (`f`, `p`, `b`, `a`, `x`). Default stable-only.
     * @returns The Unity release info.
     */
    public static async GetEditorReleaseInfo(unityVersion: UnityVersion, channels: string[] = ['f']): Promise<UnityRelease> {
        // Prefer querying the releases API with the exact fully-qualified Unity version (e.g., 2022.3.10f1).
        // If we don't have a fully-qualified version, use the most specific prefix available:
        //  - "YYYY.M" when provided (e.g., 6000.1)
        //  - otherwise "YYYY"
        const fullUnityVersionPattern = /^\d{1,4}\.\d+\.\d+[abcfpx]\d+$/;
        let version: string;

        if (fullUnityVersionPattern.test(unityVersion.version)) {
            version = unityVersion.version;
        } else {
            const match = unityVersion.version.match(/^(\d{1,4})(?:\.(\d+))?/);

            if (match) {
                version = match[2] ? `${match[1]}.${match[2]}` : match[1]!;
            } else {
                version = unityVersion.version.split('.')[0]!;
            }
        }

        const releasesClient = new UnityReleasesClient();
        const channelSet = new Set(channels.map(c => c.toLowerCase()));

        function getPlatform(): Array<('MAC_OS' | 'LINUX' | 'WINDOWS')> {
            switch (process.platform) {
                case 'darwin':
                    return ['MAC_OS'];
                case 'linux':
                    return ['LINUX'];
                case 'win32':
                    return ['WINDOWS'];
                default:
                    throw new Error(`Unsupported platform: ${process.platform}`);
            }
        }

        function releaseChannelLetter(releaseVersion: string): string | undefined {
            const m = /^(\d{1,4})\.(\d+)\.(\d+)([abcfpx])(\d+)$/.exec(releaseVersion);
            return m?.[4];
        }

        const request: GetUnityReleasesData = {
            url: '/unity/editor/release/v1/releases',
            query: {
                version: version,
                architecture: [unityVersion.architecture],
                platform: getPlatform(),
                limit: 10,
                order: 'RELEASE_DATE_DESC',
            }
        };

        Logger.instance.debug(`Get Unity Release: ${JSON.stringify(request, null, 2)}`);

        async function getRelease() {
            const data = await RetryApiCall('Getting the Unity releases', () => releasesClient.api.Release.getUnityReleases(request));

            if (!data || !data.results || data.results.length === 0) {
                throw new Error(`No Unity releases found for version: ${version}`);
            }

            const releases = (data.results || [])
                .filter((release) => {
                    const v = release.version;
                    if (v == null || v === '') {
                        return false;
                    }
                    // Exact FQ request: accept that row regardless of channel filter.
                    if (fullUnityVersionPattern.test(unityVersion.version) && v === unityVersion.version) {
                        return true;
                    }
                    const letter = releaseChannelLetter(v);
                    return letter != null && channelSet.has(letter);
                })
                .map(release => ({
                    unityRelease: release,
                    unityVersion: new UnityVersion(release.version!, release.shortRevision, unityVersion.architecture)
                }));

            if (releases.length === 0) {
                const channelList = [...channelSet].join(',');
                throw new Error(
                    `No suitable Unity releases (channels: ${channelList}) found for version: ${version}` +
                    (channelSet.has('f') && channelSet.size === 1
                        ? `. No stable (f) release for ${version}; use --channel b/a or a fully-qualified version.`
                        : '')
                );
            }

            releases.sort((a, b) => UnityVersion.compare(b.unityVersion, a.unityVersion));

            Logger.instance.debug(`Found ${releases.length} matching Unity releases for version: ${version}`);
            releases.forEach(release => {
                Logger.instance.debug(` - ${release.unityRelease.version} (${release.unityRelease.shortRevision}) - ${release.unityRelease.recommended}`);
            });
            return releases[0]!.unityRelease!;
        }

        try {
            // transient failures (5xx, 429, 408, network) are retried inside the API call
            return await getRelease();
        } catch (error) {
            throw new Error(`Failed to get Unity releases: ${error}`);
        }
    }

    private static async fallbackVersionLookup(unityVersion: UnityVersion): Promise<UnityVersion> {
        const url = `https://unity.com/releases/editor/whats-new/${unityVersion.version}`;
        Logger.instance.debug(`Fetching release page: "${url}"`);
        const responseText = await FetchText(url);

        const match = responseText.match(/unityhub:\/\/(?<version>\d+\.\d+\.\d+[abcfpx]?\d*)\/(?<changeset>[a-zA-Z0-9]+)/);

        if (match && match.groups && match.groups.version && match.groups.changeset) {
            return new UnityVersion(match.groups.version, match.groups.changeset, unityVersion.architecture);
        }

        throw new Error(`Failed to find changeset for Unity ${unityVersion.toString()} in "${url}"`);
    }

    /**
     * Get the mapping of Unity platform targets to their corresponding module identifiers for the current OS.
     * @returns A map of Unity platform targets to their corresponding module identifiers for the current OS.
     */
    public static GetPlatformTargetModuleMap(): { [key: string]: string } {
        const osType = os.type();

        switch (osType) {
            case 'Linux':
                return {
                    "StandaloneLinux64": "linux-il2cpp",
                    "Android": "android",
                    "WebGL": "webgl",
                    "iOS": "ios",
                };
            case 'Darwin':
                return {
                    "StandaloneOSX": "mac-il2cpp",
                    "iOS": "ios",
                    "Android": "android",
                    "tvOS": "appletv",
                    "StandaloneLinux64": "linux-il2cpp",
                    "WebGL": "webgl",
                    "VisionOS": "visionos"
                };
            case 'Windows_NT':
                return {
                    "StandaloneWindows64": "windows-il2cpp",
                    "WSAPlayer": "universal-windows-platform",
                    "Android": "android",
                    "iOS": "ios",
                    "tvOS": "appletv",
                    "StandaloneLinux64": "linux-il2cpp",
                    "Lumin": "lumin",
                    "WebGL": "webgl",
                };
            default:
                throw Error(`${osType} not supported`);
        }
    }
}

/**
 * Resolves an install directory, Editor folder, app bundle or executable to the editor executable.
 * @param location A path the editor may be under.
 * @returns The editor executable, or undefined when none is found.
 */
export function resolveEditorExecutable(location: string | undefined): string | undefined {
    if (!location || !fs.existsSync(location)) {
        return undefined;
    }

    if (fs.statSync(location).isFile()) {
        return location;
    }

    let candidates: string[];

    switch (process.platform) {
        case 'darwin':
            candidates = [
                path.join(location, 'Unity.app', 'Contents', 'MacOS', 'Unity'),
                path.join(location, 'Contents', 'MacOS', 'Unity'),
            ];
            break;
        case 'win32':
            candidates = [
                path.join(location, 'Editor', 'Unity.exe'),
                path.join(location, 'Unity.exe'),
            ];
            break;
        default:
            candidates = [
                path.join(location, 'Editor', 'Unity'),
                path.join(location, 'Unity'),
            ];
            break;
    }

    return candidates.find(candidate => fs.existsSync(candidate) && fs.statSync(candidate).isFile());
}

/**
 * A fresh temp path for a downloaded installer. The name is random rather than taken from the URL,
 * so nothing from the requested version reaches the installer command line.
 * @param extension The installer's file extension, e.g. .pkg.
 */
function tempInstallerPath(extension: string): string {
    return path.join(GetTempDir(), `unity-installer-${randomUUID()}${extension}`);
}

/**
 * Gives the runner's user something a macOS package installed under /Applications/Unity. The installer runs as root,
 * so its files are root-owned and cannot be moved or removed otherwise, such as PlaybackEngines/AndroidPlayer.
 * @param source A path under /Applications/Unity, never one from a caller, since it runs as root.
 * @param recursive Whether to claim everything below it too.
 */
async function claimMacInstalledItem(source: string, recursive: boolean): Promise<void> {
    if (!IsPathUnder(source, path.join('/Applications', 'Unity'))) {
        throw new Error(`Refusing to take ownership of ${source}`);
    }

    const { uid, gid } = os.userInfo();
    // -h changes a symlink itself, so a broken one does not fail the walk
    await Exec('sudo', ['chown', ...(recursive ? ['-R'] : []), '-h', `${uid}:${gid}`, source], { silent: true, showCommand: true });
    await Exec('sudo', ['chmod', ...(recursive ? ['-R'] : []), 'u+w', source], { silent: true, showCommand: true });
}

/**
 * Moves something a macOS package installed. Older editors ship symlinks whose targets are gone, such as 5.6's
 * MonoDevelop.app, which fs.cp fails on, so links are moved or recreated as they are.
 */
export async function moveMacInstalledItem(source: string, destination: string): Promise<void> {
    await fs.promises.rm(destination, { recursive: true, force: true });

    try {
        await fs.promises.rename(source, destination);
    } catch (error) {
        // the install path can be on another volume than /Applications
        if ((error as NodeJS.ErrnoException).code !== 'EXDEV') {
            throw error;
        }

        await copyKeepingSymlinks(source, destination);
        await fs.promises.rm(source, { recursive: true, force: true });
    }
}

async function copyKeepingSymlinks(source: string, destination: string): Promise<void> {
    const stat = await fs.promises.lstat(source);

    if (stat.isSymbolicLink()) {
        await fs.promises.symlink(await fs.promises.readlink(source), destination);
    } else if (stat.isDirectory()) {
        await fs.promises.mkdir(destination, { mode: stat.mode & 0o7777 });

        for (const entry of await fs.promises.readdir(source)) {
            await copyKeepingSymlinks(path.join(source, entry), path.join(destination, entry));
        }
    } else {
        await fs.promises.copyFile(source, destination);
        await fs.promises.chmod(destination, stat.mode & 0o7777);
    }
}

/**
 * Reads the CPU architectures of a macOS editor binary from its Mach-O header.
 * @param executablePath The editor executable.
 * @returns The architectures, or undefined off macOS or when the header is not recognized, in which case callers accept the editor.
 */
export function getExecutableArchitectures(executablePath: string): ('X86_64' | 'ARM64')[] | undefined {
    if (process.platform !== 'darwin') {
        return undefined;
    }

    const cpuTypes: { [cpuType: number]: 'X86_64' | 'ARM64' } = { 0x01000007: 'X86_64', 0x0100000c: 'ARM64' };
    let header: Buffer;

    try {
        const fd = fs.openSync(executablePath, 'r');

        try {
            header = Buffer.alloc(4096);
            fs.readSync(fd, header, 0, header.length, 0);
        } finally {
            fs.closeSync(fd);
        }
    } catch {
        return undefined;
    }

    const magic = header.readUInt32BE(0);

    if (magic === 0xcafebabe) {
        // fat binary: big-endian count, then 20 bytes per architecture with the CPU type first
        const count = header.readUInt32BE(4);
        const architectures: ('X86_64' | 'ARM64')[] = [];

        for (let i = 0; i < count && 8 + i * 20 + 4 <= header.length; i++) {
            const architecture = cpuTypes[header.readUInt32BE(8 + i * 20)];

            if (architecture && !architectures.includes(architecture)) {
                architectures.push(architecture);
            }
        }

        return architectures.length > 0 ? architectures : undefined;
    }

    if (magic === 0xcffaedfe) {
        // thin 64-bit binary, little-endian
        const architecture = cpuTypes[header.readUInt32LE(4)];
        return architecture ? [architecture] : undefined;
    }

    return undefined;
}
