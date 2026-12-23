/** Exit codes of the daemon. */
export const DAEMON_EXIT = {
  /** It stopped after a request or a signal, and released its lock. */
  stopped: 0,
  /** It could not start, could not stop cleanly, or a second signal ended it while it was stopping. */
  failed: 1,
  /** Another host holds the lock of the folder: it is starting, running or still stopping. */
  locked: 75,
} as const;
