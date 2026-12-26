// An agent whose cmd.exe has gone is found by its start time. When summer time ends, one hour of the local clock comes
// twice, so only UTC tells the two apart. The computer's own time zone does not change: PowerShell gets one for the test.
import { test } from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { spawnHarnessProcess, stopHarnessProcess } from "../packages/harness/src/transports/types.ts";

// In this zone 02:30 comes twice on 25 October 2026: at 00:30 UTC in summer time and at 01:30 UTC in winter time.
const BERLIN = `
  $cache = [TimeZoneInfo].GetField('s_cachedData', 'NonPublic,Static').GetValue($null)
  [void][TimeZoneInfo]::Local
  $local = $cache.GetType().GetField('m_localTimeZone', 'NonPublic,Instance')
  $local.SetValue($cache, [TimeZoneInfo]::FindSystemTimeZoneById('W. Europe Standard Time'))
`;

/** PowerShell code that finds children with these start times instead of the real ones, and names those it would end. */
const children = (times: string[]) => `
  function taskkill { "end $($args[-1])" }
  function Get-CimInstance {
    ${times
      .map(
        time => `[pscustomobject]@{ ProcessId = '${time}'; CreationDate = ([DateTimeOffset]'${time}').LocalDateTime }`,
      )
      .join("\n    ")}
  }
`;

test(
  "the hour that comes twice hides no agent and ends no other process",
  {
    skip: process.platform !== "win32",
  },
  async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-orphan-"));
    const script = path.join(dir, "agent.mjs");
    fs.writeFileSync(script, "console.log(process.pid); setInterval(() => {}, 1000);");
    const cmd = path.join(dir, "agent.cmd");
    fs.writeFileSync(cmd, `@"${process.execPath}" "${script}"\r\n`);
    const { execFile } = childProcess;
    let command = "";
    let agent = 0;
    // Takes the command and ends the agent itself.
    const take = ((_file: string, args: string[], _options: object, done: (err: null) => void) => {
      command = args.at(-1)!;
      process.kill(agent);
      agent = 0;
      done(null);
    }) as unknown as typeof execFile;
    t.after(() => {
      childProcess.execFile = execFile;
      syncBuiltinESMExports();
      if (agent) process.kill(agent);
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 60 });
    });
    childProcess.execFile = take;
    syncBuiltinESMExports();

    // The cmd.exe lives from 02:50 in summer time to 02:10 in winter time, 20 minutes later.
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-10-25T00:50:00Z") });
    const child = spawnHarnessProcess(cmd, [], dir, process.env);
    agent = Number(String((await once(child.stdout!, "data"))[0]));
    t.mock.timers.setTime(Date.parse("2026-10-25T01:10:00Z"));
    process.kill(child.pid!);
    await stopHarnessProcess(child);
    assert.match(command, /^Get-CimInstance Win32_Process /);

    // The second and third are its own. The others show 02:55 and 02:05 too, but an hour off.
    const times = ["2026-10-25T00:05Z", "2026-10-25T00:55Z", "2026-10-25T01:05Z", "2026-10-25T01:55Z"];
    const answer = childProcess.spawnSync(
      path.join(process.env.SystemRoot!, "System32\\WindowsPowerShell\\v1.0\\powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-Command", BERLIN + children(times) + command],
      { encoding: "utf8", windowsHide: true },
    );
    assert.equal(answer.stderr, "");
    assert.deepEqual(answer.stdout.trim().split(/\r?\n/), ["end 2026-10-25T00:55Z", "end 2026-10-25T01:05Z"]);
  },
);
