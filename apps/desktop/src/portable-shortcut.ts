import path from "node:path";

/**
 * Windows takes the name and the icon of our notifications from a shortcut in the Start menu, and Electron writes it at
 * the first use (#111). The portable build runs from a temporary folder that is gone after the exit, so there the
 * shortcut would lead nowhere, and it would replace the one of an installed ADEPT Science. No Electron import.
 */
export type Shortcut = { target: string; cwd?: string };
type Shell = {
  read(file: string): Shortcut;
  update(file: string, shortcut: Shortcut): boolean;
  exists(file: string): boolean;
};

const read = (shell: Shell, file: string): Shortcut | null => {
  try {
    return shell.read(file);
  } catch {
    return null; // there is none
  }
};
const same = (a: string, b: string) => path.win32.normalize(a).toLowerCase() === path.win32.normalize(b).toLowerCase();

/**
 * Call before Electron writes the shortcut. The result, called again and again, returns true when the work is done: the
 * shortcut leads back to the installed app, or else to the portable file that the user started.
 */
export function portableShortcut(shell: Shell, file: string, running: string, portableFile: string): () => boolean {
  const before = read(shell, file);
  const installed = before && !same(before.target, running) && shell.exists(before.target) ? before : null;
  return () => {
    const now = read(shell, file);
    if (!now || !same(now.target, running)) return false;
    return shell.update(file, installed ?? { target: portableFile, cwd: path.win32.dirname(portableFile) });
  };
}
