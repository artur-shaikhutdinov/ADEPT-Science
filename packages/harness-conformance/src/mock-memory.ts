import * as fs from "node:fs";
import path from "node:path";

// What a mock agent keeps of a conversation for its next process, as real agents do. It works in the folder of a project, and
// the file is there only after a prompt has asked for it.

const fileOf = (conversation: string) => path.join(process.cwd(), ".adept", `mock-memory-${conversation}.json`);

export function keepMemory(conversation: string, tag: string | null) {
  if (fs.existsSync(path.dirname(fileOf(conversation))))
    fs.writeFileSync(fileOf(conversation), JSON.stringify({ tag }));
}

/** Undefined if there is no such conversation. */
export function readMemory(conversation: string): string | null | undefined {
  if (!fs.existsSync(fileOf(conversation))) return undefined;
  return (JSON.parse(fs.readFileSync(fileOf(conversation), "utf8")) as { tag: string | null }).tag;
}
