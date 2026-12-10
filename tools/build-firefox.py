#!/usr/bin/env python3
"""
Build the Firefox package: python3 tools/build-firefox.py

Writes dist/firefox/ (unpacked) and dist/discord-channel-exporter-<version>-firefox.xpi.
The code is shared with Chrome; only the manifest differs (background.scripts
instead of a service worker, plus a gecko add-on ID). Only the files in INCLUDE
are packaged, so stray exports in the repo folder never end up in the .xpi.
"""
import json
import shutil
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DIST = ROOT / "dist"
OUT_DIR = DIST / "firefox"

# Keep this ID stable: Firefox keys stored settings and site permissions to it.
GECKO_ID = "discord-channel-exporter@dce.local"
# data_collection_permissions needs 140 on desktop and 142 on Android.
MIN_VERSION = "142.0"

INCLUDE = [
    "background.js",
    "content.js",
    "token-bridge.js",
    "popup.html",
    "popup.css",
    "popup.js",
    "print.html",
    "print.js",
    "icons",
    "lib",
    "src",
    "LICENSE",
]
SKIP_NAMES = {".DS_Store", "Thumbs.db"}


def firefox_manifest(manifest: dict) -> dict:
    m = json.loads(json.dumps(manifest))  # deep copy
    bg = m.get("background", {})
    worker = bg.get("service_worker")
    if worker:
        m["background"] = {"scripts": [worker]}
    m["browser_specific_settings"] = {
        "gecko": {
            "id": GECKO_ID,
            "strict_min_version": MIN_VERSION,
            # Nothing is sent to the developer or any third party.
            "data_collection_permissions": {"required": ["none"]},
        }
    }
    return m


def referenced_files(m: dict) -> set:
    """Every file path the manifest points at, to check the package is complete."""
    refs = set(m.get("background", {}).get("scripts", []))
    for cs in m.get("content_scripts", []):
        refs.update(cs.get("js", []))
        refs.update(cs.get("css", []))
    action = m.get("action", {})
    if action.get("default_popup"):
        refs.add(action["default_popup"])
    refs.update(action.get("default_icon", {}).values())
    refs.update(m.get("icons", {}).values())
    for war in m.get("web_accessible_resources", []):
        refs.update(war.get("resources", []))
    return refs


def main() -> int:
    manifest = json.loads((ROOT / "manifest.json").read_text(encoding="utf-8"))
    ff = firefox_manifest(manifest)

    if OUT_DIR.exists():
        shutil.rmtree(OUT_DIR)
    OUT_DIR.mkdir(parents=True)

    for name in INCLUDE:
        src = ROOT / name
        if src.is_dir():
            shutil.copytree(src, OUT_DIR / name, ignore=shutil.ignore_patterns(*SKIP_NAMES))
        elif src.is_file():
            shutil.copy2(src, OUT_DIR / name)
        else:
            print(f"error: {name} is missing", file=sys.stderr)
            return 1
    (OUT_DIR / "manifest.json").write_text(json.dumps(ff, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    missing = sorted(p for p in referenced_files(ff) if not (OUT_DIR / p).is_file())
    if missing:
        print("error: manifest references files that were not packaged: " + ", ".join(missing), file=sys.stderr)
        return 1

    xpi = DIST / f"discord-channel-exporter-{ff['version']}-firefox.xpi"
    xpi.unlink(missing_ok=True)
    files = sorted(p for p in OUT_DIR.rglob("*") if p.is_file())
    with zipfile.ZipFile(xpi, "w", zipfile.ZIP_DEFLATED) as zf:
        # manifest.json first; forward-slash paths at the archive root, as Firefox expects.
        zf.write(OUT_DIR / "manifest.json", "manifest.json")
        for p in files:
            rel = p.relative_to(OUT_DIR).as_posix()
            if rel != "manifest.json":
                zf.write(p, rel)

    print(f"unpacked: {OUT_DIR.relative_to(ROOT)}/")
    print(f"package:  {xpi.relative_to(ROOT)}  ({len(files)} files, {xpi.stat().st_size // 1024} KiB)")
    print(f"add-on id: {GECKO_ID}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
