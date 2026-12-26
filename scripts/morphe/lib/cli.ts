import 'dotenv/config';

import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';

import { isApkBundle } from './apk';
import { resolveApkmirrorApk } from './apkmirror';
import { downloadFile } from './browser';
import { SUPPORTED_VERSION_LINE_PATTERN } from './constants';
import { fetchGitRelease, resolveGitAsset } from './git';
import { signApk } from './sign';
import { resolveUptodownApk } from './uptodown';
import { assertSuccess, resolveJavaCommand, runCommand } from './utils';

import type { AppTarget } from './apkmirror';

const TEMP_DIR = join(process.cwd(), '.temp');
const UNSPLIT_ARCHS = new Set(['all', 'both']);
const KNOWN_APK_EXTENSIONS = ['apkm', 'xapk', 'apks'] as const;

export interface CliTarget {
  readonly fileName: string;
  readonly assetPattern: RegExp;
}

const RESEAM_CLI_TARGETS: Partial<Record<NodeJS.Platform, CliTarget>> = {
  win32: { fileName: 'reseam-windows-x64.exe', assetPattern: /^reseam-windows-x64\.exe$/i },
  linux: { fileName: 'reseam-linux-x64', assetPattern: /^reseam-linux-x64$/i },
};

export function getReseamCliTarget(platform: NodeJS.Platform = process.platform): CliTarget {
  const target = RESEAM_CLI_TARGETS[platform];
  if (!target) {
    throw new Error(`Reseam CLI has no build for ${platform}. Supported platforms: ${Object.keys(RESEAM_CLI_TARGETS).join(', ')}.`);
  }
  return target;
}

export interface AppConfig extends AppTarget {
  readonly 'package-name': string;
  readonly 'patcher-args'?: string;
  readonly 'included-patches'?: string;
  readonly 'excluded-patches'?: string;
  readonly 'patches-options'?: Readonly<Record<string, string>>;
}

export interface MorpheBuildOptions {
  readonly cliSource: string;
  readonly cliVersion: string;
  readonly patchesSource: string;
  readonly patchesVersion: string;
  readonly offlineApk?: string;
}

interface PatchInfo {
  readonly name: string;
  readonly enabled: boolean;
}

interface ReleaseAssetRequest {
  readonly source: string;
  readonly version: string;
  readonly assetPattern: RegExp;
  readonly dest: string;
  readonly label: string;
}

export interface BuildContext {
  readonly appName: string;
  readonly appConfig: AppConfig;
  readonly packageName: string;
  readonly cliKind?: 'morphe' | 'reseam';
  readonly cliPath: string;
  readonly patchesPath: string;
  readonly workDir: string;
  readonly tempDir: string;
}

async function ensureApkEditor(cacheDir: string): Promise<string> {
  const apkEditorPath = join(cacheDir, 'apkeditor.jar');
  if (existsSync(apkEditorPath)) return apkEditorPath;

  const release = await fetchGitRelease('REAndroid/APKEditor', 'latest');
  const url = resolveGitAsset(release.assets, /\.jar$/i);
  await downloadFile(url, apkEditorPath);
  return apkEditorPath;
}

function getReseamTrustKey(ctx: BuildContext): string {
  const stdout = captureCliOutput(ctx, 'bundle-list');
  const data = JSON.parse(stdout) as { readonly bundles?: ReadonlyArray<{ readonly public_key?: string }> };
  const key = data.bundles?.[0]?.public_key;
  if (!key) throw new Error('No bundle signer public key found in Reseam bundle.');
  return key;
}

function captureCliOutput(ctx: BuildContext, subcommand: string): string {
  if (ctx.cliKind === 'reseam') {
    const result = spawnSync(ctx.cliPath, ['bundle', 'list', '--json', ctx.patchesPath], {
      encoding: 'utf-8',
      stdio: 'pipe',
      maxBuffer: 100 * 1024 * 1024,
    });
    assertSuccess(ctx.cliPath, result);
    return result.stdout ?? '';
  }

  const java = resolveJavaCommand();
  const args = ['-jar', ctx.cliPath, subcommand, '--patches', ctx.patchesPath, '-f', ctx.packageName];
  const result = spawnSync(java, args, { encoding: 'utf-8', stdio: 'pipe' });
  assertSuccess(java, result);
  return result.stdout ?? '';
}

function isUniversalArch(arch: string | undefined): boolean {
  return !arch || UNSPLIT_ARCHS.has(arch);
}

function parseList(value: string | undefined, separator: RegExp): readonly string[] {
  return value?.split(separator).filter(Boolean) ?? [];
}

