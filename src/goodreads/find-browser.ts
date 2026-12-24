import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { GoodreadsError } from './errors.js';

const MAC_APPLICATIONS = [
  'Google Chrome.app/Contents/MacOS/Google Chrome',
  'Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  'Brave Browser.app/Contents/MacOS/Brave Browser',
  'Chromium.app/Contents/MacOS/Chromium',
];

const WINDOWS_PROGRAMS = [
  'Google\\Chrome\\Application\\chrome.exe',
  'Microsoft\\Edge\\Application\\msedge.exe',
  'BraveSoftware\\Brave-Browser\\Application\\brave.exe',
];

const LINUX_COMMANDS = [
  'google-chrome',
  'google-chrome-stable',
  'microsoft-edge',
  'brave-browser',
  'chromium',
  'chromium-browser',
];

const candidatePaths = (platform: NodeJS.Platform, environment: NodeJS.ProcessEnv): string[] => {
  if (platform === 'darwin') {
    return ['/Applications', join(homedir(), 'Applications')].flatMap((folder) =>
      MAC_APPLICATIONS.map((application) => join(folder, application)),
    );
  }
  if (platform === 'win32') {
    const folders = [
      environment.PROGRAMFILES,
      environment['PROGRAMFILES(X86)'],
      environment.LOCALAPPDATA,
    ];
    return folders.flatMap((folder) =>
      folder === undefined ? [] : WINDOWS_PROGRAMS.map((program) => join(folder, program)),
    );
  }
  return ['/usr/bin', '/usr/local/bin', '/snap/bin'].flatMap((folder) =>
    LINUX_COMMANDS.map((command) => join(folder, command)),
  );
};

export const findBrowser = (
  platform: NodeJS.Platform = process.platform,
  environment: NodeJS.ProcessEnv = process.env,
  fileExists: (path: string) => boolean = existsSync,
): string => {
  const configuredPath = environment.GOODREADS_BROWSER_PATH;
  if (configuredPath) {
    if (fileExists(configuredPath)) return configuredPath;
    throw new GoodreadsError('GOODREADS_BROWSER_PATH points to a file that does not exist.');
  }

  const browserPath = candidatePaths(platform, environment).find(fileExists);
  if (browserPath === undefined) {
    throw new GoodreadsError(
      'No supported browser found. Install Chrome, Edge, Brave or Chromium, or set GOODREADS_BROWSER_PATH.',
    );
  }
  return browserPath;
};
