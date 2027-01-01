"""Windows feasibility only. Never supply notebook files or project code.

Use an isolated conda-forge prefix with r-base, r-irkernel, r-renv and a
Python client with jupyter_client. Pass micromamba.exe and prefix paths.
Alternatively pass --julia and julia.exe with JULIA_PROJECT set to an
isolated, precompiled IJulia project.
This checks a local loopback session, not sandbox enforcement.
"""

import os
from pathlib import Path
import secrets
import subprocess
import sys
import tempfile
from queue import Empty
from time import monotonic

from jupyter_client import BlockingKernelClient
from jupyter_client.connect import write_connection_file


def execute(client, source):
    mid = client.execute(source, allow_stdin=False)
    reply = client.get_shell_msg(timeout=10)
    if reply["parent_header"].get("msg_id") != mid or reply["content"]["status"] != "ok":
        raise RuntimeError("Unexpected kernel reply")
    results = []
    deadline = monotonic() + 10
    while monotonic() < deadline:
        try:
            event = client.get_iopub_msg(timeout=1)
        except Empty:
            continue
        if event["parent_header"].get("msg_id") != mid:
            continue
        content = event["content"]
        if event["msg_type"] in ("display_data", "execute_result"):
            results.append(content["data"]["text/plain"])
        if event["msg_type"] == "status" and content["execution_state"] == "idle":
            return results
    raise TimeoutError("No matching idle event")


def prepare_r(root):
    base = [str(Path(sys.argv[1]).resolve(strict=True)), "--no-rc", "run",
            "-p", str(Path(sys.argv[2]).resolve(strict=True))]
    env = dict(os.environ, LC_ALL="C", R_USER=str(root), R_LIBS_USER=str(root / "lib"))
    (root / "lib").mkdir()
    package = root / "adeptprobe"
    (package / "R").mkdir(parents=True)
    (package / "DESCRIPTION").write_text(
        "Package: adeptprobe\nVersion: 0.1.0\nTitle: Test Calculation\n"
        "Description: Test a simple numerical calculation.\nAuthor: ADEPT\n"
        "Maintainer: ADEPT <test@example.org>\nLicense: CC0\n", encoding="ascii")
    (package / "NAMESPACE").write_text("export(period)\n", encoding="ascii")
    (package / "R" / "period.R").write_text("period <- function(k) 2*pi/sqrt(k)\n", encoding="ascii")
    for args in [["build", "--no-manual", "adeptprobe"],
                 ["INSTALL", "-l", "lib", "adeptprobe_0.1.0.tar.gz"]]:
        subprocess.run(base + ["R", "CMD"] + args, cwd=root, env=env, timeout=90, check=True)

    return (base + ["Rscript", "--vanilla", "-e", "IRkernel::main()"], env,
            "library(adeptprobe); stopifnot(period(4) == pi); k <- 9",
            "stopifnot(abs(period(k)-2*pi/3)<1e-12); period(k)")


def probe(root):
    if sys.argv[1] == "--julia":
        project = Path(os.environ["JULIA_PROJECT"]).resolve(strict=True)
        command = [str(Path(sys.argv[2]).resolve(strict=True)), "--startup-file=no",
                   f"--project={project}", "-e", "using IJulia; IJulia.run_kernel()"]
        env = dict(os.environ, JULIA_PKG_OFFLINE="true")
        first = "period(k) = 2π/sqrt(k); @assert period(4) == Float64(π); k = 9;"
        second = "@assert abs(period(k)-2π/3)<1e-12; period(k)"
    else:
        command, env, first, second = prepare_r(root)
    connection, _ = write_connection_file(str(root / "kernel.json"), ip="127.0.0.1",
                                          key=secrets.token_hex(32).encode())
    client = BlockingKernelClient(connection_file=connection)
    client.load_connection_file()
    proc = subprocess.Popen(command + [connection], cwd=root, env=env)
    try:
        client.start_channels()
        client.wait_for_ready(timeout=60)
        execute(client, first)
        values = execute(client, second)
        if len(values) != 1 or "2.094395" not in values[0]:
            raise RuntimeError("Missing or incorrect period")
        client.shutdown()
        if proc.wait(timeout=10) != 0:
            raise RuntimeError("Abnormal kernel exit")
        print("Kernel period:", values[0])
    finally:
        client.stop_channels()
        if proc.poll() is None:
            subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"], check=True)
            proc.wait(timeout=10)


if __name__ == "__main__":
    if os.name != "nt" or len(sys.argv) != 3:
        raise SystemExit("Usage on Windows: python v064-jupyter-loopback-probe.py MICROMAMBA PREFIX | --julia JULIA")
    with tempfile.TemporaryDirectory(prefix="ADEPT kernel ") as directory:
        probe(Path(directory))
