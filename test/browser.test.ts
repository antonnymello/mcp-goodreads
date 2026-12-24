import { describe, expect, it } from 'vitest';
import { findBrowser } from '../src/goodreads/find-browser.js';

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
