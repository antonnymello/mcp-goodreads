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
  const hasDisplay = Boolean(environment.DISPLAY || environment.WAYLAND_DISPLAY);
  if (platform !== 'linux' || hasDisplay) return environment;
  try {
    return { ...parseDesktopVariables(await readSession(environment)), ...environment };
  } catch {
    return environment;
  }
};