async function fetchReleaseAsset({ source, version, assetPattern, dest, label }: ReleaseAssetRequest): Promise<void> {
  console.log(`${label} Fetching release...`);
  const release = await fetchGitRelease(source, version);
  const url = resolveGitAsset(release.assets, assetPattern);

  console.log(`${label} Downloading...`);
  await downloadFile(url, dest);
}

function listSupportedVersions(ctx: BuildContext): readonly string[] {
  if (ctx.cliKind === 'reseam') {
    const stdout = captureCliOutput(ctx, 'bundle-list');
    const data = JSON.parse(stdout) as {
      readonly patches?: ReadonlyArray<{
        readonly compatibility?: {
          readonly kind?: string;
          readonly packages?: ReadonlyArray<{ readonly package?: string; readonly versions?: readonly string[] }>;
        };
      }>;
    };

    const versions = new Set<string>();
    for (const patch of data.patches ?? []) {
      const compatibility = patch.compatibility;
      if (compatibility?.kind !== 'packages') continue;
      for (const pkg of compatibility.packages ?? []) {
        if (pkg.package === ctx.packageName) {
          for (const version of pkg.versions ?? []) versions.add(version);
        }
      }
    }

    return [...versions];
  }

  const stdout = captureCliOutput(ctx, 'list-versions');

  const versions: string[] = [];
  for (const line of stdout.split('\n')) {
    const match = line.trim().match(SUPPORTED_VERSION_LINE_PATTERN);
    if (match) versions.push(match[1]);
  }
  return versions;
}

function listPatches(ctx: BuildContext): readonly PatchInfo[] {
  if (ctx.cliKind === 'reseam') {
    const stdout = captureCliOutput(ctx, 'bundle-list');
    const data = JSON.parse(stdout) as {
      readonly patches?: ReadonlyArray<{
        readonly name?: string;
        readonly enabled_by_default?: boolean;
        readonly compatibility?: { readonly kind?: string; readonly packages?: ReadonlyArray<{ readonly package?: string }> };
      }>;
    };

    const patches: PatchInfo[] = [];
    for (const patch of data.patches ?? []) {
      const name = patch.name;
      if (!name) continue;

      const compatibility = patch.compatibility;
      const applies =
        compatibility?.kind === 'universal' ||
        (compatibility?.kind === 'packages' && (compatibility.packages ?? []).some((pkg) => pkg.package === ctx.packageName));
      if (!applies) continue;

      patches.push({ name, enabled: patch.enabled_by_default === true });
    }
    return patches;
  }

  const stdout = captureCliOutput(ctx, 'list-patches');

  const patches: PatchInfo[] = [];
  for (const block of stdout.split(/\n\s*\n/)) {
    const lines = block.split('\n').map((line) => line.trim());
    const nameLine = lines.find((line) => line.startsWith('Name:'));
    const enabledLine = lines.find((line) => line.startsWith('Enabled:'));

    const name = nameLine?.slice('Name:'.length).trim();
    const enabled = enabledLine?.slice('Enabled:'.length).trim() === 'true';

    if (name) patches.push({ name, enabled });
  }
  return patches;
}

function finalizeDownloadedApk(ctx: BuildContext, resolvedDownloadUrl: string, tempPath: string): string {
  const resolvedPath = new URL(resolvedDownloadUrl).pathname;
  const baseName = resolvedPath.split('/').filter(Boolean).pop() ?? ctx.appName;
  const extension = KNOWN_APK_EXTENSIONS.find((ext) => resolvedPath.toLowerCase().endsWith(ext)) ?? 'apk';
  const baseWithoutExt = baseName.replace(/\.[^.]+$/, '');

  let apkPath = join(ctx.workDir, `${baseWithoutExt}.${extension}`);
  if (apkPath !== tempPath) renameSync(tempPath, apkPath);

  if (extension === 'apk' && isApkBundle(apkPath)) {
    const bundlePath = apkPath.slice(0, -4) + '.apkm';
    renameSync(apkPath, bundlePath);
    apkPath = bundlePath;
  }

  return apkPath;
}

type ApkResolver = (packageName: string, appTarget: AppTarget, version: string) => Promise<{ url: string; version: string }>;

const APK_PROVIDERS: ReadonlyArray<{ readonly name: string; readonly resolve: ApkResolver }> = [
  { name: 'APKMirror', resolve: resolveApkmirrorApk },
  { name: 'Uptodown', resolve: resolveUptodownApk },
];

