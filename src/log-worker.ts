import { spawn } from "node:child_process";
import { setTimeout as wait } from "node:timers/promises";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
if (process.argv[2] === "child") {
  process.on("disconnect", () => process.exit(0));
  setInterval(() => {}, 10000);
} else {
  const sub = spawn(process.execPath, [fileURLToPath(import.meta.url), "child"], {
    stdio: ["ignore", "ignore", "ignore", "ipc"],
    windowsHide: true,
  });
  sub.on("error", err => {
    console.error(err.message);
    process.exit(1);
  });
  process.send?.({ grandchild: sub.pid });
  const count = Number(process.argv[2]),
    delay = Number(process.argv[3]);
  for (let pos = 0; pos < count; pos += 250) {
    const end = Math.min(count, pos + 250);
    let text = "";
    for (let i = pos; i < end; i++) text += String(i).padStart(6, "0") + "\n";
    if (!process.stdout.write(text)) await once(process.stdout, "drain");
    if (delay) await wait(delay);
  }
  const exited = once(sub, "exit");
  sub.kill();
  await exited;
  process.disconnect?.();
}
