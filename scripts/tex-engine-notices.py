"""Collect bundled notices from the pinned Tectonic build artifact, without extraction."""
from pathlib import Path, PurePosixPath
from hashlib import sha256
import re
import sys
import tarfile
import zipfile

ARCHIVE = "ca9d6168fab15178f6f6eeef821cf2c80a865f8a3b887634c695c6b75aed42a7"


def collect(archive, engine):
    if sha256(archive.read_bytes()).hexdigest() != ARCHIVE:
        raise ValueError("Unexpected review archive")
    texts = {}
    with tarfile.open(archive, "r:gz") as tar:
        for member in tar:
            if not member.isfile():
                continue
            name = PurePosixPath(member.name).relative_to("engine-review")
            if str(name) == "engine.sha256":
                expected = tar.extractfile(member).read().decode().strip().lower()
                if sha256(engine.read_bytes()).hexdigest() != expected:
                    raise ValueError("Review archive does not describe this executable")
            if str(name) == "tectonic.zip":
                with zipfile.ZipFile(tar.extractfile(member)) as source:
                    for file in source.namelist():
                        if not file.endswith("/") and is_notice(PurePosixPath(file)):
                            texts["tectonic/" + file] = source.read(file)
            elif name.parts[0] == "native" or str(name) in ("revision.txt", "engine.sha256", "crates.txt", "adept.patch"):
                texts[str(name)] = tar.extractfile(member).read()
            elif name.parts[0] == "vendor" and is_notice(name):
                texts[str(name)] = tar.extractfile(member).read()
    if not {"engine.sha256", "tectonic/LICENSE", "crates.txt"} <= texts.keys():
        raise ValueError("Missing notices")
    return b"".join(b"\n===== " + name.encode() + b" =====\n" + raw + b"\n"
                    for name, raw in sorted(texts.items()))


def is_notice(path):
    return bool(re.match(r"^(?:COPYING|COPYRIGHT|LICEN[CS]E|NOTICE|UNLICENSE)(?:[._-]|$)", path.name, re.I))


if __name__ == "__main__":
    archive, kit = map(Path, sys.argv[1:])
    notices = collect(archive, kit / "tectonic.exe")
    (kit / "engine-notices.txt").write_bytes(notices)
    print(sha256(notices).hexdigest())
