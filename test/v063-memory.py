"""Sample the large Electron fixture's process family. Requires psutil.

Run after pnpm build with python test/v063-memory.py 5 NEW_DIRECTORY.
Record working sets, including the test driver (which becomes the host for
rerun, export and recovery). Never record command lines or host secrets.
"""
import json
from pathlib import Path
import shutil
import subprocess
import sys
import time

import psutil


def run(size, output):
    if size not in (1, 5):
        raise ValueError("Choose 1 or 5 GiB")
    output.mkdir(exist_ok=False)
    start = time.monotonic()
    peak = peak_children = samples = lost = 0
    with (output / "cycle.log").open("wb") as log, (output / "samples.jsonl").open("w") as trace:
        process = subprocess.Popen([shutil.which("node"), "test/v063c1-large.ts", str(size)],
                                   stdout=log, stderr=subprocess.STDOUT)
        root = psutil.Process(process.pid)
        known = {root}
        while process.poll() is None:
            rows = []
            for parent in list(known):
                try:
                    known.update(parent.children(recursive=True))
                except psutil.NoSuchProcess:
                    known.discard(parent)
                except psutil.AccessDenied:
                    lost += 1
            for proc in list(known):
                try:
                    with proc.oneshot():
                        if not proc.is_running():
                            known.discard(proc)
                            continue
                        name = proc.name().lower()
                        if name in ("electron", "electron.exe", "electron helper", "electron helper (renderer)"):
                            continue
                        rows.append([proc.pid, name, proc.memory_info().rss])
                except psutil.NoSuchProcess:
                    known.discard(proc)
                except psutil.AccessDenied:
                    lost += 1
            total = sum(row[2] for row in rows)
            children = sum(row[2] for row in rows if row[0] != process.pid)
            peak = max(peak, total)
            peak_children = max(peak_children, children)
            trace.write(json.dumps([time.monotonic() - start, rows]) + "\n")
            samples += 1
            time.sleep(0.2)
    result = dict(sizeGiB=size, elapsedSeconds=time.monotonic()-start,
                  driverPid=process.pid, sampledMaxBytesIncludingDriver=peak,
                  sampledMaxBytesExcludingDriver=peak_children, samples=samples,
                  accessDenied=lost, exitCode=process.returncode, psutil=psutil.__version__)
    (output / "memory.json").write_text(json.dumps(result, indent=2), encoding="utf8")
    print(json.dumps(result))
    return process.returncode or int(lost != 0)


if __name__ == "__main__":
    sys.exit(run(int(sys.argv[1]), Path(sys.argv[2])))
