"""Audit a local resource kit against pinned TeX Live archives without extraction.

Use python scripts/tex-source-audit.py KIT CACHE REPORT [--fetch]. Fetching
downloads public distribution archives only. Never treats a package name or
a catalog license tag as proof of redistribution rights.
"""
import argparse
import difflib
import hashlib
import json
import lzma
from pathlib import Path
import re
import tarfile
from urllib.request import urlopen

CATALOGS = {
    2021: "a9257a3999861c2a26db0f395979bce2884cac61892d9d95ce3f6d6a50cd88ea",
    2023: "c3ed3818114393f3ff5ef5bb4fd3e8b460f49d0b2532457d72875c6b6bab34ae",
}
MANIFEST = "937f5102d659b23fe264f8869c1bd6f208174d98e0e6a7a9ae4fdfbf3b28cdae"


def verified(file, url, expected, fetch):
    if not file.exists():
        if not fetch:
            raise FileNotFoundError(url)
        with urlopen(url, timeout=90) as stream:
            data = stream.read()
    else:
        data = file.read_bytes()
    if hashlib.new("sha512" if len(expected) == 128 else "sha256", data).hexdigest() != expected:
        raise ValueError(f"Checksum mismatch for {file.name}")
    if not file.exists():
        file.write_bytes(data)
    return data


def audit(kit, cache, fetch):
    cache.mkdir(parents=True, exist_ok=True)
    files = {}
    for item in json.loads(verified(kit / "files.json", "", MANIFEST, False)):
        name = item["file"]
        verified(kit / "bundle" / name, "", item["sha256"], False)
        files[name] = {"sha256": item["sha256"], "matches": []}
    archives = {}
    for year, checksum in CATALOGS.items():
        base = f"https://ftp.math.utah.edu/pub/tex/historic/systems/texlive/{year}/tlnet-final/"
        catalog = verified(cache / f"{year}.tlpdb.xz", base + "tlpkg/texlive.tlpdb.xz", checksum, fetch)
        for entry in lzma.decompress(catalog).decode().split("\nname "):
            lines = entry.splitlines()
            package = lines[0]
            if not re.fullmatch(r"[\w.-]+", package) or (package == "revtex") != (year == 2023):
                continue
            candidates = {Path(line).name for line in lines if line.startswith(" ") and
                          ("/tex/" in line or "/fonts/" in line or "/bibtex/" in line)} & files.keys()
            if not candidates - {"OFL.txt"}:
                continue
            meta = dict(line.split(" ", 1) for line in lines if " " in line and not line.startswith(" "))

            def archive(kind, suffix):
                name = package + suffix + ".tar.xz"
                path = cache / f"{year}-{name}"
                url = base + "archive/" + name
                sha = meta[kind + "containerchecksum"]
                verified(path, url, sha, fetch)
                archives[path.name] = {"url": url, "sha512": sha}
                return path

            if "containerchecksum" not in meta:
                continue
            matched = False
            with tarfile.open(archive("", ""), "r:xz") as tar:
                for member in tar:
                    name = Path(member.name).name
                    if not member.isfile() or name not in candidates:
                        continue
                    raw = tar.extractfile(member).read()
                    info = {"year": year, "package": package, "file": member.name,
                            "catalogLicense": meta.get("catalogue-license")}
                    if hashlib.sha256(raw).hexdigest() == files[name]["sha256"]:
                        files[name]["matches"].append(info)
                    elif (package, name) in {("latex", "latex.ltx"), ("listings", "listings.sty"),
                                             ("l3backend", "l3backend-xetex.def")}:
                        local = (kit / "bundle" / name).read_bytes()
                        delta = difflib.diff_bytes(difflib.unified_diff, raw.splitlines(True),
                                                   local.splitlines(True), member.name.encode(), name.encode())
                        files[name]["modified"] = dict(info, diff=b"".join(delta).decode("latin1"))
                    else:
                        continue
                    matched = True
            if matched:
                for kind, suffix in [("src", ".source"), ("doc", ".doc")]:
                    if kind + "containerchecksum" in meta:
                        archive(kind, suffix)
    return {"files": files, "archives": archives}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for arg in ["kit", "cache", "report"]:
        parser.add_argument(arg, type=Path)
    parser.add_argument("--fetch", action="store_true")
    options = parser.parse_args()
    result = audit(options.kit, options.cache, options.fetch)
    options.report.write_text(json.dumps(result, indent=2), encoding="utf8")
    resources = result["files"].values()
    print("Exact", sum(bool(f["matches"]) for f in resources), "modified",
          sum("modified" in f for f in resources), "of", len(resources))
