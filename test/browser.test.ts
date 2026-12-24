import { describe, expect, it } from 'vitest';
import { findBrowser } from '../src/goodreads/find-browser.js';
import { isAllowedWhileReading } from '../src/goodreads/goodreads-browser.js';

const onlyExisting =
  (existingPath: string) =>
  (path: string): boolean =>
    path === existingPath;

describe('findBrowser', () => {
  it('prefers the configured path', () => {
    const environment = { GOODREADS_BROWSER_PATH: '/opt/invented/browser' };

    expect(findBrowser('linux', environment, () => true)).toBe('/opt/invented/browser');
  });

  it('fails when the configured path does not exist', () => {
    const environment = { GOODREADS_BROWSER_PATH: '/opt/missing' };

    expect(() => findBrowser('linux', environment, onlyExisting('/usr/bin/chromium'))).toThrow(
      'GOODREADS_BROWSER_PATH',
    );
  });

  it.each<[NodeJS.Platform, NodeJS.ProcessEnv, string]>([
    ['linux', {}, '/usr/bin/chromium'],
    ['darwin', {}, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'],
    ['win32', { PROGRAMFILES: 'programs' }, 'programs/Google/Chrome/Application/chrome.exe'],
  ])('finds an installed browser on %s', (platform, environment, expectedPath) => {
    // join() uses the separator of the machine running the tests
    const normalizeSeparators = (path: string) => path.replaceAll('\\', '/');
    const fileExists = (path: string) => normalizeSeparators(path) === expectedPath;

    expect(normalizeSeparators(findBrowser(platform, environment, fileExists))).toBe(expectedPath);
  });

  it('explains how to fix a missing browser', () => {
    expect(() => findBrowser('linux', {}, () => false)).toThrow('No supported browser found');
  });
});

describe('isAllowedWhileReading', () => {
  it.each([
    ['GET', 'https://www.goodreads.com/review/list', 'document', true],
    ['HEAD', 'https://www.goodreads.com/review/list', 'fetch', true],
    ['POST', 'https://goodreads.com/review', 'fetch', false],
    ['POST', 'https://www.goodreads.com/review', 'document', false],
    ['PUT', 'https://api.goodreads.com/shelf', 'xhr', false],
    ['DELETE', 'https://www.goodreads.com/review/1', 'xhr', false],
    ['POST', 'https://token.awswaf.com/verify', 'fetch', true],
    ['POST', 'https://abc123.edge.sdk.awswaf.com/telemetry', 'fetch', true],
    ['POST', 'https://notawswaf.com/collect', 'fetch', false],
    ['POST', 'https://third-party.invented.test/graphql', 'fetch', false],
    ['GET', 'https://www.goodreads.com/cover.jpg', 'image', false],
    ['GET', 'https://static.invented.test/font.woff', 'font', false],
    ['GET', 'https://static.invented.test/clip.mp4', 'media', false],
  ])('%s %s (%s) is allowed: %s', (method, url, resourceType, isAllowed) => {
    expect(isAllowedWhileReading({ method, url, resourceType })).toBe(isAllowed);
  });
});