async function resolveApk(ctx: BuildContext, targetVersion: string): Promise<{ url: string; version: string }> {
  const { appName, packageName, appConfig } = ctx;

  let lastError: unknown;
  for (const provider of APK_PROVIDERS) {
    try {
      console.log(`[${appName}] Resolving APK from ${provider.name}...`);
      return await provider.resolve(packageName, appConfig, targetVersion);
    } catch (error) {
      lastError = error;
      console.warn(`[${appName}] ${provider.name} could not provide the APK: ${(error as Error).message}`);
    }
  }

  throw lastError;
}

async function downloadApk(ctx: BuildContext, targetVersion: string): Promise<{ apkPath: string; version: string }> {
  const { appName, workDir } = ctx;

  const { url, version } = await resolveApk(ctx, targetVersion);

  console.log(`[${appName}] Downloading APK...`);
  const tempPath = join(workDir, `${appName}-apk.tmp`);
  const resolvedDownloadUrl = await downloadFile(url, tempPath);

  return { apkPath: finalizeDownloadedApk(ctx, resolvedDownloadUrl, tempPath), version };
}

function resolveEnabledPatchNames(ctx: BuildContext, included: readonly string[], excluded: ReadonlySet<string>): readonly string[] {
  let enabled = included;

  if (enabled.length === 0) {
    enabled = listPatches(ctx)
      .filter((patch) => patch.enabled)
      .map((patch) => patch.name);
    if (enabled.length === 0) {
      throw new Error('No patches found. Specify "included-patches" or "excluded-patches" in the app config.');
    }
  }

  enabled = enabled.filter((name) => !excluded.has(name));
  if (enabled.length === 0) {
    throw new Error('No patches enabled. Check your "included-patches" and "excluded-patches" configuration.');
  }

  return enabled;
}

export function buildPatchArgs(ctx: BuildContext, apkPath: string, outputPath: string): string[] {
  const { appConfig, patchesPath, tempDir } = ctx;

  if (ctx.cliKind === 'reseam') {
    const args = ['patch', '--bundle', patchesPath, '--trust', getReseamTrustKey(ctx)];

    if (!isUniversalArch(appConfig.arch)) {
      args.push('--abi', appConfig.arch ?? '');
    }

    const included = parseList(appConfig['included-patches'], /[, ]+/);
    const excluded = new Set(parseList(appConfig['excluded-patches'], /[, ]+/));
    const enabled = resolveEnabledPatchNames(ctx, included, excluded);

    const patchOptions = appConfig['patches-options'] ?? {};
    const patchesWithOptions = new Set(Object.keys(patchOptions));

    for (const name of enabled) {
      if (!patchesWithOptions.has(name)) args.push('--enable', name);
    }
    for (const name of excluded) args.push('--disable', name);

    for (const [patchName, patchOption] of Object.entries(patchOptions)) {
      if (excluded.has(patchName)) continue;
      args.push('--enable', patchName);
      for (const assignment of patchOption.split(/\s+/).filter(Boolean)) {
        args.push('--option', `${patchName}.${assignment}`);
      }
    }

    args.push(...parseList(appConfig['patcher-args'], /\s+/));
    args.push('--output', outputPath, apkPath);

    return args;
  }

  const args = ['-jar', ctx.cliPath, 'patch', '--patches', patchesPath, '--out', outputPath];

  if (!isUniversalArch(appConfig.arch)) {
    args.push(`--striplibs=${appConfig.arch}`);
  }

  const included = parseList(appConfig['included-patches'], /[, ]+/);
  const excluded = new Set(parseList(appConfig['excluded-patches'], /[, ]+/));
  const enabled = resolveEnabledPatchNames(ctx, included, excluded);

  const patchOptions = appConfig['patches-options'] ?? {};
  const patchesWithOptions = new Set(Object.keys(patchOptions));

  for (const name of enabled) {
    if (!patchesWithOptions.has(name)) args.push('-e', name);
  }
  for (const name of excluded) args.push('-d', name);

  for (const [patchName, patchOption] of Object.entries(patchOptions)) {
    if (!excluded.has(patchName)) args.push('-e', patchName, '-O', patchOption);
  }

  args.push(...parseList(appConfig['patcher-args'], /\s+/), '-t', tempDir, '--unsigned', apkPath);

  return args;
}

