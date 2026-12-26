import path from "node:path";
import { ServiceError, type UnsafeStart } from "../../../contracts/src/index.ts";

// A CLI that npm installs on Windows is a .cmd file, and only cmd.exe can run one. cmd.exe reads the command line itself,
// and the batch file reads it once more when it passes `%*` on. Node quotes for a program, not for them.
//
// So here each argument is in quotes, and a quote in it is doubled: then no reader ever sees `&`, `|`, `<` or `>` outside
// quotes, and the program still gets one quote. What quotes do not protect is refused, never changed or left out:
//
// - `%NAME%`, and `!NAME!` in a batch file with delayed expansion, become the value of a variable, which can be a key.
// - `^` is doubled by `call` in a batch file, and `!` can remove it.
// - A line break ends the command line: the agent would start with half of its arguments.
//
// A prompt can have all of these, so it is never an argument (see StreamJsonTransport).

const NOT_IN_ARGUMENT = /[\0-\x1f%!^]/;
/**
 * The batch files of npm use their own folder outside quotes. There `&` starts a command, and `^` disappears. No file of
 * Windows has `"` or a control character in its name, but nothing here relies on that: `"` would end the quotes.
 */
const NOT_IN_PATH = /[\0-\x1f"&^]/;
/**
 * cmd.exe takes no longer command line, and its own path and options count. A batch file that passes its arguments on has
 * the same limit for the line that this makes: one of npm needs some 30 characters more, and cmd.exe refuses it itself.
 */
const MAX_COMMAND_LINE = 8191;

/** A program of Windows with its full path: by its name alone, one in the current folder would be taken. */
export const systemProgram = (name: string) => path.join(process.env.SystemRoot || "C:\\Windows", "System32", name);

export const isBatchFile = (executable: string) => process.platform === "win32" && /\.(cmd|bat)$/i.test(executable);

function refuse(executable: string, unsafe: Omit<UnsafeStart, "executable">, why: string): never {
  throw new ServiceError(
    "HARNESS_UNAVAILABLE",
    `The agent was not started: ${why}. "${shown(executable)}" is a batch file, and Windows cannot pass this to it safely.`,
    { unsafeStart: { ...unsafe, executable: shown(executable) } },
  );
}

/** With control characters as `\x0a`: as they are, nobody would see them, and a line break would split the message. */
const shown = (text: string) =>
  text.replace(/[\0-\x1f]/g, control => "\\x" + control.charCodeAt(0).toString(16).padStart(2, "0"));

/** How to start a batch file, for `spawn` and `spawnSync`. Throws if an argument would not arrive as it is. */
export function batchFileCommand(executable: string, args: readonly string[]) {
  const inPath = NOT_IN_PATH.exec(executable)?.[0];
  if (inPath) {
    const character = shown(inPath);
    refuse(executable, { reason: "path", character }, `its path contains ${character}`);
  }
  for (const arg of args) {
    const found = NOT_IN_ARGUMENT.exec(arg)?.[0];
    if (!found) continue;
    // Not the argument itself: it can hold a key.
    const character = shown(found);
    refuse(executable, { reason: "argument", character }, `the model name or an argument contains ${character}`);
  }
  // `%cd:~,%` is always empty, so that `%` stays alone and names no variable.
  const file = `"${executable.replaceAll("%", "%%cd:~,%")}"`;
  // A backslash counts for the program only before a quote.
  const quoted = args.map(arg => `"${arg.replace(/(\\*)("|$)/g, (_, slashes, end) => slashes + slashes + end + end)}"`);
  const command = systemProgram("cmd.exe");
  // Without AutoRun and delayed expansion, with extensions (for `%cd:~,%`). With /s only the outer quotes are removed.
  const cmdArgs = ["/d", "/e:on", "/v:off", "/s", "/c", `"${[file, ...quoted].join(" ")}"`];
  if ([command, ...cmdArgs].join(" ").length > MAX_COMMAND_LINE) {
    refuse(executable, { reason: "length" }, "its arguments are too long");
  }
  return { command, args: cmdArgs, windowsVerbatimArguments: true };
}
