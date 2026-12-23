#!/usr/bin/env python3
"""Adds the zips in dist/ to manifest.json, the plugin repository for Jellyfin.

Usage: manifest.py <base URL of the zips> <changelog>
"""
import hashlib
import json
import pathlib
import sys
import zipfile

base_url, changelog = sys.argv[1:]
root = pathlib.Path(__file__).parent
path = root / "manifest.json"
versions = json.loads(path.read_text())[0]["versions"] if path.exists() else []

for file in sorted((root / "dist").glob("*.zip")):
    with zipfile.ZipFile(file) as archive:
        meta = json.loads(archive.read("meta.json"))
    versions = [v for v in versions if v["version"] != meta["version"]]
    versions.append({
        "version": meta["version"],
        "changelog": changelog,
        "targetAbi": meta["targetAbi"],
        "sourceUrl": f"{base_url}/{file.name}",
        "checksum": hashlib.md5(file.read_bytes()).hexdigest(),
        "timestamp": meta["timestamp"],
    })

versions.sort(key=lambda v: [int(part) for part in v["version"].split(".")], reverse=True)
plugin = {key: meta[key] for key in ("guid", "name", "description", "overview", "owner", "category")}
path.write_text(json.dumps([{**plugin, "versions": versions}], indent=2) + "\n")
