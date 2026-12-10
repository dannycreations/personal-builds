import { load } from 'cheerio';

import { fetchPage, resolveDownloadUrlViaBrowser } from './browser';

import type { CheerioAPI } from 'cheerio';
import type { AppTarget } from './apkmirror';

const BASE_URL = 'https://en.uptodown.com';
const DOWNLOAD_BUTTON_SELECTOR = '#detail-download-button';

export interface UptodownVersion {
  readonly versionId: string;
  readonly version: string;
}

function toAbsoluteUrl(href: string): string {
  return href.startsWith('http') ? href : `${BASE_URL}${href}`;
}

async function fetchAndLoad(label: string, url: string): Promise<CheerioAPI> {
  console.log(`${label}: ${url}`);
  const html = await fetchPage(url);
  return load(html);
}

async function findAppUrl(packageName: string): Promise<string> {
  const searchUrl = `${BASE_URL}/android/search?query=${encodeURIComponent(packageName)}`;
  const $ = await fetchAndLoad('Searching Uptodown', searchUrl);

  const href = $('#content-list .item .name a').first().attr('href');
  if (!href) throw new Error(`No Uptodown results found for ${packageName}`);

  return toAbsoluteUrl(href);
}

async function listVersions(appUrl: string): Promise<readonly UptodownVersion[]> {
  const $ = await fetchAndLoad('Fetching Uptodown versions', `${appUrl}/versions`);

  const versions: UptodownVersion[] = [];
  $('#versions-items-list > div').each((_, el) => {
    const $el = $(el);
    const versionId = $el.attr('data-version-id');
    const version = $el.find('.version').text().trim();
    if (versionId && version) versions.push({ versionId, version });
  });

  return versions;
}

export function pickUptodownVersion(versions: readonly UptodownVersion[], version?: string): UptodownVersion {
  if (versions.length === 0) throw new Error('No Uptodown versions available');
  if (!version) return versions[0];

  const exactMatch = versions.find((candidate) => candidate.version === version);
  if (!exactMatch) throw new Error(`Version ${version} not found on Uptodown`);
  return exactMatch;
}

export async function resolveUptodownApk(packageName: string, _appTarget: AppTarget, version?: string): Promise<{ url: string; version: string }> {
  const appUrl = await findAppUrl(packageName);
  const { versionId, version: resolvedVersion } = pickUptodownVersion(await listVersions(appUrl), version);

  const downloadPageUrl = `${appUrl}/download/${versionId}`;
  console.log(`Resolving Uptodown download: ${downloadPageUrl}`);
  const url = await resolveDownloadUrlViaBrowser(downloadPageUrl, DOWNLOAD_BUTTON_SELECTOR);

  console.log(`Resolved download URL: ${url}`);
  return { url, version: resolvedVersion };
}
