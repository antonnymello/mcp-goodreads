import { setTimeout as setTimeoutPromise } from 'node:timers/promises';

export const STILL_RUNNING: unique symbol = Symbol('still running');

export type BackgroundTask<Result> = {
  isRunning: () => boolean;
  hasUndeliveredFailure: () => boolean;
  /** Starts the work, or joins the current one, and delivers its outcome exactly once. */
  waitForOutcome: (limitMs?: number) => Promise<Result | typeof STILL_RUNNING>;
  discardOutcome: () => void;
};

const waitAtMost = async <Result>(
  operation: Promise<Result>,
  milliseconds: number,
): Promise<Result | typeof STILL_RUNNING> => {
  const timeout = new AbortController();
  const limit = setTimeoutPromise(milliseconds, STILL_RUNNING, { signal: timeout.signal });
  limit.catch(() => undefined);
  try {
    return await Promise.race([operation, limit]);
  } finally {
    timeout.abort();
  }
};

/** Keeps slow browser work alive between tool calls, because MCP clients time out in about a minute. */
export const createBackgroundTask = <Result>(
  run: () => Promise<Result>,
  waitLimitMs: number,
): BackgroundTask<Result> => {
  type State = 'running' | 'succeeded' | 'failed';
  let current: { outcome: Promise<Result>; state: State } | null = null;

  const start = () => {
    const task = { outcome: run(), state: 'running' as State };
    task.outcome.then(
      () => {
        task.state = 'succeeded';
      },
      () => {
        task.state = 'failed';
      },
    );
    return task;
  };

  return {
    isRunning: () => current?.state === 'running',
    hasUndeliveredFailure: () => current?.state === 'failed',
    discardOutcome: () => {
      if (current?.state !== 'running') current = null;
    },
    waitForOutcome: async (limitMs = waitLimitMs) => {
      current ??= start();
      const task = current;
      const deliver = () => {
        if (current === task) current = null;
      };
      try {
        const result = await waitAtMost(task.outcome, limitMs);
        if (result !== STILL_RUNNING) deliver();
        return result;
      } catch (error) {
        deliver();
        throw error;
      }
    },
  };
};
