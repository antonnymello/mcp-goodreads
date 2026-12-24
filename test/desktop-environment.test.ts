import { describe, expect, it, vi } from 'vitest';
import { resolveDesktopEnvironment } from '../src/goodreads/desktop-environment.js';

const SESSION = [
  'HOME=/invented/session-home',
  'INVENTED_TOKEN=do-not-copy',
  'DISPLAY=:7',
  'WAYLAND_DISPLAY=wayland-7',
  'XDG_RUNTIME_DIR=/invented/runtime',
  'DBUS_SESSION_BUS_ADDRESS=unix:path=/invented/bus',
  "XAUTHORITY=$'/invented/with\\tescape'",
  '',
].join('\n');

const createSessionReader = () => vi.fn(async () => SESSION);

describe('resolveDesktopEnvironment', () => {
  it('adds only the desktop variables when a Linux client did not pass them', async () => {
    const environment = await resolveDesktopEnvironment(
      'linux',
      { HOME: '/invented/home' },
      createSessionReader(),
    );

    expect(environment).toEqual({
      HOME: '/invented/home',
      DISPLAY: ':7',
      WAYLAND_DISPLAY: 'wayland-7',
      XDG_RUNTIME_DIR: '/invented/runtime',
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/invented/bus',
    });
  });

  it('keeps the values the client passed', async () => {
    const environment = await resolveDesktopEnvironment(
      'linux',
      { XDG_RUNTIME_DIR: '/invented/chosen' },
      createSessionReader(),
    );

    expect(environment).toMatchObject({ XDG_RUNTIME_DIR: '/invented/chosen', DISPLAY: ':7' });
  });

  it.each([
    ['linux', { DISPLAY: ':0' }],
    ['linux', { WAYLAND_DISPLAY: 'wayland-0' }],
    ['darwin', {}],
    ['win32', {}],
  ] as const)('does not read the session on %s with %o', async (platform, received) => {
    const readSession = createSessionReader();

    expect(await resolveDesktopEnvironment(platform, received, readSession)).toEqual(received);
    expect(readSession).not.toHaveBeenCalled();
  });

  it('continues with the received environment when the session cannot be read', async () => {
    const received = { HOME: '/invented/home' };

    const environment = await resolveDesktopEnvironment('linux', received, async () => {
      throw new Error('no systemd');
    });

    expect(environment).toEqual(received);
  });

  it('strips Goodreads credentials before calling systemctl or returning the child env', async () => {
    const readSession = createSessionReader();

    const environment = await resolveDesktopEnvironment(
      'linux',
      {
        HOME: '/invented/home',
        GOODREADS_EMAIL: 'reader@example.test',
        GOODREADS_PASSWORD: 'invented-password',
      },
      readSession,
    );

    expect(readSession).toHaveBeenCalledWith({ HOME: '/invented/home' });
    expect(environment).not.toHaveProperty('GOODREADS_EMAIL');
    expect(environment).not.toHaveProperty('GOODREADS_PASSWORD');
  });
});
