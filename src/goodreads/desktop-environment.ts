import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

type Environment = Record<string, string | undefined>;

const DESKTOP_VARIABLES = [
  'DISPLAY',
  'WAYLAND_DISPLAY',
  'XAUTHORITY',
  'XDG_RUNTIME_DIR',
  'DBUS_SESSION_BUS_ADDRESS',
];

const SESSION_TIMEOUT_MS = 5_000;
const SENSITIVE_VARIABLES = new Set(['GOODREADS_EMAIL', 'GOODREADS_PASSWORD']);

const stripSensitiveVariables = (environment: Environment): Environment =>
  Object.fromEntries(
    Object.entries(environment).filter(([name]) => !SENSITIVE_VARIABLES.has(name)),
  );

const readSystemdSession = async (environment: Environment): Promise<string> => {
  const { stdout } = await promisify(execFile)('systemctl', ['--user', 'show-environment'], {
    env: { XDG_RUNTIME_DIR: `/run/user/${process.getuid?.()}`, ...environment },
    timeout: SESSION_TIMEOUT_MS,
  });
  return stdout;
};

const parseDesktopVariables = (sessionEnvironment: string): Environment =>
  Object.fromEntries(
    sessionEnvironment.split('\n').flatMap((line) => {
      const separatorIndex = line.indexOf('=');
      const name = line.slice(0, separatorIndex);
      const value = line.slice(separatorIndex + 1);
      const isQuoted = value.startsWith("$'");
      return DESKTOP_VARIABLES.includes(name) && !isQuoted ? [[name, value]] : [];
    }),
  );

/** MCP clients start servers without the variables a Linux browser needs to open a window. */
export const resolveDesktopEnvironment = async (
  platform: NodeJS.Platform = process.platform,
  environment: Environment = process.env,
  readSession: (environment: Environment) => Promise<string> = readSystemdSession,
): Promise<Environment> => {
  const sanitizedEnvironment = stripSensitiveVariables(environment);
  const hasDisplay = Boolean(sanitizedEnvironment.DISPLAY || sanitizedEnvironment.WAYLAND_DISPLAY);
  if (platform !== 'linux' || hasDisplay) return sanitizedEnvironment;
  try {
    return {
      ...parseDesktopVariables(await readSession(sanitizedEnvironment)),
      ...sanitizedEnvironment,
    };
  } catch {
    return sanitizedEnvironment;
  }
};
