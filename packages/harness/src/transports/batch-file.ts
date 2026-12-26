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
/** The batch files of npm use their own folder outside quotes. There `&` starts a command, and `^` disappears. */
const NOT_IN_PATH = /[&^]/;
/** cmd.exe takes no longer command line. */
const MAX_COMMAND_LINE = 8191;

/** A program of Windows with its full path: by its name alone, one in the current folder would be taken. */
export const systemProgram = (name: string) => path.join(process.env.SystemRoot || "C:\\Windows", "System32", name);

export const isBatchFile = (executable: string) => process.platform === "win32" && /\.(cmd|bat)$/i.test(executable);

function refuse(executable: string, unsafe: UnsafeStart, why: string): never {
  throw new ServiceError(
    "HARNESS_UNAVAILABLE",
    `The agent was not started: ${why}. "${executable}" is a batch file, and Windows cannot pass this to it safely.`,
    { unsafeStart: unsafe },
  );
}

const shown = (character: string) => (character < " " ? "\\x" + character.charCodeAt(0).toString(16) : character);

/** How to start a batch file, for `spawn` and `spawnSync`. Throws if an argument would not arrive as it is. */
export function batchFileCommand(executable: string, args: readonly string[]) {
  const inPath = NOT_IN_PATH.exec(executable)?.[0];
  if (inPath) {
    refuse(executable, { reason: "path", character: inPath, executable }, `its path contains ${inPath}`);
  }
  for (const arg of args) {
    const found = NOT_IN_ARGUMENT.exec(arg)?.[0];
    if (!found) continue;
    // Not the argument itself: it can hold a key.
    const character = shown(found);
    refuse(
      executable,
      { reason: "argument", character, executable },
      `the model name or an argument contains ${character}`,
    );
  }
  // `%cd:~,%` is always empty, so that `%` stays alone and names no variable.
  const file = `"${executable.replaceAll("%", "%%cd:~,%")}"`;
  // A backslash counts for the program only before a quote.
  const quoted = args.map(arg => `"${arg.replace(/(\\*)("|$)/g, (_, slashes, end) => slashes + slashes + end + end)}"`);
  const line = [file, ...quoted].join(" ");
  if (line.length > MAX_COMMAND_LINE) {
    refuse(executable, { reason: "length", executable }, "its arguments are too long");
  }
  return {
    command: systemProgram("cmd.exe"),
    // Without AutoRun and delayed expansion, with extensions (for `%cd:~,%`). With /s only the outer quotes are removed.
    args: ["/d", "/e:on", "/v:off", "/s", "/c", `"${line}"`],
    windowsVerbatimArguments: true,
  };
}
