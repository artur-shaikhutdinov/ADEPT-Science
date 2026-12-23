/** Exit codes of the daemon. */
export const DAEMON_EXIT = {
  /** It could not start or could not stop cleanly. */
  failed: 1,
  /** Another host holds the lock of the folder: it is starting, running or still stopping. */
  locked: 75,
} as const;