export async function buildApp(appName: string, appConfig: AppConfig, options: MorpheBuildOptions): Promise<void> {
  const workDir = join(TEMP_DIR, appName);
  if (existsSync(workDir)) rmSync(workDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });

  const tempDir = join(workDir, '.temp');
  mkdirSync(tempDir, { recursive: true });

  console.log(`\n[${appName}] Starting build...`);

  const cliKind = options.cliSource.toLowerCase().includes('reseam') ? 'reseam' : 'morphe';
  const cliTarget = cliKind === 'reseam' ? getReseamCliTarget() : { fileName: 'morphe.jar', assetPattern: /^morphe-desktop-.*-all\.jar$/i };
  const cliPath = join(TEMP_DIR, cliTarget.fileName);
  await fetchReleaseAsset({
    source: options.cliSource,
    version: options.cliVersion,
    assetPattern: cliTarget.assetPattern,
    dest: cliPath,
    label: `[${appName}] CLI:`,
  });

  if (cliKind === 'reseam' && process.platform !== 'win32') {
    const { chmodSync } = await import('node:fs');
    chmodSync(cliPath, 0o755);
  }

  const patchesFileName = cliKind === 'reseam' ? 'patches.reseam' : 'patches.mpp';
  const patchesPath = join(workDir, patchesFileName);
  await fetchReleaseAsset({
    source: options.patchesSource,
    version: options.patchesVersion,
    assetPattern: cliKind === 'reseam' ? /\.reseam$/i : /^patches-.*\.mpp$/i,
    dest: patchesPath,
    label: `[${appName}] Patches:`,
  });

  const ctx: BuildContext = {
    appName,
    appConfig,
    packageName: appConfig['package-name'],
    cliPath,
    patchesPath,
    workDir,
    tempDir,
    cliKind,
  };

  let apkPath: string;
  let version: string;

  if (options.offlineApk) {
    if (!existsSync(options.offlineApk)) {
      throw new Error(`Offline APK not found: ${options.offlineApk}`);
    }
    apkPath = options.offlineApk;
    version = appConfig.version ?? basename(options.offlineApk).match(/(\d+(?:\.\d+){1,}(?:[-.][A-Za-z0-9]+)*)/)?.[1] ?? 'offline';
    console.log(`[${appName}] Using offline APK: ${apkPath}`);
    console.log(`[${appName}] Target version: ${version}`);
  } else {
    console.log(`[${appName}] Listing supported versions...`);
    const targetVersion = appConfig.version ?? listSupportedVersions(ctx)[0];
    if (!targetVersion) {
      throw new Error(`No supported versions found for ${appName}`);
    }
    console.log(`[${appName}] Target version: ${targetVersion}`);

    const downloaded = await downloadApk(ctx, targetVersion);
    apkPath = downloaded.apkPath;
    version = downloaded.version;
  }

  const archTag = isUniversalArch(appConfig.arch) ? 'universal' : appConfig.arch;
  const outputDir = join(process.cwd(), 'dist');
  mkdirSync(outputDir, { recursive: true });
  const finalPath = join(outputDir, `${appName}-v${version}-${archTag}.apk`);

  if (cliKind === 'reseam') {
    let reseamApkPath = apkPath;
    if (isApkBundle(reseamApkPath)) {
      console.log(`[${appName}] Merging split APK...`);
      const apkEditorPath = await ensureApkEditor(TEMP_DIR);
      const unsignedPath = join(workDir, `${appName}-merged-unsigned.apk`);
      runCommand(resolveJavaCommand(), ['-jar', apkEditorPath, 'merge', '-i', reseamApkPath, '-o', unsignedPath, '-clean-meta', '-f'], workDir);

      const mergedPath = join(workDir, `${appName}-merged.apk`);
      await signApk(unsignedPath, mergedPath, TEMP_DIR);
      rmSync(unsignedPath, { force: true });
      reseamApkPath = mergedPath;
    }

    const patchOutputPath = join(workDir, `${appName}-patched.apk`);
    const patchArgs = buildPatchArgs(ctx, reseamApkPath, patchOutputPath);

    console.log(`[${appName}] Patching...`);
    runCommand(ctx.cliPath, patchArgs, workDir);

    copyFileSync(patchOutputPath, finalPath);
    console.log(`[${appName}] Build complete: ${finalPath}`);
    return;
  }

  const outputPath = join(workDir, `${appName}-patched.apk`);
  const patchArgs = buildPatchArgs(ctx, apkPath, outputPath);

  console.log(`[${appName}] Patching...`);
  runCommand(resolveJavaCommand(), patchArgs, workDir);

  console.log(`[${appName}] Signing...`);
  await signApk(outputPath, finalPath, TEMP_DIR);
  console.log(`[${appName}] Build complete: ${finalPath}`);
}
