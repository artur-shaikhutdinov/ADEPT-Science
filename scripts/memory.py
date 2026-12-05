"""Sample resident bytes of a desktop process tree and its detached project service."""
import json
import sys
from pathlib import Path

local = Path(__file__).resolve().parents[1] / ".tools" / "metrics"
if local.exists():
    sys.path.insert(0, str(local))
import psutil

seen = {}
for pid in map(int, sys.argv[1:]):
    root = psutil.Process(pid)
    for process in [root, *root.children(recursive=True)]:
        try:
            seen[process.pid] = process.memory_info().rss
        except psutil.NoSuchProcess:
            pass
print(json.dumps(dict(bytes=sum(seen.values()), processes=len(seen))))
