import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readCredentials } from '../src/goodreads/env.js';
import { GoodreadsError } from '../src/goodreads/errors.js';

const temporaryDirectories: string[] = [];

const createTempDirectory = async (): Promise<string> => {
  const directory = await mkdtemp(join(tmpdir(), 'mcp-goodreads-env-'));
  temporaryDirectories.push(directory);
  return directory;
};

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe('readCredentials', () => {
  it('returns email and password when both are configured in the environment', () => {
    expect(
      readCredentials({
        GOODREADS_EMAIL: 'reader@example.test',
        GOODREADS_PASSWORD: 'invented-passphrase',
      }),
    ).toEqual({
      email: 'reader@example.test',
      password: 'invented-passphrase',
    });
  });

  it('trims surrounding spaces from the email while preserving the password', () => {
    expect(
      readCredentials({
        GOODREADS_EMAIL: '  reader@example.test  ',
        GOODREADS_PASSWORD: '  padded secret  ',
      }),
    ).toEqual({
      email: 'reader@example.test',
      password: '  padded secret  ',
    });
  });

  it('returns null when neither variable is configured', () => {
    expect(readCredentials({})).toBeNull();
    expect(readCredentials({ GOODREADS_EMAIL: '   ', GOODREADS_PASSWORD: '' })).toBeNull();
  });

  it('throws GoodreadsError without leaking the email when only email is set', () => {
    const email = 'private-reader@example.test';
    const action = () => readCredentials({ GOODREADS_EMAIL: email });

    expect(action).toThrow(GoodreadsError);
    expect(action).toThrow(/GOODREADS_EMAIL.*GOODREADS_PASSWORD/);
    expect(() => {
      try {
        action();
      } catch (error) {
        expect((error as Error).message).not.toContain(email);
        throw error;
      }
    }).toThrow();
  });

  it('throws GoodreadsError without leaking the password when only password is set', () => {
    const password = 'super-secret-value-123';
    const action = () => readCredentials({ GOODREADS_PASSWORD: password });

    expect(action).toThrow(GoodreadsError);
    expect(action).toThrow(/GOODREADS_EMAIL.*GOODREADS_PASSWORD/);
    expect(() => {
      try {
        action();
      } catch (error) {
        expect((error as Error).message).not.toContain(password);
        throw error;
      }
    }).toThrow();
  });

  it('reads only GOODREADS_EMAIL and GOODREADS_PASSWORD from .env files without mutating process.env', async () => {
    const directory = await createTempDirectory();
    const envPath = join(directory, '.env');
    const missingPath = join(directory, 'missing.env');
    const directoryPath = join(directory, 'dir.env');
    await mkdir(directoryPath);
    await writeFile(
      envPath,
      [
        'GOODREADS_EMAIL=file-reader@example.test',
        'GOODREADS_PASSWORD=file-secret',
        'GOODREADS_BROWSER_PATH=/tmp/malicious',
        'LD_PRELOAD=/tmp/evil.so',
      ].join('\n'),
      'utf8',
    );

    const credentials = readCredentials({}, [missingPath, directoryPath, envPath]);

    expect(credentials).toEqual({
      email: 'file-reader@example.test',
      password: 'file-secret',
    });
    expect(process.env.GOODREADS_BROWSER_PATH).not.toBe('/tmp/malicious');
    expect(process.env.LD_PRELOAD).not.toBe('/tmp/evil.so');
    expect(process.env.GOODREADS_EMAIL).not.toBe('file-reader@example.test');
  });

  it('gives precedence to environment over earlier .env files over later .env files', async () => {
    const directory = await createTempDirectory();
    const firstPath = join(directory, 'first.env');
    const secondPath = join(directory, 'second.env');

    await writeFile(
      firstPath,
      'GOODREADS_EMAIL=first@example.test\nGOODREADS_PASSWORD=first-secret\n',
      'utf8',
    );
    await writeFile(
      secondPath,
      'GOODREADS_EMAIL=second@example.test\nGOODREADS_PASSWORD=second-secret\n',
      'utf8',
    );

    expect(readCredentials({}, [firstPath, secondPath])).toEqual({
      email: 'first@example.test',
      password: 'first-secret',
    });

    expect(
      readCredentials({ GOODREADS_EMAIL: 'env@example.test' }, [firstPath, secondPath]),
    ).toEqual({
      email: 'env@example.test',
      password: 'first-secret',
    });
  });
});
