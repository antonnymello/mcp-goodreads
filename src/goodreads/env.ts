import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { GoodreadsError } from './errors.js';

export type GoodreadsCredentials = {
  email: string;
  password: string;
};

type CredentialEnvironment = {
  GOODREADS_EMAIL?: string;
  GOODREADS_PASSWORD?: string;
};

const IGNORED_READ_ERROR_CODES = new Set(['ENOENT', 'EISDIR', 'EACCES', 'EPERM']);

const isIgnoredReadError = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  'code' in error &&
  IGNORED_READ_ERROR_CODES.has(String((error as NodeJS.ErrnoException).code));

const readAllowedDotEnvValues = (filePath: string): CredentialEnvironment => {
  try {
    const parsed = parseEnv(readFileSync(filePath, 'utf8'));
    return {
      ...(parsed.GOODREADS_EMAIL !== undefined ? { GOODREADS_EMAIL: parsed.GOODREADS_EMAIL } : {}),
      ...(parsed.GOODREADS_PASSWORD !== undefined
        ? { GOODREADS_PASSWORD: parsed.GOODREADS_PASSWORD }
        : {}),
    };
  } catch (error) {
    if (isIgnoredReadError(error)) return {};
    throw error;
  }
};

// Only allowlist credential keys from .env files and never mutate process.env.
export const readCredentials = (
  environment: NodeJS.ProcessEnv = process.env,
  dotEnvPaths: string[] = [],
): GoodreadsCredentials | null => {
  const mergedFromFiles: CredentialEnvironment = Object.assign(
    {},
    ...[...dotEnvPaths].reverse().map(readAllowedDotEnvValues),
  );

  const email = (environment.GOODREADS_EMAIL ?? mergedFromFiles.GOODREADS_EMAIL ?? '').trim();
  const password = environment.GOODREADS_PASSWORD ?? mergedFromFiles.GOODREADS_PASSWORD ?? '';
  const hasEmail = email.length > 0;
  const hasPassword = password.length > 0;

  if (!hasEmail && !hasPassword) return null;
  if (!hasEmail || !hasPassword) {
    throw new GoodreadsError('GOODREADS_EMAIL and GOODREADS_PASSWORD must be set together.');
  }

  return { email, password };
};
