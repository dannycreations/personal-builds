import 'dotenv/config';

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse } from 'toml';

import { closeBrowser } from './lib/browser';
import { buildApp } from './lib/cli';

import type { AppConfig, MorpheBuildOptions } from './lib/cli';

const RESERVED_KEYS = new Set(['cli-source', 'cli-version', 'patches-source', 'patches-version']);

interface MorpheConfig {
  readonly 'cli-source': string;
  readonly 'cli-version': string;
  readonly 'patches-source': string;
  readonly 'patches-version': string;
  readonly [appName: string]: unknown;
}

async function main(): Promise<void> {
  try {
    const args = process.argv.slice(2);
    const configPath = args.find((arg) => !arg.startsWith('--'));
    const apkFlagIndex = args.findIndex((arg) => arg === '--apk');
    const offlineApk = apkFlagIndex >= 0 ? args[apkFlagIndex + 1] : args.find((arg) => arg.startsWith('--apk='))?.slice('--apk='.length);
    const offlineApkAbsolute = offlineApk ? resolve(offlineApk) : undefined;

    if (!configPath) {
      throw new Error('Usage: bun run scripts/morphe/main.ts <config.toml> [--apk <path>]');
    }

    const config = parse(readFileSync(configPath, 'utf-8')) as MorpheConfig;
    const appNames = Object.keys(config).filter((key) => !RESERVED_KEYS.has(key));

    if (appNames.length === 0) {
      console.log('No apps found in config.');
      return;
    }

    const buildOptions: MorpheBuildOptions = {
      cliSource: config['cli-source'],
      cliVersion: config['cli-version'],
      patchesSource: config['patches-source'],
      patchesVersion: config['patches-version'],
      offlineApk: offlineApkAbsolute,
    };

    for (const appName of appNames) {
      const appNameLower = appName.toLowerCase();
      try {
        await buildApp(appNameLower, config[appName] as AppConfig, buildOptions);
      } catch (error) {
        console.error(`[${appNameLower}] Build failed: ${error}`);
        process.exitCode = 1;
      }
    }
  } finally {
    await closeBrowser();
  }
}

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});
